import json
from pathlib import Path
import sys
from types import SimpleNamespace
import tempfile
import unittest
from unittest.mock import Mock, patch

import web_camera as web


class WebCameraTests(unittest.TestCase):
    def fixture(self, folder):
        events = []
        # An older Node server can still pass its previous weight when it spawns a fresh worker.
        camera = web.WebCamera({'source': {'kind': 'webcam', 'index': 0},
                                'config': str(Path(folder) / 'tables.json'),
                                'model': str(Path(folder) / 'yolo26n.pt')}, events.append)
        frame = SimpleNamespace(shape=(360, 640, 3))
        regions = {'frameSize': [640, 360], 'tables': {'1': [10, 20, 200, 300], '2': None, '3': None}}
        return camera, events, frame, regions

    def test_save_rechecks_frame_size_revision_and_preserves_prior_regions(self):
        with tempfile.TemporaryDirectory() as folder:
            camera, events, frame, regions = self.fixture(folder)
            camera.command({'id': 'save', 'action': 'save', 'regions': regions, 'configRevision': 0}, (1, 0, frame), None, folder)
            self.assertTrue(events[-1]['ok'])
            saved = camera.config.read_bytes()
            for command, sample in [
                ({'action': 'save', 'regions': regions, 'configRevision': 0}, (2, 1, frame)),
                ({'action': 'save', 'regions': regions, 'configRevision': 1}, (3, 2, SimpleNamespace(shape=(180, 320, 3)))),
                ({'action': 'save', 'regions': regions, 'configRevision': 1}, None),
            ]:
                camera.command(command, sample, None, folder)
                self.assertFalse(events[-1]['ok'])
                self.assertEqual(camera.config.read_bytes(), saved)
            self.assertEqual(set(json.loads(saved)), {'sourceKey', 'regions'})

    def test_new_table_is_saved_after_preview_already_started(self):
        with tempfile.TemporaryDirectory() as folder:
            camera, events, frame, regions = self.fixture(folder)
            camera.command({'id': 'first', 'action': 'save', 'regions': regions, 'configRevision': 0},
                           (1, 0, frame), None, folder)
            self.assertTrue(events[-1]['ok'])
            updated = {**regions, 'tables': {**regions['tables'], '12': [300, 10, 500, 300]}}
            camera.command({'id': 'second', 'action': 'save', 'regions': updated, 'configRevision': 1,
                            'tableNumbers': [1, 2, 3, 12]}, (2, 1, frame), None, folder)
            self.assertTrue(events[-1]['ok'])
            self.assertEqual(json.loads(camera.config.read_bytes())['regions'], updated)
            monitor = web.TableMonitor(updated)
            monitor.step((1, 0, frame), lambda _: [(315, 25, 375, 60)], lambda: 0)
            self.assertEqual(monitor.current(0)[0]['12']['phase'], 'waiting')
            monitor.step(None, lambda _: [], lambda: 2)
            self.assertEqual(monitor.current(2)[0]['12']['phase'], 'unknown')

    def test_model_is_loaded_only_after_start_and_errors_return_a_safe_message(self):
        with tempfile.TemporaryDirectory() as folder:
            camera, events, frame, regions = self.fixture(folder)
            self.assertIsNone(camera.model)
            camera.regions = regions
            with patch.object(web, 'make_seat_model', side_effect=RuntimeError('secret-rtsp-fixture')) as load:
                camera.command({'action': 'detect'}, (1, 0, frame), None, folder)
            load.assert_called_once_with(web.DEFAULT_SEAT_MODEL, folder)
            self.assertEqual(camera.mode, 'preview')
            self.assertFalse(events[-1]['ok'])
            self.assertNotIn('secret-rtsp-fixture', json.dumps(events))

    def test_person_trial_loads_the_official_model_and_times_person_contact(self):
        with tempfile.TemporaryDirectory() as folder:
            _, events, frame, regions = self.fixture(folder)
            camera = web.WebCamera({'source': {'kind': 'webcam', 'index': 0},
                                    'config': str(Path(folder) / 'tables.json'), 'modelKind': 'person'}, events.append)
            camera.regions = regions
            mocked_torch = SimpleNamespace(cuda=SimpleNamespace(is_available=lambda: False))
            with (patch.dict(sys.modules, {'torch': mocked_torch}),
                  patch.object(web, 'make_model', return_value=object()) as person_loader,
                  patch.object(web, 'make_seat_model') as seat_loader,
                  patch.object(web, 'predict_people', return_value=[(150, 250, 600, 355)]) as people):
                camera.command({'action': 'detect'}, (1, 0, frame), None, folder)
                person_loader.assert_called_once_with(web.DEFAULT_PERSON_MODEL, folder)
                seat_loader.assert_not_called()
                for at in range(181):
                    camera.monitor.step((at, at, frame), camera.predict, clock=lambda: at)
                people.assert_called_with(camera.model, frame, .5, 'cpu')
                tables, boxes = camera.monitor.current(180)
                self.assertEqual([item.label for item in boxes], ['person'])
                self.assertEqual(tables['1']['phase'], 'dining')
                self.assertEqual(tables['1']['elapsedMs'], 180_000)

    def test_customer_staff_model_displays_both_labels_and_times_only_customer_contact(self):
        with tempfile.TemporaryDirectory() as folder:
            _, events, frame, regions = self.fixture(folder)
            camera = web.WebCamera({'source': {'kind': 'webcam', 'index': 0},
                                    'config': str(Path(folder) / 'tables.json'), 'modelKind': 'customer-staff'}, events.append)
            regions['tables']['2'] = [300, 10, 500, 300]
            camera.regions = regions
            mocked_torch = SimpleNamespace(cuda=SimpleNamespace(is_available=lambda: False))
            model = Mock(names={0: 'Customer', 1: 'Staff'})
            vectors = Mock()
            vectors.cls.tolist.return_value = [0, 1]
            # Customer touches the right edge of table 1. Staff overlaps both tables.
            vectors.xyxy.tolist.return_value = [[200, 50, 260, 200], [150, 10, 500, 300]]
            vectors.conf.tolist.return_value = [.8, .9]
            model.predict.return_value = [SimpleNamespace(boxes=vectors)]
            with (patch.dict(sys.modules, {'torch': mocked_torch}),
                  patch.object(web, 'make_customer_staff_model', return_value=model) as load):
                camera.command({'action': 'detect'}, (1, 0, frame), None, folder)
            self.assertTrue(events[-1]['ok'])
            load.assert_called_once_with(web.DEFAULT_CUSTOMER_STAFF_MODEL, folder)
            for at in range(181):
                camera.monitor.step((at, at, frame), camera.predict, clock=lambda: at)
            tables, boxes = camera.monitor.current(180)
            self.assertEqual([item.label for item in boxes], ['Customer', 'Staff'])
            self.assertEqual(tables['1']['phase'], 'dining')
            self.assertEqual(tables['1']['elapsedMs'], 180_000)
            self.assertEqual(tables['2']['phase'], 'empty')

            vectors.cls.tolist.return_value = [1]
            vectors.xyxy.tolist.return_value = [[150, 10, 500, 300]]
            vectors.conf.tolist.return_value = [.9]
            for at in range(181, 187):
                camera.monitor.step((at, at, frame), camera.predict, clock=lambda: at)
                if at < 186:
                    self.assertEqual(camera.monitor.current(at)[0]['1']['phase'], 'dining')
            cleared, boxes = camera.monitor.current(186)
            self.assertEqual([item.label for item in boxes], ['Staff'])
            self.assertEqual(cleared['1'], {'phase': 'empty', 'elapsedMs': 0, 'roundId': None, 'clear': True})

    def test_table_sync_stays_on_30_seconds_independent_of_preview_rate(self):
        with tempfile.TemporaryDirectory() as folder:
            camera, events, _, _ = self.fixture(folder)
            camera.monitor = Mock()
            camera.monitor.current.return_value = ({'1': {'phase': 'unknown'}}, ())
            for index in range(60 * 28 + 1):
                camera.tick(None, None, index / 28)
            self.assertEqual(len([event for event in events if event['type'] == 'tables']), 3)
            self.assertEqual(camera.last_sync, 60)

    def test_phase_changes_publish_immediately_without_waiting_for_the_heartbeat(self):
        with tempfile.TemporaryDirectory() as folder:
            camera, events, frame, regions = self.fixture(folder)
            camera.monitor = web.TableMonitor(regions, boxes=web.occupied_seat_boxes)
            original_step = camera.monitor.step
            occupied = [web.Detection('occupied_seat', (150, 250, 600, 355))]
            with (patch.object(camera, 'predict', return_value=occupied),
                  patch.object(web.time, 'monotonic') as clock,
                  patch.object(camera.monitor, 'step', side_effect=lambda sample, predict:
                               original_step(sample, predict, clock=lambda: clock.return_value))):
                clock.return_value = 0
                camera.tick(None, None, 0)
                for at in range(1, 183):
                    clock.return_value = at
                    # Skip image encoding; the tested boundary is the table publisher.
                    camera.last_frame = at
                    camera.tick((at, at, frame), None, at)
                    if at == 2:
                        self.assertEqual(camera.status(at)['confirmationMs']['1'], 1000)
            reports = [event['tables']['1']['phase'] for event in events if event['type'] == 'tables']
            self.assertEqual(reports[:2], ['unknown', 'waiting'])
            self.assertEqual(reports[-1], 'dining')
            self.assertEqual(camera.last_sync, 181)

    def test_fps_measures_completed_predictions_and_drops_to_zero_after_stall(self):
        with tempfile.TemporaryDirectory() as folder:
            camera, _, _, _ = self.fixture(folder)
            camera.predictions.extend(index / 28 for index in range(1, 57))
            self.assertEqual(camera.status(2)['actualFps'], 28)
            self.assertEqual(camera.status(4.1)['actualFps'], 0)


if __name__ == '__main__':
    unittest.main()
