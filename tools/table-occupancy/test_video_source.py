from contextlib import redirect_stderr, redirect_stdout
import io
import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

import video_source as source


def fixture():
    return {'frameSize': [640, 480], 'tables': {'1': [10, 0, 170, 240], '2': [170, 0, 330, 240], '3': None}}


class VideoSourceTests(unittest.TestCase):
    def test_only_configured_seat_region_contributes(self):
        tables = source.validate_rois(fixture())['tables']
        self.assertEqual(source.occupancy([(170, 20), (90, 300)], tables),
                         {'1': 'absent', '2': 'present', '3': 'unknown'})
        self.assertEqual(source.occupancy([(10, 0), (320, 20)], tables),
                         {'1': 'present', '2': 'present', '3': 'unknown'})

    def test_invalid_and_overlapping_boxes_cannot_replace_config(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / 'tables.json'
            source.save_rois(path, fixture())
            self.assertEqual(json.loads(path.read_text(encoding='utf-8')), fixture())
            for box in ([0, 0, 640, 480], [200, 200, 641, 300], [500, 20, 500, 40], [True, 1, 40, 60]):
                wrong = fixture()
                wrong['tables']['3'] = box
                with self.assertRaises(ValueError):
                    source.save_rois(path, wrong)
                self.assertEqual(json.loads(path.read_text(encoding='utf-8')), fixture())

    def test_frame_sampling_uses_media_time_and_never_replays_a_frame(self):
        capture = Mock()
        capture.grab.side_effect = [True] * 61 + [False]
        capture.retrieve.side_effect = [(True, number) for number in range(5)]
        samples = list(source.sample_frames(capture, 30, 2))
        self.assertEqual(samples, [(0.0, 0), (0.5, 1), (1.0, 2), (1.5, 3), (2.0, 4)])

    def test_transport_hardcodes_loopback_and_sends_only_desk_state(self):
        with patch.object(source.http.client, 'HTTPConnection') as socket:
            socket.return_value.getresponse.return_value.status = 200
            source.send_sample(53919, 'fixture-not-secret-' * 2, source.UNKNOWN)
            socket.assert_called_once_with('127.0.0.1', 53919, timeout=3)
            method, path, body, headers = socket.return_value.request.call_args.args
            self.assertEqual((method, path), ('POST', '/api/table-occupancy/samples'))
            self.assertEqual(json.loads(body), {'tables': source.UNKNOWN})
            self.assertEqual(headers['Authorization'], 'Bearer ' + 'fixture-not-secret-' * 2)
            socket.return_value.close.assert_called_once()

    def test_production_port_and_remote_file_are_refused(self):
        for port in ('4173', '6767'):
            with redirect_stderr(io.StringIO()), self.assertRaises(SystemExit):
                source.parse_args(['replay', '--port', port, '--video', 'test.mp4', '--config', 'tables.json', '--model', 'model.onnx'])
        for bad_path in ('https://example.test/test.mp4', r'\\network\share\test.mp4'):
            with self.assertRaises(ValueError):
                source.local_path(bad_path, source.VIDEO_EXTENSIONS)

    def test_replay_sends_unknown_on_open_and_eof(self):
        args = SimpleNamespace(video='test.mp4', model='model.onnx', config='tables.json', port=53919, confidence=0.5, hz=1)
        capture, detector = Mock(), Mock()
        capture.get.return_value = 30
        detector.centers.return_value = [(100, 10)]
        frame = SimpleNamespace(shape=(480, 640, 3))
        with tempfile.TemporaryDirectory() as folder:
            config = Path(folder) / 'tables.json'
            source.save_rois(config, fixture())
            with (patch.object(source, 'local_path', side_effect=[Path(args.video), Path(args.model), config]),
                  patch.object(source, 'load_opencv', return_value=(Mock(), Mock())),
                  patch.object(source, 'YoloXPerson', return_value=detector),
                  patch.object(source, 'open_video', return_value=capture),
                  patch.object(source, 'sample_frames', return_value=[(0, frame)]),
                  patch.object(source, 'send_sample') as send,
                  patch.dict(source.os.environ, {'TABLE_OCCUPANCY_TOKEN': 'a' * 32}),
                  redirect_stdout(io.StringIO())):
                source.replay(args)
        capture.release.assert_called_once()
        self.assertEqual([call.args[2] for call in send.call_args_list], [
            source.UNKNOWN, {'1': 'present', '2': 'absent', '3': 'unknown'}, source.UNKNOWN,
        ])

    def test_raw_model_geometry_decodes_person_and_ignores_other_class_and_padding(self):
        try:
            cv, np = source.load_opencv()
        except ValueError:
            self.skipTest('OpenCV and NumPy are optional')
        with tempfile.TemporaryDirectory() as folder, patch.object(cv.dnn, 'readNetFromONNX', return_value=Mock()) as load:
            model = Path(folder) / '測試模型.onnx'
            model.write_bytes(b'model-bytes-for-test')
            detector = source.YoloXPerson(cv, np, model, 0.5)
            self.assertEqual(load.call_args.args[0].tobytes(), b'model-bytes-for-test')
        output = np.zeros((1, 8400, 85), dtype=np.float32)
        output[0, 0, :7] = [5, 2, 0, 0, 1, 0.8, 0.1]
        output[0, 1, :7] = [5, 2, 0, 0, 1, 0.8, 0.9]
        output[0, 2, :7] = [5, 50, 0, 0, 1, 0.8, 0.1]
        self.assertEqual(detector._centers(output, 640, 320, 1280, 640), [(80.0, 32.0)])
        with self.assertRaises(ValueError):
            detector._centers(np.zeros((1, 84, 8400)), 640, 320, 1280, 640)

    def test_real_local_video_replays_two_distinct_samples_and_then_unknown(self):
        try:
            cv, np = source.load_opencv()
        except ValueError:
            self.skipTest('OpenCV and NumPy are optional')
        with tempfile.TemporaryDirectory() as folder:
            video = Path(folder) / 'synthetic.avi'
            writer = cv.VideoWriter(str(video), cv.VideoWriter_fourcc(*'MJPG'), 5, (64, 48))
            try:
                if not writer.isOpened():
                    self.skipTest('Local OpenCV lacks the MJPG video writer')
                for brightness in (0, 85, 170, 255):
                    writer.write(np.full((48, 64, 3), brightness, dtype=np.uint8))
            finally:
                writer.release()
            path = Path(folder) / 'tables.json'
            source.save_rois(path, {'frameSize': [64, 48], 'tables': {'1': [0, 0, 32, 48], '2': [32, 0, 64, 48], '3': None}})
            placeholder = Path(folder) / 'stub.onnx'
            placeholder.touch()
            args = SimpleNamespace(video=video, model=placeholder, config=path, port=53919, confidence=0.5, hz=2)
            detector = Mock()
            detector.centers.side_effect = lambda frame: [(8, 16)] if frame.mean() < 128 else [(50, 16)]
            with (patch.object(source, 'YoloXPerson', return_value=detector),
                  patch.object(source, 'send_sample') as send,
                  patch.dict(source.os.environ, {'TABLE_OCCUPANCY_TOKEN': 'a' * 32}),
                  redirect_stdout(io.StringIO())):
                source.replay(args)
            self.assertEqual([call.args[2] for call in send.call_args_list], [
                source.UNKNOWN, {'1': 'present', '2': 'absent', '3': 'unknown'},
                {'1': 'absent', '2': 'present', '3': 'unknown'}, source.UNKNOWN,
            ])


if __name__ == '__main__':
    unittest.main()
