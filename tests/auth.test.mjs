import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { wrapDatabase } from '../src/local-db.mjs';
import { handleApi } from '../src/repository.js';
import { authorizeAction, getSessionUser, hashPassword, verifyPassword, handleAuthApi, AuthError } from '../src/auth.js';

const base = 'https://restaurant.test';
const password = 'safe-password-2026';
function setup(t) {
  const sqlite = new DatabaseSync(':memory:');
  const journal = JSON.parse(readFileSync(new URL('../drizzle/meta/_journal.json', import.meta.url), 'utf8'));
  for (const entry of journal.entries) sqlite.exec(readFileSync(new URL(`../drizzle/${entry.tag}.sql`, import.meta.url), 'utf8'));
  t.after(() => sqlite.close());
  return { sqlite, env: { DB: wrapDatabase(sqlite) } };
}
function request(path, method = 'GET', body, cookie, extraHeaders = {}) {
  return new Request(base + path, { method, headers: { 'oai-authenticated-user-id': 'private-owner', ...(body !== undefined ? { 'Content-Type': 'application/json', Origin: base } : {}), ...(cookie ? { Cookie: cookie } : {}), ...extraHeaders }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
}
function cookieOf(response) { return response.headers.get('set-cookie')?.split(';')[0]; }
async function bootstrap(env) {
  const response = await handleApi(request('/api/auth/setup', 'POST', { username: 'admin', name: '管理員', password }), env);
  assert.equal(response.status, 200);
  return { cookie: cookieOf(response), user: (await response.json()).user };
}
async function addUser(env, adminCookie, role, username = role) {
  const response = await handleApi(request('/api/auth/users', 'POST', { username, name: role === 'chef' ? '主廚' : role === 'warehouse' ? '倉管' : '服務員', password, role }, adminCookie), env);
  assert.equal(response.status, 201);
  const user = (await response.json()).user;
  const login = await handleApi(request('/api/auth/login', 'POST', { username, password }), env);
  assert.equal(login.status, 200);
  return { user, cookie: cookieOf(login) };
}
const action = (type, data = {}, version = 0) => ({ version, requestId: crypto.randomUUID(), staff: '偽造管理員', role: 'admin', action: { type, data } });

test('密碼使用獨立隨機鹽值，驗證成功且不保存原密碼', async () => {
  const first = await hashPassword(password), second = await hashPassword(password);
  assert.notEqual(first, second); assert.equal(first.includes(password), false);
  assert.equal(await verifyPassword(password, first), true);
  assert.equal(await verifyPassword('wrong-password', first), false);
  assert.equal(await verifyPassword(password, 'invalid-hash'), false);
  await assert.rejects(() => hashPassword('short'), /10～128/);
});
test('私人網站入口仍必要；首次建立唯一管理員後以 cookie 取得 session', async t => {
  const { env, sqlite } = setup(t);
  assert.equal((await handleApi(new Request(base + '/api/auth/session'), env)).status, 401);
  assert.deepEqual(await (await handleApi(request('/api/auth/session'), env)).json(), { user: null, needsSetup: true, aiConfigured: false });
  const response = await handleApi(request('/api/auth/setup', 'POST', { username: 'Admin', name: '管理員', password, role: 'waiter' }), env);
  assert.equal(response.status, 200); assert.match(response.headers.get('set-cookie'), /HttpOnly; SameSite=Strict/); assert.match(response.headers.get('set-cookie'), /Secure/);
  const cookie = cookieOf(response), user = (await response.json()).user;
  assert.equal(user.role, 'admin'); assert.equal(user.username, 'admin'); assert.equal(user.password_hash, undefined);
  const session = await (await handleApi(request('/api/auth/session', 'GET', undefined, cookie), env)).json();
  assert.deepEqual(session.user, user); assert.equal(session.needsSetup, false);
  assert.equal(sqlite.prepare('SELECT token_hash FROM staff_sessions').get().token_hash === cookie.split('=')[1], false);
  assert.equal((await handleApi(request('/api/auth/setup', 'POST', { username: 'other', name: '另一位', password }), env)).status, 409);
  assert.equal((await handleApi(request('/api/state'), env)).status, 401);
  assert.equal((await handleApi(request('/api/state', 'GET', undefined, cookie), env)).status, 200);
});
test('並行首次設定只建立一個管理員', async t => {
  const { env, sqlite } = setup(t);
  const results = await Promise.all(['first', 'second'].map(username => handleApi(request('/api/auth/setup', 'POST', { username, name: username, password }), env)));
  assert.deepEqual(results.map(response => response.status).sort(), [200, 409]);
  assert.equal(sqlite.prepare('SELECT count(*) AS count FROM staff_users').get().count, 1);
});
test('跨站請求與非 JSON 登入遭拒，無法透過瀏覽器送出跨站操作', async t => {
  const { env } = setup(t);
  const input = { username: 'admin', name: '管理員', password };
  assert.equal((await handleApi(request('/api/auth/setup', 'POST', input, null, { Origin: 'https://evil.test' }), env)).status, 403);
  assert.equal((await handleApi(request('/api/auth/setup', 'POST', input, null, { 'Sec-Fetch-Site': 'cross-site' }), env)).status, 403);
  assert.equal((await handleApi(request('/api/auth/setup', 'POST', input, null, { 'Content-Type': 'text/plain' }), env)).status, 415);
  assert.equal((await handleApi(request('/api/auth/setup', 'POST', input, null, { 'Content-Type': 'application/json-fake' }), env)).status, 415);
});
test('管理員可新增與列出帳號，帳號名稱不分大小寫且不公開雜湊', async t => {
  const { env } = setup(t), admin = await bootstrap(env);
  const chef = await addUser(env, admin.cookie, 'chef');
  const list = await (await handleApi(request('/api/auth/users', 'GET', undefined, admin.cookie), env)).json();
  assert.equal(list.users.length, 2); assert.equal(list.users.every(user => typeof user.active === 'boolean'), true);
  assert.equal(JSON.stringify(list).includes('password'), false);
  assert.equal((await handleApi(request('/api/auth/users', 'GET', undefined, chef.cookie), env)).status, 403);
  assert.equal((await handleApi(request('/api/auth/users', 'POST', { username: 'CHEF', name: '另一位', password, role: 'chef' }, admin.cookie), env)).status, 409);
  assert.equal((await handleApi(request('/api/auth/users', 'POST', { username: 'boss', name: '主管', password, role: 'superadmin' }, admin.cookie), env)).status, 400);
});
test('角色權限由 session 決定；偽造 staff/role 不影響倉管紀錄', async t => {
  const { env } = setup(t), admin = await bootstrap(env), warehouse = await addUser(env, admin.cookie, 'warehouse');
  const waiter = await addUser(env, admin.cookie, 'waiter'), chef = await addUser(env, admin.cookie, 'chef');
  const data = { ingredientId: 'rice', quantity: 80, expiresAt: '2030-12-31' };
  assert.equal((await handleApi(request('/api/action', 'POST', action('receiveStock', data), waiter.cookie), env)).status, 403);
  assert.equal((await handleApi(request('/api/action', 'POST', action('receiveStock', data), chef.cookie), env)).status, 403);
  const response = await handleApi(request('/api/action', 'POST', action('receiveStock', data), warehouse.cookie), env);
  assert.equal(response.status, 200);
  const snapshot = await response.json(); assert.equal(snapshot.state.stockHistory[0].staff, '倉管'); assert.equal(snapshot.version, 1);
  assert.equal((await handleApi(request('/api/action', 'POST', action('resetDemo', { confirm: 'RESET_DEMO' }, 1), warehouse.cookie), env)).status, 403);
  assert.equal((await handleApi(request('/api/recipes/suggest', 'POST', { name: '炒飯', servings: 1 }, waiter.cookie), env)).status, 403);
  assert.equal((await handleApi(request('/api/recipes/suggest', 'POST', { name: '炒飯', servings: 1 }, chef.cookie), env)).status, 503);
});
test('廚師配方保存、服務員接單、廚師製作與服務員送餐遵守流程權限', async t => {
  const { env } = setup(t), admin = await bootstrap(env), chef = await addUser(env, admin.cookie, 'chef'), waiter = await addUser(env, admin.cookie, 'waiter');
  const recipe = { name: '廚師白飯', price: 30, description: '測試自訂比例', baseServings: 1, recipe: { rice: 80 } };
  const savedResponse = await handleApi(request('/api/action', 'POST', action('saveRecipe', recipe), chef.cookie), env);
  assert.equal(savedResponse.status, 200); const saved = await savedResponse.json();
  const dish = saved.state.menu.find(item => item.name === recipe.name); assert.equal(dish.updatedBy, '主廚');
  const create = action('createOrder', { id: 'role-order', table: 1, items: [{ menuId: dish.id, quantity: 1 }] }, 1);
  assert.equal((await handleApi(request('/api/action', 'POST', create, chef.cookie), env)).status, 403);
  assert.equal((await handleApi(request('/api/action', 'POST', create, waiter.cookie), env)).status, 200);
  const prepare = action('transitionOrder', { orderId: 'role-order', expectedStatus: 'confirmed', status: 'preparing' }, 2);
  assert.equal((await handleApi(request('/api/action', 'POST', prepare, waiter.cookie), env)).status, 403);
  assert.equal((await handleApi(request('/api/action', 'POST', prepare, chef.cookie), env)).status, 200);
  const ready = action('transitionOrder', { orderId: 'role-order', expectedStatus: 'preparing', status: 'ready' }, 3);
  assert.equal((await handleApi(request('/api/action', 'POST', ready, chef.cookie), env)).status, 200);
  const serve = action('transitionOrder', { orderId: 'role-order', expectedStatus: 'ready', status: 'served' }, 4);
  assert.equal((await handleApi(request('/api/action', 'POST', serve, chef.cookie), env)).status, 403);
  assert.equal((await handleApi(request('/api/action', 'POST', serve, waiter.cookie), env)).status, 200);
});
test('不允許停用自己或移除最後一位管理員，並行降權仍保留一位管理員', async t => {
  const { env, sqlite } = setup(t), admin = await bootstrap(env);
  const path = '/api/auth/users/' + admin.user.id;
  assert.equal((await handleApi(request(path, 'POST', { active: false }, admin.cookie), env)).status, 409);
  assert.equal((await handleApi(request(path, 'POST', { role: 'waiter' }, admin.cookie), env)).status, 409);
  const second = await addUser(env, admin.cookie, 'admin', 'second-admin');
  const results = await Promise.all([
    handleApi(request(path, 'POST', { role: 'waiter' }, admin.cookie), env),
    handleApi(request('/api/auth/users/' + second.user.id, 'POST', { role: 'waiter' }, second.cookie), env),
  ]);
  assert.deepEqual(results.map(response => response.status).sort(), [200, 409]);
  assert.equal(sqlite.prepare("SELECT count(*) AS count FROM staff_users WHERE active = 1 AND role = 'admin'").get().count, 1);
});
test('停用帳號、重設密碼及角色變更會撤銷 session，登出與 session 到期無法續用', async t => {
  const { env, sqlite } = setup(t), admin = await bootstrap(env), chef = await addUser(env, admin.cookie, 'chef');
  const path = '/api/auth/users/' + chef.user.id;
  assert.equal((await handleApi(request(path, 'POST', { password: 'new-password-2026' }, admin.cookie), env)).status, 200);
  assert.equal((await handleApi(request('/api/state', 'GET', undefined, chef.cookie), env)).status, 401);
  assert.equal((await handleApi(request('/api/auth/login', 'POST', { username: 'chef', password }), env)).status, 401);
  let login = await handleApi(request('/api/auth/login', 'POST', { username: 'chef', password: 'new-password-2026' }), env), cookie = cookieOf(login);
  assert.equal(login.status, 200);
  assert.equal((await handleApi(request(path, 'POST', { role: 'waiter' }, admin.cookie), env)).status, 200);
  assert.equal(await getSessionUser(request('/api/state', 'GET', undefined, cookie), env.DB), null);
  login = await handleApi(request('/api/auth/login', 'POST', { username: 'chef', password: 'new-password-2026' }), env); cookie = cookieOf(login);
  assert.equal((await handleApi(request(path, 'POST', { active: false }, admin.cookie), env)).status, 200);
  assert.equal(await getSessionUser(request('/api/state', 'GET', undefined, cookie), env.DB), null);
  assert.equal((await handleApi(request('/api/auth/login', 'POST', { username: 'chef', password: 'new-password-2026' }), env)).status, 401);
  const logout = await handleApi(request('/api/auth/logout', 'POST', {}, admin.cookie), env);
  assert.match(logout.headers.get('set-cookie'), /Max-Age=0/); assert.equal((await handleApi(request('/api/state', 'GET', undefined, admin.cookie), env)).status, 401);
  login = await handleApi(request('/api/auth/login', 'POST', { username: 'admin', password }), env); cookie = cookieOf(login);
  sqlite.prepare('UPDATE staff_sessions SET expires_at = ?').run(Date.now() - 1);
  assert.equal((await handleApi(request('/api/state', 'GET', undefined, cookie), env)).status, 401);
});
test('登入限制寫入資料庫，重建請求後仍限制，15 分鐘後可恢復', async t => {
  const { env, sqlite } = setup(t); await bootstrap(env);
  const now = Date.now(), login = request('/api/auth/login', 'POST', { username: 'admin', password: 'incorrect-password' });
  for (let index = 0; index < 8; index++) await assert.rejects(() => handleAuthApi(login, env, { username: 'admin', password: 'incorrect-password' }, now), error => error instanceof AuthError && error.status === 401);
  assert.ok(sqlite.prepare('SELECT attempts FROM staff_login_limits WHERE key LIKE ?').get('account:%').attempts >= 8);
  await assert.rejects(() => handleAuthApi(login, env, { username: 'admin', password }, now + 100), error => error.status === 429);
  const recovered = await handleAuthApi(login, env, { username: 'admin', password }, now + 15 * 60 * 1000 + 1);
  assert.equal(recovered.status, 200);
});
test('登入期間重設密碼不會建立舊密碼 session，並行改姓名不會覆蓋新密碼', async t => {
  const { env, sqlite } = setup(t), admin = await bootstrap(env), chef = await addUser(env, admin.cookie, 'chef');
  const replacement = await hashPassword('replacement-password-2026');
  let interrupted = false;
  const racing = { prepare(sql) {
    if (!interrupted && sql.startsWith('INSERT INTO staff_sessions')) {
      interrupted = true;
      sqlite.prepare('UPDATE staff_users SET password_hash = ? WHERE id = ?').run(replacement, chef.user.id);
      sqlite.prepare('DELETE FROM staff_sessions WHERE user_id = ?').run(chef.user.id);
    }
    return env.DB.prepare(sql);
  } };
  const login = await handleApi(request('/api/auth/login', 'POST', { username: 'chef', password }), { DB: racing });
  assert.equal(login.status, 401); assert.equal(sqlite.prepare('SELECT count(*) AS count FROM staff_sessions WHERE user_id = ?').get(chef.user.id).count, 0);
  const path = '/api/auth/users/' + chef.user.id;
  const responses = await Promise.all([
    handleApi(request(path, 'POST', { password: 'final-password-2026' }, admin.cookie), env),
    handleApi(request(path, 'POST', { name: '新姓名' }, admin.cookie), env),
  ]);
  assert.equal(responses.every(response => response.status === 200), true);
  const row = sqlite.prepare('SELECT * FROM staff_users WHERE id = ?').get(chef.user.id);
  assert.equal(row.name, '新姓名'); assert.equal(await verifyPassword('final-password-2026', row.password_hash), true);
});
test('每種角色的允許動作與禁止動作均以伺服器規則判定', () => {
  for (const [role, types] of Object.entries({ warehouse: ['addIngredient', 'receiveStock', 'setMinStock', 'wasteStock'], chef: ['saveRecipe', 'consumeRecipe'], waiter: ['createOrder', 'applyService', 'changeService'] })) {
    for (const type of types) assert.doesNotThrow(() => authorizeAction({ role }, { type }));
    assert.throws(() => authorizeAction({ role }, { type: 'resetDemo' }), error => error.status === 403);
  }
  assert.doesNotThrow(() => authorizeAction({ role: 'waiter' }, { type: 'transitionOrder', data: { expectedStatus: 'confirmed', status: 'cancelled' } }));
  assert.throws(() => authorizeAction({ role: 'waiter' }, { type: 'transitionOrder', data: { expectedStatus: 'preparing', status: 'cancelled' } }), error => error.status === 403);
  assert.throws(() => authorizeAction(null, { type: 'receiveStock' }), error => error.status === 401);
});
