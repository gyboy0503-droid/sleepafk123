import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { wrapDatabase } from '../src/local-db.mjs';
import { handleApi, readState, mutateState } from '../src/repository.js';
import { getTableTimer } from '../dist/table-timers-domain.js';

const origin = 'https://table-timers.test';
async function fixture(t) {
  const sqlite = new DatabaseSync(':memory:');
  const journal = JSON.parse(readFileSync(new URL('../drizzle/meta/_journal.json', import.meta.url), 'utf8'));
  for (const entry of journal.entries) sqlite.exec(readFileSync(new URL('../drizzle/' + entry.tag + '.sql', import.meta.url), 'utf8'));
  t.after(() => sqlite.close());
  const db = wrapDatabase(sqlite), cookies = {}, now = Date.now();
  for (const role of ['admin', 'waiter', 'chef', 'warehouse']) {
    sqlite.prepare('INSERT INTO staff_users (id,username,name,role,active,password_hash,created_at,updated_at,auth_version) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(role, 'timer_' + role, '測試' + role, role, 1, 'isolated-session-fixture', now, now, 0);
    const token = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex');
    const hash = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))).toString('hex');
    sqlite.prepare('INSERT INTO staff_sessions (token_hash,user_id,created_at,expires_at,auth_version) VALUES (?,?,?,?,?)').run(hash, role, now, now + 3600000, 0);
    cookies[role] = 'restaurant_session=' + token;
  }
  const request = (path, body, role = 'admin', extraHeaders = {}) => handleApi(new Request(origin + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'oai-authenticated-user-id': 'isolated-timer-test', ...(cookies[role] ? { cookie: cookies[role] } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json', origin }), ...extraHeaders },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }), { DB: db });
  const input = (version, type, data, requestId = crypto.randomUUID()) => ({ version, requestId, staff: '偽造操作人', action: { type, data } });
  return { sqlite, db, request, input };
}

test('clock access requires admin/waiter and reading clocks never writes restaurant state', async t => {
  const f = await fixture(t), initial = await readState(f.db);
  for (const role of ['admin', 'waiter']) {
    const before = Date.now(), response = await f.request('/api/table-timers/clock', undefined, role), value = await response.json();
    assert.equal(response.status, 200); assert.deepEqual(Object.keys(value), ['serverNow']);
    assert.ok(value.serverNow >= before && value.serverNow <= Date.now());
    assert.equal(response.headers.get('cache-control'), 'no-store');
  }
  for (const role of ['chef', 'warehouse', 'none']) assert.equal((await f.request('/api/table-timers/clock', undefined, role)).status, role === 'none' ? 401 : 403);
  assert.deepEqual(await readState(f.db), initial);
});

test('real API saves server-owned timer fields, replays retries once, and preserves unrelated data', async t => {
  const f = await fixture(t), initial = await readState(f.db), before = Date.now();
  const body = f.input(initial.version, 'startTableTimer', { table: 1, expectedRevision: 0, mode: 'elapsed' });
  const response = await f.request('/api/action', body, 'waiter'), saved = await response.json();
  assert.equal(response.status, 200); assert.equal(saved.replayed, false);
  const timer = saved.state.tableTimers[0];
  assert.equal(timer.updatedBy, '測試waiter'); assert.equal(timer.revision, 1);
  assert.ok(timer.startedAt >= before && timer.startedAt <= Date.now());
  const retry = await f.request('/api/action', body, 'waiter'), replayed = await retry.json();
  assert.equal(retry.status, 200); assert.equal(replayed.replayed, true); assert.equal(replayed.version, saved.version);
  assert.deepEqual(replayed.state.tableTimers, saved.state.tableTimers);
  for (const key of ['orders', 'tasks', 'lots', 'ingredients', 'stockHistory']) assert.deepEqual(saved.state[key], initial.state[key]);
  const reloaded = await readState(f.db);
  assert.equal(getTableTimer(reloaded.state, 1, timer.startedAt + 25000).elapsedMs, 25000);
  const paused = await mutateState(f.db, f.input(reloaded.version, 'pauseTableTimer', { table: 1, expectedRevision: 1 }), timer.startedAt + 25000);
  assert.equal(getTableTimer((await readState(f.db)).state, 1, timer.startedAt + 90000).elapsedMs, 25000);
  assert.equal(paused.state.tableTimers[0].status, 'paused');
});

test('stale global version and stale table revision both return HTTP 409 without changing state', async t => {
  const f = await fixture(t), initial = await readState(f.db);
  assert.equal((await f.request('/api/action', f.input(initial.version, 'startTableTimer', { table: 1, expectedRevision: 0 }))).status, 200);
  const current = await readState(f.db);
  const globalConflict = await f.request('/api/action', f.input(initial.version, 'resetTableTimer', { table: 1, expectedRevision: 1 }));
  assert.equal(globalConflict.status, 409);
  const revisionConflict = await f.request('/api/action', f.input(current.version, 'pauseTableTimer', { table: 1, expectedRevision: 0 }));
  assert.equal(revisionConflict.status, 409); assert.equal((await revisionConflict.json()).code, 'TABLE_TIMER_CONFLICT');
  assert.deepEqual(await readState(f.db), current);
});

test('timer control rejects unauthorized roles, cross-site calls and client-owned timestamp injection', async t => {
  const f = await fixture(t), initial = await readState(f.db);
  for (const role of ['chef', 'warehouse', 'none']) {
    const response = await f.request('/api/action', f.input(initial.version, 'startTableTimer', { table: 1, expectedRevision: 0 }), role);
    assert.equal(response.status, role === 'none' ? 401 : 403);
  }
  const crossSite = await f.request('/api/action', f.input(initial.version, 'startTableTimer', { table: 1, expectedRevision: 0 }), 'waiter', { Origin: 'https://other.test' });
  assert.equal(crossSite.status, 403);
  const injected = await f.request('/api/action', f.input(initial.version, 'startTableTimer', { table: 1, expectedRevision: 0, startedAt: 1 }));
  assert.equal(injected.status, 400); assert.deepEqual(await readState(f.db), initial);
});

test('legacy persisted snapshots gain timer defaults without rewriting orders or increasing the version', async t => {
  const f = await fixture(t), original = await readState(f.db), legacy = structuredClone(original.state);
  delete legacy.tableTimers;
  f.sqlite.prepare('UPDATE restaurant_state SET payload = ? WHERE id = ?').run(JSON.stringify(legacy), 'main');
  const current = await readState(f.db);
  assert.equal(current.version, original.version); assert.equal(current.state.tableTimers.length, 3);
  assert.deepEqual(current.state.orders, legacy.orders); assert.deepEqual(current.state.lots, legacy.lots);
  assert.equal(JSON.parse(f.sqlite.prepare('SELECT payload FROM restaurant_state WHERE id = ?').get('main').payload).tableTimers, undefined);
});

test('removed photo inference routes no longer expose model status or detection handlers', async t => {
  const f = await fixture(t), response = await f.request('/api/vision/status');
  assert.equal(response.status, 405);
  assert.equal((await response.json()).ready, undefined);
});
