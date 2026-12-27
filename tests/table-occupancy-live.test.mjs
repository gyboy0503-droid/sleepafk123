import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { getTableTimer } from '../dist/table-timers-domain.js';
import { wrapDatabase } from '../src/local-db.mjs';
import { handleApi, readState } from '../src/repository.js';
import { createLiveTableOccupancy } from '../src/table-occupancy-live.mjs';

const origin = 'http://127.0.0.1:4198';
const path = '/api/table-occupancy';
const live = path + '/live';
const token = 'isolated-live-tables-test-token-2026';
const authorization = 'Bearer ' + token;
const epoch = Date.parse('2026-11-16T04:00:00Z');
const at = seconds => epoch + seconds * 1000;
const empty = (clear = false) => ({ phase: 'empty', elapsedMs: 0, roundId: null, clear });
const waiting = (clear = false) => ({ ...empty(clear), phase: 'waiting' });
const dining = (roundId, seconds = 180) => ({ phase: 'dining', elapsedMs: seconds * 1000, roundId, clear: false });
const unknown = (roundId = null, seconds = 0) => ({ phase: 'unknown', elapsedMs: seconds * 1000, roundId, clear: false });
const tables = (first = empty(), second = empty(), third = empty()) => ({ 1: first, 2: second, 3: third });
const persisted = (snapshot, table = 1) => snapshot.state.tableTimers[table - 1];

async function expectJson(response, status = 200) {
  const result = await response, body = await result.json();
  assert.equal(result.status, status, JSON.stringify(body));
  return body;
}

function isolatedFixture(t) {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  const journal = JSON.parse(readFileSync(new URL('../drizzle/meta/_journal.json', import.meta.url), 'utf8'));
  for (const entry of journal.entries) sqlite.exec(readFileSync(new URL('../drizzle/' + entry.tag + '.sql', import.meta.url), 'utf8'));

  const db = wrapDatabase(sqlite), cookies = new Map();
  let now = epoch;
  t.mock.method(Date, 'now', () => now);
  for (const role of ['admin', 'waiter', 'chef', 'warehouse']) {
    const value = (randomUUID() + randomUUID()).replaceAll('-', '');
    const hash = createHash('sha256').update(value).digest('hex');
    sqlite.prepare('INSERT INTO staff_users (id,username,name,role,active,password_hash,created_at,updated_at,auth_version) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(role, 'live_' + role, '即時測試' + role, role, 1, 'isolated-session-fixture', now, now, 0);
    sqlite.prepare('INSERT INTO staff_sessions (token_hash,user_id,created_at,expires_at,auth_version) VALUES (?,?,?,?,?)')
      .run(hash, role, now, now + 3_600_000, 0);
    cookies.set(role, 'restaurant_session=' + value);
  }
  let occupancy = createLiveTableOccupancy({ db, token, clock: () => now });
  function setTime(second) { now = at(second); }
  function request(endpoint, { body, role = null, headers = {} } = {}) {
    return handleApi(new Request(origin + endpoint, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        'oai-authenticated-user-id': 'isolated-live-test',
        ...(cookies.has(role) ? { Cookie: cookies.get(role) } : {}),
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }), { DB: db, LOCAL_TABLE_OCCUPANCY: occupancy });
  }
  function report(second, sourceId, sequence, value = tables(), status = 200) {
    setTime(second);
    return expectJson(request(live, { body: { sourceId, sequence, tables: value }, headers: { Authorization: authorization } }), status);
  }
  function release(sourceId, status = 200) {
    return expectJson(request(live + '/release', { body: { sourceId }, headers: { Authorization: authorization } }), status);
  }
  async function manual(second, type, table = 1) {
    setTime(second);
    const current = await readState(db);
    const body = { version: current.version, requestId: randomUUID(), action: { type, data: { table, expectedRevision: persisted(current, table).revision } } };
    return expectJson(request('/api/action', { body, role: 'waiter', headers: { Origin: origin } }));
  }
  return {
    request, setTime, report, release, manual,
    stored: () => readState(db),
    status: (role = 'admin') => expectJson(request(path, { role })),
    restartAdapter() { occupancy = createLiveTableOccupancy({ db, token, clock: () => now }); },
  };
}

test('live reports and release require the source token; editing regions requires an admin session', async t => {
  const f = isolatedFixture(t), before = await f.stored();
  const sourceId = randomUUID(), body = { sourceId, sequence: 1, tables: tables() };
  await expectJson(f.request(live, { body }), 401);
  await expectJson(f.request(live, { body, role: 'admin' }), 401);
  await expectJson(f.request(live, { body, headers: { Authorization: 'Bearer invalid-token' } }), 401);
  await expectJson(f.request(live, { body, headers: { Authorization: authorization, Origin: 'https://other.test' } }), 403);
  await expectJson(f.request(live + '/release', { body: { sourceId }, role: 'admin' }), 401);
  await expectJson(f.request(live + '/authorize-config', { body: {}, headers: { Authorization: authorization } }), 401);
  for (const role of ['waiter', 'chef', 'warehouse']) {
    await expectJson(f.request(live + '/authorize-config', { body: {}, role, headers: { Origin: origin } }), 403);
  }
  await expectJson(f.request(live + '/authorize-config', { body: {}, role: 'admin', headers: { Origin: 'https://other.test' } }), 403);
  assert.deepEqual(await expectJson(f.request(live + '/authorize-config', { body: {}, role: 'admin', headers: { Origin: origin } })), { authorized: true });
  assert.deepEqual(await f.report(0, sourceId, 1), { accepted: true });
  await expectJson(f.request(path, { role: 'chef' }), 403);
  assert.equal((await f.status('waiter')).live, true);
  assert.deepEqual(await f.stored(), before);
});

test('three-table reports are fresh between 30-second updates, and only the new confirmed round writes data', async t => {
  const f = isolatedFixture(t), before = await f.stored(), sourceId = randomUUID(), roundId = randomUUID();
  for (let second = 0; second < 180; second += 30) {
    await f.report(second, sourceId, second / 30 + 1, tables(waiting(), empty(), unknown()));
    f.setTime(second + 29);
    const { tables: observed } = await f.status();
    assert.deepEqual(observed.map(({ table, phase, online }) => [table, phase, online]), [[1, 'waiting', true], [2, 'empty', true], [3, 'empty', false]]);
    assert.deepEqual(await f.stored(), before);
  }
  await f.report(180, sourceId, 7, tables(dining(roundId), empty(), unknown()));
  const saved = await f.stored();
  assert.equal(saved.version, before.version + 1);
  assert.equal(persisted(saved).startedAt, at(0));
  assert.equal(persisted(saved).updatedAt, at(180));
  assert.equal(persisted(saved).autoDining, true);
  assert.equal(getTableTimer(saved.state, 1, at(180)).elapsedMs, 180_000);
  assert.deepEqual(saved.state.tableTimers.slice(1), before.state.tableTimers.slice(1));
  assert.deepEqual({ ...saved.state, tableTimers: before.state.tableTimers }, before.state);
  await f.report(210, sourceId, 8, tables(dining(roundId, 210), waiting(), empty()));
  await f.report(240, sourceId, 9, tables(dining(roundId, 240), empty(), waiting()));
  assert.deepEqual(await f.stored(), saved);
  assert.deepEqual((await f.status()).tables.map(row => [row.phase, row.online, row.auto]), [['dining', true, true], ['empty', true, false], ['waiting', true, false]]);
  assert.equal(getTableTimer(saved.state, 1, at(240)).elapsedMs, 240_000);
});

test('unknown, lease timeout and shutdown preserve a confirmed timer; explicit clear resets it to zero', async t => {
  const f = isolatedFixture(t), sourceId = randomUUID(), roundId = randomUUID();
  await f.report(180, sourceId, 1, tables(dining(roundId)));
  const started = await f.stored();
  await f.report(210, sourceId, 2, tables(unknown(roundId, 210)));
  assert.equal((await f.status()).tables[0].online, false);
  assert.deepEqual(await f.stored(), started);
  await f.report(240, sourceId, 3, tables(dining(roundId, 240)));
  f.setTime(305);
  assert.equal((await f.status()).tables[0].online, true);
  f.setTime(306);
  assert.equal((await f.status()).tables[0].online, false);
  assert.deepEqual(await f.stored(), started);
  await f.release(sourceId);
  assert.equal((await f.status()).tables[0].online, false);
  assert.deepEqual(await f.stored(), started);
  const replacement = randomUUID();
  await f.report(330, replacement, 1, tables(empty(false)));
  assert.deepEqual(await f.stored(), started);
  await f.report(360, replacement, 2, tables(waiting(true)));
  const ended = await f.stored(), first = persisted(ended);
  assert.equal(ended.version, started.version + 1);
  assert.equal(first.status, 'idle');
  assert.equal(first.startedAt, null);
  assert.equal(first.elapsedMs, 0);
  assert.equal(first.liveRoundId, undefined);
  assert.equal(getTableTimer(ended.state, 1, at(400)).elapsedMs, 0);
  await f.report(390, replacement, 3, tables(empty(true)));
  assert.deepEqual(await f.stored(), ended);
});

test('simultaneous publishers cannot own the same lease; old sequence and old source cannot overwrite the current one', async t => {
  const f = isolatedFixture(t), firstId = randomUUID(), secondId = randomUUID(), before = await f.stored();
  const headers = { Authorization: authorization };
  const responses = await Promise.all([firstId, secondId].map((id, index) => f.request(live, { body: { sourceId: id, sequence: 1, tables: index === 0 ? tables(waiting()) : tables(empty()) }, headers })));
  assert.deepEqual(responses.map(item => item.status).sort(), [200, 409]);
  const owners = responses[0].status === 200 ? [firstId, secondId] : [secondId, firstId];
  const [owner, blocked] = owners;
  await f.report(30, owner, 2, tables(waiting()));
  await f.report(50, owner, 2, tables(), 409);
  await f.report(60, owner, 1, tables(), 409);
  assert.equal((await f.status()).tables[0].phase, 'waiting');
  await f.release(blocked);
  await f.report(80, blocked, 1, tables(), 409);
  f.setTime(96);
  assert.equal((await f.status()).tables[0].online, false);
  await f.report(96, blocked, 1);
  await f.report(120, owner, 3, tables(waiting()), 409);
  await f.release(blocked);
  await f.report(126, blocked, 2, tables(waiting()), 409);
  assert.equal((await f.status()).tables[0].online, false);
  assert.deepEqual(await f.stored(), before);
});

test('manual pause/reset owns the same round; a fresh confirmed round starts only after old occupancy clears', async t => {
  const f = isolatedFixture(t), sourceId = randomUUID(), roundId = randomUUID();
  await f.report(180, sourceId, 1, tables(dining(roundId)));
  const paused = await f.manual(185, 'pauseTableTimer');
  assert.equal(persisted(paused).status, 'paused');
  assert.equal(persisted(paused).elapsedMs, 185_000);
  assert.equal(persisted(paused).autoDining, undefined);
  await f.report(210, sourceId, 2, tables(dining(roundId, 210)));
  assert.deepEqual((await f.stored()).state, paused.state);
  const reset = await f.manual(220, 'resetTableTimer');
  await f.report(240, sourceId, 3, tables(dining(roundId, 240)));
  assert.deepEqual((await f.stored()).state, reset.state);
  await f.report(270, sourceId, 4, tables(empty(true)));
  const cleared = await f.stored();
  assert.equal(cleared.version, reset.version + 1);
  const expected = structuredClone(reset.state);
  delete expected.tableTimers[0].liveSourceId;
  delete expected.tableTimers[0].liveRoundId;
  assert.deepEqual(cleared.state, expected);
  const next = randomUUID();
  await f.report(480, sourceId, 5, tables(dining(next)));
  assert.equal(persisted(await f.stored()).startedAt, at(300));
  assert.equal(persisted(await f.stored()).liveRoundId, next);
  assert.equal(persisted(await f.stored()).autoDining, true);
});

test('a replacement Python process cannot clear from an unconfirmed empty report and adopts its unseen round without moving the saved origin', async t => {
  const f = isolatedFixture(t), oldSource = randomUUID(), oldRound = randomUUID();
  await f.report(180, oldSource, 1, tables(dining(oldRound)));
  const old = await f.stored();
  await f.release(oldSource);
  f.restartAdapter();
  const source = randomUUID(), round = randomUUID();
  await f.report(210, source, 1, tables(empty(false)));
  await f.report(240, source, 2, tables(waiting(false)));
  assert.deepEqual(await f.stored(), old);
  await f.report(420, source, 3, tables(dining(round)));
  const adopted = await f.stored();
  assert.equal(adopted.version, old.version + 1);
  assert.deepEqual(persisted(adopted), { ...persisted(old), liveSourceId: source, liveRoundId: round });
  assert.equal(getTableTimer(adopted.state, 1, at(420)).elapsedMs, 420_000);
  // The device later confirms a new round from the same process. A network
  // interruption missed all clear reports; the new anonymous ID bounds it.
  const laterRound = randomUUID();
  await f.report(660, source, 4, tables(dining(laterRound)));
  const later = await f.stored();
  assert.equal(persisted(later).liveRoundId, laterRound);
  assert.equal(persisted(later).startedAt, at(480));
  assert.equal(getTableTimer(later.state, 1, at(660)).elapsedMs, 180_000);
  assert.equal(later.version, adopted.version + 1);
});

test('invalid report and shutdown shapes do not write timers, renew the lease, or accept arbitrary data', async t => {
  const f = isolatedFixture(t), sourceId = randomUUID(), roundId = randomUUID();
  await f.report(180, sourceId, 1, tables(dining(roundId)));
  const before = await f.stored(), headers = { Authorization: authorization };
  const normal = { sourceId, sequence: 2, tables: tables(dining(roundId)) };
  for (const body of [
    { ...normal, sequence: 0 }, { ...normal, sequence: 2.5 }, { ...normal, sourceId: 'bad-source' },
    { ...normal, capturedAt: at(180) }, { ...normal, tables: { 1: empty(), 2: empty() } },
    { ...normal, tables: { ...normal.tables, 4: empty() } },
    { ...normal, tables: tables({ ...dining(roundId), elapsedMs: 179_999 }) },
    { ...normal, tables: tables({ ...dining(roundId), elapsedMs: 31_536_000_001 }) },
    { ...normal, tables: tables({ ...dining(roundId), roundId: null }) },
    { ...normal, tables: tables({ ...dining(roundId), clear: true }) },
    { ...normal, tables: tables({ ...unknown(), clear: true }) },
    { ...normal, tables: tables({ ...empty(), elapsedMs: 1 }) },
    { ...normal, tables: tables({ ...empty(), frame: 'unexpected' }) },
  ]) {
    f.setTime(240);
    await expectJson(f.request(live, { body, headers }), 400);
  }
  await expectJson(f.request(live + '/release', { body: { sourceId, extra: true }, headers }), 400);
  f.setTime(246);
  assert.equal((await f.status()).tables[0].online, false);
  assert.deepEqual(await f.stored(), before);
});

test('registering a table preserves live reporting and its calibrated round works', async t => {
  const f = isolatedFixture(t), sourceId = randomUUID();
  await f.report(180, sourceId, 1, tables(dining(randomUUID())));
  const before = await f.stored();
  await expectJson(f.request('/api/action', { role: 'admin', body: {
    version: before.version, requestId: randomUUID(), action: { type: 'addTable', data: { table: 12 } },
  }, headers: { Origin: origin } }));

  await f.report(210, sourceId, 2, tables());
  const unconfigured = (await f.status()).tables.find(row => row.table === 12);
  assert.equal(unconfigured.online, false);
  assert.equal((await f.stored()).state.tableTimers.find(timer => timer.table === 1).status, 'running');

  const round = randomUUID();
  await f.report(400, sourceId, 3, { ...tables(), 12: dining(round) });
  const started = (await f.stored()).state.tableTimers.find(timer => timer.table === 12);
  assert.equal(started.liveRoundId, round);
  assert.equal(started.startedAt, at(220));
  assert.equal((await f.status()).tables.find(row => row.table === 12).online, true);
});
