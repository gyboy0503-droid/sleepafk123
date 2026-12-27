import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { wrapDatabase } from '../src/local-db.mjs';
import { handleApi } from '../src/repository.js';
import { getSessionUser, verifyPassword } from '../src/auth.js';

const base = 'https://restaurant.test';
const password = 'staff-management-password-2026';
function setup(t) {
  const sqlite = new DatabaseSync(':memory:');
  const journal = JSON.parse(readFileSync(new URL('../drizzle/meta/_journal.json', import.meta.url), 'utf8'));
  for (const entry of journal.entries) sqlite.exec(readFileSync(new URL(`../drizzle/${entry.tag}.sql`, import.meta.url), 'utf8'));
  t.after(() => sqlite.close());
  return { sqlite, env: { DB: wrapDatabase(sqlite) } };
}
function request(path, method = 'GET', body, cookie) {
  return new Request(base + path, {
    method,
    headers: { 'oai-authenticated-user-id': 'private-owner', ...(body !== undefined ? { 'Content-Type': 'application/json', Origin: base } : {}), ...(cookie ? { Cookie: cookie } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}
function cookieOf(response) { return response.headers.get('set-cookie')?.split(';')[0]; }
async function bootstrap(env) {
  const response = await handleApi(request('/api/auth/setup', 'POST', { username: 'admin', name: '管理員', password }), env);
  assert.equal(response.status, 200);
  return { user: (await response.json()).user, cookie: cookieOf(response) };
}
async function addUser(env, adminCookie, role, username = role) {
  const response = await handleApi(request('/api/auth/users', 'POST', { username, name: `測試${role}`, password, role }, adminCookie), env);
  assert.equal(response.status, 201);
  const user = (await response.json()).user;
  const login = await handleApi(request('/api/auth/login', 'POST', { username, password }), env);
  assert.equal(login.status, 200);
  return { user, cookie: cookieOf(login) };
}
function update(env, actorCookie, userId, input) { return handleApi(request('/api/auth/users/' + userId, 'POST', input, actorCookie), env); }
function login(env, username, loginPassword = password) { return handleApi(request('/api/auth/login', 'POST', { username, password: loginPassword }), env); }

test('管理員可修改四種角色的登入帳號，維持 ID、姓名、角色與營運歷史', async t => {
  const { env, sqlite } = setup(t), admin = await bootstrap(env);
  // A historical payload is deliberately independent of the renamed account's display name.
  const history = JSON.stringify({ orders: [{ id: 'history-order', staffUserId: admin.user.id, staff: '當時姓名' }], stockHistory: [{ staff: '當時姓名' }] });
  sqlite.prepare('INSERT INTO restaurant_state (id, version, payload, updated_at) VALUES (?, ?, ?, ?)').run('main', 3, history, 12345);
  for (const role of ['admin', 'chef', 'warehouse', 'waiter']) {
    const account = await addUser(env, admin.cookie, role, `old-${role}`);
    const before = sqlite.prepare('SELECT * FROM staff_users WHERE id = ?').get(account.user.id);
    const response = await update(env, admin.cookie, account.user.id, { username: `New-${role}` });
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).user, { ...account.user, username: `new-${role}` });
    const after = sqlite.prepare('SELECT * FROM staff_users WHERE id = ?').get(account.user.id);
    assert.equal(after.id, before.id);
    assert.equal(after.password_hash, before.password_hash);
    assert.equal(after.created_at, before.created_at);
    assert.equal(after.auth_version, before.auth_version + 1);
    assert.equal(sqlite.prepare('SELECT count(*) AS count FROM staff_sessions WHERE user_id = ?').get(account.user.id).count, 0);
    assert.equal(await getSessionUser(request('/api/auth/session', 'GET', undefined, account.cookie), env.DB), null);
    assert.equal((await login(env, `old-${role}`)).status, 401);
    assert.equal((await login(env, `new-${role}`)).status, 200);
  }
  assert.deepEqual(sqlite.prepare('SELECT version, payload, updated_at FROM restaurant_state WHERE id = ?').get('main'), Object.assign(Object.create(null), { version: 3, payload: history, updated_at: 12345 }));
});

test('管理員可修改自己的登入帳號，原登入失效且新帳號保留管理權限', async t => {
  const { env, sqlite } = setup(t), admin = await bootstrap(env);
  const response = await update(env, admin.cookie, admin.user.id, { username: 'owner-renamed' });
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).user, { ...admin.user, username: 'owner-renamed' });
  assert.equal((await handleApi(request('/api/auth/users', 'GET', undefined, admin.cookie), env)).status, 401);
  assert.equal((await login(env, 'admin')).status, 401);
  const renamedLogin = await login(env, 'owner-renamed');
  assert.equal(renamedLogin.status, 200);
  assert.equal((await handleApi(request('/api/auth/users', 'GET', undefined, cookieOf(renamedLogin)), env)).status, 200);
  assert.equal(sqlite.prepare('SELECT count(*) AS count FROM staff_users').get().count, 1);
});

test('相同的小寫正規化帳號可儲存姓名，不增加驗證版本或使既有登入失效', async t => {
  const { env, sqlite } = setup(t), admin = await bootstrap(env), chef = await addUser(env, admin.cookie, 'chef', 'Mixed.Chef');
  const before = sqlite.prepare('SELECT auth_version FROM staff_users WHERE id = ?').get(chef.user.id);
  assert.equal((await update(env, admin.cookie, chef.user.id, { username: 'MIXED.CHEF', name: '新的姓名' })).status, 200);
  assert.equal(sqlite.prepare('SELECT auth_version FROM staff_users WHERE id = ?').get(chef.user.id).auth_version, before.auth_version);
  const session = await getSessionUser(request('/api/auth/session', 'GET', undefined, chef.cookie), env.DB);
  assert.equal(session.username, 'mixed.chef');
  assert.equal(session.name, '新的姓名');
});

test('重名回傳 409 並保持姓名、角色、密碼、登入狀態與驗證版本，不洩漏資料庫資訊', async t => {
  const { env, sqlite } = setup(t), admin = await bootstrap(env), chef = await addUser(env, admin.cookie, 'chef');
  const before = sqlite.prepare('SELECT * FROM staff_users WHERE id = ?').get(chef.user.id);
  const response = await update(env, admin.cookie, chef.user.id, { username: 'ADMIN', name: '不可部分更新', role: 'warehouse', password: 'replacement-password-2026' });
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: '這個帳號名稱已被使用。' });
  const after = sqlite.prepare('SELECT * FROM staff_users WHERE id = ?').get(chef.user.id);
  assert.deepEqual(after, before);
  assert.equal(await verifyPassword(password, after.password_hash), true);
  assert.equal((await getSessionUser(request('/api/auth/session', 'GET', undefined, chef.cookie), env.DB)).id, chef.user.id);
});

test('修改登入帳號沿用 3～40 字元、允許符號與開頭格式限制', async t => {
  const { env, sqlite } = setup(t), admin = await bootstrap(env), chef = await addUser(env, admin.cookie, 'chef');
  for (const username of ['', 'ab', 'x'.repeat(41), '_start', 'a space', '帳號', null, 123]) {
    const response = await update(env, admin.cookie, chef.user.id, { username, name: '不可寫入' });
    assert.equal(response.status, 400, JSON.stringify(username));
    const current = sqlite.prepare('SELECT username, name FROM staff_users WHERE id = ?').get(chef.user.id);
    assert.equal(current.username, 'chef');
    assert.equal(current.name, chef.user.name);
  }
  assert.equal((await update(env, admin.cookie, chef.user.id, { username: 'Ab_-.09' })).status, 200);
  assert.equal(sqlite.prepare('SELECT username FROM staff_users WHERE id = ?').get(chef.user.id).username, 'ab_-.09');
  assert.equal((await update(env, admin.cookie, chef.user.id, { username: 'a'.repeat(40) })).status, 200);
});

test('一般角色不能修改任何帳號，停用帳號仍可由管理員改名且保持停用', async t => {
  const { env } = setup(t), admin = await bootstrap(env);
  for (const role of ['chef', 'warehouse', 'waiter']) {
    const account = await addUser(env, admin.cookie, role);
    assert.equal((await update(env, account.cookie, admin.user.id, { username: 'forbidden-admin' })).status, 403);
    assert.equal((await update(env, account.cookie, account.user.id, { username: `forbidden-${role}` })).status, 403);
    assert.equal((await update(env, admin.cookie, account.user.id, { active: false })).status, 200);
    const renamed = await update(env, admin.cookie, account.user.id, { username: `inactive-${role}` });
    assert.equal(renamed.status, 200);
    assert.equal((await renamed.json()).user.active, false);
    assert.equal((await login(env, `inactive-${role}`)).status, 401);
  }
});

test('並行競爭相同新帳號只有一位成功，失敗者全部欄位不變', async t => {
  const { env, sqlite } = setup(t), admin = await bootstrap(env), chef = await addUser(env, admin.cookie, 'chef'), waiter = await addUser(env, admin.cookie, 'waiter');
  const accounts = [chef, waiter];
  const before = accounts.map(account => sqlite.prepare('SELECT * FROM staff_users WHERE id = ?').get(account.user.id));
  const responses = await Promise.all(accounts.map((account, index) => update(env, admin.cookie, account.user.id, { username: 'shared-name', name: `成功姓名${index}`, password: 'shared-replacement-password' })));
  assert.deepEqual(responses.map(response => response.status).sort(), [200, 409]);
  const failure = responses.findIndex(response => response.status === 409);
  assert.deepEqual(sqlite.prepare('SELECT * FROM staff_users WHERE id = ?').get(accounts[failure].user.id), before[failure]);
  assert.equal(sqlite.prepare('SELECT count(*) AS count FROM staff_users WHERE username = ?').get('shared-name').count, 1);
});

test('登入與帳號改名競爭時拒絕已讀取的舊登入帳號建立 session', async t => {
  const { env, sqlite } = setup(t), admin = await bootstrap(env), chef = await addUser(env, admin.cookie, 'chef');
  sqlite.prepare('DELETE FROM staff_sessions WHERE user_id = ?').run(chef.user.id);
  let interrupted = false;
  const racing = { prepare(sql) {
    if (!interrupted && sql.startsWith('INSERT INTO staff_sessions')) {
      interrupted = true;
      // Keep auth_version unchanged to verify the username check independently.
      sqlite.prepare('UPDATE staff_users SET username = ? WHERE id = ?').run('renamed-during-login', chef.user.id);
    }
    return env.DB.prepare(sql);
  } };
  assert.equal((await login({ DB: racing }, 'chef')).status, 401);
  assert.equal(interrupted, true);
  assert.equal(sqlite.prepare('SELECT count(*) AS count FROM staff_sessions WHERE user_id = ?').get(chef.user.id).count, 0);
  assert.equal((await login(env, 'renamed-during-login')).status, 200);
});

test('帳號改名後清理舊 session 不會撤銷已使用新帳號建立的登入', async t => {
  const { env, sqlite } = setup(t), admin = await bootstrap(env), chef = await addUser(env, admin.cookie, 'chef');
  let newCookie, newLoginStatus, interrupted = false;
  const racing = { prepare(sql) {
    const statement = env.DB.prepare(sql);
    if (!interrupted && sql.startsWith('DELETE FROM staff_sessions WHERE user_id = ?')) {
      interrupted = true;
      return { bind(...args) { return { async run() {
        // The UPDATE has committed, but its obsolete-session cleanup has not run yet.
        const response = await login(env, 'renamed-before-cleanup');
        newLoginStatus = response.status;
        newCookie = cookieOf(response);
        return statement.bind(...args).run();
      } }; } };
    }
    return statement;
  } };
  assert.equal((await update({ DB: racing }, admin.cookie, chef.user.id, { username: 'renamed-before-cleanup' })).status, 200);
  assert.equal(interrupted, true);
  assert.equal(newLoginStatus, 200);
  const session = await getSessionUser(request('/api/auth/session', 'GET', undefined, newCookie), env.DB);
  assert.equal(session.id, chef.user.id);
  assert.equal(session.username, 'renamed-before-cleanup');
  assert.equal(await getSessionUser(request('/api/auth/session', 'GET', undefined, chef.cookie), env.DB), null);
  assert.equal(sqlite.prepare('SELECT count(*) AS count FROM staff_sessions WHERE user_id = ?').get(chef.user.id).count, 1);
});

test('改名同時降權或停用仍保留最後一位管理員，拒絕時不部分改名', async t => {
  const { env, sqlite } = setup(t), admin = await bootstrap(env);
  assert.equal((await update(env, admin.cookie, admin.user.id, { username: 'renamed-admin', role: 'waiter' })).status, 409);
  assert.equal((await update(env, admin.cookie, admin.user.id, { username: 'renamed-admin', active: false })).status, 409);
  assert.equal(sqlite.prepare('SELECT username FROM staff_users WHERE id = ?').get(admin.user.id).username, 'admin');
  assert.equal((await getSessionUser(request('/api/auth/session', 'GET', undefined, admin.cookie), env.DB)).id, admin.user.id);
});
