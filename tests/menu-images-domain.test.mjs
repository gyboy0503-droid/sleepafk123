import test from 'node:test';
import assert from 'node:assert/strict';
import { createRestaurantState, executeAction, normalizeRestaurantState } from '../dist/operations.js';
import { publicMenu } from '../src/customer.js';
import { recipeFingerprint } from '../dist/staff-meals-domain.js';

const image = '/api/menu-images/' + 'a'.repeat(64) + '.jpg';
const replacement = '/api/menu-images/' + 'b'.repeat(64) + '.png';
const edit = (dish, extra = {}) => ({ type: 'saveRecipe', data: {
  id: dish.id, name: dish.name, price: dish.price, description: dish.description,
  baseServings: dish.baseServings, recipe: dish.recipe, ...extra,
} });

test('optional photo survives normal saves, snapshot normalization and public menu projection', () => {
  let state = createRestaurantState();
  const original = structuredClone(state);
  assert.ok(!Object.hasOwn(publicMenu(state)[0], 'imageUrl'));
  state = executeAction(state, edit(state.menu[0], { imageUrl: image }), '圖片管理員');
  assert.equal(state.menu[0].imageUrl, image);
  state = normalizeRestaurantState(JSON.parse(JSON.stringify(state)));
  state = executeAction(state, edit(state.menu[0], { name: '更新菜名' }), '圖片廚師');
  assert.equal(state.menu[0].imageUrl, image, 'older clients omitting photo must preserve it');
  assert.equal(publicMenu(state)[0].imageUrl, image);
  assert.deepEqual(state.lots, original.lots);
  assert.deepEqual(state.orders, original.orders);
});

test('new dish photo, photo replacement and explicit removal use the recipe save', () => {
  let state = createRestaurantState();
  state = executeAction(state, { type: 'saveRecipe', data: { name: '圖片新菜', price: 130, baseServings: 1, recipe: { rice: 50 }, imageUrl: image } }, '管理員');
  let dish = state.menu.at(-1);
  assert.equal(dish.imageUrl, image);
  state = executeAction(state, edit(dish, { imageUrl: replacement }), '管理員');
  dish = state.menu.find(item => item.id === dish.id);
  assert.equal(dish.imageUrl, replacement);
  for (const empty of [null, '']) {
    state = executeAction(state, edit(dish, { imageUrl: empty }), '管理員');
    dish = state.menu.find(item => item.id === dish.id);
    assert.ok(!Object.hasOwn(dish, 'imageUrl'));
  }
});

test('only canonical local raster image references are accepted', () => {
  const state = createRestaurantState(), before = structuredClone(state);
  for (const invalid of ['https://example.com/a.jpg', 'data:image/jpeg;base64,AA', '/api/menu-images/../a.jpg', image + '?x=1', image.replace('.jpg', '.svg'), 'javascript:alert(1)', {}, 1]) {
    assert.throws(() => executeAction(state, edit(state.menu[0], { imageUrl: invalid }), '管理員'), /餐點圖片/);
  }
  assert.deepEqual(state, before);
});

test('unsafe imported photo metadata is excluded without breaking old snapshots', () => {
  const state = createRestaurantState();
  state.menu[0].imageUrl = 'https://outside.invalid/customer-tracker.png';
  assert.ok(!Object.hasOwn(publicMenu(state)[0], 'imageUrl'));
  const normalized = normalizeRestaurantState(state);
  assert.ok(!Object.hasOwn(normalized.menu[0], 'imageUrl'));
  assert.equal(state.menu[0].imageUrl, 'https://outside.invalid/customer-tracker.png', 'normalization must not mutate caller');
});

test('photo changes do not invalidate an approved staff-meal recipe fingerprint', () => {
  const state = createRestaurantState();
  state.menu[0].staffMeal = { fingerprint: recipeFingerprint(state.menu[0]), developmentId: 'approved-development', roundId: 'approved-round' };
  const next = executeAction(state, edit(state.menu[0], { imageUrl: image }), '管理員');
  assert.equal(next.menu[0].imageUrl, image);
  assert.deepEqual(next.menu[0].staffMeal, state.menu[0].staffMeal);
});
