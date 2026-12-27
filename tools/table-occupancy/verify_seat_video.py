"""Verify the production seat model against a local video without opening a camera."""

import argparse
import hashlib
import json
import math
import tempfile

from live_camera import (DEFAULT_SEAT_MODEL, SEAT_CONFIDENCE, TableMonitor,
                         draw_detections, load_camera_opencv, make_seat_model,
                         boxes_intersect, occupied_seat_boxes, predict_seats)
from live_state import ARRIVAL_SECONDS, EMPTY_SAMPLES_TO_RESET
from video_source import VIDEO_EXTENSIONS, local_path, open_video


LABELS = ('empty_seat', 'occupied_seat')


def require(condition, message):
    if not condition:
        raise ValueError(message)


def evidence_frame(frame, boxes, index, fps):
    return {'frame': frame.copy(), 'boxes': boxes, 'frameIndex': index, 'videoSeconds': round(index / fps, 3)}


def timer_evidence(occupied, empty):
    frame = occupied['frame']
    width, height = frame.shape[1::-1]
    occupied_boxes = occupied_seat_boxes(occupied['boxes'])
    require(occupied_boxes, '影片沒有有效的 occupied_seat。')
    first_box = occupied_boxes[0]
    ox = max(0, min(width - 1, math.floor(first_box[0])))
    oy = max(0, min(height - 1, math.floor(first_box[1])))
    inside = [ox, oy, ox + 1, oy + 1]
    outside = next(([x, y, x + 1, y + 1] for y in range(height) for x in range(width)
                    if not any(boxes_intersect(box, [x, y, x + 1, y + 1]) for box in occupied_boxes)), None)
    require(outside is not None, '無法從影片找出與 occupied_seat 分開的測試區域。')

    def monitor(region):
        return TableMonitor({'frameSize': [width, height], 'tables': {'17': region}}, boxes=occupied_seat_boxes)

    def apply(target, at, evidence, boxes=None):
        detections = evidence['boxes'] if boxes is None else boxes
        target.step((at, at, evidence['frame']), lambda _: detections, clock=lambda: at)
        return target.current(at)[0]['17']

    empty_boxes = [box for box in empty['boxes'] if box.label == 'empty_seat']
    require(empty_boxes, '影片需辨識到 empty_seat 才能驗證空座。')
    empty_center = empty_boxes[0].box
    empty_x = max(0, min(width - 1, math.floor((empty_center[0] + empty_center[2]) / 2)))
    empty_y = max(0, min(height - 1, math.floor((empty_center[1] + empty_center[3]) / 2)))
    empty_only = apply(monitor([empty_x, empty_y, empty_x + 1, empty_y + 1]), 0, empty, empty_boxes)
    never_inside = apply(monitor(outside), 0, occupied)
    require(empty_only['phase'] == never_inside['phase'] == 'empty', '框內的 empty_seat 或框外的 occupied_seat 誤觸入座。')

    target = monitor(inside)
    for second in range(ARRIVAL_SECONDS + 1):
        state = apply(target, second, occupied)
        if second == ARRIVAL_SECONDS - 1:
            require(state['phase'] == 'waiting' and state['elapsedMs'] == 0, '尚未滿三分鐘就開始計時。')
    require(state['phase'] == 'dining' and state['elapsedMs'] == ARRIVAL_SECONDS * 1000,
            '框內持續 occupied_seat 滿三分鐘後，計時沒有回算入座時間。')
    started = state
    disconnected_at = ARRIVAL_SECONDS + 1
    target.step(None, lambda _: (), clock=lambda: disconnected_at)
    disconnected = target.current(disconnected_at)[0]['17']
    require(disconnected['phase'] == 'unknown' and disconnected['roundId'] == started['roundId'] and not disconnected['clear'],
            '鏡頭無畫面時不應將該桌判空。')

    for sample in range(1, EMPTY_SAMPLES_TO_RESET + 1):
        state = apply(target, disconnected_at + sample, empty, empty_boxes)
        if sample < EMPTY_SAMPLES_TO_RESET:
            require(state['phase'] == 'dining' and state['roundId'] == started['roundId'], '未滿六次有效無人就歸零。')
    require(state['phase'] == 'empty' and state['elapsedMs'] == 0 and state['clear'], '六次有效無人後沒有歸零。')
    return {'clock': 'synthetic 1-second ticks using detections from the source video', 'table': 17,
            'emptyInsideDoesNotStart': True, 'occupiedOutsideDoesNotStart': True,
            'occupancyGeometry': 'bounding boxes intersect or touch the configured table region',
            'occupiedInsideStartsAtSeconds': ARRIVAL_SECONDS, 'initialElapsedMs': started['elapsedMs'],
            'disconnectPreservesRound': True, 'validEmptyFramesToClear': EMPTY_SAMPLES_TO_RESET}


def verify(args, output, summary):
    source = local_path(args.video, VIDEO_EXTENSIONS)
    model_path = local_path(args.model, {'.pt', '.onnx'})
    with model_path.open('rb') as model_file:
        summary['model'] = {'filename': model_path.name, 'sha256': hashlib.file_digest(model_file, 'sha256').hexdigest()}
    cv, _ = load_camera_opencv()
    capture = open_video(cv, source)
    writer = None
    try:
        fps = capture.get(cv.CAP_PROP_FPS)
        require(math.isfinite(fps) and fps > 0, '影片的 FPS 無法讀取。')
        full_preview = args.annotated_video
        annotated_path = output / 'annotated-seats.mp4'
        frame_index, sampled_frames, next_sample = 0, 0, 0.0
        first = {}
        both = None
        box_counts = dict.fromkeys(LABELS, 0)
        frames_per_label = dict.fromkeys(LABELS, 0)
        with tempfile.TemporaryDirectory(prefix='table-seat-verify-') as staging:
            model = make_seat_model(model_path, staging)
            if model_path.suffix.lower() == '.onnx':
                device = 'cpu'
            elif args.device == 'auto':
                import torch
                device = 0 if torch.cuda.is_available() else 'cpu'
            else:
                device = args.device
            summary['device'] = device
            while True:
                success, frame = capture.read()
                if not success:
                    break
                if full_preview or frame_index >= next_sample:
                    boxes = predict_seats(model, frame, confidence=SEAT_CONFIDENCE, device=device)
                    sampled_frames += 1
                    next_sample += fps / 2
                    labels = set()
                    for box in boxes:
                        box_counts[box.label] += 1
                        labels.add(box.label)
                    for label in labels:
                        frames_per_label[label] += 1
                        if label not in first:
                            first[label] = evidence_frame(frame, boxes, frame_index, fps)
                    if both is None and labels.issuperset(LABELS):
                        both = evidence_frame(frame, boxes, frame_index, fps)
                    if full_preview:
                        frame_size = frame.shape[1::-1]
                        if writer is None:
                            writer = cv.VideoWriter(str(annotated_path), cv.VideoWriter_fourcc(*'mp4v'), fps, frame_size)
                            require(writer.isOpened(), '無法寫出本機 MP4 驗收副本。')
                        draw_detections(cv, frame, boxes, frame_size)
                        writer.write(frame)
                frame_index += 1
    finally:
        capture.release()
        if writer is not None:
            writer.release()

    summary['video'] = {'filename': source.name, 'fps': fps, 'frames': frame_index,
                        'durationSeconds': round(frame_index / fps, 3), 'sampledFrames': sampled_frames}
    summary['confidenceThreshold'] = SEAT_CONFIDENCE
    summary['detections'] = {label: {'boxes': box_counts[label], 'frames': frames_per_label[label],
                                    'firstVideoSeconds': first[label]['videoSeconds'] if label in first else None}
                             for label in LABELS}
    require(all(first.get(label) for label in LABELS), '影片未在目前辨識門檻下同時涵蓋 empty_seat 和 occupied_seat 兩種類別。')
    summary['timer'] = timer_evidence(first['occupied_seat'], first['empty_seat'])
    if full_preview:
        annotated = open_video(cv, annotated_path)
        try:
            require(annotated.get(cv.CAP_PROP_FRAME_COUNT) == frame_index, '驗收副本的影格數與原片不同。')
        finally:
            annotated.release()
        summary['annotatedVideo'] = {'filename': annotated_path.name, 'audio': False}
        if both is not None:
            summary['firstFrameShowingBoth'] = {'frameIndex': both['frameIndex'], 'videoSeconds': both['videoSeconds']}
    else:
        selected = {'both-seats': both} if both is not None else first
        examples = []
        for key, sample in selected.items():
            frame = sample['frame'].copy()
            draw_detections(cv, frame, sample['boxes'], frame.shape[1::-1])
            encoded, jpeg = cv.imencode('.jpg', frame)
            require(encoded, '無法寫出驗收畫面。')
            filename = f'{key}.jpg'
            (output / filename).write_bytes(jpeg.tobytes())
            examples.append({'filename': filename, 'frameIndex': sample['frameIndex'],
                             'videoSeconds': sample['videoSeconds']})
        summary['annotatedExamples'] = examples


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('video', help='local input video')
    parser.add_argument('output', help='new local directory for evidence')
    parser.add_argument('--model', default=DEFAULT_SEAT_MODEL, help='registered local seat model checkpoint')
    parser.add_argument('--device', default='auto', help='auto, cpu, or a CUDA device such as 0')
    parser.add_argument('--annotated-video', action='store_true', help='run inference on every frame and save a silent MP4 copy')
    args = parser.parse_args()
    output = local_path(args.output, must_exist=False)
    output.mkdir(parents=True, exist_ok=False)
    summary = {'passed': False}
    try:
        verify(args, output, summary)
        summary['passed'] = True
    except (ValueError, OSError) as error:
        summary['error'] = str(error)
    report = json.dumps(summary, ensure_ascii=False, indent=2) + '\n'
    (output / 'result.json').write_text(report, encoding='utf-8')
    print(report, end='')
    return 0 if summary['passed'] else 1


if __name__ == '__main__':
    raise SystemExit(main())
