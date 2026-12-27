import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { wrapDatabase } from '../src/local-db.mjs';
import { handleApi } from '../src/repository.js';

const journal = JSON.parse(readFileSync(new URL('../drizzle/meta/_journal.json', import.meta.url)));
const password = 'IsolatedBranch123!';
const migrations = journal.entries.map(({ tag }) => readFileSync(new URL('../drizzle/' + tag + '.sql', import.meta.url), 'utf8'));

function fixture(t, legacy = false) {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  for (const sql of legacy ? migrations.slice(0, -1) : migrations) sqlite.exec(sql);
  let db = wrapDatabase(sqlite);
  async function request(path, input, cookie, expected = 200) {
    const response = await handleApi(new Request('http://test.local' + path, {
      method: input === undefined ? 'GET' : 'POST',
      headers: { 'Content-Type': 'application/json', 'oai-authenticated-user-id': 'branch-tests', ...(cookie ? { cookie } : {}) },
      body: input === undefined ? undefined : JSON.stringify(input),
    }), { DB: db });
    const body = await response.json();
    assert.equal(response.status, expected, JSON.stringify(body));
    return { body, cookie: response.headers.get('set-cookie')?.split(';')[0] };
  }
  const setup = () => request('/api/auth/setup', { username: 'branch-admin', name: '隔離管理員', password });
  const state = async (cookie, branch) => (await request('/api/state' + (branch ? '?branchId=' + branch : ''), undefined, cookie)).body;
  async function action(cookie, branch, type, data) {
    const before = await state(cookie, branch);
    return (await request('/api/action' + (branch ? '?branchId=' + branch : ''), {
      version: before.version, requestId: crypto.randomUUID(), action: { type, data },
    }, cookie)).body.state;
  }
  return { sqlite, request, setup, state, action, upgrade() { sqlite.exec(migrations.at(-1)); db = wrapDatabase(sqlite); } };
}

test('既有文明分店快照及工作帳號在新增分店欄位時保留', async t => {
  const app = fixture(t, true), admin = await app.setup();
  await app.action(admin.cookie, undefined, 'addTable', { table: 9 });
  const before = app.sqlite.prepare("SELECT * FROM restaurant_state WHERE id = 'main'").get();
  app.upgrade();
  const session = await app.request('/api/auth/session', undefined, admin.cookie);
  assert.equal(session.body.user.id, admin.body.user.id);
  assert.equal(session.body.user.branchId, 'wenming');
  for (const id of ['jingguo', 'minzu']) {
    const branch = await app.state(admin.cookie, id);
    assert.deepEqual(branch.state.menu, []);
    assert.deepEqual(branch.state.lots, []);
    assert.deepEqual(branch.state.tableNumbers, [1, 2, 3]);
  }
  assert.deepEqual((await app.state(admin.cookie, 'wenming')).state.tableNumbers, [1, 2, 3, 9]);
  assert.deepEqual(app.sqlite.prepare("SELECT * FROM restaurant_state WHERE id = 'main'").get(), before);
});

test('倉管跨店僅能查庫存，調店後原登入失效並改用新分店', async t => {
  const app = fixture(t), { cookie: admin } = await app.setup();
  const result = await app.request('/api/auth/users', { username: 'branch-warehouse', name: '隔離倉管', role: 'warehouse', branchId: 'jingguo', password }, admin, 201);
  const login = () => app.request('/api/auth/login', { username: 'branch-warehouse', password });
  const { cookie: warehouse } = await login();
  const stock = await app.request('/api/branch-inventory?branchId=wenming', undefined, warehouse);
  assert.ok(stock.body.items.some(({ name, available }) => name === '白米' && available > 0));
  assert.equal(stock.body.items.some(item => Object.hasOwn(item, 'lots')), false);
  await app.request('/api/state?branchId=wenming', undefined, warehouse, 403);
  await app.request('/api/action?branchId=wenming', { version: 0, requestId: crypto.randomUUID(), action: { type: 'addIngredient', data: { name: '隔離材料', unit: 'g' } } }, warehouse, 403);
  await app.action(warehouse, undefined, 'addIngredient', { name: '隔離材料', unit: 'g', minStock: 1, quantity: 50, expiresAt: '2099-12-31' });
  assert.deepEqual((await app.state(admin, 'jingguo')).state.ingredients.map(item => item.name), ['隔離材料']);
  assert.ok(!(await app.state(admin, 'wenming')).state.ingredients.some(item => item.name === '隔離材料'));
  await app.request('/api/auth/users/' + result.body.user.id, { branchId: 'minzu' }, admin);
  await app.request('/api/state', undefined, warehouse, 401);
  const moved = await login();
  assert.equal(moved.body.user.branchId, 'minzu');
  await app.request('/api/state?branchId=jingguo', undefined, moved.cookie, 403);
  assert.deepEqual((await app.state(moved.cookie)).state.ingredients, []);
});

test('服務員與廚師依照個別角色權限操作自己的分店', async t => {
  const app = fixture(t), { cookie: admin } = await app.setup();
  const staff = {};
  for (const role of ['waiter', 'chef']) {
    const username = 'branch-' + role;
    await app.request('/api/auth/users', { username, name: role, role, branchId: 'minzu', password }, admin, 201);
    staff[role] = (await app.request('/api/auth/login', { username, password })).cookie;
    await app.request('/api/state?branchId=jingguo', undefined, staff[role], 403);
    await app.request('/api/branch-inventory?branchId=minzu', undefined, staff[role], 403);
  }
  const stock = await app.action(admin, 'minzu', 'addIngredient', { name: '民族豆腐', unit: '份', minStock: 1, quantity: 50, expiresAt: '2099-12-31' });
  await app.action(staff.chef, undefined, 'saveRecipe', { name: '民族豆腐', price: 70, baseServings: 1, recipe: { [stock.ingredients[0].id]: 1 }, category: 'food' });
  await app.action(staff.waiter, undefined, 'applyService', { table: 1, text: '第 1 桌要先結帳。' });
  const { state } = await app.state(admin, 'minzu');
  assert.equal(state.menu[0].price, 70);
  assert.equal(state.tasks.length, 1);
  assert.deepEqual((await app.state(admin, 'jingguo')).state.tasks, []);
});

test('各店同名餐點可各自定價，訂單、桌號及庫存扣料分開', async t => {
  const app = fixture(t), { cookie: admin } = await app.setup();
  const branches = await app.request('/api/public/branches');
  assert.deepEqual(branches.body.branches.map(branch => branch.id), ['wenming', 'jingguo', 'minzu']);
  async function prepare(branch, price, stock, table) {
    const state = await app.action(admin, branch, 'addIngredient', { name: '麵條', unit: 'g', minStock: 1, quantity: stock, expiresAt: '2099-12-31' });
    const id = state.ingredients.at(-1).id;
    await app.action(admin, branch, 'saveRecipe', { name: '香拌麵', price, baseServings: 1, recipe: { [id]: 100 }, category: 'food' });
    await app.action(admin, branch, 'addTable', { table });
    const menu = await app.request('/api/public/menu?branchId=' + branch);
    return menu.body;
  }
  const east = await prepare('jingguo', 85, 100, 7);
  const west = await prepare('minzu', 110, 300, 8);
  assert.equal(east.menu[0].price, 85);
  assert.equal(west.menu[0].price, 110);
  assert.ok(east.tableNumbers.includes(7) && !east.tableNumbers.includes(8));
  const input = { version: east.version, table: 7, requestId: crypto.randomUUID(), items: [{ menuId: east.menu[0].id, quantity: 1 }] };
  await app.request('/api/public/orders?branchId=minzu', { ...input, version: west.version }, undefined, 400);
  const order = await app.request('/api/public/orders?branchId=jingguo', input, undefined, 201);
  assert.equal(order.body.order.total, 85);
  assert.equal((await app.request('/api/public/orders?branchId=jingguo', input)).body.replayed, true);
  assert.equal((await app.request('/api/public/menu?branchId=jingguo')).body.menu[0].maxQuantity, 0);
  assert.equal((await app.request('/api/public/menu?branchId=minzu')).body.menu[0].maxQuantity, 3);
  assert.equal((await app.state(admin, 'minzu')).state.orders.length, 0);
  assert.equal((await app.state(admin, 'jingguo')).state.orders.length, 1);
  await app.request('/api/public/menu?branchId=unknown', undefined, undefined, 400);

  const member = await app.request('/api/member/register', { name: '分店驗收會員', username: 'branch-member', password }, undefined, 201);
  const ids = [east.menu[0].id, west.menu[0].id];
  assert.deepEqual((await app.request('/api/member/favorites', { menuIds: ids }, member.cookie)).body.menuIds, ids);
  await app.request('/api/public/orders?branchId=minzu', {
    version: west.version, requestId: crypto.randomUUID(), table: 8,
    memberContext: member.body.member.id, items: [{ menuId: west.menu[0].id, quantity: 1 }],
  }, member.cookie, 201);
  const history = (await app.request('/api/member/orders', undefined, member.cookie)).body.orders;
  assert.deepEqual(history.map(({ branchId, table }) => [branchId, table]), [['minzu', 8]]);
});

