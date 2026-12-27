"""Run the bundled YOLO detection graphs on CPU without a training environment."""

import hashlib
from pathlib import Path

MODELS = Path(__file__).resolve().parents[2] / 'models'
SEAT_MODEL = MODELS / 'seat-best.onnx'
PERSON_MODEL = MODELS / 'yolo26n.onnx'

# The exported graph accepts rectangular inputs in multiples of the model stride.
class PortableDetector:
    def __init__(self, path, *, person=False):
        expected = ('ed9131590ef106889721dd8febf84881cbaef3da33a189db11e004a4159a3ba8' if person else
                    '17a4e664db0b9361987b3ddf8421fadec08871815177d99a60fffcfabc8d3cce')
        try:
            data = Path(path).read_bytes()
        except OSError:
            raise ValueError('缺少辨識模型，請完整解壓縮下載的專案。') from None
        if hashlib.sha256(data).hexdigest() != expected:
            raise ValueError('辨識模型未通過 SHA256 核對，請重新下載完整專案。')
        try:
            import onnxruntime as ort
            options = ort.SessionOptions()
            options.intra_op_num_threads = 4
            options.inter_op_num_threads = 1
            self.session = ort.InferenceSession(data, options, providers=['CPUExecutionProvider'])
        except Exception:
            raise ValueError('辨識元件無法載入，請關閉網站後重新執行啟動系統。') from None
        self.names = ('person',) if person else ('empty_seat', 'occupied_seat')
        self.output_channels = 84 if person else 6
        self.iou = .7 if person else .5

    def detect(self, frame, confidence):
        import cv2 as cv
        import numpy as np

        height, width = frame.shape[:2]
        ratio = 640 / max(height, width)
        resized = (max(1, round(width * ratio)), max(1, round(height * ratio)))
        pad_x = (-resized[0]) % 32
        pad_y = (-resized[1]) % 32
        left, top = pad_x // 2, pad_y // 2
        canvas = np.full((resized[1] + pad_y, resized[0] + pad_x, 3), 114, dtype=np.uint8)
        canvas[top:top + resized[1], left:left + resized[0]] = cv.resize(frame, resized)
        tensor = cv.dnn.blobFromImage(canvas, 1/255, swapRB=True)
        output, = self.session.run(['detections'], {'images': tensor})
        if output.shape[:2] != (1, self.output_channels) or output.ndim != 3 or not np.isfinite(output).all():
            raise ValueError('模型輸出異常，這次畫面不計入離席判斷。')

        predictions = output[0].T
        scores = predictions[:, 4:]
        classes = scores.argmax(axis=1)
        best = scores.max(axis=1)
        selected = (best > confidence) & (classes < len(self.names))
        if not selected.any():
            return []
        classes, best = classes[selected], best[selected]
        boxes = predictions[selected, :4].copy()
        boxes[:, :2] -= boxes[:, 2:] / 2
        keep = cv.dnn.NMSBoxesBatched(boxes.tolist(), best.tolist(), classes.tolist(), confidence, self.iou)
        detections = []
        for index in keep[:300]:
            x, y, w, h = map(float, boxes[index])
            x1 = max(0., (x - left) / ratio)
            y1 = max(0., (y - top) / ratio)
            x2 = min(width, (x + w - left) / ratio)
            y2 = min(height, (y + h - top) / ratio)
            if x1 < x2 and y1 < y2:
                detections.append((self.names[classes[index]], (x1, y1, x2, y2), float(best[index])))
        return detections
