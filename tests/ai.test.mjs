import test from 'node:test';
import assert from 'node:assert/strict';
import { handleRecipeSuggestion, validateRecipeSuggestion } from '../src/ai.js';
import { createRestaurantState } from '../dist/operations.js';

const request = (input = { name: '香煎雞肉飯', servings: 2, preferences: '少油' }, headers = {}) => new Request('https://restaurant.test/api/recipes/suggest', { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(input) });
const chef = { id: 'chef-test', role: 'chef', name: '廚師' };
const draft = { name: '香煎雞肉飯', baseServings: 2, recipe: [{ ingredientId: 'chicken', quantity: 240.5, unit: 'g' }, { ingredientId: 'oil', quantity: 7, unit: 'mL' }], instructions: '雞肉煎熟，依實際口味調整。' };
const output = (value = draft, status = 'completed') => new Response(JSON.stringify({ status, output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(value) }] }] }), { status: 200 });

test('未設定 AI 金鑰保留手動配方且不呼叫外部服務', async () => {
  let called = false;
  const response = await handleRecipeSuggestion(request(), { AI_FETCH: () => { called = true; } }, chef, createRestaurantState());
  assert.equal(response.status, 503); assert.equal((await response.json()).code, 'AI_NOT_CONFIGURED'); assert.equal(called, false);
});

test('AI 草稿依庫存 ID 與單位驗證且不變更庫存或配方', async () => {
  const state = createRestaurantState(), before = structuredClone(state);
  const response = await handleRecipeSuggestion(request(), { OPENAI_API_KEY: 'mock-test-key', AI_FETCH: async (url, options) => {
    assert.equal(url, 'https://api.openai.com/v1/responses');
    const body = JSON.parse(options.body); assert.equal(body.store, false); assert.equal(body.text.format.type, 'json_schema'); assert.equal(body.text.format.strict, true);
    assert.equal(JSON.parse(body.input).baseServings, 2);
    return output();
  } }, chef, state);
  assert.equal(response.status, 200); assert.equal((await response.json()).recipe.recipe[0].quantity, 240.5); assert.deepEqual(state, before);
});

test('AI 不能填不存在材料、錯誤單位、負數、重複材料或不符份數', () => {
  const state = createRestaurantState();
  for (const item of [{ ingredientId: 'missing', quantity: 1, unit: 'g' }, { ingredientId: 'chicken', quantity: 2, unit: 'mL' }, { ingredientId: 'chicken', quantity: -1, unit: 'g' }, { ingredientId: 'chicken', quantity: 0.0001, unit: 'g' }]) assert.throws(() => validateRecipeSuggestion({ ...draft, recipe: [item] }, state, 2), /材料、單位或用量/);
  assert.throws(() => validateRecipeSuggestion({ ...draft, recipe: [draft.recipe[0], draft.recipe[0]] }, state, 2));
  assert.throws(() => validateRecipeSuggestion({ ...draft, baseServings: 3 }, state, 2));
});

test('外場不能用 AI、跨站與非法份數會被拒絕', async () => {
  const state = createRestaurantState();
  assert.equal((await handleRecipeSuggestion(request(), {}, { role: 'waiter' }, state)).status, 403);
  assert.equal((await handleRecipeSuggestion(request(undefined, { origin: 'https://evil.test' }), {}, chef, state)).status, 403);
  assert.equal((await handleRecipeSuggestion(request({ name: '雞肉飯', servings: 0 }), {}, chef, state)).status, 400);
  assert.equal((await handleRecipeSuggestion(request({ name: '雞肉飯', servings: 2.5 }), {}, chef, state)).status, 400);
});

test('AI 不完整、格式錯誤與服務錯誤清楚回報並不洩漏金鑰', async () => {
  for (const AI_FETCH of [async () => output(draft, 'incomplete'), async () => output({ ...draft, recipe: [] }), async () => new Response('private-upstream-error', { status: 401 }), async () => { throw new Error('mock-test-key'); }]) {
    const response = await handleRecipeSuggestion(request(), { OPENAI_API_KEY: 'mock-test-key', AI_FETCH }, chef, createRestaurantState());
    assert.equal(response.status, 502); const body = await response.text(); assert.ok(!body.includes('mock-test-key')); assert.ok(!body.includes('private-upstream-error'));
  }
});

test('AI 建議庫存不足會給警告而不偷偷減少用量', async () => {
  const value = { ...draft, recipe: [{ ingredientId: 'chicken', quantity: 999, unit: 'g' }] };
  const response = await handleRecipeSuggestion(request(), { OPENAI_API_KEY: 'mock-test-key', AI_FETCH: async () => output(value) }, chef, createRestaurantState());
  const result = await response.json(); assert.equal(result.recipe.recipe[0].quantity, 999); assert.equal(result.warnings.length, 1);
});
