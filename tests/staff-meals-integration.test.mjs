import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { wrapDatabase } from '../src/local-db.mjs';
import { handleApi, mutateState, readState } from '../src/repository.js';
import { publicMenu } from '../src/customer.js';
import { staffMealStats } from '../dist/staff-meals-domain.js';
import { readActiveStaffRoster } from '../src/staff-meals.js';

const origin = 'https://staff-meal.test';
async function fixture(t) {
  const sqlite = new DatabaseSync(':memory:');
  const journal = JSON.parse(readFileSync(new URL('../drizzle/meta/_journal.json', import.meta.url), 'utf8'));
  for (const entry of journal.entries) sqlite.exec(readFileSync(new URL('../drizzle/' + entry.tag + '.sql', import.meta.url), 'utf8'));
  t.after(() => sqlite.close());
  const db = wrapDatabase(sqlite), users = {}, cookies = {}, now = Date.now();
  // Isolated sessions let these tests focus on real session lookup and role
  // enforcement. Password login is exercised by auth and browser tests.
  for (const role of ['admin', 'chef', 'warehouse', 'waiter']) {
    const id = 'qa-' + role, name = ['warehouse', 'waiter'].includes(role) ? '同名員工' : '測試' + role;
    users[role] = { id, name, role, active: true };
    sqlite.prepare('INSERT INTO staff_users (id,username,name,role,active,password_hash,created_at,updated_at,auth_version) VALUES (?,?,?,?,?,?,?,?,?)').run(id, id, name, role, 1, 'isolated-session-fixture', now, now, 0);
    const token = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('hex');
    const digest = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))).toString('hex');
    sqlite.prepare('INSERT INTO staff_sessions (token_hash,user_id,created_at,expires_at,auth_version) VALUES (?,?,?,?,?)').run(digest, id, now, now + 3600000, 0);
    cookies[role] = 'restaurant_session=' + token;
  }
  const request = (path, body, role = 'admin') => handleApi(new Request(origin + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'oai-authenticated-user-id': 'isolated-test', ...(cookies[role] ? { cookie: cookies[role] } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json', origin }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }), { DB: db });
  const action = async (type, data, role = 'admin', expected = 200, requestId = crypto.randomUUID()) => {
    const current = await readState(db), response = await request('/api/action', { version: current.version, requestId, staff: '偽造操作姓名', action: { type, data } }, role);
    const result = await response.json();
    assert.equal(response.status, expected, JSON.stringify(result));
    return result;
  };
  const developmentId = crypto.randomUUID(), roundId = crypto.randomUUID();
  const development = { id: developmentId, expectedRevision: 0, name: '員工餐番茄開發', category: 'food', baseServings: 1, recipe: { tomato: 50 }, description: 'PRIVATE 試吃作法', ingredientIds: ['tomato'], sources: [{ title: '隔離測試來源', url: 'https://fixtures.invalid/recipe' }], origin: 'manual' };
  const prepare = { id: roundId, developmentId, servings: 1, overrides: {}, note: '隔離員工餐' };
  const start = async (open = true) => {
    await action('saveStaffMealDevelopment', development, 'chef');
    await action('prepareStaffMeal', prepare, 'chef');
    if (open) await action('openStaffMealRatings', { roundId }, 'chef');
  };
  const publication = { roundId, decision: 'approve', reason: '採納本輪試吃意見', name: '核准番茄料理', category: 'food', price: 85, promotionText: '店家核定的料理介紹。' };
  return { sqlite, db, users, cookies, request, action, development, developmentId, prepare, roundId, start, publication };
}

test('新內部功能拒絕匿名；開發配方与員工評論不進公開菜單', async t => {
  const f = await fixture(t);
  assert.equal((await f.request('/api/staff-meals/notifications', undefined, 'guest')).status, 401);
  await f.start();
  for (const role of ['warehouse', 'waiter']) await f.action('saveStaffMealDevelopment', { ...f.development, id: crypto.randomUUID() }, role, 403);
  const menu = await (await f.request('/api/public/menu', undefined, 'guest')).json();
  assert.equal(menu.menu.length, 3);
  for (const token of ['員工餐番茄開發', 'PRIVATE', 'roster', 'ratings', 'staffMealDevelopments']) assert.ok(!JSON.stringify(menu).includes(token));
});

test('四角色各一份回覆，忽略偽造身分，修改不增票，沒吃到不計平均', async t => {
  const f = await fixture(t); await f.start();
  await f.action('rateStaffMeal', { roundId: f.roundId, reply: 'rated', stars: 5, comment: '<img src=x onerror=alert(1)>', userId: f.users.admin.id, name: '偽造管理員' }, 'waiter');
  await f.action('rateStaffMeal', { roundId: f.roundId, reply: 'not-eaten' }, 'warehouse');
  await f.action('rateStaffMeal', { roundId: f.roundId, reply: 'rated', stars: 3 }, 'chef');
  let round = (await readState(f.db)).state.staffMealRounds[0], stats = staffMealStats(round);
  assert.deepEqual([stats.total, stats.rated, stats.notEaten, stats.unanswered, stats.average], [4, 2, 1, 1, 4]);
  const waiter = round.ratings.find(reply => reply.userId === f.users.waiter.id);
  assert.equal(waiter.name, '同名員工'); assert.equal(waiter.comment, '<img src=x onerror=alert(1)>');
  assert.ok(!round.ratings.some(reply => reply.userId === f.users.admin.id));
  await f.action('rateStaffMeal', { roundId: f.roundId, reply: 'rated', stars: 1 }, 'waiter');
  round = (await readState(f.db)).state.staffMealRounds[0];
  assert.equal(round.ratings.length, 3); assert.equal(staffMealStats(round).average, 2);
  for (const stars of [0, 6, 2.5, '5']) await f.action('rateStaffMeal', { roundId: f.roundId, reply: 'rated', stars }, 'admin', 400);
  await f.action('rateStaffMeal', { roundId: f.roundId, reply: 'not-eaten', stars: 5 }, 'admin', 400);
  await f.action('rateStaffMeal', { roundId: f.roundId, reply: 'not-eaten' }, 'admin');
  assert.equal(staffMealStats((await readState(f.db)).state.staffMealRounds[0]).unanswered, 0);
});

test('同名不同帳號不能重播別人的回覆識別；通知已讀只改自己', async t => {
  const f = await fixture(t); await f.start();
  const requestId = crypto.randomUUID(), data = { roundId: f.roundId, reply: 'rated', stars: 4 };
  await f.action('rateStaffMeal', data, 'waiter', 200, requestId);
  await f.action('rateStaffMeal', data, 'warehouse', 409, requestId);
  const before = await (await f.request('/api/staff-meals/notifications', undefined, 'chef')).json();
  const notification = before.notifications.find(item => item.type === 'staff-meal');
  await f.action('markStaffNotificationRead', { notificationId: notification.id, userId: f.users.admin.id }, 'chef');
  const chef = await (await f.request('/api/staff-meals/notifications', undefined, 'chef')).json();
  const admin = await (await f.request('/api/staff-meals/notifications')).json();
  assert.equal(chef.notifications.find(item => item.id === notification.id).read, true);
  assert.equal(admin.notifications.find(item => item.id === notification.id).read, false);
  await f.action('markStaffNotificationRead', { notificationId: 'unknown-notification' }, 'waiter', 400);
});

test('上架須已結束且有實際星數，允許未答，全流程只有管理員能決定', async t => {
  const f = await fixture(t); await f.start();
  await f.action('decideStaffMeal', f.publication, 'admin', 400);
  for (const role of ['chef', 'warehouse', 'waiter']) await f.action('decideStaffMeal', f.publication, role, 403);
  await f.action('rateStaffMeal', { roundId: f.roundId, reply: 'rated', stars: 4 }, 'waiter');
  for (const role of ['warehouse', 'waiter']) await f.action('closeStaffMealRatings', { roundId: f.roundId }, role, 403);
  await f.action('closeStaffMealRatings', { roundId: f.roundId }, 'chef');
  for (const role of ['admin', 'chef', 'warehouse', 'waiter']) await f.action('rateStaffMeal', { roundId: f.roundId, reply: 'rated', stars: 5 }, role, 400);
  const accepted = await f.action('decideStaffMeal', f.publication);
  const round = accepted.state.staffMealRounds[0], dish = accepted.state.menu.at(-1);
  assert.equal(staffMealStats(round).unanswered, 3); assert.equal(round.decision.by.id, f.users.admin.id);
  assert.equal(dish.leftover, undefined); assert.equal(dish.price, 85);
  assert.equal(dish.staffMeal.roundId, f.roundId);
  const later = Date.now() + 3 * 86400000;
  assert.ok(publicMenu(accepted.state, later).some(item => item.id === dish.id), '常態菜不因營業日切換下架');
  const replay = await f.action('decideStaffMeal', f.publication);
  assert.equal(replay.state.menu.filter(item => item.id === dish.id).length, 1);
  await f.action('decideStaffMeal', { ...f.publication, reason: '另一次決定' }, 'admin', 400);
});

test('只有沒吃到不能上架；名冊與評價姓名在改名停用後保留', async t => {
  const f = await fixture(t); await f.start();
  f.sqlite.prepare('UPDATE staff_users SET name=? WHERE id=?').run('後來的姓名', f.users.waiter.id);
  await f.action('rateStaffMeal', { roundId: f.roundId, reply: 'not-eaten' }, 'waiter');
  f.sqlite.prepare('UPDATE staff_users SET active=0 WHERE id=?').run(f.users.warehouse.id);
  assert.equal((await f.request('/api/state', undefined, 'warehouse')).status, 401);
  const roster = await readActiveStaffRoster(f.db);
  assert.equal(roster.length, 3); assert.ok(roster.every(user => !Object.hasOwn(user, 'username')));
  const round = (await readState(f.db)).state.staffMealRounds[0];
  assert.equal(round.roster.length, 4); assert.equal(round.ratings[0].name, '同名員工');
  await f.action('closeStaffMealRatings', { roundId: f.roundId }, 'admin');
  await f.action('decideStaffMeal', f.publication, 'admin', 400);
});

test('領料重播跨過500筆收據仍不重扣，同識別異內容拒絕', async t => {
  const f = await fixture(t);
  await f.action('saveStaffMealDevelopment', f.development, 'chef');
  const first = await f.action('prepareStaffMeal', f.prepare, 'chef');
  const balance = first.state.lots.find(lot => lot.id === 'tomato-01').quantity;
  const payload = { ...first.state, requests: [] };
  f.sqlite.prepare('UPDATE restaurant_state SET payload=? WHERE id=?').run(JSON.stringify(payload), 'main');
  const replay = await f.action('prepareStaffMeal', f.prepare, 'chef');
  assert.equal(replay.state.staffMealRounds.length, 1);
  assert.equal(replay.state.lots.find(lot => lot.id === 'tomato-01').quantity, balance);
  assert.equal(replay.state.recipeConsumptions.filter(item => item.id === f.roundId).length, 1);
  await f.action('prepareStaffMeal', { ...f.prepare, servings: 2 }, 'chef', 400);
  await f.action('prepareStaffMeal', { ...f.prepare, id: crypto.randomUUID(), servings: 100 }, 'chef', 400);
  assert.equal((await readState(f.db)).state.lots.find(lot => lot.id === 'tomato-01').quantity, balance);
});

test('並行員工餐製作CAS只提交一次，保留另一操作衝突且無部分扣料', async t => {
  const f = await fixture(t);
  await f.action('saveStaffMealDevelopment', f.development, 'chef');
  const current = await readState(f.db);
  const inputs = ['chef', 'admin'].map(role => ({ role, input: { version: current.version, requestId: crypto.randomUUID(), staff: f.users[role].name, action: { type: 'prepareStaffMeal', data: { ...f.prepare, id: crypto.randomUUID() } } } }));
  const results = await Promise.allSettled(inputs.map(({ role, input }) => mutateState(f.db, input, Date.now(), { staffUser: f.users[role] })));
  assert.equal(results.filter(item => item.status === 'fulfilled').length, 1);
  assert.equal(results.find(item => item.status === 'rejected').reason.status, 409);
  const saved = await readState(f.db);
  assert.equal(saved.state.staffMealRounds.length, 1);
  assert.equal(saved.state.lots.find(lot => lot.id === 'tomato-01').quantity, 250);
  assert.equal(saved.state.stockHistory.filter(item => item.action === '員工餐領料').length, 1);
});

test('常態上架配方不能透過一般編輯去掉試吃關聯或借舊評改料', async t => {
  const f = await fixture(t); await f.start();
  await f.action('rateStaffMeal', { roundId: f.roundId, reply: 'rated', stars: 4 }, 'waiter');
  await f.action('closeStaffMealRatings', { roundId: f.roundId }, 'chef');
  const accepted = await f.action('decideStaffMeal', f.publication), dish = accepted.state.menu.at(-1);
  await f.action('saveRecipe', { ...dish, staffMeal: undefined, recipe: { tomato: 55 } }, 'chef', 400);
  const renamed = await f.action('saveRecipe', { ...dish, staffMeal: undefined, name: '店家新菜名', price: 90 }, 'chef');
  const saved = renamed.state.menu.find(item => item.id === dish.id);
  assert.deepEqual(saved.staffMeal, dish.staffMeal); assert.equal(saved.price, 90);
  const development = renamed.state.staffMealDevelopments[0];
  await f.action('saveStaffMealDevelopment', { ...development, expectedRevision: development.revision, recipe: { tomato: 60 } }, 'chef');
  const otherRound = crypto.randomUUID();
  await f.action('prepareStaffMeal', { ...f.prepare, id: otherRound }, 'chef');
  await f.action('openStaffMealRatings', { roundId: otherRound }, 'chef');
  const before = await readState(f.db);
  assert.equal(before.state.staffMealRounds.find(item => item.id === f.roundId).recipeSnapshot.recipe.tomato, 50);
});

test('新即期限定入口要求員工餐，普通新增及舊限定菜編輯保留', async t => {
  const f = await fixture(t);
  const current = await readState(f.db);
  const legacy = { name: '舊限定菜', price: 95, category: 'food', promotionText: '既有限定文案', description: '舊作法', baseServings: 1, recipe: { tomato: 50 }, active: true, confirmed: true, leftover: { ingredientIds: ['tomato'], sources: [], changes: [], dailyLimit: null } };
  await f.action('saveRecipe', legacy, 'chef', 400);
  await f.action('saveRecipe', { ...legacy, leftover: undefined, name: '普通新菜' }, 'chef');
  const snapshot = await readState(f.db);
  // Construct a legacy fixture through the trusted repository helper, without
  // passing a live session actor; the public API cannot use this bypass.
  const seeded = await mutateState(f.db, { version: snapshot.version, requestId: crypto.randomUUID(), staff: '舊資料fixture', action: { type: 'saveRecipe', data: legacy } });
  const dish = seeded.state.menu.at(-1);
  const edited = await f.action('saveRecipe', { ...dish, name: '舊限定菜調整名稱', confirmed: true }, 'chef');
  assert.equal(edited.state.menu.find(item => item.id === dish.id).leftover.expiresAt, dish.leftover.expiresAt);
  assert.ok(current.state.menu.every(item => !item.staffMeal));
});
