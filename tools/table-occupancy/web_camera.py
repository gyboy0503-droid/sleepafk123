"""Headless camera worker. Private JSON pipes belong to the local web server."""

import base64
from collections import deque
from contextlib import redirect_stdout, suppress
import json
import os
from pathlib import Path
import queue
import sys
import tempfile
import threading
import time
from types import SimpleNamespace

from live_camera import (CameraSource, Detection, FrameReader, TableMonitor, TARGET_FPS,
                         SYNC_INTERVAL_SECONDS, FRAME_MAX_AGE_SECONDS, camera_source, load_camera_opencv,
                         DEFAULT_PERSON_MODEL, DEFAULT_SEAT_MODEL, DEFAULT_CUSTOMER_STAFF_MODEL,
                         make_model, make_seat_model, make_customer_staff_model, predict_people,
                         predict_seats, predict_customers_and_staff, occupied_seat_boxes, customer_boxes, draw_detections,
                         preview_frame, read_config, write_config)
from video_source import TABLES, validate_rois
from portable_detector import PortableDetector


def table_keys(values):
    if values is None:
        return TABLES
    if (not isinstance(values, list) or not values or
            any(type(number) is not int or not 1 <= number <= 99 for number in values) or
            len(values) != len(set(values))):
        raise ValueError('桌號清單無效。')
    return tuple(str(number) for number in values)


class WebCamera:
    def __init__(self, settings, emit):
        self.emit = emit
        self.config = Path(settings['config'])
        self.model_kind = settings.get('modelKind', 'seat')
        self.table_numbers = table_keys(settings.get('tableNumbers'))
        source = settings['source']
        if source['kind'] == 'webcam':
            self.source = CameraSource(source['index'], f"webcam-{source['index']}")
        else:
            os.environ['TABLE_CAMERA_RTSP'] = source['address']
            self.source = camera_source(SimpleNamespace(webcam=None))
            os.environ.pop('TABLE_CAMERA_RTSP', None)
        self.regions = None
        if self.config.is_file():
            with suppress(ValueError, OSError):
                self.regions = read_config(self.config, self.source, self.table_numbers, allow_missing=True)
        self.mode, self.message = 'preview', '相機開啟中，請稍候。'
        self.frame_size = None
        self.monitor = None
        self.model = None
        self.device = 'cpu'
        self.predictions = deque()
        self.last_frame = None
        self.last_preview = -1.0
        self.last_sync = None
        self.last_report_phases = None
        self.config_revision = 0

    def status(self, now):
        while self.predictions and self.predictions[0] <= now - 2:
            self.predictions.popleft()
        tables = self.monitor.current(now)[0] if self.monitor else None
        return {'mode': self.mode, 'message': self.message, 'frameSize': self.frame_size,
                'regions': self.regions, 'configRevision': self.config_revision,
                'actualFps': round(len(self.predictions) / 2, 1),
                'device': 'GPU' if self.device == 0 else 'CPU', 'tables': tables,
                'confirmationMs': self.monitor.confirmation_times(now) if self.monitor else {}}

    def command(self, item, sample, cv, settings_dir):
        action = item.get('action')
        try:
            if self.mode != 'preview':
                raise ValueError('請先停止偵測，再重新開啟預覽修改桌框。')
            if sample is None:
                raise ValueError('還沒有可用的新畫面。請確認相機編號、連線及相機使用權限。')
            table_numbers = table_keys(item['tableNumbers']) if 'tableNumbers' in item else self.table_numbers
            if action == 'save':
                if item.get('configRevision') != self.config_revision:
                    raise ValueError('桌框已由另一個視窗更新，請重新載入後再編輯。')
                regions = validate_rois(item.get('regions'), table_numbers)
                if regions['frameSize'] != list(sample[2].shape[1::-1]):
                    raise ValueError('相機解析度已變更，請在最新畫面重新畫框。')
                write_config(self.config, self.source, regions, table_numbers)
                self.regions = regions
                self.table_numbers = table_numbers
                self.config_revision += 1
                self.message = '桌框已儲存，可以開始偵測。'
            elif action == 'detect':
                if self.regions is None or self.regions['frameSize'] != list(sample[2].shape[1::-1]):
                    raise ValueError('請先在目前畫面設定並儲存桌框。')
                if self.model_kind == 'person':
                    model_label = 'YOLO26n 人物模型'
                    load_model, model_path, timing_boxes = make_model, DEFAULT_PERSON_MODEL, self.person_boxes
                elif self.model_kind == 'customer-staff':
                    model_label = '顧客與員工模型'
                    load_model, model_path, timing_boxes = make_customer_staff_model, DEFAULT_CUSTOMER_STAFF_MODEL, customer_boxes
                else:
                    model_label = '座位辨識模型'
                    load_model, model_path, timing_boxes = make_seat_model, DEFAULT_SEAT_MODEL, occupied_seat_boxes
                self.mode, self.message = 'loading', f'正在載入{model_label}，首次載入需要一些時間。'
                self.emit({'type': 'status', **self.status(time.monotonic())})
                if self.model is None:
                    self.model = load_model(model_path, settings_dir)
                    if not isinstance(self.model, PortableDetector):
                        import torch
                        self.device = 0 if torch.cuda.is_available() else 'cpu'
                # Unconfigured new tables stay unknown, including when using a
                # saved layout that predates changes to the available tables.
                regions = {**self.regions, 'tables': {
                    table: self.regions['tables'].get(table) for table in table_numbers
                }}
                self.monitor = TableMonitor(regions, boxes=timing_boxes)
                self.mode, self.message = 'detecting', '偵測中，目標 28 FPS；餐桌每秒判斷一次。'
                self.last_sync = None
                self.last_report_phases = None
            else:
                raise ValueError('不支援的相機操作。')
            self.emit({'type': 'reply', 'id': item.get('id'), 'ok': True, **self.status(time.monotonic())})
        except Exception as error:
            if self.mode == 'loading':
                self.mode = 'preview'
            message = str(error) if type(error) is ValueError else '相機操作未完成，請停止後重新開啟預覽。'
            self.message = message
            self.emit({'type': 'reply', 'id': item.get('id'), 'ok': False, 'error': message,
                       **self.status(time.monotonic())})

    @staticmethod
    def person_boxes(detections):
        return [item.box for item in detections if item.label == 'person']

    def predict(self, frame):
        if self.model_kind == 'person':
            boxes = predict_people(self.model, frame, .5, self.device)
            return [Detection('person', box) for box in boxes]
        if self.model_kind == 'customer-staff':
            return predict_customers_and_staff(self.model, frame, device=self.device)
        return predict_seats(self.model, frame, device=self.device)

    def tick(self, sample, cv, now):
        if sample is None:
            self.message = '沒有相機新畫面。請檢查來源、Windows 相機權限，或關閉占用相機的程式。'
            if self.monitor:
                self.monitor.step(None, lambda _: [])
        else:
            self.frame_size = list(sample[2].shape[1::-1])
            self.message = ('偵測中，目標 28 FPS；餐桌每秒判斷一次。' if self.mode == 'detecting'
                            else '預覽中，請選桌號並在畫面拖曳框選座位。')
            if self.regions is not None and self.regions['frameSize'] != self.frame_size:
                self.message = '相機解析度已變更，請停止並重新設定桌框。'
            if self.monitor:
                prediction_failed = False
                def detect(frame):
                    nonlocal prediction_failed
                    try:
                        boxes = self.predict(frame)
                    except Exception:
                        prediction_failed = True
                        raise
                    self.predictions.append(time.monotonic())
                    return boxes
                self.monitor.step(sample, detect)
                if prediction_failed:
                    self.message = 'YOLO 暫時無法辨識，已保留餐桌計時。請停止相機後重試。'
            if sample[0] != self.last_frame and time.monotonic() - sample[1] <= FRAME_MAX_AGE_SECONDS:
                self.last_frame = sample[0]
                picture = preview_frame(cv, sample[2]).copy()
                if self.monitor:
                    _, boxes = self.monitor.current(time.monotonic())
                    draw_detections(cv, picture, boxes, self.frame_size)
                okay, jpeg = cv.imencode('.jpg', picture, [cv.IMWRITE_JPEG_QUALITY, 75])
                if okay and len(jpeg) <= 1_000_000:
                    self.emit({'type': 'frame', 'jpeg': base64.b64encode(jpeg).decode('ascii')})
        if self.monitor:
            tables, _ = self.monitor.current(time.monotonic())
            phases = tuple((table, item.get('phase'), item.get('roundId'), item.get('clear'))
                           for table, item in tables.items())
            if (self.last_sync is None or phases != self.last_report_phases or
                    now - self.last_sync >= SYNC_INTERVAL_SECONDS):
                self.last_sync = now
                self.last_report_phases = phases
                self.emit({'type': 'tables', 'tables': tables})


def serve(settings, cv, emit, commands, stopped):
    camera = WebCamera(settings, emit)
    camera.config.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='table-web-yolo-') as folder, FrameReader(cv, camera.source) as reader:
        emit({'type': 'status', **camera.status(time.monotonic())})
        last_status = -1
        while not stopped.is_set():
            began = time.monotonic()
            try:
                item = commands.get_nowait()
            except queue.Empty:
                item = None
            if item is not None:
                camera.command(item, reader.get(time.monotonic()), cv, folder)
            camera.tick(reader.get(time.monotonic()), cv, time.monotonic())
            if time.monotonic() - last_status >= 1:
                last_status = time.monotonic()
                emit({'type': 'status', **camera.status(last_status)})
            # No catch-up bursts: slow hardware displays its measured throughput.
            # Python's Windows sleep uses a high-resolution waitable timer;
            # Event.wait may round 35.7 ms up to a 46.9 ms scheduler tick.
            time.sleep(max(0, 1 / TARGET_FPS - (time.monotonic() - began)))


def main():
    sys.stdin.reconfigure(encoding='utf-8')
    sys.stdout.reconfigure(encoding='utf-8', line_buffering=True)
    transport = sys.stdout
    def emit(item):
        transport.write(json.dumps(item, ensure_ascii=True, separators=(',', ':')) + '\n')
        transport.flush()
    commands, stopped = queue.Queue(maxsize=8), threading.Event()
    try:
        settings = json.loads(sys.stdin.readline(20001))
        def receive():
            try:
                for line in sys.stdin:
                    if len(line) > 20000:
                        break
                    commands.put_nowait(json.loads(line))
            except (ValueError, queue.Full):
                pass
            finally:
                stopped.set()
        # Third-party diagnostics never become protocol records or include RTSP URLs.
        with open(os.devnull, 'w') as quiet, redirect_stdout(quiet):
            # On Windows a blocking stdin read can stall the native NumPy/OpenCV
            # import. Initialize it before the control pipe reader starts.
            try:
                cv, _ = load_camera_opencv()
            except Exception:
                emit({'type': 'fatal', 'error': '無法載入 OpenCV 相機元件，請確認網站使用的 Python 已安裝 OpenCV 與 NumPy。'})
                return 1
            threading.Thread(target=receive, daemon=True).start()
            serve(settings, cv, emit, commands, stopped)
    except Exception:
        emit({'type': 'fatal', 'error': 'Python 無法開啟相機預覽，請確認相機來源後重試。'})
        return 1
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
