import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { wrapDatabase } from '../src/local-db.mjs';
import { handleApi, readState } from '../src/repository.js';

const origin = 'https://restaurant.test';
const password = 'MemberOrders2026!';
function setup(t) {
  const sqlite = new DatabaseSync(':memory:');
  const journal = JSON.parse(readFileSync(new URL('../drizzle/meta/_journal.json', import.meta.url), 'utf8'));
  for (const entry of journal.entries) sqlite.exec(readFileSync(new URL(`../drizzle/${entry.tag}.sql`, import.meta.url), 'utf8'));
  t.after(() => sqlite.close());
  return { sqlite, db: wrapDatabase(sqlite) };
}
const api = (db, path, { method = 'GET', input, cookie, headers = {} } = {}) => handleApi(new Request(origin + path, {
  method, headers: { ...(method === 'POST' ? { 'Content-Type': 'application/json', origin } : {}), ...(cookie ? { cookie } : {}), ...headers },
  ...(input === undefined ? {} : { body: JSON.stringify(input) }),
}), { DB: db });
async function register(db, username) {
  const response = await api(db, '/api/member/register', { method: 'POST', input: { name: username, username, password } });
  assert.equal(response.status, 201, await response.clone().text());
  return { ...(await response.json()), cookie: response.headers.get('set-cookie').split(';')[0] };
}
const orderInput = (extra = {}) => ({ version: 0, requestId: crypto.randomUUID(), table: 1, items: [{ menuId: 'chicken-rice', quantity: 1 }], notes: '', ...extra });
const postOrder = (db, input, cookie) => api(db, '/api/public/orders', { method: 'POST', input, cookie });
function replaceSnapshot(sqlite, current) {
  sqlite.prepare('UPDATE restaurant_state SET version=?, payload=? WHERE id=?').run(current.version, JSON.stringify(current.state), 'main');
}
async function assertWrongOwner(response) {
  assert.equal(response.status, 409);
  const body = await response.json();
  assert.equal(body.code, 'MEMBER_ORDER_ACCOUNT_CHANGED');
  assert.deepEqual(Object.keys(body).sort(), ['code', 'error']);
}

test('完整 API 收藏整合不需要員工登入，也不改餐廳快照', async t => {
  const { db } = setup(t), alice = await register(db, 'alice'), before = await readState(db);
  const response = await api(db, '/api/member/favorites', { method: 'POST', cookie: alice.cookie, input: { menuIds: ['chicken-rice'] } });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { menuIds: ['chicken-rice'] });
  assert.deepEqual(await readState(db), before);
});

test('會員訂單只由可信 cookie 指派，公開回條不擴大私密欄位', async t => {
  const { db } = setup(t), alice = await register(db, 'alice');
  const input = orderInput({ memberContext: alice.member.id, notes: '  不加辣  ' });
  const response = await postOrder(db, input, alice.cookie), receipt = await response.json();
  assert.equal(response.status, 201);
  const current = await readState(db), order = current.state.orders[0];
  assert.equal(order.memberId, alice.member.id); assert.equal(order.notes, '不加辣');
  assert.equal(current.version, 1);
  assert.equal(current.state.lots.find(lot => lot.id === 'chicken-01').quantity, 180);
  assert.deepEqual(Object.keys(receipt.order).sort(), ['id', 'items', 'number', 'status', 'table', 'total']);
  for (const field of ['memberId', 'staff', 'notes', 'requestFingerprint', 'allocations']) assert.equal(receipt.order[field], undefined);
  const history = await api(db, '/api/member/orders', { cookie: alice.cookie });
  assert.equal(history.status, 200);
  const body = await history.json(); assert.equal(body.limit, 50); assert.equal(body.orders.length, 1);
  assert.equal(body.orders[0].notes, '不加辣'); assert.equal(body.orders[0].createdAt, order.createdAt);
  assert.equal(body.orders[0].items[0].menuId, 'chicken-rice'); assert.equal(body.orders[0].memberId, undefined);
  assert.equal((await api(db, '/api/state', { cookie: alice.cookie, headers: { 'oai-authenticated-user-id': 'local-preview' } })).status, 401);
});

test('另一會員與訪客都不能重播或認領已成立的會員訂單', async t => {
  const { db } = setup(t), alice = await register(db, 'alice'), bob = await register(db, 'bob');
  const input = orderInput({ memberContext: alice.member.id });
  assert.equal((await postOrder(db, input, alice.cookie)).status, 201);
  const before = await readState(db);
  assert.equal((await postOrder(db, input, alice.cookie)).status, 200);
  await assertWrongOwner(await postOrder(db, input, bob.cookie));
  await assertWrongOwner(await postOrder(db, { ...input, memberContext: bob.member.id }, bob.cookie));
  const { memberContext, ...legacyInput } = input;
  await assertWrongOwner(await postOrder(db, legacyInput, bob.cookie));
  await assertWrongOwner(await postOrder(db, { ...input, memberContext: null }));
  await assertWrongOwner(await postOrder(db, legacyInput));
  assert.deepEqual(await readState(db), before);
  const bobHistory = await (await api(db, '/api/member/orders?memberId=' + alice.member.id, { cookie: bob.cookie })).json();
  assert.deepEqual(bobHistory, { orders: [], limit: 50 });
  const switchedHistory = await api(db, '/api/member/orders', { cookie: bob.cookie, headers: { 'X-Member-Context': alice.member.id } });
  assert.equal(switchedHistory.status, 409);
  assert.deepEqual(Object.keys(await switchedHistory.clone().json()).sort(), ['code', 'error']);
  assert.equal((await switchedHistory.json()).code, 'MEMBER_ACCOUNT_CHANGED');
  assert.equal((await api(db, '/api/member/orders', { cookie: bob.cookie, headers: { 'X-Member-Context': bob.member.id } })).status, 200);
});

test('舊訪客訂單保持訪客身分，省略 context 的舊客戶程式仍可重試', async t => {
  const { db } = setup(t), alice = await register(db, 'alice'), input = orderInput();
  assert.equal((await postOrder(db, input)).status, 201);
  const before = await readState(db); assert.equal(before.state.orders[0].memberId, undefined);
  await assertWrongOwner(await postOrder(db, input, alice.cookie));
  await assertWrongOwner(await postOrder(db, { ...input, memberContext: alice.member.id }, alice.cookie));
  assert.equal((await postOrder(db, input)).status, 200);
  assert.deepEqual(await readState(db), before);
  assert.deepEqual((await (await api(db, '/api/member/orders', { cookie: alice.cookie })).json()).orders, []);
});

test('context 是身分核對，不能偽造 owner，也不能繞過伺服器價格', async t => {
  const { db } = setup(t), alice = await register(db, 'alice'), bob = await register(db, 'bob'), before = await readState(db);
  for (const [extra, cookie] of [[{ memberContext: alice.member.id }, bob.cookie], [{ memberContext: alice.member.id }, undefined], [{ memberContext: null }, alice.cookie]]) {
    await assertWrongOwner(await postOrder(db, orderInput(extra), cookie));
  }
  for (const extra of [{ memberId: alice.member.id }, { memberContext: 'invalid' }, { memberContext: 123 }, { role: 'admin' }, { price: 1 }]) {
    assert.equal((await postOrder(db, orderInput(extra), alice.cookie)).status, 400);
  }
  assert.deepEqual(await readState(db), before);
});

test('receipt 淘汰後仍保留原會員與成交價，只扣一次料', async t => {
  const { db, sqlite } = setup(t), alice = await register(db, 'alice'), bob = await register(db, 'bob');
  const input = orderInput({ memberContext: alice.member.id });
  const first = await (await postOrder(db, input, alice.cookie)).json(), current = await readState(db);
  current.version++; current.state.requests = []; current.state.menu[0].price = 999; current.state.menu[0].active = false;
  replaceSnapshot(sqlite, current);
  const replay = await postOrder(db, { ...input, version: current.version }, alice.cookie);
  assert.equal(replay.status, 200); assert.deepEqual((await replay.json()).order, first.order);
  await assertWrongOwner(await postOrder(db, { ...input, memberContext: bob.member.id }, bob.cookie));
  assert.equal((await postOrder(db, { ...input, table: 2 }, alice.cookie)).status, 409);
  assert.deepEqual(await readState(db), current);
});

test('相同 UUID 不同會員並行只能成立一單且 owner 固定', async t => {
  const { db } = setup(t), alice = await register(db, 'alice'), bob = await register(db, 'bob'); await readState(db);
  const input = orderInput();
  const responses = await Promise.all([postOrder(db, { ...input, memberContext: alice.member.id }, alice.cookie), postOrder(db, { ...input, memberContext: bob.member.id }, bob.cookie)]);
  assert.deepEqual(responses.map(response => response.status).sort(), [201, 409]);
  const rejected = responses.find(response => response.status === 409); await assertWrongOwner(rejected);
  const current = await readState(db); assert.equal(current.version, 1); assert.equal(current.state.orders.length, 1);
  assert.equal(current.state.lots.find(lot => lot.id === 'chicken-01').quantity, 180);
  const owner = current.state.orders[0].memberId, correct = owner === alice.member.id ? alice : bob;
  assert.equal((await postOrder(db, { ...input, memberContext: owner }, correct.cookie)).status, 200);
});

test('歷史只回最近 50 筆自有客戶單、保留成交價並呈現最新狀態', async t => {
  const { db, sqlite } = setup(t), alice = await register(db, 'alice'), bob = await register(db, 'bob');
  await postOrder(db, orderInput(), alice.cookie); const current = await readState(db), template = current.state.orders[0];
  current.state.orders = Array.from({ length: 55 }, (_, index) => ({ ...structuredClone(template), id: 'history-' + index, createdAt: index + 1, number: 'H' + index, status: index === 54 ? 'served' : 'confirmed' }));
  current.state.orders.push({ ...structuredClone(template), id: 'bob-private', memberId: bob.member.id, createdAt: 999 }, { ...structuredClone(template), id: 'guest-private', memberId: null, createdAt: 1000 }, { ...structuredClone(template), id: 'staff-private', source: 'staff', createdAt: 1001 });
  current.state.menu[0].price = 999; replaceSnapshot(sqlite, current);
  const response = await api(db, '/api/member/orders?memberId=' + bob.member.id, { cookie: alice.cookie }), body = await response.json();
  assert.equal(response.status, 200); assert.equal(body.orders.length, 50); assert.equal(body.limit, 50);
  assert.equal(body.orders[0].id, 'history-54'); assert.equal(body.orders[49].id, 'history-5');
  assert.equal(body.orders[0].status, 'served'); assert.equal(body.orders[0].items[0].price, 180);
  assert.equal(body.orders[0].total, 180);
  assert.equal((await api(db, '/api/member/orders')).status, 401);
  assert.equal((await api(db, '/api/member/orders', { method: 'POST', input: {}, cookie: alice.cookie })).status, 405);
});
