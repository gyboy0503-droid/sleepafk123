import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { randomUUID, createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { wrapDatabase } from '../src/local-db.mjs';
import { handleApi } from '../src/repository.js';
import { createLocalTableCamera, validateCameraSource, validateCameraRegions } from '../src/local-table-camera.mjs';

const project = fileURLToPath(new URL('../', import.meta.url));
const regions = () => ({ frameSize: [640, 360], tables: { 1: [10, 20, 200, 300], 2: null, 3: null } });
const tick = () => new Promise(done => setImmediate(done));

function managerFixture(t) {
  const children = [], reports = [], releases = [];
  let now = 10000;
  let tableNumbers = [1, 2, 3];
  const occupancy = { observe: async payload => { reports.push(payload); }, release: async payload => { releases.push(payload); } };
  function spawnProcess(command, args, options) {
    const child = new EventEmitter();
    child.stdout = new PassThrough(); child.stdin = new PassThrough();
    child.kill = () => { child.killed = true; queueMicrotask(() => child.emit('close', 0)); };
    child.lines = []; let pending = '';
    child.stdin.on('data', chunk => { pending += chunk; let newline; while ((newline = pending.indexOf('\n')) >= 0) { child.lines.push(JSON.parse(pending.slice(0, newline))); pending = pending.slice(newline + 1); } });
    child.send = payload => child.stdout.write(JSON.stringify(payload) + '\n');
    child.info = extra => child.send({ type: 'status', mode: 'preview', message: 'preview', actualFps: 0, frameSize: [640, 360], regions: regions(), configRevision: 0, device: 'CPU', ...extra });
    children.push(child); child.spawnInfo = { command, args, options };
    return child;
  }
  const camera = createLocalTableCamera({ project, dataRoot: resolve(project, '.data', 'qa-runs', 'web-camera-unit-' + randomUUID()), occupancy, getTableNumbers: async () => tableNumbers, spawnProcess, clock: () => now });
  t.after(() => camera.close());
  return { camera, children, reports, releases, occupancy, setTime: value => now = value, setTableNumbers: value => tableNumbers = value,
    async open() { const state = await camera.preview({ source: { kind: 'webcam', index: 0 } }); children.at(-1).info(); return state.sessionId; },
  };
}

test('camera source accepts only explicit webcam/RTSP and errors never echo credentials', () => {
  for (const index of [0, 31]) assert.deepEqual(validateCameraSource({ kind: 'webcam', index }), { kind: 'webcam', index });
  const source = { kind: 'rtsp', address: 'rtsp://staff:secret-fixture@192.0.2.40:554/live' };
  assert.deepEqual(validateCameraSource(source), source);
  for (const value of [null, {}, { kind: 'webcam', index: -1 }, { kind: 'webcam', index: '0' }, { ...source, address: 'file:///secret-fixture' }, { ...source, address: 'https://secret-fixture' }, { ...source, address: source.address + '\n' }]) {
    assert.throws(() => validateCameraSource(value), error => error.status === 400 && !error.message.includes('secret-fixture'));
  }
});

test('invalid and overlapping web regions cannot become saved settings', () => {
  assert.deepEqual(validateCameraRegions(regions()), regions());
  for (const value of [null, {}, { ...regions(), tables: { 1: null, 2: null, 3: null } }, { ...regions(), tables: { ...regions().tables, 2: [20, 30, 250, 320] } }, { ...regions(), frameSize: [0, 360] }, { ...regions(), tables: { ...regions().tables, 1: [0, 0, 900, 20] } }]) assert.throws(() => validateCameraRegions(value));
});

test('status does not start Python; concurrent preview opens exactly one owned process', async t => {
  const f = managerFixture(t);
  assert.equal(f.camera.snapshot().mode, 'stopped'); assert.equal(f.children.length, 0);
  const results = await Promise.allSettled([f.camera.preview({ source: { kind: 'webcam', index: 0 } }), f.camera.preview({ source: { kind: 'webcam', index: 1 } })]);
  assert.deepEqual(results.map(x => x.status).sort(), ['fulfilled', 'rejected']);
  assert.equal(f.children.length, 1);
  assert.equal(f.children[0].spawnInfo.options.shell, false);
  assert.equal(f.children[0].spawnInfo.options.windowsHide, true);
  assert.equal(f.reports.length, 0);
});

test('a worker that never sends startup status stops with a retryable message', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = managerFixture(t);
  const first = await f.camera.preview({ source: { kind: 'webcam', index: 0 } });
  assert.equal(first.mode, 'starting');
  assert.match(first.message, /正在啟動/);
  f.children[0].send({ type: 'status', mode: 'invalid-mode' });
  t.mock.timers.tick(14_999);
  assert.equal(f.camera.snapshot().mode, 'starting');
  t.mock.timers.tick(1);
  assert.equal(f.children[0].killed, true);
  const stopped = f.camera.snapshot();
  assert.equal(stopped.mode, 'stopped');
  assert.equal(stopped.sessionId, null);
  assert.match(stopped.message, /啟動逾時/);

  const retry = await f.open();
  f.children[0].info(); // A late report from the killed worker must not affect the retry.
  t.mock.timers.tick(15_000);
  assert.equal(f.children[1].killed, undefined);
  assert.equal(f.camera.snapshot().sessionId, retry);
  assert.equal(f.camera.snapshot().mode, 'preview');
});

test('RTSP credentials travel only on the private startup pipe; status and process arguments omit them', async t => {
  const f = managerFixture(t), address = 'rtsp://user:private-fixture@192.0.2.40/live';
  const response = await f.camera.preview({ source: { kind: 'rtsp', address } });
  assert.equal(f.children[0].lines[0].source.address, address);
  assert.ok(!JSON.stringify(response).includes('private-fixture'));
  assert.ok(!JSON.stringify(f.children[0].spawnInfo).includes('private-fixture'));
});

test('preview frames are bounded, fresh and tied to the current session', async t => {
  const f = managerFixture(t), id = await f.open(), child = f.children[0];
  const jpeg = Buffer.from([0xff, 0xd8, 1, 2, 3, 0xff, 0xd9]);
  child.send({ type: 'frame', jpeg: jpeg.toString('base64') });
  assert.deepEqual(f.camera.frame(id), jpeg);
  f.setTime(12501); assert.equal(f.camera.frame(id), null);
  assert.throws(() => f.camera.frame(randomUUID()), error => error.status === 409);
  f.camera.stop({ sessionId: id });
  assert.throws(() => f.camera.frame(id)); assert.equal(child.killed, true);
});

test('save is bound to a camera session and one pending operation', async t => {
  const f = managerFixture(t), id = await f.open(), child = f.children[0];
  await assert.rejects(f.camera.save({ sessionId: 'old', regions: regions(), configRevision: 0 }), error => error.status === 409);
  const saving = f.camera.save({ sessionId: id, regions: regions(), configRevision: 0 });
  await assert.rejects(f.camera.save({ sessionId: id, regions: regions(), configRevision: 0 }), error => error.status === 409);
  const request = child.lines.at(-1); assert.equal(request.action, 'save');
  child.send({ type: 'reply', id: request.id, ok: true, mode: 'preview', frameSize: [640, 360], regions: regions(), configRevision: 1 });
  assert.equal((await saving).configRevision, 1);
});

test('an open camera can save the current table catalog while preserving existing boxes', async t => {
  const f = managerFixture(t), id = await f.open(), child = f.children[0];
  f.setTableNumbers([1, 2, 3, 12]);

  const status = await f.camera.status();
  assert.equal(status.sessionId, id);
  assert.deepEqual(status.tableNumbers, [1, 2, 3, 12]);
  assert.deepEqual(status.regions.tables, { ...regions().tables, 12: null });
  await assert.rejects(f.camera.save({ sessionId: id, regions: regions(), configRevision: 0 }), /桌號/);
  const updated = { ...status.regions, tables: { ...status.regions.tables, 12: [300, 10, 500, 300] } };
  const saving = f.camera.save({ sessionId: id, regions: updated, configRevision: 0 });
  await tick();
  const command = child.lines.at(-1);
  assert.deepEqual(command.tableNumbers, [1, 2, 3, 12]);
  assert.deepEqual(command.regions, updated);
  child.send({ type: 'reply', id: command.id, ok: true, mode: 'preview', regions: updated, configRevision: 1 });
  assert.deepEqual((await saving).regions, updated);
  assert.equal(f.children.length, 1);
});

test('detection publishes anonymous states and stop releases ownership without clearing a table', async t => {
  const f = managerFixture(t), id = await f.open(), child = f.children[0];
  const starting = f.camera.detect({ sessionId: id }); await tick();
  const command = child.lines.at(-1); assert.equal(command.action, 'detect');
  child.send({ type: 'reply', id: command.id, ok: true, mode: 'detecting', regions: regions(), configRevision: 0, actualFps: 27.5 });
  assert.equal((await starting).mode, 'detecting');
  const tables = Object.fromEntries([1, 2, 3].map(n => [n, { phase: 'waiting', elapsedMs: 0, roundId: null, clear: false }]));
  child.send({ type: 'tables', tables }); await tick();
  assert.deepEqual(f.reports.map(x => x.sequence), [1, 2]);
  assert.deepEqual(Object.keys(f.reports[1]).sort(), ['sequence', 'sourceId', 'tables']);
  f.camera.stop({ sessionId: id }); await tick();
  assert.equal(f.reports.length, 2); assert.ok(f.releases.some(x => x.sourceId === id));
});

test('stop during model loading cancels pending work and late frames cannot replace the next camera', async t => {
  const f = managerFixture(t), id = await f.open(), old = f.children[0];
  const starting = f.camera.detect({ sessionId: id }); await tick();
  const rejected = assert.rejects(starting, error => error.status === 503);
  f.camera.stop({ sessionId: id }); await rejected;
  const replacement = await f.open();
  old.send({ type: 'frame', jpeg: Buffer.from([255, 216, 1]).toString('base64') });
  assert.equal(f.camera.frame(replacement), null);
  assert.equal(f.children.at(-1).killed, undefined);
});

test('a broken worker or oversized protocol stops only its own process and rejects pending commands', async t => {
  const f = managerFixture(t), id = await f.open(), child = f.children[0];
  const saving = f.camera.save({ sessionId: id, regions: regions(), configRevision: 0 });
  const rejected = assert.rejects(saving, error => error.status === 503);
  await tick();
  child.stdout.write('x'.repeat(1_400_001)); await rejected;
  assert.equal(child.killed, true); assert.equal(f.camera.snapshot().mode, 'stopped');
});

function apiFixture(t) {
  const sqlite = new DatabaseSync(':memory:'); t.after(() => sqlite.close());
  const journal = JSON.parse(readFileSync(new URL('../drizzle/meta/_journal.json', import.meta.url)));
  for (const { tag } of journal.entries) sqlite.exec(readFileSync(new URL('../drizzle/' + tag + '.sql', import.meta.url), 'utf8'));
  const now = Date.now(), cookies = {};
  for (const role of ['admin', 'waiter', 'chef', 'warehouse']) {
    const token = (randomUUID() + randomUUID()).replaceAll('-', '');
    sqlite.prepare('INSERT INTO staff_users (id,username,name,role,active,password_hash,created_at,updated_at,auth_version) VALUES (?,?,?,?,?,?,?,?,?)').run(role, role, role, role, 1, 'isolated', now, now, 0);
    sqlite.prepare('INSERT INTO staff_sessions (token_hash,user_id,created_at,expires_at,auth_version) VALUES (?,?,?,?,?)').run(createHash('sha256').update(token).digest('hex'), role, now, now + 3600000, 0);
    cookies[role] = 'restaurant_session=' + token;
  }
  let calls = 0;
  const jpeg = Buffer.from([255, 216, 1, 255, 217]);
  const camera = { status: async () => ({ available: true }), snapshot: () => ({ available: true }), frame: () => jpeg,
    preview: () => { calls++; return {}; }, save: () => { calls++; return {}; }, detect: () => { calls++; return {}; }, stop: () => { calls++; return {}; } };
  const origin = 'http://127.0.0.1:4198';
  return { sqlite, camera, jpeg, calls: () => calls, request(path, { role, body, headers, helper = camera } = {}) {
    return handleApi(new Request(origin + '/api/table-camera/' + path, { method: body === undefined ? 'GET' : 'POST', headers: { 'oai-authenticated-user-id': 'qa', ...(role ? { cookie: cookies[role] } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json', Origin: origin } : {}), ...headers }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }), { DB: wrapDatabase(sqlite), LOCAL_TABLE_CAMERA: helper });
  } };
}

test('only an active admin may view images or operate a camera, including direct API requests', async t => {
  const f = apiFixture(t);
  for (const role of [undefined, 'waiter', 'chef', 'warehouse']) for (const path of ['status', 'frame', 'preview', 'save', 'detect', 'stop']) {
    const response = await f.request(path, { role, ...(!['status', 'frame'].includes(path) ? { body: {} } : {}) });
    assert.equal(response.status, role ? 403 : 401);
  }
  assert.equal(f.calls(), 0);
  const image = await f.request('frame', { role: 'admin' });
  assert.equal(image.status, 200); assert.equal(image.headers.get('cache-control'), 'no-store');
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), f.jpeg);
  f.sqlite.prepare("UPDATE staff_users SET active=0 WHERE id='admin'").run();
  assert.equal((await f.request('frame', { role: 'admin' })).status, 401);
});

test('cross-origin control and image requests are rejected; missing helper has explicit availability', async t => {
  const f = apiFixture(t);
  assert.equal((await f.request('preview', { role: 'admin', body: {}, headers: { Origin: 'https://example.invalid' } })).status, 403);
  assert.equal((await f.request('frame', { role: 'admin', headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  assert.equal(f.calls(), 0);
  assert.deepEqual(await (await f.request('status', { role: 'admin', helper: null })).json(), { available: false });
  assert.equal((await f.request('preview', { role: 'admin', body: {}, helper: null })).status, 503);
});
