import { staffMealPreview, staffMealStats, getStaffNotifications, recipeFingerprint } from './staff-meals-domain.js';

const format = value => Number(Number(value || 0).toFixed(6)).toLocaleString('zh-TW', { maximumFractionDigits: 6 });
const dateTime = value => Number.isFinite(value) ? new Intl.DateTimeFormat('zh-TW', { timeZone: 'Asia/Taipei', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).format(value) : '尚未記錄';
const categoryName = value => value === 'drink' ? '飲料' : value === 'food' ? '食物' : '待選分類';
const statusNames = { preparing: '已領料・待開放評價', open: '評價開放中', closed: '評價已結束' };
const decisionNames = { approve: '已核准常態上架', reject: '暫不上架', revise: '修改後再試吃' };
const safeLink = value => { try { const url = new URL(value); return ['https:', 'http:'].includes(url.protocol) ? url.href : null; } catch { return null; } };

export function initializeStaffMeals({ $, esc, getState, transact, auth, toast, confirm, ready, setPage }) {
  const root = $('staff-meals-root');
  let selectedId = null, editorId = crypto.randomUUID(), editorRevision = 0, loadedFingerprint = null, editorDirty = false, editorConflict = false, saving = false, ingredientKey = '', editorMetadata = {}, prepareKey = '', prepareId = crypto.randomUUID(), generation = 0;
  const ratingDrafts = new Map(), decisionDrafts = new Map(), roundErrors = new Map();
  const canCook = () => ['admin', 'chef'].includes(auth.getUser()?.role);
  const isAdmin = () => auth.getUser()?.role === 'admin';
  const developments = () => getState().staffMealDevelopments || [];
  const rounds = () => getState().staffMealRounds || [];
  const selected = () => developments().find(item => item.id === selectedId);
  root.innerHTML = `<div class="section-heading staff-meal-heading"><div><h2>先一起吃，再決定上架。</h2><p>即期料理先做成員工餐，每次製作各有一輪評價。星數供討論參考，由管理員決定是否成為常態菜單。</p></div><button id="staff-meal-start" type="button" class="button button-secondary">從即期食材開發</button></div>
    <p id="staff-meal-error" class="form-error" role="alert" hidden></p>
    <div class="staff-meal-workspace"><aside class="staff-meal-sidebar"><h3>料理開發與試吃</h3><div id="staff-meal-development-list" class="staff-meal-development-list"></div></aside><div class="staff-meal-content">
    <details id="staff-meal-development-panel" class="enterprise-disclosure" hidden><summary><span>內部配方與修改</span><small>核對材料、份數、作法與料理來源</small></summary><div class="enterprise-disclosure-body"><form id="staff-meal-development-form" class="capture-panel staff-meal-editor" hidden><div class="section-heading"><div><h3 id="staff-meal-editor-title">內部料理草稿</h3><p id="staff-meal-editor-note" class="field-note">保存後可製作員工餐，尚未出現在顧客菜單。</p></div><span id="staff-meal-unsaved" class="tag tag-pending" hidden>尚未儲存</span></div>
    <div class="form-grid"><div><label for="staff-meal-name">料理名稱</label><input id="staff-meal-name" maxlength="60" required></div><div><label for="staff-meal-category">料理分類</label><select id="staff-meal-category" required><option value="">請選擇</option><option value="food">食物</option><option value="drink">飲料</option></select></div><div><label for="staff-meal-base-servings">這份配方可做幾份？</label><input id="staff-meal-base-servings" type="number" min="0.000001" max="1000" step="0.000001" value="1" required></div></div>
    <h4>食材與調味料用量</h4><p class="field-note">填寫上方基準份數的總用量。配方、材料與作法都會留在當次試吃紀錄；實質改動後須重新試吃。</p><div id="staff-meal-ingredients" class="recipe-ingredients"></div>
    <label for="staff-meal-description">完整製作方式與注意事項</label><textarea id="staff-meal-description" maxlength="2000" rows="4" required></textarea>
    <details id="staff-meal-source-details"><summary>原選即期材料、料理來源與改編事項</summary><div id="staff-meal-source-content"></div></details>
    <p id="staff-meal-development-error" class="form-error" role="alert" hidden></p><div class="editor-actions"><button id="staff-meal-save" type="submit" class="button button-primary">保存內部配方</button><button id="staff-meal-discard" type="button" class="button button-secondary" hidden>還原已保存配方</button></div></form></div></details>
    <section id="staff-meal-readonly" class="capture-panel" hidden></section>
    <details id="staff-meal-prepare-panel" class="enterprise-disclosure" hidden><summary><span>製作一輪員工餐</span><small>確認實際領用量，扣料後再開放評價</small></summary><div class="enterprise-disclosure-body"><form id="staff-meal-prepare-form"><h3 id="staff-meal-prepare-title">確認實際領用</h3><label for="staff-meal-prepare-servings">這次製作份數</label><input id="staff-meal-prepare-servings" type="number" min="0.000001" max="1000" step="0.000001" value="1" required><p class="field-note">可調整這次實際用量。製作方式需變更時，先修改並保存上方配方，再建立新的一輪。</p><div id="staff-meal-prepare-ingredients" class="recipe-ingredients"></div><label for="staff-meal-prepare-note">製作用途／備註</label><input id="staff-meal-prepare-note" maxlength="200" placeholder="例如：午間員工餐，試吃改良版"><div id="staff-meal-prepare-preview" class="order-preview" aria-live="polite"></div><p id="staff-meal-prepare-error" class="form-error" role="alert" hidden></p><button id="staff-meal-prepare-submit" type="submit" class="button button-primary">確認領用並製作員工餐</button></form></div></details>
    <section class="staff-meal-rounds-section"><h3 id="staff-meal-rounds-heading">試吃與評價紀錄</h3><div id="staff-meal-rounds" class="staff-meal-rounds"></div></section></div></div>`;

  function showError(id, message = '') { $(id).textContent = message; $(id).hidden = !message; }
  function setDirty(value) { editorDirty = value; $('staff-meal-unsaved').hidden = !value; }
  function quantities(prefix) { return Object.fromEntries([...root.querySelectorAll(`[data-${prefix}-ingredient]`)].map(input => [input.dataset[prefix === 'staff-meal' ? 'staffMealIngredient' : 'staffMealPrepareIngredient'], Number(input.value || 0)])); }
  function sourceHtml(value) {
    const names = (value.ingredientIds || []).map(id => getState().ingredients.find(item => item.id === id)?.name || id);
    const links = (value.sources || []).map(source => { const url = safeLink(source.url); return url ? `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(source.title || '料理來源')} ↗</a>` : `<span>${esc(source.title || '來源連結待核對')}</span>`; });
    return `<p class="field-note">原選即期材料：${names.map(esc).join('、') || '尚未選材'}</p>${links.length ? `<p class="staff-meal-source-links">來源：${links.join(' · ')}</p>` : '<p class="field-note">這份草稿沒有查得來源，屬於自行建立的配方。</p>'}${(value.changes || []).map(change => `<p class="field-note">改編／核對：${esc(change)}</p>`).join('')}${(value.sourceReferences || []).map(source => `<details><summary>原始來源內容：${esc(source.title || '料理參考')}</summary><ul>${(source.ingredients || []).map(item => `<li>${esc(item.name || item.ingredientId || '')} · ${esc(item.measure || '')}</li>`).join('')}</ul><p class="staff-meal-instructions">${esc(source.instructions || '')}</p>${(source.mappingIssues || []).map(issue => `<p class="field-note">原來源待核對：${esc(issue)}</p>`).join('')}</details>`).join('')}`;
  }
  function renderIngredientFields(recipe = {}) {
    const ingredients = getState().ingredients || [];
    ingredientKey = JSON.stringify(ingredients.map(item => [item.id, item.name, item.unit]));
    $('staff-meal-ingredients').innerHTML = ingredients.length ? ingredients.map(item => `<div class="recipe-ingredient-row"><label for="staff-meal-quantity-${esc(item.id)}"><strong>${esc(item.name)}</strong><span>${item.category === 'seasoning' ? '調味料' : '食材'} · ${esc(item.unit)}</span></label><input id="staff-meal-quantity-${esc(item.id)}" data-staff-meal-ingredient="${esc(item.id)}" type="number" min="0" max="1000000" step="0.000001" value="${esc(recipe[item.id] || 0)}" aria-label="${esc(item.name)} 員工餐配方用量"><span class="quantity-unit">${esc(item.unit)}</span></div>`).join('') : '<p class="field-note">請先由倉管建立食材與調味料。</p>';
  }
  function loadDevelopment(value = null) {
    selectedId = value?.id || null; editorId = value?.id || crypto.randomUUID(); editorRevision = value?.revision || 0;
    loadedFingerprint = value?.id ? JSON.stringify(value) : null; editorConflict = false;
    editorMetadata = { ingredientIds: value?.ingredientIds || value?.leftover?.ingredientIds || [], sources: value?.sources || value?.leftover?.sources || [], changes: value?.changes || value?.leftover?.changes || [], sourceReferences: value?.sourceReferences || (value?.originalSource ? [value.originalSource] : []), origin: value?.origin || 'manual' };
    $('staff-meal-name').value = value?.name || '';
    $('staff-meal-category').value = ['food', 'drink'].includes(value?.category) ? value.category : '';
    $('staff-meal-base-servings').value = value?.baseServings || 1;
    $('staff-meal-description').value = value?.description || '';
    $('staff-meal-editor-title').textContent = value?.id ? '編輯內部料理配方' : '確認內部料理草稿';
    $('staff-meal-editor-note').textContent = value?.notice || '保存後可製作員工餐，尚未出現在顧客菜單。材料、份量比例或作法改動後，須重新試吃才可上架。';
    $('staff-meal-discard').hidden = !value?.id;
    $('staff-meal-development-panel').open = !value?.id;
    $('staff-meal-source-content').innerHTML = sourceHtml(editorMetadata);
    $('staff-meal-source-details').open = false;
    renderIngredientFields(value?.recipe || {}); setDirty(false); showError('staff-meal-development-error'); prepareKey = ''; prepareId = crypto.randomUUID();
    $('staff-meal-prepare-servings').value = value?.baseServings || 1; $('staff-meal-prepare-note').value = '';
    $('staff-meal-prepare-panel').open = false;
  }
  async function allowDiscard() { return !editorDirty || await confirm('放棄尚未保存的員工餐配方？', '目前修改與匯入草稿尚未保存。放棄後會載入所選的已保存配方。'); }
  function selectedStatus(value) {
    const latest = rounds().filter(round => round.developmentId === value.id).sort((a, b) => b.preparedAt - a.preparedAt)[0];
    return latest?.decision ? decisionNames[latest.decision.decision] : latest ? statusNames[latest.status] : '內部配方・待製作';
  }
  function renderDevelopmentList() {
    $('staff-meal-development-list').innerHTML = developments().length ? [...developments()].sort((a, b) => b.updatedAt - a.updatedAt).map(value => `<button type="button" class="staff-meal-development${value.id === selectedId ? ' selected' : ''}" data-staff-meal-development="${esc(value.id)}"${value.id === selectedId ? ' aria-current="true"' : ''}><strong>${esc(value.name)}</strong><span>${categoryName(value.category)} · 配方 ${format(value.baseServings)} 份</span><small>${esc(selectedStatus(value))}</small></button>`).join('') : '<p class="field-note">尚無員工餐。廚師可從「剩食大作戰」選材，建立內部料理草稿。</p>';
  }
  function buildPreparationFields() {
    const value = selected(); if (!value) return;
    const servings = Number($('staff-meal-prepare-servings').value), recipe = value.recipe || {};
    prepareKey = JSON.stringify([value.id, value.revision, recipe, value.baseServings, servings]);
    $('staff-meal-prepare-title').textContent = `${value.name} · 確認實際領用`;
    $('staff-meal-prepare-ingredients').innerHTML = Object.entries(recipe).map(([id, quantity]) => {
      const item = getState().ingredients.find(ingredient => ingredient.id === id);
      const total = Number((quantity * servings / value.baseServings).toFixed(6));
      return `<div class="recipe-ingredient-row"><label for="staff-meal-prepare-quantity-${esc(id)}"><strong>${esc(item?.name || id)}</strong><span>標準 ${format(total)} ${esc(item?.unit || '')}</span></label><input id="staff-meal-prepare-quantity-${esc(id)}" data-staff-meal-prepare-ingredient="${esc(id)}" type="number" min="0" max="1000000" step="0.000001" value="${esc(total)}" aria-label="${esc(item?.name || id)} 員工餐實際領用量"><span class="quantity-unit">${esc(item?.unit || '')}</span></div>`;
    }).join('');
  }
  function preparationData() { return { id: prepareId, developmentId: selectedId, servings: Number($('staff-meal-prepare-servings').value), overrides: quantities('staff-meal-prepare'), note: $('staff-meal-prepare-note').value.trim() }; }
  function renderPreparationPreview() {
    if (!selected() || !canCook()) return;
    try {
      const preview = staffMealPreview(getState(), preparationData());
      $('staff-meal-prepare-preview').innerHTML = `<strong>這次製作 ${format(preview.servings)} 份</strong><div class="requirements">${(preview.requirements || []).map(item => `<p class="${item.shortage ? 'form-error' : ''}"><span>${esc(item.name)} · ${format(item.required)} ${esc(item.unit)}</span><span>${item.shortage ? `不足 ${format(item.shortage)}` : `可用 ${format(item.available)}`} ${esc(item.unit)}</span></p>`).join('')}</div><p class="field-note">${preview.sufficient ? '確認後會依實際用量扣除效期較近的有效批次；同時保存當次配方、份數及作法。' : '有效庫存不足，請調整製作份數或用量。'}</p>`;
      $('staff-meal-prepare-submit').disabled = !ready() || saving || editorDirty || editorConflict || !preview.sufficient;
    } catch (error) { $('staff-meal-prepare-preview').textContent = error.message; $('staff-meal-prepare-submit').disabled = true; }
  }
  function ratingDraft(round) {
    let value = ratingDrafts.get(round.id);
    const own = (round.ratings || []).find(rating => rating.userId === auth.getUser()?.id), key = JSON.stringify(own || null);
    if (!value || !value.dirty && value.key !== key) { value = { reply: own?.reply || 'rated', stars: own?.stars || 0, comment: own?.comment || '', key, dirty: false }; ratingDrafts.set(round.id, value); }
    return value;
  }
  function ratingForm(round) {
    if (round.status !== 'open') return '';
    if (!(round.roster || []).some(user => user.id === auth.getUser()?.id)) return '<p class="field-note">這一輪已在你加入前開放；可查看紀錄，不列入本輪回覆名單。</p>';
    const value = ratingDraft(round);
    return `<form class="staff-meal-rating-form" data-staff-meal-rating-form="${esc(round.id)}"><h4>我的試吃回覆</h4><fieldset class="staff-meal-reply-choice"><legend>這次有吃到嗎？</legend><label><input type="radio" name="staff-meal-reply-${esc(round.id)}" value="rated"${value.reply === 'rated' ? ' checked' : ''}>有吃到，給星數</label><label><input type="radio" name="staff-meal-reply-${esc(round.id)}" value="not-eaten"${value.reply === 'not-eaten' ? ' checked' : ''}>沒吃到</label></fieldset><fieldset class="staff-meal-stars"${value.reply === 'not-eaten' ? ' hidden disabled' : ''}><legend>整體評分：1～5 顆星</legend>${[1, 2, 3, 4, 5].map(star => `<label title="${star} 顆星"><input type="radio" name="staff-meal-stars-${esc(round.id)}" value="${star}"${Number(value.stars) === star ? ' checked' : ''}${value.reply === 'rated' ? ' required' : ''}><span aria-hidden="true">★</span><span>${star}</span><span class="staff-meal-visually-hidden">顆星</span></label>`).join('')}</fieldset><label for="staff-meal-comment-${esc(round.id)}">評論（選填）</label><textarea id="staff-meal-comment-${esc(round.id)}" data-staff-meal-comment maxlength="1000" rows="2" placeholder="例如：口味、份量或下次可調整的地方">${esc(value.comment)}</textarea><p class="field-note">所有員工會看到你的姓名與回覆。結束前可修改，每人每輪只算一筆；沒吃到不計入平均星數。</p><p class="form-error" data-staff-meal-rating-error role="alert" hidden></p><button type="submit" class="button button-primary"${!ready() || saving ? ' disabled' : ''}>${value.key !== 'null' ? '更新我的回覆' : '送出我的回覆'}</button></form>`;
  }
  function snapshotHtml(snapshot) {
    if (!snapshot) return '';
    return `<ul class="staff-meal-snapshot-ingredients">${Object.entries(snapshot.recipe || {}).map(([id, quantity]) => { const item = (snapshot.ingredients || []).find(ingredient => ingredient.id === id); return `<li>${esc(item?.name || id)} ${format(quantity)} ${esc(item?.unit || '')}</li>`; }).join('')}</ul><p class="staff-meal-instructions">${esc(snapshot.description || '')}</p>${sourceHtml(snapshot)}`;
  }
  function decisionForm(round, stats) {
    if (!isAdmin() || round.status !== 'closed' || round.decision) return '';
    const current = developments().find(value => value.id === round.developmentId);
    const changed = current && ![round.developmentFingerprint, round.fingerprint].includes(recipeFingerprint(current));
    let value = decisionDrafts.get(round.id);
    if (!value) { value = { decision: 'approve', reason: '', name: round.name || round.recipeSnapshot?.name || '', category: round.recipeSnapshot?.category || 'food', price: 0, promotionText: '' }; decisionDrafts.set(round.id, value); }
    return `<form class="staff-meal-decision-form" data-staff-meal-decision-form="${esc(round.id)}"><h4>管理員的最後決定</h4><p class="field-note">至少有一位實際評分才可決定上架。核准後採用這次實際試吃配方，成為常態菜單，直到店家手動停用。</p>${changed ? '<p class="form-error">開發配方已實質變更，不能沿用這輪評價上架。請製作新的一輪，再開放員工試吃評價。</p>' : ''}<label for="staff-meal-decision-${esc(round.id)}">討論後決定</label><select id="staff-meal-decision-${esc(round.id)}" data-staff-meal-decision><option value="approve"${value.decision === 'approve' ? ' selected' : ''}>核准為常態菜單</option><option value="revise"${value.decision === 'revise' ? ' selected' : ''}>修改後再試吃</option><option value="reject"${value.decision === 'reject' ? ' selected' : ''}>暫不上架</option></select><div data-staff-meal-public-fields${value.decision !== 'approve' ? ' hidden' : ''}><div class="form-grid"><div><label for="staff-meal-public-name-${esc(round.id)}">核定菜名</label><input id="staff-meal-public-name-${esc(round.id)}" data-decision-field="name" maxlength="60" value="${esc(value.name)}"></div><div><label for="staff-meal-public-price-${esc(round.id)}">每份售價（NT$）</label><input id="staff-meal-public-price-${esc(round.id)}" data-decision-field="price" type="number" min="0" max="1000000" step="0.01" value="${esc(value.price)}"></div><div><label for="staff-meal-public-category-${esc(round.id)}">顧客菜單分類</label><select id="staff-meal-public-category-${esc(round.id)}" data-decision-field="category"><option value="food"${value.category === 'food' ? ' selected' : ''}>食物</option><option value="drink"${value.category === 'drink' ? ' selected' : ''}>飲料</option></select></div></div><label for="staff-meal-public-promotion-${esc(round.id)}">公開推薦文案</label><textarea id="staff-meal-public-promotion-${esc(round.id)}" data-decision-field="promotionText" maxlength="280" rows="2">${esc(value.promotionText)}</textarea></div><label for="staff-meal-decision-reason-${esc(round.id)}">最後決定與理由</label><textarea id="staff-meal-decision-reason-${esc(round.id)}" data-decision-field="reason" maxlength="1000" rows="2" required placeholder="記錄討論結論、採用原因或下次調整方向">${esc(value.reason)}</textarea>${stats.rated < 1 ? '<p class="form-error">本輪尚無實際星數回覆，不能核准上架。</p>' : ''}<p class="form-error" data-staff-meal-decision-error role="alert" hidden></p><button type="submit" class="button button-primary"${!ready() || saving ? ' disabled' : ''}>保存最後決定</button></form>`;
  }
  function renderRounds() {
    const selectedRounds = rounds().filter(round => round.developmentId === selectedId).sort((a, b) => b.preparedAt - a.preparedAt);
    const active = document.activeElement, activeRound = active?.closest('[data-staff-meal-round]');
    const focus = activeRound ? { roundId: activeRound.dataset.staffMealRound, id: active.id, name: active.name, value: active.value, form: active.closest('[data-staff-meal-rating-form]') ? 'rating' : active.closest('[data-staff-meal-decision-form]') ? 'decision' : null, submit: active.type === 'submit' } : null;
    const priorDetails = new Map([...$('staff-meal-rounds').querySelectorAll('[data-staff-meal-round]')].map(article => [article.dataset.staffMealRound, [...article.querySelectorAll('details')].map(details => [details.querySelector('summary')?.textContent, details.open])]));
    $('staff-meal-rounds-heading').textContent = selected() ? `${selected().name} · 每輪試吃紀錄` : '試吃與評價紀錄';
    $('staff-meal-rounds').innerHTML = selectedRounds.length ? selectedRounds.map(round => {
      const stats = staffMealStats(round), ratings = round.ratings || [];
      const unanswered = (round.roster || []).filter(user => !ratings.some(rating => rating.userId === user.id));
      return `<article class="capture-panel staff-meal-round" data-staff-meal-round="${esc(round.id)}"><div class="section-heading"><div><h4>${esc(round.name)} · ${format(round.servings)} 份</h4><p class="field-note">${dateTime(round.preparedAt)} 製作 · ${esc(round.preparedBy?.name || '')}</p></div><span class="tag ${round.status === 'open' ? 'tag-pending' : 'tag-done'}">${esc(statusNames[round.status] || round.status)}</span></div><details class="staff-meal-snapshot"><summary>查看這次實際配方與製作紀錄</summary>${snapshotHtml(round.recipeSnapshot)}${round.note ? `<p class="field-note">製作備註：${esc(round.note)}</p>` : ''}</details>
      <div class="staff-meal-stats" aria-label="試吃回覆統計"><div><strong>${stats.average == null ? '—' : Number(stats.average).toFixed(2)}</strong><span>平均星數</span></div><div><strong>${stats.rated}</strong><span>已評分</span></div><div><strong>${stats.notEaten}</strong><span>沒吃到</span></div><div><strong>${stats.unanswered}</strong><span>尚未回覆</span></div></div>
      ${round.status === 'preparing' ? `<p class="field-note">已扣除本輪實際領料，尚未通知員工評價。請完成製作後再開放。</p>${canCook() ? `<button type="button" class="button button-primary" data-staff-meal-open="${esc(round.id)}"${!ready() || saving ? ' disabled' : ''}>製作完成，開放全員評價</button>` : ''}` : ''}
      ${ratingForm(round)}
      <details class="staff-meal-reviews"${ratings.length ? ' open' : ''}><summary>所有員工的具名回覆（${ratings.length}／${stats.total}）</summary>${ratings.length ? ratings.map(rating => `<div class="staff-meal-review"><div><strong>${esc(rating.name)}</strong><span class="staff-meal-review-stars">${rating.reply === 'not-eaten' ? '沒吃到' : `${'★'.repeat(Math.max(0, Math.min(5, Number(rating.stars) || 0)))} · ${rating.stars} 顆星`}</span></div>${rating.comment ? `<p class="staff-meal-review-comment">${esc(rating.comment)}</p>` : '<p class="field-note">未留下評論。</p>'}<small>${dateTime(rating.updatedAt || rating.time)}</small></div>`).join('') : '<p class="field-note">尚無員工回覆。</p>'}${unanswered.length ? `<p class="field-note">尚未回覆：${unanswered.map(user => esc(user.name)).join('、')}</p>` : ''}</details>
      ${round.status === 'open' && canCook() ? `<div class="staff-meal-round-actions"><button type="button" class="button button-secondary" data-staff-meal-close="${esc(round.id)}"${!ready() || saving ? ' disabled' : ''}>結束這輪評價</button><p class="field-note">可保留尚未回覆人數；結束後不能修改回覆。</p></div>` : ''}
      ${round.decision ? `<div class="staff-meal-decision-record"><strong>${esc(decisionNames[round.decision.decision] || round.decision.decision)}</strong><p>${esc(round.decision.reason)}</p><small>${esc(round.decision.by?.name || '')} · ${dateTime(round.decision.time)}</small></div>` : decisionForm(round, stats)}</article>`;
    }).join('') : '<div class="empty-panel"><p>尚無這道料理的試吃紀錄。保存內部配方後，由廚師製作一輪員工餐。</p></div>';
    for (const article of $('staff-meal-rounds').querySelectorAll('[data-staff-meal-round]')) {
      const prior = priorDetails.get(article.dataset.staffMealRound);
      if (prior) for (const details of article.querySelectorAll('details')) { const saved = prior.find(([title]) => title === details.querySelector('summary')?.textContent); if (saved) details.open = saved[1]; }
      for (const kind of ['rating', 'decision']) { const error = roundErrors.get(`${kind}:${article.dataset.staffMealRound}`), node = article.querySelector(`[data-staff-meal-${kind}-error]`); if (node && error) { node.textContent = error; node.hidden = false; } }
    }
    if (focus) {
      const article = root.querySelector(`[data-staff-meal-round="${CSS.escape(focus.roundId)}"]`);
      const target = focus.id ? $(focus.id) : focus.name ? article?.querySelector(`[name="${CSS.escape(focus.name)}"][value="${CSS.escape(focus.value)}"]`) : focus.submit && focus.form ? article?.querySelector(`[data-staff-meal-${focus.form}-form] [type="submit"]`) : null;
      if (target && !target.disabled && !target.closest('[hidden]')) target.focus({ preventScroll: true });
    }
  }
  function renderNotifications() {
    const user = auth.getUser();
    const notices = user ? getStaffNotifications(getState(), user) : [], unread = notices.filter(item => !item.read).length;
    $('staff-notifications-button').disabled = !ready();
    $('staff-notifications-button').setAttribute('aria-label', `工作通知，${unread} 則未讀`);
    $('staff-notifications-count').textContent = String(unread); $('staff-notifications-count').hidden = !unread;
    $('staff-notifications-summary').textContent = `${unread} 則未讀 · 系統內通知，更新資料後取得最新狀態`;
    $('staff-notifications-list').innerHTML = notices.length ? notices.map(item => `<article class="staff-notification${item.read ? '' : ' is-unread'}"><div class="section-heading"><h3>${esc(item.title)}</h3><span class="tag ${item.read ? 'tag-cancelled' : 'tag-pending'}">${item.read ? '已讀' : '未讀'}</span></div><p>${esc(item.message)}</p><div class="staff-notification-actions"><button type="button" class="button button-secondary" data-staff-notification-open="${esc(item.id)}"${!ready() ? ' disabled' : ''}>${item.type === 'staff-meal' ? '查看員工餐與評價' : '查看即期食材'}</button>${item.read ? '' : `<button type="button" class="text-button" data-staff-notification-read="${esc(item.id)}"${!ready() ? ' disabled' : ''}>標記已讀</button>`}</div></article>`).join('') : '<p class="field-note">目前沒有工作通知。</p>';
  }
  function render() {
    renderNotifications(); if (!auth.getUser()) return;
    $('staff-meal-start').hidden = !canCook();
    if (!selectedId && !editorDirty && developments().length) loadDevelopment(developments()[0]);
    const value = selected();
    if (value && !saving && JSON.stringify(value) !== loadedFingerprint) {
      if (editorDirty) { editorConflict = true; showError('staff-meal-development-error', '這道內部配方已由其他人更新。你的修改仍保留；請先記下修改，再按「還原已保存配方」載入最新內容。'); }
      else loadDevelopment(value);
    }
    $('staff-meal-development-form').hidden = !canCook() || (!value && !editorDirty);
    $('staff-meal-development-panel').hidden = $('staff-meal-development-form').hidden;
    $('staff-meal-save').disabled = !ready() || saving || editorConflict;
    $('staff-meal-discard').disabled = !ready() || saving;
    const nextIngredients = JSON.stringify((getState().ingredients || []).map(item => [item.id, item.name, item.unit]));
    if (ingredientKey !== nextIngredients) renderIngredientFields(quantities('staff-meal'));
    $('staff-meal-readonly').hidden = canCook() || !value;
    if (value) $('staff-meal-readonly').innerHTML = `<details class="staff-meal-development-reference"><summary>查看已保存的開發配方與來源</summary><h3>${esc(value.name)}</h3><p class="field-note">${categoryName(value.category)} · 標準配方 ${format(value.baseServings)} 份；每輪實際用量另在試吃紀錄保存。</p>${snapshotHtml({ ...value, ingredients: getState().ingredients })}</details>`;
    $('staff-meal-prepare-panel').hidden = !canCook() || !value;
    if (value && canCook()) { const nextKey = JSON.stringify([value.id, value.revision, value.recipe, value.baseServings, Number($('staff-meal-prepare-servings').value)]); if (nextKey !== prepareKey) buildPreparationFields(); renderPreparationPreview(); }
    renderDevelopmentList(); renderRounds();
  }

  $('staff-meal-start').addEventListener('click', () => { if (canCook()) setPage('leftovers'); });
  $('staff-meal-development-list').addEventListener('click', async event => { const button = event.target.closest('[data-staff-meal-development]'); if (!button || !ready() || !await allowDiscard()) return; loadDevelopment(developments().find(value => value.id === button.dataset.staffMealDevelopment)); render(); $('staff-meal-rounds-heading').scrollIntoView({ block: 'nearest' }); });
  $('staff-meal-development-form').addEventListener('input', () => { setDirty(true); renderPreparationPreview(); });
  $('staff-meal-discard').addEventListener('click', async () => { if (await allowDiscard()) { loadDevelopment(selected()); render(); $('staff-meal-name').focus(); } });
  $('staff-meal-development-form').addEventListener('submit', async event => {
    event.preventDefault(); if (!canCook() || !ready() || saving || editorConflict) return;
    showError('staff-meal-development-error'); const requestGeneration = generation;
    try {
      saving = true;
      const data = { id: editorId, expectedRevision: editorRevision, name: $('staff-meal-name').value.trim(), category: $('staff-meal-category').value, baseServings: Number($('staff-meal-base-servings').value), recipe: Object.fromEntries(Object.entries(quantities('staff-meal')).filter(([, quantity]) => quantity > 0)), description: $('staff-meal-description').value.trim(), ...structuredClone(editorMetadata) };
      const result = await transact({ type: 'saveStaffMealDevelopment', data });
      if (requestGeneration !== generation) return;
      const saved = (result.state?.staffMealDevelopments || developments()).find(value => value.id === data.id);
      if (!saved) throw new Error('配方操作已保存，請更新資料後核對料理紀錄。');
      loadDevelopment(saved); toast('已保存內部配方，尚未向顧客上架');
    } catch (error) { if (requestGeneration === generation) showError('staff-meal-development-error', error.message); }
    finally { if (requestGeneration === generation) { saving = false; render(); } }
  });
  $('staff-meal-prepare-servings').addEventListener('input', () => { buildPreparationFields(); renderPreparationPreview(); });
  $('staff-meal-prepare-ingredients').addEventListener('input', renderPreparationPreview);
  $('staff-meal-prepare-form').addEventListener('submit', async event => {
    event.preventDefault(); if (!canCook() || !ready() || saving || editorDirty || editorConflict) return;
    showError('staff-meal-prepare-error'); const requestGeneration = generation;
    try {
      const data = preparationData(), preview = staffMealPreview(getState(), data);
      if (!preview.sufficient) throw new Error('有效庫存不足，請調整份數或領用量。');
      if (!await confirm('確認製作這輪員工餐？', `${selected().name} ${format(data.servings)} 份會依上方實際用量扣除有效庫存。完成製作後，仍需另按「開放全員評價」。`)) return;
      saving = true; await transact({ type: 'prepareStaffMeal', data });
      if (requestGeneration !== generation) return;
      prepareId = crypto.randomUUID(); $('staff-meal-prepare-note').value = ''; $('staff-meal-prepare-panel').open = false; toast('員工餐已領料，製作完成後可開放評價');
    } catch (error) { if (requestGeneration === generation) showError('staff-meal-prepare-error', error.message); }
    finally { if (requestGeneration === generation) { saving = false; render(); } }
  });
  $('staff-meal-rounds').addEventListener('input', event => {
    const rating = event.target.closest('[data-staff-meal-rating-form]');
    if (rating) {
      const value = ratingDrafts.get(rating.dataset.staffMealRatingForm); if (!value) return;
      value.reply = rating.querySelector('input[name^="staff-meal-reply-"]:checked')?.value || 'rated';
      value.stars = Number(rating.querySelector('input[name^="staff-meal-stars-"]:checked')?.value || 0); value.comment = rating.querySelector('[data-staff-meal-comment]').value; value.dirty = true;
      const stars = rating.querySelector('.staff-meal-stars'); stars.hidden = value.reply === 'not-eaten'; stars.disabled = value.reply === 'not-eaten'; stars.querySelectorAll('input').forEach(input => { input.required = value.reply === 'rated'; });
    }
    const decision = event.target.closest('[data-staff-meal-decision-form]');
    if (decision) {
      const value = decisionDrafts.get(decision.dataset.staffMealDecisionForm); if (!value) return;
      value.decision = decision.querySelector('[data-staff-meal-decision]').value;
      decision.querySelectorAll('[data-decision-field]').forEach(input => { value[input.dataset.decisionField] = input.dataset.decisionField === 'price' ? Number(input.value) : input.value; });
      decision.querySelector('[data-staff-meal-public-fields]').hidden = value.decision !== 'approve';
    }
  });
  $('staff-meal-rounds').addEventListener('submit', async event => {
    const form = event.target; event.preventDefault(); if (!ready() || saving) return;
    const roundId = form.dataset.staffMealRatingForm || form.dataset.staffMealDecisionForm, requestGeneration = generation;
    const errorKey = `${form.dataset.staffMealRatingForm ? 'rating' : 'decision'}:${roundId}`; roundErrors.delete(errorKey);
    const errorNode = form.querySelector('[data-staff-meal-rating-error], [data-staff-meal-decision-error]'); errorNode.hidden = true;
    try {
      if (form.dataset.staffMealRatingForm) {
        const value = ratingDrafts.get(roundId);
        if (value.reply === 'rated' && ![1, 2, 3, 4, 5].includes(Number(value.stars))) throw new Error('請選擇 1～5 顆星，或選「沒吃到」。');
        saving = true; await transact({ type: 'rateStaffMeal', data: { roundId, reply: value.reply, stars: value.reply === 'rated' ? Number(value.stars) : null, comment: value.comment.trim() } });
        if (requestGeneration === generation) { ratingDrafts.delete(roundId); toast('已保存你的試吃回覆'); }
      } else if (form.dataset.staffMealDecisionForm && isAdmin()) {
        const value = decisionDrafts.get(roundId); if (!value.reason.trim()) throw new Error('請填寫最後決定與理由。');
        const round = rounds().find(item => item.id === roundId);
        if (value.decision === 'approve' && staffMealStats(round).rated < 1) throw new Error('至少需要一位實際星數回覆，才可核准上架。');
        if (!await confirm('保存這輪的最後決定？', value.decision === 'approve' ? '將以本輪實際試吃配方加入常態菜單。請確認菜名、售價與公開文案，且目前配方未有實質改動。' : '將保存討論結論與理由，試吃評價及製作紀錄會保留。')) return;
        const data = { roundId, decision: value.decision, reason: value.reason.trim() };
        if (value.decision === 'approve') Object.assign(data, { name: value.name.trim(), category: value.category, price: Number(value.price), promotionText: value.promotionText.trim() });
        saving = true; await transact({ type: 'decideStaffMeal', data });
        if (requestGeneration === generation) { decisionDrafts.delete(roundId); toast(value.decision === 'approve' ? '已核准為常態菜單' : '已保存討論決定與理由'); }
      }
    } catch (error) { if (requestGeneration === generation) roundErrors.set(errorKey, error.message); }
    finally { if (requestGeneration === generation) { saving = false; render(); } }
  });
  $('staff-meal-rounds').addEventListener('click', async event => {
    const button = event.target.closest('[data-staff-meal-open], [data-staff-meal-close]'); if (!button || !canCook() || !ready() || saving) return;
    const opening = Boolean(button.dataset.staffMealOpen), roundId = button.dataset.staffMealOpen || button.dataset.staffMealClose, requestGeneration = generation;
    showError('staff-meal-error');
    if (!await confirm(opening ? '開放這輪員工餐評價？' : '結束這輪員工餐評價？', opening ? '請確認員工餐已完成製作。系統會通知所有已啟用員工帳號，保存本輪回覆名單。' : '已評分、沒吃到與尚未回覆人數會保留；結束後所有人都不能再修改本輪回覆。')) return;
    try { saving = true; await transact({ type: opening ? 'openStaffMealRatings' : 'closeStaffMealRatings', data: { roundId } }); if (requestGeneration === generation) toast(opening ? '已通知全員，可以評分或回覆沒吃到' : '這輪評價已結束，紀錄保留'); }
    catch (error) { if (requestGeneration === generation) showError('staff-meal-error', error.message); }
    finally { if (requestGeneration === generation) { saving = false; render(); } }
  });

  $('staff-notifications-button').addEventListener('click', () => { if (ready()) { showError('staff-notifications-error'); renderNotifications(); $('staff-notifications-dialog').showModal(); } });
  $('staff-notifications-close').addEventListener('click', () => $('staff-notifications-dialog').close());
  $('staff-notifications-list').addEventListener('click', async event => {
    const button = event.target.closest('[data-staff-notification-open], [data-staff-notification-read]'); if (!button || !ready()) return;
    const id = button.dataset.staffNotificationOpen || button.dataset.staffNotificationRead, user = auth.getUser(), notice = getStaffNotifications(getState(), user).find(item => item.id === id), requestGeneration = generation;
    if (!notice) return; showError('staff-notifications-error');
    try {
      if (!notice.read) await transact({ type: 'markStaffNotificationRead', data: { notificationId: id } });
      if (requestGeneration !== generation) return;
      if (button.dataset.staffNotificationOpen) {
        $('staff-notifications-dialog').close();
        if (notice.roundId) { const round = rounds().find(item => item.id === notice.roundId); if (round && await allowDiscard()) loadDevelopment(developments().find(value => value.id === round.developmentId)); }
        setPage(notice.page || 'staff-meals');
        if (notice.roundId) root.querySelector(`[data-staff-meal-round="${CSS.escape(notice.roundId)}"]`)?.scrollIntoView({ block: 'start' });
        else if (notice.page === 'inventory') document.querySelector('[data-stock-filter="expiring"]')?.click();
      }
    } catch (error) { if (requestGeneration === generation) showError('staff-notifications-error', error.message); }
  });
  return {
    render,
    async importDraft(dish) { if (!canCook() || !ready() || !await allowDiscard()) return false; loadDevelopment(dish); setDirty(true); render(); requestAnimationFrame(() => $('staff-meal-name').focus()); return true; },
    clear() { roundErrors.clear(); generation++; selectedId = null; editorId = crypto.randomUUID(); editorRevision = 0; loadedFingerprint = null; editorConflict = false; editorMetadata = {}; saving = false; ingredientKey = ''; prepareKey = ''; prepareId = crypto.randomUUID(); ratingDrafts.clear(); decisionDrafts.clear(); $('staff-meal-development-form').reset(); $('staff-meal-prepare-form').reset(); setDirty(false); ['staff-meal-error', 'staff-meal-development-error', 'staff-meal-prepare-error', 'staff-notifications-error'].forEach(id => showError(id)); ['staff-meal-development-list', 'staff-meal-rounds', 'staff-meal-readonly', 'staff-notifications-list'].forEach(id => { $(id).innerHTML = ''; }); $('staff-meal-development-form').hidden = true; $('staff-meal-readonly').hidden = true; $('staff-meal-prepare-panel').hidden = true; $('staff-notifications-count').hidden = true; $('staff-notifications-button').disabled = true; if ($('staff-notifications-dialog').open) $('staff-notifications-dialog').close(); },
  };
}
