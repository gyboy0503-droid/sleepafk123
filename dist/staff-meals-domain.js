// Internal development and tasting records are deliberately separate from menu
// publication. Callers own the state clone and commit it atomically.
const ROLES = new Set(['admin', 'chef', 'warehouse', 'waiter']);
const ACTIONS = new Set(['saveStaffMealDevelopment', 'prepareStaffMeal', 'openStaffMealRatings', 'rateStaffMeal', 'closeStaffMealRatings', 'decideStaffMeal', 'markStaffNotificationRead']);
const DAY = 86400000, SCALE = 1000000;
const rounded = value => Math.round(value * SCALE) / SCALE;
const dateAt = now => new Date(now + 8 * 3600000).toISOString().slice(0, 10);
const datePlus = (date, days) => new Date(Date.parse(date + 'T00:00:00Z') + days * DAY).toISOString().slice(0, 10);
const own = (value, key) => Object.hasOwn(value, key);
const copy = value => structuredClone(value);

function object(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label}格式不正確。`);
  return value;
}
function text(value, label, maximum, optional = false) {
  if (optional && (value === undefined || value === null)) return '';
  if (typeof value !== 'string' || value.length > maximum || (!optional && !value.trim())) throw new Error(`${label}請填寫${optional ? '不超過' : ' 1～'}${maximum} 字。`);
  return value.trim();
}
function number(value, label, minimum = 0, maximum = 1000000, places = 6) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < minimum || value > maximum || Math.abs(Math.round(value * 10 ** places) / 10 ** places - value) > 1e-9) throw new Error(`${label}請填寫 ${minimum}～${maximum} 的數值，最多 ${places} 位小數。`);
  return value;
}
function validDate(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value + 'T00:00:00Z')) && new Date(value + 'T00:00:00Z').toISOString().slice(0, 10) === value;
}
function actor(user, roles = [...ROLES]) {
  if (!user || user.active === false || user.active === 0 || !roles.includes(user.role)) throw new Error('您的帳號沒有執行這項操作的權限。');
  return { id: text(user.id, '員工識別', 80), name: text(user.name, '員工姓名', 50), role: user.role };
}
function arrays(state) {
  state.staffMealDevelopments ??= []; state.staffMealRounds ??= []; state.staffNotificationReads ??= []; state.menu ??= []; state.recipeConsumptions ??= [];
}
function recipe(state, value) {
  object(value, '配方用量');
  const entries = Object.entries(value);
  if (!entries.length || entries.length > 50) throw new Error('開發配方請填寫 1～50 項食材或調味料。');
  return Object.fromEntries(entries.map(([id, quantity]) => {
    if (!(state.ingredients || []).some(item => item.id === id)) throw new Error('配方對應的食材不存在，請先新增食材。');
    return [id, number(quantity, '配方用量', 0.000001)];
  }));
}
function sources(value = []) {
  if (!Array.isArray(value) || value.length > 6) throw new Error('料理來源最多保留 6 筆。');
  return value.map(source => {
    object(source, '料理來源');
    const title = text(source.title, '來源名稱', 160), address = text(source.url, '來源網址', 2000);
    let url; try { url = new URL(address); } catch { throw new Error('料理來源必須是有效的 HTTPS 網址。'); }
    if (url.protocol !== 'https:' || url.username || url.password) throw new Error('料理來源必須是有效的 HTTPS 網址。');
    return { title, url: url.href };
  });
}
function changes(value = []) {
  if (!Array.isArray(value) || value.length > 12) throw new Error('料理改編紀錄最多保留 12 項。');
  return value.map(item => text(item, '料理改編紀錄', 300));
}
function sourceReferences(value = []) {
  if (!Array.isArray(value) || value.length > 6) throw new Error('原始料理來源最多保留 6 筆。');
  return value.map(reference => {
    object(reference, '原始料理來源');
    const link = sources([reference])[0], ingredients = reference.ingredients ?? [], mappingIssues = reference.mappingIssues ?? [];
    if (!Array.isArray(ingredients) || ingredients.length > 50 || !Array.isArray(mappingIssues) || mappingIssues.length > 30) throw new Error('原始來源材料或待核對事項過多。');
    return { ...link, id: text(reference.id, '原始來源識別', 100, true), provider: text(reference.provider, '來源服務', 80, true), category: reference.category == null ? null : category(reference.category), instructions: text(reference.instructions, '原始來源作法', 12000, true), sourceServings: reference.sourceServings == null ? null : number(reference.sourceServings, '來源基準份數', 0.000001, 1000), ingredients: ingredients.map(item => {
      object(item, '來源材料');
      return { name: text(item.name, '來源材料名稱', 120), measure: text(item.measure, '來源原始用量', 120, true), ingredientId: item.ingredientId == null ? null : text(item.ingredientId, '來源材料識別', 80), quantity: item.quantity == null ? null : number(item.quantity, '來源已對應用量', 0.000001), unit: item.unit == null ? null : text(item.unit, '來源已對應單位', 20) };
    }), mappingIssues: mappingIssues.map(issue => text(issue, '來源待核對事項', 300)) };
  });
}
function category(value) {
  if (!['food', 'drink'].includes(value)) throw new Error('請選擇食物或飲料分類。');
  return value;
}
function selectedIngredients(state, ids, dish, now, first) {
  if (!Array.isArray(ids) || !ids.length || ids.length > 20 || new Set(ids).size !== ids.length || ids.some(id => typeof id !== 'string' || !(state.ingredients || []).some(item => item.id === id))) throw new Error('請選擇 1～20 項有效且不重複的即期食材。');
  if (!ids.some(id => own(dish.recipe, id))) throw new Error('開發配方至少須使用一項所選即期食材。');
  if (first) {
    const today = dateAt(now), through = datePlus(today, 3);
    if (!(state.lots || []).some(lot => ids.includes(lot.ingredientId) && own(dish.recipe, lot.ingredientId) && validDate(lot.expiresAt) && lot.expiresAt >= today && lot.expiresAt <= through && Number.isFinite(lot.quantity) && lot.quantity > 0)) throw new Error('目前已無配方使用的有效三天內即期食材，請重新選材。');
  }
  return [...ids];
}
function findDevelopment(state, id) {
  const development = (state.staffMealDevelopments || []).find(item => item.id === id);
  if (!development) throw new Error('找不到料理開發配方，請重新整理。');
  return development;
}
function findRound(state, id) {
  const round = (state.staffMealRounds || []).find(item => item.id === id);
  if (!round) throw new Error('找不到這輪員工餐，請重新整理。');
  return round;
}
function normalizedInstructions(value) { return text(value, '製作方式', 2000).replace(/\r\n?/g, '\n').split('\n').map(line => line.trim()).join('\n'); }
function gcd(a, b) { while (b) { const remainder = a % b; a = b; b = remainder; } return a; }

// Ratios are reduced decimal integers, so scaling the whole batch is equivalent
// without rounding tiny ingredient changes out of the identity.
export function recipeFingerprint(dish) {
  object(dish, '配方'); object(dish.recipe, '配方用量');
  const base = BigInt(Math.round(number(dish.baseServings ?? 1, '配方基準份數', 0.000001, 1000) * SCALE));
  const entries = Object.entries(dish.recipe).map(([id, quantity]) => {
    const numerator = BigInt(Math.round(number(quantity, '配方用量', 0.000001) * SCALE)), divisor = gcd(numerator, base);
    return [id, `${numerator / divisor}/${base / divisor}`];
  }).sort(([a], [b]) => a.localeCompare(b));
  if (!entries.length || entries.length > 50) throw new Error('配方請填寫 1～50 項有效用量。');
  return JSON.stringify({ recipe: entries, description: normalizedInstructions(dish.description) });
}

export function isStaffMealAction(type) { return ACTIONS.has(type); }

export function staffMealPreview(state, data, now = Date.now()) {
  object(data, '員工餐領料資料');
  const development = findDevelopment(state, data.developmentId), servings = number(data.servings, '製作份數', 0.000001, 1000), baseServings = number(development.baseServings, '配方基準份數', 0.000001, 1000);
  const overrides = data.overrides ?? {};
  object(overrides, '實際用量');
  if (Object.keys(overrides).some(id => !own(development.recipe, id))) throw new Error('實際用量包含開發配方以外的食材。');
  const today = dateAt(now);
  const requirements = Object.entries(development.recipe).map(([ingredientId, quantity]) => {
    const ingredient = (state.ingredients || []).find(item => item.id === ingredientId);
    if (!ingredient) throw new Error('開發配方對應的食材不存在，請先修正配方。');
    const standard = rounded(number(quantity, '配方用量', 0.000001) * servings / baseServings);
    const required = own(overrides, ingredientId) ? number(overrides[ingredientId], '本次實際用量') : number(standard, '本次實際用量');
    const available = rounded((state.lots || []).filter(lot => lot.ingredientId === ingredientId && validDate(lot.expiresAt) && lot.expiresAt >= today && Number.isFinite(lot.quantity) && lot.quantity > 0).reduce((sum, lot) => sum + lot.quantity, 0));
    return { ingredientId, name: ingredient.name, unit: ingredient.unit, standard, required, available, shortage: rounded(Math.max(0, required - available)) };
  });
  if (!requirements.some(item => item.required > 0)) throw new Error('員工餐至少需要一項實際用量大於零的食材。');
  if (!requirements.some(item => item.required > 0 && development.ingredientIds.includes(item.ingredientId))) throw new Error('本輪員工餐至少須實際使用一項所選即期食材，不能全部調為零。');
  return { developmentId: development.id, name: development.name, servings, baseServings, requirements, sufficient: requirements.every(item => !item.shortage) };
}

export function staffMealStats(round) {
  const roster = [...new Map((round?.roster || []).map(item => [item.id, item])).values()], eligible = new Set(roster.map(item => item.id));
  const replies = [...new Map((round?.ratings || []).filter(item => eligible.has(item.userId)).map(item => [item.userId, item])).values()];
  const ratedReplies = replies.filter(item => item.reply === 'rated' && Number.isInteger(item.stars) && item.stars >= 1 && item.stars <= 5), notEaten = replies.filter(item => item.reply === 'not-eaten').length;
  const distribution = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  for (const item of ratedReplies) distribution[item.stars]++;
  return { total: roster.length, rated: ratedReplies.length, notEaten, unanswered: Math.max(0, roster.length - ratedReplies.length - notEaten), average: ratedReplies.length ? ratedReplies.reduce((sum, item) => sum + item.stars, 0) / ratedReplies.length : null, distribution };
}

export function getStaffNotifications(state, user, now = Date.now()) {
  const viewer = actor(user), reads = new Set((state.staffNotificationReads || []).filter(item => item.userId === viewer.id).map(item => item.notificationId)), notifications = [];
  if (['admin', 'chef', 'warehouse'].includes(viewer.role)) {
    const today = dateAt(now), through = datePlus(today, 3);
    for (const lot of state.lots || []) {
      const ingredient = (state.ingredients || []).find(item => item.id === lot.ingredientId);
      if (!ingredient || !validDate(lot.expiresAt) || lot.expiresAt < today || lot.expiresAt > through || !Number.isFinite(lot.quantity) || lot.quantity <= 0) continue;
      const id = `expiry-${lot.id}-${lot.expiresAt}`;
      notifications.push({ id, type: 'near-expiry', title: `${ingredient.name} 即期提醒`, message: `${lot.expiresAt} 到期，剩餘 ${lot.quantity} ${ingredient.unit}。`, page: viewer.role === 'warehouse' ? 'inventory' : 'leftovers', lotId: lot.id, createdAt: lot.receivedAt ?? now, read: reads.has(id) });
    }
  }
  for (const round of state.staffMealRounds || []) {
    if (!['open', 'closed'].includes(round.status) || !(round.roster || []).some(item => item.id === viewer.id)) continue;
    const id = `staff-meal-${round.id}`;
    notifications.push({ id, type: 'staff-meal', title: `${round.name} 員工餐評價`, message: round.status === 'open' ? '本輪評價已開放，請以自己的帳號評分或回覆沒吃到。' : '本輪評價已結束，可查看評價與管理員決定。', page: 'staff-meals', roundId: round.id, createdAt: round.openedAt, read: reads.has(id) });
  }
  return notifications.sort((a, b) => Number(a.read) - Number(b.read) || b.createdAt - a.createdAt || a.id.localeCompare(b.id));
}

function developmentPayload(state, data, now, existing, requireNearExpiry = !existing) {
  const dish = { name: text(data.name, '料理名稱', 60), category: category(data.category), baseServings: number(data.baseServings, '配方基準份數', 0.000001, 1000), recipe: recipe(state, data.recipe), description: text(data.description, '廚房作法', 2000) };
  const metadata = data.leftover || {};
  dish.ingredientIds = selectedIngredients(state, data.ingredientIds ?? metadata.ingredientIds ?? existing?.ingredientIds, dish, now, requireNearExpiry);
  dish.sources = sources(data.sources ?? metadata.sources ?? existing?.sources ?? []); dish.changes = changes(data.changes ?? metadata.changes ?? existing?.changes ?? []);
  dish.sourceReferences = sourceReferences(data.sourceReferences ?? (data.originalSource ? [data.originalSource] : existing?.sourceReferences ?? []));
  dish.origin = text(data.origin ?? existing?.origin ?? 'manual', '開發方式', 40);
  return dish;
}
function snapshot(state, dish, servings, requirements = null) {
  const actualRecipe = requirements ? Object.fromEntries(requirements.filter(item => item.required > 0).map(item => [item.ingredientId, item.required])) : copy(dish.recipe);
  return { name: dish.name, category: dish.category, baseServings: servings ?? dish.baseServings, recipe: actualRecipe, description: dish.description, ingredientIds: [...dish.ingredientIds], ingredients: Object.keys(actualRecipe).map(id => { const item = state.ingredients.find(ingredient => ingredient.id === id); return { id, name: item.name, unit: item.unit }; }), sources: copy(dish.sources), sourceReferences: copy(dish.sourceReferences ?? []), changes: copy(dish.changes) };
}
function saveDevelopment(state, data, user, now) {
  const by = actor(user, ['admin', 'chef']), id = data.id ? text(data.id, '開發識別', 80) : crypto.randomUUID(), existing = state.staffMealDevelopments.find(item => item.id === id);
  const dish = developmentPayload(state, data, now, existing && data.expectedRevision !== 0 ? existing : null, !existing), inputFingerprint = JSON.stringify({ by: by.id, id, ...dish });
  if (existing) {
    if (data.expectedRevision === 0) {
      if (existing.creationFingerprint !== inputFingerprint) throw new Error('同一開發識別不能用於不同內容。');
      return;
    }
    if (existing.lastSaveFingerprint === inputFingerprint) return;
    if (!Number.isSafeInteger(data.expectedRevision) || data.expectedRevision !== existing.revision) throw new Error('開發配方已由其他人更新，請載入最新版本後再保存。');
    Object.assign(existing, dish, { revision: existing.revision + 1, updatedAt: now, updatedBy: by, lastSaveFingerprint: inputFingerprint });
  } else {
    if (data.expectedRevision !== undefined && data.expectedRevision !== 0) throw new Error('找不到原開發配方，請重新整理後確認。');
    state.staffMealDevelopments.push({ id, ...dish, revision: 1, createdAt: now, updatedAt: now, createdBy: by, updatedBy: by, creationFingerprint: inputFingerprint, lastSaveFingerprint: inputFingerprint });
  }
}
function prepare(state, data, user, now, allocateStock) {
  const by = actor(user, ['admin', 'chef']), id = text(data.id, '員工餐識別', 64), note = text(data.note, '員工餐備註', 200, true);
  const inputFingerprint = JSON.stringify({ userId: by.id, developmentId: data.developmentId, servings: data.servings, overrides: Object.entries(data.overrides ?? {}).sort(([a], [b]) => a.localeCompare(b)), note });
  const existing = state.staffMealRounds.find(item => item.id === id);
  if (existing) { if (existing.preparationFingerprint !== inputFingerprint) throw new Error('同一員工餐識別不能用於不同內容。'); return; }
  if (state.recipeConsumptions.some(item => item.id === id)) throw new Error('這個領料識別已被其他領料使用，請重新整理確認。');
  const development = findDevelopment(state, data.developmentId), preview = staffMealPreview(state, data, now);
  if (!preview.sufficient) throw new Error('食材不足：' + preview.requirements.filter(item => item.shortage).map(item => `${item.name}缺 ${item.shortage} ${item.unit}`).join('、'));
  if (typeof allocateStock !== 'function') throw new Error('員工餐領料目前無法完成，請稍後重試。');
  const recipeSnapshot = snapshot(state, development, preview.servings, preview.requirements), standardRecipeSnapshot = snapshot(state, development), fingerprint = recipeFingerprint(recipeSnapshot), developmentFingerprint = recipeFingerprint(development);
  const allocations = allocateStock(state, preview.requirements, by.name, now, '員工餐領料', note, null, id);
  state.staffMealRounds.unshift({ id, developmentId: development.id, name: development.name, status: 'preparing', servings: preview.servings, preparedAt: now, preparedBy: by, note, recipeSnapshot, standardRecipeSnapshot, requirements: copy(preview.requirements), allocations: copy(allocations), fingerprint, developmentFingerprint, preparationFingerprint: inputFingerprint, roster: [], ratings: [], openedAt: null, closedAt: null, decision: null });
  state.recipeConsumptions.unshift({ id, staffMealRoundId: id, developmentId: development.id, name: development.name, servings: preview.servings, baseServings: preview.servings, recipe: copy(recipeSnapshot.recipe), recipeSnapshot: copy(recipeSnapshot), requirements: copy(preview.requirements), allocations: copy(allocations), note, staff: by.name, staffId: by.id, time: now });
}
function openRatings(state, data, user, now, roster) {
  const by = actor(user, ['admin', 'chef']), round = findRound(state, data.roundId);
  if (round.status === 'open') return;
  if (round.status !== 'preparing') throw new Error('只有備餐中的員工餐可以開放評價。');
  if (!Array.isArray(roster) || !roster.length || roster.length > 5000) throw new Error('無法取得啟用員工名單，尚未開放評價。');
  const saved = roster.map(item => actor(item)), ids = new Set(saved.map(item => item.id));
  if (ids.size !== saved.length) throw new Error('員工名單識別重複，尚未開放評價。');
  round.roster = saved; round.status = 'open'; round.openedAt = now; round.openedBy = by;
}
function rate(state, data, user, now) {
  const by = actor(user), round = findRound(state, data.roundId);
  if (round.status !== 'open') throw new Error('本輪評價尚未開放或已結束，不能新增或修改回覆。');
  const participant = round.roster.find(item => item.id === by.id);
  if (!participant) throw new Error('您不在本輪開放時的員工名單中，可以查看歷史，但不能補入回覆。');
  if (!['rated', 'not-eaten'].includes(data.reply)) throw new Error('請選擇星數評分或沒吃到。');
  const stars = data.reply === 'rated' ? data.stars : null;
  if (data.reply === 'rated' && (!Number.isInteger(stars) || stars < 1 || stars > 5)) throw new Error('吃到者請選擇 1～5 顆整數星。');
  if (data.reply === 'not-eaten' && data.stars !== undefined && data.stars !== null) throw new Error('沒吃到的回覆不填星數，也不計入平均。');
  const comment = text(data.comment, '員工餐評論', 1000, true), prior = round.ratings.find(item => item.userId === by.id);
  const reply = { userId: by.id, name: participant.name, reply: data.reply, stars, comment, time: prior?.time ?? now, updatedAt: now };
  if (prior) Object.assign(prior, reply); else round.ratings.push(reply);
}
function closeRatings(state, data, user, now) {
  const by = actor(user, ['admin', 'chef']), round = findRound(state, data.roundId);
  if (round.status === 'closed') return;
  if (round.status !== 'open') throw new Error('只有評價中的員工餐可以結束評價。');
  round.status = 'closed'; round.closedAt = now; round.closedBy = by;
}
function decide(state, data, user, now) {
  const by = actor(user, ['admin']), round = findRound(state, data.roundId), decision = data.decision, reason = text(data.reason, '決定理由', 1000);
  if (!['approve', 'reject', 'revise'].includes(decision)) throw new Error('請選擇上架、不採用或需修改。');
  if (round.status !== 'closed') throw new Error('請先手動結束本輪評價，再記錄上架決定。');
  const development = findDevelopment(state, round.developmentId), tested = round.recipeSnapshot;
  const publication = decision === 'approve' ? { name: text(data.name ?? development.name, '上架菜名', 60), category: category(data.category ?? tested.category), price: number(data.price, '每份售價', 0, 1000000, 2), promotionText: text(data.promotionText, '公開推薦文案', 280, true), baseServings: number(data.baseServings ?? tested.baseServings, '配方基準份數', 0.000001, 1000), recipe: recipe(state, data.recipe ?? tested.recipe), description: text(data.description ?? tested.description, '廚房作法', 2000) } : null;
  const inputFingerprint = JSON.stringify({ userId: by.id, decision, reason, publication: decision === 'approve' ? { name: data.name ?? null, category: data.category ?? null, price: data.price, promotionText: text(data.promotionText, '公開推薦文案', 280, true), baseServings: data.baseServings ?? null, recipe: data.recipe ? Object.entries(data.recipe).sort(([a], [b]) => a.localeCompare(b)) : null, description: data.description ?? null } : null });
  if (round.decision) { if (round.decisionFingerprint !== inputFingerprint) throw new Error('本輪已記錄決定，不能覆寫既有決定或重複上架。'); return; }
  let menuId = null;
  if (decision === 'approve') {
    if (!staffMealStats(round).rated) throw new Error('至少需要一位實際吃到的員工完成星數評分，才能核准上架。');
    if (recipeFingerprint(publication) !== round.fingerprint) throw new Error('上架材料、比例或製作方式與本輪實際試吃版本不同，請另開一輪員工餐評價。');
    const latest = recipeFingerprint(development);
    if (latest !== round.developmentFingerprint && latest !== round.fingerprint) throw new Error('開發配方已實質變更，請以新版本再試一輪，不能沿用舊評價上架。');
    menuId = `staff-meal-${round.id}`;
    if (state.menu.some(item => item.id === menuId)) throw new Error('這輪員工餐的上架識別已存在，請重新整理確認。');
    state.menu.push({ id: menuId, ...publication, active: true, createdAt: now, updatedAt: now, updatedBy: by.name, staffMeal: { developmentId: development.id, roundId: round.id, fingerprint: round.fingerprint } });
  }
  round.decision = { decision, reason, time: now, by, ...(menuId ? { menuId } : {}) }; round.decisionFingerprint = inputFingerprint;
}

export function executeStaffMealAction(state, action, user, now = Date.now(), { roster, allocateStock } = {}) {
  if (!isStaffMealAction(action?.type)) throw new Error('未支援的員工餐操作。');
  if (!Number.isFinite(now)) throw new Error('員工餐操作時間不正確。');
  object(state, '餐飲資料'); arrays(state);
  const data = object(action.data ?? {}, '員工餐操作資料');
  if (action.type === 'saveStaffMealDevelopment') saveDevelopment(state, data, user, now);
  if (action.type === 'prepareStaffMeal') prepare(state, data, user, now, allocateStock);
  if (action.type === 'openStaffMealRatings') openRatings(state, data, user, now, roster);
  if (action.type === 'rateStaffMeal') rate(state, data, user, now);
  if (action.type === 'closeStaffMealRatings') closeRatings(state, data, user, now);
  if (action.type === 'decideStaffMeal') decide(state, data, user, now);
  if (action.type === 'markStaffNotificationRead') {
    const by = actor(user), id = text(data.notificationId, '通知識別', 250);
    if (!getStaffNotifications(state, user, now).some(item => item.id === id)) throw new Error('這個通知不存在或不屬於您的帳號。');
    if (!state.staffNotificationReads.some(item => item.userId === by.id && item.notificationId === id)) state.staffNotificationReads.push({ notificationId: id, userId: by.id, readAt: now });
  }
  return state;
}
