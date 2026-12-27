"""Browser QA only: synthetic frames/model, no hardware or network capture."""
import sys
from pathlib import Path
import time
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools' / 'table-occupancy'))
from live_camera import Detection
import web_camera as web


class SyntheticReader:
    def __init__(self, cv, source):
        # Let the real worker import OpenCV before the fixture touches NumPy.
        import numpy as np
        self.source = source
        self.sequence = 0
        self.picture = np.full((360, 640, 3), (40, 48, 58), dtype=np.uint8)
        cv.putText(self.picture, 'SYNTHETIC CAMERA - QA ONLY', (20, 35), cv.FONT_HERSHEY_SIMPLEX, .65, (230, 230, 230), 2)
        for left in [40, 250, 460]:
            cv.rectangle(self.picture, (left, 90), (left + 140, 300), (90, 115, 130), -1)
        cv.rectangle(self.picture, (80, 120), (140, 250), (190, 180, 100), -1)
        cv.rectangle(self.picture, (505, 120), (565, 235), (100, 175, 100), -1)
        if '--large-frame' in sys.argv:
            self.picture = cv.resize(self.picture, (1280, 720))

    def __enter__(self):
        return self

    def __exit__(self, *_):
        pass

    def get(self, _now):
        if self.source.value == 31:
            return None
        self.sequence += 1
        return self.sequence, time.monotonic(), self.picture


def synthetic_seats(_model, frame, *_args, **_kwargs):
    scale = frame.shape[1] / 640
    return [Detection(label, tuple(value * scale for value in box)) for label, box in (
        ('occupied_seat', (80, 120, 140, 250)),
        ('empty_seat', (505, 120, 565, 235)),
    )]


web.FrameReader = SyntheticReader
if '--real-model' not in sys.argv:
    web.make_seat_model = lambda *_args, **_kwargs: object()
    web.predict_seats = synthetic_seats
    sys.modules['torch'] = SimpleNamespace(cuda=SimpleNamespace(is_available=lambda: False))
raise SystemExit(web.main())
