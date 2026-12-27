"""Auto-timer acceptance only: deterministic frames and detections, real clocks."""

import sys
import time
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'tools' / 'table-occupancy'))
import web_camera as web
from live_camera import Detection

empty_marker = Path(sys.argv[1])


class SyntheticReader:
    def __init__(self, cv, source):
        import numpy as np
        self.sequence = 0
        self.frame = np.full((360, 640, 3), (36, 46, 54), dtype=np.uint8)
        cv.putText(self.frame, 'SYNTHETIC AUTO-TIMER ACCEPTANCE', (20, 28), cv.FONT_HERSHEY_SIMPLEX,
                   .55, (235, 235, 235), 1)

    def __enter__(self):
        return self

    def __exit__(self, *_):
        pass

    def get(self, _now):
        self.sequence += 1
        return self.sequence, time.monotonic(), self.frame


def people(*_args, **_kwargs):
    return [] if empty_marker.exists() else [(20, 35, 620, 340)]


def seats(*_args, **_kwargs):
    label = 'empty_seat' if empty_marker.exists() else 'occupied_seat'
    return [Detection(label, (20, 35, 620, 340), 1.0)]


web.FrameReader = SyntheticReader
web.make_model = lambda *_args, **_kwargs: object()
web.make_seat_model = lambda *_args, **_kwargs: object()
web.predict_people = people
web.predict_seats = seats
sys.modules['torch'] = SimpleNamespace(cuda=SimpleNamespace(is_available=lambda: False))
raise SystemExit(web.main())
