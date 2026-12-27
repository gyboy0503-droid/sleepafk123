"""Anonymous table timing from fresh, monotonic camera observations."""

from math import isfinite
from uuid import uuid4


ARRIVAL_SECONDS = 180
EMPTY_SAMPLES_TO_RESET = 6
MAX_SAMPLE_GAP_SECONDS = 5
_VALID_STATUSES = ('present', 'absent', 'unknown')


def _require_monotonic_time(now):
    if isinstance(now, bool) or not isinstance(now, (int, float)) or not isfinite(now) or now < 0:
        raise ValueError('Monotonic time must be a finite, nonnegative number of seconds.')


class LiveTableState:
    """State for one table; each accepted sample must represent a different frame."""

    def __init__(self):
        self._last_observed_at = None
        self._last_status = 'unknown'
        self._waiting_since = None
        self._round_started_at = None
        self._round_id = None
        self._empty_samples = 0
        self._clear_confirmed = False

    def observe(self, status, now):
        """Apply one fresh sample. Duplicate or older observations are ignored."""
        if status not in _VALID_STATUSES:
            raise ValueError('Observation must be present, absent or unknown.')
        _require_monotonic_time(now)
        previous = self._last_observed_at
        if previous is not None and now <= previous:
            return

        self._last_observed_at = now
        self._last_status = status
        if status == 'unknown' or (previous is not None and now - previous > MAX_SAMPLE_GAP_SECONDS):
            self._waiting_since = None
            self._empty_samples = 0

        if status == 'unknown':
            return
        if status == 'absent':
            self._waiting_since = None
            if self._empty_samples < EMPTY_SAMPLES_TO_RESET:
                self._empty_samples += 1
                if self._empty_samples == EMPTY_SAMPLES_TO_RESET:
                    self._round_started_at = None
                    self._round_id = None
                    self._clear_confirmed = True
            return

        self._empty_samples = 0
        if self._round_id is None:
            if self._waiting_since is None:
                self._waiting_since = now
            elif now - self._waiting_since >= ARRIVAL_SECONDS:
                self._round_started_at = self._waiting_since
                self._round_id = str(uuid4())
                self._waiting_since = None
                self._clear_confirmed = False

    def snapshot(self, now):
        """Project display/transport state without advancing the sample history."""
        _require_monotonic_time(now)
        if (self._last_observed_at is None or not 0 <= now - self._last_observed_at <= MAX_SAMPLE_GAP_SECONDS
                or self._last_status == 'unknown'):
            phase = 'unknown'
        elif self._round_id is not None:
            phase = 'dining'
        elif self._waiting_since is not None:
            phase = 'waiting'
        else:
            phase = 'empty'
        elapsed_ms = 0 if self._round_started_at is None else max(0, int((now - self._round_started_at) * 1000))
        # The evidence survives a quick new arrival between transport intervals.
        # A disconnected sender must never be able to clear the server timer.
        return {'phase': phase, 'elapsedMs': elapsed_ms, 'roundId': self._round_id,
                'clear': phase != 'unknown' and self._clear_confirmed}

    def confirmation_elapsed_ms(self, now):
        """Display the fresh arrival confirmation separately from the live report."""
        if self.snapshot(now)['phase'] != 'waiting':
            return 0
        return min(ARRIVAL_SECONDS * 1000, max(0, int((now - self._waiting_since) * 1000)))
