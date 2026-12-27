"""Replay an approved local video as three anonymous seat-area signals."""

import argparse
import contextlib
import http.client
import json
import math
import os
from pathlib import Path
import re
import sys
import tempfile
import time


TABLES = ('1', '2', '3')
UNKNOWN = dict.fromkeys(TABLES, 'unknown')
VIDEO_EXTENSIONS = {'.mp4', '.avi', '.mov', '.mkv'}
RESERVED_SERVER_PORTS = (4173, 6767)


def local_path(value, extensions=None, must_exist=True):
    path = Path(value).expanduser()
    if '://' in str(value) or str(path).startswith(('\\\\', '//')):
        raise ValueError('請使用本機檔案，不能指定網址或網路共用目錄。')
    path = path.resolve(strict=must_exist)
    if str(path).startswith(('\\\\', '//')):
        raise ValueError('請使用本機檔案，不能指定網址或網路共用目錄。')
    if must_exist and not path.is_file():
        raise ValueError('請指定檔案而非資料夾。')
    if extensions and path.suffix.lower() not in extensions:
        raise ValueError('檔案格式不支援。')
    return path


def overlaps(a, b):
    return a[0] < b[2] and b[0] < a[2] and a[1] < b[3] and b[1] < a[3]


def validate_rois(payload, table_numbers=TABLES, *, allow_missing=False):
    if not isinstance(payload, dict) or set(payload) != {'frameSize', 'tables'}:
        raise ValueError('設定須包含 frameSize 與 tables。')
    size, tables = payload['frameSize'], payload['tables']
    if (not isinstance(size, list) or len(size) != 2 or
            any(type(value) is not int or not 1 <= value <= 8192 for value in size)):
        raise ValueError('設定的影片解析度無效。')
    if not isinstance(tables, dict):
        raise ValueError('桌框設定須對應目前已新增的桌號。')
    expected, supplied = set(table_numbers), set(tables)
    if not supplied <= expected or (not allow_missing and supplied != expected):
        raise ValueError('桌框設定須對應目前已新增的桌號。')
    width, height = size
    earlier = []
    for table, box in tables.items():
        if box is None:
            continue
        if not isinstance(box, list) or len(box) != 4 or any(type(n) is not int for n in box):
            raise ValueError(f'第 {table} 桌須填四個整數座標，未設定請填 null。')
        left, top, right, bottom = box
        if not (0 <= left < right <= width and 0 <= top < bottom <= height):
            raise ValueError(f'第 {table} 桌的區域須在畫面內，且不能是空框。')
        if any(overlaps(box, other) for other in earlier):
            raise ValueError('桌位區域不可互相重疊。')
        earlier.append(box)
    if not earlier:
        raise ValueError('至少要設定一張桌位。')
    return payload


def occupancy(points, tables):
    return {
        table: ('unknown' if box is None else 'present' if any(
            box[0] <= x < box[2] and box[1] <= y < box[3] for x, y in points
        ) else 'absent')
        for table, box in tables.items()
    }


def save_rois(path, payload):
    validate_rois(payload)
    if not path.parent.is_dir():
        raise ValueError('請先建立設定檔的上層資料夾。')
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(mode='w', encoding='utf-8', dir=path.parent, delete=False) as handle:
            temporary = Path(handle.name)
            json.dump(payload, handle, ensure_ascii=False, indent=2)
            handle.write('\n')
        temporary.replace(path)
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


def load_opencv():
    try:
        import cv2 as cv
        import numpy as np
    except ImportError:
        raise ValueError('此工具需使用含視窗功能的 opencv-python 與 numpy。請參考工具說明。') from None
    return cv, np


def open_video(cv, path):
    # Restrict FFmpeg to local files. No default camera, network input or fallback backend.
    os.environ['OPENCV_FFMPEG_CAPTURE_OPTIONS'] = 'protocol_whitelist;file'
    capture = cv.VideoCapture(str(path), cv.CAP_FFMPEG)
    if not capture.isOpened():
        capture.release()
        raise ValueError('無法用 OpenCV 開啟本機影片。')
    return capture


def calibrate(args):
    path = local_path(args.video, VIDEO_EXTENSIONS)
    config = local_path(args.config, {'.json'}, must_exist=False)
    cv, _ = load_opencv()
    capture = open_video(cv, path)
    try:
        if args.at > 0:
            capture.set(cv.CAP_PROP_POS_MSEC, args.at * 1000)
        ok, frame = capture.read()
    finally:
        capture.release()
    if not ok:
        raise ValueError('選定時間無法讀到畫面。')
    height, width = frame.shape[:2]
    scale = min(1, 1152 / width, 720 / height)
    preview = cv.resize(frame, (max(1, round(width * scale)), max(1, round(height * scale))))
    preview_height, preview_width = preview.shape[:2]
    tables = {}
    # A cancelled selection leaves that desk unknown; it cannot silently become empty.
    for table in TABLES:
        title = f'Table {table} - drag seats, Enter to save, C to skip'
        x, y, w, h = cv.selectROI(title, preview, showCrosshair=True, fromCenter=False)
        cv.destroyWindow(title)
        tables[table] = None if not w or not h else [
            round(x * width / preview_width), round(y * height / preview_height),
            round((x + w) * width / preview_width), round((y + h) * height / preview_height),
        ]
        if tables[table]:
            cv.rectangle(preview, (x, y), (x + w - 1, y + h - 1), (20, 220, 20), 2)
            cv.putText(preview, table, (x + 4, y + 20), cv.FONT_HERSHEY_SIMPLEX, 0.65, (20, 220, 20), 2)
    save_rois(config, {'frameSize': [width, height], 'tables': tables})
    print('桌框已保存（只寫座標，不保存畫面）。')


class YoloXPerson:
    """OpenCV Zoo YOLOX-S COCO raw ONNX output; no dependency on Zoo demo code."""

    def __init__(self, cv, np, model, confidence):
        self.cv, self.np, self.confidence = cv, np, confidence
        # Python reads the path so OpenCV's Windows filename conversion is bypassed.
        self.net = cv.dnn.readNetFromONNX(np.frombuffer(model.read_bytes(), dtype=np.uint8))
        self.net.setPreferableBackend(cv.dnn.DNN_BACKEND_OPENCV)
        self.net.setPreferableTarget(cv.dnn.DNN_TARGET_CPU)
        grids = []
        for stride in (8, 16, 32):
            cells = 640 // stride
            grids.extend((x, y, stride) for y in range(cells) for x in range(cells))
        self.grid = np.asarray(grids, dtype=np.float32)

    def _centers(self, output, scaled_width, scaled_height, width, height):
        np, cv = self.np, self.cv
        predictions = np.asarray(output)
        if predictions.shape != (1, 8400, 85) or not np.isfinite(predictions).all():
            raise ValueError('模型輸出格式不符；僅支援 OpenCV Zoo 的 YOLOX-S COCO 640 原始輸出。')
        scores = predictions[0, :, 4:5] * predictions[0, :, 5:]
        selected = (np.argmax(scores, axis=1) == 0) & (scores[:, 0] >= self.confidence)
        rows, grid = predictions[0, selected], self.grid[selected]
        if not len(rows):
            return []
        center_x = (rows[:, 0] + grid[:, 0]) * grid[:, 2]
        center_y = (rows[:, 1] + grid[:, 1]) * grid[:, 2]
        widths = np.exp(np.clip(rows[:, 2], -20, 20)) * grid[:, 2]
        heights = np.exp(np.clip(rows[:, 3], -20, 20)) * grid[:, 2]
        boxes, centers, confidence = [], [], []
        for x, y, w, h, score in zip(center_x, center_y, widths, heights, scores[selected, 0]):
            if not (0 <= x < scaled_width and 0 <= y < scaled_height):
                continue
            # Ignore predictions whose centers lie in padding. Keep centers in the original image coordinates.
            boxes.append([float(x - w / 2), float(y - h / 2), float(w), float(h)])
            centers.append((float(x * width / scaled_width), float(y * height / scaled_height)))
            confidence.append(float(score))
        indices = cv.dnn.NMSBoxes(boxes, confidence, self.confidence, 0.5) if boxes else []
        return [centers[int(index)] for index in np.asarray(indices).flatten()]

    def centers(self, frame):
        np, cv = self.np, self.cv
        height, width = frame.shape[:2]
        scale = min(640 / height, 640 / width)
        sw, sh = max(1, int(width * scale)), max(1, int(height * scale))
        canvas = np.full((640, 640, 3), 114, dtype=np.uint8)
        canvas[:sh, :sw] = cv.resize(frame, (sw, sh))
        self.net.setInput(cv.dnn.blobFromImage(canvas, swapRB=True))
        return self._centers(self.net.forward(), sw, sh, width, height)


def send_sample(port, token, tables):
    # http.client has no proxy handling and does not follow redirects.
    connection = http.client.HTTPConnection('127.0.0.1', port, timeout=3)
    try:
        connection.request('POST', '/api/table-occupancy/samples', json.dumps({'tables': tables}), {
            'Authorization': 'Bearer ' + token,
            'Content-Type': 'application/json',
        })
        response = connection.getresponse()
        if response.status != 200:
            raise ValueError(f'隔離服務拒絕偵測結果（HTTP {response.status}）。請確認埠號、影片模式與驗證碼。')
    except (OSError, http.client.HTTPException):
        raise ValueError('無法傳送偵測結果至同一台電腦的隔離服務。') from None
    finally:
        connection.close()


def sample_frames(capture, fps, samples_per_second):
    """Decode only sampled images. Timestamps are relative to the source video."""
    index, next_sample = 0, 0
    while capture.grab():
        stamp = index / fps
        if stamp + 1e-9 >= next_sample:
            ok, frame = capture.retrieve()
            if not ok:
                raise ValueError('影片影格無法解碼，偵測已中止。')
            yield stamp, frame
            next_sample = (math.floor((stamp + 1e-9) * samples_per_second) + 1) / samples_per_second
        index += 1


def replay(args):
    video = local_path(args.video, VIDEO_EXTENSIONS)
    model = local_path(args.model, {'.onnx'})
    config = validate_rois(json.loads(local_path(args.config, {'.json'}).read_text(encoding='utf-8-sig')))
    token = os.environ.get('TABLE_OCCUPANCY_TOKEN', '')
    if not re.fullmatch(r'[\x21-\x7e]{32,256}', token):
        raise ValueError('請先在這個終端機設定 32～256 個不含空白的 ASCII 字元作為 TABLE_OCCUPANCY_TOKEN。')
    cv, np = load_opencv()
    detector = YoloXPerson(cv, np, model, args.confidence)
    capture = open_video(cv, video)
    expected = tuple(config['frameSize'])
    connected = False
    count = 0
    try:
        fps = capture.get(cv.CAP_PROP_FPS)
        if not math.isfinite(fps) or not 1 <= fps <= 240:
            raise ValueError('無法讀取可靠的影片幀率；請使用固定幀率測試影片。')
        # Reset the observation window, including when another test clip was just replayed.
        send_sample(args.port, token, UNKNOWN)
        connected = True
        start = time.monotonic()
        last_publish = start - 1 / args.hz
        for stamp, frame in sample_frames(capture, fps, args.hz):
            if frame.shape[1::-1] != expected:
                raise ValueError('影片尺寸與桌位設定不符，請重新框選。')
            target = start + stamp
            if time.monotonic() - target > 2:
                raise ValueError('處理速度落後影片，已中止以免把過期畫面當作即時結果。')
            status = occupancy(detector.centers(frame), config['tables'])
            # Millisecond-scale video/HTTP jitter must not accumulate over a several-minute clip.
            remaining = max(target, last_publish + 0.9 / args.hz) - time.monotonic()
            if remaining > 0:
                time.sleep(remaining)
            if time.monotonic() - target > 2:
                raise ValueError('處理速度落後影片，已中止以免把過期畫面當作即時結果。')
            last_publish = time.monotonic()
            send_sample(args.port, token, status)
            count += 1
        if not count:
            raise ValueError('影片沒有可供辨識的影格。')
    finally:
        capture.release()
        if connected:
            with contextlib.suppress(ValueError):
                send_sample(args.port, token, UNKNOWN)
    print(f'影片已結束，共送出 {count} 次匿名桌位狀態。未保存畫面。')


def parse_args(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='command', required=True)
    for name, handler in [('calibrate', calibrate), ('replay', replay)]:
        command = commands.add_parser(name)
        command.add_argument('--video', required=True)
        command.add_argument('--config', required=True)
        command.set_defaults(handler=handler)
        if name == 'replay':
            command.add_argument('--model', required=True)
            command.add_argument('--port', type=int, required=True, help='Explicit isolated server port')
            command.add_argument('--hz', type=int, choices=(1, 2), default=1)
            command.add_argument('--confidence', type=float, default=0.5)
        else:
            command.add_argument('--at', type=float, default=0, help='Calibration preview position in seconds')
    args = parser.parse_args(argv)
    if args.command == 'replay':
        if not 1024 <= args.port <= 65535 or args.port in RESERVED_SERVER_PORTS:
            parser.error('--port 需為 1024～65535 的隔離服務埠，不可使用 4173 或 6767。')
        if not 0.1 <= args.confidence <= 0.99:
            parser.error('--confidence 需介於 0.1～0.99。')
    elif not math.isfinite(args.at) or args.at < 0:
        parser.error('--at 需為非負秒數。')
    return args


def main():
    args = parse_args()
    try:
        args.handler(args)
    except KeyboardInterrupt:
        return 130
    except (ValueError, OSError) as error:
        print(f'中止：{error}', file=sys.stderr)
        return 1
    except Exception:
        print('中止：無法處理影片、模型或設定視窗。請確認本機環境及檔案格式。', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
