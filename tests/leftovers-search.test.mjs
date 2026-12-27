import test from 'node:test';
import assert from 'node:assert/strict';
import { createRestaurantState, datePlus, taipeiDate } from '../dist/operations.js';
import { handleLeftoverSearch, parseSourceMeasure } from '../src/leftovers.js';

const NOW = Date.parse('2026-10-11T10:00:00+08:00');
let serial = 0;
const user = () => ({ id: 'leftover-test-' + (++serial), role: 'chef' });
const stock = () => createRestaurantState(NOW);
const input = (extra = {}) => ({ ingredientIds: ['tomato'], kind: 'food', servings: 2, ...extra });
const req = (body = input(), headers = {}) => new Request('http://localhost/api/leftovers/search', { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
const response = value => new Response(JSON.stringify(value), { headers: { 'Content-Type': 'application/json' } });
const meal = (overrides = {}) => ({ idMeal: '10001', strMeal: 'Tomato rice', strInstructions: 'Cook the tomato and rice.', strIngredient1: 'Tomatoes', strMeasure1: '200 g', strIngredient2: 'Rice', strMeasure2: '160 g', ...overrides });
const draft = (overrides = {}) => ({ sourceId: 'meal-10001', name: '番茄飯', category: 'food', baseServings: 2, recipe: [{ ingredientId: 'tomato', unit: 'g', quantity: 200 }, { ingredientId: 'rice', unit: 'g', quantity: 160 }], instructions: '將番茄與米煮熟。', promotionText: '以鮮甜番茄搭配米飯，善用今日食材。', changes: ['將來源調整為兩份，用量供店家核定。'], ...overrides });
const ai = value => ({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: JSON.stringify(value) }] }] });
function sourceFetch({ meals = [meal()], aiResult, calls = [], filterResult } = {}) {
  return async (url, init) => {
    calls.push({ url, init });
    const parsed = new URL(url);
    if (parsed.hostname === 'api.openai.com') return response(aiResult ?? ai({ suggestions: [draft()] }));
    if (parsed.pathname.endsWith('filter.php')) return response(filterResult ?? { meals: meals.map(row => ({ idMeal: row.idMeal, strMeal: row.strMeal })) });
    if (parsed.pathname.endsWith('lookup.php')) return response({ meals: meals.filter(row => row.idMeal === parsed.searchParams.get('i')) });
    throw new Error('Unexpected URL ' + url);
  };
}
async function run(body = input(), options = {}) {
  const state = options.state ?? stock();
  const env = { MEALDB_API_KEY: 'fixture-mealdb', COCKTAILDB_API_KEY: 'fixture-cocktaildb', ...options.env };
  const http = await handleLeftoverSearch(req(body, options.headers), env, options.user ?? user(), state, { now: options.now ?? NOW, fetchImpl: options.fetchImpl ?? sourceFetch() });
  return { status: http.status, body: await http.json(), state, headers: http.headers };
}

test('no AI key returns fetched original sources and pending measurements without fake AI draft or stock mutation', async () => {
  const state = stock(), original = structuredClone(state), calls = [];
  const result = await run(input(), { state, fetchImpl: sourceFetch({ calls }) });
  assert.equal(result.status, 200);
  assert.deepEqual(result.state, original);
  assert.equal(result.body.ai.configured, false);
  assert.equal(result.body.ai.status, 'not_configured');
  assert.deepEqual(result.body.suggestions, []);
  assert.equal(result.body.sources[0].url, 'https://www.themealdb.com/meal.php?c=10001');
  assert.deepEqual(result.body.sources[0].ingredients[0], { name: 'Tomatoes', measure: '200 g', ingredientId: 'tomato', quantity: 200, unit: 'g' });
  assert.equal(result.body.sources[0].sourceServings, null);
  assert.match(result.body.sources[0].mappingIssues.join(''), /基準份數/);
  assert.ok(calls.every(call => !call.url.includes('api.openai.com')));
  assert.equal(result.headers.get('cache-control'), 'no-store');
});

test('recipe search sends no request to an external provider whose key is missing', async () => {
  const calls = [];
  const result = await run(input(), { env: { MEALDB_API_KEY: '' }, fetchImpl: sourceFetch({ calls }) });
  assert.equal(result.status, 502);
  assert.match(result.body.error, /來源/);
  assert.deepEqual(calls, []);
});

test('valid grounded AI adaptation uses strict Responses format and server-owned source links', async () => {
  const calls = [];
  const result = await run(input(), { env: { OPENAI_API_KEY: 'test-not-real', MEALDB_API_KEY: 'server-provider-key' }, fetchImpl: sourceFetch({ calls }) });
  assert.equal(result.status, 200);
  assert.equal(result.body.ai.status, 'completed');
  assert.equal(result.body.suggestions.length, 1);
  const suggestion = result.body.suggestions[0];
  assert.deepEqual(suggestion.selectedIngredientIds, ['tomato']);
  assert.equal(suggestion.capacity, 3);
  assert.equal(suggestion.originalSource.title, 'Tomato rice');
  assert.equal(suggestion.sources[0].url, 'https://www.themealdb.com/meal.php?c=10001');
  assert.match(suggestion.changes.join(''), /AI 試算/);
  assert.ok(!JSON.stringify(result.body).includes('server-provider-key'));
  const apiCall = calls.find(call => call.url.includes('api.openai.com'));
  const payload = JSON.parse(apiCall.init.body);
  assert.equal(payload.text.format.type, 'json_schema');
  assert.equal(payload.text.format.strict, true);
  assert.equal(payload.store, false);
  assert.equal(payload.model, 'gpt-4o-mini');
  assert.equal(apiCall.init.redirect, 'error');
  assert.ok(calls[0].url.includes('/server-provider-key/'));
});

test('AI fabricated source IDs, URLs, unknown stock, insufficient stock, units, duplicate material and selection mismatch cannot become feasible', async t => {
  const cases = [
    ['fabricated source', draft({ sourceId: 'meal-99999' })],
    ['fabricated URL', { ...draft(), sources: [{ url: 'https://invented.invalid/a' }] }],
    ['missing stock', draft({ recipe: [{ ingredientId: 'invented', unit: 'g', quantity: 1 }] })],
    ['insufficient stock', draft({ recipe: [{ ingredientId: 'tomato', unit: 'g', quantity: 301 }] })],
    ['unit guess', draft({ recipe: [{ ingredientId: 'tomato', unit: 'mL', quantity: 100 }] })],
    ['duplicate', draft({ recipe: [{ ingredientId: 'tomato', unit: 'g', quantity: 100 }, { ingredientId: 'tomato', unit: 'g', quantity: 100 }] })],
    ['no selection', draft({ recipe: [{ ingredientId: 'rice', unit: 'g', quantity: 80 }] })],
    ['wrong category', draft({ category: 'drink' })],
    ['wrong servings', draft({ baseServings: 1 })],
    ['no changes', draft({ changes: [] })],
  ];
  for (const [name, value] of cases) await t.test(name, async () => {
    const result = await run(input(), { env: { OPENAI_API_KEY: 'test' }, fetchImpl: sourceFetch({ aiResult: ai({ suggestions: [value] }) }) });
    assert.equal(result.status, 200); // original reference survives the failed AI step
    assert.equal(result.body.ai.status, 'failed');
    assert.deepEqual(result.body.suggestions, []);
    assert.equal(result.body.sources.length, 1);
  });
});

test('source missing materials and nonmetric measurements stay pending and are not classified as checked quantities', async () => {
  const result = await run(input(), { fetchImpl: sourceFetch({ meals: [meal({ strIngredient2: 'Unknown spice', strMeasure2: '1 tsp', strMeasure1: '1 cup' })] }) });
  assert.equal(result.body.sources.length, 1);
  assert.equal(result.body.sources[0].ingredients[0].quantity, null);
  assert.equal(result.body.sources[0].ingredients[1].ingredientId, null);
  assert.match(result.body.sources[0].mappingIssues.join(''), /尚未對應庫存/);
  assert.deepEqual(result.body.suggestions, []);
});

test('metric parsing does not infer density, cups, spoons, ounces, fractional counts, or unspecified count units', () => {
  assert.deepEqual(parseSourceMeasure('1.25 kg', 'Tomatoes', 'g'), { quantity: 1250, unit: 'g' });
  assert.deepEqual(parseSourceMeasure('0.5 L', 'Milk', 'mL'), { quantity: 500, unit: 'mL' });
  assert.deepEqual(parseSourceMeasure('2', 'Eggs', '顆'), { quantity: 2, unit: '顆' });
  for (const measure of ['1 cup', '2 tbsp', '2 fl oz', 'to taste', '1/2', '', '100 mL']) assert.equal(parseSourceMeasure(measure, 'Tomato', 'g').quantity, null);
  assert.equal(parseSourceMeasure('2', 'Tomatoes', '顆').quantity, null);
});

test('Taipei near expiry boundary includes today and two days after but excludes expired, later, empty and invalid dates', async () => {
  const state = stock(), today = taipeiDate(NOW);
  state.lots = state.lots.filter(lot => lot.ingredientId !== 'tomato');
  for (const [expiry, quantity, expected] of [[today, 1, 200], [datePlus(today, 2), 1, 200], [datePlus(today, 3), 1, 200], [datePlus(today, -1), 1, 409], [datePlus(today, 4), 1, 409], [today, 0, 409], ['2026-02-30', 1, 409]]) {
    state.lots = [{ id: 'test-tomato', ingredientId: 'tomato', quantity, expiresAt: expiry, receivedAt: NOW }];
    const result = await run(input(), { state });
    assert.equal(result.status, expected, expiry + '/' + quantity);
  }
});

test('ambiguous Chinese names require explicit English lookup terms and query URLs remain fixed', async () => {
  const state = stock();
  state.ingredients.find(item => item.id === 'tomato').name = '奶油';
  const absent = await run(input(), { state });
  assert.equal(absent.status, 400);
  assert.equal(absent.body.code, 'LEFTOVER_SEARCH_TERM_REQUIRED');
  const calls = [];
  const result = await run(input({ searchTerms: [{ ingredientId: 'tomato', term: 'Butter' }] }), { state, fetchImpl: sourceFetch({ calls, meals: [meal({ strIngredient1: 'Butter' })] }) });
  assert.equal(result.status, 200);
  assert.deepEqual(result.body.sources[0].selectedIngredientIds, ['tomato']);
  assert.ok(calls[0].url.endsWith('filter.php?i=butter'));
  const injection = await run(input({ searchTerms: [{ ingredientId: 'tomato', term: 'http://127.0.0.1/private' }] }), { state });
  assert.equal(injection.status, 400);
});

test('multiple ingredient coverage is preferred and raw provider filter claims require detail verification', async () => {
  const state = stock();
  const food1 = meal({ idMeal: '10001', strIngredient2: 'Chicken', strMeasure2: '200 g' });
  const food2 = meal({ idMeal: '10002', strMeal: 'Tomato only', strIngredient2: '', strMeasure2: '' });
  const food3 = meal({ idMeal: '10003', strMeal: 'Unrelated', strIngredient1: 'Rice', strIngredient2: '' });
  const result = await run(input({ ingredientIds: ['tomato', 'chicken'] }), { state, fetchImpl: sourceFetch({ meals: [food2, food3, food1] }) });
  assert.deepEqual(result.body.sources.map(source => source.id), ['meal-10001', 'meal-10002']);
  assert.deepEqual(result.body.sources[0].selectedIngredientIds, ['tomato', 'chicken']);
});

test('drink mode only calls CocktailDB and keeps classification separate', async () => {
  const calls = [];
  const drink = { idDrink: '12001', strDrink: 'Tomato drink', strInstructions: 'Mix tomato juice.', strIngredient1: 'Tomatoes', strMeasure1: '100 g' };
  const result = await run(input({ kind: 'drink' }), { fetchImpl: async url => { calls.push(url); return response(url.includes('filter.php') ? { drinks: [{ idDrink: '12001' }] } : { drinks: [drink] }); } });
  assert.equal(result.body.sources[0].category, 'drink');
  assert.ok(calls.every(url => new URL(url).hostname === 'www.thecocktaildb.com'));
});

test('no source results does not call AI or invent suggestions', async () => {
  const calls = [];
  const result = await run(input(), { env: { OPENAI_API_KEY: 'test' }, fetchImpl: sourceFetch({ calls, filterResult: { meals: null } }) });
  assert.equal(result.status, 200);
  assert.equal(result.body.ai.status, 'no_sources');
  assert.deepEqual(result.body.sources, []);
  assert.deepEqual(result.body.suggestions, []);
  assert.equal(calls.length, 1);
});

test('source failure and abort preserve honest unavailable status', async () => {
  for (const fetchImpl of [async () => { throw new Error('offline'); }, async () => { throw new DOMException('timeout', 'AbortError'); }, async () => response({ meals: 'bad shape' })]) {
    const result = await run(input(), { fetchImpl });
    assert.equal(result.status, 502);
    assert.equal(result.body.sourceStatus.status, 'failed');
    assert.deepEqual(result.body.suggestions, []);
    assert.match(result.body.error, /選材已保留/);
  }
});

test('AI refusal, incomplete and invalid JSON keep fetched original source cards', async () => {
  const invalids = [
    { status: 'completed', output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'No' }] }] },
    { status: 'incomplete', output: [] },
    { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'not json' }] }] },
  ];
  for (const aiResult of invalids) {
    const result = await run(input(), { env: { OPENAI_API_KEY: 'test' }, fetchImpl: sourceFetch({ aiResult }) });
    assert.equal(result.body.ai.status, 'failed');
    assert.deepEqual(result.body.suggestions, []);
    assert.equal(result.body.sources.length, 1);
  }
});

test('permission, origin, unknown input and streamed size limits reject before external requests', async () => {
  const calls = [], fetchImpl = sourceFetch({ calls });
  assert.equal((await run(input(), { user: { id: 'cashier', role: 'cashier' }, fetchImpl })).status, 403);
  assert.equal((await run(input(), { headers: { Origin: 'https://attacker.invalid' }, fetchImpl })).status, 403);
  assert.equal((await run(input({ arbitraryURL: 'http://private' }), { fetchImpl })).status, 400);
  assert.equal((await run(input({ searchTerms: [{ ingredientId: 'tomato', term: 'x'.repeat(11000) }] }), { fetchImpl })).status, 413);
  assert.equal(calls.length, 0);
});

test('oversized external body and redirects cannot be consumed as source records', async () => {
  const result = await run(input(), { fetchImpl: async () => new Response('x'.repeat(180001)) });
  assert.equal(result.status, 502);
  assert.equal(result.body.sources.length, 0);
  const calls = [];
  await run(input(), { fetchImpl: sourceFetch({ calls }) });
  assert.ok(calls.every(call => call.init.redirect === 'error'));
});

test('per-user search throttle rejects seventh search without further source requests', async () => {
  const staff = user(), calls = [], fetchImpl = sourceFetch({ calls, filterResult: { meals: null } });
  for (let index = 0; index < 6; index++) assert.equal((await run(input(), { user: staff, fetchImpl })).status, 200);
  assert.equal((await run(input(), { user: staff, fetchImpl })).status, 429);
  assert.equal(calls.length, 6);
  assert.equal((await run(input(), { user: staff, fetchImpl, now: NOW + 60000 })).status, 200);
});

test('bounded search performs at most sixteen filters and eight detail calls across both providers', async () => {
  const state = stock(), today = taipeiDate(NOW);
  const ingredientIds = [];
  for (let index = 0; index < 8; index++) {
    const id = 'extra-' + index;
    ingredientIds.push(id);
    state.ingredients.push({ id, name: 'Item ' + String.fromCharCode(65 + index), unit: 'g', minStock: 0 });
    state.lots.push({ id: 'lot-' + id, ingredientId: id, quantity: 1000, expiresAt: today, receivedAt: NOW });
  }
  const calls = [];
  const result = await run(input({ ingredientIds, kind: 'all' }), { state, fetchImpl: async url => {
    const parsed = new URL(url), food = parsed.hostname === 'www.themealdb.com';
    calls.push(url);
    const key = food ? 'meals' : 'drinks', idField = food ? 'idMeal' : 'idDrink';
    if (parsed.pathname.endsWith('filter.php')) return response({ [key]: Array.from({ length: 130 }, (_, index) => ({ [idField]: String(10000 + index) })) });
    return response({ [key]: [] });
  } });
  assert.equal(result.status, 200);
  assert.equal(calls.filter(url => url.includes('filter.php')).length, 16);
  assert.equal(calls.filter(url => url.includes('lookup.php')).length, 8);
  assert.equal(calls.length, 24);
});

test('AI assumption note is retained as the twelfth change and overlong model changes fail', async () => {
  const changes = Array.from({ length: 11 }, (_, index) => '草稿調整 ' + index);
  const valid = await run(input(), { env: { OPENAI_API_KEY: 'test' }, fetchImpl: sourceFetch({ aiResult: ai({ suggestions: [draft({ changes })] }) }) });
  assert.equal(valid.body.suggestions[0].changes.length, 12);
  assert.match(valid.body.suggestions[0].changes.at(-1), /來源未提供基準份數/);
  const invalid = await run(input(), { env: { OPENAI_API_KEY: 'test' }, fetchImpl: sourceFetch({ aiResult: ai({ suggestions: [draft({ changes: [...changes, 'extra'] })] }) }) });
  assert.equal(invalid.body.ai.status, 'failed');
  assert.deepEqual(invalid.body.suggestions, []);
});

test('partial provider failures preserve successful references without claiming both succeeded', async () => {
  const result = await run(input({ kind: 'all' }), { fetchImpl: async url => {
    if (new URL(url).hostname === 'www.thecocktaildb.com') throw new Error('offline');
    return sourceFetch()(url);
  } });
  assert.equal(result.status, 200);
  assert.equal(result.body.sourceStatus.status, 'partial');
  assert.equal(result.body.sources.length, 1);
  assert.ok(result.body.sourceStatus.providers.some(provider => provider.status === 'failed'));
});
