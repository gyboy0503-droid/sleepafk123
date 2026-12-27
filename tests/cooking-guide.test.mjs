import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCookingGuide, rankRecipesForIngredients, splitRecipeInstructions } from '../dist/chef-assistant.js';
import { createRestaurantState, executeAction } from '../dist/operations.js';

test('配方依已確認主要食材排序且排除停用配方', () => {
  const state = createRestaurantState(); state.menu.find(item => item.id === 'chicken-toast').active = false;
  const ranked = rankRecipesForIngredients(state, ['chicken', 'rice']);
  assert.equal(ranked[0].dish.id, 'chicken-rice'); assert.equal(ranked[0].score, 1);
  assert.ok(!ranked.some(item => item.dish.id === 'chicken-toast')); assert.equal(rankRecipesForIngredients(state, []).length, 2);
  assert.equal(rankRecipesForIngredients(state, ['does-not-exist']).length, 0);
});
test('新手備料依配方基準份數換算，步驟拆分且只是清單不扣料', () => {
  let state = createRestaurantState();
  assert.equal(buildCookingGuide(state, 'chicken-rice', 1).stepsSource, 'reference', '預設食材列表使用明示的參考流程，不冒充正式作法');
  state = executeAction(state, { type: 'saveRecipe', data: { id: 'chicken-rice', name: '香煎雞肉飯', price: 180, baseServings: 2, recipe: { chicken: 240, oil: 10 }, description: '1. 秤量雞肉與油。\n2. 依餐廳既有規範烹調；3. 試味後裝盤。' } }, '廚師');
  const before = structuredClone(state), guide = buildCookingGuide(state, 'chicken-rice', 3);
  assert.equal(guide.requirements.find(item => item.ingredientId === 'chicken').required, 360);
  assert.equal(guide.requirements.find(item => item.ingredientId === 'oil').required, 15);
  assert.deepEqual(guide.steps, ['秤量雞肉與油', '依餐廳既有規範烹調', '試味後裝盤']); assert.deepEqual(state, before);
  assert.equal(guide.stepsSource, 'saved');
  assert.deepEqual(splitRecipeInstructions(''), []);
  assert.throws(() => buildCookingGuide(state, 'does-not-exist', 1));
});
test('參考流程只對應三道名稱與食材吻合的預設菜，自訂菜沒有作法仍須主廚補齊', () => {
  const state = createRestaurantState(), before = structuredClone(state);
  for (const dish of state.menu) { const guide = buildCookingGuide(state, dish.id, 1); assert.equal(guide.stepsSource, 'reference'); assert.ok(guide.steps.length >= 4); }
  assert.deepEqual(state, before);
  state.menu[0].name = '新的雞肉飯'; state.menu[0].description = '';
  assert.equal(buildCookingGuide(state, state.menu[0].id, 1).stepsSource, 'missing');
  state.menu[0].name = '香煎雞肉飯'; state.menu[0].recipe.egg = 1;
  assert.equal(buildCookingGuide(state, state.menu[0].id, 1).stepsSource, 'missing');
});
