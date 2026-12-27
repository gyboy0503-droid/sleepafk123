import unittest
from uuid import UUID

from live_state import LiveTableState


def observations(state, status, first, last):
    for second in range(first, last + 1):
        state.observe(status, second)


class LiveTableStateTests(unittest.TestCase):
    def setUp(self):
        self.table = LiveTableState()

    def confirmed_round(self):
        observations(self.table, 'present', 0, 180)
        return self.table.snapshot(180)['roundId']

    def test_initial_unknown_and_known_empty_are_distinct(self):
        self.assertEqual(self.table.snapshot(0), {'phase': 'unknown', 'elapsedMs': 0, 'roundId': None, 'clear': False})
        self.table.observe('absent', 1)
        self.assertEqual(self.table.snapshot(1), {'phase': 'empty', 'elapsedMs': 0, 'roundId': None, 'clear': False})

    def test_confirmation_projection_counts_only_a_fresh_waiting_window(self):
        self.assertEqual(self.table.confirmation_elapsed_ms(0), 0)
        observations(self.table, 'present', 0, 179)
        self.assertEqual(self.table.confirmation_elapsed_ms(179), 179_000)
        self.assertEqual(self.table.confirmation_elapsed_ms(185), 0)
        self.table.observe('unknown', 180)
        self.assertEqual(self.table.confirmation_elapsed_ms(180), 0)
        observations(self.table, 'present', 181, 361)
        self.assertEqual(self.table.snapshot(361)['phase'], 'dining')
        self.assertEqual(self.table.confirmation_elapsed_ms(361), 0)

    def test_three_minutes_is_elapsed_time_and_confirmation_backdates(self):
        observations(self.table, 'present', 0, 179)
        self.table.observe('present', 179.999)
        self.assertEqual(self.table.snapshot(179.999), {'phase': 'waiting', 'elapsedMs': 0, 'roundId': None, 'clear': False})
        self.table.observe('present', 180)
        confirmed = self.table.snapshot(180.250)
        self.assertEqual(confirmed['phase'], 'dining')
        self.assertEqual(confirmed['elapsedMs'], 180_250)
        self.assertEqual(UUID(confirmed['roundId']).version, 4)

    def test_only_six_consecutive_empty_samples_reset_and_new_round_gets_new_id(self):
        round_id = self.confirmed_round()
        observations(self.table, 'absent', 181, 185)
        self.assertEqual(self.table.snapshot(185), {'phase': 'dining', 'elapsedMs': 185_000, 'roundId': round_id, 'clear': False})
        self.table.observe('present', 186)
        observations(self.table, 'absent', 187, 191)
        self.assertEqual(self.table.snapshot(191)['roundId'], round_id)
        self.table.observe('absent', 192)
        self.assertEqual(self.table.snapshot(192), {'phase': 'empty', 'elapsedMs': 0, 'roundId': None, 'clear': True})
        observations(self.table, 'present', 193, 373)
        self.assertEqual(self.table.snapshot(373)['elapsedMs'], 180_000)
        self.assertNotEqual(self.table.snapshot(373)['roundId'], round_id)
        self.assertFalse(self.table.snapshot(373)['clear'])

    def test_any_absent_sample_interrupts_the_unconfirmed_arrival(self):
        observations(self.table, 'present', 0, 179)
        self.table.observe('absent', 180)
        observations(self.table, 'present', 181, 360)
        self.assertEqual(self.table.snapshot(360)['phase'], 'waiting')
        self.table.observe('present', 361)
        self.assertEqual(self.table.snapshot(361)['elapsedMs'], 180_000)

    def test_unknown_preserves_confirmed_round_but_clears_departure_count(self):
        round_id = self.confirmed_round()
        observations(self.table, 'absent', 181, 185)
        self.table.observe('unknown', 186)
        self.assertEqual(self.table.snapshot(186), {'phase': 'unknown', 'elapsedMs': 186_000, 'roundId': round_id, 'clear': False})
        observations(self.table, 'absent', 187, 191)
        self.assertEqual(self.table.snapshot(191)['roundId'], round_id)
        self.table.observe('absent', 192)
        self.assertIsNone(self.table.snapshot(192)['roundId'])

    def test_stale_camera_preserves_confirmed_elapsed_but_resets_departure_count(self):
        round_id = self.confirmed_round()
        observations(self.table, 'absent', 181, 185)
        self.assertEqual(self.table.snapshot(190)['phase'], 'dining')
        self.assertEqual(self.table.snapshot(191), {'phase': 'unknown', 'elapsedMs': 191_000, 'roundId': round_id, 'clear': False})
        observations(self.table, 'absent', 191, 195)
        self.assertEqual(self.table.snapshot(195)['roundId'], round_id)
        self.table.observe('absent', 196)
        self.assertEqual(self.table.snapshot(196)['phase'], 'empty')

    def test_unknown_and_stale_camera_require_a_new_full_arrival_window(self):
        observations(self.table, 'present', 0, 179)
        self.table.observe('unknown', 180)
        self.assertEqual(self.table.snapshot(180)['phase'], 'unknown')
        observations(self.table, 'present', 181, 360)
        self.assertEqual(self.table.snapshot(366)['phase'], 'unknown')
        observations(self.table, 'present', 366, 545)
        self.assertEqual(self.table.snapshot(545)['phase'], 'waiting')
        self.table.observe('present', 546)
        self.assertEqual(self.table.snapshot(546)['elapsedMs'], 180_000)

    def test_duplicate_or_reversed_observations_never_advance_a_streak(self):
        round_id = self.confirmed_round()
        observations(self.table, 'absent', 181, 185)
        self.table.observe('absent', 185)
        self.table.observe('absent', 184)
        self.table.observe('present', 183)
        self.assertEqual(self.table.snapshot(185)['roundId'], round_id)
        self.table.observe('absent', 186)
        self.assertEqual(self.table.snapshot(186)['phase'], 'empty')

    def test_other_tables_remain_independent(self):
        self.confirmed_round()
        empty_table, waiting_table = LiveTableState(), LiveTableState()
        empty_table.observe('absent', 180)
        waiting_table.observe('present', 180)
        self.assertEqual([x.snapshot(180)['phase'] for x in (self.table, empty_table, waiting_table)],
                         ['dining', 'empty', 'waiting'])

    def test_clear_evidence_waits_for_six_empty_samples_after_startup(self):
        observations(self.table, 'absent', 0, 4)
        self.assertFalse(self.table.snapshot(4)['clear'])
        self.table.observe('unknown', 5)
        observations(self.table, 'absent', 6, 10)
        self.assertFalse(self.table.snapshot(10)['clear'])
        self.table.observe('absent', 11)
        self.assertTrue(self.table.snapshot(11)['clear'])

    def test_clear_evidence_survives_waiting_but_is_hidden_during_unknown(self):
        observations(self.table, 'absent', 0, 5)
        self.table.observe('present', 6)
        self.assertEqual(self.table.snapshot(6), {'phase': 'waiting', 'elapsedMs': 0, 'roundId': None, 'clear': True})
        self.assertEqual(self.table.snapshot(12), {'phase': 'unknown', 'elapsedMs': 0, 'roundId': None, 'clear': False})
        self.table.observe('unknown', 12)
        self.assertFalse(self.table.snapshot(12)['clear'])
        observations(self.table, 'present', 13, 192)
        self.assertTrue(self.table.snapshot(192)['clear'])
        self.table.observe('present', 193)
        self.assertEqual(self.table.snapshot(193)['phase'], 'dining')
        self.assertFalse(self.table.snapshot(193)['clear'])

    def test_invalid_inputs_do_not_change_state(self):
        self.table.observe('present', 0)
        for status, now in [('offline', 1), ('present', float('nan')), ('present', -1), ('present', True)]:
            with self.subTest(status=status, now=now), self.assertRaises(ValueError):
                self.table.observe(status, now)
        self.assertEqual(self.table.snapshot(0)['phase'], 'waiting')


if __name__ == '__main__':
    unittest.main()
