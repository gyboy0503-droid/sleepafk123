import test from 'node:test';
import assert from 'node:assert/strict';
import { MENU, createRestaurantState, executeAction, inventorySummary, normalizeRestaurantState, orderPreview, recipePreview } from '../dist/operations.js';

const now = Date.parse('2026-10-09T04:00:00Z');
const seed = () => createRestaurantState(now);
const act = (state, type, data, staff = '阿明廚師') => executeAction(state, { type, data }, staff, now);
const available = (state, id) => inventorySummary(state, now).find(i => i.id === id).available;
const recipeData = (state, id = 'chicken-rice', updates = {}) => ({ ...state.menu.find(dish => dish.id === id), ...updates });
const consume = (state, updates = {}) => act(state, 'consumeRecipe', { id: 'cook-01', menuId: 'chicken-rice', servings: 1, ...updates });

test('舊餐飲資料補齊菜單、份數與分類，保留庫存且不修改原始資料', () => {
  const legacy = seed(); delete legacy.menu; delete legacy.recipeConsumptions; legacy.schemaVersion = 2;
  legacy.ingredients.forEach(i => delete i.category);
  const before = structuredClone(legacy), state = normalizeRestaurantState(legacy);
  assert.equal(state.schemaVersion, 3); assert.equal(state.menu.length, 3);
  assert.ok(state.menu.every(d => d.baseServings === 1 && d.active === true));
  assert.equal(state.ingredients.find(i => i.id === 'oil').category, 'seasoning');
  assert.equal(state.ingredients.find(i => i.id === 'chicken').category, 'ingredient');
  assert.deepEqual(state.recipeConsumptions, []); assert.deepEqual(state.lots, before.lots);
  assert.deepEqual(legacy, before); assert.deepEqual(normalizeRestaurantState(state), state);
});

test('正規化不覆蓋自訂配方、停用狀態與已有分類', () => {
  const state = seed(); state.menu[0].baseServings = 4; state.menu[0].active = false;
  state.ingredients[0].category = 'seasoning';
  const normalized = normalizeRestaurantState(state);
  assert.equal(normalized.menu[0].baseServings, 4); assert.equal(normalized.menu[0].active, false);
  assert.equal(normalized.ingredients[0].category, 'seasoning');
  assert.deepEqual(normalizeRestaurantState({ ...state, menu: [] }).menu, []);
});

test('倉管新增調味料存入分类與獨立庫存批次，不接受任意分類', () => {
  const data = { name: '醬油', category: 'seasoning', unit: 'mL', minStock: 30, quantity: 200, expiresAt: '2026-12-31' };
  const state = act(seed(), 'addIngredient', data, '小林倉管');
  const ingredient = state.ingredients.find(i => i.name === '醬油');
  assert.equal(ingredient.category, 'seasoning'); assert.equal(available(state, ingredient.id), 200);
  assert.equal(state.stockHistory[0].staff, '小林倉管');
  assert.throws(() => act(seed(), 'addIngredient', { ...data, category: 'admin' }), /分類/);
});

test('廚師儲存新菜與小數用量，編輯配方不變動庫存或預設菜單', () => {
  const before = seed(), state = act(before, 'saveRecipe', { name: '清炒番茄', price: 95.5, description: '減油試作', baseServings: 2, recipe: { tomato: 200.5, oil: 2.25 } });
  const dish = state.menu.at(-1);
  assert.equal(dish.name, '清炒番茄'); assert.equal(dish.baseServings, 2); assert.equal(dish.active, true);
  assert.deepEqual(dish.recipe, { tomato: 200.5, oil: 2.25 }); assert.equal(dish.updatedBy, '阿明廚師');
  assert.deepEqual(state.lots, before.lots); assert.equal(before.menu.length, 3); assert.equal(MENU.length, 3);
  const edited = act(state, 'saveRecipe', recipeData(state, dish.id, { name: '低油清炒番茄', recipe: { tomato: 180.5, oil: 1.25 } }));
  assert.equal(edited.menu.length, 4); assert.equal(edited.menu.at(-1).id, dish.id); assert.equal(edited.menu.at(-1).recipe.oil, 1.25);
});

test('配方拒絕不存在食材、空配方、錯誤用量與錯誤份數，保留原始資料', () => {
  const state = seed(), before = structuredClone(state), data = recipeData(state);
  for (const recipe of [{}, { nonexistent: 1 }, { oil: 0 }, { oil: -1 }, { oil: '2' }, { oil: NaN }, { oil: Infinity }, { oil: 0.1234567 }]) {
    assert.throws(() => act(state, 'saveRecipe', { ...data, recipe }));
  }
  for (const baseServings of [0, -1, '2', NaN, Infinity, 1001]) assert.throws(() => act(state, 'saveRecipe', { ...data, baseServings }));
  assert.throws(() => act(state, 'saveRecipe', { ...data, id: 'missing-dish' }), /找不到/);
  assert.throws(() => act(state, 'saveRecipe', { ...data, price: 1.999 }), /小數/);
  assert.throws(() => act(state, 'saveRecipe', { ...data, active: 'false' }), /狀態/);
  assert.throws(() => act(state, 'saveRecipe', { ...data, description: '字'.repeat(2001) }), /2000/);
  assert.deepEqual(state, before);
});

test('領料預覽按基準份數換算，覆寫是本次總量且不修改配方或庫存', () => {
  const state = act(seed(), 'saveRecipe', recipeData(seed(), 'chicken-rice', { baseServings: 2, recipe: { rice: 160, chicken: 240, oil: 10 } }));
  const before = structuredClone(state);
  const preview = recipePreview(state, { menuId: 'chicken-rice', servings: 3, overrides: { oil: 12.5 } }, now);
  assert.equal(preview.sufficient, true); assert.equal(preview.baseServings, 2);
  assert.equal(preview.requirements.find(r => r.ingredientId === 'chicken').required, 360);
  assert.equal(preview.requirements.find(r => r.ingredientId === 'oil').standard, 15);
  assert.equal(preview.requirements.find(r => r.ingredientId === 'oil').required, 12.5);
  assert.deepEqual(state, before);
});

test('手動領料先扣較早到期批次，跨批次且過期食材保持原狀', () => {
  const state = consume(seed(), { servings: 3 });
  assert.equal(state.lots.find(l => l.id === 'chicken-01').quantity, 0);
  assert.equal(state.lots.find(l => l.id === 'chicken-02').quantity, 240);
  assert.equal(state.lots.find(l => l.id === 'chicken-old').quantity, 120);
  assert.equal(available(state, 'rice'), 560); assert.equal(available(state, 'oil'), 85);
  assert.equal(state.orders.length, 0); assert.equal(state.recipeConsumptions.length, 1);
  const record = state.recipeConsumptions[0];
  assert.equal(record.staff, '阿明廚師'); assert.equal(record.servings, 3);
  assert.deepEqual(record.allocations.filter(a => a.ingredientId === 'chicken').map(a => a.quantity), [300, 60]);
  assert.ok(state.stockHistory.every(event => event.staff === '阿明廚師' && event.recipeConsumptionId === 'cook-01' && event.action === '廚房領料'));
});

test('自訂小數領料與略過單項，不變動標準配方', () => {
  const state = consume(seed(), { servings: 0.5, overrides: { oil: 1.25, rice: 0 }, note: '少油試作' });
  assert.equal(available(state, 'rice'), 800); assert.equal(available(state, 'chicken'), 540); assert.equal(available(state, 'oil'), 98.75);
  assert.equal(state.menu[0].recipe.oil, 5); assert.equal(state.recipeConsumptions[0].note, '少油試作');
  assert.equal(state.recipeConsumptions[0].requirements.find(r => r.ingredientId === 'oil').required, 1.25);
  assert.equal(state.recipeConsumptions[0].requirements.find(r => r.ingredientId === 'oil').standard, 2.5);
});

test('其中一項不足即整筆拒絕，沒有部分扣料、歷史或耗料單', () => {
  const state = seed(), before = structuredClone(state);
  assert.throws(() => consume(state, { overrides: { rice: 10, chicken: 1, oil: 101 } }), /食材不足.*食用油缺 1 mL/);
  assert.deepEqual(state, before);
  assert.throws(() => consume(state, { servings: 6 }), /雞肉缺 120/);
  assert.deepEqual(state, before);
});

test('相同領料識別不得再次扣料，即使更換份數', () => {
  const state = consume(seed()), before = structuredClone(state);
  assert.throws(() => consume(state, { servings: 2 }), /已完成/); assert.deepEqual(state, before);
});

test('自訂用量不可混入配方以外的食材，不接受負數或全部為零', () => {
  const state = seed();
  for (const overrides of [{ egg: 1 }, { oil: -1 }, { oil: '2' }, { oil: NaN }, { oil: Infinity }, [], { rice: 0, chicken: 0, oil: 0 }]) {
    assert.throws(() => consume(state, { overrides }));
  }
  for (const servings of [0, -1, NaN, Infinity, '2', 1001]) assert.throws(() => consume(state, { servings }));
});

test('連續小數領料不產生浮點殘量或負庫存', () => {
  let state = seed(); state.lots.find(l => l.id === 'oil-01').quantity = 0.3;
  state = act(state, 'saveRecipe', recipeData(state, 'chicken-rice', { recipe: { oil: 0.1 } }));
  for (let n = 1; n <= 3; n++) state = consume(state, { id: 'fraction-' + n });
  assert.equal(available(state, 'oil'), 0); assert.equal(state.lots.find(l => l.id === 'oil-01').quantity, 0);
  assert.throws(() => consume(state, { id: 'fraction-4' }), /食材不足/);
});

test('停用菜餚阻擋新點餐和領料，啟用後可使用', () => {
  let state = act(seed(), 'saveRecipe', recipeData(seed(), 'chicken-rice', { active: false }));
  assert.throws(() => consume(state), /停用/);
  assert.throws(() => orderPreview(state, [{ menuId: 'chicken-rice', quantity: 1 }], now), /停用/);
  state = act(state, 'saveRecipe', recipeData(state, 'chicken-rice', { active: true }));
  assert.equal(recipePreview(state, { menuId: 'chicken-rice', servings: 1 }, now).sufficient, true);
});

test('服務員點餐使用編輯後配方、價格和份數，可點新建菜餚', () => {
  let state = seed(); state = act(state, 'saveRecipe', recipeData(state, 'chicken-rice', { price: 200, baseServings: 2, recipe: { chicken: 150, oil: 4 } }));
  state = act(state, 'saveRecipe', { name: '番茄小菜', price: 50, baseServings: 2, recipe: { tomato: 100, oil: 1 } });
  const menuId = state.menu.at(-1).id;
  const preview = orderPreview(state, [{ menuId: 'chicken-rice', quantity: 2 }, { menuId, quantity: 1 }], now);
  assert.equal(preview.total, 450); assert.equal(preview.requirements.find(r => r.ingredientId === 'chicken').required, 150);
  assert.equal(preview.requirements.find(r => r.ingredientId === 'oil').required, 4.5);
  state = act(state, 'createOrder', { id: 'custom-recipe-order', table: 1, items: [{ menuId: 'chicken-rice', quantity: 2 }, { menuId, quantity: 1 }] }, '小安服務員');
  assert.equal(available(state, 'chicken'), 450); assert.equal(available(state, 'oil'), 95.5); assert.equal(available(state, 'tomato'), 250);
  assert.equal(state.orders[0].staff, '小安服務員'); assert.equal(state.recipeConsumptions.length, 0);
});

test('配方後續修改不影響原訂單取消回補與領料快照', () => {
  let state = consume(seed());
  state = act(state, 'createOrder', { id: 'snapshot-order', table: 1, items: [{ menuId: 'chicken-rice', quantity: 1 }] });
  state = act(state, 'saveRecipe', recipeData(state, 'chicken-rice', { recipe: { oil: 1 }, active: false }));
  state = act(state, 'transitionOrder', { orderId: 'snapshot-order', expectedStatus: 'confirmed', status: 'cancelled' });
  assert.equal(available(state, 'chicken'), 480); assert.equal(available(state, 'rice'), 720); assert.equal(available(state, 'oil'), 95);
  assert.deepEqual(state.recipeConsumptions[0].recipe, { rice: 80, chicken: 120, oil: 5 });
});

test('編輯菜名價格與配方只影響新訂單，舊單顯示與原分配保持快照', () => {
  let state = act(seed(), 'createOrder', { id: 'old-display-order', table: 1, items: [{ menuId: 'chicken-rice', quantity: 1 }] });
  const originalOrder = structuredClone(state.orders[0]);
  state = act(state, 'saveRecipe', recipeData(state, 'chicken-rice', { name: '小份雞肉飯', price: 100, baseServings: 2, recipe: { chicken: 100, oil: 2 } }));
  assert.deepEqual(state.orders[0], originalOrder);
  const next = orderPreview(state, [{ menuId: 'chicken-rice', quantity: 1 }], now);
  assert.equal(next.items[0].name, '小份雞肉飯'); assert.equal(next.total, 100);
  assert.equal(next.requirements.find(r => r.ingredientId === 'chicken').required, 50);
  state.menu[0].recipe.chicken = 1;
  assert.equal(seed().menu[0].recipe.chicken, 120); assert.equal(MENU[0].recipe.chicken, 120);
});

test('同單小數食材加總可扣至零，取消精確回補原批次', () => {
  let state = seed(); state.lots.find(l => l.id === 'oil-01').quantity = 0.3;
  state = act(state, 'saveRecipe', recipeData(state, 'chicken-rice', { recipe: { oil: 0.1 } }));
  state = act(state, 'saveRecipe', recipeData(state, 'tomato-rice', { recipe: { oil: 0.2 } }));
  const items = [{ menuId: 'chicken-rice', quantity: 1 }, { menuId: 'tomato-rice', quantity: 1 }];
  assert.equal(orderPreview(state, items, now).requirements[0].required, 0.3);
  state = act(state, 'createOrder', { id: 'decimal-order', table: 1, items });
  assert.equal(available(state, 'oil'), 0); assert.equal(state.orders[0].allocations[0].quantity, 0.3);
  state = act(state, 'transitionOrder', { orderId: 'decimal-order', expectedStatus: 'confirmed', status: 'cancelled' });
  assert.equal(available(state, 'oil'), 0.3); assert.equal(state.lots.find(l => l.id === 'oil-01').quantity, 0.3);
});

test('配方份數換算低於庫存精度時拒絕訂單，避免無耗料餐點', () => {
  const state = act(seed(), 'saveRecipe', recipeData(seed(), 'chicken-rice', { baseServings: 1000, recipe: { oil: 0.000001 } }));
  const before = structuredClone(state);
  assert.throws(() => act(state, 'createOrder', { id: 'too-small-order', table: 1, items: [{ menuId: 'chicken-rice', quantity: 1 }] }), /用量過小/);
  assert.deepEqual(state, before);
});

test('倉管可耗損扣減自訂領料後的小數批次餘量，不能超扣', () => {
  const partial = consume(seed(), { overrides: { oil: 99.5 } });
  assert.equal(available(partial, 'oil'), 0.5);
  const before = structuredClone(partial);
  assert.throws(() => act(partial, 'wasteStock', { lotId: 'oil-01', quantity: 0.6, reason: '試作剩餘' }, '小林倉管'), /不能超過/);
  assert.deepEqual(partial, before);
  const state = act(partial, 'wasteStock', { lotId: 'oil-01', quantity: 0.5, reason: '試作剩餘' }, '小林倉管');
  assert.equal(available(state, 'oil'), 0); assert.equal(state.stockHistory[0].delta, -0.5);
  assert.equal(state.stockHistory[0].staff, '小林倉管');
});
