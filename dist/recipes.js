import { inventorySummary, recipePreview } from './operations.js';
import { businessWindow, isDishPublished, recipeCapacity, remainingDailyLimit } from './leftovers-domain.js';
import { isMenuImageUrl } from './menu-images.js';
import { prepareMenuImage } from './recipe-image-input.js';

export function initializeRecipes({ $, esc, getState, transact, auth, toast, confirm, ready, time, applyPermissions, openStaffMealDraft }) {
  let selectedId = null, initialized = false, dirty = false, ingredientKey = '', consumeKey = '', consumptionId = crypto.randomUUID(), aiBusy = false;
  let loadedFingerprint = null, recipeConflict = false, savingRecipe = false, editorGeneration = 0, aiRequestGeneration = 0;
  let leftoverMetadata = null, leftoverIngredientKey = '', draftOrigin = null;
  let imageUrl = null, imageBlob = null, imageObjectUrl = null, imageName = '', uploadedImageUrl = null;
  let imageBusy = false, imageGeneration = 0, imageDisplayFailed = false, saveGeneration = 0;
  const lockedRecipeControls = new Map();
  const canEdit = () => ['admin', 'chef'].includes(auth.getUser()?.role);
  const menu = () => getState().menu || [];
  const format = value => Number(Number(value).toFixed(6)).toLocaleString('zh-TW', { maximumFractionDigits: 6 });
  const dateTime = value => new Intl.DateTimeFormat('zh-TW', { timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).format(value);
  $('recipe-form').querySelector('.form-grid').insertAdjacentHTML('beforeend', '<div><label for="recipe-category">顧客菜單分類</label><select id="recipe-category"><option value="">尚未分類（請由店家補選）</option><option value="food">食物</option><option value="drink">飲料</option></select></div>');
  $('recipe-description').insertAdjacentHTML('afterend', '<label for="recipe-promotion">公開推薦文案（與廚房作法分開）</label><textarea id="recipe-promotion" rows="2" maxlength="280" placeholder="介紹餐點特色與善用食材的理念；只填店家核定內容。"></textarea><div class="recipe-leftover-fields"><label class="check-label"><input type="checkbox" id="recipe-leftover">今日限定惜食餐點 · 下一個營業日起點自動下架並封存</label><div id="recipe-leftover-options" hidden><p id="recipe-leftover-notice" class="field-note" role="status"></p><label>使用的即期材料（至少一項）</label><div id="recipe-leftover-ingredients" class="business-weekdays"></div><label for="recipe-daily-limit">今日供應上限（選填）</label><input id="recipe-daily-limit" type="number" min="1" max="1000000" step="1" placeholder="未填時依有效庫存供應"><p id="recipe-leftover-capacity" class="field-note" role="status"></p><details class="recipe-leftover-source" id="recipe-leftover-source" hidden><summary>來源、改動與待核對事項</summary><div id="recipe-leftover-source-content"></div></details><label class="check-label"><input type="checkbox" id="recipe-confirmed">我已核定材料與單位、基準份數、用量、作法、售價及公開推薦文案，可以發布今日餐點。</label></div></div>');

  function selectedLeftoverIds() { return [...document.querySelectorAll('[data-recipe-leftover-ingredient]:checked')].map(input => input.dataset.recipeLeftoverIngredient); }
  function renderLeftoverFields() {
    const temporary = $('recipe-leftover').checked, original = menu().find(dish => dish.id === selectedId), archived = Boolean(original?.leftover && (original.leftover.archivedAt != null || original.leftover.expiresAt <= Date.now()));
    $('recipe-leftover-options').hidden = !temporary;
    $('recipe-leftover').closest('.recipe-leftover-fields').hidden = !original?.leftover;
    $('recipe-leftover').disabled = Boolean(original?.leftover);
    $('recipe-category').required = temporary;
    $('recipe-promotion').required = temporary;
    $('recipe-description').required = temporary;
    $('recipe-active').disabled = archived;
    if (archived) $('recipe-active').value = 'false';
    const existingIds = leftoverIngredientKey ? selectedLeftoverIds() : leftoverMetadata?.ingredientIds || [];
    const stock = inventorySummary(getState());
    const candidates = stock.filter(item => item.nearExpiry > 0 || existingIds.includes(item.id));
    const key = JSON.stringify(candidates.map(item => [item.id, item.name, item.unit, item.nearExpiry]));
    if (key !== leftoverIngredientKey) {
      leftoverIngredientKey = key;
      $('recipe-leftover-ingredients').innerHTML = candidates.map(item => `<label class="check-label"><input type="checkbox" data-recipe-leftover-ingredient="${esc(item.id)}"${existingIds.includes(item.id) ? ' checked' : ''}>${esc(item.name)} · 即期 ${format(item.nearExpiry)} ${esc(item.unit)}</label>`).join('') || '<p class="field-note">目前沒有今日至三天後到期的可用材料，不能發布新的惜食餐點。</p>';
    }
    if (temporary) {
      const capacity = recipeCapacity(getState(), { baseServings: Number($('recipe-base-servings').value), recipe: Object.fromEntries(Object.entries(quantities('recipe')).filter(([, amount]) => amount > 0)) });
      const limit = original?.leftover ? remainingDailyLimit(getState(), original) : null;
      $('recipe-leftover-capacity').textContent = `依目前草稿，單獨製作最多可做 ${format(capacity)} 份。${limit == null ? '' : `目前剩餘限量 ${format(limit)} 份。`}上架不保留材料；送單會重查庫存與限量。`;
      const sold = original?.leftover?.dailyLimit != null && limit != null ? original.leftover.dailyLimit - limit : getState().orders.filter(order => order.status !== 'cancelled').reduce((sum, order) => sum + order.items.filter(item => item.menuId === original?.id).reduce((total, item) => total + item.quantity, 0), 0);
      $('recipe-daily-limit').max = Math.max(1, capacity + sold);
      if (original?.leftover) $('recipe-leftover-notice').textContent = archived ? `已下架／封存，配方與紀錄保留；不能重新供應。原截止時間：${dateTime(original.leftover.expiresAt)}。若要開發新料理，請從「剩食大作戰」建立內部員工餐。` : `今日限定餐點；原截止時間：${dateTime(original.leftover.expiresAt)}。修改配方不延長期限。`;
      else {
        const window = businessWindow(getState().businessSettings);
        $('recipe-leftover-notice').textContent = `${draftOrigin === 'ai' ? 'AI 整理／改編草稿' : draftOrigin === 'source' ? '來源參考轉入的手動核對草稿' : '自行建立的今日配方'}，尚未上架。${window.isBusinessDay ? `核定後將於 ${dateTime(window.expiresAt)} 自動下架並封存。` : '目前屬於公休日，不能發布新的今日餐點。'}請核對所有內容再勾選確認。`;
      }
    }
  }
  function setDirty(value) { dirty = value; $('recipe-unsaved').hidden = !value; }
  function imageError(message = '') {
    $('recipe-image-error').textContent = message;
    $('recipe-image-error').hidden = !message;
  }
  function releaseImagePreview() {
    if (imageObjectUrl) URL.revokeObjectURL(imageObjectUrl);
    imageObjectUrl = null;
  }
  function resetImage(nextUrl = null) {
    imageGeneration++; imageBusy = false; releaseImagePreview();
    imageUrl = isMenuImageUrl(nextUrl) ? nextUrl : null;
    imageBlob = null; uploadedImageUrl = null; imageName = ''; imageDisplayFailed = false;
    $('recipe-image-file').value = ''; imageError(); renderImage();
  }
  function lockRecipeControls(locked) {
    if (locked) {
      for (const control of $('recipe-form').querySelectorAll('input, select, textarea, button')) {
        if (!lockedRecipeControls.has(control)) lockedRecipeControls.set(control, control.disabled);
        control.disabled = true;
      }
    } else if (!locked) {
      for (const [control, disabled] of lockedRecipeControls) control.disabled = disabled;
      lockedRecipeControls.clear();
    }
  }
  function renderImage() {
    const preview = $('recipe-image-preview'), nextUrl = imageObjectUrl || imageUrl;
    if (nextUrl && preview.getAttribute('src') !== nextUrl) { imageDisplayFailed = false; preview.src = nextUrl; }
    else if (!nextUrl) preview.removeAttribute('src');
    preview.hidden = !nextUrl || imageDisplayFailed;
    $('recipe-image-placeholder').hidden = Boolean(nextUrl) && !imageDisplayFailed;
    $('recipe-image-placeholder').textContent = imageDisplayFailed ? '圖片暫時無法顯示' : '尚未選擇圖片';
    const locked = savingRecipe || !canEdit() || !ready();
    $('recipe-image-file').disabled = locked;
    $('recipe-image-remove').disabled = locked || (!nextUrl && !imageBusy);
    $('new-recipe').disabled = savingRecipe || !canEdit() || !ready();
    $('recipe-image-status').textContent = imageBusy ? '正在整理圖片，請稍候…' : savingRecipe && imageBlob && !uploadedImageUrl ? '正在上傳圖片，請稍候…' : imageBlob ? `${imageName} · 尚未儲存，儲存配方後會顯示在顧客菜單。` : imageUrl ? '已保存的餐點圖片，會顯示在顧客菜單。' : '圖片可選填；沒有圖片時，顧客菜單會保留餐點圖示。';
  }
  function quantities(prefix) {
    return Object.fromEntries([...document.querySelectorAll(`[data-${prefix}-ingredient]`)].map(input => [input.dataset[prefix + 'Ingredient'], Number(input.value || 0)]));
  }
  function renderIngredientFields(recipe = {}) {
    const ingredients = getState().ingredients;
    ingredientKey = JSON.stringify(ingredients.map(i => [i.id, i.name, i.unit, i.category]));
    $('recipe-ingredients').innerHTML = ingredients.length ? ingredients.map(i => `<div class="recipe-ingredient-row"><label for="recipe-quantity-${esc(i.id)}"><strong>${esc(i.name)}</strong><span>${i.category === 'seasoning' ? '調味料' : '食材'} · ${esc(i.unit)}</span></label><input id="recipe-quantity-${esc(i.id)}" data-recipe-ingredient="${esc(i.id)}" type="number" min="0" max="1000000" step="0.000001" value="${recipe[i.id] || 0}" aria-label="${esc(i.name)} 配方用量"><span class="quantity-unit">${esc(i.unit)}</span></div>`).join('') : '<p class="field-note">請先由倉管在食材管理新增食材或調味料。</p>';
  }
  function loadRecipe(dish = null, fromAI = false) {
    editorGeneration++;
    resetImage(dish?.imageUrl);
    selectedId = dish?.id || null; initialized = true;
    loadedFingerprint = dish?.id ? JSON.stringify(dish) : null;
    recipeConflict = false;
    $('recipe-name').value = dish?.name || '';
    $('recipe-price').value = dish?.price || 0;
    $('recipe-base-servings').value = dish?.baseServings || 1;
    $('recipe-description').value = dish?.description || '';
    $('recipe-active').value = String(dish?.active !== false);
    $('recipe-category').value = ['food', 'drink'].includes(dish?.category) ? dish.category : '';
    $('recipe-promotion').value = dish?.promotionText || '';
    leftoverMetadata = dish?.leftover ? structuredClone(dish.leftover) : null;
    draftOrigin = dish?.origin || (fromAI ? 'ai' : null);
    $('recipe-leftover').checked = Boolean(leftoverMetadata);
    $('recipe-confirmed').checked = false;
    $('recipe-daily-limit').value = leftoverMetadata?.dailyLimit ?? '';
    leftoverIngredientKey = ''; $('recipe-leftover-ingredients').innerHTML = '';
    const sources = leftoverMetadata?.sources || [], changes = leftoverMetadata?.changes || [];
    $('recipe-leftover-source').hidden = !sources.length && !changes.length && !dish?.notice;
    const links = sources.map(source => { let url = null; try { const parsed = new URL(source.url); if (parsed.protocol === 'https:') url = parsed.href; } catch {} return url ? `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(source.title)} ↗</a>` : esc(source.title || '來源連結需核對'); }).join(' · ');
    $('recipe-leftover-source-content').innerHTML = `${dish?.notice ? `<p class="field-note">${esc(dish.notice)}</p>` : ''}${links ? `<p>來源：${links}</p>` : ''}${changes.map(change => `<p>${esc(change)}</p>`).join('')}`;
    $('recipe-editor-title').textContent = fromAI ? '確認 AI 配方草稿' : dish?.id ? '編輯菜單配方' : '新增菜單配方';
    $('recipe-draft-status').textContent = fromAI ? '這份建議尚未保存，請調整用量、售價與做法後再儲存。' : dish?.id ? '用量對應基準份數，修改後請儲存。' : '先設定菜名與基準份數，再填寫需要的食材與調味料。';
    $('discard-recipe').hidden = !dish?.id;
    $('recipe-error').hidden = true;
    renderIngredientFields(dish?.recipe || {});
    renderLeftoverFields();
    setDirty(fromAI);
    renderList(); applyPermissions();
    $('save-recipe').disabled = !ready() || !canEdit() || savingRecipe || imageBusy;
  }
  function renderList() {
    $('recipe-list').innerHTML = menu().length ? menu().map(dish => { const published = isDishPublished(dish); return `<button type="button" class="recipe-list-item ${dish.id === selectedId ? 'selected' : ''}" data-recipe-id="${esc(dish.id)}"${savingRecipe ? ' disabled' : ''}><span><strong>${esc(dish.name)}</strong><small>NT$ ${format(dish.price)}／份 · 配方 ${dish.baseServings || 1} 份 · ${dish.category === 'food' ? '食物' : dish.category === 'drink' ? '飲料' : '尚未分類'}${dish.leftover ? ' · 今日限定' : ''}</small></span><span class="tag ${published ? 'tag-done' : 'tag-cancelled'}">${published ? '供應中' : dish.leftover?.archivedAt || dish.leftover?.expiresAt <= Date.now() ? '已封存' : '已暫停'}</span></button>`; }).join('') : '<div class="empty-panel"><p>尚無菜單配方。新增一道菜，開始設定用量。</p></div>';
  }
  function buildConsumptionFields() {
    const dish = menu().find(d => d.id === $('consume-menu').value), servings = Number($('consume-servings').value);
    consumeKey = JSON.stringify([dish?.id, dish?.recipe, dish?.baseServings, servings]);
    $('consume-ingredients').innerHTML = dish ? Object.entries(dish.recipe).map(([id, quantity]) => {
      const item = getState().ingredients.find(i => i.id === id); if (!item) return '';
      const total = Number((quantity * servings / (dish.baseServings || 1)).toFixed(6));
      return `<div class="recipe-ingredient-row"><label for="consume-quantity-${esc(id)}"><strong>${esc(item.name)}</strong><span>${item.category === 'seasoning' ? '調味料' : '食材'} · 標準 ${format(total)} ${esc(item.unit)}</span></label><input id="consume-quantity-${esc(id)}" data-consume-ingredient="${esc(id)}" type="number" min="0" max="1000000" step="0.000001" value="${total}" aria-label="${esc(item.name)} 本次領用量"><span class="quantity-unit">${esc(item.unit)}</span></div>`;
    }).join('') : '<p class="field-note">儲存供應中的配方後，才可以依配方領料。</p>';
  }
  function renderConsumptionPreview() {
    try {
      const preview = recipePreview(getState(), { menuId: $('consume-menu').value, servings: Number($('consume-servings').value), overrides: quantities('consume') });
      $('consume-preview').innerHTML = `<strong>這次實際領用 ${format(preview.servings)} 份</strong><div class="requirements">${preview.requirements.map(item => `<p class="${item.shortage ? 'form-error' : ''}"><span>${esc(item.name)} · 領用 ${format(item.required)} ${esc(item.unit)}</span><span>${item.shortage ? `不足 ${format(item.shortage)}` : `可用 ${format(item.available)}`} ${esc(item.unit)}</span></p>`).join('')}</div>${preview.sufficient ? '<p class="field-note">確認後，會由有效期限較近的可用批次扣料。</p>' : '<p class="form-error">食材不足，請調整份數或領用量，或請倉管補貨。</p>'}`;
      $('consume-submit').disabled = !preview.sufficient || !ready() || !canEdit();
    } catch (error) { $('consume-preview').textContent = error.message; $('consume-submit').disabled = true; }
  }
  function renderConsumption() {
    const prior = $('consume-menu').value;
    $('consume-menu').innerHTML = menu().filter(d => isDishPublished(d)).map(d => `<option value="${esc(d.id)}">${esc(d.name)}</option>`).join('');
    if (menu().some(d => d.id === prior && isDishPublished(d))) $('consume-menu').value = prior;
    const dish = menu().find(d => d.id === $('consume-menu').value);
    if (consumeKey !== JSON.stringify([dish?.id, dish?.recipe, dish?.baseServings, Number($('consume-servings').value)])) buildConsumptionFields();
    renderConsumptionPreview();
    const history = getState().recipeConsumptions || [];
    $('consumption-history').innerHTML = history.length ? history.slice(0, 50).map(entry => `<article class="ledger-row"><div><strong>${esc(entry.name || entry.menuName || menu().find(d => d.id === entry.menuId)?.name || '配方領料')} · ${format(entry.servings)} 份</strong><p>${esc(entry.staff)} · ${time(entry.time || entry.createdAt)}${entry.note ? ' · ' + esc(entry.note) : ''}</p><p>${(entry.requirements || entry.items || []).map(item => `${esc(item.name || getState().ingredients.find(i => i.id === item.ingredientId)?.name || '食材')} ${format(item.required ?? item.quantity)} ${esc(item.unit || getState().ingredients.find(i => i.id === item.ingredientId)?.unit || '')}`).join(' · ')}</p></div><span class="tag tag-done">已領用</span></article>`).join('') : '<p class="secondary">尚無試作或額外備料領用紀錄。</p>';
  }
  function renderAI() {
    const configured = auth.getSession().aiConfigured === true;
    $('ai-status').textContent = configured ? 'AI 已連接，會依目前庫存品項提出配方建議。' : 'AI 尚未連接。現在可直接自訂配方；管理員設定 AI 服務後即可產生建議。';
    $('ai-status-badge').textContent = configured ? '已連接' : '未連接';
    $('ai-status-badge').className = 'tag ' + (configured ? 'tag-done' : 'tag-pending');
    $('suggest-recipe').disabled = !configured || !canEdit() || aiBusy || !ready() || savingRecipe || imageBusy;
  }
  function render() {
    if (!canEdit()) return;
    if (!initialized) loadRecipe(menu()[0] || null);
    if (selectedId && !savingRecipe) {
      const latest = menu().find(d => d.id === selectedId), fingerprint = latest ? JSON.stringify(latest) : null;
      if (fingerprint !== loadedFingerprint) {
        if (dirty) {
          recipeConflict = true;
          $('recipe-error').textContent = '這道配方已由其他人更新。你的草稿仍保留，請先記下需要的修改，再按「還原已保存配方」載入最新內容，避免覆寫同事的配方。';
          $('recipe-error').hidden = false;
          $('recipe-draft-status').textContent = '保存版本已變動，請先重新載入最新配方。';
        } else loadRecipe(latest || null);
      }
    }
    const nextKey = JSON.stringify(getState().ingredients.map(i => [i.id, i.name, i.unit, i.category]));
    if (ingredientKey !== nextKey) renderIngredientFields(quantities('recipe'));
    renderList(); renderConsumption(); renderAI(); renderLeftoverFields(); applyPermissions();
    const original = menu().find(dish => dish.id === selectedId);
    $('save-recipe').disabled = recipeConflict || !canEdit() || !ready() || savingRecipe || imageBusy || Boolean(original?.leftover && (original.leftover.archivedAt != null || original.leftover.expiresAt <= Date.now()));
    renderImage();
    if (savingRecipe) lockRecipeControls(true);
  }
  async function allowDiscard() { if (savingRecipe) return false; return !dirty || await confirm('放棄尚未保存的配方？', '目前修改、圖片與 AI 草稿將不會保存。'); }
  $('new-recipe').addEventListener('click', async () => { if (canEdit() && await allowDiscard()) { loadRecipe(); $('recipe-name').focus(); } });
  $('recipe-list').addEventListener('click', async event => { const button = event.target.closest('[data-recipe-id]'); if (button && canEdit() && await allowDiscard()) loadRecipe(menu().find(d => d.id === button.dataset.recipeId)); });
  $('discard-recipe').addEventListener('click', async () => { if (await allowDiscard()) loadRecipe(menu().find(d => d.id === selectedId)); });
  $('recipe-form').addEventListener('input', event => { editorGeneration++; setDirty(true); if (event.target.id !== 'recipe-confirmed') $('recipe-confirmed').checked = false; renderLeftoverFields(); });
  $('recipe-form').addEventListener('change', renderLeftoverFields);
  $('recipe-image-file').addEventListener('change', async event => {
    const file = event.target.files?.[0]; event.target.value = '';
    if (!file || !canEdit() || savingRecipe) return;
    const generation = ++imageGeneration, userId = auth.getUser()?.id;
    imageBusy = true; imageError(); editorGeneration++; setDirty(true); render();
    try {
      const prepared = await prepareMenuImage(file);
      if (generation !== imageGeneration || userId !== auth.getUser()?.id) return;
      releaseImagePreview(); imageBlob = prepared; imageObjectUrl = URL.createObjectURL(prepared);
      uploadedImageUrl = null; imageName = file.name; imageDisplayFailed = false;
    } catch (error) {
      if (generation === imageGeneration && userId === auth.getUser()?.id) imageError(error.message);
    } finally {
      if (generation === imageGeneration && userId === auth.getUser()?.id) { imageBusy = false; render(); }
    }
  });
  $('recipe-image-remove').addEventListener('click', () => {
    if (!canEdit() || savingRecipe) return;
    resetImage(); editorGeneration++; setDirty(true); $('recipe-confirmed').checked = false; render();
  });
  $('recipe-image-preview').addEventListener('error', () => {
    if (!$('recipe-image-preview').getAttribute('src')) return;
    imageDisplayFailed = true;
    imageError('圖片暫時無法顯示，可以重新選擇圖片；原配方與草稿仍保留。'); renderImage();
  });
  $('recipe-form').addEventListener('submit', async event => {
    event.preventDefault(); if (!canEdit() || savingRecipe || imageBusy) return; $('recipe-error').hidden = true;
    const requestGeneration = ++saveGeneration, userId = auth.getUser()?.id;
    editorGeneration++;
    const generation = editorGeneration, selectedAtSave = selectedId, imageAtSave = imageGeneration;
    const currentSave = () => requestGeneration === saveGeneration && userId === auth.getUser()?.id && selectedAtSave === selectedId && imageAtSave === imageGeneration && generation === editorGeneration;
    let uploading = false;
    try {
      if (recipeConflict) throw new Error('配方已由其他人更新，請先還原已保存配方，再修改並保存。');
      savingRecipe = true; lockRecipeControls(true); renderImage(); $('save-recipe').disabled = true;
      const data = { name: $('recipe-name').value.trim(), price: Number($('recipe-price').value), baseServings: Number($('recipe-base-servings').value), description: $('recipe-description').value.trim(), active: $('recipe-active').value === 'true', recipe: Object.fromEntries(Object.entries(quantities('recipe')).filter(([, quantity]) => quantity > 0)) };
      data.category = $('recipe-category').value || null; data.promotionText = $('recipe-promotion').value.trim();
      if ($('recipe-leftover').checked) {
        if (!$('recipe-confirmed').checked) throw new Error('請先核定材料、單位、份數、用量、作法、售價與公開推薦文案，再勾選確認。');
        data.leftover = { ingredientIds: selectedLeftoverIds(), sources: (leftoverMetadata?.sources || []).map(source => ({ title: source.title, url: source.url })), changes: leftoverMetadata?.changes || [], dailyLimit: $('recipe-daily-limit').value === '' ? null : Number($('recipe-daily-limit').value) };
        data.confirmed = true;
      }
      if (selectedId) data.id = selectedId;
      if (imageBlob && !uploadedImageUrl) {
        uploading = true; imageError();
        const uploaded = await auth.request('/api/menu-images', { method: 'POST', headers: { 'Content-Type': imageBlob.type }, body: imageBlob });
        if (!currentSave()) return;
        if (!isMenuImageUrl(uploaded.imageUrl)) throw new Error('圖片上傳結果不正確，請重新儲存。');
        uploadedImageUrl = uploaded.imageUrl; uploading = false;
      }
      if (!currentSave()) return;
      if (selectedId && JSON.stringify(menu().find(dish => dish.id === selectedId)) !== loadedFingerprint) throw new Error('配方已由其他人更新，請先還原已保存配方，再修改並保存。');
      data.imageUrl = imageBlob ? uploadedImageUrl : imageUrl;
      const previousIds = new Set(menu().map(dish => dish.id));
      const saved = await transact({ type: 'saveRecipe', data });
      if (!currentSave()) return;
      const savedMenu = saved.state?.menu || menu();
      const savedDish = selectedId ? savedMenu.find(dish => dish.id === selectedId) : savedMenu.find(dish => !previousIds.has(dish.id));
      if (!savedDish) throw new Error('已保存操作，但尚未確認新增配方的識別資料。請更新資料後查看菜單。');
      loadRecipe(savedDish);
      consumeKey = ''; renderConsumption(); toast('配方與菜單已儲存，未扣庫存');
    } catch (error) {
      if (requestGeneration !== saveGeneration || userId !== auth.getUser()?.id) return;
      if (uploading) imageError(error.message);
      $('recipe-error').textContent = uploading ? '圖片尚未上傳，原配方與草稿仍保留。請確認連線後重新儲存。' : error.message;
      $('recipe-error').hidden = false;
    } finally {
      if (requestGeneration === saveGeneration) { savingRecipe = false; lockRecipeControls(false); render(); }
    }
  });
  $('consume-menu').addEventListener('change', () => { buildConsumptionFields(); renderConsumptionPreview(); });
  $('consume-servings').addEventListener('input', () => { buildConsumptionFields(); renderConsumptionPreview(); });
  $('consume-ingredients').addEventListener('input', renderConsumptionPreview);
  $('consume-form').addEventListener('submit', async event => {
    event.preventDefault(); if (!canEdit()) return; $('consume-error').hidden = true;
    try {
      const data = { id: consumptionId, menuId: $('consume-menu').value, servings: Number($('consume-servings').value), overrides: quantities('consume'), note: $('consume-note').value.trim() };
      const preview = recipePreview(getState(), data);
      if (!preview.sufficient) throw new Error('食材不足，無法領用。');
      if (!await confirm('確認這次額外領料？', `${preview.name} ${format(preview.servings)} 份將扣除上方實際領用量。請確認這批材料不是已預扣的訂單用料。`)) return;
      await transact({ type: 'consumeRecipe', data }); consumptionId = crypto.randomUUID(); $('consume-note').value = ''; toast('已依本次用量扣除庫存並記錄領用人員');
    } catch (error) { $('consume-error').textContent = error.message; $('consume-error').hidden = false; }
  });
  $('ai-recipe-form').addEventListener('submit', async event => {
    event.preventDefault(); if (aiBusy || savingRecipe || imageBusy || !canEdit() || !auth.getSession().aiConfigured) return;
    if (!await allowDiscard()) return;
    const generation = editorGeneration, userId = auth.getUser()?.id, requestGeneration = ++aiRequestGeneration;
    aiBusy = true; renderAI(); $('ai-error').hidden = true; $('ai-warnings').hidden = true;
    $('suggest-recipe').textContent = '正在產生配方建議…';
    try {
      const result = await auth.post('/api/recipes/suggest', { name: $('ai-recipe-name').value.trim(), servings: Number($('ai-servings').value), preferences: $('ai-preferences').value.trim() });
      if (generation !== editorGeneration || userId !== auth.getUser()?.id || requestGeneration !== aiRequestGeneration) {
        if (userId === auth.getUser()?.id && requestGeneration === aiRequestGeneration) toast('等待 AI 期間配方已變更，建議未套用。請需要時重新產生。');
        return;
      }
      const recipe = result.recipe;
      loadRecipe({ name: recipe.name, price: 0, baseServings: recipe.baseServings, recipe: Object.fromEntries(recipe.recipe.map(i => [i.ingredientId, i.quantity])), description: String(recipe.instructions || '').slice(0, 2000), active: true }, true);
      const warnings = result.warnings || [];
      $('ai-warnings').innerHTML = `<strong>AI 草稿已填入上方</strong><p>${esc(result.notice || '請確認材料用量與做法，儲存後才會加入菜單。')}</p>${warnings.map(w => `<p>${esc(w)}</p>`).join('')}`; $('ai-warnings').hidden = false;
      $('recipe-form').scrollIntoView({ block: 'start', behavior: 'smooth' }); toast('AI 建議已放入草稿，請人工確認並保存');
    } catch (error) { if (userId === auth.getUser()?.id && requestGeneration === aiRequestGeneration) { $('ai-error').textContent = error.message; $('ai-error').hidden = false; } }
    finally { if (requestGeneration === aiRequestGeneration) { aiBusy = false; $('suggest-recipe').textContent = '產生配方草稿'; renderAI(); } }
  });
  return { render, hasUnsaved: () => dirty || savingRecipe || imageBusy, async importDraft(dish) { if (!canEdit() || savingRecipe) return false; if (dish.leftover) { if (!openStaffMealDraft) throw new Error('請從員工餐開發入口保存這份即期料理。'); return openStaffMealDraft(dish); } if (!await allowDiscard()) return false; loadRecipe({ ...dish, active: true }, false); setDirty(true); $('recipe-editor-title').textContent = '確認料理配方草稿'; $('recipe-draft-status').textContent = dish.notice || '這份草稿尚未保存，請核對後儲存。'; $('recipe-form').scrollIntoView({ block: 'start' }); return true; }, clear() { saveGeneration++; lockRecipeControls(false); resetImage(); editorGeneration++; aiRequestGeneration++; aiBusy = false; loadedFingerprint = null; recipeConflict = false; savingRecipe = false; selectedId = null; initialized = false; dirty = false; ingredientKey = ''; consumeKey = ''; leftoverMetadata = null; draftOrigin = null; leftoverIngredientKey = ''; consumptionId = crypto.randomUUID(); $('recipe-form').reset(); $('ai-recipe-form').reset(); $('consume-form').reset(); $('suggest-recipe').textContent = '產生配方草稿'; $('ai-warnings').hidden = true; $('ai-error').hidden = true; $('recipe-list').innerHTML = ''; $('recipe-ingredients').innerHTML = ''; $('recipe-leftover-ingredients').innerHTML = ''; $('consume-ingredients').innerHTML = ''; $('consumption-history').innerHTML = ''; } };
}
