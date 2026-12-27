import assert from 'node:assert/strict';
import test from 'node:test';
import { advanceOccupancy, TABLE_OCCUPANCY_SAMPLE_MAX_GAP_MS } from '../dist/table-occupancy-domain.js';

function observeRange(state, status, first, last, step = 1_000) {
  const events = [];
  for (let now = first; ; now = Math.min(now + step, last)) {
    const result = advanceOccupancy(state, { now, status });
    state = result.state;
    if (result.event) events.push(result.event);
    if (now === last) return { state, events };
  }
}

const confirmedMeal = () => observeRange(null, 'present', 0, 60_000).state;

test('an initial unknown or absent observation cannot start a meal', () => {
  const initiallyUnknown = advanceOccupancy(null, { now: 0, status: 'unknown' });
  assert.deepEqual(initiallyUnknown, {
    state: { phase: 'empty', since: null, diningSince: null, lastObservedAt: 0, online: false },
    event: null,
  });

  const online = advanceOccupancy(initiallyUnknown.state, { now: 1_000, status: 'absent' });
  assert.deepEqual(online, {
    state: { phase: 'empty', since: null, diningSince: null, lastObservedAt: 1_000, online: true },
    event: null,
  });
});

test('60 seconds of presence starts once and backdates to the first sample regardless of sample rate', () => {
  for (const step of [500, 1_000]) {
    const first = 10_000;
    const waiting = observeRange(null, 'present', first, first + 59_999, step);
    assert.deepEqual(waiting.events, []);
    assert.equal(waiting.state.phase, 'waiting');
    assert.equal(waiting.state.since, first);

    const dining = advanceOccupancy(waiting.state, { now: first + 60_000, status: 'present' });
    assert.deepEqual(dining.event, { type: 'started', at: first });
    assert.equal(dining.state.phase, 'dining');
    assert.equal(dining.state.since, first);

    const continued = observeRange(dining.state, 'present', first + 61_000, first + 121_000, step);
    assert.deepEqual(continued.events, []);
    assert.equal(continued.state.phase, 'dining');
  }
});

test('three minutes of absence ends once and backdates to the beginning of absence', () => {
  const firstAbsent = 61_000;
  const leaving = observeRange(confirmedMeal(), 'absent', firstAbsent, firstAbsent + 179_999);
  assert.deepEqual(leaving.events, []);
  assert.equal(leaving.state.phase, 'leaving');
  assert.equal(leaving.state.since, firstAbsent);

  const ended = advanceOccupancy(leaving.state, { now: firstAbsent + 180_000, status: 'absent' });
  assert.deepEqual(ended.event, { type: 'ended', at: firstAbsent });
  assert.equal(ended.state.phase, 'empty');
  assert.equal(ended.state.diningSince, null);
  assert.deepEqual(observeRange(ended.state, 'absent', firstAbsent + 181_000, firstAbsent + 190_000).events, []);
  assert.deepEqual(observeRange(ended.state, 'present', 250_000, 310_000).events, [{ type: 'started', at: 250_000 }]);
});

test('a passer-by interrupts entry confirmation and the next arrival starts a full wait', () => {
  const waiting = observeRange(null, 'present', 0, 30_000).state;
  const empty = advanceOccupancy(waiting, { now: 31_000, status: 'absent' });
  assert.equal(empty.state.phase, 'empty');
  assert.equal(empty.event, null);
  assert.deepEqual(observeRange(empty.state, 'present', 32_000, 92_000).events, [{ type: 'started', at: 32_000 }]);
});

test('a guest returning during departure confirmation keeps the original meal', () => {
  const leaving = observeRange(confirmedMeal(), 'absent', 61_000, 200_000).state;
  const returned = advanceOccupancy(leaving, { now: 201_000, status: 'present' });
  assert.equal(returned.state.phase, 'dining');
  assert.equal(returned.state.since, 0);
  assert.equal(returned.event, null);
  assert.deepEqual(observeRange(returned.state, 'absent', 202_000, 382_000).events, [{ type: 'ended', at: 202_000 }]);
});

test('unknown clears arrival confirmation and preserves a confirmed meal through an outage', () => {
  const waiting = observeRange(null, 'present', 0, 59_000).state;
  const interrupted = advanceOccupancy(waiting, { now: 60_000, status: 'unknown' });
  assert.equal(interrupted.state.phase, 'empty');
  assert.equal(interrupted.state.online, false);
  assert.equal(interrupted.event, null);
  assert.deepEqual(observeRange(interrupted.state, 'present', 61_000, 121_000).events, [{ type: 'started', at: 61_000 }]);

  const leaving = observeRange(confirmedMeal(), 'absent', 61_000, 240_000).state;
  const disconnected = observeRange(leaving, 'unknown', 241_000, 500_000);
  assert.deepEqual(disconnected.events, []);
  assert.equal(disconnected.state.phase, 'dining');
  assert.equal(disconnected.state.since, 0);
  assert.equal(disconnected.state.online, false);

  const recovered = observeRange(disconnected.state, 'absent', 501_000, 681_000);
  assert.deepEqual(recovered.events, [{ type: 'ended', at: 501_000 }]);
  assert.equal(recovered.state.online, true);
});

test('a gap longer than five seconds restarts either confirmation from the returning sample', () => {
  const gap = TABLE_OCCUPANCY_SAMPLE_MAX_GAP_MS;
  const continuous = observeRange(null, 'present', 0, 60_000, gap);
  assert.deepEqual(continuous.events, [{ type: 'started', at: 0 }]);

  const waiting = observeRange(null, 'present', 0, 55_000, gap).state;
  const nextPresent = 55_000 + gap + 1;
  const waitingAgain = advanceOccupancy(waiting, { now: nextPresent, status: 'present' });
  assert.equal(waitingAgain.state.phase, 'waiting');
  assert.equal(waitingAgain.state.since, nextPresent);
  assert.equal(waitingAgain.event, null);
  assert.deepEqual(observeRange(waitingAgain.state, 'present', nextPresent + gap, nextPresent + 60_000, gap).events, [{ type: 'started', at: nextPresent }]);

  const leaving = observeRange(confirmedMeal(), 'absent', 61_000, 240_000).state;
  const nextAbsent = 240_000 + gap + 1;
  const leavingAgain = advanceOccupancy(leaving, { now: nextAbsent, status: 'absent' });
  assert.equal(leavingAgain.state.phase, 'leaving');
  assert.equal(leavingAgain.state.since, nextAbsent);
  assert.equal(leavingAgain.state.diningSince, 0);
  assert.equal(leavingAgain.event, null);
  assert.deepEqual(observeRange(leavingAgain.state, 'absent', nextAbsent + gap, nextAbsent + 180_000, gap).events, [{ type: 'ended', at: nextAbsent }]);
});

test('duplicate and older observations cannot clear a confirmation, change health or emit events', () => {
  const waiting = Object.freeze(observeRange(null, 'present', 0, 59_000).state);
  for (const observation of [{ now: 59_000, status: 'unknown' }, { now: 58_000, status: 'absent' }]) {
    const result = advanceOccupancy(waiting, observation);
    assert.equal(result.state, waiting);
    assert.equal(result.event, null);
  }

  assert.deepEqual(advanceOccupancy(waiting, { now: 60_000, status: 'present' }).event, { type: 'started', at: 0 });
  assert.equal(waiting.phase, 'waiting');
  assert.equal(waiting.online, true);
});

test('three independently observed tables can wait, dine, and remain empty at the same time', () => {
  const tables = [null, null, null];
  tables[0] = confirmedMeal();
  tables[1] = advanceOccupancy(tables[1], { now: 60_000, status: 'present' }).state;
  tables[2] = advanceOccupancy(tables[2], { now: 60_000, status: 'absent' }).state;
  assert.deepEqual(tables.map(({ phase }) => phase), ['dining', 'waiting', 'empty']);
});

test('invalid timestamps and observations are rejected before state can change', () => {
  for (const observation of [{ now: -1, status: 'present' }, { now: 1.5, status: 'present' }, { now: NaN, status: 'absent' }, { now: 1, status: 'offline' }]) {
    assert.throws(() => advanceOccupancy(null, observation), TypeError);
  }
});
