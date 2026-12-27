import { inventorySummary, recipePreview, taipeiDate, datePlus } from './operations.js';
import { EXPIRY_WINDOW_DAYS, isDishPublished } from './leftovers-domain.js';

const format = value => Number(Number(value).toFixed(6)).toLocaleString('zh-TW', { maximumFractionDigits: 6 });
const REFERENCE_GUIDES = Object.freeze({
  'chicken-rice': {
    name: '香煎雞肉飯', ingredientIds: ['rice', 'chicken', 'oil'],
    steps: ['先依備料清單秤量白米、雞肉與食用油；把生肉與其他材料分開處理。', '白米依餐廳既有的米水比例與炊飯方法煮好，鬆飯後備用。', '雞肉表面擦乾，整理成厚度相近的大小，使用配方中的食用油煎製。', '先讓雞肉表面均勻上色，再依餐廳作業規範完成烹調與中心熟度確認。', '將米飯與雞肉裝盤，依店內既有調味規範少量逐次試味、調整後出餐。'],
    focus: '肉的厚度一致、表面少水分，更容易得到均勻的上色；上色後仍須確認中心熟度。',
  },
  'tomato-rice': {
    name: '番茄炒蛋飯', ingredientIds: ['rice', 'egg', 'tomato', 'oil'],
    steps: ['依備料清單秤量白米、番茄與食用油，核對雞蛋數量；番茄洗淨切塊、蛋液打勻。', '白米依餐廳既有的米水比例與炊飯方法煮好，鬆飯後備用。', '依配方分配食用油，先將蛋液炒至店內規範要求的熟度後盛出。', '同鍋炒番茄，依餐廳配方處理到預期口感，再加入已炒好的蛋輕拌。', '依店內既有調味規範試味，少量逐次調整，確認熟度與口感後搭配米飯裝盤。'],
    focus: '雞蛋與番茄分開處理再混合，方便控制兩種材料的口感；不要擅自加入配方外的調味料。',
  },
  'chicken-toast': {
    name: '雞肉蛋吐司', ingredientIds: ['chicken', 'egg', 'bread', 'oil'],
    steps: ['依備料清單秤量雞肉與食用油，核對雞蛋與吐司數量；生肉與吐司分開處理。', '雞肉整理成厚度相近的大小，表面擦乾；依配方使用食用油煎製。', '依餐廳作業規範完成雞肉的烹調與中心熟度確認，再用乾淨器具處理熟肉。', '雞蛋依餐廳既有方式烹調並確認熟度，吐司烘熱至店內標準。', '組合雞肉、雞蛋與吐司；核對每份用量，依店內既有調味規範試味、調整後出餐。'],
    focus: '組合前完成肉與蛋的熟度確認，組合時平均分配材料，讓每份口感與份量一致。',
  },
});

export function splitRecipeInstructions(description = '') {
  return description.split(/\r?\n|[。；;]+/).map(line => line.trim().replace(/^(?:步驟\s*)?\d+[.、．)）:]\s*/, '')).filter(Boolean);
}
export function rankRecipesForIngredients(state, ingredientIds) {
  const selected = new Set(ingredientIds), known = new Map(state.ingredients.map(item => [item.id, item]));
  return (state.menu || []).filter(dish => isDishPublished(dish)).map(dish => {
    const ids = Object.keys(dish.recipe), core = ids.filter(id => known.get(id)?.category !== 'seasoning');
    const matches = ids.filter(id => selected.has(id)), missing = ids.filter(id => !selected.has(id));
    const coreMatches = core.filter(id => selected.has(id)).length;
    return { dish, matches, missing, score: core.length ? coreMatches / core.length : matches.length / Math.max(ids.length, 1) };
  }).filter(item => !selected.size || item.matches.length).sort((a, b) => b.score - a.score || b.matches.length - a.matches.length || a.missing.length - b.missing.length || a.dish.name.localeCompare(b.dish.name, 'zh-TW'));
}

// Stock is already reduced when an order is accepted. Read remaining lots as-is;
// subtracting active order allocations again would count the same reservation twice.
export function buildKitchenPlan(state, { servings = 1, priority = 'available', ingredientIds = [] } = {}, now = Date.now()) {
  if (!Number.isSafeInteger(servings) || servings < 1 || servings > 100) throw new Error('規劃份數請填 1～100 的整數。');
  if (!['available', 'expiry', 'selected'].includes(priority)) throw new Error('請選擇有效的排序方式。');
  const today = taipeiDate(now), nearExpiryThrough = datePlus(today, EXPIRY_WINDOW_DAYS);
  const inventory = inventorySummary(state, now), stock = new Map(inventory.map(item => [item.id, item]));
  const selected = new Set([...ingredientIds].filter(id => stock.has(id)));
  const recipes = (state.menu || []).filter(dish => isDishPublished(dish, now)).map(dish => {
    try {
      const preview = recipePreview(state, { menuId: dish.id, servings }, now);
      const requirements = preview.requirements.map(item => ({ ...item, nearExpiry: stock.get(item.ingredientId).nearExpiry, nextExpiry: stock.get(item.ingredientId).nextExpiry }));
      // Use the same rounded-quantity preview as stock deduction. Binary search also
      // honours the existing 1,000-serving / single-item quantity limits.
      let low = 0, high = 1000;
      while (low < high) {
        const candidate = Math.ceil((low + high) / 2);
        let feasible = false;
        try { feasible = recipePreview(state, { menuId: dish.id, servings: candidate }, now).sufficient; } catch {}
        if (feasible) low = candidate; else high = candidate - 1;
      }
      const matches = requirements.filter(item => selected.has(item.ingredientId)).map(item => item.ingredientId);
      const core = requirements.filter(item => item.category !== 'seasoning');
      const matchScore = core.length ? core.filter(item => selected.has(item.ingredientId)).length / core.length : matches.length / requirements.length;
      const nearExpiryIngredients = requirements.filter(item => item.nearExpiry > 0);
      const earliestExpiry = nearExpiryIngredients.map(item => item.nextExpiry).sort()[0] || null;
      return { dish, requirements, sufficient: preview.sufficient, maxServings: low, maxServingsCapped: low === 1000, shortages: requirements.filter(item => item.shortage > 0), nearExpiryIngredients, earliestExpiry, matches, matchScore, issue: '' };
    } catch (failure) {
      return { dish, requirements: [], sufficient: false, maxServings: 0, maxServingsCapped: false, shortages: [], nearExpiryIngredients: [], earliestExpiry: null, matches: [], matchScore: 0, issue: failure.message || '配方資料不完整，請先修正。' };
    }
  });
  const byExpiry = (a, b) => (a.earliestExpiry || '9999-99-99').localeCompare(b.earliestExpiry || '9999-99-99') || b.nearExpiryIngredients.length - a.nearExpiryIngredients.length;
  recipes.sort((a, b) => {
    // Actionable recipes always lead. A selected ingredient or imminent expiry
    // cannot hide an unavailable seasoning or another missing ingredient.
    const feasible = Number(b.sufficient) - Number(a.sufficient);
    if (feasible) return feasible;
    if (a.issue || b.issue) { const issue = Number(Boolean(a.issue)) - Number(Boolean(b.issue)); if (issue) return issue; }
    if (priority === 'selected' && selected.size) {
      const match = b.matchScore - a.matchScore || b.matches.length - a.matches.length;
      if (match) return match;
    }
    if (priority === 'expiry') { const expiry = byExpiry(a, b); if (expiry) return expiry; }
    const capacity = b.maxServings - a.maxServings;
    if (priority === 'available' && capacity) return capacity;
    return byExpiry(a, b) || capacity || a.dish.name.localeCompare(b.dish.name, 'zh-TW');
  });
  return { today, nearExpiryThrough, servings, priority, inventory, recipes, selectedCount: selected.size, feasibleRecipeCount: recipes.filter(item => item.sufficient).length, shortageRecipeCount: recipes.filter(item => !item.sufficient && !item.issue).length, nearExpiryIngredients: inventory.filter(item => item.nearExpiry > 0), expiredIngredients: inventory.filter(item => item.expired > 0) };
}

export function buildCookingGuide(state, menuId, servings, now = Date.now()) {
  const dish = state.menu.find(item => item.id === menuId);
  const preview = recipePreview(state, { menuId, servings }, now);
  const description = dish.description || '';
  const names = new Set(state.ingredients.map(item => item.name));
  const onlyIngredientList = description && description.split(/[、,，]/).every(name => names.has(name.trim()));
  const savedSteps = onlyIngredientList ? [] : splitRecipeInstructions(description), reference = REFERENCE_GUIDES[dish.id];
  const keys = Object.keys(dish.recipe).sort();
  const canUseReference = reference && reference.name === dish.name && JSON.stringify(keys) === JSON.stringify([...reference.ingredientIds].sort());
  const stepsSource = savedSteps.length ? 'saved' : canUseReference ? 'reference' : 'missing';
  const steps = savedSteps.length ? savedSteps : canUseReference ? reference.steps : [];
  return { ...preview, steps, stepsSource, learningFocus: canUseReference ? reference.focus : '', recipeFingerprint: JSON.stringify([dish.id, dish.recipe, dish.baseServings, dish.description]) };
}

export function initializeChefAssistant({ $, esc, getState, auth, ready }) {
  const root = $('chef-assistant-root');
  let visible = false, activeUser = null, selectedRecipe = '';
  let confirmed = new Map(), checklist = new Set(), guideKey = '', ingredientKey = '', servings = 1, priority = 'available', plan = null;
  const allowed = () => ['admin', 'chef'].includes(auth.getUser()?.role);
  root.innerHTML = `
    <div class="chef-heading"><div><p class="chef-kicker">廚房工作台</p><h2>先看今天能做什麼，再照配方備餐</h2><p class="field-note">以現有庫存、最後可用日與標準配方安排備料，讓每一次出餐有依據。</p></div><span class="chef-private-badge">規劃與勾選不扣庫存</span></div>
    <div class="chef-plan-toolbar"><label for="chef-servings">這次規劃份數<input type="number" id="chef-servings" min="1" max="100" step="1" value="1"></label><label for="chef-priority">餐點排序<select id="chef-priority"><option value="available">可做餐點：優先可做較多份</option><option value="expiry">優先使用即期材料</option><option value="selected">依已備食材匹配</option></select></label><p>先填目標份數，選一道餐點，核對備料與作法。</p></div>
    <p id="chef-plan-error" class="form-error" role="alert" hidden></p>
    <div id="chef-plan-stats" class="chef-plan-stats" aria-live="polite"></div>
    <div class="chef-grid">
      <section class="chef-card chef-planning-card" aria-labelledby="chef-match-title">
        <div class="chef-card-heading"><span class="chef-stage">1</span><h3 id="chef-match-title">選擇今天的餐點</h3></div>
        <p class="field-note" id="chef-plan-summary"></p>
        <div id="chef-recipe-matches" class="chef-recipe-matches"></div>
        <details class="chef-rule-explanation"><summary>這份規劃怎麼算？</summary><p>使用正式配方與批次庫存計算，每道餐點都先確認食材和調味料足以完成指定份數。可用量採訂單預扣後的批次餘額，排除過期及無有效日期批次；即期是台北今天至 2 天後（含最後可用日）。</p><p>最多可做份數按同一套配方換算規則逐項檢查，上限 1,000 份。各餐點共用庫存，份數不能相加。這是規則計算，不是 AI 生成；實際製作仍須核對材料狀況與作業規範。</p></details>
      </section>
      <section class="chef-card chef-guide-card" aria-labelledby="chef-guide-title">
        <div class="chef-card-heading"><span class="chef-stage">2</span><h3 id="chef-guide-title">照清單備料與烹調</h3></div>
        <div id="chef-cooking-guide"><div class="chef-guide-empty"><span aria-hidden="true">✓</span><h4>選一道餐點，開始準備</h4><p class="field-note">可查看換算用量、缺料明細、即期批次提醒與逐步作法。</p></div></div>
      </section>
      <section class="chef-card chef-materials-card" aria-labelledby="chef-manual-title">
        <div class="chef-manual-heading"><div><h3 id="chef-manual-title">可選：確認手邊已備材料</h3><p class="field-note">勾選材料後，選「依已備食材匹配」找餐點。勾選只表示已人工核對，不會新增庫存或確認重量。</p></div><button type="button" id="chef-clear-materials" class="button button-secondary">清除選材</button></div>
        <div class="chef-manual-list" id="chef-manual-list"></div>
        <p class="chef-selection-summary" id="chef-selection-summary" aria-live="polite"></p>
      </section>
    </div>`;
  function refreshControls() {
    $('chef-servings').disabled = !ready() || !allowed();
    $('chef-priority').disabled = !ready() || !allowed();
  }
  function renderMaterials() {
    const ingredients = plan?.inventory || inventorySummary(getState()), key = JSON.stringify(ingredients.map(item => [item.id, item.name, item.unit, item.category, item.available, item.nearExpiry]));
    for (const id of confirmed.keys()) if (!ingredients.some(item => item.id === id)) confirmed.delete(id);
    if (key !== ingredientKey) {
      ingredientKey = key;
      $('chef-manual-list').innerHTML = ingredients.length ? ingredients.map(item => `<label class="chef-material-option"><input type="checkbox" data-chef-ingredient="${esc(item.id)}"><span>${esc(item.name)}<small>${item.category === 'seasoning' ? '調味料' : '食材'} · 可用 ${format(item.available)} ${esc(item.unit)}${item.nearExpiry ? ` · 即期 ${format(item.nearExpiry)} ${esc(item.unit)}` : ''}</small></span><span data-chef-source="${esc(item.id)}" class="chef-material-source"></span></label>`).join('') : '<p class="field-note">請先由倉管新增食材。</p>';
    }
    root.querySelectorAll('[data-chef-ingredient]').forEach(input => { input.checked = confirmed.has(input.dataset.chefIngredient); input.disabled = !ready(); });
    root.querySelectorAll('[data-chef-source]').forEach(span => { span.textContent = confirmed.get(span.dataset.chefSource) || ''; });
    $('chef-selection-summary').textContent = confirmed.size ? `已確認 ${confirmed.size} 種材料 · ${ingredients.filter(item => confirmed.has(item.id)).map(item => item.name).join('、')}` : '尚未勾選材料。庫存規劃仍可使用，所有供應中的配方都會顯示。';
  }
  function renderMatches() {
    const state = getState(), matches = plan?.recipes || [];
    if (selectedRecipe && !state.menu.some(item => item.id === selectedRecipe && isDishPublished(item))) { selectedRecipe = ''; checklist.clear(); }
    $('chef-plan-summary').textContent = plan ? `${plan.today} · 目標 ${servings} 份。先列能完成目標的餐點；${priority === 'expiry' ? '再依即期材料最早日期排序。' : priority === 'selected' ? confirmed.size ? '再依已勾選主要食材的符合程度排序。' : '尚未選材，暫依即期材料與可做份數排序。' : '再依最多可做份數排序。'}` : '請先填寫有效的規劃份數。';
    $('chef-recipe-matches').innerHTML = matches.length ? matches.map(item => {
      const { dish, sufficient, shortages, nearExpiryIngredients, issue, maxServings, maxServingsCapped, matches: matched, matchScore } = item;
      const note = issue ? `<small class="chef-choice-shortage">需要修正：${esc(issue)}</small>` : shortages.length ? `<small class="chef-choice-shortage">目標 ${servings} 份缺料：${shortages.map(req => `${esc(req.name)} ${format(req.shortage)} ${esc(req.unit)}`).join('、')}</small>` : '<small>食材與調味料的庫存可完成本次目標。</small>';
      return `<button type="button" class="chef-recipe-choice${selectedRecipe === dish.id ? ' selected' : ''}" data-chef-recipe="${esc(dish.id)}" aria-pressed="${selectedRecipe === dish.id}"${issue ? ' disabled' : ''}><span class="chef-choice-heading"><strong>${esc(dish.name)}</strong><span class="chef-choice-tag${sufficient ? ' is-feasible' : ''}">${issue ? '配方待修正' : sufficient ? `可做 ${servings} 份` : '本次缺料'}</span></span>${issue ? '' : `<span class="chef-choice-capacity">${maxServingsCapped ? '可做份數達系統上限' : '單獨製作最多可做'} <b>${format(maxServings)}</b> 份</span>`}${note}${nearExpiryIngredients.length ? `<small class="chef-choice-expiry">即期材料：${nearExpiryIngredients.map(req => `${esc(req.name)} ${format(req.nearExpiry)} ${esc(req.unit)}（${esc(req.nextExpiry)} 起到期）`).join('、')}</small>` : ''}${priority === 'selected' && confirmed.size ? `<small>已確認 ${matched.length}/${item.requirements.length} 項 · 主要食材符合 ${Math.round(matchScore * 100)}%</small>` : ''}${issue ? '' : `<small class="chef-choice-action">${selectedRecipe === dish.id ? '已選擇 · 在備料區查看清單' : '查看換算用量與步驟 →'}</small>`}</button>`;
    }).join('') : `<p class="field-note">${plan ? '尚無供應中的配方，請先在配方管理儲存一道菜。' : '修正規劃份數後即可查看餐點。'}</p>`;
  }
  function renderStats() {
    const holder = $('chef-plan-stats');
    if (!plan) { holder.innerHTML = ''; return; }
    holder.innerHTML = `<div class="chef-stat"><span>能完成 ${servings} 份的餐點</span><strong>${plan.feasibleRecipeCount}<small>道</small></strong><p>逐道檢查，不能將份數相加</p></div><div class="chef-stat chef-stat-expiry"><span>2 天內到期的材料</span><strong>${plan.nearExpiryIngredients.length}<small>種</small></strong><p>${esc(plan.today)} ～ ${esc(plan.nearExpiryThrough)}</p></div><div class="chef-stat"><span>本次目標缺料餐點</span><strong>${plan.shortageRecipeCount}<small>道</small></strong><p>選餐後可查看各項缺量</p></div>`;
  }
  function renderGuide() {
    const holder = $('chef-cooking-guide');
    if (!selectedRecipe) { holder.innerHTML = '<div class="chef-guide-empty"><span aria-hidden="true">✓</span><h4>選一道餐點，開始準備</h4><p class="field-note">可查看換算用量、缺料明細、即期批次提醒與逐步作法。</p></div>'; return; }
    if (!Number.isSafeInteger(servings) || servings < 1 || servings > 100) { holder.innerHTML = '<p class="form-error">規劃份數請填 1～100 的整數。</p>'; return; }
    try {
      const guide = buildCookingGuide(getState(), selectedRecipe, servings), recipePlan = plan?.recipes.find(item => item.dish.id === selectedRecipe), key = JSON.stringify([guide.recipeFingerprint, servings]);
      if (key !== guideKey) { checklist.clear(); guideKey = key; }
      const task = (id, content) => `<label class="chef-check-row"><input type="checkbox" data-chef-check="${esc(id)}"${checklist.has(id) ? ' checked' : ''}><span>${content}</span></label>`;
      const prep = guide.requirements.map(item => {
        const ingredient = recipePlan?.requirements.find(req => req.ingredientId === item.ingredientId);
        return task('prep-' + item.ingredientId, `<strong>${esc(item.name)} · ${format(item.required)} ${esc(item.unit)}</strong><small>可用 ${format(item.available)} ${esc(item.unit)}${item.shortage ? ` · 尚缺 ${format(item.shortage)} ${esc(item.unit)}` : ' · 用量足夠'}${confirmed.has(item.ingredientId) ? ' · 手邊材料已核對' : ' · 請核對手邊材料'}</small>${ingredient?.nearExpiry ? `<small class="chef-prep-expiry">優先取最早到期批次（${esc(ingredient.nextExpiry)}）；即期可用 ${format(ingredient.nearExpiry)} ${esc(item.unit)}。</small>` : ''}`);
      });
      const steps = guide.steps.map((step, index) => task('step-' + index, `<strong>第 ${index + 1} 步</strong><small>${esc(step)}</small>`));
      const total = prep.length + steps.length, complete = [...checklist].filter(id => id.startsWith('prep-') || id.startsWith('step-')).length;
      const prepDone = guide.requirements.filter(item => checklist.has('prep-' + item.ingredientId)).length, stepsDone = guide.steps.filter((_, index) => checklist.has('step-' + index)).length;
      const shortages = guide.requirements.filter(item => item.shortage).map(item => `${esc(item.name)} ${format(item.shortage)} ${esc(item.unit)}`).join('、');
      holder.innerHTML = `<div class="chef-guide-intro"><h4>${esc(guide.name)} · ${format(servings)} 份</h4><p class="field-note">依 ${format(guide.baseServings)} 份的標準配方換算；請用秤、量杯與餐廳作業規範確認實際用量。</p></div><div class="chef-guide-progress" role="status" aria-live="polite"><strong>已完成 ${complete}/${total} 項${total && complete === total && steps.length ? ' · 本次清單完成' : ''}</strong><span>備料 ${prepDone}/${prep.length} · 烹調 ${stepsDone}/${steps.length}</span><progress value="${complete}" max="${Math.max(total, 1)}" aria-label="備料與烹調完成進度">${complete}/${total}</progress></div>${!guide.sufficient ? `<p class="chef-warning"><strong>先處理缺料：${shortages}</strong><br>庫存目前不足 ${servings} 份。${recipePlan ? `現有餘量最多可單獨做 ${format(recipePlan.maxServings)} 份；可調整上方份數或請倉管補貨。` : '請調整份數或請倉管補貨。'}</p>` : ''}<h4 class="chef-subheading">備料清單 <span>${prepDone}/${prep.length}</span></h4>${prep.join('')}<h4 class="chef-subheading">${guide.stepsSource === 'reference' ? '新手參考流程' : '配方作法'} <span>${stepsDone}/${steps.length}</span></h4>${guide.stepsSource === 'reference' ? '<p class="chef-warning">以下為這道預設菜餚的新手參考流程，請主廚核對。尚未寫入正式配方，請依餐廳作業規範確認。</p>' : ''}${steps.length ? steps.join('') : '<p class="chef-warning">這道菜尚未填寫作法。請先在配方管理補齊烹調步驟，再用此清單練習。</p>'}${guide.learningFocus ? `<div class="chef-taste-note"><strong>學習重點</strong><p>${esc(guide.learningFocus)}</p></div>` : ''}<div class="chef-taste-note"><strong>出餐前核對</strong><p>先核對份量、作法與餐廳標準，再確認熟度、擺盤及試味。清單完成表示已勾選操作，不代表已通過食品安全或味道驗證。</p></div><button type="button" id="chef-reset-checklist" class="button button-secondary">重設本次勾選</button><p class="field-note">本頁規劃與勾選不會預扣、領料或更新訂單，離開後清除。資料更新後請再次核對庫存與批次；已勾選的操作進度仍保留。實際領料在「配方管理」操作；訂單已預扣的材料勿重複領料。</p>`;
    } catch (failure) { holder.innerHTML = `<p class="form-error">${esc(failure.message)}</p>`; }
  }
  function render() {
    const user = auth.getUser();
    if (!allowed()) { if (activeUser) destroy(); return; }
    if (activeUser && activeUser !== user.id) destroy();
    activeUser = user.id; if (!visible) return;
    try {
      plan = buildKitchenPlan(getState(), { servings, priority, ingredientIds: confirmed.keys() });
      $('chef-plan-error').hidden = true; $('chef-plan-error').textContent = '';
    } catch (failure) {
      plan = null; $('chef-plan-error').hidden = false; $('chef-plan-error').textContent = failure.message;
    }
    renderStats(); renderMaterials(); renderMatches(); renderGuide(); refreshControls();
  }
  function destroy() {
    visible = false; confirmed.clear(); checklist.clear(); selectedRecipe = ''; guideKey = ''; ingredientKey = ''; activeUser = null; plan = null;
    servings = 1; priority = 'available'; $('chef-servings').value = '1'; $('chef-priority').value = 'available'; $('chef-manual-list').innerHTML = ''; $('chef-recipe-matches').innerHTML = ''; $('chef-cooking-guide').innerHTML = ''; $('chef-plan-stats').innerHTML = '';
    refreshControls();
  }
  function onPageChange(active) {
    if (!active || !allowed()) { destroy(); return; }
    if (visible) { render(); return; }
    visible = true; render();
  }
  $('chef-clear-materials').addEventListener('click', () => { confirmed.clear(); render(); });
  $('chef-servings').addEventListener('input', event => { servings = Number(event.target.value); render(); });
  $('chef-priority').addEventListener('change', event => { priority = event.target.value; render(); });
  root.addEventListener('change', event => {
    const target = event.target;
    if (target.dataset.chefIngredient) {
      if (target.checked) confirmed.set(target.dataset.chefIngredient, '手動確認'); else confirmed.delete(target.dataset.chefIngredient);
      render();
    }
    if (target.dataset.chefCheck) {
      const id = target.dataset.chefCheck;
      if (target.checked) checklist.add(id); else checklist.delete(id);
      renderGuide(); [...root.querySelectorAll('[data-chef-check]')].find(input => input.dataset.chefCheck === id)?.focus();
    }
  });
  root.addEventListener('click', event => {
    const button = event.target.closest('button'); if (!button || !allowed() || !ready()) return;
    if (button.dataset.chefRecipe) {
      selectedRecipe = button.dataset.chefRecipe; render();
      if (window.matchMedia('(max-width: 720px)').matches) $('chef-guide-title').scrollIntoView({ block: 'start' });
    }
    if (button.id === 'chef-reset-checklist') { checklist.clear(); renderGuide(); }
  });
  return { render, onPageChange, destroy };
}


