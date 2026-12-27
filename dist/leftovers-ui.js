import { taipeiDate, datePlus } from './operations.js';
import { nearExpiryIngredients, EXPIRY_WINDOW_DAYS } from './leftovers-domain.js';

const format = value => Number(Number(value || 0).toFixed(6)).toLocaleString('zh-TW', { maximumFractionDigits: 6 });
const safeLink = value => { try { const url = new URL(value); return ['https:', 'http:'].includes(url.protocol) ? url.href : null; } catch { return null; } };
const categoryName = value => value === 'drink' ? '飲料' : value === 'food' ? '食物' : '尚未分類';

export function initializeLeftovers({ $, esc, getState, transact, auth, toast, ready, openDraft }) {
  const root = $('leftovers-root');
  let selected = new Set(), terms = new Map(), busy = false, generation = 0, result = null, materialKey = '', settingsKey = '', settingsDirty = false;
  const allowed = () => ['admin', 'chef'].includes(auth.getUser()?.role);
  root.innerHTML = `<div class="section-heading"><div><h2>從即期材料，開發下一道料理。</h2><p>人工選材，透過 MCP 查找真實料理來源。新料理先作員工餐試吃，由全員評價，再由管理員討論核准為常態菜單。</p></div><span class="tag tag-pending">不預扣食材</span></div>
    <div class="leftover-workspace"><form id="leftover-search-form" class="capture-panel"><h3>1. 選擇即期食材</h3><p id="leftover-date-range" class="field-note"></p><div id="leftover-materials" class="leftover-materials"></div><p id="leftover-selection" class="field-note" role="status"></p><details class="leftover-keyword-tools"><summary>調整料理搜尋名稱（需要時）</summary><p class="field-note">來源以英文材料名稱搜尋。若食材無法對應，可填英文名稱；這不會更改庫存名稱或單位。</p><div id="leftover-search-terms"></div></details><h3>2. 查找料理</h3><div class="form-grid"><div><label for="leftover-kind">料理分類</label><select id="leftover-kind"><option value="all">食物與飲料</option><option value="food">食物</option><option value="drink">飲料</option></select></div><div><label for="leftover-servings">草稿基準份數</label><input id="leftover-servings" type="number" min="1" max="100" step="1" value="1" required></div></div><p class="field-note">至少使用一項選材；草稿試算會核對現有庫存。搜尋與生成都不扣料，也不保留庫存。</p><div class="leftover-actions"><button id="leftover-search" type="submit" class="button button-primary">查找來源與料理草稿</button><button id="leftover-manual" type="button" class="button button-secondary">自行建立內部料理</button></div><p id="leftover-error" class="form-error" role="alert" hidden></p></form>
    <section class="leftover-results" aria-labelledby="leftover-results-heading"><h3 id="leftover-results-heading">3. 查看來源與草稿</h3><p id="leftover-result-notice" class="field-note" role="status" aria-live="polite">先選取材料。沒有查得來源或沒有 AI 連線時，會如實顯示，也可自行建立配方。</p><div id="leftover-suggestions"></div><div id="leftover-sources"></div></section></div>
    <details class="enterprise-disclosure leftover-business-panel" id="leftover-business-panel"><summary><span>營業日設定</span><small>設定公休日與今日餐點切換時間</small></summary><div class="enterprise-disclosure-body"><div class="section-heading"><div><h2>營業日與今日餐點的切換</h2><p>到下一個營業日起點，今日限定餐點自動下架並封存，配方與訂單保留。公休不會延長材料效期。</p></div></div><form id="business-settings-form"><fieldset><legend>每週營業日（台北時間）</legend><div class="business-weekdays">${['日', '一', '二', '三', '四', '五', '六'].map((day, index) => `<label class="check-label"><input type="checkbox" data-business-weekday="${index}" checked>週${day}</label>`).join('')}</div></fieldset><label for="business-rollover">每日切換時間</label><input id="business-rollover" type="time" value="00:00" required><p id="business-settings-summary" class="field-note"></p><p id="business-settings-error" class="form-error" role="alert" hidden></p><button id="business-save" type="submit" class="button button-secondary">儲存營業日設定</button></form></div></details>`;

  function showError(text = '') { $('leftover-error').textContent = text; $('leftover-error').hidden = !text; }
  function invalidate() { generation++; result = null; $('leftover-suggestions').innerHTML = ''; $('leftover-sources').innerHTML = ''; $('leftover-result-notice').textContent = '選材或搜尋條件已變更，請重新查找。'; }
  function sourceLinks(sources = []) {
    return sources.map(source => { const url = safeLink(source.url); return url ? `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(source.title || '料理來源')} ↗</a>` : `<span>${esc(source.title || '來源連結無法核對')}</span>`; }).join(' · ');
  }
  function renderResults() {
    if (!result) return;
    $('leftover-result-notice').textContent = result.notice || '來源資料供核對；草稿尚未上架，請轉入員工餐開發並核對。';
    const suggestions = result.suggestions || [], sources = result.sources || [];
    $('leftover-suggestions').innerHTML = suggestions.length ? `<h4>AI 整理／改編草稿 · 尚待店家核定</h4>${suggestions.map((dish, index) => `<article class="capture-panel leftover-result-card"><div class="section-heading"><h4>${esc(dish.name)}</h4><span class="tag tag-pending">${categoryName(dish.category)} · 待核定</span></div><p>${esc(dish.promotionText || '')}</p><p class="field-note">依草稿試算，單獨製作可做 ${format(dish.capacity)} 份；不代表保留材料，各道份數不能相加。</p><p class="field-note">使用已選材料：${(dish.selectedIngredientIds || []).map(id => esc(getState().ingredients.find(item => item.id === id)?.name || id)).join('、')}</p><details><summary>核對材料、作法與改動</summary><ul>${(dish.recipe || []).map(item => { const ingredient = getState().ingredients.find(i => i.id === item.ingredientId); return `<li>${esc(ingredient?.name || item.ingredientId)} ${format(item.quantity)} ${esc(ingredient?.unit || '')}</li>`; }).join('')}</ul><p class="leftover-instructions">${esc(dish.instructions || '')}</p><p>來源：${sourceLinks(dish.sources)}</p>${(dish.changes || []).map(change => `<p class="field-note">改編／假設：${esc(change)}</p>`).join('')}</details><button type="button" class="button button-primary" data-leftover-suggestion="${index}">轉入員工餐開發</button></article>`).join('')}` : '';
    const status = result.ai?.status;
    const aiNotice = status === 'not_configured' ? 'AI 尚未設定。下方是查得的來源資料，尚未整理成可製作草稿。' : status === 'failed' ? `AI 草稿未完成：${result.ai?.error || '目前無法連線。'} 來源仍可供手動核對。` : status === 'no_sources' ? '沒有查得符合選材的來源，未進行 AI 生成。' : suggestions.length ? '' : '沒有符合庫存核對條件的草稿。來源仍可供手動核對。';
    $('leftover-sources').innerHTML = `<p class="field-note">${esc(aiNotice)}</p>${sources.length ? `<h4>真實料理來源 · 用量與庫存尚待人工核對</h4>${sources.map((source, index) => `<article class="capture-panel leftover-result-card"><h4>${esc(source.title)}</h4><p>${categoryName(source.category)} · ${esc(source.provider || '料理來源')}</p><p>${sourceLinks([source])}</p><p class="field-note">來源基準份數${source.sourceServings == null ? '未提供，不能直接換算為店內配方。' : `：${format(source.sourceServings)} 份，仍須核對。`}</p><details><summary>查看原始材料、作法與待核對事項</summary><ul>${(source.ingredients || []).map(item => `<li>${esc(item.name)} · ${esc(item.measure || '用量未提供')}</li>`).join('')}</ul><p class="leftover-instructions">${esc(source.instructions || '來源未提供作法。')}</p>${(source.mappingIssues || []).map(issue => `<p class="form-error">${esc(issue)}</p>`).join('')}</details><button type="button" class="button button-secondary" data-leftover-source="${index}">以來源建立手動核對草稿</button></article>`).join('')}` : '<div class="empty-panel"><p>本次沒有可列出的料理來源。保留選材，可調整搜尋名稱重試，或自行建立內部料理。</p></div>'}`;
  }

  function render() {
    if (!allowed()) return;
    const now = Date.now(), today = taipeiDate(now), through = datePlus(today, EXPIRY_WINDOW_DAYS), materials = nearExpiryIngredients(getState(), now);
    $('leftover-date-range').textContent = `${today} ～ ${through} 到期，且仍有可用剩餘量的材料。以台北自然日期計算。`;
    const key = JSON.stringify(materials.map(item => [item.id, item.name, item.unit, item.available, item.nearExpiry, item.lots]));
    if (key !== materialKey) {
      materialKey = key;
      $('leftover-materials').innerHTML = materials.length ? materials.map(item => `<label class="leftover-material"><input type="checkbox" data-leftover-ingredient="${esc(item.id)}"><span><strong>${esc(item.name)}</strong><small>即期 ${format(item.nearExpiry)} ${esc(item.unit)} · 全部有效庫存 ${format(item.available)} ${esc(item.unit)}</small><small>${(item.lots || []).filter(lot => lot.quantity > 0 && lot.expiresAt >= today && lot.expiresAt <= through).map(lot => `${esc(lot.expiresAt)} 到期：${format(lot.quantity)} ${esc(item.unit)}`).join('；')}</small></span></label>`).join('') : '<p class="field-note">目前沒有今天至三天後到期的可用材料。庫存與固定菜單可繼續照原流程使用。</p>';
    }
    root.querySelectorAll('[data-leftover-ingredient]').forEach(input => { input.checked = selected.has(input.dataset.leftoverIngredient); input.disabled = busy || !ready(); });
    const chosen = materials.filter(item => selected.has(item.id));
    $('leftover-selection').textContent = chosen.length ? `已選 ${chosen.length} 項：${chosen.map(item => item.name).join('、')}${chosen.length !== selected.size ? '。部分原選材已沒有即期可用量，請重新核對。' : ''}` : selected.size ? '原選材已沒有即期可用量，請更新或重新選取。' : '可勾選一項或多項材料，每次查找最多 8 項。';
    const selectedKey = JSON.stringify(chosen.map(item => [item.id, item.name]));
    if ($('leftover-search-terms').dataset.key !== selectedKey) {
      $('leftover-search-terms').dataset.key = selectedKey;
      $('leftover-search-terms').innerHTML = chosen.map(item => `<label class="leftover-term">${esc(item.name)}<input type="text" data-leftover-term="${esc(item.id)}" value="${esc(terms.get(item.id) || '')}" maxlength="60" placeholder="選填，例如 tomato"></label>`).join('') || '<p class="field-note">選材後可調整搜尋名稱。</p>';
    }
    $('leftover-search').disabled = busy || !ready() || !chosen.length || chosen.length !== selected.size;
    $('leftover-manual').disabled = busy || !ready() || !chosen.length || chosen.length !== selected.size;
    $('leftover-search').textContent = busy ? '正在查找來源與草稿…' : '查找來源與料理草稿';
    $('leftover-kind').disabled = busy || !ready(); $('leftover-servings').disabled = busy || !ready();
    root.querySelectorAll('[data-leftover-term]').forEach(input => { input.disabled = busy || !ready(); });
    const settings = getState().businessSettings || { weekdays: [0, 1, 2, 3, 4, 5, 6], rolloverTime: '00:00' };
    const nextSettingsKey = JSON.stringify(settings);
    if (!settingsDirty && settingsKey !== nextSettingsKey) {
      settingsKey = nextSettingsKey;
      root.querySelectorAll('[data-business-weekday]').forEach(input => { input.checked = settings.weekdays.includes(Number(input.dataset.businessWeekday)); });
      $('business-rollover').value = settings.rolloverTime;
    }
    const admin = auth.getUser()?.role === 'admin';
    root.querySelectorAll('[data-business-weekday]').forEach(input => { input.disabled = !admin || !ready(); });
    $('business-rollover').disabled = !admin || !ready(); $('business-save').hidden = !admin; $('business-save').disabled = !ready();
    $('business-settings-summary').textContent = `目前：${settings.weekdays.map(day => `週${'日一二三四五六'[day]}`).join('、')}，${settings.rolloverTime} 切換。${admin ? '設定只影響此後發布的限定餐點；已發布餐點保留原截止時間。' : '需要調整時，請由管理員設定。'}`;
  }

  $('leftover-search-form').addEventListener('submit', async event => {
    event.preventDefault(); if ($('leftover-search').disabled || !allowed()) return;
    const requestGeneration = ++generation, userId = auth.getUser()?.id;
    result = null; $('leftover-suggestions').innerHTML = ''; $('leftover-sources').innerHTML = '';
    busy = true; showError(); render(); $('leftover-result-notice').textContent = '正在查找料理來源；取得資料後才會核對草稿。';
    try {
      const response = await auth.post('/api/leftovers/search', { ingredientIds: [...selected], kind: $('leftover-kind').value, servings: Number($('leftover-servings').value), searchTerms: [...terms].filter(([id, term]) => selected.has(id) && term.trim()).map(([ingredientId, term]) => ({ ingredientId, term: term.trim() })) });
      if (requestGeneration !== generation || userId !== auth.getUser()?.id) return;
      result = response; renderResults();
    } catch (failure) {
      if (requestGeneration === generation && userId === auth.getUser()?.id) { showError(failure.message || '來源搜尋暫時無法完成。選材已保留，可重試或手動建立配方。'); $('leftover-result-notice').textContent = '本次搜尋未完成，選材保留。尚未產生或發布員工餐。'; }
    } finally { if (requestGeneration === generation) { busy = false; render(); } }
  });
  $('leftover-manual').addEventListener('click', async () => { if (!allowed() || $('leftover-manual').disabled) return; await openDraft({ category: $('leftover-kind').value === 'all' ? null : $('leftover-kind').value, baseServings: Number($('leftover-servings').value), recipe: {}, leftover: { ingredientIds: [...selected], sources: [], changes: [] }, sourceReferences: [], origin: 'manual', notice: '這是自行建立的內部料理草稿，沒有 AI 生成或查得來源。請核對所有材料、單位、份數與作法，保存後先製作員工餐試吃。' }); });
  root.addEventListener('change', event => {
    if (event.target.dataset.leftoverIngredient) { if (event.target.checked) { if (selected.size >= 8) { event.target.checked = false; toast('每次查找最多選取 8 項即期材料。'); return; } selected.add(event.target.dataset.leftoverIngredient); } else selected.delete(event.target.dataset.leftoverIngredient); invalidate(); render(); }
    if (['leftover-kind', 'leftover-servings'].includes(event.target.id)) invalidate();
  });
  root.addEventListener('input', event => { if (event.target.dataset.leftoverTerm) { terms.set(event.target.dataset.leftoverTerm, event.target.value); invalidate(); } });
  root.addEventListener('click', async event => {
    const button = event.target.closest('button'); if (!button || !allowed() || !ready() || busy || !result) return;
    if (button.dataset.leftoverSuggestion !== undefined) {
      const dish = result.suggestions?.[Number(button.dataset.leftoverSuggestion)]; if (!dish) return;
      await openDraft({ name: String(dish.name || '').slice(0, 60), category: dish.category, baseServings: dish.baseServings, recipe: Object.fromEntries((dish.recipe || []).map(item => [item.ingredientId, item.quantity])), description: String(dish.instructions || '').slice(0, 2000), promotionText: dish.promotionText, leftover: { ingredientIds: result.selectedIngredientIds || [...selected], sources: (dish.sources || []).slice(0, 6).map(source => ({ title: String(source.title || '').slice(0, 160), url: source.url })), changes: (dish.changes || []).slice(0, 12).map(change => String(change).slice(0, 300)) }, sourceReferences: dish.originalSource ? [dish.originalSource] : [], origin: 'ai', notice: '這份 AI 整理／改編草稿尚未發布。試算依草稿用量與目前庫存，請核對後先作員工餐試吃。' });
    }
    if (button.dataset.leftoverSource !== undefined) {
      const source = result.sources?.[Number(button.dataset.leftoverSource)]; if (!source) return;
      const recipe = {};
      for (const item of source.ingredients || []) if (item.ingredientId && Number.isFinite(item.quantity) && item.quantity > 0 && getState().ingredients.some(i => i.id === item.ingredientId && i.unit === item.unit)) recipe[item.ingredientId] = (recipe[item.ingredientId] || 0) + item.quantity;
      await openDraft({ name: String(source.title || '').slice(0, 60), category: source.category, baseServings: source.sourceServings || 1, recipe, description: String(source.instructions || '').slice(0, 2000), leftover: { ingredientIds: result.selectedIngredientIds || [...selected], sources: [{ title: String(source.title || '').slice(0, 160), url: source.url }], changes: ['手動核對來源；來源基準份數、材料對應與用量由店家確認。', ...(source.mappingIssues || []).slice(0, 9).map(issue => `來源原有待核對事項：${String(issue)}`.slice(0, 300)), `原材料：${(source.ingredients || []).map(item => `${item.name} ${item.measure || '用量未提供'}`).join('；')}`.slice(0, 300)] }, sourceReferences: [source], origin: 'source', notice: `這是來源參考轉入的手動核對草稿，沒有經 AI 整理，也尚未證明材料齊全或份數可換算。請核對原始材料，補齊店內用量、基準份數與完整作法，再製作員工餐試吃。${String(source.instructions || '').length > 2000 ? ' 來源作法超過編輯上限，已節錄前 2,000 字；請對照來源完整作法，整理為完整的店內步驟後再核定。' : ''}` });
    }
  });
  $('business-settings-form').addEventListener('input', () => { settingsDirty = true; });
  $('business-settings-form').addEventListener('submit', async event => {
    event.preventDefault(); if (auth.getUser()?.role !== 'admin' || !ready()) return;
    $('business-settings-error').hidden = true;
    try {
      const weekdays = [...root.querySelectorAll('[data-business-weekday]:checked')].map(input => Number(input.dataset.businessWeekday));
      if (!weekdays.length) throw new Error('至少選擇一個每週營業日。');
      await transact({ type: 'setBusinessSettings', data: { weekdays, rolloverTime: $('business-rollover').value } });
      settingsDirty = false; render(); toast('營業日與切換時間已儲存');
    } catch (failure) { $('business-settings-error').textContent = failure.message; $('business-settings-error').hidden = false; }
  });
  function clear() { generation++; busy = false; selected.clear(); terms.clear(); result = null; materialKey = ''; settingsKey = ''; settingsDirty = false; $('leftover-business-panel').open = false; $('leftover-search-form').reset(); $('business-settings-form').reset(); $('leftover-search-terms').dataset.key = ''; $('leftover-search-terms').innerHTML = ''; $('leftover-materials').innerHTML = ''; $('leftover-suggestions').innerHTML = ''; $('leftover-sources').innerHTML = ''; $('leftover-result-notice').textContent = '先選取材料，查找來源或自行建立配方。'; showError(); $('business-settings-error').hidden = true; }
  return { render, clear };
}
