import test from 'node:test';
import assert from 'node:assert/strict';
import { createRestaurantState, executeAction, normalizeRestaurantState } from '../dist/operations.js';
import { TABLE_NUMBERS, getTableNumbers, normalizeTableTimers, getTableTimer, executeTableTimerAction } from '../dist/table-timers-domain.js';
import { authorizeAction } from '../src/auth.js';

const now = Date.parse('2026-10-17T04:00:00Z');
const seed = () => createRestaurantState(now);
const act = (state, type, data, at = now) => executeAction(state, { type, data }, '外場小安', at);
const start = (state, table = 1, data = {}, at = now) => act(state, 'startTableTimer', { table, expectedRevision: getTableTimer(state, table, at).revision, ...data }, at);
const control = (state, type, table, at) => act(state, type, { table, expectedRevision: getTableTimer(state, table, at).revision }, at);

test('legacy snapshots receive exactly three independent idle timers without changing orders, tasks or stock', () => {
  const legacy = seed(); delete legacy.tableTimers; delete legacy.tableNumbers;
  const before = structuredClone(legacy), normalized = normalizeRestaurantState(legacy);
  assert.deepEqual(legacy, before);
  assert.deepEqual(TABLE_NUMBERS, [1, 2, 3]);
  assert.deepEqual(normalized.tableTimers, TABLE_NUMBERS.map(table => ({ table, mode: 'elapsed', status: 'idle', elapsedMs: 0, startedAt: null, durationMs: null, revision: 0, runRevision: 0, updatedAt: null, updatedBy: '' })));
  for (const key of ['orders', 'tasks', 'lots', 'stockHistory']) assert.deepEqual(normalized[key], before[key]);
  assert.deepEqual(normalizeRestaurantState(normalized), normalized);
  assert.equal(getTableTimer({}, 2, now).status, 'idle');
});

test('stopwatch survives JSON reload and display ticks never mutate persisted elapsed values', () => {
  const state = start(seed()), reloaded = JSON.parse(JSON.stringify(state)), before = structuredClone(reloaded);
  const projected = getTableTimer(reloaded, 1, now + 125432);
  assert.equal(projected.elapsedMs, 125432);
  assert.equal(projected.remainingMs, null); assert.equal(projected.isDue, false);
  assert.equal(projected.updatedBy, '外場小安'); assert.equal(projected.updatedAt, now);
  assert.equal(reloaded.tableTimers[0].elapsedMs, 0);
  assert.deepEqual(reloaded, before);
});

test('pause excludes paused time and resume accumulates only running segments', () => {
  let state = start(seed());
  state = control(state, 'pauseTableTimer', 1, now + 20000);
  assert.equal(getTableTimer(state, 1, now + 120000).elapsedMs, 20000);
  state = start(state, 1, {}, now + 120000);
  assert.equal(getTableTimer(state, 1, now + 150000).elapsedMs, 50000);
  assert.equal(state.tableTimers[0].revision, 3);
});

test('countdown reaches zero and reports overtime after reload without an automatic write', () => {
  const state = start(seed(), 2, { mode: 'countdown', durationMinutes: 1 }), before = structuredClone(state);
  assert.deepEqual([getTableTimer(state, 2, now + 45000).remainingMs, getTableTimer(state, 2, now + 45000).isDue], [15000, false]);
  assert.deepEqual([getTableTimer(state, 2, now + 60000).remainingMs, getTableTimer(state, 2, now + 60000).isDue], [0, true]);
  const overdue = getTableTimer(JSON.parse(JSON.stringify(state)), 2, now + 95000);
  assert.equal(overdue.overtimeMs, 35000); assert.equal(overdue.elapsedMs, 95000); assert.equal(overdue.status, 'running');
  assert.deepEqual(state, before);
});

test('reset preserves mode and duration but clears due state, allowing a new run', () => {
  let state = start(seed(), 1, { mode: 'countdown', durationMinutes: 90 });
  state = control(state, 'resetTableTimer', 1, now + 6000000);
  const reset = getTableTimer(state, 1, now + 6000000);
  assert.equal(reset.mode, 'countdown'); assert.equal(reset.durationMs, 5400000);
  assert.equal(reset.elapsedMs, 0); assert.equal(reset.startedAt, null); assert.equal(reset.status, 'idle'); assert.equal(reset.isDue, false);
  state = start(state, 1, {}, now + 6000000);
  assert.equal(getTableTimer(state, 1, now + 6001000).remainingMs, 5399000);
});

test('each table operates independently and stock/orders/tasks remain untouched', () => {
  const initial = seed(), first = start(initial), second = start(first, 3, { mode: 'countdown', durationMinutes: 2 }, now + 1000);
  const third = control(second, 'pauseTableTimer', 1, now + 5000);
  assert.equal(getTableTimer(third, 1, now + 10000).elapsedMs, 5000);
  assert.equal(getTableTimer(third, 2, now + 10000).status, 'idle');
  assert.equal(getTableTimer(third, 3, now + 10000).remainingMs, 111000);
  for (const key of ['orders', 'tasks', 'lots', 'stockHistory', 'ingredients']) assert.deepEqual(third[key], initial[key]);
  assert.equal(initial.tableTimers[0].status, 'idle');
});

test('stale revisions and invalid transitions reject without changing the supplied state', () => {
  const running = start(seed()), before = structuredClone(running);
  assert.throws(() => act(running, 'pauseTableTimer', { table: 1, expectedRevision: 0 }, now + 1), error => error.code === 'TABLE_TIMER_CONFLICT' && /已由其他操作更新/.test(error.message));
  assert.throws(() => start(running), /已在計時中/);
  assert.throws(() => control(running, 'pauseTableTimer', 2, now), /只有進行中/);
  assert.deepEqual(running, before);
});

test('paused timers reject settings changes until reset', () => {
  const paused = control(start(seed()), 'pauseTableTimer', 1, now + 1000), before = structuredClone(paused);
  assert.throws(() => start(paused, 1, { mode: 'countdown', durationMinutes: 10 }, now + 2000), /請先重設/);
  assert.deepEqual(paused, before);
});

test('countdown boundaries accept only whole minutes from 1 through 1440', () => {
  for (const durationMinutes of [1, 1440]) assert.equal(start(seed(), 1, { mode: 'countdown', durationMinutes }).tableTimers[0].durationMs, durationMinutes * 60000);
  for (const durationMinutes of [undefined, null, 0, -1, 1.5, 1441, '90', NaN, Infinity]) assert.throws(() => start(seed(), 1, { mode: 'countdown', durationMinutes }), /1～1440/);
  assert.throws(() => start(seed(), 1, { mode: 'elapsed', durationMinutes: 1 }), /正計時不接受/);
  assert.equal(start(seed(), 1, { mode: 'elapsed', durationMinutes: null }).tableTimers[0].durationMs, null);
});

test('run identity stays stable through pause and resume but changes on the next countdown run', () => {
  let state = start(seed(), 1, { mode: 'countdown', durationMinutes: 1 });
  const firstRun = getTableTimer(state, 1, now).runRevision;
  assert.equal(firstRun, 1);
  state = control(state, 'pauseTableTimer', 1, now + 10000);
  assert.equal(getTableTimer(state, 1, now + 10000).runRevision, firstRun);
  state = start(state, 1, {}, now + 20000);
  assert.equal(getTableTimer(state, 1, now + 80000).runRevision, firstRun);
  assert.equal(getTableTimer(state, 1, now + 80000).isDue, true);
  state = control(state, 'resetTableTimer', 1, now + 90000);
  assert.equal(getTableTimer(state, 1, now + 90000).runRevision, 0);
  state = start(state, 1, {}, now + 100000);
  assert.equal(getTableTimer(state, 1, now + 160000).isDue, true);
  assert.equal(getTableTimer(state, 1, now + 160000).runRevision, 5);
  assert.notEqual(getTableTimer(state, 1, now + 160000).runRevision, firstRun);
});

test('run identity normalization upgrades legacy timers and rejects invalid persisted values', () => {
  const running = start(seed()).tableTimers[0];
  delete running.runRevision;
  assert.equal(normalizeTableTimers([running])[0].runRevision, running.revision);
  for (const runRevision of [-1, 1.5, 2, '1', null]) {
    const timer = normalizeTableTimers([{ ...running, runRevision }])[0];
    assert.equal(timer.runRevision, running.revision);
  }
  assert.equal(normalizeTableTimers([{ ...running, runRevision: 0 }])[0].runRevision, 0);
  assert.equal(normalizeTableTimers([{ ...running, status: 'idle', runRevision: 1 }])[0].runRevision, 0);
});

test('timestamps, elapsed time, revision and staff cannot be supplied through client fields', () => {
  for (const key of ['startedAt', 'elapsedMs', 'durationMs', 'updatedAt', 'updatedBy', 'revision', 'runRevision', 'isDue']) assert.throws(() => start(seed(), 1, { [key]: 1 }), /不支援的設定/);
  for (const table of [0, 4, 1.5, '1', null]) assert.throws(() => start(seed(), table), /已設定的桌號/);
  for (const expectedRevision of [undefined, null, -1, 1.1, '0']) assert.throws(() => act(seed(), 'startTableTimer', { table: 1, expectedRevision }), /版本不正確/);
  assert.throws(() => start(seed(), 1, { mode: 'other' }), /正計時或倒數/);
});

test('backwards clock movement never subtracts accumulated elapsed time', () => {
  const state = start(seed());
  assert.equal(getTableTimer(state, 1, now - 5000).elapsedMs, 0);
  assert.equal(control(state, 'pauseTableTimer', 1, now - 5000).tableTimers[0].elapsedMs, 0);
});

test('normalization handles malformed persisted fields without retaining unknown tables or sharing references', () => {
  const raw = [{ table: 1, mode: 'countdown', durationMs: -1, status: 'running', startedAt: 'yesterday', elapsedMs: -1, revision: NaN }, { table: 4, mode: 'elapsed' }];
  const normalized = normalizeTableTimers(raw);
  assert.equal(normalized.length, 3); assert.equal(normalized[0].mode, 'elapsed'); assert.equal(normalized[0].status, 'paused');
  assert.equal(normalized[0].elapsedMs, 0); assert.equal(normalized[0].startedAt, null); assert.equal(normalized[0].revision, 0);
  normalized[0].elapsedMs = 123; assert.equal(raw[0].elapsedMs, -1);
});

test('direct domain action validation is atomic even when it rejects after reading settings', () => {
  const state = seed(), before = structuredClone(state);
  assert.throws(() => executeTableTimerAction(state, { type: 'startTableTimer', data: { table: 1, expectedRevision: 0, mode: 'countdown', durationMinutes: 0 } }, '小安', now), /1～1440/);
  assert.deepEqual(state, before);
});

test('only admin and waiter may operate table timers', () => {
  for (const type of ['startTableTimer', 'pauseTableTimer', 'resetTableTimer']) {
    for (const role of ['admin', 'waiter']) assert.doesNotThrow(() => authorizeAction({ role }, { type }));
    for (const role of ['chef', 'warehouse']) assert.throws(() => authorizeAction({ role }, { type }), error => error.status === 403);
    assert.throws(() => authorizeAction(null, { type }), error => error.status === 401);
  }
});

test('adding a nonconsecutive table persists its own timer and does not alter existing timers', () => {
  const initial = start(seed(), 1), added = act(initial, 'addTable', { table: 17 });
  assert.deepEqual(getTableNumbers(added), [1, 2, 3, 17]);
  assert.deepEqual(initial.tableTimers, added.tableTimers.slice(0, 3));
  assert.equal(getTableTimer(added, 17, now).status, 'idle');
  const running = start(added, 17, {}, now + 1000);
  const paused = control(running, 'pauseTableTimer', 17, now + 6000);
  const saved = normalizeRestaurantState(JSON.parse(JSON.stringify(paused)));
  assert.equal(getTableTimer(saved, 17, now + 9000).elapsedMs, 5000);
  assert.deepEqual(getTableNumbers(act(saved, 'resetDemo', { confirm: 'RESET_DEMO' })), [1, 2, 3, 17]);
  assert.throws(() => act(added, 'addTable', { table: 17 }), /已存在/);
  for (const table of [0, 100, '17', 1.1]) assert.throws(() => act(added, 'addTable', { table }), /1～99/);
});

test('only administrators may add a table; a registered table uses the existing service workflow', () => {
  const action = { type: 'addTable', data: { table: 17 } };
  assert.doesNotThrow(() => authorizeAction({ role: 'admin' }, action));
  for (const role of ['waiter', 'chef', 'warehouse']) assert.throws(() => authorizeAction({ role }, action), { status: 403 });
  assert.throws(() => authorizeAction(null, action), { status: 401 });
  const added = act(seed(), action.type, action.data);
  const state = act(added, 'applyService', { table: 17, text: '第十七桌請加水' });
  assert.equal(state.tasks.at(-1).table, 17);
});
