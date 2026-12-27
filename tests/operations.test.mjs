import test from 'node:test';
import assert from 'node:assert/strict';
import { createRestaurantState, executeAction, inventorySummary, orderPreview, taipeiDate } from '../dist/operations.js';

const now = Date.parse('2026-10-09T04:00:00Z');
const seed = () => createRestaurantState(now);
const act = (state, type, data, at = now) => executeAction(state, { type, data }, '小安', at);
const order = (state = seed(), items = [{ menuId: 'chicken-rice', quantity: 2 }], id = 'test-order-01') => act(state, 'createOrder', { id, table: 1, items });
const move = (state, status, at = now) => act(state, 'transitionOrder', { orderId: state.orders[0].id, expectedStatus: state.orders[0].status, status }, at);
const available = (state, id) => inventorySummary(state, now).find(i => i.id === id).available;

test('可用量排除過期批次，台灣午夜使用日期邊界', () => {
  assert.equal(available(seed(), 'chicken'), 600);
  assert.equal(inventorySummary(seed(), now).find(i => i.id === 'chicken').expired, 120);
  assert.equal(taipeiDate(Date.parse('2026-10-09T15:59:59Z')), '2026-10-09');
  assert.equal(taipeiDate(Date.parse('2026-10-09T16:00:00Z')), '2026-10-10');
});
test('預覽加總不同餐點需求且不扣庫存', () => {
  const s = seed(), before = structuredClone(s);
  const p = orderPreview(s, [{ menuId: 'chicken-rice', quantity: 3 }, { menuId: 'chicken-toast', quantity: 4 }], now);
  assert.equal(p.total, 1020); assert.equal(p.requirements.find(r => r.ingredientId === 'chicken').shortage, 80); assert.equal(p.sufficient, false); assert.deepEqual(s, before);
});
test('同單共享食材不足時，整單拒絕且所有資料原狀', () => {
  const s = seed(), before = structuredClone(s);
  assert.throws(() => order(s, [{ menuId: 'chicken-rice', quantity: 3 }, { menuId: 'chicken-toast', quantity: 4 }]), /食材不足/);
  assert.deepEqual(s, before);
});
test('不能用過期雞肉補足訂單', () => { assert.throws(() => order(seed(), [{ menuId: 'chicken-rice', quantity: 6 }]), /缺 120/); });
test('FEFO 先扣较早到期批次，建立連動送餐待辦', () => {
  const s = order();
  assert.equal(s.lots.find(l => l.id === 'chicken-01').quantity, 60);
  assert.equal(s.lots.find(l => l.id === 'chicken-02').quantity, 300);
  assert.equal(s.orders[0].total, 360); assert.equal(s.orders[0].status, 'confirmed');
  assert.equal(s.tasks.find(t => t.orderId === s.orders[0].id).status, 'hold');
});
test('跨批次分配不超扣，雞肉不足門檻顯示待補貨', () => {
  const s = order(seed(), [{ menuId: 'chicken-rice', quantity: 3 }]);
  assert.equal(s.lots.find(l => l.id === 'chicken-01').quantity, 0);
  assert.equal(s.lots.find(l => l.id === 'chicken-02').quantity, 240);
  assert.equal(inventorySummary(s, now).find(i => i.id === 'chicken').low, true);
});
test('重複建立相同訂單不再次扣料', () => { const s = order(), before = structuredClone(s); assert.throws(() => order(s), /已建立/); assert.deepEqual(s, before); });
test('備餐至送達只更新狀態，服務待辦一起完成', () => {
  let s = order(); const stock = structuredClone(s.lots), historyCount = s.stockHistory.length;
  s = move(s, 'preparing'); assert.equal(s.tasks.at(-1).status, 'hold');
  s = move(s, 'ready'); assert.equal(s.tasks.at(-1).status, 'queued');
  s = move(s, 'served'); assert.equal(s.tasks.at(-1).status, 'done');
  assert.deepEqual(s.lots, stock); assert.equal(s.stockHistory.length, historyCount);
});
test('製作前取消回原批次，一筆取消只回補一次', () => {
  const s = move(order(), 'cancelled'), before = structuredClone(s);
  assert.equal(available(s, 'chicken'), 600); assert.equal(s.tasks.at(-1).status, 'cancelled');
  assert.throws(() => move(s, 'cancelled'), /無法進行/); assert.deepEqual(s, before);
});
test('製作後取消與跳過備餐階段都被拒絕', () => {
  const s = order(); assert.throws(() => move(s, 'served'), /無法進行/);
  const preparing = move(s, 'preparing'), before = structuredClone(preparing);
  assert.throws(() => move(preparing, 'cancelled'), /不會自動回補/); assert.deepEqual(preparing, before);
});
test('過期後取消保持原效期，回補量仍不能接單', () => {
  const at = Date.parse('2026-10-11T04:00:00Z');
  const s = move(order(), 'cancelled', at);
  assert.equal(s.lots.find(l => l.id === 'chicken-01').expiresAt, '2026-10-10');
  assert.equal(inventorySummary(s, at).find(i => i.id === 'chicken').available, 300);
});
test('最後可用日當天可製作，隔日阻擋', () => {
  const s = order();
  assert.equal(move(s, 'preparing', Date.parse('2026-10-10T15:59:59Z')).orders[0].status, 'preparing');
  assert.throws(() => move(s, 'preparing', Date.parse('2026-10-10T16:00:00Z')), /預扣批次已過期/);
});
test('批次缺失不能製作，取消中途也不能部分回補', () => {
  const s = order(); s.lots = s.lots.filter(l => l.id !== 'chicken-01'); const before = structuredClone(s);
  assert.throws(() => move(s, 'preparing'), /資料不完整/); assert.throws(() => move(s, 'cancelled'), /原食材批次不存在/); assert.deepEqual(s, before);
});
test('無效效期不計可用量且不能製作', () => {
  const s = order(); s.lots.find(l => l.id === 'chicken-01').expiresAt = 'not-a-date'; const before = structuredClone(s);
  assert.equal(available(s, 'chicken'), 300); assert.throws(() => move(s, 'preparing'), /資料不完整/); assert.deepEqual(s, before);
});
test('不能從外場看板繞過訂單流程', () => {
  const s = order(); assert.throws(() => act(s, 'changeService', { id: s.tasks.at(-1).id, action: 'release' }), /訂單處理/);
  assert.equal(act(s, 'changeService', { id: s.tasks.at(-1).id, action: 'take' }).tasks.at(-1).owner, '小安');
});
test('補貨建立獨立批次與異動記錄', () => {
  const s = act(seed(), 'receiveStock', { ingredientId: 'chicken', quantity: 200, expiresAt: '2026-10-20', note: '新配送' });
  assert.equal(available(s, 'chicken'), 800); assert.equal(s.lots.at(-1).quantity, 200); assert.equal(s.stockHistory[0].action, '補貨入庫'); assert.equal(s.stockHistory[0].delta, 200);
});
test('耗損限於選定批次並保留原因，超扣失敗', () => {
  const s = act(seed(), 'wasteStock', { lotId: 'chicken-old', quantity: 120, reason: '過期報廢' });
  assert.equal(available(s, 'chicken'), 600); assert.equal(s.stockHistory[0].note, '過期報廢');
  const before = structuredClone(s); assert.throws(() => act(s, 'wasteStock', { lotId: 'rice-01', quantity: 900, reason: '測試' }), /不能超過/); assert.deepEqual(s, before);
});
test('新增食材可補貨，不能重複名稱或無效單位', () => {
  const data = { name: '洋蔥', unit: 'g', quantity: 500, minStock: 100, expiresAt: '2026-10-20' }, s = act(seed(), 'addIngredient', data);
  assert.equal(s.ingredients.length, 7); assert.equal(inventorySummary(s, now).find(i => i.name === '洋蔥').available, 500);
  assert.throws(() => act(s, 'addIngredient', data), /同名/); assert.throws(() => act(seed(), 'addIngredient', { ...data, unit: '斤' }), /有效單位/);
});
test('補貨門檻與數值/日期輸入驗證', () => {
  assert.equal(act(seed(), 'setMinStock', { ingredientId: 'rice', minStock: 900 }).ingredients[0].minStock, 900);
  for (const quantity of [-1, 0, 1.5, NaN, '4']) assert.throws(() => act(seed(), 'receiveStock', { ingredientId: 'rice', quantity, expiresAt: '2026-10-20' }));
  assert.throws(() => act(seed(), 'receiveStock', { ingredientId: 'rice', quantity: 5, expiresAt: '2026-02-30' }), /有效的最後可用日/);
  assert.throws(() => order(seed(), [{ menuId: 'chicken-rice', quantity: 1 }, { menuId: 'chicken-rice', quantity: 1 }]), /重複/);
});
test('服務修改仍走解析規則，重設需明確識別', () => {
  const s = act(seed(), 'applyService', { table: 2, text: '第 2 桌朋友到了，現在可以上蛋糕。' }); assert.equal(s.tasks[1].status, 'queued');
  assert.throws(() => act(s, 'resetDemo', {}), /先確認/); assert.equal(act(order(s), 'resetDemo', { confirm: 'RESET_DEMO' }).orders.length, 0);
});
