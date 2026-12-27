import test from 'node:test';
import assert from 'node:assert/strict';
import { createRestaurantState, executeAction, recipePreview } from '../dist/operations.js';
import { buildKitchenPlan, buildCookingGuide } from '../dist/chef-assistant.js';

const now = Date.parse('2026-10-10T04:00:00Z');
const recipe = (plan, id) => plan.recipes.find(item => item.dish.id === id);

test('備餐規劃用剩餘庫存計算各餐點可做整數份數，規劃不改變資料', () => {
  const state = createRestaurantState(now), before = structuredClone(state);
  const plan = buildKitchenPlan(state, { servings: 2 }, now);
  assert.equal(plan.feasibleRecipeCount, 3);
  assert.deepEqual(plan.recipes.map(item => [item.dish.id, item.maxServings]), [['chicken-rice', 5], ['chicken-toast', 4], ['tomato-rice', 3]]);
  assert.equal(recipe(plan, 'chicken-rice').requirements.find(item => item.ingredientId === 'chicken').available, 600);
  assert.equal(plan.expiredIngredients.find(item => item.id === 'chicken').expired, 120);
  assert.deepEqual(state, before);
});

test('份數變更呈現精確缺料，調味料也是限制材料', () => {
  const state = createRestaurantState(now);
  state.lots.find(item => item.ingredientId === 'oil').quantity = 7;
  const plan = buildKitchenPlan(state, { servings: 2 }, now);
  assert.equal(recipe(plan, 'chicken-rice').maxServings, 1);
  assert.equal(recipe(plan, 'chicken-rice').sufficient, false);
  assert.deepEqual(recipe(plan, 'chicken-rice').shortages.map(item => [item.name, item.shortage, item.unit]), [['食用油', 3, 'mL']]);
  assert.equal(plan.recipes[0].dish.id, 'chicken-toast');
  assert.equal(plan.feasibleRecipeCount, 1);
  assert.equal(plan.shortageRecipeCount, 2);
});

test('庫存扣減由接單完成，規劃不把訂單預扣材料當可用量也不重扣', () => {
  const initial = createRestaurantState(now);
  const state = executeAction(initial, { type: 'createOrder', data: { id: 'planner-order', table: 1, items: [{ menuId: 'chicken-rice', quantity: 2 }] } }, '測試服務員', now);
  const before = structuredClone(state), plan = buildKitchenPlan(state, { servings: 4 }, now);
  assert.equal(recipe(plan, 'chicken-rice').requirements.find(item => item.ingredientId === 'chicken').available, 360);
  assert.equal(recipe(plan, 'chicken-rice').maxServings, 3);
  assert.equal(recipe(plan, 'chicken-rice').shortages.find(item => item.ingredientId === 'chicken').shortage, 120);
  assert.equal(plan.nearExpiryIngredients.find(item => item.id === 'chicken').nearExpiry, 60);
  assert.deepEqual(state, before);
  assert.equal(initial.lots.find(item => item.id === 'chicken-01').quantity, 300);
});

test('即期排序先放能完成份數的餐點，再依最早最後可用日排序', () => {
  const state = createRestaurantState(now);
  state.lots.find(item => item.id === 'tomato-01').expiresAt = '2026-10-10';
  const two = buildKitchenPlan(state, { servings: 2, priority: 'expiry' }, now);
  assert.equal(two.recipes[0].dish.id, 'tomato-rice');
  assert.equal(two.recipes[0].earliestExpiry, '2026-10-10');
  const four = buildKitchenPlan(state, { servings: 4, priority: 'expiry' }, now);
  assert.equal(four.recipes.at(-1).dish.id, 'tomato-rice', '即期材料不能讓缺料餐點排在可完成份數餐點前面');
  assert.equal(recipe(four, 'tomato-rice').shortages.find(item => item.ingredientId === 'tomato').shortage, 100);
});

test('即期視窗採台北日界，今天至三天後可用，過期和無有效日期批次排除', () => {
  const atMidnight = Date.parse('2026-10-10T16:00:00Z'), state = createRestaurantState(atMidnight);
  state.lots = [
    { id: 'past', ingredientId: 'rice', quantity: 500, expiresAt: '2026-10-10' },
    { id: 'today', ingredientId: 'rice', quantity: 80, expiresAt: '2026-10-11' },
    { id: 'end', ingredientId: 'rice', quantity: 80, expiresAt: '2026-10-13' },
    { id: 'later', ingredientId: 'rice', quantity: 80, expiresAt: '2026-10-14' },
    { id: 'invalid', ingredientId: 'rice', quantity: 500, expiresAt: '2026-02-30' },
    { id: 'empty', ingredientId: 'rice', quantity: 500, expiresAt: '' },
    { id: 'zero', ingredientId: 'rice', quantity: 0, expiresAt: '2026-10-11' },
  ];
  state.menu = [{ id: 'rice-only', name: '白飯', price: 10, baseServings: 1, recipe: { rice: 80 } }];
  const plan = buildKitchenPlan(state, {}, atMidnight);
  assert.equal(plan.today, '2026-10-11');
  assert.equal(plan.nearExpiryThrough, '2026-10-14');
  assert.equal(plan.inventory.find(item => item.id === 'rice').available, 240);
  assert.equal(plan.inventory.find(item => item.id === 'rice').nearExpiry, 240);
  assert.equal(plan.recipes[0].maxServings, 3);
  assert.equal(plan.nearExpiryIngredients.length, 1);
});

test('已備材料排序保留全部餐點並先檢查庫存，未知選材不改變結果', () => {
  const state = createRestaurantState(now);
  const plan = buildKitchenPlan(state, { servings: 1, priority: 'selected', ingredientIds: ['tomato', 'egg', 'rice', 'not-found'] }, now);
  assert.equal(plan.selectedCount, 3);
  assert.equal(plan.recipes[0].dish.id, 'tomato-rice');
  assert.equal(plan.recipes[0].matchScore, 1);
  assert.equal(plan.recipes.length, 3);
  const insufficient = buildKitchenPlan(state, { servings: 4, priority: 'selected', ingredientIds: ['tomato', 'egg', 'rice'] }, now);
  assert.equal(insufficient.recipes.at(-1).dish.id, 'tomato-rice');
  assert.equal(buildKitchenPlan(state, { priority: 'selected', ingredientIds: ['not-found'] }, now).selectedCount, 0);
});

test('最大整數份數和正式配方六位小數換算一致，不因浮點運算少算份數', () => {
  const state = createRestaurantState(now);
  state.lots = [{ id: 'decimal', ingredientId: 'rice', quantity: 0.3, expiresAt: '2026-10-20' }];
  state.menu = [{ id: 'decimal-dish', name: '測試小數配方', baseServings: 1, recipe: { rice: 0.1 } }];
  assert.equal(buildKitchenPlan(state, {}, now).recipes[0].maxServings, 3);
  state.lots[0].quantity = 0.000004;
  state.menu[0].baseServings = 2; state.menu[0].recipe.rice = 0.000003;
  const result = buildKitchenPlan(state, {}, now).recipes[0];
  assert.equal(result.maxServings, 2);
  assert.equal(recipePreview(state, { menuId: result.dish.id, servings: 2 }, now).sufficient, true);
  assert.equal(recipePreview(state, { menuId: result.dish.id, servings: 3 }, now).sufficient, false);
});

test('基準份數與整數材料一起限制產量，份數採向下可完成值', () => {
  const state = createRestaurantState(now);
  state.menu = [{ id: 'egg-dish', name: '蛋料理', baseServings: 2, recipe: { egg: 3, oil: 4 } }];
  const result = buildKitchenPlan(state, { servings: 6 }, now).recipes[0];
  assert.equal(result.maxServings, 5);
  assert.equal(result.requirements.find(item => item.ingredientId === 'egg').required, 9);
  assert.equal(result.shortages.find(item => item.ingredientId === 'egg').shortage, 1);
});

test('可做份數保留系統 1000 份上限，單項超量也依正式規則排除', () => {
  const state = createRestaurantState(now);
  state.lots = [{ id: 'lot', ingredientId: 'rice', quantity: 1000000, expiresAt: '2026-10-20' }];
  state.menu = [{ id: 'dish', name: '大批白飯', baseServings: 1, recipe: { rice: 1 } }];
  let result = buildKitchenPlan(state, {}, now).recipes[0];
  assert.equal(result.maxServings, 1000); assert.equal(result.maxServingsCapped, true);
  state.menu[0].recipe.rice = 2000;
  result = buildKitchenPlan(state, {}, now).recipes[0];
  assert.equal(result.maxServings, 500); assert.equal(result.maxServingsCapped, false);
});

test('停用配方不顯示，空配方／無對應食材以待修正項目呈現而不影響其餘餐點', () => {
  const state = createRestaurantState(now);
  state.menu[0].active = false;
  state.menu.push({ id: 'empty', name: '空配方', recipe: {} }, { id: 'missing', name: '無對應食材', recipe: { vanished: 1 } });
  const plan = buildKitchenPlan(state, {}, now);
  assert.equal(plan.recipes.length, 4);
  assert.ok(!recipe(plan, 'chicken-rice'));
  assert.equal(plan.feasibleRecipeCount, 2);
  assert.ok(recipe(plan, 'empty').issue);
  assert.ok(recipe(plan, 'missing').issue);
  assert.equal(plan.shortageRecipeCount, 0, '資料錯誤應修正配方，不能當成補貨即可解決的缺料');
  assert.ok(plan.recipes.slice(-2).every(item => item.issue));
});

test('即期資訊保留各食材數量與單位，不把重量、容量和顆數加總', () => {
  const plan = buildKitchenPlan(createRestaurantState(now), {}, now);
  assert.deepEqual(plan.nearExpiryIngredients.map(item => [item.name, item.nearExpiry, item.unit]), [['雞肉', 300, 'g'], ['番茄', 300, 'g'], ['吐司', 8, '片']]);
  assert.equal(Object.hasOwn(plan, 'wasteReduced'), false);
  assert.equal(Object.hasOwn(plan, 'nearExpiryTotalQuantity'), false);
});

test('份數與排序輸入須有效，烹調教學仍沿用正式作法及純清單流程', () => {
  const state = createRestaurantState(now);
  for (const servings of [0, -1, 1.5, 101, NaN, Infinity]) assert.throws(() => buildKitchenPlan(state, { servings }, now), /1～100/);
  assert.throws(() => buildKitchenPlan(state, { priority: 'ai' }, now), /排序/);
  state.menu[0].description = '1. 秤量材料。\n2. 依餐廳作業規範烹調。';
  const before = structuredClone(state), guide = buildCookingGuide(state, 'chicken-rice', 2, now);
  assert.equal(guide.stepsSource, 'saved');
  assert.deepEqual(guide.steps, ['秤量材料', '依餐廳作業規範烹調']);
  assert.equal(guide.requirements.find(item => item.ingredientId === 'chicken').required, 240);
  assert.deepEqual(state, before);
});

