"""Local YOLO26n table preview and 30-second, anonymous timer sync."""

import argparse
from contextlib import suppress
from dataclasses import dataclass
import getpass
import hashlib
import io
import http.client
import json
import math
import os
from pathlib import Path
import re
import sys
import tempfile
import threading
import time
from urllib.parse import urlsplit
from uuid import uuid4
import warnings
import zipfile

from live_state import LiveTableState
from portable_detector import PERSON_MODEL, SEAT_MODEL, PortableDetector
from video_source import RESERVED_SERVER_PORTS, TABLES, load_opencv, local_path, validate_rois


TARGET_FPS = 28
DETECTION_INTERVAL_SECONDS = 1.0 / TARGET_FPS
OBSERVATION_INTERVAL_SECONDS = 1.0
SYNC_INTERVAL_SECONDS = 30.0
FRAME_MAX_AGE_SECONDS = 2.5
WINDOW = 'Live table camera - Q or Esc to quit'
LIVE_PATH = '/api/table-occupancy/live'
OFFICIAL_MODEL_NAME = 'yolo26n.pt'
OFFICIAL_MODEL_SHA256 = '9b09cc8bf347f0fc8a5f7657480587f25db09b34bf33b0652110fb03a8ad4fef'
SEAT_MODEL_NAME = 'seat-best.pt'
SEAT_LABELS = frozenset({'empty_seat', 'occupied_seat'})
CUSTOMER_STAFF_MODEL_NAME = 'customer-staff.pt'
CUSTOMER_STAFF_LABELS = frozenset({'Customer', 'Staff'})
SEAT_CONFIDENCE = .5
OFFICIAL_WHEEL_NAME = 'ultralytics-8.4.213-py3-none-any.whl'
OFFICIAL_WHEEL_SHA256 = 'f785d4505a1f4d55f1f46c6ff27d8ff28154c857c964323c5bf610da7f389a97'
OFFICIAL_WHEEL = Path(__file__).resolve().parents[2] / '.data' / 'table-occupancy-live' / OFFICIAL_WHEEL_NAME
DEFAULT_PERSON_MODEL = PERSON_MODEL
DEFAULT_SEAT_MODEL = SEAT_MODEL
DEFAULT_CUSTOMER_STAFF_MODEL = OFFICIAL_WHEEL.with_name(CUSTOMER_STAFF_MODEL_NAME)
PREVIEW_COLORS = {'dining': (60, 80, 230), 'waiting': (0, 170, 245), 'empty': (30, 215, 40), 'unknown': (155, 155, 155)}


@dataclass(frozen=True, repr=False)
class CameraSource:
    value: int | str
    key: str


@dataclass(frozen=True)
class Detection:
    label: str
    box: tuple[float, float, float, float]
    confidence: float = 1.0


def private_prompt(label):
    if not sys.stdin.isatty():
        raise ValueError('此操作需要可隱藏輸入的互動式終端機。')
    try:
        with warnings.catch_warnings():
            warnings.simplefilter('error', getpass.GetPassWarning)
            return getpass.getpass(label)
    except (getpass.GetPassWarning, EOFError):
        raise ValueError('無法隱藏輸入，操作已取消。') from None


def camera_source(args):
    if args.webcam is not None:
        return CameraSource(args.webcam, f'webcam-{args.webcam}')
    address = os.environ.get('TABLE_CAMERA_RTSP') or private_prompt('輸入有權使用的 RTSP 串流位址（不顯示）：')
    try:
        parsed = urlsplit(address)
        if (parsed.scheme not in {'rtsp', 'rtsps'} or not parsed.hostname or parsed.fragment or
                re.search(r'[\x00-\x20\x7f]', address) or len(address) > 2048):
            raise ValueError
        identity = json.dumps([parsed.scheme, parsed.hostname, parsed.port or 554, parsed.path, parsed.query])
    except ValueError:
        raise ValueError('請提供有效的 RTSP／RTSPS 串流位址。') from None
    key = 'rtsp-' + hashlib.sha256(identity.encode()).hexdigest()
    return CameraSource(address, key)


def read_config(path, source, table_numbers=TABLES, *, allow_missing=False):
    payload = json.loads(path.read_text(encoding='utf-8-sig'))
    if not isinstance(payload, dict) or set(payload) != {'sourceKey', 'regions'} or payload['sourceKey'] != source.key:
        raise ValueError('桌框不屬於目前影像來源。請先用管理員帳號重新畫框。')
    return validate_rois(payload['regions'], table_numbers, allow_missing=allow_missing)


def write_config(path, source, regions, table_numbers=TABLES):
    validate_rois(regions, table_numbers)
    if not path.parent.is_dir():
        raise ValueError('請先建立設定檔的上層資料夾。')
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(mode='w', encoding='utf-8', dir=path.parent, delete=False) as handle:
            temporary = path.with_name(os.path.basename(handle.name))
            json.dump({'sourceKey': source.key, 'regions': regions}, handle, ensure_ascii=False, indent=2)
            handle.write('\n')
        temporary.replace(path)
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


def post_json(port, path, payload, **headers):
    # This client does not route through proxies or follow redirects.
    connection = http.client.HTTPConnection('127.0.0.1', port, timeout=3)
    try:
        connection.request('POST', path, json.dumps(payload, separators=(',', ':'), ensure_ascii=True), {
            'Origin': f'http://127.0.0.1:{port}', 'Content-Type': 'application/json', **headers,
        })
        response = connection.getresponse()
        return response.status, response.getheader('Set-Cookie')
    except (OSError, http.client.HTTPException):
        raise ValueError('暫時無法連上同一台電腦的企業端服務。') from None
    finally:
        connection.close()


def admin_login(port):
    username = input('企業端管理員帳號：').strip()
    password = private_prompt('企業端管理員密碼（不顯示）：')
    status, raw_cookie = post_json(port, '/api/auth/login', {'username': username, 'password': password})
    cookie = (raw_cookie or '').split(';', 1)[0]
    if status != 200 or not re.fullmatch(r'restaurant_session=[a-f0-9]{64}', cookie):
        raise ValueError('無法登入企業端。請確認帳密、試用服務埠和登入狀態。')
    return cookie


def authorize_config(port, cookie):
    status, _ = post_json(port, LIVE_PATH + '/authorize-config', {}, Cookie=cookie)
    if status != 200:
        raise ValueError('只有啟用中的企業端管理員可編輯桌框；請確認即時試用模式與管理員登入狀態。')


class FrameReader:
    """Drain one source off the preview thread and keep only its latest sample."""

    def __init__(self, cv, source):
        self.cv, self.source = cv, source
        self.stop = threading.Event()
        self.lock = threading.Lock()
        self.latest = None
        self.frame_sequence = 0
        self.thread = threading.Thread(target=self.read, name='camera-frame-reader', daemon=True)

    def open_capture(self):
        cv, value = self.cv, self.source.value
        if isinstance(value, int):
            return cv.VideoCapture(value)
        return cv.VideoCapture(value, cv.CAP_FFMPEG, [cv.CAP_PROP_OPEN_TIMEOUT_MSEC, 4000, cv.CAP_PROP_READ_TIMEOUT_MSEC, 4000])

    def read(self):
        while not self.stop.is_set():
            capture = None
            try:
                capture = self.open_capture()
                if capture.isOpened():
                    while not self.stop.is_set():
                        okay, frame = capture.read()
                        if not okay or frame is None:
                            break
                        with self.lock:
                            self.frame_sequence += 1
                            self.latest = (self.frame_sequence, time.monotonic(), frame)
                        # Prevent spinning when a backend returns duplicate frames at high speed.
                        if self.stop.wait(0.005):
                            break
            except Exception:
                # Camera backend errors can contain a full RTSP URL. Keep them private.
                pass
            finally:
                with self.lock:
                    self.latest = None
                if capture is not None:
                    with suppress(Exception):
                        capture.release()
            self.stop.wait(1)

    def get(self, now):
        with self.lock:
            latest = self.latest
        return latest if latest is not None and 0 <= now - latest[1] <= FRAME_MAX_AGE_SECONDS else None

    def __enter__(self):
        self.thread.start()
        return self

    def __exit__(self, *_):
        self.stop.set()
        self.thread.join(timeout=0.25)


def silence_capture(cv):
    # OpenCV 5 moved the log-level API; OpenCV 4 uses the top-level setter.
    logging = getattr(getattr(cv, 'utils', None), 'logging', None)
    set_level = getattr(logging, 'setLogLevel', None)
    if callable(set_level):
        set_level(getattr(logging, 'LOG_LEVEL_SILENT', 0))
    elif callable(set_level := getattr(cv, 'setLogLevel', None)):
        set_level(0)


def load_camera_opencv():
    # Configure native logging before OpenCV loads. FFmpeg diagnostics can
    # otherwise include the RTSP URL and its credentials.
    os.environ['OPENCV_LOG_LEVEL'] = 'SILENT'
    os.environ['OPENCV_FFMPEG_LOGLEVEL'] = '-8'
    os.environ['OPENCV_FFMPEG_CAPTURE_OPTIONS'] = 'rtsp_transport;tcp|protocol_whitelist;rtsp,rtsps,tcp,tls'
    cv, np = load_opencv()
    silence_capture(cv)
    return cv, np


def preview_frame(cv, frame):
    height, width = frame.shape[:2]
    scale = min(1, 1152 / width, 720 / height)
    return cv.resize(frame, (max(1, round(width * scale)), max(1, round(height * scale))))


def choose_regions(cv, frame):
    height, width = frame.shape[:2]
    preview = preview_frame(cv, frame)
    preview_height, preview_width = preview.shape[:2]
    tables = {}
    for table in TABLES:
        title = f'Table {table}: drag seats / Enter to keep, C to skip'
        x, y, w, h = cv.selectROI(title, preview, showCrosshair=True, fromCenter=False, printNotice=False)
        cv.destroyWindow(title)
        tables[table] = None if not w or not h else [
            round(x * width / preview_width), round(y * height / preview_height),
            round((x + w) * width / preview_width), round((y + h) * height / preview_height),
        ]
        if tables[table]:
            cv.rectangle(preview, (x, y), (x + w - 1, y + h - 1), (20, 220, 20), 2)
            cv.putText(preview, table, (x + 4, y + 20), cv.FONT_HERSHEY_SIMPLEX, 0.65, (20, 220, 20), 2)
    return validate_rois({'frameSize': [width, height], 'tables': tables})


def calibrate(args):
    path = local_path(args.config, {'.json'}, must_exist=False)
    if not path.parent.is_dir():
        raise ValueError('請先建立設定檔的上層資料夾。')
    source = camera_source(args)
    cookie = admin_login(args.port)
    try:
        authorize_config(args.port, cookie)
        cv, _ = load_camera_opencv()
        with FrameReader(cv, source) as reader:
            until = time.monotonic() + 8
            while time.monotonic() < until:
                sample = reader.get(time.monotonic())
                if sample is not None:
                    break
                time.sleep(.05)
            else:
                raise ValueError('無法取得相機新畫面。請檢查來源，或關閉正在使用相機的程式。')
        try:
            regions = choose_regions(cv, sample[2])
        finally:
            cv.destroyAllWindows()
        if input('要儲存這次畫好的桌框嗎？輸入 yes 才儲存：').strip().lower() != 'yes':
            print('已取消，原桌框未改動。')
            return
        authorize_config(args.port, cookie)
        write_config(path, source, regions)
        print('桌框已儲存，只有來源比對鍵、尺寸與座標，沒有保存影像。')
    finally:
        with suppress(ValueError):
            post_json(args.port, '/api/auth/logout', {}, Cookie=cookie)


def verified_model_copy(model_path, folder, *, model_kind='person'):
    model_path = Path(model_path)
    name, digest = {
        'person': (OFFICIAL_MODEL_NAME, OFFICIAL_MODEL_SHA256),
        'seat': (SEAT_MODEL_NAME, os.environ.get('TABLE_SEAT_MODEL_SHA256', '').strip().lower()),
        'customer-staff': (CUSTOMER_STAFF_MODEL_NAME, os.environ.get('TABLE_CUSTOMER_STAFF_MODEL_SHA256', '').strip().lower()),
    }[model_kind]
    if len(digest) != 64 or any(character not in '0123456789abcdef' for character in digest):
        raise ValueError(f'請為模型 {name} 設定已核對的 SHA256 指紋。')
    if model_path.name.lower() != name:
        raise ValueError(f'請選用本機模型 {name}。')
    try:
        with model_path.open('rb') as model_file:
            content = model_file.read(16 * 1024 * 1024 + 1)
    except OSError:
        raise ValueError(f'無法讀取本機模型 {name}。請確認模型檔案是否存在。') from None
    if len(content) > 16 * 1024 * 1024 or hashlib.sha256(content).hexdigest() != digest:
        raise ValueError(f'模型 {name} 未通過 SHA256 核對。請使用已確認的權重。')
    checked_path = Path(folder) / name
    checked_path.write_bytes(content)
    return checked_path


def _load_model(checked_path, offline_settings):
    if any(name == 'ultralytics' or name.startswith('ultralytics.') for name in sys.modules):
        raise ValueError('此 Python 程序已載入其他 Ultralytics 版本，請由試用啟動檔開啟全新程序。')
    try:
        with OFFICIAL_WHEEL.open('rb') as wheel:
            runtime_bytes = wheel.read(8 * 1024 * 1024 + 1)
    except OSError:
        raise ValueError('缺少專案的官方 Ultralytics 安裝檔，請依即時相機說明準備。') from None
    if len(runtime_bytes) > 8 * 1024 * 1024 or hashlib.sha256(runtime_bytes).hexdigest() != OFFICIAL_WHEEL_SHA256:
        raise ValueError('Ultralytics 安裝檔未通過官方 SHA256 核對。')
    runtime = Path(offline_settings) / 'official-runtime'
    with zipfile.ZipFile(io.BytesIO(runtime_bytes)) as wheel:
        wheel.extractall(runtime)
    # Prefer the checked distribution to any system-wide editable clone.
    sys.path.insert(0, str(runtime))
    os.environ.update(YOLO_OFFLINE='true', YOLO_AUTOINSTALL='false', YOLO_CONFIG_DIR=offline_settings)
    try:
        import ultralytics
        if Path(ultralytics.__file__).resolve() != (runtime / 'ultralytics' / '__init__.py').resolve():
            raise ImportError('Unexpected Ultralytics package origin')
        from ultralytics import YOLO, settings
        settings.update(sync=False)
        model = YOLO(str(checked_path), task='detect', verbose=False)
    except Exception:
        raise ValueError(f'無法載入模型 {checked_path.name}。請確認本機 Ultralytics 與 PyTorch 環境。') from None
    return model


def make_model(model_path, offline_settings):
    if Path(model_path).suffix.lower() == '.onnx':
        return PortableDetector(model_path, person=True)
    model = _load_model(verified_model_copy(model_path, offline_settings), offline_settings)
    if model.names.get(0) != 'person':
        raise ValueError('本機模型不含預期的 person 標籤。請使用官方 yolo26n.pt。')
    return model


def make_seat_model(model_path, offline_settings):
    if Path(model_path).suffix.lower() == '.onnx':
        return PortableDetector(model_path)
    model = _load_model(verified_model_copy(model_path, offline_settings, model_kind='seat'), offline_settings)
    if getattr(model, 'task', None) != 'detect' or len(model.names) != 2 or set(model.names.values()) != SEAT_LABELS:
        raise ValueError('座位模型必須包含 empty_seat 和 occupied_seat 兩個辨識標籤。')
    return model


def make_customer_staff_model(model_path, offline_settings):
    checked = verified_model_copy(model_path, offline_settings, model_kind='customer-staff')
    model = _load_model(checked, offline_settings)
    if getattr(model, 'task', None) != 'detect' or len(model.names) != 2 or set(model.names.values()) != CUSTOMER_STAFF_LABELS:
        raise ValueError('顧客與員工模型必須包含 Customer 和 Staff 兩個辨識標籤。')
    return model


def predict_people(model, frame, confidence, device='cpu'):
    if isinstance(model, PortableDetector):
        return [box for _, box, _ in model.detect(frame, confidence)]
    result, = model.predict(source=frame, classes=[0], conf=confidence, device=device, verbose=False,
                            save=False, show=False, save_txt=False, save_crop=False)
    if result.boxes is None:
        raise ValueError('person 偵測未回傳邊界框資料。')
    return [tuple(box) for box, kind in zip(result.boxes.xyxy.tolist(), result.boxes.cls.tolist())
            if kind == 0 and len(box) == 4 and all(math.isfinite(n) for n in box) and box[0] < box[2] and box[1] < box[3]]


def _predict_labeled_boxes(model, frame, valid_labels, confidence, device):
    labels = {kind: name for kind, name in model.names.items() if name in valid_labels}
    result, = model.predict(source=frame, classes=sorted(labels), conf=confidence, device=device, verbose=False,
                            save=False, show=False, save_txt=False, save_crop=False)
    if result.boxes is None:
        raise ValueError('模型未回傳邊界框。')
    boxes = result.boxes
    return [Detection(labels[kind], tuple(box), score) for box, kind, score in
            zip(boxes.xyxy.tolist(), boxes.cls.tolist(), boxes.conf.tolist())
            if kind in labels and math.isfinite(score) and len(box) == 4 and all(math.isfinite(n) for n in box)
            and box[0] < box[2] and box[1] < box[3]]


def predict_seats(model, frame, confidence=SEAT_CONFIDENCE, device='cpu'):
    if isinstance(model, PortableDetector):
        return [Detection(*item) for item in model.detect(frame, confidence)]
    return _predict_labeled_boxes(model, frame, SEAT_LABELS, confidence, device)


def predict_customers_and_staff(model, frame, confidence=SEAT_CONFIDENCE, device='cpu'):
    return _predict_labeled_boxes(model, frame, CUSTOMER_STAFF_LABELS, confidence, device)


def boxes_intersect(first, second):
    """Touching edges count as contact, as do either rectangle containing the other."""
    left, top, right, bottom = first
    other_left, other_top, other_right, other_bottom = second
    return left <= other_right and other_left <= right and top <= other_bottom and other_top <= bottom


def box_occupancy(boxes, tables):
    boxes = tuple(boxes)
    return {table: 'unknown' if region is None else 'present' if any(
        boxes_intersect(box, region) for box in boxes
    ) else 'absent' for table, region in tables.items()}


def occupied_seat_boxes(detections):
    return [seat.box for seat in detections if seat.label == 'occupied_seat']


def customer_boxes(detections):
    return [item.box for item in detections if item.label == 'Customer']


def draw_detections(cv, picture, detections, source_size):
    height, width = picture.shape[:2]
    original_width, original_height = source_size
    for seat in detections:
        x1, y1, x2, y2 = [round(value * (width / original_width if index % 2 == 0 else height / original_height))
                          for index, value in enumerate(seat.box)]
        x1, x2 = max(0, x1), min(width - 1, x2)
        y1, y2 = max(0, y1), min(height - 1, y2)
        if x1 >= x2 or y1 >= y2:
            continue
        if seat.label == 'person':
            color, text = (205, 205, 40), 'person'
        else:
            color = (75, 170, 255) if seat.label in ('occupied_seat', 'Customer') else (100, 215, 140)
            text = f'{seat.label} {seat.confidence:.2f}'
        font = cv.FONT_HERSHEY_SIMPLEX
        (label_width, label_height), baseline = cv.getTextSize(text, font, .52, 1)
        label_x = max(0, min(x1, width - label_width - 6))
        label_y = max(label_height + 4, y1 - 4)
        cv.rectangle(picture, (x1, y1), (x2, y2), color, 2)
        cv.rectangle(picture, (label_x, label_y - label_height - 3),
                     (label_x + label_width + 6, label_y + baseline + 1), color, -1)
        cv.putText(picture, text, (label_x + 3, label_y), font, .52, (15, 22, 28), 1, cv.LINE_AA)


class TableMonitor:
    """Infer fresh frames, while table decisions sample at most once per second."""

    def __init__(self, regions, boxes=None):
        self.regions = regions
        self.occupancy_boxes = boxes
        self.tables = {table: LiveTableState() for table in regions['tables']}
        self.unknown = dict.fromkeys(self.tables, 'unknown')
        self.lock = threading.Lock()
        self.last_frame = None
        self.boxes = ()
        self.boxes_at = -math.inf
        self.last_observation_at = -math.inf

    def step(self, sample, predict, clock=time.monotonic):
        now = clock()
        statuses, boxes = self.unknown, ()
        fresh = sample is not None and sample[0] != self.last_frame and 0 <= now - sample[1] <= FRAME_MAX_AGE_SECONDS
        # A 28 Hz detector may poll faster than the camera. A repeated, still
        # fresh frame is not a new observation and is not a disconnection.
        if sample is not None and sample[0] == self.last_frame and 0 <= now - sample[1] <= FRAME_MAX_AGE_SECONDS:
            return
        if fresh:
            self.last_frame = sample[0]
            if list(sample[2].shape[1::-1]) == self.regions['frameSize']:
                try:
                    boxes = predict(sample[2])
                    if clock() - sample[1] <= FRAME_MAX_AGE_SECONDS:
                        timing_boxes = self.occupancy_boxes(boxes) if self.occupancy_boxes else boxes
                        statuses = box_occupancy(timing_boxes, self.regions['tables'])
                    else:
                        boxes = ()
                except Exception:
                    # A failed inference is an unknown observation, never an empty table.
                    boxes = ()
        now = clock()
        with self.lock:
            if statuses is self.unknown or now - self.last_observation_at >= OBSERVATION_INTERVAL_SECONDS - 1e-9:
                for table, status in statuses.items():
                    self.tables[table].observe(status, now)
                self.last_observation_at = now
            self.boxes, self.boxes_at = boxes, now

    def current(self, now):
        with self.lock:
            return {table: state.snapshot(now) for table, state in self.tables.items()}, self.boxes if now - self.boxes_at <= FRAME_MAX_AGE_SECONDS else ()

    def confirmation_times(self, now):
        with self.lock:
            return {table: state.confirmation_elapsed_ms(now) for table, state in self.tables.items()}


def run_periodic(stop, interval, work, clock=time.monotonic):
    due = clock()
    while not stop.is_set():
        delay = max(0, due - clock())
        if stop.wait(delay):
            break
        actual_start = clock()
        work()
        due = max(due, actual_start) + interval
        now = clock()
        if now >= due:
            due += interval * (int((now - due) / interval) + 1)


class TablePublisher:
    def __init__(self, port, token, monitor):
        self.port, self.monitor = port, monitor
        self.source_id = str(uuid4())
        self.sequence = 0
        self.auth = {'Authorization': 'Bearer ' + token}
        self.failed = False

    def sync(self):
        self.sequence += 1
        tables, _ = self.monitor.current(time.monotonic())
        try:
            status, _ = post_json(self.port, LIVE_PATH, {
                'sourceId': self.source_id, 'sequence': self.sequence, 'tables': tables,
            }, **self.auth)
            failed = status != 200
        except ValueError:
            failed = True
        if failed != self.failed:
            print('企業端同步中斷，下一個 30 秒週期再試。' if failed else '企業端已恢復同步。')
        self.failed = failed

    def release(self):
        with suppress(ValueError):
            post_json(self.port, LIVE_PATH + '/release', {'sourceId': self.source_id}, **self.auth)


def hhmmss(milliseconds):
    seconds = milliseconds // 1000
    return f'{seconds // 3600:02d}:{seconds // 60 % 60:02d}:{seconds % 60:02d}'


def draw_preview(cv, np, sample, regions, tables, boxes, failed):
    compatible = sample is not None and list(sample[2].shape[1::-1]) == regions['frameSize']
    if compatible:
        original = sample[2]
        image = preview_frame(cv, original)
        height, width = image.shape[:2]
        ow, oh = regions['frameSize']
        def scale(box):
            return [round(value * (width / ow if i % 2 == 0 else height / oh)) for i, value in enumerate(box)]
        for box in boxes:
            x1, y1, x2, y2 = scale(box)
            cv.rectangle(image, (x1, y1), (x2, y2), (205, 205, 40), 2)
            cv.putText(image, 'person', (x1 + 3, max(16, y1 - 4)), cv.FONT_HERSHEY_SIMPLEX, .54, (205, 205, 40), 2)
        for table, box in regions['tables'].items():
            if box is None:
                continue
            x1, y1, x2, y2 = scale(box)
            color = PREVIEW_COLORS[tables[table]['phase']]
            cv.rectangle(image, (x1, y1), (x2, y2), color, 2)
            cv.putText(image, 'Table ' + table, (x1 + 4, max(18, y1 + 18)), cv.FONT_HERSHEY_SIMPLEX, .52, color, 2)
        status = 'Local preview (no recording)'
    else:
        image = np.zeros((240, 600, 3), dtype=np.uint8)
        status = 'Camera disconnected / waiting for new frames' if sample is None else 'Frame size changed / recalibrate table areas'
    panel = np.zeros((112, max(560, image.shape[1]), 3), dtype=np.uint8)
    cv.putText(panel, status, (10, 18), cv.FONT_HERSHEY_SIMPLEX, .53, (220, 220, 220), 1)
    cv.putText(panel, 'Sync: pending retry (30s)' if failed else 'Sync: 30s  Target: 28 fps  Table sample: 1s', (10, 40), cv.FONT_HERSHEY_SIMPLEX, .53, (195, 195, 195), 1)
    for row, table in enumerate(TABLES):
        item = tables[table]
        line = f"Table {table}: {item['phase']}  {hhmmss(item['elapsedMs'])}"
        cv.putText(panel, line, (10, 61 + row * 20), cv.FONT_HERSHEY_SIMPLEX, .53, PREVIEW_COLORS[item['phase']], 1)
    canvas = np.zeros((112 + image.shape[0], panel.shape[1], 3), dtype=np.uint8)
    canvas[:112] = panel
    canvas[112:, :image.shape[1]] = image
    return canvas


def run(args):
    token = os.environ.get('TABLE_OCCUPANCY_TOKEN', '')
    if not re.fullmatch(r'[\x21-\x7e]{32,256}', token):
        raise ValueError('請設定隔離企業端相同的 TABLE_OCCUPANCY_TOKEN。')
    model_path = local_path(args.model, {'.pt', '.onnx'})
    source = camera_source(args)
    regions = read_config(local_path(args.config, {'.json'}), source)
    cv, np = load_camera_opencv()
    with tempfile.TemporaryDirectory(prefix='table-camera-yolo-') as settings_dir:
        model = make_model(model_path, settings_dir)
        with FrameReader(cv, source) as reader:
            stop = threading.Event()
            monitor = TableMonitor(regions)
            publisher = TablePublisher(args.port, token, monitor)
            detector = lambda frame: predict_people(model, frame, args.confidence)
            sample = lambda: monitor.step(reader.get(time.monotonic()), detector)
            workers = [threading.Thread(target=run_periodic, args=(stop, interval, work), daemon=True)
                       for interval, work in ((DETECTION_INTERVAL_SECONDS, sample), (SYNC_INTERVAL_SECONDS, publisher.sync))]
            try:
                cv.namedWindow(WINDOW, cv.WINDOW_NORMAL)
                for worker in workers:
                    worker.start()
                while True:
                    now = time.monotonic()
                    tables, boxes = monitor.current(now)
                    cv.imshow(WINDOW, draw_preview(cv, np, reader.get(now), regions, tables, boxes, publisher.failed))
                    if cv.waitKey(30) & 0xFF in {27, ord('q'), ord('Q')} or cv.getWindowProperty(WINDOW, cv.WND_PROP_VISIBLE) < 1:
                        break
            finally:
                stop.set()
                cv.destroyAllWindows()
                for worker in workers:
                    if worker.ident is not None:
                        worker.join(timeout=3.25)
                publisher.release()


def parse_args(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='command', required=True)
    for name, handler in (('calibrate', calibrate), ('run', run)):
        command = commands.add_parser(name)
        camera = command.add_mutually_exclusive_group(required=True)
        camera.add_argument('--webcam', type=int, metavar='INDEX')
        camera.add_argument('--rtsp', action='store_true', help='read TABLE_CAMERA_RTSP or prompt without echo')
        command.add_argument('--config', required=True)
        command.add_argument('--port', type=int, required=True)
        command.set_defaults(handler=handler)
        if name == 'run':
            command.add_argument('--model', required=True)
            command.add_argument('--confidence', type=float, default=.5)
    args = parser.parse_args(argv)
    if not 1024 <= args.port <= 65535 or args.port in RESERVED_SERVER_PORTS:
        parser.error('--port 必須是 1024～65535 的試用埠，不可使用 4173 或 6767。')
    if args.webcam is not None and not 0 <= args.webcam <= 31:
        parser.error('--webcam 必須是 0～31 的相機索引。')
    if args.command == 'run' and not .1 <= args.confidence <= .99:
        parser.error('--confidence 必須介於 0.1 和 0.99。')
    return args


def main():
    args = parse_args()
    try:
        args.handler(args)
    except KeyboardInterrupt:
        return 130
    except Exception as error:
        message = str(error) if type(error) is ValueError else '無法完成即時攝影機操作，請檢查本機來源、設定與服務模式。'
        print(f'中止：{message}', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
