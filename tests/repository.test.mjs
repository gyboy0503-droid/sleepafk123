import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { wrapDatabase } from '../src/local-db.mjs';
import { readState, mutateState, handleApi } from '../src/repository.js';

const now = Date.parse('2026-10-09T04:00:00Z');
function setup(t) { const sqlite = new DatabaseSync(':memory:'); sqlite.exec(readFileSync(new URL('../drizzle/0000_bent_master_mold.sql', import.meta.url), 'utf8')); t.after(() => sqlite.close()); return { sqlite, db: wrapDatabase(sqlite) }; }
const request = (version = 0, requestId = crypto.randomUUID(), type = 'createOrder', data = { id: 'persist-order-01', table: 1, items: [{ menuId: 'chicken-rice', quantity: 2 }] }) => ({ version, requestId, staff: '小安', action: { type, data } });

test('首次載入初始化一次，讀取不清除已保存的訂單', async t => {
  const { db } = setup(t); assert.equal((await readState(db, now)).version, 0);
  const saved = await mutateState(db, request(), now); const loaded = await readState(db, now + 10000);
  assert.equal(saved.version, 1); assert.deepEqual(loaded.state, saved.state); assert.equal(loaded.state.orders.length, 1);
});
test('相同請求重播只扣料一次，重播回應包含當前資料', async t => {
  const { db } = setup(t), input = request();
  const first = await mutateState(db, input, now), second = await mutateState(db, input, now + 10);
  assert.equal(second.replayed, true); assert.equal(second.version, 1); assert.deepEqual(second.state, first.state);
});
test('相同請求識別不能偷換內容', async t => {
  const { db } = setup(t), input = request(); await mutateState(db, input, now);
  await assert.rejects(() => mutateState(db, { ...input, staff: '小晴' }, now), e => e.status === 409);
});
test('舊頁面提交遭拒，既有訂單庫存原狀', async t => {
  const { db } = setup(t), first = await mutateState(db, request(), now);
  await assert.rejects(() => mutateState(db, request(0, crypto.randomUUID(), 'receiveStock', { ingredientId: 'rice', quantity: 100, expiresAt: '2026-10-20' }), now), e => e.status === 409);
  assert.deepEqual((await readState(db, now)).state, first.state);
});
test('同版本並行接單僅一張成立，沒有遺失更新或負庫存', async t => {
  const { db } = setup(t); await readState(db, now);
  const results = await Promise.allSettled([mutateState(db, request(), now), mutateState(db, request(0, crypto.randomUUID(), 'createOrder', { id: 'other-order', table: 2, items: [{ menuId: 'chicken-rice', quantity: 2 }] }), now)]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(results.find(r => r.status === 'rejected').reason.status, 409);
  const s = await readState(db, now); assert.equal(s.version, 1); assert.equal(s.state.orders.length, 1); assert.equal(s.state.lots.find(l => l.id === 'chicken-01').quantity, 60);
});
test('缺料與資料庫寫入失敗都不留部分修改', async t => {
  const { db } = setup(t), before = await readState(db, now);
  await assert.rejects(() => mutateState(db, request(0, crypto.randomUUID(), 'createOrder', { id: 'big-order', table: 1, items: [{ menuId: 'chicken-rice', quantity: 6 }] }), now), /食材不足/);
  const failing = { prepare(sql) { if (sql.startsWith('UPDATE')) return { bind() { return { async run() { throw new Error('simulated disk failure'); } }; } }; return db.prepare(sql); } };
  await assert.rejects(() => mutateState(failing, request(), now), /simulated/);
  assert.deepEqual(await readState(db, now), before);
});
test('取消請求重播不重複回補，重設後歷史請求也不重扣', async t => {
  const { db } = setup(t), firstInput = request(), first = await mutateState(db, firstInput, now);
  const cancel = request(first.version, crypto.randomUUID(), 'transitionOrder', { orderId: first.state.orders[0].id, expectedStatus: 'confirmed', status: 'cancelled' });
  const cancelled = await mutateState(db, cancel, now); assert.deepEqual((await mutateState(db, cancel, now)).state, cancelled.state);
  const reset = await mutateState(db, request(2, crypto.randomUUID(), 'resetDemo', { confirm: 'RESET_DEMO' }), now);
  const replay = await mutateState(db, firstInput, now); assert.equal(replay.replayed, true); assert.equal(replay.state.orders.length, 0); assert.equal(replay.version, reset.version);
});
test('API 拒絕未登入、跨站操作與不合法格式', async t => {
  const { db } = setup(t), url = 'https://restaurant.test/api/action';
  assert.equal((await handleApi(new Request('https://restaurant.test/api/state'), { DB: db })).status, 401);
  const headers = { 'oai-authenticated-user-id': 'owner', 'Content-Type': 'application/json' };
  assert.equal((await handleApi(new Request(url, { method: 'POST', headers: { ...headers, origin: 'https://evil.test' }, body: '{}' }), { DB: db })).status, 403);
  assert.equal((await handleApi(new Request(url, { method: 'POST', headers, body: '{broken' }), { DB: db })).status, 400);
  assert.equal((await handleApi(new Request(url, { method: 'POST', headers, body: JSON.stringify(request(-1)) }), { DB: db })).status, 400);
});
