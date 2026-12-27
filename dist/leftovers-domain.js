// Business-day dates control publication only. Ingredient expiry always uses the
// natural date in Taipei, independently of a store's opening days or rollover.
export const DISH_CATEGORIES = Object.freeze({ food: '食物', drink: '飲料' });
export const EXPIRY_WINDOW_DAYS = 3;
const DAY = 86400000;
const TAIPEI_OFFSET = 8 * 3600000;
const rounded = value => Math.round(value * 1000000) / 1000000;
const dateAt = now => new Date(now + TAIPEI_OFFSET).toISOString().slice(0, 10);
const datePlus = (date, days) => new Date(Date.parse(date + 'T00:00:00Z') + days * DAY).toISOString().slice(0, 10);
function validDate(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value + 'T00:00:00Z')) && new Date(value + 'T00:00:00Z').toISOString().slice(0, 10) === value;
}
function text(value, label, maximum, optional = false) {
  if (optional && (value === undefined || value === null)) return '';
  if (typeof value !== 'string' || value.length > maximum || (!optional && !value.trim())) throw new Error(`${label}請填寫${optional ? '不超過' : ' 1～'}${maximum} 字。`);
  return value.trim();
}

export function normalizeBusinessSettings(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('營業日設定格式不正確。');
  const weekdays = input.weekdays ?? [0, 1, 2, 3, 4, 5, 6], rolloverTime = input.rolloverTime ?? '00:00';
  if (!Array.isArray(weekdays) || weekdays.length < 1 || weekdays.length > 7 || weekdays.some(day => !Number.isInteger(day) || day < 0 || day > 6) || new Set(weekdays).size !== weekdays.length) throw new Error('每週至少選擇一個營業日，日期不可重複。');
  if (typeof rolloverTime !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(rolloverTime)) throw new Error('每日切換時間請使用有效的 HH:mm 格式。');
  return { weekdays: [...weekdays].sort((a, b) => a - b), rolloverTime };
}

export function businessWindow(settings, now = Date.now()) {
  const { weekdays, rolloverTime } = normalizeBusinessSettings(settings);
  if (!Number.isFinite(now)) throw new Error('營業日時間不正確。');
  const today = dateAt(now), todayStart = Date.parse(`${today}T${rolloverTime}:00+08:00`);
  const logicalDate = now < todayStart ? datePlus(today, -1) : today;
  const weekday = date => new Date(date + 'T00:00:00Z').getUTCDay();
  const isBusinessDay = weekdays.includes(weekday(logicalDate));
  let businessDay = logicalDate;
  for (let n = 0; n < 7 && !weekdays.includes(weekday(businessDay)); n++) businessDay = datePlus(businessDay, -1);
  let nextDate = datePlus(businessDay, 1);
  for (let n = 0; n < 7 && !weekdays.includes(weekday(nextDate)); n++) nextDate = datePlus(nextDate, 1);
  return { businessDay, startsAt: Date.parse(`${businessDay}T${rolloverTime}:00+08:00`), expiresAt: Date.parse(`${nextDate}T${rolloverTime}:00+08:00`), isBusinessDay };
}

export function isDishPublished(dish, now = Date.now()) {
  if (!dish || dish.active === false) return false;
  if (!dish.leftover) return true;
  return dish.leftover.archivedAt == null && Number.isFinite(dish.leftover.expiresAt) && now < dish.leftover.expiresAt;
}

// Mutates a caller-owned normalized clone; it never deletes menu or order data.
export function expireLeftovers(state, now = Date.now()) {
  let changed = false;
  for (const dish of state.menu ?? []) {
    if (!dish.leftover) continue;
    if (dish.leftover.archivedAt != null || !Number.isFinite(dish.leftover.expiresAt) || now >= dish.leftover.expiresAt) {
      if (dish.leftover.archivedAt == null) { dish.leftover.archivedAt = now; changed = true; }
      if (dish.active !== false) { dish.active = false; changed = true; }
    }
  }
  return { state, changed };
}

export function remainingDailyLimit(state, dish) {
  const limit = dish?.leftover?.dailyLimit;
  if (limit === undefined || limit === null) return null;
  if (!Number.isSafeInteger(limit) || limit < 1) return 0;
  let sold = 0;
  for (const order of state.orders ?? []) {
    if (order.status === 'cancelled') continue;
    for (const item of order.items ?? []) if (item.menuId === dish.id && Number.isSafeInteger(item.quantity) && item.quantity > 0) sold += item.quantity;
  }
  return Math.max(0, limit - sold);
}

export function nearExpiryIngredients(state, now = Date.now()) {
  const today = dateAt(now), lastDay = datePlus(today, EXPIRY_WINDOW_DAYS);
  return (state.ingredients ?? []).map(ingredient => {
    const availableLots = (state.lots ?? []).filter(lot => lot.ingredientId === ingredient.id && validDate(lot.expiresAt) && lot.expiresAt >= today && Number.isFinite(lot.quantity) && lot.quantity > 0);
    const lots = availableLots.filter(lot => lot.expiresAt <= lastDay).map(lot => ({ ...lot }));
    return { ...ingredient, available: rounded(availableLots.reduce((sum, lot) => sum + lot.quantity, 0)), nearExpiry: rounded(lots.reduce((sum, lot) => sum + lot.quantity, 0)), lots };
  }).filter(ingredient => ingredient.nearExpiry > 0);
}

export function recipeCapacity(state, dish, now = Date.now()) {
  const today = dateAt(now), entries = Object.entries(dish.recipe ?? {}), baseServings = dish.baseServings ?? 1;
  if (!entries.length || !Number.isFinite(baseServings) || baseServings <= 0) return 0;
  const available = new Map((state.ingredients ?? []).map(ingredient => [ingredient.id, rounded((state.lots ?? []).filter(lot => lot.ingredientId === ingredient.id && validDate(lot.expiresAt) && lot.expiresAt >= today && Number.isFinite(lot.quantity) && lot.quantity > 0).reduce((sum, lot) => sum + lot.quantity, 0))]));
  if (entries.some(([id, amount]) => !available.has(id) || !Number.isFinite(amount) || amount <= 0 || !rounded(amount / baseServings))) return 0;
  // Use the same six-decimal scaling as orderPreview; plain division can overstate
  // capacity at small-quantity rounding boundaries.
  const sufficient = servings => entries.every(([id, amount]) => rounded(amount * servings / baseServings) <= available.get(id));
  let low = 0, high = 1000000;
  while (low < high) { const middle = Math.ceil((low + high) / 2); if (sufficient(middle)) low = middle; else high = middle - 1; }
  return low;
}

export function normalizeLeftoverMetadata(state, dish, input, now, existing = null) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('限定餐點資料格式不正確。');
  if (!Object.hasOwn(DISH_CATEGORIES, dish.category)) throw new Error('限定餐點請選擇食物或飲料分類。');
  text(dish.promotionText, '公開推薦文案', 280);
  if (dish.active) text(dish.description, '廚房作法', 2000);
  const ingredientIds = input.ingredientIds ?? existing?.ingredientIds;
  if (!Array.isArray(ingredientIds) || ingredientIds.length < 1 || ingredientIds.length > 20 || new Set(ingredientIds).size !== ingredientIds.length || ingredientIds.some(id => typeof id !== 'string' || !state.ingredients.some(ingredient => ingredient.id === id))) throw new Error('請選擇 1～20 項有效且不重複的即期食材。');
  if (!ingredientIds.some(id => Object.hasOwn(dish.recipe, id))) throw new Error('限定配方至少須使用一項所選即期食材。');
  const sourcesInput = input.sources ?? existing?.sources ?? [], changesInput = input.changes ?? existing?.changes ?? [];
  if (!Array.isArray(sourcesInput) || sourcesInput.length > 6) throw new Error('料理來源最多保留 6 筆。');
  const sources = sourcesInput.map(source => {
    if (!source || typeof source !== 'object' || Array.isArray(source)) throw new Error('料理來源格式不正確。');
    const title = text(source.title, '来源標題', 160), url = text(source.url, '來源網址', 2000);
    let parsed; try { parsed = new URL(url); } catch { throw new Error('料理來源必須是有效的 HTTPS 網址。'); }
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) throw new Error('料理來源必須是有效的 HTTPS 網址。');
    return { title, url: parsed.href };
  });
  if (!Array.isArray(changesInput) || changesInput.length > 12) throw new Error('料理改編紀錄最多 12 項。');
  const changes = changesInput.map(change => text(change, '料理改編紀錄', 300));
  const dailyLimit = input.dailyLimit === undefined ? existing?.dailyLimit ?? null : input.dailyLimit;
  if (dailyLimit !== null && (!Number.isSafeInteger(dailyLimit) || dailyLimit < 1 || dailyLimit > 1000000)) throw new Error('今日上限請填寫 1～1000000 的整數，或留空依庫存供應。');
  const window = businessWindow(state.businessSettings, now);
  if (!existing && !window.isBusinessDay) throw new Error('目前不是營業日，請在營業日核定上架限定餐點。');
  if (!existing && !ingredientIds.some(id => Object.hasOwn(dish.recipe, id) && nearExpiryIngredients(state, now).some(ingredient => ingredient.id === id))) throw new Error('目前已無配方使用的有效即期食材，請重新選材。');
  if (existing && (existing.archivedAt != null || !Number.isFinite(existing.expiresAt) || now >= existing.expiresAt)) throw new Error('限定餐點已封存，請建立新的配方另行核定上架。');
  const capacity = recipeCapacity(state, dish, now);
  if (dish.active && capacity < 1) throw new Error('有效庫存不足，無法核定上架此限定餐點。');
  const sold = (state.orders ?? []).filter(order => order.status !== 'cancelled').reduce((sum, order) => sum + (order.items ?? []).filter(item => item.menuId === dish.id).reduce((total, item) => total + item.quantity, 0), 0);
  if (dish.active && dailyLimit !== null && (dailyLimit < sold || dailyLimit - sold > capacity)) throw new Error(`今日上限不可低於已售份數，且剩餘上限不可超過目前庫存可做 ${capacity} 份。`);
  return { businessDay: existing?.businessDay ?? window.businessDay, expiresAt: existing?.expiresAt ?? window.expiresAt, archivedAt: existing?.archivedAt ?? null, dailyLimit, ingredientIds: [...ingredientIds], sources, changes };
}
