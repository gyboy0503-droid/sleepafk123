import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { wrapDatabase } from '../src/local-db.mjs';
import { handleApi, readState } from '../src/repository.js';
import { staffMealStats } from '../dist/staff-meals-domain.js';

const origin = 'https://staff-deletion.test';
const password = 'isolated-delete-password-2026';
function request(path, method = 'GET', body, cookie, extraHeaders = {}) {
  return new Request(origin + path, {
    method,
    headers: { 'oai-authenticated-user-id': 'isolated-account-test', ...(body === undefined ? {} : { 'Content-Type': 'application/json', Origin: origin }), ...(cookie ? { Cookie: cookie } : {}), ...extraHeaders },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
const cookieOf = response => response.headers.get('set-cookie')?.split(';')[0];
const userPath = user => '/api/auth/users/' + encodeURIComponent(user.id);
const deletePath = user => userPath(user) + '/delete';
async function expectResponse(response, status) {
  const body = await response.json();
  assert.equal(response.status, status, JSON.stringify(body));
  return body;
}
async function fixture(t) {
  const sqlite = new DatabaseSync(':memory:');
  const journal = JSON.parse(readFileSync(new URL('../drizzle/meta/_journal.json', import.meta.url), 'utf8'));
  for (const entry of journal.entries) sqlite.exec(readFileSync(new URL('../drizzle/' + entry.tag + '.sql', import.meta.url), 'utf8'));
  t.after(() => sqlite.close());
  const db = wrapDatabase(sqlite), env = { DB: db };
  const first = await handleApi(request('/api/auth/setup', 'POST', { username: 'delete-admin', name: '隔離管理員', password }), env);
  const admin = { user: (await expectResponse(first, 200)).user, cookie: cookieOf(first) };
  async function login(username) {
    const response = await handleApi(request('/api/auth/login', 'POST', { username, password }), env);
    return { response, cookie: cookieOf(response) };
  }
  async function create(role, username = 'delete-' + role) {
    const response = await handleApi(request('/api/auth/users', 'POST', { username, name: '隔離' + role, role, password }, admin.cookie), env);
    const user = (await expectResponse(response, 201)).user;
    const session = await login(username); await expectResponse(session.response, 200);
    return { user, cookie: session.cookie };
  }
  const call = (path, method, body, cookie = admin.cookie, headers) => handleApi(request(path, method, body, cookie, headers), env);
  async function action(type, data, cookie = admin.cookie) {
    const snapshot = await readState(db);
    return expectResponse(await call('/api/action', 'POST', { version: snapshot.version, requestId: crypto.randomUUID(), action: { type, data } }, cookie), 200);
  }
  return { sqlite, db, env, admin, call, create, login, action };
}

test('管理員可真正刪除企業帳號，所有既有登入立即失效且帳號不再列出', async t => {
  const f = await fixture(t), chef = await f.create('chef');
  const another = await f.login(chef.user.username); await expectResponse(another.response, 200);
  assert.equal(f.sqlite.prepare('SELECT count(*) AS count FROM staff_sessions WHERE user_id = ?').get(chef.user.id).count, 2);
  const deleted = await expectResponse(await f.call(deletePath(chef.user), 'POST', { username: chef.user.username }), 200);
  assert.equal(deleted.deleted, true); assert.equal(deleted.id, chef.user.id);
  assert.equal(f.sqlite.prepare('SELECT id FROM staff_users WHERE id = ?').get(chef.user.id), undefined);
  assert.equal(f.sqlite.prepare('SELECT count(*) AS count FROM staff_sessions WHERE user_id = ?').get(chef.user.id).count, 0);
  for (const cookie of [chef.cookie, another.cookie]) await expectResponse(await f.call('/api/state', 'GET', undefined, cookie), 401);
  await expectResponse((await f.login(chef.user.username)).response, 401);
  const list = await expectResponse(await f.call('/api/auth/users', 'GET'), 200);
  assert.ok(list.users.every(user => user.id !== chef.user.id));
  assert.equal((await expectResponse(await f.call('/api/auth/session', 'GET'), 200)).needsSetup, false);
});

test('刪除帳號僅允許管理員，以同來源 JSON 操作且不能用一般更新冒充刪除', async t => {
  const f = await fixture(t), target = await f.create('chef');
  for (const role of ['chef', 'warehouse', 'waiter']) {
    const actor = role === 'chef' ? target : await f.create(role);
    await expectResponse(await f.call(deletePath(target.user), 'POST', { username: target.user.username }, actor.cookie), 403);
  }
  await expectResponse(await f.call(deletePath(target.user), 'POST', { username: target.user.username }, null), 401);
  for (const headers of [{ Origin: 'https://other.test' }, { 'Sec-Fetch-Site': 'cross-site' }]) {
    await expectResponse(await f.call(deletePath(target.user), 'POST', { username: target.user.username }, f.admin.cookie, headers), 403);
  }
  await expectResponse(await f.call(deletePath(target.user), 'POST', { username: target.user.username }, f.admin.cookie, { 'Content-Type': 'text/plain' }), 415);
  await expectResponse(await f.call(deletePath(target.user), 'GET'), 405);
  await expectResponse(await f.call(userPath(target.user), 'POST', { deleted: true }), 200);
  assert.ok(f.sqlite.prepare('SELECT id FROM staff_users WHERE id = ?').get(target.user.id));
});

test('刪除必須精確確認目前登入帳號；缺少、大小寫不同或改名前確認均不會刪除', async t => {
  const f = await fixture(t), target = await f.create('warehouse');
  for (const body of [{}, { username: null }, { username: 42 }, { username: '' }, { username: target.user.username.toUpperCase() }, { username: ' ' + target.user.username }]) {
    await expectResponse(await f.call(deletePath(target.user), 'POST', body), 409);
  }
  await expectResponse(await f.call(userPath(target.user), 'POST', { username: 'renamed-warehouse' }), 200);
  await expectResponse(await f.call(deletePath(target.user), 'POST', { username: target.user.username }), 409);
  assert.equal(f.sqlite.prepare('SELECT username FROM staff_users WHERE id = ?').get(target.user.id).username, 'renamed-warehouse');
  await expectResponse(await f.call(deletePath(target.user), 'POST', { username: 'renamed-warehouse' }), 200);
  await expectResponse(await f.call(deletePath(target.user), 'POST', { username: 'renamed-warehouse' }), 404);
});

test('目前登入帳號不能自刪，且授權後另一管理員失效的競態仍保住最後一位管理員', async t => {
  const f = await fixture(t);
  await expectResponse(await f.call(deletePath(f.admin.user), 'POST', { username: f.admin.user.username }), 409);
  const second = await f.create('admin', 'second-delete-admin');
  await expectResponse(await f.call(deletePath(f.admin.user), 'POST', { username: f.admin.user.username }), 409);
  let changed = false;
  const racing = { prepare(sql) {
    if (!changed && /^DELETE FROM staff_users\b/.test(sql)) {
      changed = true;
      f.sqlite.prepare("UPDATE staff_users SET role = 'waiter', auth_version = auth_version + 1 WHERE id = ?").run(f.admin.user.id);
    }
    return f.db.prepare(sql);
  } };
  await expectResponse(await handleApi(request(deletePath(second.user), 'POST', { username: second.user.username }, f.admin.cookie), { DB: racing }), 409);
  assert.equal(changed, true);
  assert.equal(f.sqlite.prepare("SELECT count(*) AS count FROM staff_users WHERE active = 1 AND role = 'admin'").get().count, 1);
  assert.ok(f.sqlite.prepare('SELECT id FROM staff_users WHERE id = ?').get(second.user.id));
});

test('並行互刪管理員，以及刪除與自己降權同時發生，均保留至少一位啟用管理員', async t => {
  for (const scenario of ['cross-delete', 'delete-and-demote']) {
    await t.test(scenario, async t => {
      const f = await fixture(t), second = await f.create('admin', 'concurrent-delete-admin');
      const calls = scenario === 'cross-delete'
        ? [f.call(deletePath(second.user), 'POST', { username: second.user.username }), f.call(deletePath(f.admin.user), 'POST', { username: f.admin.user.username }, second.cookie)]
        : [f.call(deletePath(second.user), 'POST', { username: second.user.username }), f.call(userPath(f.admin.user), 'POST', { role: 'waiter' })];
      const responses = await Promise.all(calls), statuses = responses.map(response => response.status);
      assert.equal(statuses.filter(status => status === 200).length, 1, JSON.stringify(statuses));
      assert.ok(statuses.every(status => [200, 401, 409].includes(status)), JSON.stringify(statuses));
      assert.equal(f.sqlite.prepare("SELECT count(*) AS count FROM staff_users WHERE active = 1 AND role = 'admin'").get().count, 1);
    });
  }
});

test('改名與刪除保留真實員工餐、評價、通知及營運紀錄；同名新帳號不接續舊身分', async t => {
  const f = await fixture(t), chef = await f.create('chef');
  const developmentId = crypto.randomUUID(), roundId = crypto.randomUUID(), openRoundId = crypto.randomUUID();
  const development = { id: developmentId, expectedRevision: 0, name: '刪帳保留試吃料理', category: 'food', baseServings: 1, recipe: { tomato: 50 }, description: '隔離員工餐完整作法', ingredientIds: ['tomato'], sources: [], origin: 'manual' };
  await f.action('saveStaffMealDevelopment', development, chef.cookie);
  await f.action('prepareStaffMeal', { id: roundId, developmentId, servings: 1, overrides: {}, note: '保留領料歷史' }, chef.cookie);
  await f.action('openStaffMealRatings', { roundId }, chef.cookie);
  await f.action('rateStaffMeal', { roundId, reply: 'rated', stars: 4, comment: '刪帳前的具名評論' }, chef.cookie);
  await f.action('closeStaffMealRatings', { roundId }, chef.cookie);
  await f.action('decideStaffMeal', { roundId, decision: 'approve', reason: '保留管理員決定', price: 85, promotionText: '隔離菜單' });
  await f.action('prepareStaffMeal', { id: openRoundId, developmentId, servings: 1, overrides: {} }, chef.cookie);
  await f.action('openStaffMealRatings', { roundId: openRoundId }, chef.cookie);
  await f.action('rateStaffMeal', { roundId: openRoundId, reply: 'rated', stars: 5, comment: '新同名帳號不能接手' }, chef.cookie);
  await f.action('markStaffNotificationRead', { notificationId: 'staff-meal-' + openRoundId }, chef.cookie);
  const stored = () => ({ ...f.sqlite.prepare('SELECT version, payload, updated_at FROM restaurant_state WHERE id = ?').get('main') });
  const before = stored(), history = JSON.parse(before.payload), stats = staffMealStats(history.staffMealRounds.find(round => round.id === openRoundId));
  assert.ok(history.stockHistory.some(row => row.staff === chef.user.name));
  assert.ok(history.recipeConsumptions.some(row => row.staffId === chef.user.id));
  await expectResponse(await f.call(userPath(chef.user), 'POST', { username: 'renamed-chef' }), 200);
  assert.deepEqual(stored(), before);
  await expectResponse(await f.call('/api/state', 'GET', undefined, chef.cookie), 401);
  await expectResponse((await f.login(chef.user.username)).response, 401);
  const renamedSession = await f.login('renamed-chef');
  assert.equal((await expectResponse(renamedSession.response, 200)).user.id, chef.user.id);
  await expectResponse(await f.call(deletePath(chef.user), 'POST', { username: 'renamed-chef' }), 200);
  await expectResponse(await f.call('/api/state', 'GET', undefined, renamedSession.cookie), 401);
  assert.deepEqual(stored(), before);
  const replacement = await f.create('chef', 'renamed-chef');
  assert.notEqual(replacement.user.id, chef.user.id);
  const notices = await expectResponse(await f.call('/api/staff-meals/notifications', 'GET', undefined, replacement.cookie), 200);
  assert.ok(notices.notifications.every(notice => notice.roundId !== openRoundId && notice.roundId !== roundId));
  const current = await readState(f.db);
  await expectResponse(await f.call('/api/action', 'POST', { version: current.version, requestId: crypto.randomUUID(), action: { type: 'rateStaffMeal', data: { roundId: openRoundId, reply: 'rated', stars: 1 } } }, replacement.cookie), 400);
  assert.deepEqual(stored(), before);
  assert.deepEqual(staffMealStats((await readState(f.db)).state.staffMealRounds.find(round => round.id === openRoundId)), stats);
});

test('刪除已停用帳號亦成功；session 清除失敗仍無法用殘留 cookie 取得權限', async t => {
  const f = await fixture(t), target = await f.create('waiter');
  await expectResponse(await f.call(userPath(target.user), 'POST', { active: false }), 200);
  await expectResponse(await f.call(deletePath(target.user), 'POST', { username: target.user.username }), 200);
  const orphan = await f.create('chef', 'cleanup-failure-chef');
  // This isolated database intentionally permits orphan sessions so the test
  // proves authorization fails even if both cleanup paths are unavailable.
  f.sqlite.exec('PRAGMA foreign_keys = OFF');
  let attemptedCleanup = false;
  const failingCleanup = { prepare(sql) {
    if (/^DELETE FROM staff_sessions WHERE user_id = \?/.test(sql)) {
      attemptedCleanup = true;
      return { bind() { return { async run() { throw new Error('Synthetic session cleanup failure'); } }; } };
    }
    return f.db.prepare(sql);
  } };
  await expectResponse(await handleApi(request(deletePath(orphan.user), 'POST', { username: orphan.user.username }, f.admin.cookie), { DB: failingCleanup }), 200);
  assert.equal(attemptedCleanup, true);
  assert.equal(f.sqlite.prepare('SELECT count(*) AS count FROM staff_sessions WHERE user_id = ?').get(orphan.user.id).count, 1);
  assert.equal(f.sqlite.prepare('SELECT id FROM staff_users WHERE id = ?').get(orphan.user.id), undefined);
  await expectResponse(await f.call('/api/state', 'GET', undefined, orphan.cookie), 401);
  assert.equal((await expectResponse(await f.call('/api/auth/session', 'GET', undefined, orphan.cookie), 200)).user, null);
  await expectResponse((await f.login(orphan.user.username)).response, 401);
});
