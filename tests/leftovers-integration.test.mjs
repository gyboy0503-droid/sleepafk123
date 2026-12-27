import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { wrapDatabase } from '../src/local-db.mjs';
import { readState, mutateState, handleApi } from '../src/repository.js';
import { publicMenu } from '../src/customer.js';
import { authorizeAction } from '../src/auth.js';

const origin = 'https://restaurant.test';
function setup(t) {
  const sqlite = new DatabaseSync(':memory:');
  const journal = JSON.parse(readFileSync(new URL('../drizzle/meta/_journal.json', import.meta.url), 'utf8'));
  for (const entry of journal.entries) sqlite.exec(readFileSync(new URL(`../drizzle/${entry.tag}.sql`, import.meta.url), 'utf8'));
  t.after(() => sqlite.close());
  return { sqlite, db: wrapDatabase(sqlite) };
}
const input = (version, type, data, requestId = crypto.randomUUID()) => ({ version, requestId, staff: '主廚', action: { type, data } });
const recipe = (extra = {}) => ({ name: '今日番茄料理', price: 95, category: 'food', promotionText: '善用番茄，今天的新滋味。', description: 'PRIVATE 廚房作法', baseServings: 1, recipe: { tomato: 100 }, active: true, confirmed: true,
  leftover: { ingredientIds: ['tomato'], sources: [{ title: '測試用店家參考配方', url: 'https://fixtures.invalid/chef-reference' }], changes: ['測試店家調整單份用量'], dailyLimit: 2 }, ...extra });
async function publish(db, now = Date.now(), data = recipe()) {
  const current = await readState(db, now);
  const saved = await mutateState(db, input(current.version, 'saveRecipe', data), now);
  return { ...saved, dishId: saved.state.menu.at(-1).id };
}
const api = (db, path, body, cookie, privateIdentity = false) => handleApi(new Request(origin + path, {
  method: body === undefined ? 'GET' : 'POST',
  headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json', origin }), ...(cookie ? { cookie } : {}), ...(privateIdentity ? { 'oai-authenticated-user-id': 'owner' } : {}) },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
}), { DB: db });
const customerInput = (version, dishId, requestId = crypto.randomUUID()) => ({ version, requestId, table: 1, items: [{ menuId: dishId, quantity: 1 }] });

test('限量與共用庫存以同一版本提交：並行僅一張成功，重試不占第二個名額', async t => {
  const { db } = setup(t), now = Date.now(), saved = await publish(db, now, recipe({ leftover: { ...recipe().leftover, dailyLimit: 1 } }));
  const first = input(saved.version, 'createOrder', { id: 'staff-one', table: 1, items: [{ menuId: saved.dishId, quantity: 1 }] });
  const second = input(saved.version, 'createOrder', { id: 'staff-two', table: 2, items: [{ menuId: saved.dishId, quantity: 1 }] });
  const results = await Promise.allSettled([mutateState(db, first, now), mutateState(db, second, now)]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(results.find(r => r.status === 'rejected').reason.status, 409);
  const winner = results[0].status === 'fulfilled' ? first : second;
  assert.equal((await mutateState(db, winner, now)).replayed, true);
  const current = await readState(db, now);
  assert.equal(current.state.orders.length, 1);
  assert.equal(current.state.lots.find(l => l.id === 'tomato-01').quantity, 200);
  assert.equal(publicMenu(current.state, now).find(d => d.id === saved.dishId).maxQuantity, 0);
  await assert.rejects(() => mutateState(db, { ...second, version: current.version, requestId: crypto.randomUUID(), action: { ...second.action, data: { ...second.action.data, id: 'staff-three' } } }, now), /上限|限量|售完/);
});

test('跨日讀取封存持久保存一次；原訂單作法、價格与固定菜單保留', async t => {
  const { db, sqlite } = setup(t), now = Date.now(), saved = await publish(db, now);
  const ordered = await mutateState(db, input(saved.version, 'createOrder', { id: 'cross-day-order', table: 1, items: [{ menuId: saved.dishId, quantity: 1 }] }), now);
  const dish = ordered.state.menu.find(d => d.id === saved.dishId);
  const expired = await readState(db, dish.leftover.expiresAt);
  assert.equal(expired.version, ordered.version + 1);
  assert.equal(expired.state.menu.find(d => d.id === dish.id).active, false);
  assert.ok(expired.state.menu.find(d => d.id === dish.id).leftover.archivedAt);
  assert.equal(publicMenu(expired.state, dish.leftover.expiresAt).some(d => d.id === dish.id), false);
  assert.equal(publicMenu(expired.state, dish.leftover.expiresAt).some(d => d.id === 'chicken-rice'), true);
  const original = expired.state.orders.find(o => o.id === 'cross-day-order');
  assert.equal(original.items[0].price, 95);
  assert.equal(original.items[0].recipeSnapshot.description, 'PRIVATE 廚房作法');
  assert.equal(JSON.parse(sqlite.prepare('SELECT payload FROM restaurant_state WHERE id=?').get('main').payload).menu.find(d => d.id === dish.id).active, false);
  assert.deepEqual(await readState(db, dish.leftover.expiresAt + 1000), expired);
  await assert.rejects(() => mutateState(db, input(expired.version, 'createOrder', { id: 'old-page-order', table: 1, items: [{ menuId: dish.id, quantity: 1 }] }), dish.leftover.expiresAt), /下架|封存|供應|期限|停用|到期/);
});

test('並行封存只增加一次版本，重新讀取維持同一封存結果', async t => {
  const { db } = setup(t), saved = await publish(db), cutoff = saved.state.menu.at(-1).leftover.expiresAt;
  const [first, second] = await Promise.all([readState(db, cutoff), readState(db, cutoff)]);
  assert.equal(first.version, saved.version + 1);
  assert.deepEqual(second, first);
  assert.deepEqual(await readState(db, cutoff + 1), first);
});

test('封存與最後時刻固定菜單接單競爭，CAS重讀保留新訂單及扣料', async t => {
  const { db } = setup(t), saved = await publish(db), cutoff = saved.state.menu.at(-1).leftover.expiresAt;
  let injected = false;
  // Interleave a genuine domain mutation after the archive reader's SELECT and
  // before its CAS UPDATE. The competing order still precedes the cutoff.
  const raceDb = { prepare(sql) {
    const statement = db.prepare(sql);
    return { bind(...args) {
      const bound = statement.bind(...args);
      if (!sql.startsWith('UPDATE restaurant_state')) return bound;
      return { ...bound, async run() {
        if (!injected) {
          injected = true;
          await mutateState(db, input(saved.version, 'createOrder', { id: 'cutoff-fixed-order', table: 1, items: [{ menuId: 'chicken-rice', quantity: 1 }] }), cutoff - 1);
        }
        return bound.run();
      } };
    } };
  } };
  const archived = await readState(raceDb, cutoff);
  assert.equal(injected, true); assert.equal(archived.version, saved.version + 2);
  assert.equal(archived.state.menu.find(d => d.id === saved.dishId).active, false);
  assert.equal(archived.state.orders.find(order => order.id === 'cutoff-fixed-order').status, 'confirmed');
  assert.equal(archived.state.lots.find(lot => lot.id === 'chicken-01').quantity, 180);
  assert.equal(archived.state.stockHistory.filter(event => event.orderId === 'cutoff-fixed-order').length, 3);
  assert.deepEqual(await readState(db, cutoff), archived);
});

test('取消恢復限量與原批次；過期後取消不重新上架，已開始製作不能取消', async t => {
  const { db } = setup(t), now = Date.now();
  let current = await publish(db, now, recipe({ leftover: { ...recipe().leftover, dailyLimit: 1 } }));
  const dishId = current.dishId;
  current = await mutateState(db, input(current.version, 'createOrder', { id: 'cancel-before', table: 1, items: [{ menuId: dishId, quantity: 1 }] }), now);
  current = await mutateState(db, input(current.version, 'transitionOrder', { orderId: 'cancel-before', expectedStatus: 'confirmed', status: 'cancelled' }), now);
  assert.equal(publicMenu(current.state, now).find(d => d.id === dishId).maxQuantity, 1);
  current = await mutateState(db, input(current.version, 'createOrder', { id: 'cancel-later', table: 2, items: [{ menuId: dishId, quantity: 1 }] }), now);
  const cutoff = current.state.menu.find(d => d.id === dishId).leftover.expiresAt;
  current = await readState(db, cutoff);
  current = await mutateState(db, input(current.version, 'transitionOrder', { orderId: 'cancel-later', expectedStatus: 'confirmed', status: 'cancelled' }), cutoff);
  assert.equal(current.state.lots.find(l => l.id === 'tomato-01').quantity, 300);
  assert.equal(publicMenu(current.state, cutoff).some(d => d.id === dishId), false);
  current = await mutateState(db, input(current.version, 'createOrder', { id: 'fixed-cooking', table: 1, items: [{ menuId: 'chicken-rice', quantity: 1 }] }), cutoff);
  current = await mutateState(db, input(current.version, 'transitionOrder', { orderId: 'fixed-cooking', expectedStatus: 'confirmed', status: 'preparing' }), cutoff);
  await assert.rejects(() => mutateState(db, input(current.version, 'transitionOrder', { orderId: 'fixed-cooking', expectedStatus: 'preparing', status: 'cancelled' }), cutoff), /狀態|取消|允許|無法進行/);
});

test('會員看得到封存餐點歷史；公開回條不洩漏來源、作法、批次与庫存', async t => {
  const { db, sqlite } = setup(t), saved = await publish(db);
  const register = await api(db, '/api/member/register', { username: 'leftover_member', name: '惜食顧客', password: 'LeftoverMember2026!' });
  assert.equal(register.status, 201);
  const cookie = register.headers.get('set-cookie').split(';')[0], member = (await register.json()).member;
  const orderInput = { ...customerInput(saved.version, saved.dishId), memberContext: member.id };
  const response = await api(db, '/api/public/orders', orderInput, cookie);
  assert.equal(response.status, 201, await response.clone().text());
  const receipt = await response.json();
  assert.ok(!JSON.stringify(receipt).includes('PRIVATE'));
  let current = await readState(db);
  current.state.menu.find(d => d.id === saved.dishId).leftover.expiresAt = Date.now() - 1;
  sqlite.prepare('UPDATE restaurant_state SET payload=? WHERE id=?').run(JSON.stringify(current.state), 'main');
  const menu = await (await api(db, '/api/public/menu')).json();
  assert.equal(menu.menu.some(d => d.id === saved.dishId), false);
  for (const token of ['PRIVATE', 'sources', 'allocations', 'recipeSnapshot', 'expiresAt', 'ingredientIds']) assert.ok(!JSON.stringify(menu).includes(token));
  const history = await (await api(db, '/api/member/orders', undefined, cookie)).json();
  assert.equal(history.orders[0].items[0].name, '今日番茄料理');
  assert.equal(history.orders[0].items[0].price, 95);
  assert.ok(!JSON.stringify(history).includes('PRIVATE'));
  assert.equal((await api(db, '/api/public/orders', orderInput, cookie)).status, 200, '原 UUID 仍可回復已成立的回條');
  assert.equal((await api(db, '/api/public/orders', customerInput(menu.version, saved.dishId), cookie)).status, 400, '重新點封存菜色遭拒');
});

test('選材搜尋沿用廚師／管理員權限；營業設定只有管理員可寫', async t => {
  const { db } = setup(t);
  assert.equal((await api(db, '/api/leftovers/search', { ingredientIds: ['tomato'], kind: 'food', servings: 1 })).status, 401);
  assert.equal((await api(db, '/api/leftovers/search', { ingredientIds: ['tomato'], kind: 'food', servings: 1 }, undefined, true)).status, 401);
  for (const role of ['chef', 'warehouse', 'waiter']) assert.throws(() => authorizeAction({ role }, { type: 'setBusinessSettings', data: { weekdays: [1], rolloverTime: '06:00' } }), e => e.status === 403);
  assert.doesNotThrow(() => authorizeAction({ role: 'admin' }, { type: 'setBusinessSettings', data: {} }));
  const setupResponse = await api(db, '/api/auth/setup', { username: 'admin', name: '管理員', password: 'LeftoverAdmin2026!' }, undefined, true);
  assert.equal(setupResponse.status, 200);
  const cookie = setupResponse.headers.get('set-cookie').split(';')[0];
  const created = await api(db, '/api/auth/users', { username: 'waiter', name: '服務員', password: 'LeftoverWaiter2026!', role: 'waiter' }, cookie, true);
  assert.equal(created.status, 201);
  const login = await api(db, '/api/auth/login', { username: 'waiter', password: 'LeftoverWaiter2026!' }, undefined, true);
  const waiterCookie = login.headers.get('set-cookie').split(';')[0];
  assert.equal((await api(db, '/api/leftovers/search', { ingredientIds: ['tomato'], kind: 'food', servings: 1 }, waiterCookie, true)).status, 403);
});
