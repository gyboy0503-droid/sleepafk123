import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { wrapDatabase } from '../src/local-db.mjs';
import { handleApi, readState, mutateState } from '../src/repository.js';
import { publicMenu } from '../src/customer.js';

function setup(t) {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(new URL('../drizzle/0000_bent_master_mold.sql', import.meta.url), 'utf8'));
  t.after(() => sqlite.close());
  return { sqlite, db: wrapDatabase(sqlite) };
}
const orderInput = (extra = {}) => ({ version: 0, requestId: crypto.randomUUID(), table: 1, items: [{ menuId: 'chicken-rice', quantity: 1 }], notes: '', ...extra });
const post = (db, input, headers = {}) => handleApi(new Request('https://restaurant.test/api/public/orders', { method: 'POST', headers: { 'Content-Type': 'application/json', origin: 'https://restaurant.test', ...headers }, body: JSON.stringify(input) }), { DB: db });
const getMenu = db => handleApi(new Request('https://restaurant.test/api/public/menu'), { DB: db });
function replaceSnapshot(sqlite, snapshot) { sqlite.prepare('UPDATE restaurant_state SET version = ?, payload = ? WHERE id = ?').run(snapshot.version, JSON.stringify(snapshot.state), 'main'); }

test('公開菜單免員工登入，回傳桌號與餐點、價格、食材摘要及可售份數', async t => {
  const { db, sqlite } = setup(t), current = await readState(db);
  current.state.menu[0].description = 'PRIVATE RECIPE 2000字內部作法';
  current.state.menu[1].active = false;
  replaceSnapshot(sqlite, current);
  const response = await getMenu(db), value = await response.json();
  assert.equal(response.status, 200);
  assert.deepEqual(Object.keys(value).sort(), ['menu', 'tableNumbers', 'version']);
  assert.deepEqual(value.tableNumbers, [1, 2, 3]);
  assert.equal(value.version, 0); assert.equal(value.menu.length, 2);
  assert.deepEqual(value.menu[0], { id: 'chicken-rice', name: '香煎雞肉飯', price: 180, description: '白米、雞肉', available: true, maxQuantity: 5, category: null, promotionText: '', featured: false });
  assert.deepEqual(Object.keys(value.menu[1]).sort(), ['available', 'category', 'description', 'featured', 'id', 'maxQuantity', 'name', 'price', 'promotionText']);
  assert.ok(!JSON.stringify(value).includes('PRIVATE')); assert.ok(!JSON.stringify(value).includes('食用油'));
  for (const field of ['recipe', 'lots', 'staff', 'history', 'requests']) assert.ok(!Object.hasOwn(value, field));
  assert.equal((await handleApi(new Request('https://restaurant.test/api/state'), { DB: db })).status, 401);
});

test('公開菜單售完、過期及錯誤配方均不可售，份數最多 20', async t => {
  const { db } = setup(t), { state } = await readState(db);
  state.lots.forEach(lot => { lot.quantity = 100000; });
  assert.ok(publicMenu(state).every(dish => dish.maxQuantity === 20));
  state.lots.filter(lot => lot.ingredientId === 'chicken').forEach(lot => { lot.expiresAt = '2000-01-01'; });
  assert.equal(publicMenu(state).find(dish => dish.id === 'chicken-rice').maxQuantity, 0);
  assert.equal(publicMenu(state).find(dish => dish.id === 'chicken-rice').available, false);
  state.menu[1].recipe.missing = 10;
  assert.equal(publicMenu(state).find(dish => dish.id === 'tomato-rice').available, false);
});

test('客戶訂單扣料且進入既有餐廳流程，回應不含配方庫存與其他訂單', async t => {
  const { db } = setup(t), input = orderInput({ notes: '  不要太辣  ' });
  const response = await post(db, input), value = await response.json(), current = await readState(db);
  assert.equal(response.status, 201); assert.equal(value.replayed, false);
  assert.deepEqual(value.order, { id: 'customer-' + input.requestId, number: 'O001', table: 1, status: 'confirmed', items: [{ name: '香煎雞肉飯', quantity: 1, price: 180 }], total: 180 });
  assert.deepEqual(Object.keys(value).sort(), ['order', 'replayed']);
  assert.equal(current.version, 1); assert.equal(current.state.orders[0].staff, '客戶點餐');
  assert.equal(current.state.orders[0].source, 'customer'); assert.equal(current.state.orders[0].notes, '不要太辣');
  assert.equal(current.state.lots.find(lot => lot.id === 'chicken-01').quantity, 180);
  assert.ok(current.state.tasks.some(task => task.orderId === value.order.id));
  for (const field of ['allocations', 'staff', 'notes', 'requestFingerprint', 'recipe']) assert.ok(!Object.hasOwn(value.order, field));
});

test('客戶無法指定價格、員工、角色、狀態或訂單識別', async t => {
  const { db } = setup(t), before = await readState(db);
  for (const field of ['price', 'staff', 'role', 'status', 'orderId', 'source', 'requestFingerprint']) {
    assert.equal((await post(db, orderInput({ [field]: 'spoofed' }))).status, 400, field);
  }
  const extraPrice = orderInput({ items: [{ menuId: 'chicken-rice', quantity: 1, price: 1 }] });
  assert.equal((await post(db, extraPrice)).status, 400);
  assert.deepEqual(await readState(db), before);
});

test('客戶點餐嚴格檢查桌號、UUID、份數、重複餐點及 200 字備註', async t => {
  const { db } = setup(t);
  for (const change of [{ version: '0' }, { version: -1 }, { table: '1' }, { table: 0 }, { table: 4 }, { requestId: 'abcdefgh' }, { items: [] }, { items: [{ menuId: 'chicken-rice', quantity: 0 }] }, { items: [{ menuId: 'chicken-rice', quantity: 1.5 }] }, { items: [{ menuId: 'chicken-rice', quantity: 21 }] }, { items: [{ menuId: 'chicken-rice', quantity: 1 }, { menuId: 'chicken-rice', quantity: 1 }] }, { notes: 'a'.repeat(201) }, { notes: 123 }]) {
    assert.equal((await post(db, orderInput(change))).status, 400, JSON.stringify(change));
  }
  assert.equal((await post(db, orderInput({ notes: 'a'.repeat(200) }))).status, 201);
});

test('顧客可用新登記的桌號送單並重試，未登記的桌號維持不可用', async t => {
  const { db } = setup(t), before = await readState(db);
  const added = await mutateState(db, {
    version: before.version, requestId: crypto.randomUUID(), staff: '管理員', action: { type: 'addTable', data: { table: 27 } },
  }, Date.now(), { staffUser: { id: 'admin', role: 'admin' } });
  const tables = await handleApi(new Request('https://restaurant.test/api/public/tables'), { DB: db });
  assert.equal(tables.status, 200);
  assert.deepEqual(await tables.json(), { tableNumbers: [1, 2, 3, 27] });
  const menu = await (await getMenu(db)).json();
  assert.deepEqual(menu.tableNumbers, [1, 2, 3, 27]);
  assert.equal(menu.version, added.version);

  const unavailable = await post(db, orderInput({ version: menu.version, table: 26 }));
  assert.equal(unavailable.status, 400);
  assert.equal((await unavailable.json()).code, 'TABLE_UNAVAILABLE');
  assert.equal((await readState(db)).version, added.version);

  const input = orderInput({ version: menu.version, table: 27 });
  const created = await post(db, input);
  assert.equal(created.status, 201);
  const { order } = await created.json();
  assert.equal(order.table, 27);
  assert.equal((await readState(db)).state.orders[0].table, 27);
  const replay = await post(db, input);
  assert.equal(replay.status, 200);
  assert.deepEqual(await replay.json(), { order, replayed: true });
});

test('跨站、非 JSON、過大內容、未知公開路徑及錯誤方法均遭拒', async t => {
  const { db } = setup(t), input = orderInput();
  assert.equal((await post(db, input, { origin: 'https://evil.test' })).status, 403);
  assert.equal((await post(db, input, { 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal((await post(db, input, { 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await post(db, orderInput({ notes: 'a'.repeat(20001) }))).status, 413);
  assert.equal((await handleApi(new Request('https://restaurant.test/api/public/orders', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{broken' }), { DB: db })).status, 400);
  assert.equal((await handleApi(new Request('https://restaurant.test/api/public/orders'), { DB: db })).status, 405);
  assert.equal((await handleApi(new Request('https://restaurant.test/api/public/menu', { method: 'POST' }), { DB: db })).status, 405);
  assert.equal((await handleApi(new Request('https://restaurant.test/api/public/state'), { DB: db })).status, 401);
});

test('缺料、停用餐點及同餐車共享材料不足均原子拒絕，不洩漏內部材料用量', async t => {
  const { db, sqlite } = setup(t), before = await readState(db);
  for (const items of [[{ menuId: 'chicken-rice', quantity: 6 }], [{ menuId: 'chicken-rice', quantity: 4 }, { menuId: 'chicken-toast', quantity: 2 }], [{ menuId: 'not-menu', quantity: 1 }]]) {
    const response = await post(db, orderInput({ items })), value = await response.json();
    assert.equal(response.status, 400); assert.equal(value.error, '餐點已更新、售完或材料不足，請更新菜單後重新選擇。');
    assert.deepEqual(await readState(db), before);
  }
  before.state.menu[0].active = false; replaceSnapshot(sqlite, before);
  assert.equal((await post(db, orderInput())).status, 400);
  assert.deepEqual(await readState(db), before);
});

test('相同客戶請求重試回原訂單且只扣一次；改桌號、備註或份數拒絕', async t => {
  const { db } = setup(t), input = orderInput({ notes: '不要辣' });
  const first = await post(db, input), before = await readState(db), firstValue = await first.json();
  const replay = await post(db, { ...input, requestId: input.requestId.toUpperCase() }), value = await replay.json();
  assert.equal(replay.status, 200); assert.equal(value.replayed, true); assert.deepEqual(value.order, firstValue.order);
  assert.deepEqual(await readState(db), before);
  for (const change of [{ table: 2 }, { notes: '加辣' }, { items: [{ menuId: 'chicken-rice', quantity: 2 }] }]) assert.equal((await post(db, { ...input, ...change })).status, 409);
  assert.deepEqual(await readState(db), before);
});

test('指紋忽略版本與餐點排序；菜單變更後重試仍回原成交價', async t => {
  const { db, sqlite } = setup(t), input = orderInput({ items: [{ menuId: 'tomato-rice', quantity: 1 }, { menuId: 'chicken-rice', quantity: 1 }] });
  const first = await (await post(db, input)).json(), current = await readState(db);
  current.version++; current.state.menu[0].price = 999; current.state.menu[0].active = false; replaceSnapshot(sqlite, current);
  const response = await post(db, { ...input, version: current.version, items: [...input.items].reverse() }), value = await response.json();
  assert.equal(response.status, 200); assert.deepEqual(value.order, first.order); assert.equal(value.replayed, true);
  assert.deepEqual(await readState(db), current);
});

test('500 筆請求淘汰後既有訂單仍防重複扣料，且偷換內容仍 409', async t => {
  const { db, sqlite } = setup(t), input = orderInput();
  await post(db, input); const current = await readState(db);
  current.state.requests = Array.from({ length: 500 }, (_, index) => ({ id: 'newer-request-' + index, fingerprint: '{}' })); replaceSnapshot(sqlite, current);
  assert.equal((await post(db, input)).status, 200);
  assert.equal((await post(db, { ...input, table: 2 })).status, 409);
  assert.deepEqual(await readState(db), current);
});

test('重設演練後已清除客戶訂單的重試 409，不能假回成功或重新扣料', async t => {
  const { db } = setup(t), input = orderInput(); await post(db, input);
  const current = await readState(db), reset = await mutateState(db, { version: current.version, requestId: crypto.randomUUID(), staff: '管理員', action: { type: 'resetDemo', data: { confirm: 'RESET_DEMO' } } });
  const response = await post(db, input), value = await response.json();
  assert.equal(response.status, 409); assert.match(value.error, /請洽服務人員/);
  assert.deepEqual(await readState(db), { version: reset.version, state: reset.state, updatedAt: reset.updatedAt });
});

test('舊菜單版本與同版本並行客戶點餐不覆蓋更新或造成負庫存', async t => {
  const { db } = setup(t); await readState(db);
  const input = orderInput(), competing = orderInput({ table: 2 });
  const responses = await Promise.all([post(db, input), post(db, competing)]);
  assert.deepEqual(responses.map(response => response.status).sort(), [201, 409]);
  const current = await readState(db); assert.equal(current.version, 1); assert.equal(current.state.orders.length, 1);
  assert.ok(current.state.lots.every(lot => lot.quantity >= 0));
  assert.equal((await post(db, orderInput())).status, 409);
  assert.deepEqual(await readState(db), current);
});

test('相同 UUID 並行送單回 201 與 200，當次競爭即取得原訂單而只扣一次', async t => {
  const { db } = setup(t); await readState(db); const input = orderInput();
  const responses = await Promise.all([post(db, input), post(db, input)]);
  assert.deepEqual(responses.map(response => response.status).sort(), [200, 201]);
  const receipts = await Promise.all(responses.map(response => response.json()));
  assert.deepEqual(receipts[0].order, receipts[1].order);
  assert.deepEqual(receipts.map(receipt => receipt.replayed).sort(), [false, true]);
  assert.equal((await post(db, input)).status, 200);
  const current = await readState(db); assert.equal(current.version, 1); assert.equal(current.state.orders.length, 1);
  assert.equal(current.state.lots.find(lot => lot.id === 'chicken-01').quantity, 180);
  assert.equal(current.state.lots.find(lot => lot.id === 'rice-01').quantity, 720);
  assert.equal(current.state.lots.find(lot => lot.id === 'oil-01').quantity, 95);
});

test('每來源每分鐘 12 次送單限流，不影響讀取菜單與另一來源', async t => {
  const { db } = setup(t), input = orderInput();
  assert.equal((await post(db, input)).status, 201);
  for (let index = 1; index < 12; index++) assert.equal((await post(db, orderInput())).status, 409);
  assert.equal((await post(db, orderInput())).status, 429);
  assert.equal((await post(db, input)).status, 200);
  assert.equal((await getMenu(db)).status, 200);
  assert.equal((await post(db, input, { 'cf-connecting-ip': '192.0.2.2' })).status, 200);
  assert.equal((await readState(db)).state.orders.length, 1);
});
