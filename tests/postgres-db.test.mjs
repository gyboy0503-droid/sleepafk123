import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { compilePostgresQuery, postgresPoolOptions, wrapPostgresPool, applyPostgresMigration } from '../src/postgres-db.mjs';
import { readState, mutateState, handleApi } from '../src/repository.js';

const LIMIT_SQL = 'INSERT INTO staff_login_limits (key, attempts, window_start) VALUES (?, 1, ?) ON CONFLICT(key) DO UPDATE SET attempts = CASE WHEN window_start <= ? THEN 1 ELSE attempts + 1 END, window_start = CASE WHEN window_start <= ? THEN excluded.window_start ELSE window_start END';
const STAFF_LIST = "SELECT json_group_array(json_object('id', id, 'username', username, 'name', name, 'role', role, 'active', active)) AS users FROM (SELECT id, username, name, role, active FROM staff_users ORDER BY created_at, username)";

// PGlite runs a real PostgreSQL engine in-process with one session. This bridge
// serializes complete transactions. It does not prove remote TLS/pool behavior
// or concurrent isolation across multiple PostgreSQL connections.
async function enginePool(t, { apiRoles = false } = {}) {
  const engine = new PGlite();
  await engine.waitReady;
  t.after(() => engine.close());
  if (apiRoles) await engine.exec('CREATE ROLE anon; CREATE ROLE authenticated;');
  let pending = Promise.resolve();
  async function acquire() {
    const previous = pending;
    let release;
    pending = new Promise(resolve => { release = resolve; });
    await previous;
    return release;
  }
  async function query(text, args) {
    // A migration is a bundled sequence of DDL statements, with no parameters.
    if (args === undefined && text.includes('CREATE SCHEMA')) {
      await engine.exec(text);
      return { rows: [], rowCount: 0 };
    }
    const result = await engine.query(text, args);
    return { rows: result.rows, rowCount: result.affectedRows ?? 0 };
  }
  const pool = {
    async query(text, args) { const release = await acquire(); try { return await query(text, args); } finally { release(); } },
    async connect() { const release = await acquire(); return { query, release }; },
  };
  await applyPostgresMigration(pool);
  return { engine, pool, db: wrapPostgresPool(pool) };
}
function request(path, method = 'GET', input, cookie) {
  return new Request('https://restaurant.test' + path, {
    method,
    headers: { 'oai-authenticated-user-id': 'private-test', ...(input ? { 'Content-Type': 'application/json', Origin: 'https://restaurant.test' } : {}), ...(cookie ? { Cookie: cookie } : {}) },
    ...(input ? { body: JSON.stringify(input) } : {}),
  });
}
function cookie(response) { return response.headers.get('set-cookie')?.split(';')[0]; }

test('Postgres compiler binds placeholders without changing literal strings and limits tables to the private schema', () => {
  const result = compilePostgresQuery("SELECT username, '?' AS marker FROM member_users WHERE username = ? AND name = 'can''t?'");
  assert.equal(result.parameterCount, 1);
  assert.equal(result.text, "SELECT username, '?' AS marker FROM restaurant.member_users WHERE username = $1 AND name = 'can''t?'");
  for (const sql of ['SELECT * FROM public.staff_users', 'SELECT * FROM auth.users', 'SELECT * FROM arbitrary', 'SELECT * FROM staff_users; DELETE FROM staff_users', 'SELECT * FROM staff_users -- comment', 'DROP TABLE staff_users', 'SELECT $1 FROM staff_users']) assert.throws(() => compilePostgresQuery(sql));
  assert.equal(compilePostgresQuery('SELECT * FROM "staff_users" WHERE id = ?').text, 'SELECT * FROM restaurant.staff_users WHERE id = $1');
});

test('Postgres compiler translates the owned seed, login UPSERT and staff JSON query', () => {
  const seed = compilePostgresQuery('INSERT OR IGNORE INTO restaurant_state (id, version, payload, updated_at) VALUES (?, ?, ?, ?)');
  assert.match(seed.text, /^INSERT INTO restaurant\.restaurant_state/);
  assert.match(seed.text, /ON CONFLICT DO NOTHING$/);
  const limit = compilePostgresQuery(LIMIT_SQL);
  assert.equal(limit.parameterCount, 4);
  assert.match(limit.text, /CASE WHEN staff_login_limits\.window_start/);
  assert.match(limit.text, /ELSE staff_login_limits\.attempts \+/);
  assert.equal(limit.serializeStaff, false);
  const staff = compilePostgresQuery(STAFF_LIST);
  assert.match(staff.text, /json_agg\(json_build_object/);
  assert.match(staff.text, /::text AS users/);
  assert.match(staff.text, /FROM restaurant\.staff_users/);
  assert.throws(() => compilePostgresQuery('SELECT json_group_array(password_hash) FROM staff_users'));
});

test('Postgres pool config enforces verified TLS even when URL/options request weaker SSL', () => {
  const config = postgresPoolOptions('postgresql://unit:fixture-password@db.example.test/postgres?sslmode=no-verify&sslrootcert=bad&ssl=false&uselibpqcompat=true', { ssl: false, rejectUnauthorized: false });
  assert.deepEqual(config.ssl, { rejectUnauthorized: true });
  assert.equal(new URL(config.connectionString).search, '');
  assert.equal(config.max, 3);
  assert.equal(config.connectionTimeoutMillis, 10000);
  assert.equal(config.query_timeout, 15000);
  assert.deepEqual(postgresPoolOptions('postgres://unit:fixture-password@db.example.test/postgres', { ca: 'test-root-certificate', max: 1 }).ssl, { rejectUnauthorized: true, ca: 'test-root-certificate' });
  assert.throws(() => postgresPoolOptions('https://db.example.test'));
  assert.throws(() => postgresPoolOptions('postgres://unit@db.example.test/postgres'));
  assert.throws(() => postgresPoolOptions('postgres://unit:fixture-password@db.example.test/postgres', { max: 100 }));
});

test('Postgres adapter returns D1-style row counts and safely converts bigint columns', async () => {
  const statements = [];
  const pool = { connect() { throw new Error('Unexpected transaction'); }, async query(text, args) { statements.push({ text, args }); return { rows: [{ username: '123', updated_at: '1791782400000', auth_version: 2n }], rowCount: 1 }; } };
  const db = wrapPostgresPool(pool);
  assert.deepEqual(await db.prepare('SELECT username, updated_at, auth_version FROM member_users WHERE id = ?').bind('id').first(), { username: '123', updated_at: 1791782400000, auth_version: 2 });
  assert.deepEqual(await db.prepare('UPDATE restaurant_state SET version = ? WHERE id = ? AND version = ?').bind(1, 'main', 0).run(), { success: true, meta: { changes: 1 } });
  assert.deepEqual(statements[0].args, ['id']);
  assert.throws(() => db.prepare('SELECT * FROM staff_users WHERE id = ?').bind());
  assert.throws(() => db.prepare('SELECT * FROM staff_users WHERE id = ?').bind({ unsafe: true }));
  assert.throws(() => db.prepare('SELECT * FROM staff_users WHERE id = ?').bind(Number.MAX_SAFE_INTEGER + 1));
  const oversized = wrapPostgresPool({ ...pool, async query() { return { rows: [{ expires_at: '9007199254740992' }], rowCount: 1 }; } });
  await assert.rejects(oversized.prepare('SELECT expires_at FROM member_sessions').bind().first(), /安全範圍/);
});

test('staff INSERT/UPDATE/DELETE use a single connection, separate lock statement, commit and release', async () => {
  const events = [];
  const client = { async query(text) { events.push(text); return { rows: [], rowCount: 1 }; }, release() { events.push('RELEASE'); } };
  const pool = { async connect() { events.push('CONNECT'); return client; }, query() { throw new Error('Staff mutation must use checked-out client'); } };
  const db = wrapPostgresPool(pool);
  await db.prepare('INSERT INTO staff_users (id) SELECT ? WHERE NOT EXISTS (SELECT 1 FROM staff_users)').bind('id').run();
  assert.equal(events[0], 'CONNECT');
  assert.equal(events[1], 'BEGIN');
  assert.match(events[2], /^SELECT pg_advisory_xact_lock/);
  assert.match(events[3], /^INSERT INTO restaurant.staff_users/);
  assert.deepEqual(events.slice(-2), ['COMMIT', 'RELEASE']);
  events.length = 0;
  await db.prepare('UPDATE staff_users SET name = ? WHERE id = ?').bind('name', 'id').run();
  assert.match(events[3], /^UPDATE restaurant.staff_users/);
  events.length = 0;
  await db.prepare('DELETE FROM staff_users WHERE id = ?').bind('id').run();
  assert.deepEqual(events.slice(0, 2), ['CONNECT', 'BEGIN']);
  assert.match(events[2], /^SELECT pg_advisory_xact_lock/);
  assert.equal(events[3], 'DELETE FROM restaurant.staff_users WHERE id = $1');
  assert.deepEqual(events.slice(-2), ['COMMIT', 'RELEASE']);
  assert.equal(compilePostgresQuery('DELETE FROM staff_sessions WHERE user_id = ?').serializeStaff, false);
});

test('staff transaction failure rolls back and always releases the same connection', async () => {
  const events = [];
  const failure = new Error('Synthetic database failure');
  const client = { async query(text) { events.push(text); if (/^(UPDATE|DELETE)/.test(text)) throw failure; return { rows: [], rowCount: 0 }; }, release() { events.push('RELEASE'); } };
  const db = wrapPostgresPool({ async connect() { return client; }, query() { throw new Error('Unexpected pool query'); } });
  await assert.rejects(db.prepare('UPDATE staff_users SET name = ? WHERE id = ?').bind('name', 'id').run(), error => error === failure);
  assert.deepEqual(events.slice(-2), ['ROLLBACK', 'RELEASE']);
  events.length = 0;
  await assert.rejects(db.prepare('DELETE FROM staff_users WHERE id = ?').bind('id').run(), error => error === failure);
  assert.deepEqual(events.slice(-2), ['ROLLBACK', 'RELEASE']);
});

test('local PostgreSQL engine: migration is empty/idempotent and revokes API access to all seven RLS tables', async t => {
  const { engine, pool } = await enginePool(t, { apiRoles: true });
  await applyPostgresMigration(pool);
  const tables = await engine.query("SELECT tablename, rowsecurity FROM pg_tables WHERE schemaname = 'restaurant' ORDER BY tablename");
  assert.equal(tables.rows.length, 7);
  assert.equal(tables.rows.every(row => row.rowsecurity), true);
  assert.equal((await engine.query('SELECT count(*)::int AS total FROM restaurant.staff_users')).rows[0].total, 0);
  assert.equal((await engine.query('SELECT count(*)::int AS total FROM restaurant.restaurant_state')).rows[0].total, 0);
  const privileges = await engine.query("SELECT has_schema_privilege('anon', 'restaurant', 'USAGE') AS anon_schema, has_schema_privilege('authenticated', 'restaurant', 'USAGE') AS member_schema, has_table_privilege('anon', 'restaurant.staff_users', 'SELECT') AS anon_staff, has_table_privilege('authenticated', 'restaurant.member_users', 'SELECT') AS member_users");
  assert.deepEqual(privileges.rows[0], { anon_schema: false, member_schema: false, anon_staff: false, member_users: false });
  await assert.rejects(engine.query("INSERT INTO restaurant.member_users (id, username, name, password_hash, favorites_json, created_at, updated_at) VALUES ('bad', 'bad', 'Bad', 'fixture', '{}', 1, 1)"));
});

test('local PostgreSQL engine: state initialization, CAS, replay and login-limit SQL keep their semantics', async t => {
  const { engine, db } = await enginePool(t);
  const now = Date.now(), initial = await readState(db, now);
  assert.equal(initial.version, 0);
  assert.equal(typeof initial.updatedAt, 'number');
  const input = { version: 0, requestId: crypto.randomUUID(), staff: 'PG fixture', action: { type: 'setMinStock', data: { ingredientId: 'rice', minStock: 9 } } };
  const next = await mutateState(db, input, now);
  assert.equal(next.version, 1);
  assert.equal((await mutateState(db, input, now)).replayed, true);
  await assert.rejects(mutateState(db, { ...input, requestId: crypto.randomUUID() }, now), error => error.status === 409);
  assert.equal((await db.prepare('UPDATE restaurant_state SET version = ? WHERE id = ? AND version = ?').bind(2, 'main', 0).run()).meta.changes, 0);
  await db.prepare(LIMIT_SQL).bind('fixture-limit', now, now - 1000, now - 1000).run();
  await db.prepare(LIMIT_SQL).bind('fixture-limit', now + 1, now - 1000, now - 1000).run();
  assert.equal((await db.prepare('SELECT attempts FROM staff_login_limits WHERE key = ?').bind('fixture-limit').first()).attempts, 2);
  await db.prepare(LIMIT_SQL).bind('fixture-limit', now + 2000, now + 1000, now + 1000).run();
  assert.equal((await db.prepare('SELECT attempts FROM staff_login_limits WHERE key = ?').bind('fixture-limit').first()).attempts, 1);
  assert.equal((await engine.query('SELECT count(*)::int AS count FROM restaurant.restaurant_state')).rows[0].count, 1);
});

test('local PostgreSQL engine: existing staff/member registration, login, favorites and password changes use the adapter', async t => {
  const { db } = await enginePool(t), env = { DB: db };
  const staff = await handleApi(request('/api/auth/setup', 'POST', { username: 'pg-admin', name: 'PG 管理員', password: 'postgres-fixture-password' }), env);
  assert.equal(staff.status, 200);
  const staffCookie = cookie(staff);
  const list = await handleApi(request('/api/auth/users', 'GET', undefined, staffCookie), env);
  assert.equal(list.status, 200);
  assert.equal((await list.json()).users[0].username, 'pg-admin');
  const registration = await handleApi(request('/api/member/register', 'POST', { username: 'pg-member', name: 'PG 會員', password: 'postgres-member-password' }), env);
  assert.equal(registration.status, 201);
  const memberCookie = cookie(registration);
  const state = await readState(db);
  const favorite = await handleApi(request('/api/member/favorites', 'POST', { menuIds: [state.state.menu[0].id] }, memberCookie), env);
  assert.equal(favorite.status, 200);
  const changed = await handleApi(request('/api/member/password', 'POST', { currentPassword: 'postgres-member-password', password: 'postgres-member-new-password' }, memberCookie), env);
  assert.equal(changed.status, 200);
  assert.equal((await handleApi(request('/api/member/favorites', 'GET', undefined, memberCookie), env)).status, 401);
  const login = await handleApi(request('/api/member/login', 'POST', { username: 'pg-member', password: 'postgres-member-new-password' }), env);
  assert.equal(login.status, 200);
});

test('local PostgreSQL engine: staff rename and permanent deletion revoke sessions, retain history and protect the last administrator', async t => {
  const { engine, db } = await enginePool(t), env = { DB: db }, password = 'postgres-account-password-2026';
  async function expect(response, status = 200) {
    const body = await response.json();
    assert.equal(response.status, status, JSON.stringify(body));
    return body;
  }
  const setup = await handleApi(request('/api/auth/setup', 'POST', { username: 'pg-delete-admin', name: 'PG 刪帳管理員', password }), env);
  const adminCookie = cookie(setup), admin = (await expect(setup)).user;
  const call = (path, method = 'GET', input, staffCookie = adminCookie) => handleApi(request(path, method, input, staffCookie), env);
  const path = user => '/api/auth/users/' + encodeURIComponent(user.id);
  async function create(username, role) {
    const user = (await expect(await call('/api/auth/users', 'POST', { username, name: 'PG ' + role, password, role }), 201)).user;
    const login = await call('/api/auth/login', 'POST', { username, password });
    await expect(login);
    return { user, cookie: cookie(login) };
  }
  async function action(type, data, staffCookie) {
    const current = await readState(db);
    return expect(await call('/api/action', 'POST', { version: current.version, requestId: crypto.randomUUID(), action: { type, data } }, staffCookie));
  }
  const chef = await create('pg-delete-chef', 'chef'), developmentId = crypto.randomUUID(), roundId = crypto.randomUUID();
  await action('saveStaffMealDevelopment', { id: developmentId, expectedRevision: 0, name: 'PG 保留員工餐', category: 'food', baseServings: 1, recipe: { tomato: 50 }, description: 'PG 隔離測試作法', ingredientIds: ['tomato'], sources: [] }, chef.cookie);
  await action('prepareStaffMeal', { id: roundId, developmentId, servings: 1, overrides: {} }, chef.cookie);
  await action('openStaffMealRatings', { roundId }, chef.cookie);
  await action('rateStaffMeal', { roundId, reply: 'rated', stars: 5, comment: '刪除後仍保留具名評論' }, chef.cookie);
  await action('markStaffNotificationRead', { notificationId: 'staff-meal-' + roundId }, chef.cookie);
  await action('closeStaffMealRatings', { roundId }, chef.cookie);
  await action('decideStaffMeal', { roundId, decision: 'approve', reason: '保留核准歷史', price: 85, promotionText: 'PG 隔離測試菜' });
  const stored = () => db.prepare('SELECT version, payload, updated_at FROM restaurant_state WHERE id = ?').bind('main').first();
  const history = await stored();
  const renamed = await expect(await call(path(chef.user), 'POST', { username: 'pg-renamed-chef' }));
  assert.equal(renamed.user.id, chef.user.id); assert.equal(renamed.user.username, 'pg-renamed-chef');
  await expect(await call('/api/state', 'GET', undefined, chef.cookie), 401);
  await expect(await call('/api/auth/login', 'POST', { username: chef.user.username, password }), 401);
  const renamedLogin = await call('/api/auth/login', 'POST', { username: 'pg-renamed-chef', password });
  await expect(renamedLogin);
  await expect(await call(path(chef.user) + '/delete', 'POST', { username: chef.user.username }), 409);
  assert.deepEqual(await stored(), history);
  const deleted = await expect(await call(path(chef.user) + '/delete', 'POST', { username: 'pg-renamed-chef' }));
  assert.equal(deleted.deleted, true); assert.equal(deleted.id, chef.user.id);
  await expect(await call('/api/state', 'GET', undefined, cookie(renamedLogin)), 401);
  assert.equal((await engine.query('SELECT count(*)::int AS count FROM restaurant.staff_sessions WHERE user_id = $1', [chef.user.id])).rows[0].count, 0);
  assert.deepEqual(await stored(), history);
  const replacement = await create('pg-renamed-chef', 'chef');
  assert.notEqual(replacement.user.id, chef.user.id);
  const notices = await expect(await call('/api/staff-meals/notifications', 'GET', undefined, replacement.cookie));
  assert.ok(notices.notifications.every(notice => notice.roundId !== roundId));
  const list = await expect(await call('/api/auth/users'));
  assert.ok(list.users.every(user => user.id !== chef.user.id));
  await expect(await call(path(admin) + '/delete', 'POST', { username: admin.username }), 409);
  const second = await create('pg-second-delete-admin', 'admin');
  const responses = await Promise.all([
    call(path(second.user) + '/delete', 'POST', { username: second.user.username }),
    call(path(admin), 'POST', { role: 'waiter' }),
  ]);
  assert.deepEqual(responses.map(response => response.status).sort(), [200, 409]);
  assert.equal((await engine.query("SELECT count(*)::int AS count FROM restaurant.staff_users WHERE active = 1 AND role = 'admin'")).rows[0].count, 1);
  assert.deepEqual(await stored(), history);
});
