import test from 'node:test';
import assert from 'node:assert/strict';
import { createRestaurantState, executeAction, inventorySummary, normalizeRestaurantState, orderPreview, recipePreview } from '../dist/operations.js';
import { businessWindow, expireLeftovers, isDishPublished, nearExpiryIngredients, normalizeBusinessSettings, recipeCapacity, remainingDailyLimit } from '../dist/leftovers-domain.js';

const now = Date.parse('2026-10-09T04:00:00Z'); // Friday, 12:00 Taipei
const tomorrow = Date.parse('2026-10-09T16:00:00Z');
const seed = () => createRestaurantState(now);
const act = (state, type, data, at = now) => executeAction(state, { type, data }, '阿明廚師', at);
const data = (updates = {}) => ({ name: '今日番茄小菜', description: '番茄切塊，小火拌炒後裝盤。', price: 80, baseServings: 1, recipe: { tomato: 100, oil: 2 }, category: 'food', promotionText: '善用新鮮番茄，享用今天的清爽小菜。', confirmed: true, leftover: { ingredientIds: ['tomato'], sources: [], changes: [], dailyLimit: 2 }, ...updates });
const publish = (state = seed(), updates = {}, at = now) => act(state, 'saveRecipe', data(updates), at);
const order = (state, quantity = 1, id = 'leftover-order-1', at = now) => act(state, 'createOrder', { id, table: 1, items: [{ menuId: state.menu.at(-1).id, quantity }] }, at);
const cancel = (state, at = now) => act(state, 'transitionOrder', { orderId: state.orders[0].id, expectedStatus: 'confirmed', status: 'cancelled' }, at);

test('舊餐點分類不猜名稱，營業設定預設每日台北午夜，不變更原資料', () => {
  const legacy = seed(); delete legacy.businessSettings; delete legacy.menu[0].category; delete legacy.menu[0].promotionText;
  const before = structuredClone(legacy), state = normalizeRestaurantState(legacy);
  assert.deepEqual(state.businessSettings, { weekdays: [0, 1, 2, 3, 4, 5, 6], rolloverTime: '00:00' });
  assert.equal(state.menu[0].category, null); assert.equal(state.menu[0].promotionText, '');
  assert.deepEqual(legacy, before);
  const saved = act(state, 'saveRecipe', { ...state.menu[0], price: 190 });
  assert.equal(saved.menu[0].category, null); assert.equal(saved.menu[0].active, true);
});

test('週末公休跳至下個營業日，自訂日切前仍屬上一營業日', () => {
  const weekdays = [1, 2, 3, 4, 5];
  const friday = businessWindow({ weekdays, rolloverTime: '00:00' }, now);
  assert.equal(friday.businessDay, '2026-10-09'); assert.equal(friday.expiresAt, Date.parse('2026-10-11T16:00:00Z'));
  assert.equal(businessWindow({ weekdays, rolloverTime: '00:00' }, tomorrow).isBusinessDay, false);
  const beforeRollover = businessWindow({ weekdays: [0, 1, 2, 3, 4, 5, 6], rolloverTime: '05:00' }, Date.parse('2026-10-09T20:59:59.999Z'));
  assert.equal(beforeRollover.businessDay, '2026-10-09'); assert.equal(beforeRollover.expiresAt, Date.parse('2026-10-09T21:00:00Z'));
  assert.equal(businessWindow({ rolloverTime: '05:00' }, Date.parse('2026-10-09T21:00:00Z')).businessDay, '2026-10-10');
  assert.throws(() => normalizeBusinessSettings({ weekdays: [] }), /至少/);
  assert.throws(() => normalizeBusinessSettings({ weekdays: [1, 1] }), /重複/);
  assert.throws(() => normalizeBusinessSettings({ rolloverTime: '24:00' }), /HH:mm/);
});

test('即期選材只列自然今天至三天後的有效剩餘批次，公休設定不延長效期', () => {
  const state = act(seed(), 'setBusinessSettings', { weekdays: [5], rolloverTime: '05:00' });
  state.lots.push({ id: 'today', ingredientId: 'rice', quantity: 10, expiresAt: '2026-10-09' }, { id: 'invalid', ingredientId: 'rice', quantity: 90, expiresAt: '2026-02-30' }, { id: 'zero', ingredientId: 'rice', quantity: 0, expiresAt: '2026-10-10' });
  const choices = nearExpiryIngredients(state, now), rice = choices.find(item => item.id === 'rice');
  assert.deepEqual(rice.lots.map(lot => lot.id), ['today']); assert.equal(rice.nearExpiry, 10); assert.equal(rice.available, 810);
  assert.equal(choices.find(item => item.id === 'chicken').nearExpiry, 300);
  assert.equal(choices.find(item => item.id === 'tomato').nearExpiry, 300);
  assert.ok(!choices.some(item => item.id === 'egg'));
  assert.ok(!nearExpiryIngredients(state, tomorrow).find(item => item.id === 'rice'));
});

test('上架需確認、分類、文案、有效選材與足量庫存，今日上限不超過可做量', () => {
  const state = seed(), before = structuredClone(state);
  assert.throws(() => publish(state, { confirmed: false }), /先確認/);
  assert.throws(() => publish(state, { category: null }), /分類/);
  assert.throws(() => publish(state, { promotionText: '' }), /文案/);
  assert.throws(() => publish(state, { description: '   ' }), /廚房作法/);
  assert.throws(() => publish(state, { leftover: { ingredientIds: ['rice'], dailyLimit: 1 } }), /至少須使用/);
  assert.throws(() => publish(state, { recipe: { rice: 100 }, leftover: { ingredientIds: ['rice'], dailyLimit: 1 } }), /有效即期/);
  assert.throws(() => publish(state, { leftover: { ingredientIds: ['tomato'], dailyLimit: 4 } }), /超過.*3 份/);
  assert.throws(() => publish(state, { recipe: { tomato: 301 }, leftover: { ingredientIds: ['tomato'], dailyLimit: null } }), /库存不足|庫存不足/);
  assert.deepEqual(state, before);
  const published = publish(state), dish = published.menu.at(-1);
  assert.equal(dish.leftover.businessDay, '2026-10-09'); assert.equal(dish.leftover.expiresAt, tomorrow);
  assert.equal(dish.leftover.archivedAt, null); assert.equal(dish.leftover.dailyLimit, 2);
  assert.deepEqual(published.lots, before.lots); assert.equal(published.stockHistory.length, 0);
  assert.equal(recipeCapacity(published, dish, now), 3);
});

test('公休日禁止新限定上架，既有限定週五至週一截止，效期依然重查', () => {
  const state = act(seed(), 'setBusinessSettings', { weekdays: [1, 2, 3, 4, 5], rolloverTime: '00:00' });
  const published = publish(state);
  assert.equal(published.menu.at(-1).leftover.expiresAt, Date.parse('2026-10-11T16:00:00Z'));
  assert.throws(() => publish(state, {}, tomorrow), /不是營業日/);
  const atSunday = Date.parse('2026-10-11T04:00:00Z');
  assert.equal(orderPreview(published, [{ menuId: published.menu.at(-1).id, quantity: 1 }], atSunday).sufficient, true);
  published.lots.find(lot => lot.id === 'tomato-01').expiresAt = '2026-10-10';
  assert.equal(orderPreview(published, [{ menuId: published.menu.at(-1).id, quantity: 1 }], atSunday).sufficient, false);
});

test('到期封存保留配方、固定菜單與訂單，舊畫面和領料不能繞過期限', () => {
  const state = order(publish()), beforeLots = structuredClone(state.lots), dishId = state.menu.at(-1).id;
  assert.equal(isDishPublished(state.menu.at(-1), tomorrow - 1), true);
  assert.equal(isDishPublished(state.menu.at(-1), tomorrow), false);
  assert.throws(() => order(state, 1, 'old-page-order', tomorrow), /到期/);
  assert.throws(() => recipePreview(state, { menuId: dishId, servings: 1 }, tomorrow), /到期/);
  const first = expireLeftovers(state, tomorrow);
  assert.equal(first.changed, true); assert.equal(state.menu.at(-1).active, false); assert.equal(state.menu.at(-1).leftover.archivedAt, tomorrow);
  assert.equal(state.menu.length, 4); assert.equal(state.menu[0].active, true); assert.equal(state.orders.length, 1);
  assert.deepEqual(state.lots, beforeLots); assert.equal(expireLeftovers(state, tomorrow + 1).changed, false);
  const restored = normalizeRestaurantState(JSON.parse(JSON.stringify(state)));
  assert.equal(isDishPublished(restored.menu.at(-1), tomorrow), false);
});

test('限量與庫存同時檢查，取消釋放名額並只回補一次', () => {
  const published = publish(), ordered = order(published, 2), dish = ordered.menu.at(-1);
  assert.equal(remainingDailyLimit(ordered, dish), 0); assert.equal(recipeCapacity(ordered, dish, now), 1);
  const preview = orderPreview(ordered, [{ menuId: dish.id, quantity: 1 }], now);
  assert.equal(preview.sufficient, false); assert.equal(preview.limits[0].shortage, 1);
  const before = structuredClone(ordered);
  assert.throws(() => order(ordered, 1, 'over-limit-order'), /今日供應上限/); assert.deepEqual(ordered, before);
  const cancelled = cancel(ordered);
  assert.equal(remainingDailyLimit(cancelled, cancelled.menu.at(-1)), 2);
  assert.equal(recipeCapacity(cancelled, cancelled.menu.at(-1), now), 3);
  assert.deepEqual(cancelled.lots, published.lots);
  assert.throws(() => cancel(cancelled), /狀態已變更/);
  const unlimited = publish(seed(), { leftover: { ingredientIds: ['tomato'], dailyLimit: null } });
  assert.equal(remainingDailyLimit(unlimited, unlimited.menu.at(-1)), null);
  assert.throws(() => order(unlimited, 4), /食材不足/);
});

test('取消不能重新上架已封存餐點，回補過期批次也不增加有效庫存', () => {
  const ordered = order(publish());
  ordered.lots.find(lot => lot.id === 'tomato-01').expiresAt = '2026-10-09';
  const cancelled = cancel(ordered, tomorrow);
  assert.equal(cancelled.menu.at(-1).active, false); assert.equal(cancelled.menu.at(-1).leftover.archivedAt, tomorrow);
  assert.equal(remainingDailyLimit(cancelled, cancelled.menu.at(-1)), 2);
  assert.equal(inventorySummary(cancelled, tomorrow).find(item => item.id === 'tomato').available, 0);
  assert.throws(() => order(cancelled, 1, 'archive-cancel-order', tomorrow), /停用|到期/);
});

test('庫存縮減後仍可人工停用限定，重新啟用須核對最新庫存', () => {
  const state = publish(), dish = state.menu.at(-1);
  state.lots.find(lot => lot.id === 'tomato-01').quantity = 0;
  const disabled = act(state, 'saveRecipe', { ...dish, active: false });
  assert.equal(disabled.menu.at(-1).active, false); assert.equal(disabled.menu.at(-1).leftover.dailyLimit, 2);
  assert.throws(() => act(disabled, 'saveRecipe', { ...disabled.menu.at(-1), active: true, confirmed: true }), /庫存不足/);
  assert.equal(isDishPublished({ active: true, leftover: { expiresAt: tomorrow, archivedAt: 0 } }, now), false);
});

test('未核定停用草稿不公開，啟用須確認並填作法；固定配方與缺料停用不受影響', () => {
  let draft = publish(seed(), { active: false, confirmed: false, description: '' });
  const dish = draft.menu.at(-1);
  assert.equal(isDishPublished(dish, now), false);
  assert.throws(() => order(draft), /停用/);
  assert.throws(() => act(draft, 'saveRecipe', { ...dish, active: true, description: '炒熟後裝盤。' }), /先確認/);
  assert.throws(() => act(draft, 'saveRecipe', { ...dish, active: true, confirmed: true, description: '   ' }), /廚房作法/);
  draft = act(draft, 'saveRecipe', { ...dish, active: true, confirmed: true, description: '炒熟後裝盤。' });
  assert.equal(isDishPublished(draft.menu.at(-1), now), true);
  draft.lots.find(lot => lot.id === 'tomato-01').quantity = 0;
  const disabled = act(draft, 'saveRecipe', { ...draft.menu.at(-1), active: false, confirmed: false, description: '' });
  assert.equal(disabled.menu.at(-1).active, false);
  const fixed = act(seed(), 'saveRecipe', { name: '普通手動配方', price: 50, baseServings: 1, recipe: { rice: 50 }, description: '' });
  assert.equal(fixed.menu.at(-1).active, true); assert.equal(fixed.menu.at(-1).description, '');
});

test('已售份數後調整總上限，剩餘額度不超過最新庫存且不能低於已售', () => {
  const sold = order(publish(), 2), dish = sold.menu.at(-1);
  const raised = act(sold, 'saveRecipe', { ...dish, confirmed: true, leftover: { ...dish.leftover, dailyLimit: 3 } });
  assert.equal(remainingDailyLimit(raised, raised.menu.at(-1)), 1);
  assert.equal(recipeCapacity(raised, raised.menu.at(-1), now), 1);
  assert.throws(() => act(sold, 'saveRecipe', { ...dish, confirmed: true, leftover: { ...dish.leftover, dailyLimit: 1 } }), /已售/);
  assert.throws(() => act(sold, 'saveRecipe', { ...dish, confirmed: true, leftover: { ...dish.leftover, dailyLimit: 4 } }), /庫存可做 1 份/);
});

test('限定訂單的作法與配方快照不受編輯和跨日封存影響，原批次製作檢查保留', () => {
  let state = order(publish()), old = structuredClone(state.orders[0].items[0].recipeSnapshot), dish = state.menu.at(-1);
  assert.equal(old.description, data().description); assert.deepEqual(old.recipe, { tomato: 100, oil: 2 });
  assert.deepEqual(old.ingredients, [{ id: 'tomato', name: '番茄', unit: 'g' }, { id: 'oil', name: '食用油', unit: 'mL' }]);
  state = act(state, 'saveRecipe', { ...dish, description: '改用另一種作法', recipe: { tomato: 50, oil: 1 }, confirmed: true });
  assert.deepEqual(state.orders[0].items[0].recipeSnapshot, old);
  state = act(state, 'transitionOrder', { orderId: state.orders[0].id, expectedStatus: 'confirmed', status: 'preparing' }, tomorrow);
  assert.equal(state.menu.at(-1).active, false); assert.equal(state.orders[0].status, 'preparing');
  assert.deepEqual(state.orders[0].items[0].recipeSnapshot, old);
  const expired = order(publish()); expired.lots.find(lot => lot.id === 'tomato-01').expiresAt = '2026-10-09';
  assert.throws(() => act(expired, 'transitionOrder', { orderId: expired.orders[0].id, expectedStatus: 'confirmed', status: 'preparing' }, tomorrow), /預扣批次已過期/);
});

test('到期識別不可改期限或重新啟用，營業設定變更不延長已有限定', () => {
  let state = publish(), dish = state.menu.at(-1);
  state = act(state, 'setBusinessSettings', { weekdays: [5], rolloverTime: '23:59' });
  assert.equal(state.menu.at(-1).leftover.expiresAt, tomorrow);
  state = act(state, 'saveRecipe', { ...dish, confirmed: true, leftover: { ...dish.leftover, expiresAt: Date.parse('2099-01-01T00:00:00Z') } });
  assert.equal(state.menu.at(-1).leftover.expiresAt, tomorrow);
  assert.throws(() => act(state, 'saveRecipe', { ...state.menu.at(-1), active: true, confirmed: true }, tomorrow), /已封存/);
  assert.throws(() => act(seed(), 'saveRecipe', { ...seed().menu[0], confirmed: true, promotionText: '限定', category: 'food', leftover: { ingredientIds: ['chicken'] } }), /新配方/);
});

test('來源只接受HTTPS且上架不把來源與修改紀錄視為AI驗證', () => {
  const state = publish(seed(), { leftover: { ingredientIds: ['tomato'], dailyLimit: 1, sources: [{ title: '店家參考的食譜', url: 'https://example.com/recipe' }], changes: ['店家核定用量'] } });
  assert.deepEqual(state.menu.at(-1).leftover.sources, [{ title: '店家參考的食譜', url: 'https://example.com/recipe' }]);
  assert.deepEqual(state.menu.at(-1).leftover.changes, ['店家核定用量']);
  assert.throws(() => publish(seed(), { leftover: { ingredientIds: ['tomato'], sources: [{ title: '危險連結', url: 'javascript:alert(1)' }] } }), /HTTPS/);
});
