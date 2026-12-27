import test from 'node:test';
import assert from 'node:assert/strict';
import { createRestaurantState, executeAction } from '../dist/operations.js';
import { publicMenu } from '../src/customer.js';
import { getStaffNotifications, isStaffMealAction, recipeFingerprint, staffMealPreview, staffMealStats } from '../dist/staff-meals-domain.js';
import { readActiveStaffRoster } from '../src/staff-meals.js';

const now = Date.parse('2026-10-15T04:00:00Z');
const admin = { id: 'admin-1', name: '管理員', role: 'admin', active: true }, chef = { id: 'chef-1', name: '廚師', role: 'chef', active: true }, warehouse = { id: 'warehouse-1', name: '倉管', role: 'warehouse', active: true }, waiter = { id: 'waiter-1', name: '服務員', role: 'waiter', active: true };
const roster = [admin, chef, warehouse, waiter];
const seed = () => createRestaurantState(now);
const act = (state, type, data, user = chef, at = now, members = roster) => executeAction(state, { type, data }, user?.name || '未登入', at, { user, roster: members });
const developmentData = updates => ({ id: 'dev-01', expectedRevision: 0, name: '番茄員工餐', category: 'food', baseServings: 2, recipe: { tomato: 100, oil: 2 }, description: '番茄炒熟後裝盤。', ingredientIds: ['tomato'], sources: [{ title: '番茄料理參考', url: 'https://www.themealdb.com/meal.php?c=123' }], changes: ['人工核對材料及比例。'], ...updates });
const developed = (state = seed(), updates = {}, user = chef, at = now) => act(state, 'saveStaffMealDevelopment', developmentData(updates), user, at);
const prepared = (state = developed(), updates = {}, user = chef, at = now) => act(state, 'prepareStaffMeal', { id: 'round-01', developmentId: 'dev-01', servings: 2, note: '午餐試吃', ...updates }, user, at);
const opened = (state = prepared(), members = roster) => act(state, 'openStaffMealRatings', { roundId: 'round-01' }, chef, now + 100, members);
const rated = (state = opened(), updates = {}, user = waiter) => act(state, 'rateStaffMeal', { roundId: 'round-01', reply: 'rated', stars: 4, comment: '希望少一點油。', ...updates }, user, now + 200);
const closed = (state = rated()) => act(state, 'closeStaffMealRatings', { roundId: 'round-01' }, chef, now + 300);
const approved = (state = closed(), updates = {}, user = admin) => act(state, 'decideStaffMeal', { roundId: 'round-01', decision: 'approve', reason: '參考本輪評價，核定此試吃版本。', price: 95, promotionText: '番茄風味料理。', ...updates }, user, now + 400);

test('員工餐動作具有明確範圍，不攔截原普通菜單操作', () => {
  for (const type of ['saveStaffMealDevelopment', 'prepareStaffMeal', 'openStaffMealRatings', 'rateStaffMeal', 'closeStaffMealRatings', 'decideStaffMeal', 'markStaffNotificationRead']) assert.equal(isStaffMealAction(type), true);
  assert.equal(isStaffMealAction('saveRecipe'), false); assert.equal(isStaffMealAction('consumeRecipe'), false);
});

test('保存內部開發配方不扣庫存、不改既有菜單、不向顧客公開', () => {
  const before = seed(), state = developed(before), development = state.staffMealDevelopments[0];
  assert.deepEqual(state.lots, before.lots); assert.deepEqual(state.menu, before.menu); assert.deepEqual(publicMenu(state, now), publicMenu(before, now));
  assert.equal(development.revision, 1); assert.equal(development.createdBy.id, chef.id); assert.equal(development.updatedBy.id, chef.id);
  assert.deepEqual(development.recipe, { tomato: 100, oil: 2 }); assert.equal(before.staffMealDevelopments.length, 0);
});

test('首次開發包含今天至三天後，排除四天後、過期、無效或零量批次', () => {
  for (const expiresAt of ['2026-10-15', '2026-10-18']) {
    const state = seed(); state.lots = [{ id: 'test-lot', ingredientId: 'tomato', quantity: 100, expiresAt, receivedAt: now }];
    assert.equal(developed(state).staffMealDevelopments.length, 1);
  }
  for (const [expiresAt, quantity] of [['2026-10-19', 100], ['2026-10-14', 100], ['2026-02-31', 100], ['2026-10-16', 0]]) {
    const state = seed(); state.lots = [{ id: 'test-lot', ingredientId: 'tomato', quantity, expiresAt, receivedAt: now }];
    assert.throws(() => developed(state), /即期食材/); assert.equal(state.staffMealDevelopments.length, 0);
  }
});

test('來源原作法、材料、待核對事項與改編記錄保存並凍結到每輪', () => {
  const source = { id: 'meal-123', title: 'Original tomato dish', url: 'https://www.themealdb.com/meal.php?c=123', provider: 'TheMealDB', category: 'food', instructions: 'Original instructions before adaptation.', ingredients: [{ name: 'tomatoes', measure: '100 g', ingredientId: 'tomato', quantity: 100, unit: 'g' }], mappingIssues: ['基準份數未提供。'], sourceServings: null };
  let state = developed(seed(), { sourceReferences: [source] }); state = prepared(state);
  assert.equal(state.staffMealRounds[0].recipeSnapshot.sourceReferences[0].instructions, source.instructions);
  assert.deepEqual(state.staffMealRounds[0].recipeSnapshot.sourceReferences[0].ingredients, source.ingredients);
  assert.deepEqual(state.staffMealRounds[0].recipeSnapshot.changes, ['人工核對材料及比例。']);
  const updated = act(state, 'saveStaffMealDevelopment', developmentData({ expectedRevision: 1, description: '改用烤製。', sourceReferences: [] }));
  assert.equal(updated.staffMealRounds[0].recipeSnapshot.description, '番茄炒熟後裝盤。'); assert.equal(updated.staffMealRounds[0].recipeSnapshot.sourceReferences.length, 1);
});

test('保存開發有版本衝突保護，原建立與相同編輯重播不覆寫較新版本', () => {
  let state = developed(), original = structuredClone(state);
  state = developed(state); assert.deepEqual(state, original);
  state = act(state, 'saveStaffMealDevelopment', developmentData({ expectedRevision: 1, name: '新版名稱' }));
  assert.equal(state.staffMealDevelopments[0].revision, 2);
  const latest = structuredClone(state);
  state = developed(state); assert.deepEqual(state, latest);
  state = act(state, 'saveStaffMealDevelopment', developmentData({ expectedRevision: 1, name: '新版名稱' })); assert.deepEqual(state, latest);
  assert.throws(() => act(state, 'saveStaffMealDevelopment', developmentData({ expectedRevision: 1, name: '另一位編輯' }), admin), /最新版本/);
  assert.throws(() => developed(state, { name: '變更原建立內容' }), /同一開發識別/);
});

test('開發配方拒絕未對應材料、無效用量、缺作法、錯分類及不安全來源', () => {
  for (const update of [{ recipe: { missing: 1 } }, { recipe: { tomato: 0 } }, { recipe: { tomato: -1 } }, { recipe: [] }, { baseServings: 0 }, { description: '' }, { category: 'all' }, { ingredientIds: ['chicken'] }, { sources: [{ title: '來源', url: 'javascript:alert(1)' }] }, { sources: [{ title: '來源', url: 'https://user:password@example.com/' }] }]) {
    const state = seed(), before = structuredClone(state); assert.throws(() => developed(state, update)); assert.deepEqual(state, before);
  }
});

test('實際用量預覽依有效剩餘庫存與基準份數換算，不含過期量且不扣料', () => {
  const state = developed(), before = structuredClone(state), preview = staffMealPreview(state, { developmentId: 'dev-01', servings: 3, overrides: { oil: 1.25 } }, now);
  assert.equal(preview.sufficient, true); assert.equal(preview.servings, 3);
  assert.equal(preview.requirements.find(item => item.ingredientId === 'tomato').required, 150);
  assert.equal(preview.requirements.find(item => item.ingredientId === 'oil').required, 1.25);
  assert.deepEqual(state, before);
  for (const overrides of [{ tomato: 0, oil: 0 }, { tomato: 0 }, { rice: 1 }, { oil: -1 }, { oil: NaN }, [], { oil: 1000001 }]) assert.throws(() => staffMealPreview(state, { developmentId: 'dev-01', servings: 2, overrides }, now));
});

test('員工餐由較早到期批次扣料一次，完整保存標準與實際快照、用途與人員', () => {
  const state = developed(); state.lots.push({ id: 'tomato-today', ingredientId: 'tomato', quantity: 30, expiresAt: '2026-10-15', receivedAt: now });
  const next = prepared(state, { overrides: { tomato: 50, oil: 0 } }), round = next.staffMealRounds[0];
  assert.deepEqual(round.allocations.map(item => [item.lotId, item.quantity]), [['tomato-today', 30], ['tomato-01', 20]]);
  assert.equal(round.status, 'preparing'); assert.equal(round.preparedBy.id, chef.id); assert.equal(round.note, '午餐試吃');
  assert.deepEqual(round.recipeSnapshot.recipe, { tomato: 50 }); assert.equal(round.recipeSnapshot.baseServings, 2);
  assert.deepEqual(round.standardRecipeSnapshot.recipe, { tomato: 100, oil: 2 }); assert.deepEqual(next.staffMealDevelopments[0].recipe, { tomato: 100, oil: 2 });
  assert.notEqual(round.fingerprint, round.developmentFingerprint); assert.equal(next.recipeConsumptions[0].staffMealRoundId, round.id);
  assert.deepEqual(next.recipeConsumptions[0].recipeSnapshot, round.recipeSnapshot); assert.ok(next.stockHistory.every(item => item.action === '員工餐領料' && item.recipeConsumptionId === 'round-01'));
});

test('相同員工餐 ID 及內容重播不重扣，異內容、異人員或既有領料 ID 衝突拒絕', () => {
  const state = prepared(), before = structuredClone(state), repeated = prepared(state);
  assert.deepEqual(repeated, before); assert.equal(repeated.staffMealRounds.length, 1); assert.equal(repeated.recipeConsumptions.length, 1);
  assert.throws(() => prepared(state, { servings: 3 }), /同一員工餐識別/); assert.throws(() => prepared(state, {}, admin), /同一員工餐識別/);
  const conflict = developed(); conflict.recipeConsumptions.push({ id: 'round-01', name: '其他試作領料' }); assert.throws(() => prepared(conflict), /其他領料/);
});

test('不足庫存整筆拒絕，不留下部分扣料、員工餐或領料記錄', () => {
  const state = developed(), before = structuredClone(state);
  assert.throws(() => prepared(state, { overrides: { tomato: 10, oil: 101 } }), /食材不足/); assert.deepEqual(state, before);
  assert.throws(() => prepared(state, { servings: 100 }), /食材不足/); assert.deepEqual(state, before);
});

test('配方指紋忽略菜名售價文案及等比例份數，保留極小用量差與作法改變', () => {
  const dish = { name: 'A', price: 10, promotionText: '文案', baseServings: 2, recipe: { tomato: 100, oil: 2 }, description: '炒熟。\r\n裝盤。' };
  const fingerprint = recipeFingerprint(dish);
  assert.equal(recipeFingerprint({ ...dish, name: 'B', price: 50, promotionText: '新版文案', baseServings: 4, recipe: { oil: 4, tomato: 200 }, description: '炒熟。\n裝盤。' }), fingerprint);
  assert.notEqual(recipeFingerprint({ ...dish, recipe: { tomato: 100.000001, oil: 2 } }), fingerprint);
  assert.notEqual(recipeFingerprint({ ...dish, description: '烤熟後裝盤。' }), fingerprint);
  assert.notEqual(recipeFingerprint({ ...dish, recipe: { tomato: 100 } }), fingerprint);
});

test('開放保存可信員工名單，重播不補入後來新增帳號，姓名依開放時固定', () => {
  const state = opened(), round = state.staffMealRounds[0]; assert.equal(round.roster.length, 4); assert.equal(round.openedBy.id, chef.id);
  const newcomer = { id: 'newcomer', name: '新同事', role: 'waiter' }, repeated = act(state, 'openStaffMealRatings', { roundId: round.id }, admin, now + 500, [...roster, newcomer]);
  assert.deepEqual(repeated.staffMealRounds[0].roster, round.roster);
  assert.throws(() => rated(state, {}, newcomer), /員工名單/);
  const renamed = rated(state, { userId: warehouse.id, name: '偽造他人姓名' }, { ...waiter, name: '新名字' });
  assert.equal(renamed.staffMealRounds[0].ratings[0].userId, waiter.id); assert.equal(renamed.staffMealRounds[0].ratings[0].name, waiter.name);
});

test('開放前無法回覆，名單缺失或重複不能開放', () => {
  const state = prepared(); assert.throws(() => rated(state), /尚未開放/);
  assert.throws(() => act(state, 'openStaffMealRatings', { roundId: 'round-01' }, chef, now, []), /員工名單/);
  assert.throws(() => act(state, 'openStaffMealRatings', { roundId: 'round-01' }, chef, now, [chef, chef]), /識別重複/);
});

test('四角色均可具名回覆，只修改自己的單一名額，沒吃到不計均分', () => {
  let state = opened(); for (const [index, user] of roster.entries()) state = rated(state, { stars: index + 1, comment: user.name }, user);
  assert.equal(state.staffMealRounds[0].ratings.length, 4); assert.deepEqual(staffMealStats(state.staffMealRounds[0]), { total: 4, rated: 4, notEaten: 0, unanswered: 0, average: 2.5, distribution: { 1: 1, 2: 1, 3: 1, 4: 1, 5: 0 } });
  state = rated(state, { reply: 'not-eaten', stars: undefined, comment: '' }, waiter); assert.equal(state.staffMealRounds[0].ratings.length, 4);
  assert.deepEqual(staffMealStats(state.staffMealRounds[0]), { total: 4, rated: 3, notEaten: 1, unanswered: 0, average: 2, distribution: { 1: 1, 2: 1, 3: 1, 4: 0, 5: 0 } });
  state = rated(state, { stars: 5, comment: '<script>alert(1)</script>' }, waiter); assert.equal(state.staffMealRounds[0].ratings.length, 4); assert.equal(state.staffMealRounds[0].ratings.find(item => item.userId === waiter.id).comment, '<script>alert(1)</script>');
});

test('無評分時均分為 null，未回覆與沒吃到分開，無效星數或過長評論拒絕', () => {
  const state = opened(); assert.deepEqual(staffMealStats(state.staffMealRounds[0]), { total: 4, rated: 0, notEaten: 0, unanswered: 4, average: null, distribution: { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 } });
  const noMeal = rated(state, { reply: 'not-eaten', stars: undefined }); assert.equal(staffMealStats(noMeal.staffMealRounds[0]).average, null); assert.equal(staffMealStats(noMeal.staffMealRounds[0]).unanswered, 3);
  for (const stars of [0, 6, 2.5, '4', NaN]) assert.throws(() => rated(state, { stars }), /整數星/);
  assert.throws(() => rated(state, { reply: 'not-eaten', stars: 4 }), /不填星數/); assert.throws(() => rated(state, { comment: '字'.repeat(1001) }), /評論/);
});

test('廚師或管理員可手動結束，未答者保留，結束後各員工不能改回覆', () => {
  const state = closed(); assert.equal(state.staffMealRounds[0].status, 'closed'); assert.equal(staffMealStats(state.staffMealRounds[0]).unanswered, 3);
  for (const user of roster) assert.throws(() => rated(state, {}, user), /已結束/);
  assert.deepEqual(act(state, 'closeStaffMealRatings', { roundId: 'round-01' }, admin), state);
  assert.equal(act(opened(), 'closeStaffMealRatings', { roundId: 'round-01' }, admin).staffMealRounds[0].status, 'closed');
});

test('角色限制涵蓋開發、領料、開放、結束與上架，停用或未登入不能操作', () => {
  for (const user of [warehouse, waiter]) {
    assert.throws(() => developed(seed(), {}, user), /權限/); assert.throws(() => prepared(developed(), {}, user), /權限/);
    assert.throws(() => act(prepared(), 'openStaffMealRatings', { roundId: 'round-01' }, user), /權限/);
    assert.throws(() => act(opened(), 'closeStaffMealRatings', { roundId: 'round-01' }, user), /權限/);
  }
  for (const user of [chef, warehouse, waiter]) assert.throws(() => approved(closed(), {}, user), /權限/);
  for (const user of [null, { ...chef, active: false }, { ...chef, active: 0 }, { ...chef, role: 'member' }]) assert.throws(() => developed(seed(), {}, user), /權限/);
});

test('上架需已結束且至少一人實際給星，沒有星也能記錄不採用或需修改', () => {
  assert.throws(() => approved(rated()), /先手動結束/);
  const noStars = closed(opened()); assert.throws(() => approved(noStars), /至少需要一位/);
  for (const decision of ['reject', 'revise']) {
    const state = act(noStars, 'decideStaffMeal', { roundId: 'round-01', decision, reason: '目前尚無試吃評分，先保留改良。' }, admin);
    assert.equal(state.staffMealRounds[0].decision.decision, decision); assert.equal(state.menu.length, 3);
  }
});

test('核准用本輪實際試吃配方建立常態菜單，來源與員工評價不公開', () => {
  const state = approved(closed(rated(opened(prepared(developed(), { overrides: { tomato: 50, oil: 0 } }))))), dish = state.menu.at(-1), round = state.staffMealRounds[0];
  assert.deepEqual(dish.recipe, { tomato: 50 }); assert.equal(dish.baseServings, 2); assert.equal(dish.leftover, undefined); assert.equal(dish.staffMeal.roundId, round.id);
  assert.equal(recipeFingerprint(dish), round.fingerprint); assert.equal(round.decision.menuId, dish.id); assert.equal(round.decision.by.id, admin.id);
  const visible = publicMenu(state, now + 2 * 86400000).find(item => item.id === dish.id); assert.ok(visible); assert.equal(visible.price, 95);
  for (const key of ['ratings', 'staffMeal', 'sources', 'sourceReferences', 'recipe', 'recipeSnapshot', 'roster', 'descriptionInternal']) assert.equal(Object.hasOwn(visible, key), false);
});

test('不讓覆寫餐次借標準配方的評價上架，改料比例或作法須再試一輪', () => {
  const state = closed(rated(opened(prepared(developed(), { overrides: { tomato: 50, oil: 0 } }))));
  assert.throws(() => approved(state, { recipe: { tomato: 100, oil: 2 }, baseServings: 2 }), /實際試吃版本不同/);
  assert.throws(() => approved(state, { description: '改成烤製。' }), /實際試吃版本不同/);
  const changed = act(state, 'saveStaffMealDevelopment', developmentData({ expectedRevision: 1, recipe: { tomato: 60, oil: 2 } }));
  assert.throws(() => approved(changed), /開發配方已實質變更/);
});

test('純名稱改動與等比例份數不誤擋上架，已上架菜的實質變更沿用版本防護', () => {
  let state = closed(), development = state.staffMealDevelopments[0];
  state = act(state, 'saveStaffMealDevelopment', developmentData({ expectedRevision: development.revision, name: '新版菜名', baseServings: 4, recipe: { tomato: 200, oil: 4 } }));
  state = approved(state, { name: '顧客菜名', baseServings: 4, recipe: { tomato: 200, oil: 4 }, price: 100, promotionText: '核定文案' });
  const dish = state.menu.at(-1); assert.equal(dish.name, '顧客菜名');
  const renamed = act(state, 'saveRecipe', { ...dish, name: '再次改名', price: 110, promotionText: '再次核定文案' }); assert.equal(renamed.menu.at(-1).staffMeal.roundId, 'round-01');
  assert.throws(() => act(state, 'saveRecipe', { ...dish, recipe: { tomato: 180, oil: 4 } }), /試吃|員工餐|重新/);
});

test('同決定重播不重複建立菜單，異內容或決定不能覆寫歷史', () => {
  const state = approved(), before = structuredClone(state), repeated = approved(state);
  assert.deepEqual(repeated, before); assert.equal(repeated.menu.length, 4);
  assert.throws(() => approved(state, { price: 120 }), /不能覆寫/);
  assert.throws(() => act(state, 'decideStaffMeal', { roundId: 'round-01', decision: 'reject', reason: '改變原決定' }, admin), /不能覆寫/);
});

test('通知涵蓋台北今日至三天、不同角色入口與單批去重，跨午夜更新有效門檻', () => {
  const state = seed(); state.lots.push({ id: 'fourth-day', ingredientId: 'tomato', quantity: 10, expiresAt: '2026-10-19', receivedAt: now });
  for (const user of [admin, chef, warehouse]) {
    const list = getStaffNotifications(state, user, now); assert.equal(list.filter(item => item.type === 'near-expiry').length, 3); assert.equal(new Set(list.map(item => item.id)).size, list.length);
    assert.ok(list.every(item => item.page === (user.role === 'warehouse' ? 'inventory' : 'leftovers')));
  }
  assert.deepEqual(getStaffNotifications(state, waiter, now), []);
  assert.equal(getStaffNotifications(state, chef, Date.parse('2026-10-15T15:59:00Z')).some(item => item.lotId === 'fourth-day'), false);
  assert.equal(getStaffNotifications(state, chef, Date.parse('2026-10-15T16:00:00Z')).some(item => item.lotId === 'fourth-day'), true);
});

test('評價通知給本輪四角色名單，讀取狀態獨立且刷新/重讀不增加通知', () => {
  const state = opened(), id = getStaffNotifications(state, waiter, now + 200)[0].id;
  for (const user of roster) assert.ok(getStaffNotifications(state, user, now).some(item => item.roundId === 'round-01'));
  const read = act(state, 'markStaffNotificationRead', { notificationId: id, userId: chef.id }, waiter);
  assert.equal(getStaffNotifications(read, waiter, now).find(item => item.id === id).read, true); assert.equal(getStaffNotifications(read, chef, now).find(item => item.id === id).read, false);
  assert.deepEqual(act(read, 'markStaffNotificationRead', { notificationId: id }, waiter), read); assert.equal(read.staffNotificationReads.length, 1);
  assert.throws(() => act(read, 'markStaffNotificationRead', { notificationId: 'expiry-chicken-01-2026-10-16' }, waiter), /不屬於/);
  assert.deepEqual(getStaffNotifications(read, { id: 'later', name: '新員工', role: 'waiter' }, now), []);
});

test('可信名單讀取僅回傳啟用員工 id/name/role，不外傳使用者名稱、帳密或session', async () => {
  let queried;
  const db = { prepare(sql) { queried = sql; return { bind() { return { async first() { return { users: JSON.stringify([{ id: 'active', username: 'private-user', name: '員工', role: 'chef', active: 1, password_hash: 'not-exported' }, { id: 'inactive', username: 'inactive-user', name: '停用員工', role: 'waiter', active: 0 }]) }; } }; } }; } };
  assert.deepEqual(await readActiveStaffRoster(db), [{ id: 'active', name: '員工', role: 'chef' }]);
  assert.match(queried, /json_group_array/); assert.doesNotMatch(queried, /password|session/);
});
