import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createRestaurantState, taipeiDate } from '../dist/operations.js';
import { startLocalRecipeMcp } from '../src/local-recipe-mcp.mjs';
import { handleLeftoverSearch } from '../src/leftovers.js';
import { searchRecipeSourceRecords } from '../src/recipe-sources.js';

const project = fileURLToPath(new URL('../', import.meta.url)), NOW = Date.parse('2026-10-11T10:00:00+08:00');
let serial = 0;
const query = (kind = 'food') => ({ kind, searches: [{ ingredientId: 'tomato', term: 'tomatoes' }] });
const fixture = (mode = 'normal', options = {}) => startLocalRecipeMcp(project, {
  NODE_ENV: 'test', OPENAI_API_KEY: 'must-not-reach-child', DATABASE_URL: 'must-not-reach-child',
  RESTAURANT_DATA_ROOT: 'must-not-reach-child', MEALDB_API_KEY: 'fixture-source-key',
  COCKTAILDB_API_KEY: 'fixture-drink-key',
}, { serverScript: 'tests/fixtures/recipe-mcp-fixture.mjs', serverArgs: [mode], ...options });
function request(extra = {}) { return new Request('http://localhost/api/leftovers/search', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ingredientIds: ['tomato'], kind: 'food', servings: 2, ...extra }) }); }
async function application(helper, options = {}) {
  const state = options.state || createRestaurantState(NOW), before = structuredClone(state);
  let externalCalls = 0;
  const result = await handleLeftoverSearch(request(options.body), helper.env, { id: 'mcp-test-' + (++serial), role: options.role || 'chef' }, state, { now: NOW, fetchImpl: async () => { externalCalls++; throw new Error('Direct API fallback prohibited.'); } });
  assert.deepEqual(state, before);
  return { status: result.status, body: await result.json(), externalCalls };
}

test('real SDK stdio discovers and calls the recipe server, retains official sources, excludes AI and database environment, and closes its process', async () => {
  const helper = await fixture();
  try {
    assert.equal(helper.status.status, 'idle');
    const result = await application(helper);
    assert.equal(result.status, 200);
    assert.equal(result.externalCalls, 0);
    assert.deepEqual(result.body.sourceStatus.server, { name: 'jiedezhu-recipe-sources', version: '1.0.0' });
    assert.equal(result.body.sourceStatus.transport, 'mcp');
    assert.equal(result.body.sourceStatus.tool, 'search_recipe_sources');
    assert.equal(result.body.sources[0].url, 'https://www.themealdb.com/meal.php?c=10001');
    assert.equal(result.body.sources[0].transport, 'mcp');
    assert.deepEqual(result.body.sources[0].mcp.server, result.body.sourceStatus.server);
    assert.deepEqual(result.body.sources[0].selectedIngredientIds, ['tomato']);
    assert.equal(result.body.ai.configured, false);
    assert.deepEqual(result.body.suggestions, []);
    assert.ok(!JSON.stringify(result.body).includes('fixture-source-key'));
    assert.ok(!JSON.stringify(result.body).includes('untrusted.invalid'));
    const status = helper.status;
    assert.ok(Number.isSafeInteger(status.pid) && status.pid > 0);
    assert.equal(status.protocolVersion, '2026-07-28');
    assert.deepEqual(status.discoveredTools, ['search_recipe_sources']);
    process.kill(status.pid, 0);
    await helper.close();
    assert.equal(helper.status.status, 'closed');
    assert.throws(() => process.kill(status.pid, 0));
  } finally { await helper.close(); }
});

test('concurrent searches share one connection and retain distinct food/drink classifications', async () => {
  const helper = await fixture();
  try {
    const [food, drink] = await Promise.all([helper.env.LEFTOVER_SOURCE_SEARCH(query()), helper.env.LEFTOVER_SOURCE_SEARCH({ kind: 'drink', searches: [{ ingredientId: 'milk', term: 'milk' }] })]);
    assert.equal(food.records[0].providerId, 'meal');
    assert.equal(drink.records[0].providerId, 'drink');
    const pid = helper.status.pid;
    await helper.env.LEFTOVER_SOURCE_SEARCH(query());
    assert.equal(helper.status.pid, pid);
  } finally { await helper.close(); }
});

test('MCP unavailable source results remain honest and never use a direct API fallback', async () => {
  const helper = await fixture('offline');
  try {
    const result = await application(helper);
    assert.equal(result.status, 502);
    assert.equal(result.body.code, 'MCP_SOURCE_UNAVAILABLE');
    assert.equal(result.body.sourceStatus.transport, 'mcp');
    assert.equal(result.body.sourceStatus.status, 'failed');
    assert.match(result.body.error, /選材已保留/);
    assert.deepEqual(result.body.sources, []);
    assert.equal(result.externalCalls, 0);
  } finally { await helper.close(); }
});

test('MCP partial provider failure retains the successful reference and records the failed provider', async () => {
  const helper = await fixture('partial');
  try {
    const result = await application(helper, { body: { kind: 'all' } });
    assert.equal(result.status, 200);
    assert.equal(result.body.sourceStatus.status, 'partial');
    assert.equal(result.body.sources.length, 1);
    assert.equal(result.body.sourceStatus.transport, 'mcp');
  } finally { await helper.close(); }
});

test('successful empty MCP result does not fabricate a source or AI draft', async () => {
  const helper = await fixture('empty');
  try {
    const result = await application(helper);
    assert.equal(result.status, 200);
    assert.equal(result.body.sourceStatus.status, 'completed');
    assert.equal(result.body.sourceStatus.transport, 'mcp');
    assert.deepEqual(result.body.sources, []);
    assert.deepEqual(result.body.suggestions, []);
  } finally { await helper.close(); }
});

test('missing discovered tool, invalid output and timed-out real MCP calls are rejected without fallback', async t => {
  for (const mode of ['no-tool', 'invalid-output', 'slow']) await t.test(mode, async () => {
    const helper = await fixture(mode, { callTimeoutMs: mode === 'slow' ? 20 : 25000 });
    try {
      const result = await application(helper);
      assert.equal(result.status, 502);
      assert.equal(result.body.code, 'MCP_SOURCE_UNAVAILABLE');
      assert.equal(result.externalCalls, 0);
      assert.equal(helper.status.status, 'failed');
    } finally { await helper.close(); }
  });
});

test('permission and input checks occur before launching any recipe MCP process', async () => {
  const helper = await fixture();
  try {
    assert.equal((await application(helper, { role: 'warehouse' })).status, 403);
    assert.equal((await application(helper, { body: { arbitraryURL: 'http://127.0.0.1/private' } })).status, 400);
    assert.equal(helper.status.status, 'idle');
    await assert.rejects(helper.env.LEFTOVER_SOURCE_SEARCH({ ...query(), arbitraryURL: 'https://untrusted.invalid' }), /參數格式/);
    assert.equal(helper.status.status, 'idle');
  } finally { await helper.close(); }
});

test('fixture executable overrides cannot be enabled in the production environment', async () => {
  await assert.rejects(startLocalRecipeMcp(project, {}, { serverScript: 'tests/fixtures/recipe-mcp-fixture.mjs' }), /test environment/);
});

test('source-only module rejects arbitrary URLs and duplicate IDs before external requests', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; throw new Error('Not expected.'); };
  await assert.rejects(searchRecipeSourceRecords({}, { ...query(), arbitraryURL: 'https://untrusted.invalid' }, fetchImpl));
  await assert.rejects(searchRecipeSourceRecords({}, { kind: 'food', searches: [...query().searches, ...query().searches] }, fetchImpl));
  assert.equal(calls, 0);
});
