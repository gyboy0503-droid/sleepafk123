import contextlib
import hashlib
import io
import json
from pathlib import Path
from types import SimpleNamespace
import tempfile
import unittest
from unittest.mock import Mock, patch

import live_camera as live


class TableCameraTests(unittest.TestCase):
    def test_bundled_models_reject_swapped_and_missing_weights(self):
        self.assertEqual(live.DEFAULT_PERSON_MODEL.name, 'yolo26n.onnx')
        self.assertEqual(live.DEFAULT_SEAT_MODEL.name, 'seat-best.onnx')
        with tempfile.TemporaryDirectory() as folder:
            for loader, wrong in ((live.make_seat_model, live.DEFAULT_PERSON_MODEL),
                                  (live.make_model, live.DEFAULT_SEAT_MODEL)):
                with self.assertRaisesRegex(ValueError, 'SHA256'):
                    loader(wrong, folder)
                with self.assertRaisesRegex(ValueError, '缺少辨識模型'):
                    loader(Path(folder) / 'missing.onnx', folder)

    def test_portable_models_run_on_rectangular_camera_images(self):
        try:
            import cv2
            import numpy as np
            import onnxruntime
        except ImportError:
            self.skipTest('Install the Windows camera runtime to exercise bundled models')
        frame = np.zeros((360, 640, 3), dtype=np.uint8)
        with tempfile.TemporaryDirectory() as folder:
            seat = live.make_seat_model(live.DEFAULT_SEAT_MODEL, folder)
            person = live.make_model(live.DEFAULT_PERSON_MODEL, folder)
            self.assertEqual(seat.names, ('empty_seat', 'occupied_seat'))
            self.assertEqual(person.names, ('person',))
            self.assertEqual(live.predict_seats(seat, frame), [])
            self.assertEqual(live.predict_people(person, frame, .5), [])

    def test_large_person_box_starts_each_overlapping_desk_after_three_minutes(self):
        regions = {'frameSize': [1120, 960], 'tables': {
            '1': [406, 284, 749, 503], '2': [876, 342, 1064, 515],
            '3': [542, 563, 852, 747], '17': [1105, 10, 1119, 40], '18': None,
        }}
        monitor = live.TableMonitor(regions)
        frame = SimpleNamespace(shape=(960, 1120, 3))
        person = [(45, 80, 1101, 930)]
        for at in range(181):
            monitor.step((at, at, frame), lambda _: person, clock=lambda: at)
            if at == 179:
                self.assertEqual(monitor.current(at)[0]['1']['phase'], 'waiting')
        tables, _ = monitor.current(180)
        self.assertEqual([tables[str(table)]['phase'] for table in (1, 2, 3)], ['dining'] * 3)
        self.assertEqual([tables[str(table)]['elapsedMs'] for table in (1, 2, 3)], [180_000] * 3)
        self.assertEqual(tables['17']['phase'], 'empty')
        self.assertEqual(tables['18']['phase'], 'unknown')
        for at in range(181, 187):
            monitor.step((at, at, frame), lambda _: [], clock=lambda: at)
            if at < 186:
                self.assertEqual(monitor.current(at)[0]['1']['phase'], 'dining')
        self.assertEqual(monitor.current(186)[0]['1']['elapsedMs'], 0)
        self.assertTrue(monitor.current(186)[0]['1']['clear'])

    def test_cli_never_implicitly_selects_camera_or_formal_port(self):
        base = ['calibrate', '--config', 'tables.json', '--port', '4195']
        self.assertEqual(live.parse_args(base + ['--webcam', '0']).webcam, 0)
        self.assertTrue(live.parse_args(base + ['--rtsp']).rtsp)
        with contextlib.redirect_stderr(io.StringIO()):
            for args in (base, base + ['--rtsp', '--webcam', '0'], base + ['--webcam', '-1'],
                         [*base[:-1], '4173', '--webcam', '0']):
                with self.assertRaises(SystemExit):
                    live.parse_args(args)

    def test_rtsp_password_is_not_stored_in_the_table_config_and_source_switch_requires_new_areas(self):
        args = SimpleNamespace(webcam=None)
        private = 'rtsp://staff:private-fixture@192.0.2.40:554/stream'
        with patch.dict(live.os.environ, {'TABLE_CAMERA_RTSP': private}):
            source = live.camera_source(args)
        with patch.dict(live.os.environ, {'TABLE_CAMERA_RTSP': private.replace('private-fixture', 'rotated')}):
            rotated = live.camera_source(args)
        self.assertEqual(source.key, rotated.key)
        self.assertNotIn(private, repr(source))
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / '桌框.json'
            data = {'frameSize': [100, 50], 'tables': {'1': [0, 0, 25, 50], '2': None, '3': None}}
            live.write_config(path, source, data)
            self.assertEqual(live.read_config(path, rotated), data)
            raw = path.read_text(encoding='utf-8')
            self.assertNotIn('private-fixture', raw)
            self.assertNotIn('192.0.2.40', raw)
            with self.assertRaises(ValueError):
                live.read_config(path, live.CameraSource(0, 'webcam-0'))

    def test_invalid_stream_is_rejected_without_disclosing_credentials(self):
        address = 'https://user:fixture@192.0.2.40/media'
        with patch.dict(live.os.environ, {'TABLE_CAMERA_RTSP': address}):
            with self.assertRaises(ValueError) as captured:
                live.camera_source(SimpleNamespace(webcam=None))
        self.assertNotIn('fixture', str(captured.exception))

    def test_only_checksum_verified_model_bytes_are_staged_before_loader(self):
        with tempfile.TemporaryDirectory() as root, tempfile.TemporaryDirectory() as staging:
            weight = Path(root) / 'yolo26n.pt'
            weight.write_bytes(b'model-test-fixture')
            with self.assertRaisesRegex(ValueError, 'SHA256'):
                live.verified_model_copy(weight, staging)
            self.assertEqual(list(Path(staging).iterdir()), [])
            correct = hashlib.sha256(b'model-test-fixture').hexdigest()
            with patch.object(live, 'OFFICIAL_MODEL_SHA256', correct):
                self.assertEqual(live.verified_model_copy(weight, staging).read_bytes(), b'model-test-fixture')

    def test_inference_requests_people_only_and_disables_files(self):
        vectors = Mock()
        vectors.cls.tolist.return_value = [0, 1, 0]
        vectors.xyxy.tolist.return_value = [[1, 2, 3, 4], [2, 3, 4, 5], [4, 4, 2, 2]]
        model = Mock()
        model.predict.return_value = [SimpleNamespace(boxes=vectors)]
        frame = object()
        self.assertEqual(live.predict_people(model, frame, .5), [(1, 2, 3, 4)])
        self.assertIs(model.predict.call_args.kwargs['source'], frame)
        self.assertEqual(model.predict.call_args.kwargs['classes'], [0])
        for option in ('save', 'save_crop', 'save_txt', 'show'):
            self.assertFalse(model.predict.call_args.kwargs[option])

    def test_seat_predictions_display_both_labels_and_only_occupied_boxes_feed_timing(self):
        model = Mock(names={0: 'occupied_seat', 1: 'empty_seat'})
        vectors = Mock()
        vectors.cls.tolist.return_value = [1, 0, 99]
        vectors.xyxy.tolist.return_value = [[0, 0, 12, 12], [26, 0, 40, 12], [2, 3, 4, 5]]
        vectors.conf.tolist.return_value = [.8, .9, .9]
        model.predict.return_value = [SimpleNamespace(boxes=vectors)]
        detections = live.predict_seats(model, object())
        self.assertEqual([item.label for item in detections], ['empty_seat', 'occupied_seat'])
        self.assertEqual(model.predict.call_args.kwargs['classes'], [0, 1])
        self.assertEqual(live.occupied_seat_boxes(detections), [(26, 0, 40, 12)])
        regions = {'frameSize': [100, 50], 'tables': {'1': [0, 0, 25, 50], '17': [25, 0, 50, 50]}}
        monitor = live.TableMonitor(regions, boxes=live.occupied_seat_boxes)
        frame = SimpleNamespace(shape=(50, 100, 3))
        for at in range(181):
            monitor.step((at, at, frame), lambda _: detections, clock=lambda: at)
        tables, preview_boxes = monitor.current(180)
        self.assertEqual(preview_boxes, detections)
        self.assertEqual(tables['1']['phase'], 'empty')
        self.assertEqual(tables['17']['elapsedMs'], 180_000)
        self.assertEqual(tables['17']['phase'], 'dining')

    def test_contact_includes_touching_edges_but_excludes_separated_boxes_and_empty_seats(self):
        regions = {'1': [10, 10, 20, 20], '2': [21, 10, 30, 20], '3': None}
        self.assertEqual(live.box_occupancy([(0, 0, 10, 10)], regions),
                         {'1': 'present', '2': 'absent', '3': 'unknown'})
        self.assertEqual(live.box_occupancy([(0, 0, 9.9, 9.9)], regions)['1'], 'absent')
        detected = [live.Detection('empty_seat', (0, 0, 50, 50)),
                    live.Detection('occupied_seat', (0, 0, 10, 10))]
        self.assertEqual(live.box_occupancy(live.occupied_seat_boxes(detected), regions)['2'], 'absent')

    def test_custom_models_reject_unverified_checkpoints_before_deserialization(self):
        models = ((live.SEAT_MODEL_NAME, live.make_seat_model),
                  (live.CUSTOMER_STAFF_MODEL_NAME, live.make_customer_staff_model))
        for filename, make_model in models:
            with (self.subTest(filename=filename), tempfile.TemporaryDirectory() as root,
                  tempfile.TemporaryDirectory() as staging):
                weight = Path(root) / filename
                weight.write_bytes(b'not-the-user-checkpoint')
                with patch.object(live, '_load_model') as load:
                    with self.assertRaisesRegex(ValueError, 'SHA256'):
                        make_model(weight, staging)
                    load.assert_not_called()

    def test_camera_bridge_preserves_occupancy_across_dropped_frame_then_clears_after_six_distinct_empty_samples(self):
        regions = {'frameSize': [100, 50], 'tables': {'1': [0, 0, 25, 50], '2': [25, 0, 50, 50], '3': None}}
        receiver = live.TableMonitor(regions)
        frame = SimpleNamespace(shape=(50, 100, 3))
        first_seat = Mock(return_value=[(1, 1, 8, 8)])
        absent = Mock(return_value=[])
        for at in range(181):
            receiver.step((at, at, frame), first_seat, lambda: at)
        tables, _ = receiver.current(180)
        self.assertEqual([tables[str(x)]['phase'] for x in (1, 2, 3)], ['dining', 'empty', 'unknown'])
        self.assertGreaterEqual(tables['1']['elapsedMs'], 180000)
        receiver.step((180, 180, frame), absent, lambda: 181)
        self.assertFalse(absent.called)
        self.assertEqual(receiver.current(181)[0]['1']['phase'], 'dining')
        self.assertEqual(receiver.current(181)[0]['1']['roundId'], tables['1']['roundId'])
        for at in range(182, 187):
            receiver.step((at, at, frame), absent, lambda: at)
        self.assertEqual(receiver.current(186)[0]['1']['phase'], 'dining')
        receiver.step((187, 187, frame), absent, lambda: 187)
        self.assertEqual(receiver.current(187)[0]['1'], {'phase': 'empty', 'elapsedMs': 0, 'roundId': None, 'clear': True})

    def test_incompatible_capture_or_model_error_becomes_unknown(self):
        regions = {'frameSize': [100, 50], 'tables': {'1': [0, 0, 25, 50], '2': None, '3': None}}
        receiver = live.TableMonitor(regions)
        model = Mock(side_effect=RuntimeError('fixture'))
        receiver.step((1, 1, SimpleNamespace(shape=(100, 100, 3))), model, lambda: 1)
        self.assertFalse(model.called)
        receiver.step((2, 2, SimpleNamespace(shape=(50, 100, 3))), model, lambda: 2)
        self.assertTrue(model.called)
        self.assertEqual(receiver.current(2)[0]['1']['phase'], 'unknown')

    def test_publisher_contains_only_anonymous_table_state_and_releases_without_clearing(self):
        with patch.object(live, 'post_json', return_value=(200, None)) as send:
            receiver = live.TableMonitor({'frameSize': [100, 50], 'tables': {'1': [0, 0, 25, 50], '2': None, '3': None}})
            publisher = live.TablePublisher(4195, 'some-fixture', receiver)
            publisher.sync()
            publisher.sync()
            publisher.release()
        one, two, release = send.call_args_list
        self.assertEqual(one.args[:2], (4195, live.LIVE_PATH))
        self.assertEqual(set(one.args[2]), {'sourceId', 'sequence', 'tables'})
        self.assertEqual([one.args[2]['sequence'], two.args[2]['sequence']], [1, 2])
        self.assertEqual(one.args[2]['tables']['1']['phase'], 'unknown')
        self.assertEqual(one.kwargs, {'Authorization': 'Bearer some-fixture'})
        self.assertNotIn('some-fixture', json.dumps(one.args[2]))
        self.assertEqual(release.args[1:], (live.LIVE_PATH + '/release', {'sourceId': one.args[2]['sourceId']}))

    def test_late_period_never_bursts_and_sync_runs_on_its_own_30_second_clock(self):
        class Clock:
            elapsed = 0
            done = False
            def is_set(self):
                return self.done
            def wait(self, delay):
                self.elapsed += delay
                return self.done

        def samples(interval, first_cost, jitter):
            clock = Clock()
            starts = []
            def work():
                starts.append(clock.elapsed)
                if len(starts) == 1:
                    clock.elapsed += first_cost
                if len(starts) == 3:
                    clock.done = True
            def wait(delay):
                return clock.wait(delay + (jitter if not starts else 0))
            live.run_periodic(SimpleNamespace(is_set=clock.is_set, wait=wait), interval, work, lambda: clock.elapsed)
            return starts

        self.assertEqual(samples(live.SYNC_INTERVAL_SECONDS, 2, 0), [0, 30, 60])
        fast = samples(live.DETECTION_INTERVAL_SECONDS, 0, .8)
        self.assertAlmostEqual(fast[1] - fast[0], 1 / 28)
        self.assertAlmostEqual(fast[2] - fast[1], 1 / 28)
        late = samples(live.DETECTION_INTERVAL_SECONDS, 1.5, 0)
        self.assertGreater(late[1], 1.5)
        self.assertAlmostEqual(late[2] - late[1], 1 / 28)

    def test_28_fps_keeps_three_minute_arrival_and_six_one_second_empty_observations(self):
        regions = {'frameSize': [100, 50], 'tables': {'1': [0, 0, 25, 50], '2': None, '3': None}}
        monitor = live.TableMonitor(regions)
        frame = SimpleNamespace(shape=(50, 100, 3))
        people = Mock(return_value=[(1, 1, 8, 8)])
        for index in range(180 * 28 + 1):
            at = index / 28
            monitor.step((index, at, frame), people, lambda: at)
            # Re-polling the same camera sample must not break arrival evidence.
            monitor.step((index, at, frame), people, lambda: at + .001)
        self.assertEqual(people.call_count, 180 * 28 + 1)
        confirmed = monitor.current(180)[0]['1']
        self.assertEqual(confirmed['phase'], 'dining')
        self.assertEqual(confirmed['elapsedMs'], 180000)
        for index in range(180 * 28 + 1, 186 * 28):
            at = index / 28
            monitor.step((index, at, frame), lambda _: [], lambda: at)
        self.assertEqual(monitor.current(at)[0]['1']['roundId'], confirmed['roundId'])
        monitor.step((186 * 28, 186, frame), lambda _: [], lambda: 186)
        self.assertTrue(monitor.current(186)[0]['1']['clear'])
        self.assertEqual(monitor.current(186)[0]['1']['elapsedMs'], 0)

    def test_faster_polls_do_not_turn_stale_frame_or_failed_inference_into_empty_evidence(self):
        regions = {'frameSize': [100, 50], 'tables': {'1': [0, 0, 25, 50], '2': None, '3': None}}
        monitor = live.TableMonitor(regions)
        frame = SimpleNamespace(shape=(50, 100, 3))
        people = lambda _: [(1, 1, 8, 8)]
        for at in range(181):
            monitor.step((at, at, frame), people, lambda: at)
        saved = monitor.current(180)[0]['1']['roundId']
        monitor.step((180, 180, frame), people, lambda: 183)
        self.assertEqual(monitor.current(183)[0]['1']['phase'], 'unknown')
        broken = Mock(side_effect=RuntimeError('synthetic inference failure'))
        for index in range(168):
            at = 184 + index / 28
            monitor.step((200 + index, at, frame), broken, lambda: at)
        state = monitor.current(at)[0]['1']
        self.assertFalse(state['clear'])
        self.assertEqual(state['roundId'], saved)

    def test_admin_cookie_is_checked_before_opening_camera_and_before_saving(self):
        frame = SimpleNamespace(shape=(50, 100, 3))
        reader = Mock()
        reader.get.return_value = (1, 0, frame)
        # OpenCV 5 on Windows has no setLogLevel; a loose Mock would hide it.
        cv = SimpleNamespace(destroyAllWindows=Mock())
        region = {'frameSize': [100, 50], 'tables': {'1': [0, 0, 25, 50], '2': None, '3': None}}
        calls = []
        dummy_reader = contextlib.nullcontext(reader)
        with (tempfile.TemporaryDirectory() as folder,
              patch.object(live, 'admin_login', return_value='cookie'),
              patch.object(live, 'authorize_config', side_effect=lambda *_: calls.append('is-admin')),
              patch.object(live, 'load_opencv', return_value=(cv, None)),
              patch.object(live, 'FrameReader', side_effect=lambda *_: (calls.append('open-camera'), dummy_reader)[1]),
              patch.object(live, 'choose_regions', return_value=region),
              patch.object(live, 'write_config', side_effect=lambda *_: calls.append('write')),
              patch.object(live, 'post_json', return_value=(200, None)),
              patch('builtins.input', return_value='yes'),
              contextlib.redirect_stdout(io.StringIO())):
            live.calibrate(SimpleNamespace(config=str(Path(folder) / 'tables.json'), port=4195, webcam=0))
        self.assertEqual(calls, ['is-admin', 'open-camera', 'is-admin', 'write'])


if __name__ == '__main__':
    unittest.main()
