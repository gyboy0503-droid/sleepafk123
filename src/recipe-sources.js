// This module is runtime-neutral. It is shared by the Worker API path and the
// local MCP server; it has no access to restaurant state, persistence or AI keys.
export const RECIPE_PROVIDERS = Object.freeze([
  Object.freeze({ id: 'meal', name: 'TheMealDB', host: 'www.themealdb.com', category: 'food', field: 'meals', idField: 'idMeal', nameField: 'strMeal', maxIngredients: 20, key: 'MEALDB_API_KEY', page: 'meal.php' }),
  Object.freeze({ id: 'drink', name: 'TheCocktailDB', host: 'www.thecocktaildb.com', category: 'drink', field: 'drinks', idField: 'idDrink', nameField: 'strDrink', maxIngredients: 15, key: 'COCKTAILDB_API_KEY', page: 'drink.php' }),
]);
const clean = value => typeof value === 'string' ? value.trim() : '';
const fieldsOnly = (value, fields) => value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(key => fields.includes(key));
function fail(message, code = 'SOURCE_INVALID', status = 502) { const error = new Error(message); error.status = status; error.code = code; throw error; }

export function validateSourceSearchInput(input) {
  if (!fieldsOnly(input, ['kind', 'searches']) || !['food', 'drink', 'all'].includes(input.kind) || !Array.isArray(input.searches) || !input.searches.length || input.searches.length > 8) fail('料理查找參數格式不正確。', 'SOURCE_INPUT_INVALID', 400);
  const ids = new Set();
  const searches = input.searches.map(search => {
    if (!fieldsOnly(search, ['ingredientId', 'term']) || typeof search.ingredientId !== 'string' || !search.ingredientId.length || search.ingredientId.length > 80 || ids.has(search.ingredientId) || typeof search.term !== 'string' || !/^[a-zA-Z][a-zA-Z -]{0,59}$/.test(search.term.trim())) fail('請提供 1～8 項不重複的食材與英文查找名稱。', 'SOURCE_INPUT_INVALID', 400);
    ids.add(search.ingredientId);
    return { ingredientId: search.ingredientId, term: search.term.trim().toLowerCase().replace(/\s+/g, ' ') };
  });
  return { kind: input.kind, searches };
}

async function fetchProviderJson(fetchImpl, url) {
  const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 8000);
  try {
    const response = await fetchImpl(url, { redirect: 'error', signal: controller.signal });
    if (!response.ok) fail(response.status === 429 ? '外部來源目前忙碌，請稍後重試。' : '料理來源暫時無法查詢，請稍後重試。', 'SOURCE_UNAVAILABLE');
    if (Number(response.headers.get('content-length')) > 180000) fail('外部資料過大，請縮小搜尋範圍後重試。', 'SOURCE_TOO_LARGE');
    if (!response.body) fail('外部來源回覆格式無法核對。');
    const reader = response.body.getReader(), decoder = new TextDecoder();
    let bytes = 0, text = '';
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > 180000) { await reader.cancel(); fail('外部資料過大，請縮小搜尋範圍後重試。', 'SOURCE_TOO_LARGE'); }
        text += decoder.decode(value, { stream: true });
      }
      text += decoder.decode();
    } finally { reader.releaseLock(); }
    try { return JSON.parse(text); } catch { fail('外部來源回覆格式無法核對。'); }
  } catch (error) {
    if (controller.signal.aborted || error.name === 'AbortError') fail('料理來源查找逾時，請稍後重試。', 'SOURCE_TIMEOUT', 504);
    if (error.status) throw error;
    fail('料理來源暫時無法連線，請稍後重試。', 'SOURCE_UNAVAILABLE');
  } finally { clearTimeout(timer); }
}

// Keep only recipe fields, not arbitrary provider URLs, HTML, images or metadata.
function sourceFields(raw, provider, id) {
  if (!raw || typeof raw !== 'object' || String(raw[provider.idField]) !== id) return null;
  const title = clean(raw[provider.nameField]), instructions = clean(raw.strInstructions);
  if (!title || title.length > 160 || !instructions || instructions.length > 12000) return null;
  const result = { [provider.idField]: id, [provider.nameField]: title, strInstructions: instructions };
  for (let index = 1; index <= provider.maxIngredients; index++) {
    const name = clean(raw['strIngredient' + index]), measure = clean(raw['strMeasure' + index]);
    if (name.length > 120 || measure.length > 120) return null;
    if (name) { result['strIngredient' + index] = name; result['strMeasure' + index] = measure; }
  }
  return result;
}

export async function searchRecipeSourceRecords(environment, value, fetchImpl = fetch) {
  const input = validateSourceSearchInput(value);
  const providers = RECIPE_PROVIDERS.filter(provider => input.kind === 'all' || provider.category === input.kind);
  const providerStatus = [], candidates = new Map();
  const filters = await Promise.allSettled(providers.flatMap(provider => input.searches.map(async search => {
    const key = clean(environment[provider.key]);
    if (!key) fail('尚未設定料理來源金鑰，請管理者檢查設定。', 'SOURCE_CONFIGURATION', 503);
    if (!/^[a-zA-Z0-9_-]{1,100}$/.test(key)) fail('料理來源設定格式不正確，請管理者檢查設定。', 'SOURCE_CONFIGURATION', 503);
    const url = `https://${provider.host}/api/json/v1/${key}/filter.php?i=${encodeURIComponent(search.term.replace(/ /g, '_'))}`;
    const data = await fetchProviderJson(fetchImpl, url), rows = data[provider.field];
    if (rows !== null && !Array.isArray(rows)) fail('外部來源回覆格式無法核對。');
    return { provider, search, rows: (rows || []).slice(0, 100) };
  })));
  for (const result of filters) {
    if (result.status === 'rejected') { providerStatus.push({ status: 'failed', error: result.reason.message }); continue; }
    const { provider, search, rows } = result.value;
    providerStatus.push({ provider: provider.name, status: 'completed', count: rows.length });
    for (const row of rows) {
      const id = String(row?.[provider.idField] || '');
      if (!/^\d{1,10}$/.test(id)) continue;
      const key = provider.id + '-' + id;
      if (!candidates.has(key)) candidates.set(key, { id, provider, matched: new Set() });
      candidates.get(key).matched.add(search.ingredientId);
    }
  }
  const ranked = [...candidates.values()].sort((a, b) => b.matched.size - a.matched.size || (a.provider.id + a.id).localeCompare(b.provider.id + b.id)).slice(0, 8);
  const details = await Promise.allSettled(ranked.map(async candidate => {
    const key = clean(environment[candidate.provider.key]);
    const data = await fetchProviderJson(fetchImpl, `https://${candidate.provider.host}/api/json/v1/${key}/lookup.php?i=${candidate.id}`);
    if (!Array.isArray(data[candidate.provider.field])) return null;
    const raw = sourceFields(data[candidate.provider.field].find(row => String(row?.[candidate.provider.idField]) === candidate.id), candidate.provider, candidate.id);
    return raw ? { providerId: candidate.provider.id, id: candidate.id, raw, matchedIngredientIds: [...candidate.matched] } : null;
  }));
  const records = [];
  for (const result of details) {
    if (result.status === 'rejected') providerStatus.push({ status: 'failed', error: result.reason.message });
    else if (result.value) records.push(result.value);
  }
  return { records, providerStatus, failed: providerStatus.some(item => item.status === 'failed'), allFailed: filters.every(item => item.status === 'rejected') || (ranked.length > 0 && details.every(item => item.status === 'rejected')) };
}

export function validateSourceRecordsResult(value, input) {
  if (!fieldsOnly(value, ['records', 'providerStatus', 'failed', 'allFailed', 'transport', 'server', 'tool']) || !Array.isArray(value.records) || value.records.length > 8 || !Array.isArray(value.providerStatus) || !value.providerStatus.length || value.providerStatus.length > 24 || typeof value.failed !== 'boolean' || typeof value.allFailed !== 'boolean') fail('料理來源查找回覆格式無法核對。');
  const ids = new Set();
  for (const record of value.records) {
    const provider = RECIPE_PROVIDERS.find(item => item.id === record?.providerId);
    if (!fieldsOnly(record, ['providerId', 'id', 'raw', 'matchedIngredientIds']) || !provider || (input.kind !== 'all' && input.kind !== provider.category) || typeof record.id !== 'string' || !/^\d{1,10}$/.test(record.id) || ids.has(record.providerId + record.id) || !Array.isArray(record.matchedIngredientIds) || !record.matchedIngredientIds.length || record.matchedIngredientIds.length > 8 || new Set(record.matchedIngredientIds).size !== record.matchedIngredientIds.length || record.matchedIngredientIds.some(id => !input.searches.some(search => search.ingredientId === id))) fail('料理來源查找回覆格式無法核對。');
    const sanitized = sourceFields(record.raw, provider, record.id);
    if (!sanitized || Object.keys(record.raw).length !== Object.keys(sanitized).length || Object.keys(record.raw).some(key => record.raw[key] !== sanitized[key])) fail('料理來源查找回覆欄位無法核對。');
    ids.add(record.providerId + record.id);
  }
  for (const status of value.providerStatus) {
    if (!fieldsOnly(status, ['provider', 'status', 'count', 'error']) || !['completed', 'failed'].includes(status.status) || (status.provider !== undefined && !RECIPE_PROVIDERS.some(provider => provider.name === status.provider)) || (status.status === 'completed' && (!Number.isSafeInteger(status.count) || status.count < 0 || status.count > 100)) || (status.status === 'failed' && (typeof status.error !== 'string' || status.error.length > 300))) fail('料理來源狀態無法核對。');
  }
  if (value.failed !== value.providerStatus.some(status => status.status === 'failed') || (value.allFailed && (!value.failed || value.records.length))) fail('料理來源狀態無法核對。');
  return value;
}
