export const TABLE_OCCUPANCY_SAMPLE_MAX_GAP_MS = 5_000;

const ARRIVAL_CONFIRMATION_MS = 60_000;
const DEPARTURE_CONFIRMATION_MS = 180_000;
const OBSERVATION_STATUSES = new Set(['present', 'absent', 'unknown']);
const INITIAL_STATE = Object.freeze({ phase: 'empty', since: null, diningSince: null, lastObservedAt: null, online: false });

export function advanceOccupancy(previous, { now, status }) {
  if (!Number.isSafeInteger(now) || now < 0 || !OBSERVATION_STATUSES.has(status)) {
    throw new TypeError('Invalid table occupancy observation');
  }

  const current = previous ?? INITIAL_STATE;
  const { lastObservedAt } = current;
  if (lastObservedAt !== null && now <= lastObservedAt) return { state: current, event: null };

  let { phase, since, diningSince } = current;
  const continuous = lastObservedAt !== null && now - lastObservedAt <= TABLE_OCCUPANCY_SAMPLE_MAX_GAP_MS;

  // A missing observation breaks confirmation but cannot end a confirmed meal.
  if (phase === 'waiting' && (!continuous || status !== 'present')) {
    phase = 'empty';
    since = null;
  }
  if (phase === 'leaving' && (!continuous || status !== 'absent')) {
    phase = 'dining';
    since = diningSince;
  }

  let event = null;
  if (status === 'present') {
    if (phase === 'empty') {
      phase = 'waiting';
      since = now;
    } else if (phase === 'waiting' && now - since >= ARRIVAL_CONFIRMATION_MS) {
      phase = 'dining';
      diningSince = since;
      event = { type: 'started', at: since };
    }
  } else if (status === 'absent') {
    if (phase === 'dining') {
      phase = 'leaving';
      since = now;
    } else if (phase === 'leaving' && now - since >= DEPARTURE_CONFIRMATION_MS) {
      event = { type: 'ended', at: since };
      phase = 'empty';
      since = null;
      diningSince = null;
    }
  }

  return { state: { phase, since, diningSince, lastObservedAt: now, online: status !== 'unknown' }, event };
}
