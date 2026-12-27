import { initialState, interpret, applyProposal, changeTask } from './domain.js';
import { DISH_CATEGORIES, EXPIRY_WINDOW_DAYS, normalizeBusinessSettings, expireLeftovers, isDishPublished, remainingDailyLimit, normalizeLeftoverMetadata } from './leftovers-domain.js';
import { executeStaffMealAction, isStaffMealAction, recipeFingerprint } from './staff-meals-domain.js';
import { normalizeTableTimers, isTableTimerAction, executeTableTimerAction, getTableNumbers, isValidTableNumber, MAX_TABLE_NUMBER, requireRegisteredTable } from './table-timers-domain.js';
import { isMenuImageUrl, normalizeMenuImageUrl } from './menu-images.js';

export const ORDER_STATUS = Object.freeze({ confirmed: '已接單', preparing: '製作中', ready: '待送餐', served: '已送餐', cancelled: '已取消' });
export const MENU = Object.freeze([
  { id: 'chicken-rice', name: '香煎雞肉飯', price: 180, description: '雞肉、白米', recipe: { rice: 80, chicken: 120, oil: 5 }, baseServings: 1, active: true },
  { id: 'tomato-rice', name: '番茄炒蛋飯', price: 150, description: '番茄、雞蛋、白米', recipe: { rice: 80, egg: 2, tomato: 100, oil: 5 }, baseServings: 1, active: true },
  { id: 'chicken-toast', name: '雞肉蛋吐司', price: 120, description: '雞肉、雞蛋、吐司', recipe: { chicken: 80, egg: 1, bread: 2, oil: 3 }, baseServings: 1, active: true },
]);
export const UNITS = ['g', 'mL', '顆', '片', '份'];
export const INGREDIENT_CATEGORIES = Object.freeze({ ingredient: '食材', seasoning: '調味料' });
export function taipeiDate(now = Date.now()) {
  const p = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
  return ['year', 'month', 'day'].map(type => p.find(x => x.type === type).value).join('-');
}
export function datePlus(date, days) { const d = new Date(date + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + days); return d.toISOString().slice(0, 10); }
function integer(value, min = 0, max = 1000000) { if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`數量必須是 ${min}～${max} 的整數。`); return value; }
const roundQuantity = value => Math.round(value * 1000000) / 1000000;
function amount(value, label, min = 0, max = 1000000, places = 6) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) throw new Error(`${label}必須是 ${min}～${max} 的數值。`);
  const rounded = Math.round(value * 10 ** places) / 10 ** places;
  if (Math.abs(rounded - value) > 1e-9) throw new Error(`${label}最多可填 ${places} 位小數。`);
  return rounded;
}
function shortText(value, label, limit = 100) { if (typeof value !== 'string' || !value.trim() || value.length > limit) throw new Error(`${label}請填寫 1～${limit} 字。`); return value.trim(); }
function optionalText(value, label, limit) { if (value === undefined || value === null) return ''; if (typeof value !== 'string' || value.length > limit) throw new Error(`${label}最多可填 ${limit} 字。`); return value.trim(); }
// Keep identifiers as text: leading zeroes on retail packaging are significant.
export function normalizeBarcode(value, required = false) {
  if (value === undefined) value = '';
  if (typeof value !== 'string') throw new Error('商品條碼必須以文字輸入，不能使用數值。');
  const barcode = value.trim();
  if (!barcode && !required) return '';
  if (!/^[\x21-\x7E]{1,64}$/.test(barcode)) throw new Error('商品條碼請填寫 1～64 個可見英文字元或數字，不能包含空白或控制字元。');
  return barcode;
}
export function findIngredientByBarcode(state, value) {
  const barcode = normalizeBarcode(value, true);
  return (state.ingredients || []).find(ingredient => ingredient.barcode === barcode) || null;
}
function uniqueBarcode(state, value, ingredientId = null) {
  const barcode = normalizeBarcode(value);
  if (barcode && state.ingredients.some(ingredient => ingredient.id !== ingredientId && ingredient.barcode === barcode)) throw new Error('這個商品條碼已綁定其他食材，請掃碼查找並使用補貨功能。');
  return barcode;
}
function validDate(value) { if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(Date.parse(value + 'T00:00:00Z')) || new Date(value + 'T00:00:00Z').toISOString().slice(0, 10) !== value) throw new Error('請填寫有效的最後可用日。'); return value; }
function hasValidDate(value) { try { validDate(value); return true; } catch { return false; } }
const uuid = () => globalThis.crypto.randomUUID();

// Missing fields from earlier snapshots are added on a clone; saved quantities and orders are preserved.
export function normalizeRestaurantState(previous) {
  if (!previous || typeof previous !== 'object' || Array.isArray(previous)) throw new Error('餐飲資料格式不正確。');
  const state = structuredClone(previous);
  state.schemaVersion = Math.max(3, Number.isSafeInteger(state.schemaVersion) ? state.schemaVersion : 0);
  state.ingredients = (state.ingredients || []).map(ingredient => ({ ...ingredient, category: ingredient.category ?? (ingredient.id === 'oil' ? 'seasoning' : 'ingredient') }));
  state.menu = (state.menu ?? structuredClone(MENU)).map(dish => {
    const normalized = { ...dish, baseServings: dish.baseServings ?? 1, active: dish.active ?? true, category: Object.hasOwn(DISH_CATEGORIES, dish.category) ? dish.category : null, promotionText: dish.promotionText ?? '' };
    if (!isMenuImageUrl(normalized.imageUrl)) delete normalized.imageUrl;
    return normalized;
  });
  state.businessSettings = normalizeBusinessSettings(state.businessSettings);
  state.recipeConsumptions ??= [];
  state.staffMealDevelopments ??= [];
  state.staffMealRounds ??= [];
  state.staffNotificationReads ??= [];
  state.tableNumbers = getTableNumbers(state);
  state.tableTimers = normalizeTableTimers(state.tableTimers, state.tableNumbers);
  state.orders ??= []; state.stockHistory ??= []; state.requests ??= [];
  return state;
}

export function createRestaurantState(now = Date.now()) {
  const today = taipeiDate(now);
  const ingredients = [
    { id: 'rice', name: '白米', unit: 'g', minStock: 300 },
    { id: 'chicken', name: '雞肉', unit: 'g', minStock: 250 },
    { id: 'egg', name: '雞蛋', unit: '顆', minStock: 5 },
    { id: 'tomato', name: '番茄', unit: 'g', minStock: 200 },
    { id: 'bread', name: '吐司', unit: '片', minStock: 4 },
    { id: 'oil', name: '食用油', unit: 'mL', minStock: 30 },
  ];
  const lots = [
    ['rice-01', 'rice', 800, 90], ['chicken-01', 'chicken', 300, 1], ['chicken-02', 'chicken', 300, 4], ['chicken-old', 'chicken', 120, -1],
    ['egg-01', 'egg', 8, 5], ['tomato-01', 'tomato', 300, 2], ['bread-01', 'bread', 8, 2], ['oil-01', 'oil', 100, 90],
  ].map(([id, ingredientId, quantity, days]) => ({ id, ingredientId, quantity, expiresAt: datePlus(today, days), receivedAt: now, note: id === 'chicken-old' ? '過期示範批次，不納入可用量' : '初始示範批次' }));
  return normalizeRestaurantState({ schemaVersion: 3, ...initialState(now), ingredients, lots, orders: [], stockHistory: [], requests: [] });
}

export function inventorySummary(state, now = Date.now()) {
  const today = taipeiDate(now);
  return state.ingredients.map(ingredient => {
    const lots = state.lots.filter(l => l.ingredientId === ingredient.id);
    const availableLots = lots.filter(l => hasValidDate(l.expiresAt) && l.expiresAt >= today && l.quantity > 0);
    const available = roundQuantity(availableLots.reduce((sum, l) => sum + l.quantity, 0));
    const expired = roundQuantity(lots.filter(l => l.expiresAt < today).reduce((sum, l) => sum + l.quantity, 0));
    const nearExpiry = roundQuantity(availableLots.filter(l => l.expiresAt <= datePlus(today, EXPIRY_WINDOW_DAYS)).reduce((sum, l) => sum + l.quantity, 0));
    const nextExpiry = availableLots.map(l => l.expiresAt).sort()[0] || null;
    return { ...ingredient, available, expired, nearExpiry, nextExpiry, low: available < ingredient.minStock, lots };
  });
}

function menuFor(state) { return state.menu ?? MENU; }
function normalizedItems(state, items, now) {
  const menu = menuFor(state);
  if (!Array.isArray(items) || items.length < 1 || items.length > menu.length) throw new Error('請選擇至少一項餐點。');
  const ids = new Set();
  return items.map(item => {
    const dish = menu.find(d => d.id === item.menuId);
    if (!isDishPublished(dish, now) || ids.has(item.menuId)) throw new Error('餐點無效、已停用、限定已到期或重複，請重新選擇。');
    ids.add(item.menuId); integer(item.quantity, 1, 20);
    return { menuId: dish.id, name: dish.name, price: dish.price, quantity: item.quantity };
  });
}
export function orderPreview(state, items, now = Date.now()) {
  const normalized = normalizedItems(state, items, now), required = Object.create(null);
  const limits = normalized.map(item => {
    const dish = menuFor(state).find(dish => dish.id === item.menuId), remaining = remainingDailyLimit(state, dish);
    return { menuId: item.menuId, name: item.name, required: item.quantity, remaining, shortage: remaining === null ? 0 : Math.max(0, item.quantity - remaining) };
  });
  for (const item of normalized) {
    const dish = menuFor(state).find(d => d.id === item.menuId), baseServings = amount(dish.baseServings ?? 1, '配方基準份數', 0.000001, 1000);
    for (const [id, quantity] of Object.entries(dish.recipe)) {
      const scaled = roundQuantity(amount(quantity, '配方用量', 0.000001) * item.quantity / baseServings);
      if (!scaled) throw new Error('配方換算後用量過小，請調整基準份數或用量。');
      required[id] = roundQuantity((required[id] || 0) + scaled);
    }
  }
  const summary = inventorySummary(state, now);
  const requirements = Object.entries(required).map(([id, quantity]) => {
    const ingredient = summary.find(i => i.id === id);
    if (!ingredient) throw new Error('餐點配方對應的食材不存在。');
    return { ingredientId: id, name: ingredient.name, unit: ingredient.unit, required: quantity, available: ingredient.available, shortage: roundQuantity(Math.max(0, quantity - ingredient.available)) };
  });
  return { items: normalized, requirements, limits, sufficient: requirements.every(r => !r.shortage) && limits.every(limit => !limit.shortage), total: normalized.reduce((sum, i) => sum + i.price * i.quantity, 0) };
}

export function recipePreview(state, data, now = Date.now()) {
  if (!data || typeof data !== 'object') throw new Error('領料資料格式不正確。');
  const dish = menuFor(state).find(d => d.id === data.menuId);
  if (!isDishPublished(dish, now)) throw new Error('找不到可使用的配方，或配方已停用、限定已到期。');
  const servings = amount(data.servings, '製作份數', 0.000001, 1000), baseServings = amount(dish.baseServings ?? 1, '配方基準份數', 0.000001, 1000);
  const overrides = data.overrides ?? {};
  if (typeof overrides !== 'object' || Array.isArray(overrides)) throw new Error('自訂用量格式不正確。');
  if (Object.keys(overrides).some(id => !Object.hasOwn(dish.recipe, id))) throw new Error('自訂用量包含配方以外的食材。');
  const summary = inventorySummary(state, now);
  const requirements = Object.entries(dish.recipe).map(([id, quantity]) => {
    const ingredient = summary.find(i => i.id === id);
    if (!ingredient) throw new Error('配方對應的食材不存在，請先修正配方。');
    const standard = roundQuantity(amount(quantity, '配方用量', 0.000001) * servings / baseServings);
    const required = Object.hasOwn(overrides, id) ? amount(overrides[id], '本次用量') : standard;
    if (required > 1000000) throw new Error('本次單項用量不能超過 1000000。');
    return { ingredientId: id, name: ingredient.name, unit: ingredient.unit, category: ingredient.category ?? 'ingredient', standard, required, available: ingredient.available, shortage: roundQuantity(Math.max(0, required - ingredient.available)) };
  });
  if (!requirements.some(r => r.required > 0)) throw new Error('本次領料至少需要一項用量大於零的食材。');
  return { menuId: dish.id, name: dish.name, servings, baseServings, requirements, sufficient: requirements.every(r => !r.shortage) };
}

function stockEvent(state, lot, delta, action, staff, now, note = '', orderId = null, recipeConsumptionId = null) {
  state.stockHistory.unshift({ id: uuid(), lotId: lot.id, ingredientId: lot.ingredientId, delta, action, staff, time: now, note, orderId, recipeConsumptionId, balance: lot.quantity });
}
function allocateStock(state, requirements, staff, now, action, note = '', orderId = null, recipeConsumptionId = null) {
  const today = taipeiDate(now), allocations = [];
  for (const req of requirements) {
    let remaining = req.required;
    const lots = state.lots.filter(l => l.ingredientId === req.ingredientId && hasValidDate(l.expiresAt) && l.expiresAt >= today && l.quantity > 0).sort((a, b) => a.expiresAt.localeCompare(b.expiresAt) || a.receivedAt - b.receivedAt || a.id.localeCompare(b.id));
    for (const lot of lots) {
      if (!remaining) break;
      const quantity = Math.min(remaining, lot.quantity); lot.quantity = roundQuantity(lot.quantity - quantity); remaining = roundQuantity(remaining - quantity);
      allocations.push({ lotId: lot.id, ingredientId: lot.ingredientId, quantity }); stockEvent(state, lot, -quantity, action, staff, now, note, orderId, recipeConsumptionId);
    }
    if (remaining) throw new Error('食材分配失敗，整筆操作未成立。');
  }
  return allocations;
}
function serviceEvent(state, task, from, action, staff, now, source) {
  task.updatedAt = now; task.version++;
  state.history.unshift({ id: uuid(), taskId: task.id, table: task.table, title: task.title, from, to: task.status, action, source, staff, time: now });
}

// A pure transition on a clone: an error cannot leave partial inventory updates.
export function executeAction(previous, action, staffName, now = Date.now(), context = {}) {
  if (!action || typeof action.type !== 'string') throw new Error('操作格式不正確。');
  const staff = shortText(staffName, '操作人員', 50), state = normalizeRestaurantState(previous), d = action.data ?? {}, today = taipeiDate(now);
  expireLeftovers(state, now);
  if (isStaffMealAction(action.type)) return executeStaffMealAction(state, action, context.user, now, { roster: context.roster, allocateStock });
  if (isTableTimerAction(action.type)) return executeTableTimerAction(state, action, staff, now);
  if (action.type === 'addTable') {
    if (!action.data || typeof action.data !== 'object' || Array.isArray(action.data) || Object.keys(d).length !== 1 || !isValidTableNumber(d.table)) {
      throw new Error(`桌號請填寫 1～${MAX_TABLE_NUMBER} 的整數。`);
    }
    if (state.tableNumbers.includes(d.table)) throw new Error(`第 ${d.table} 桌已存在。`);
    state.tableNumbers = [...state.tableNumbers, d.table].sort((a, b) => a - b);
    state.tableTimers = normalizeTableTimers(state.tableTimers, state.tableNumbers);
  } else if (action.type === 'addIngredient') {
    const name = shortText(d.name, '食材名稱', 40);
    if (state.ingredients.some(i => i.name === name)) throw new Error('同名食材已存在，請使用補貨功能。');
    const barcode = uniqueBarcode(state, d.barcode);
    const category = d.category ?? 'ingredient';
    if (!Object.hasOwn(INGREDIENT_CATEGORIES, category)) throw new Error('請選擇食材或調味料分類。');
    if (!UNITS.includes(d.unit)) throw new Error('請選擇有效單位。');
    integer(d.minStock); integer(d.quantity, 1); validDate(d.expiresAt);
    const ingredientId = uuid(), lot = { id: uuid(), ingredientId, quantity: d.quantity, expiresAt: d.expiresAt, receivedAt: now, note: '新增食材' };
    state.ingredients.push({ id: ingredientId, name, unit: d.unit, category, minStock: d.minStock, ...(barcode ? { barcode } : {}) }); state.lots.push(lot); stockEvent(state, lot, d.quantity, '新增食材', staff, now);
  } else if (action.type === 'receiveStock') {
    const ingredient = state.ingredients.find(i => i.id === d.ingredientId); if (!ingredient) throw new Error('找不到食材。');
    const barcode = d.barcode === undefined ? ingredient.barcode : uniqueBarcode(state, d.barcode, ingredient.id);
    integer(d.quantity, 1); validDate(d.expiresAt);
    if (d.barcode !== undefined) { if (barcode) ingredient.barcode = barcode; else delete ingredient.barcode; }
    const lot = { id: uuid(), ingredientId: d.ingredientId, quantity: d.quantity, expiresAt: d.expiresAt, receivedAt: now, note: typeof d.note === 'string' ? d.note.slice(0, 120) : '' };
    state.lots.push(lot); stockEvent(state, lot, d.quantity, '補貨入庫', staff, now, lot.note);
  } else if (action.type === 'wasteStock') {
    const lot = state.lots.find(l => l.id === d.lotId); if (!lot) throw new Error('找不到食材批次。');
    amount(d.quantity, '耗損扣減量', 0.000001); const reason = shortText(d.reason, '扣減原因', 120);
    if (d.quantity > lot.quantity) throw new Error('扣減量不能超過這個批次的剩餘量。');
    lot.quantity = roundQuantity(lot.quantity - d.quantity); stockEvent(state, lot, -d.quantity, '耗損扣減', staff, now, reason);
  } else if (action.type === 'setMinStock') {
    const ingredient = state.ingredients.find(i => i.id === d.ingredientId); if (!ingredient) throw new Error('找不到食材。');
    ingredient.minStock = integer(d.minStock);
  } else if (action.type === 'setBusinessSettings') {
    state.businessSettings = normalizeBusinessSettings(d);
  } else if (action.type === 'saveRecipe') {
    const existing = d.id === undefined || d.id === null || d.id === '' ? null : state.menu.find(dish => dish.id === d.id);
    if (d.id && !existing) throw new Error('找不到要修改的配方。');
    const name = shortText(d.name, '菜餚名稱', 60), description = optionalText(d.description, '配方說明', 2000);
    const price = amount(d.price, '餐點價格', 0, 1000000, 2), baseServings = amount(d.baseServings, '配方基準份數', 0.000001, 1000);
    if (!d.recipe || typeof d.recipe !== 'object' || Array.isArray(d.recipe)) throw new Error('配方用量格式不正確。');
    const entries = Object.entries(d.recipe);
    if (!entries.length || entries.length > 50) throw new Error('配方請填寫 1～50 項食材或調味料。');
    const recipe = Object.fromEntries(entries.map(([ingredientId, quantity]) => {
      if (!state.ingredients.some(i => i.id === ingredientId)) throw new Error('配方對應的食材不存在，請先新增食材。');
      return [ingredientId, amount(quantity, '配方用量', 0.000001)];
    }));
    if (d.active !== undefined && typeof d.active !== 'boolean') throw new Error('配方啟用狀態格式不正確。');
    const category = d.category === undefined ? existing?.category ?? null : d.category;
    if (category !== null && !Object.hasOwn(DISH_CATEGORIES, category)) throw new Error('餐點請選擇食物或飲料分類。');
    const promotionText = optionalText(d.promotionText === undefined ? existing?.promotionText : d.promotionText, '公開推薦文案', 280);
    const imageUrl = normalizeMenuImageUrl(d.imageUrl === undefined ? existing?.imageUrl : d.imageUrl);
    const dish = { id: existing?.id ?? uuid(), name, price, description, baseServings, recipe, category, promotionText, active: d.active ?? existing?.active ?? true, createdAt: existing?.createdAt ?? now, updatedAt: now, updatedBy: staff };
    if (imageUrl) dish.imageUrl = imageUrl;
    if (existing?.staffMeal) {
      if (recipeFingerprint(dish) !== existing.staffMeal.fingerprint) throw new Error('這道料理的材料、比例或作法與員工試吃版本不同，請到「員工餐與評價」開發並重新試吃，再由管理員核准上架。');
      dish.staffMeal = structuredClone(existing.staffMeal);
    }
    if (existing?.leftover || d.leftover !== undefined) {
      if (existing && !existing.leftover) throw new Error('限定餐點請建立新配方核定上架，不能改用固定菜單原有識別。');
      if (existing?.leftover && !isDishPublished({ ...existing, active: true }, now)) {
        if (dish.active) throw new Error('限定餐點已封存，請建立新的配方另行核定上架。');
        dish.leftover = structuredClone(existing.leftover);
      } else {
        if (dish.active && d.confirmed !== true) throw new Error('請先確認限定餐點的配方、用量、售價與公開文案，再核定上架。');
        dish.leftover = normalizeLeftoverMetadata(state, dish, d.leftover ?? existing.leftover, now, existing?.leftover);
      }
    }
    if (existing) state.menu[state.menu.indexOf(existing)] = dish; else state.menu.push(dish);
  } else if (action.type === 'consumeRecipe') {
    const id = shortText(d.id, '領料識別', 80);
    if (state.recipeConsumptions.some(record => record.id === id)) throw new Error('這筆領料已完成，請重新整理後確認。');
    const preview = recipePreview(state, d, now), note = optionalText(d.note, '領料備註', 200);
    if (!preview.sufficient) throw new Error('食材不足：' + preview.requirements.filter(r => r.shortage).map(r => `${r.name}缺 ${r.shortage} ${r.unit}`).join('、'));
    const allocations = allocateStock(state, preview.requirements, staff, now, '廚房領料', note, null, id);
    const dish = state.menu.find(item => item.id === preview.menuId);
    state.recipeConsumptions.unshift({ id, menuId: dish.id, name: dish.name, servings: preview.servings, baseServings: preview.baseServings, recipe: structuredClone(dish.recipe), requirements: preview.requirements, allocations, note, staff, time: now });
  } else if (action.type === 'createOrder') {
    requireRegisteredTable(state, d.table);
    const id = shortText(d.id, '訂單識別', 80); if (state.orders.some(o => o.id === id)) throw new Error('這張訂單已建立，請重新整理訂單看板。');
    const preview = orderPreview(state, d.items, now);
    if (preview.limits.some(limit => limit.shortage)) throw new Error('今日供應上限不足：' + preview.limits.filter(limit => limit.shortage).map(limit => `${limit.name}剩 ${limit.remaining} 份`).join('、'));
    if (!preview.sufficient) throw new Error('食材不足：' + preview.requirements.filter(r => r.shortage).map(r => `${r.name}缺 ${r.shortage} ${r.unit}`).join('、'));
    const allocations = allocateStock(state, preview.requirements, staff, now, '訂單預扣', '', id);
    const items = preview.items.map(item => {
      const dish = state.menu.find(dish => dish.id === item.menuId);
      if (!dish.leftover) return item;
      return { ...item, recipeSnapshot: { description: dish.description, baseServings: dish.baseServings, recipe: structuredClone(dish.recipe), ingredients: Object.keys(dish.recipe).map(id => { const ingredient = state.ingredients.find(ingredient => ingredient.id === id); return { id, name: ingredient.name, unit: ingredient.unit }; }), category: dish.category, promotionText: dish.promotionText } };
    });
    const order = { id, number: 'O' + String(state.orders.length + 1).padStart(3, '0'), table: d.table, items, total: preview.total, notes: typeof d.notes === 'string' ? d.notes.slice(0, 200) : '', source: d.source === 'customer' ? 'customer' : 'staff', status: 'confirmed', allocations, createdAt: now, updatedAt: now, staff };
    state.orders.unshift(order);
    const task = { id: 'order-task-' + id, orderId: id, table: d.table, item: '訂單送餐', title: `送餐 ${order.number} · ${order.items.map(i => i.name + ' ×' + i.quantity).join('、')}`, status: 'hold', condition: '等待廚房完成備餐', owner: staff, source: `${order.number}已接單，食材已預扣。`, createdAt: now, updatedAt: now, version: 0 };
    state.tasks.push(task); serviceEvent(state, task, '', '訂單建立服務待辦', staff, now, task.source);
  } else if (action.type === 'transitionOrder') {
    const order = state.orders.find(o => o.id === d.orderId); if (!order) throw new Error('找不到訂單。');
    if (order.status !== d.expectedStatus) throw new Error('訂單狀態已變更，請重新整理後再操作。');
    const allowed = { confirmed: ['preparing', 'cancelled'], preparing: ['ready'], ready: ['served'] };
    if (!allowed[order.status]?.includes(d.status)) throw new Error('這張訂單無法進行此操作。已開始製作的食材不會自動回補。');
    if (d.status === 'preparing' && order.allocations.some(a => { const lot = state.lots.find(l => l.id === a.lotId); return !lot || lot.ingredientId !== a.ingredientId || !hasValidDate(lot.expiresAt) || lot.expiresAt < today; })) throw new Error('預扣批次已過期或資料不完整，無法開始製作；請檢查並重新建立訂單。');
    if (d.status === 'cancelled') {
      for (const a of order.allocations) { const lot = state.lots.find(l => l.id === a.lotId); if (!lot) throw new Error('原食材批次不存在，無法回補。'); lot.quantity = roundQuantity(lot.quantity + a.quantity); stockEvent(state, lot, a.quantity, '取消回補', staff, now, '', order.id); }
    }
    order.status = d.status; order.updatedAt = now;
    const task = state.tasks.find(t => t.orderId === order.id); if (!task) throw new Error('找不到訂單的服務待辦。');
    const from = task.status;
    task.status = { preparing: 'hold', ready: 'queued', served: 'done', cancelled: 'cancelled' }[d.status];
    task.condition = d.status === 'preparing' ? '廚房製作中' : '';
    task.source = `${order.number}更新為${ORDER_STATUS[d.status]}。`;
    serviceEvent(state, task, from, '訂單' + ORDER_STATUS[d.status], staff, now, task.source);
  } else if (action.type === 'applyService') {
    shortText(d.text, '服務對話', 500); requireRegisteredTable(state, d.table);
    const result = interpret(d.text, d.table, state.tasks, state.tableNumbers);
    if (result.questions.length || !result.proposals.length) throw new Error(result.questions[0] || '尚無可更新需求。');
    for (const p of result.proposals) { if (state.tasks.find(t => t.id === p.existingId)?.orderId) throw new Error('請在訂單處理中更新送餐狀態。'); applyProposal(state, p, staff, now); }
  } else if (action.type === 'changeService') {
    const task = state.tasks.find(t => t.id === d.id);
    if (task?.orderId && d.action !== 'take') throw new Error('請在訂單處理中更新送餐狀態。');
    changeTask(state, d.id, d.action, staff, now);
  } else if (action.type === 'resetDemo') {
    if (d.confirm !== 'RESET_DEMO') throw new Error('請先確認重設演練資料。');
    return normalizeRestaurantState({ ...createRestaurantState(now), tableNumbers: state.tableNumbers });
  } else throw new Error('未支援的操作。');
  return state;
}
