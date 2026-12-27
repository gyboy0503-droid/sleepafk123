import { UNITS, ORDER_STATUS, orderPreview, inventorySummary, taipeiDate, datePlus, findIngredientByBarcode, normalizeBarcode } from './operations.js';
import { initializeBarcode } from './barcode.js';
import { isDishPublished } from './leftovers-domain.js';

export function initializeCommerce({ $, esc, getState, transact, toast, confirm, setPage, time, ready, hasRole, applyPermissions }) {
  let orderFilter = 'active', stockFilter = 'all', stockMode = null, orderId = crypto.randomUUID(), menuKey = '';
  const money = n => 'NT$ ' + n.toLocaleString('zh-TW');
  const availableMenu = () => (getState().menu || []).filter(d => isDishPublished(d));
  const currentItems = () => availableMenu().map(d => ({ menuId: d.id, quantity: Number($('qty-' + d.id)?.value || 0) })).filter(i => i.quantity > 0);
  function renderMenu() {
    const dishes = availableMenu(), key = JSON.stringify(dishes);
    if (key === menuKey) return;
    const quantities = Object.fromEntries(currentItems().map(i => [i.menuId, i.quantity]));
    menuKey = key;
    $('menu-picker').innerHTML = dishes.length ? dishes.map(d => `<div class="menu-item"><div><strong>${esc(d.name)}</strong><p>${esc(d.description)} · ${money(d.price)}</p></div><label for="qty-${esc(d.id)}">份數<select id="qty-${esc(d.id)}">${Array.from({ length: 21 }, (_, i) => `<option value="${i}"${quantities[d.id] === i ? ' selected' : ''}>${i}</option>`).join('')}</select></label></div>`).join('') : '<p class="field-note">目前沒有供應中的餐點，請廚師先建立菜單配方。</p>';
  }
  function renderPreview() {
    const items = currentItems();
    if (!items.length) { $('order-preview').innerHTML = '<p class="secondary">選擇餐點後，會列出總額與需要的食材。</p>'; $('create-order').disabled = true; return; }
    try {
      const p = orderPreview(getState(), items);
      const limited = (p.limits || []).filter(limit => limit.remaining != null);
      $('order-preview').innerHTML = `<div class="order-total"><span>訂單總額</span><strong>${money(p.total)}</strong></div><div class="requirements">${p.requirements.map(r => `<p class="${r.shortage ? 'form-error' : ''}"><span>${esc(r.name)} ${r.required} ${esc(r.unit)}</span><span>${r.shortage ? `不足 ${r.shortage} ${esc(r.unit)}` : `可用 ${r.available} ${esc(r.unit)}`}</span></p>`).join('')}${limited.map(limit => `<p class="${limit.shortage ? 'form-error' : ''}"><span>${esc(limit.name)} · 今日剩餘上限</span><span>${limit.remaining} 份${limit.shortage ? ' · 本次超出上限' : ''}</span></p>`).join('')}</div>${p.requirements.some(r => r.shortage) ? '<p class="form-error">食材不足，請減少份數或先補貨。</p>' : ''}${limited.some(limit => limit.shortage) ? '<p class="form-error">今日供應上限不足，請減少份數；補貨不會增加今日上限。</p>' : ''}`;
      $('create-order').disabled = !p.sufficient || !ready() || !hasRole('admin', 'waiter');
    } catch (error) { $('order-preview').textContent = error.message; $('create-order').disabled = true; }
  }
  function renderOrders() {
    renderMenu();
    const state = getState(), active = state.orders.filter(o => !['served', 'cancelled'].includes(o.status));
    $('order-count').textContent = `${active.length} 張處理中`;
    const orders = state.orders.filter(o => orderFilter === 'all' || (orderFilter === 'active' ? !['served', 'cancelled'].includes(o.status) : o.status === orderFilter));
    const next = { confirmed: ['preparing', '開始製作'], preparing: ['ready', '備餐完成'], ready: ['served', '確認已送達'] };
    $('order-list').innerHTML = orders.length ? orders.map(o => {
      const transition = next[o.status], canTransition = transition && (hasRole('admin') || (transition[0] === 'served' ? hasRole('waiter') : hasRole('chef')));
      const canCancel = o.status === 'confirmed' && hasRole('admin', 'waiter');
      const snapshots = hasRole('admin', 'chef') ? o.items.filter(item => item.recipeSnapshot).map(item => {
        const recipe = item.recipeSnapshot, ingredients = recipe.ingredients || [];
        return `<details class="chef-order-recipe"><summary>接單時的製作配方 · ${esc(item.name)} × ${item.quantity} 份</summary><p class="field-note">保留接單當時的作法與材料，今日餐點下架或配方修改後仍可查閱。訂單已預扣材料，請勿再次領用；開始製作仍核對原批次效期。</p><ul>${Object.entries(recipe.recipe || {}).map(([id, quantity]) => { const ingredient = ingredients.find(i => i.id === id); const required = Math.round(quantity * item.quantity / recipe.baseServings * 1000000) / 1000000; return `<li>${esc(ingredient?.name || id)} ${required.toLocaleString('zh-TW', { maximumFractionDigits: 6 })} ${esc(ingredient?.unit || '')}</li>`; }).join('')}</ul><p>${esc(recipe.description || '接單時尚未填寫作法，請由主廚核對。')}</p></details>`;
      }).join('') : '';
      return `<article class="order-card"><div class="order-card-head"><div><strong class="order-number">${esc(o.number)}</strong><span class="table-chip">第 ${o.table} 桌</span>${o.source === 'customer' ? '<span class="customer-order-label">客戶點餐</span>' : ''}</div><span class="tag tag-${o.status}">${ORDER_STATUS[o.status]}</span></div><ul class="order-items">${o.items.map(i => `<li><span>${esc(i.name)} × ${i.quantity}</span><span>${money(i.price * i.quantity)}</span></li>`).join('')}</ul>${snapshots}${o.notes ? `<p class="order-note">備註：${esc(o.notes)}</p>` : ''}<div class="order-bottom"><strong>${money(o.total)}</strong><span>${esc(o.staff)} · ${time(o.createdAt)}</span></div>${canTransition || canCancel ? `<div class="order-actions">${canTransition ? `<button class="button button-primary" data-order="${esc(o.id)}" data-next="${transition[0]}">${transition[1]}</button>` : ''}${canCancel ? `<button class="button button-secondary" data-order="${esc(o.id)}" data-next="cancelled">取消並回補食材</button>` : ''}</div>` : ''}</article>`;
    }).join('') : '<div class="empty-panel"><span aria-hidden="true">▤</span><h3>這個狀態還沒有訂單</h3><p>已接單餐點會顯示在這裡，依你的工作角色接力完成。</p></div>';
    renderPreview();
    applyPermissions();
  }
  function renderInventory() {
    const state = getState(), today = taipeiDate(), search = $('inventory-search').value.trim();
    const summary = inventorySummary(state).filter(i => (i.name.includes(search) || search && i.barcode?.includes(search)) && (stockFilter === 'all' || stockFilter === 'low' && i.low || stockFilter === 'expiring' && i.nearExpiry > 0 || stockFilter === 'expired' && i.expired > 0));
    $('inventory-list').innerHTML = summary.length ? summary.map(i => `<article class="ingredient-card"><div class="ingredient-head"><div><h3>${esc(i.name)}</h3><p>${i.category === 'seasoning' ? '調味料' : '食材'} · 補貨門檻 ${i.minStock} ${esc(i.unit)}</p></div><div class="stock-amount"><strong>${i.available}</strong><span>${esc(i.unit)} 可用</span></div></div><div class="stock-badges">${i.low ? '<span class="tag tag-pending">待補貨</span>' : '<span class="tag tag-done">庫存足夠</span>'}${i.nearExpiry ? `<span class="tag tag-pending">三日內到期 ${i.nearExpiry} ${esc(i.unit)}</span>` : ''}${i.expired ? `<span class="tag tag-expired">已過期 ${i.expired} ${esc(i.unit)}</span>` : ''}</div><p class="ingredient-barcode">商品條碼：${i.barcode ? esc(i.barcode) : '尚未綁定（補貨時可填寫）'}</p><p class="secondary">最近最後可用日：${i.nextExpiry || '無可用批次'}</p><div class="ingredient-actions"><button data-stock="receiveStock" data-ingredient="${esc(i.id)}">補貨</button><button data-stock="setMinStock" data-ingredient="${esc(i.id)}">調整門檻</button></div><details><summary>查看 ${i.lots.length} 個批次與耗損扣減</summary><div class="lot-list">${[...i.lots].sort((a, b) => a.expiresAt.localeCompare(b.expiresAt)).map(l => `<div class="lot-row"><div><strong>${l.quantity} ${esc(i.unit)}</strong><p>最後可用日 ${esc(l.expiresAt)}${l.expiresAt < today ? ' · 已過期' : ''}</p><small>${esc(l.note || '補貨批次')}</small></div>${l.quantity > 0 ? `<button data-stock="wasteStock" data-lot="${esc(l.id)}">耗損扣減</button>` : '<span class="secondary">已用完</span>'}</div>`).join('')}</div></details></article>`).join('') : '<div class="empty-panel"><h3>沒有符合條件的食材</h3><p>試著變更搜尋或篩選條件。</p></div>';
    $('stock-history').innerHTML = state.stockHistory.length ? `<p class="secondary">顯示最近 ${Math.min(50, state.stockHistory.length)} 筆；下載資料包含完整紀錄。</p>` + state.stockHistory.slice(0, 50).map(e => `<article class="ledger-row"><div><strong>${esc(state.ingredients.find(i => i.id === e.ingredientId)?.name || '食材')} · ${esc(e.action)}</strong><p>${esc(e.staff)} · ${time(e.time)}${e.orderId ? ' · ' + esc(state.orders.find(o => o.id === e.orderId)?.number || '') : ''}${e.note ? ' · ' + esc(e.note) : ''}</p></div><div class="ledger-amount ${e.delta > 0 ? 'stock-in' : ''}"><strong>${e.delta > 0 ? '+' : ''}${e.delta} ${esc(state.ingredients.find(i => i.id === e.ingredientId)?.unit || '')}</strong><small>該批次剩餘 ${e.balance}</small></div></article>`).join('') : '<p class="secondary">尚無庫存異動；初始示範庫存列在食材批次中。</p>';
    applyPermissions();
  }
  function openStock(mode, id, prefill = {}) {
    if (!hasRole('admin', 'warehouse')) { toast('此帳號只能查看庫存，請由倉管管理食材。'); return; }
    if (!ready()) { toast('請先讀取資料。'); return; }
    const state = getState(), ingredient = state.ingredients.find(i => i.id === id), lot = state.lots.find(l => l.id === id);
    stockMode = { type: mode, id, scannedBarcode: prefill.barcode || '' };
    const quantity = (label = '入庫數量') => `<label for="stock-quantity">${label}</label><input id="stock-quantity" type="number" min="${mode === 'wasteStock' ? '0.000001' : '1'}" max="1000000" step="${mode === 'wasteStock' ? '0.000001' : '1'}" value="1" required>`;
    const expiry = `<label for="stock-expiry">最後可用日</label><input id="stock-expiry" type="date" min="${taipeiDate()}" value="${datePlus(taipeiDate(), 7)}" required><p class="field-note">日期依台灣時間判斷，當天仍可用；每次補貨建立新批次。</p>`;
    if (mode === 'addIngredient') {
      $('stock-dialog-title').textContent = '新增食材';
      $('stock-fields').innerHTML = `<label for="stock-name">食材／調味料名稱</label><input id="stock-name" maxlength="40" required><label for="stock-category">分類</label><select id="stock-category"><option value="ingredient">食材</option><option value="seasoning">調味料</option></select><label for="stock-unit">單位</label><select id="stock-unit">${UNITS.map(u => `<option>${u}</option>`).join('')}</select>${quantity('初始入庫量')}<label for="stock-min">補貨門檻</label><input id="stock-min" type="number" min="0" max="1000000" value="10" required>${expiry}`;
    } else if (mode === 'receiveStock') {
      $('stock-dialog-title').textContent = '補貨入庫';
      $('stock-fields').innerHTML = `<label for="stock-ingredient">食材</label><select id="stock-ingredient">${state.ingredients.map(i => `<option value="${esc(i.id)}"${id === i.id ? ' selected' : ''}>${esc(i.name)}（${esc(i.unit)}）</option>`).join('')}</select>${quantity()}${expiry}<label for="stock-note">批次備註（選填）</label><input id="stock-note" maxlength="120" placeholder="例如：今日配送">`;
    } else if (mode === 'wasteStock' && lot) {
      const item = state.ingredients.find(i => i.id === lot.ingredientId);
      $('stock-dialog-title').textContent = '記錄耗損扣減';
      $('stock-fields').innerHTML = `<p>${esc(item.name)} · 最後可用日 ${esc(lot.expiresAt)}<br>該批次剩餘 ${lot.quantity} ${esc(item.unit)}</p>${quantity('扣減數量')}<label for="stock-reason">扣減原因</label><input id="stock-reason" maxlength="120" placeholder="例如：過期報廢、掉落、試菜耗損" required>`;
      $('stock-quantity').max = lot.quantity;
    } else if (mode === 'setMinStock' && ingredient) {
      $('stock-dialog-title').textContent = '調整補貨門檻';
      $('stock-fields').innerHTML = `<p>${esc(ingredient.name)}（${esc(ingredient.unit)}）</p><label for="stock-min">低於多少時提醒補貨？</label><input id="stock-min" type="number" min="0" max="1000000" value="${ingredient.minStock}" required>`;
    } else return;
    if (['addIngredient', 'receiveStock'].includes(mode)) {
      const barcode = prefill.barcode ?? ingredient?.barcode ?? '';
      $('stock-fields').insertAdjacentHTML('beforeend', `<label for="stock-barcode">商品條碼（選填）</label><input id="stock-barcode" type="text" maxlength="64" autocomplete="off" spellcheck="false" value="${esc(barcode)}" placeholder="保留商品包裝上的完整條碼"><p class="field-note">條碼只用來查找食材，不會自動換算包裝重量或入庫量。同一條碼只能綁定一項食材；留空可移除綁定。</p>${mode === 'addIngredient' && barcode && state.ingredients.length ? '<button id="stock-link-existing" type="button" class="button button-secondary">這是已有食材：綁定條碼並補貨</button>' : ''}`);
      if (prefill.barcode) $('stock-fields').insertAdjacentHTML('afterbegin', `<p class="barcode-result" role="status">${mode === 'receiveStock' ? `已找到 ${esc(ingredient.name)}，請確認本次補貨量與效期。` : '這個條碼尚未綁定食材。請填寫名稱、單位、實際數量及效期，確認後才會新增。'}</p>`);
    }
    $('stock-form-error').hidden = true; $('stock-dialog').showModal();
  }
  $('menu-picker').addEventListener('change', renderPreview);
  $('order-form').addEventListener('submit', async event => {
    event.preventDefault(); $('order-error').hidden = true;
    if (!hasRole('admin', 'waiter')) return;
    try { await transact({ type: 'createOrder', data: { id: orderId, table: Number($('order-table').value), items: currentItems(), notes: $('order-notes').value } }); orderId = crypto.randomUUID(); $('order-form').reset(); renderPreview(); toast('已接單並預扣食材，外場已建立送餐待辦'); }
    catch (error) { $('order-error').textContent = error.message; $('order-error').hidden = false; }
  });
  $('order-list').addEventListener('click', async event => {
    const button = event.target.closest('[data-order]'); if (!button) return;
    const order = getState().orders.find(o => o.id === button.dataset.order); if (!order) return;
    const next = button.dataset.next;
    if (next === 'cancelled' && !await confirm('取消這張訂單？', `${order.number} 的預扣食材將回補原批次，訂單與異動紀錄會保留。`)) return;
    if (next === 'served' && !await confirm('餐點已送達？', `請確認 ${order.number} 已送至第 ${order.table} 桌；這會同時完成外場送餐待辦。`)) return;
    try { await transact({ type: 'transitionOrder', data: { orderId: order.id, expectedStatus: order.status, status: next } }); toast('訂單已更新為' + ORDER_STATUS[next]); } catch (error) { toast(error.message); }
  });
  $('order-filters').addEventListener('click', event => { const b = event.target.closest('[data-order-filter]'); if (!b) return; orderFilter = b.dataset.orderFilter; $('order-filters').querySelectorAll('button').forEach(x => x.classList.toggle('active', x === b)); renderOrders(); });
  $('inventory-filters').addEventListener('click', event => { const b = event.target.closest('[data-stock-filter]'); if (!b) return; stockFilter = b.dataset.stockFilter; $('inventory-filters').querySelectorAll('button').forEach(x => x.classList.toggle('active', x === b)); renderInventory(); });
  $('inventory-search').addEventListener('input', renderInventory);
  $('add-ingredient').addEventListener('click', () => openStock('addIngredient'));
  $('receive-stock').addEventListener('click', () => openStock('receiveStock'));
  $('inventory-list').addEventListener('click', event => { const b = event.target.closest('[data-stock]'); if (b) openStock(b.dataset.stock, b.dataset.ingredient || b.dataset.lot); });
  $('close-stock').addEventListener('click', () => $('stock-dialog').close());
  $('stock-fields').addEventListener('click', event => {
    if (!event.target.closest('#stock-link-existing')) return;
    let barcode;
    try { barcode = normalizeBarcode($('stock-barcode').value, true); }
    catch (error) { $('stock-form-error').textContent = error.message; $('stock-form-error').hidden = false; return; }
    $('stock-dialog').close(); openStock('receiveStock', getState().ingredients[0]?.id, { barcode });
    $('stock-fields').querySelector('.barcode-result').textContent = '請選擇這個商品對應的已有食材；確認後會綁定條碼並保存本次補貨。';
  });
  $('stock-fields').addEventListener('change', event => {
    if (event.target.id !== 'stock-ingredient' || !stockMode) return;
    const ingredient = getState().ingredients.find(i => i.id === event.target.value);
    const scanned = stockMode.scannedBarcode, scannedIngredient = scanned && findIngredientByBarcode(getState(), scanned);
    $('stock-barcode').value = scanned && !scannedIngredient ? scanned : ingredient?.barcode || '';
    const result = $('stock-fields').querySelector('.barcode-result');
    if (result) result.textContent = `目前選擇 ${ingredient?.name || '食材'}，請確認商品、補貨量與效期。`;
  });
  $('stock-form').addEventListener('submit', async event => {
    event.preventDefault(); if (!stockMode) return; $('stock-form-error').hidden = true;
    const mode = stockMode.type, number = id => Number($(id).value);
    let data;
    if (mode === 'addIngredient') data = { name: $('stock-name').value, category: $('stock-category').value, unit: $('stock-unit').value, quantity: number('stock-quantity'), minStock: number('stock-min'), expiresAt: $('stock-expiry').value, barcode: $('stock-barcode').value };
    if (mode === 'receiveStock') data = { ingredientId: $('stock-ingredient').value, quantity: number('stock-quantity'), expiresAt: $('stock-expiry').value, note: $('stock-note').value, barcode: $('stock-barcode').value };
    if (mode === 'wasteStock') data = { lotId: stockMode.id, quantity: number('stock-quantity'), reason: $('stock-reason').value };
    if (mode === 'setMinStock') data = { ingredientId: stockMode.id, minStock: number('stock-min') };
    try { await transact({ type: mode, data }); $('stock-dialog').close(); toast('已保存食材異動'); }
    catch (error) { $('stock-form-error').textContent = error.message; $('stock-form-error').hidden = false; }
  });
  $('export-data').addEventListener('click', () => {
    if (!ready()) { toast('請先讀取資料。'); return; }
    const data = structuredClone(getState()); delete data.requests;
    const url = URL.createObjectURL(new Blob([JSON.stringify({ exportedAt: new Date().toISOString(), ...data }, null, 2)], { type: 'application/json' }));
    const a = document.createElement('a'); a.href = url; a.download = '接得住-營運資料-' + taipeiDate() + '.json'; a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000); toast('已下載食材、配方、訂單與服務紀錄');
  });
  const scanner = initializeBarcode({ $, ready, hasRole, toast, onBarcode(barcode) {
    const ingredient = findIngredientByBarcode(getState(), barcode);
    if (ingredient) {
      stockFilter = 'all'; $('inventory-search').value = barcode;
      $('inventory-filters').querySelectorAll('button').forEach(button => button.classList.toggle('active', button.dataset.stockFilter === 'all'));
      renderInventory(); openStock('receiveStock', ingredient.id, { barcode });
    } else openStock('addIngredient', undefined, { barcode });
  } });
  return { render() { renderOrders(); renderInventory(); }, reset() { scanner.clear(); $('stock-dialog').close(); stockMode = null; orderId = crypto.randomUUID(); $('order-form').reset(); }, onPageChange: scanner.onPageChange, summary: () => inventorySummary(getState()), statuses: ORDER_STATUS };
}
