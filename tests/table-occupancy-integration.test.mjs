import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { wrapDatabase } from '../src/local-db.mjs';
import { createLocalTableOccupancy, readOccupancyConfig } from '../src/local-table-occupancy.mjs';
import { handleApi, readState } from '../src/repository.js';

const origin = 'https://table-occupancy.test';
const videoToken = 'table-occupancy-isolated-fixture-token';
const initialTime = Date.parse('2026-10-17T04:00:00Z');
const at = second => initialTime + second * 1_000;
const path = '/api/table-occupancy';
const completeSample = { tables: { 1: 'present', 2: 'absent', 3: 'absent' } };

async function expectJson(response, status = 200) {
  const result = await response;
  const body = await result.json();
  assert.equal(result.status, status, JSON.stringify(body));
  return body;
}

function withoutTimers(state) {
  const { tableTimers, ...operatingState } = state;
  return operatingState;
}

async function fixture(t, mode) {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  const journal = JSON.parse(readFileSync(new URL('../drizzle/meta/_journal.json', import.meta.url), 'utf8'));
  for (const entry of journal.entries) sqlite.exec(readFileSync(new URL('../drizzle/' + entry.tag + '.sql', import.meta.url), 'utf8'));

  const db = wrapDatabase(sqlite);
  let now = initialTime;
  t.mock.method(Date, 'now', () => now);
  const cookies = new Map();
  for (const role of ['admin', 'waiter', 'chef', 'warehouse']) {
    const token = randomUUID().replaceAll('-', '') + randomUUID().replaceAll('-', '');
    const hash = createHash('sha256').update(token).digest('hex');
    sqlite.prepare('INSERT INTO staff_users (id,username,name,role,active,password_hash,created_at,updated_at,auth_version) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(role, 'occupancy_' + role, '測試' + role, role, 1, 'isolated-session-fixture', now, now, 0);
    sqlite.prepare('INSERT INTO staff_sessions (token_hash,user_id,created_at,expires_at,auth_version) VALUES (?,?,?,?,?)')
      .run(hash, role, now, now + 3_600_000, 0);
    cookies.set(role, 'restaurant_session=' + token);
  }

  let occupancy;
  function restart(nextMode = mode) {
    occupancy = nextMode ? createLocalTableOccupancy({ db, mode: nextMode, token: videoToken, clock: () => now }) : null;
  }
  restart();

  const setTime = second => { now = at(second); };
  function request(endpoint, { body, role = 'admin', headers = {} } = {}) {
    return handleApi(new Request(origin + endpoint, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        'oai-authenticated-user-id': 'isolated-occupancy-test',
        ...(cookies.has(role) ? { cookie: cookies.get(role) } : {}),
        ...(body === undefined ? {} : { 'Content-Type': 'application/json', Origin: origin }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }), { DB: db, LOCAL_TABLE_OCCUPANCY: occupancy });
  }

  async function samples(first, last, tables) {
    for (let second = first; second <= last; second++) {
      setTime(second);
      const accepted = await expectJson(request(path + '/samples', { body: { tables }, role: null, headers: { Authorization: 'Bearer ' + videoToken } }));
      assert.deepEqual(accepted, { accepted: true });
    }
  }

  async function simulationTicks(first, last) {
    for (let second = first; second <= last; second++) {
      setTime(second);
      await occupancy.tickSimulation();
    }
  }

  async function manual(second, type, table) {
    setTime(second);
    const current = await readState(db);
    const data = { table, expectedRevision: current.state.tableTimers[table - 1].revision };
    const body = { version: current.version, requestId: randomUUID(), action: { type, data } };
    return expectJson(request('/api/action', { body, role: 'waiter' }));
  }

  return { request, restart, setTime, samples, simulationTicks, manual, stored: () => readState(db) };
}

test('feature defaults to disabled, with occupancy reads and simulation limited to their staff roles', async t => {
  const f = await fixture(t);
  const original = await f.stored();
  const disabled = { enabled: false, simulated: false, tables: [] };
  for (const role of ['admin', 'waiter']) assert.deepEqual(await expectJson(f.request(path, { role })), disabled);
  for (const role of ['chef', 'warehouse', null]) await expectJson(f.request(path, { role }), role ? 403 : 401);

  const body = { table: 1, status: 'present' };
  await expectJson(f.request(path + '/simulate', { body }), 405);
  f.restart('simulate');
  for (const role of ['waiter', 'chef', 'warehouse', null]) await expectJson(f.request(path + '/simulate', { body, role }), role ? 403 : 401);
  await expectJson(f.request(path + '/simulate', { body, headers: { Origin: 'https://other.test' } }), 403);
  await expectJson(f.request(path + '/simulate', { body: { ...body, at: initialTime } }), 400);
  const authorized = await expectJson(f.request(path + '/simulate', { body }));
  assert.deepEqual(authorized, {
    enabled: true, simulated: true,
    tables: [
      { table: 1, phase: 'waiting', online: true, auto: false, lastDurationMs: null },
      { table: 2, phase: 'empty', online: false, auto: false, lastDurationMs: null },
      { table: 3, phase: 'empty', online: false, auto: false, lastDurationMs: null },
    ],
  });
  assert.deepEqual(await expectJson(f.request(path, { role: 'waiter' })), authorized);
  assert.deepEqual(await f.stored(), original);
});

test('video source needs its token, accepts only three anonymous statuses, and cannot simulate', async t => {
  const f = await fixture(t, 'video');
  const original = await f.stored();
  await expectJson(f.request(path + '/simulate', { body: { table: 1, status: 'present' } }), 405);
  await expectJson(f.request(path + '/samples', { body: completeSample }), 401);
  await expectJson(f.request(path + '/samples', { body: completeSample, role: null, headers: { Authorization: 'Bearer other-fixture-token' } }), 401);
  const headers = { Authorization: 'Bearer ' + videoToken };
  const invalid = [
    { ...completeSample, capturedAt: initialTime },
    { tables: { 1: 'present', 2: 'absent' } },
    { tables: { ...completeSample.tables, 4: 'present' } },
    { tables: { 1: { box: [0, 0, 1, 1] }, 2: 'absent', 3: 'absent' } },
    { tables: { 1: 'offline', 2: 'absent', 3: 'absent' } },
  ];
  for (const body of invalid) await expectJson(f.request(path + '/samples', { body, role: null, headers }), 400);
  assert.deepEqual(await expectJson(f.request(path + '/samples', { body: completeSample, role: null, headers })), { accepted: true });
  assert.equal((await expectJson(f.request(path, { role: 'waiter' }))).simulated, false);
  assert.deepEqual(await f.stored(), original);
});

test('three 1 Hz feeds backdate confirmed starts and departure, saving only real timer transitions', async t => {
  const f = await fixture(t, 'video');
  const original = await f.stored();
  await f.samples(10, 20, { 1: 'present', 2: 'absent', 3: 'present' });
  await f.samples(21, 39, { 1: 'present', 2: 'absent', 3: 'absent' });
  const occupied = { 1: 'present', 2: 'present', 3: 'absent' };
  await f.samples(40, 69, occupied);
  assert.deepEqual(await f.stored(), original);

  await f.samples(70, 70, occupied);
  const first = await f.stored();
  assert.equal(first.version, original.version + 1);
  assert.equal(first.state.tableTimers[0].startedAt, at(10));
  assert.equal(first.state.tableTimers[0].updatedAt, at(70));
  assert.equal(first.state.tableTimers[0].autoDining, true);
  assert.deepEqual(first.state.tableTimers.slice(1), original.state.tableTimers.slice(1));
  assert.deepEqual((await expectJson(f.request(path))).tables.map(table => table.phase), ['dining', 'waiting', 'empty']);

  await f.samples(71, 99, occupied);
  assert.deepEqual(await f.stored(), first);
  await f.samples(100, 100, occupied);
  const second = await f.stored();
  assert.equal(second.version, first.version + 1);
  assert.equal(second.state.tableTimers[1].startedAt, at(40));
  assert.equal(second.state.tableTimers[1].autoDining, true);
  assert.deepEqual(second.state.tableTimers[0], first.state.tableTimers[0]);

  const departing = { 1: 'absent', 2: 'present', 3: 'absent' };
  await f.samples(101, 280, departing);
  assert.deepEqual(await f.stored(), second);
  assert.equal((await expectJson(f.request(path))).tables[0].phase, 'leaving');
  await f.samples(281, 281, departing);
  const finished = await f.stored();
  assert.equal(finished.version, second.version + 1);
  assert.equal(finished.state.tableTimers[0].lastAutoDurationMs, 91_000);
  assert.equal(finished.state.tableTimers[0].status, 'idle');
  assert.deepEqual(finished.state.tableTimers.slice(1), second.state.tableTimers.slice(1));
  assert.deepEqual(withoutTimers(finished.state), withoutTimers(original.state));
  assert.deepEqual((await expectJson(f.request(path))).tables[0], { table: 1, phase: 'empty', online: true, auto: false, lastDurationMs: 91_000 });
});

test('expired and unknown video health cannot finish a table, and recovery requires all 180 seconds again', async t => {
  const f = await fixture(t, 'video');
  await f.samples(0, 60, completeSample.tables);
  const started = await f.stored();
  assert.equal(started.state.tableTimers[0].autoDining, true);

  const absent = { 1: 'absent', 2: 'absent', 3: 'absent' };
  await f.samples(61, 240, absent);
  assert.equal((await expectJson(f.request(path))).tables[0].online, true);
  f.setTime(246);
  assert.equal((await expectJson(f.request(path))).tables[0].online, false);
  assert.deepEqual(await f.stored(), started);

  await f.samples(247, 450, { ...absent, 1: 'unknown' });
  assert.deepEqual((await expectJson(f.request(path))).tables[0], { table: 1, phase: 'dining', online: false, auto: true, lastDurationMs: null });
  assert.deepEqual(await f.stored(), started);
  await f.samples(451, 630, absent);
  assert.deepEqual(await f.stored(), started);
  await f.samples(631, 631, absent);
  const ended = await f.stored();
  assert.equal(ended.version, started.version + 1);
  assert.equal(ended.state.tableTimers[0].lastAutoDurationMs, 451_000);
});

test('manual pause and reset take over, and the same occupied round cannot restart a timer after a service restart', async t => {
  const f = await fixture(t, 'simulate');
  f.setTime(1);
  await expectJson(f.request(path + '/simulate', { body: { table: 1, status: 'present' } }));
  await f.simulationTicks(2, 61);
  const started = await f.stored();
  assert.equal(started.state.tableTimers[0].autoDining, true);

  const paused = await f.manual(62, 'pauseTableTimer', 1);
  assert.equal(paused.state.tableTimers[0].status, 'paused');
  assert.equal(paused.state.tableTimers[0].elapsedMs, 61_000);
  assert.equal(paused.state.tableTimers[0].autoDining, undefined);
  assert.equal(paused.state.tableTimers[0].occupancyRoundStartedAt, at(1));
  const reset = await f.manual(63, 'resetTableTimer', 1);
  assert.equal(reset.state.tableTimers[0].status, 'idle');
  assert.equal(reset.state.requests.length, started.state.requests.length + 2);

  f.restart();
  assert.deepEqual((await expectJson(f.request(path))).tables[0], { table: 1, phase: 'dining', online: false, auto: false, lastDurationMs: null });
  f.setTime(64);
  await expectJson(f.request(path + '/simulate', { body: { table: 1, status: 'present' } }));
  await f.simulationTicks(65, 130);
  assert.deepEqual((await f.stored()).state, reset.state);
  assert.equal((await expectJson(f.request(path))).tables[0].phase, 'dining');

  f.setTime(131);
  await expectJson(f.request(path + '/simulate', { body: { table: 1, status: 'absent' } }));
  await f.simulationTicks(132, 310);
  assert.deepEqual(await f.stored(), { version: reset.version, state: reset.state, updatedAt: reset.updatedAt });
  await f.simulationTicks(311, 311);
  const left = await f.stored();
  assert.equal(left.version, reset.version + 1);
  const [resetTimer, ...otherTimers] = reset.state.tableTimers;
  const { occupancyRoundStartedAt, ...manualTimer } = resetTimer;
  assert.equal(occupancyRoundStartedAt, at(1));
  assert.deepEqual(left.state, { ...reset.state, tableTimers: [manualTimer, ...otherTimers] });
  assert.equal((await expectJson(f.request(path))).tables[0].phase, 'empty');

  f.setTime(312);
  await expectJson(f.request(path + '/simulate', { body: { table: 1, status: 'present' } }));
  await f.simulationTicks(313, 372);
  const next = await f.stored();
  assert.equal(next.version, left.version + 1);
  assert.equal(next.state.tableTimers[0].startedAt, at(312));
  assert.equal(next.state.tableTimers[0].occupancyRoundStartedAt, at(312));
  assert.equal(next.state.tableTimers[0].autoDining, true);
  assert.deepEqual(next.state.requests, reset.state.requests);
});

test('a fresh occupancy adapter recovers the running meal but needs new evidence before ending it', async t => {
  const f = await fixture(t, 'video');
  await f.samples(0, 60, completeSample.tables);
  const started = await f.stored();
  const absent = { 1: 'absent', 2: 'absent', 3: 'absent' };
  await f.samples(61, 200, absent);
  f.setTime(400);
  f.restart();
  assert.deepEqual((await expectJson(f.request(path))).tables[0], { table: 1, phase: 'dining', online: false, auto: true, lastDurationMs: null });
  assert.deepEqual(await f.stored(), started);

  await f.samples(401, 580, absent);
  assert.deepEqual(await f.stored(), started);
  await f.samples(581, 581, absent);
  const ended = await f.stored();
  assert.equal(ended.version, started.version + 1);
  assert.equal(ended.state.tableTimers[0].lastAutoDurationMs, 401_000);
  assert.equal(ended.state.tableTimers[0].status, 'idle');
});

test('enabled local configuration requires a non-default port and isolated QA data path', () => {
  const project = resolve(tmpdir(), 'table-occupancy-config-' + randomUUID());
  const dataRoot = resolve(project, '.data', 'qa-runs', 'windows-test-01');
  const safe = { project, dataRoot, port: 4196, mode: 'simulate' };
  assert.equal(readOccupancyConfig({ project, dataRoot: project, port: 4173 }), null);
  assert.throws(() => readOccupancyConfig({ ...safe, port: 4173 }), /4173/);
  assert.throws(() => readOccupancyConfig({ ...safe, port: 6767 }), /6767/);
  assert.throws(() => readOccupancyConfig({ ...safe, dataRoot: project }), /qa-runs/);
  assert.throws(() => readOccupancyConfig({ ...safe, dataRoot: resolve(dataRoot, 'nested') }), /qa-runs/);
  assert.throws(() => readOccupancyConfig({ ...safe, mode: 'video', token: 'too short' }), /32～256/);
  assert.deepEqual(readOccupancyConfig(safe), { mode: 'simulate', token: undefined });
  assert.deepEqual(readOccupancyConfig({ ...safe, mode: 'video', token: videoToken }), { mode: 'video', token: videoToken });
  const person = { ...safe, port: 6768, mode: 'person', token: videoToken };
  assert.deepEqual(readOccupancyConfig(person), { mode: 'person', token: videoToken });
  assert.throws(() => readOccupancyConfig({ ...person, port: 6767 }), /6767/);
  assert.throws(() => readOccupancyConfig({ ...person, port: 4195 }), /6768/);
  assert.throws(() => readOccupancyConfig({ ...person, dataRoot: project }), /qa-runs/);
  assert.throws(() => readOccupancyConfig({ project, dataRoot: project, port: 6768 }), /6768/);
});
