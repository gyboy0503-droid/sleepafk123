import { initializeMemberUI } from './member-ui.js';
import { isValidTableNumber } from './table-timers-domain.js';
import { isMenuImageUrl } from './menu-images.js';
import { BRANCHES, DEFAULT_BRANCH, branchWithId, branchPath } from './branches.js';

const $ = id => document.getElementById(id);
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = value => `NT$ ${Number(value || 0).toLocaleString('zh-TW', { maximumFractionDigits: 2 })}`;
const storageKey = 'jiedezhu.customer.order.v1';
let menu = [], version = null, cart = new Map(), pending = null, loading = false, sending = false, menuReady = false, draft = null;
let savedTable = '', savedNotes = '';
let tableNumbers = [], checkingTables = false;
let menuFilter = 'all', categoryFilter = 'all';
let memberUI = null;
let customerBranch = DEFAULT_BRANCH;
let customerBranches = BRANCHES.slice(0, 1);
const menuPath = (path, branchId = customerBranch) => branchId === DEFAULT_BRANCH ? path : branchPath(path, branchId);
const failedMenuImages = new Set();
const uncertainMessage = '尚未確認送單結果。請重試確認同一筆訂單；餐點、桌號與備註會先保留，避免重複送單。';

function setTableChoices(numbers) {
  const select = $('customer-table');
  const selected = pending?.payload.table ?? Number(savedTable);
  const options = pending && !numbers.includes(selected) ? [...numbers, selected] : numbers;
  const values = options.map(String);
  if (values.length !== select.options.length - 1 || values.some((value, index) => select.options[index + 1].value !== value)) {
    select.replaceChildren(new Option('請選擇桌號', ''), ...options.map(table => new Option(`${String(table).padStart(2, '0')} 桌`, String(table))));
  }
  if (numbers.length && !pending && !numbers.includes(selected)) savedTable = '';
  select.value = options.includes(selected) ? String(selected) : '';
}

function message(id, text = '', error = false) {
  $(id).textContent = text;
  $(id).hidden = !text;
  if (id === 'menu-notice') $(id).classList.toggle('error', error);
}

function persist() {
  try {
    sessionStorage.setItem(storageKey, JSON.stringify({ branchId: customerBranch, cart: [...cart.values()], table: savedTable, notes: $('customer-notes').value, pending }));
    return true;
  } catch { return false; }
}

function restore() {
  try {
    const saved = JSON.parse(sessionStorage.getItem(storageKey) || 'null');
    if (!saved || typeof saved !== 'object') return;
    customerBranch = branchWithId(saved.branchId)?.id ?? DEFAULT_BRANCH;
    if (Array.isArray(saved.cart)) for (const item of saved.cart) {
      if (typeof item.id === 'string' && Number.isInteger(item.quantity) && item.quantity >= 1 && item.quantity <= 20 && typeof item.name === 'string' && Number.isFinite(item.price) && item.price >= 0) cart.set(item.id, { id: item.id, quantity: item.quantity, name: item.name, price: item.price });
    }
    savedTable = isValidTableNumber(Number(saved.table)) ? String(Number(saved.table)) : '';
    savedNotes = typeof saved.notes === 'string' ? saved.notes.slice(0, 200) : '';
    const attempt = saved.pending;
    if (attempt && /^[0-9a-f-]{36}$/i.test(attempt.payload?.requestId || '') && Number.isInteger(attempt.payload.version) && isValidTableNumber(attempt.payload.table) && Array.isArray(attempt.payload.items) && attempt.payload.items.length && attempt.payload.items.every(i => typeof i.menuId === 'string' && Number.isInteger(i.quantity) && i.quantity > 0 && i.quantity <= 20) && typeof attempt.payload.notes === 'string' && Array.isArray(attempt.displayItems) && attempt.displayItems.every(i => typeof i.name === 'string' && Number.isFinite(i.price) && i.price >= 0 && Number.isInteger(i.quantity) && i.quantity > 0) && Number.isFinite(attempt.total)) {
      pending = attempt;
      customerBranch = branchWithId(attempt.branchId)?.id ?? DEFAULT_BRANCH;
      savedTable = String(pending.payload.table);
      savedNotes = pending.payload.notes;
      cart = new Map(pending.payload.items.map((item, index) => [item.menuId, { id: item.menuId, quantity: item.quantity, name: pending.displayItems[index]?.name || '餐點', price: pending.displayItems[index]?.price || 0 }]));
    }
  } catch { /* Unavailable or old saved data is ignored. */ }
  if (pending) setTableChoices(tableNumbers);
  $('customer-notes').value = savedNotes;
  if (pending) message('order-message', uncertainMessage);
}

function getMenuItem(id) { return menu.find(item => item.id === id); }
function cartItems() { return [...cart.values()]; }
function cartTotal(items = cartItems()) { return Math.round(items.reduce((sum, item) => sum + item.price * item.quantity, 0) * 100) / 100; }
function validCart() { return menuReady && cart.size > 0 && cartItems().every(item => { const dish = getMenuItem(item.id); return dish && dish.available && item.quantity <= dish.maxQuantity; }); }
function lockInputs() { return Boolean(pending) || sending || Boolean(memberUI?.isBusy()); }

async function loadBranches() {
  try {
    const response = await fetchTimed('/api/public/branches');
    if (!response.ok) return;
    const data = await response.json();
    const known = BRANCHES.filter(branch => Array.isArray(data.branches) && data.branches.some(item => item.id === branch.id));
    if (!known.length) return;
    customerBranches = known;
    const select = $('customer-branch');
    select.replaceChildren(...known.map(branch => new Option(branch.name + '・' + branch.road, branch.id)));
    select.value = customerBranch;
    $('customer-branch-field').hidden = known.length <= 1;
  } catch { /* The selected branch can still load if the list is temporarily unavailable. */ }
}

async function switchCustomerBranch(event) {
  const select = event.target;
  const next = customerBranches.find(branch => branch.id === select.value);
  select.value = customerBranch;
  if (!next || next.id === customerBranch || lockInputs() || loading) return;
  if (cart.size && !window.confirm('切換至' + next.name + '會清空目前購物車。要切換分店嗎？')) return;
  customerBranch = next.id;
  select.value = customerBranch;
  menu = []; version = null; menuReady = false; cart.clear(); draft = null;
  tableNumbers = []; savedTable = '';
  $('customer-notes').value = '';
  setTableChoices([]);
  menuFilter = 'all'; categoryFilter = 'all'; $('menu-search').value = '';
  message('order-message');
  persist(); render();
  await loadMenu();
}

function iconFor(name) {
  if (/飯|米/.test(name)) return '🍚';
  if (/吐司|麵包|堡|三明治/.test(name)) return '🥪';
  if (/麵|粉/.test(name)) return '🍜';
  if (/湯/.test(name)) return '🥣';
  if (/蛋糕|甜|布丁/.test(name)) return '🍰';
  if (/茶|咖啡|飲|汁/.test(name)) return '☕';
  if (/沙拉|青菜|蔬|菜/.test(name)) return '🥬';
  if (/魚|蝦|海鮮/.test(name)) return '🍤';
  return '🍽️';
}

function quantityControl(item, quantity, locked, area) {
  const limit = item?.maxQuantity ?? 0, id = item?.id;
  return `<div class="quantity-control" aria-label="${esc(item?.name || '餐點')}份數"><button type="button" data-action="decrease" data-menu-id="${esc(id)}" data-area="${area}" aria-label="減少${esc(item?.name)}份數" ${quantity <= 0 || locked ? 'disabled' : ''}>−</button><output aria-label="${esc(item?.name)}已選份數">${quantity}</output><button class="add" type="button" data-action="increase" data-menu-id="${esc(id)}" data-area="${area}" aria-label="增加${esc(item?.name)}份數" ${quantity >= limit || !item?.available || locked ? 'disabled' : ''}>＋</button></div>`;
}

function renderMenu() {
  const query = $('menu-search').value.trim().toLocaleLowerCase();
  const filtered = menu.filter(item => `${item.name} ${item.description} ${item.promotionText}`.toLocaleLowerCase().includes(query)
    && (categoryFilter === 'all' || item.category === categoryFilter)
    && (menuFilter !== 'available' || item.available)
    && (menuFilter !== 'selected' || cart.has(item.id))
    && (menuFilter !== 'favorites' || memberUI?.isFavorite(item.id)));
  const availableCount = menu.filter(item => item.available).length;
  $('menu-count').textContent = menuReady ? `${availableCount} 道供應中` : '菜單暫未連線';
  $('filter-all-count').textContent = menu.length;
  $('filter-available-count').textContent = availableCount;
  $('filter-selected-count').textContent = menu.filter(item => cart.has(item.id)).length;
  $('filter-favorites-count').textContent = menu.filter(item => memberUI?.isFavorite(item.id)).length;
  for (const button of document.querySelectorAll('[data-menu-filter]')) {
    const active = button.dataset.menuFilter === menuFilter;
    button.classList.toggle('active', active);
    button.setAttribute('aria-pressed', String(active));
  }
  for (const button of document.querySelectorAll('[data-menu-category]')) { const active = button.dataset.menuCategory === categoryFilter; button.classList.toggle('active', active); button.setAttribute('aria-pressed', String(active)); }
  $('menu-results').textContent = menuReady && (query || menuFilter !== 'all' || categoryFilter !== 'all') ? `顯示 ${filtered.length} 道餐點` : '';
  const featured = menuReady ? filtered.filter(item => item.featured && item.available && item.maxQuantity > 0) : [];
  $('leftover-recommendations').hidden = !featured.length;
  $('leftover-menu-grid').innerHTML = featured.map(renderMenuCard).join('');
  if (!menuReady && !menu.length) {
    $('menu-grid').innerHTML = '<div class="menu-empty"><span class="empty-state-icon" aria-hidden="true">↻</span><strong>菜單連線暫時中斷</strong><p>你的點餐清單會保留，重新連線後再繼續。</p><button type="button" class="empty-state-action" data-menu-retry>重新讀取菜單</button></div>';
    return;
  }
  $('menu-grid').innerHTML = filtered.length ? filtered.filter(item => !featured.includes(item)).map(renderMenuCard).join('') : `<div class="menu-empty"><span class="empty-state-icon" aria-hidden="true">${menuFilter === 'favorites' ? '♡' : menuFilter === 'selected' && !query ? '＋' : '⌕'}</span><strong>${query ? '沒有找到這道餐點' : menuFilter === 'favorites' ? memberUI?.hasMember() ? '把喜歡的餐點留下來' : '登入會員，收藏你的喜歡' : menuFilter === 'selected' ? '還沒有選擇餐點' : '目前沒有符合條件的餐點'}</strong><p>${query ? '試試其他名字，或查看完整菜單。' : menuFilter === 'favorites' ? '點餐點卡片上的愛心，下次就能快速找到。' : menuFilter === 'selected' ? '回到全部餐點，把喜歡的加入清單。' : '試試其他分類，或洽服務人員確認今日供應。'}</p>${menuFilter === 'favorites' && !memberUI?.hasMember() ? '<button type="button" class="empty-state-action" data-open-member>登入會員</button>' : menu.length ? '<button type="button" class="empty-state-action" data-menu-reset>查看全部餐點</button>' : ''}</div>`;
}

function renderMenuCard(item) {
  const quantity = cart.get(item.id)?.quantity || 0, available = item.available && item.maxQuantity > 0, index = menu.indexOf(item), favorite = memberUI?.isFavorite(item.id) || false;
  const category = item.category === 'food' ? '食物' : item.category === 'drink' ? '飲料' : '店家待分類';
  const photo = isMenuImageUrl(item.imageUrl) && !failedMenuImages.has(item.imageUrl);
  return `<article class="menu-card ${quantity ? 'selected' : ''} ${available ? '' : 'sold-out'}" data-menu-id="${esc(item.id)}"><div class="dish-illustration dish-color-${index % 4}${photo ? ' has-photo' : ''}"><span class="dish-index">${item.featured ? '今日限定' : `餐點 ${String(index + 1).padStart(2, '0')}`} · ${category}</span>${photo ? `<img class="dish-photo" src="${esc(item.imageUrl)}" alt="${esc(item.name)}" loading="lazy" decoding="async">` : ''}<span class="dish-icon" aria-hidden="true"${photo ? ' hidden' : ''}>${iconFor(item.name)}</span><button type="button" class="dish-favorite ${favorite ? 'active' : ''}" data-member-favorite="${esc(item.id)}" aria-pressed="${favorite}" aria-label="${favorite ? '取消收藏' : '收藏'}${esc(item.name)}" ${lockInputs() || memberUI?.isFavoriteBusy() ? 'disabled' : ''}>${favorite ? '♥' : '♡'}</button>${available ? '' : '<span class="sold-out-tag">暫時售罄</span>'}${quantity ? `<span class="dish-selected-tag">✓ 已選 ${quantity} 份</span>` : ''}</div><div class="card-body"><h3>${esc(item.name)}</h3><p class="dish-description">${esc(item.promotionText || item.description || '選一份喜歡的，讓這一餐更剛好。')}</p><div class="card-bottom"><span class="dish-price"><small>NT$</small>${Number(item.price).toLocaleString('zh-TW', { maximumFractionDigits: 2 })}</span>${available ? quantityControl(item, quantity, lockInputs() || !menuReady, 'menu') : '<span class="card-unavailable">暫不供應</span>'}</div></div></article>`;
}

function renderCart() {
  const items = cartItems(), quantity = items.reduce((sum, item) => sum + item.quantity, 0), locked = lockInputs();
  $('cart-count').textContent = quantity;
  $('cart-count').setAttribute('aria-label', `已選 ${quantity} 份`);
  $('cart-total').textContent = money(pending ? pending.total : cartTotal());
  $('mobile-cart-count').textContent = quantity;
  $('mobile-cart-total').textContent = money(pending ? pending.total : cartTotal());
  $('mobile-cart-table').textContent = $('customer-table').value ? `送到 ${String($('customer-table').value).padStart(2, '0')} 桌` : '下一步：選擇桌號';
  $('mobile-cart').setAttribute('aria-label', `查看點餐清單，${quantity} 份，${money(pending ? pending.total : cartTotal())}，${$('mobile-cart-table').textContent}`);
  $('notes-count').textContent = `${$('customer-notes').value.length} / 200`;
  $('mobile-cart').hidden = !quantity;
  $('cart-items').innerHTML = items.length ? items.map(item => {
    const dish = getMenuItem(item.id), valid = dish && dish.available && item.quantity <= dish.maxQuantity;
    const controls = quantityControl(dish || { id: item.id, name: item.name, maxQuantity: 0, available: false }, item.quantity, locked, 'cart');
    const warning = !locked && menuReady && !valid ? `<p class="cart-row-error">${!dish || !dish.available ? '這道餐點目前暫不供應，請移除後再確認。' : '目前可供應份數有變動，請減少份數後再確認。'}</p>` : '';
    return `<div class="cart-row" data-cart-id="${esc(item.id)}"><div class="cart-row-top"><strong>${esc(item.name)}</strong><span>${money(item.price * item.quantity)}</span></div><div class="cart-row-bottom">${controls}<button type="button" class="remove-item" data-action="remove" data-menu-id="${esc(item.id)}" ${locked ? 'disabled' : ''} aria-label="移除${esc(item.name)}">移除</button></div>${warning}</div>`;
  }).join('') : '<div class="cart-empty"><div aria-hidden="true">＋</div><strong>好菜，等你加入。</strong><p>選擇喜歡的餐點<br>就會出現在這裡。</p></div>';
  $('customer-table').disabled = locked || !tableNumbers.length;
  $('customer-branch').disabled = locked || loading;
  $('customer-notes').disabled = locked;
  $('review-order').disabled = sending || Boolean(memberUI?.isBusy()) || (!pending && (!validCart() || loading));
  $('review-order').innerHTML = sending ? '<span class="spinner" aria-hidden="true"></span>正在確認送單…' : `<span>${pending ? '重試確認送單' : '確認餐點'}</span><span aria-hidden="true">→</span>`;
  $('submit-order').disabled = sending;
  $('submit-order').innerHTML = sending ? '<span class="spinner" aria-hidden="true"></span>正在送出…' : pending ? '重試確認送單' : '確認送出';
  $('edit-order').disabled = sending;
  $('edit-order').textContent = pending ? '稍後再試' : '返回修改';
  $('close-confirm').disabled = sending;
  $('member-order-note').hidden = !memberUI || memberUI.isSessionReady();
  if (memberUI && !memberUI.isSessionReady()) {
    $('member-order-note-text').textContent = memberUI.isSessionLoading() ? '正在確認點餐身分，稍候即可繼續。' : '點餐身分暫時無法確認。你的清單仍保留，請重新連線後繼續。';
    $('member-order-note').querySelector('button').hidden = memberUI.isSessionLoading();
  }
  memberUI?.updateLock();
}

function render() { renderMenu(); renderCart(); }

async function fetchTimed(url, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try { return await fetch(url, { credentials: 'omit', cache: 'no-store', ...options, signal: controller.signal }); }
  finally { clearTimeout(timer); }
}

function readTableNumbers(data) {
  if (!Array.isArray(data.tableNumbers) || !data.tableNumbers.length || !data.tableNumbers.every(isValidTableNumber)) throw new Error('桌號尚未準備好，請稍後再試。');
  return [...new Set(data.tableNumbers)].sort((a, b) => a - b);
}

async function loadMenu({ notice = '' } = {}) {
  if (loading) return;
  loading = true;
  $('refresh-menu').disabled = true;
  $('menu-grid').setAttribute('aria-busy', 'true');
  renderCart();
  try {
    const response = await fetchTimed(menuPath('/api/public/menu'));
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || '菜單暫時無法讀取。');
    if (!Number.isInteger(data.version) || !Array.isArray(data.menu)) throw new Error('菜單內容尚未準備好，請稍後再試。');
    tableNumbers = readTableNumbers(data);
    setTableChoices(tableNumbers);
    menu = data.menu.filter(item => typeof item.id === 'string' && typeof item.name === 'string' && Number.isFinite(item.price) && item.price >= 0).map(item => ({ id: item.id, name: item.name, price: item.price, description: String(item.description || ''), imageUrl: isMenuImageUrl(item.imageUrl) ? item.imageUrl : null, category: ['food', 'drink'].includes(item.category) ? item.category : null, promotionText: String(item.promotionText || ''), featured: item.featured === true, available: item.available === true && Number(item.maxQuantity) > 0, maxQuantity: Math.max(0, Math.min(20, Number(item.maxQuantity) || 0)) }));
    failedMenuImages.clear();
    version = data.version;
    menuReady = true;
    if (!pending) for (const [id, item] of cart) { const dish = getMenuItem(id); if (dish) cart.set(id, { ...item, name: dish.name, price: dish.price }); }
    message('menu-notice', notice);
    persist();
  } catch (error) {
    menuReady = false;
    message('menu-notice', notice ? `${notice} 目前無法重新讀取菜單，請點「更新菜單」。` : error.name === 'AbortError' ? '連線逾時，購物清單仍會保留。請點「更新菜單」再試一次。' : '目前無法連上菜單，購物清單仍會保留。請點「更新菜單」再試一次。', true);
  } finally {
    loading = false;
    $('refresh-menu').disabled = false;
    $('menu-grid').setAttribute('aria-busy', 'false');
    render();
  }
}

async function checkTableUpdates() {
  if (document.hidden || checkingTables || loading || sending) return;
  checkingTables = true;
  const branchAtCheck = customerBranch;
  try {
    const response = await fetchTimed(menuPath('/api/public/tables'));
    if (!response.ok) return;
    const next = readTableNumbers(await response.json());
    if (branchAtCheck === customerBranch && next.join(',') !== tableNumbers.join(',')) await loadMenu();
  } catch { /* Keep existing choices and let the next check try again. */ }
  finally { checkingTables = false; }
}

function updateCart(id, action) {
  if (lockInputs()) return;
  const item = getMenuItem(id), previous = cart.get(id), quantity = previous?.quantity || 0;
  if (action === 'remove' || (action === 'decrease' && quantity === 1)) cart.delete(id);
  else if (action === 'decrease' && quantity > 1) cart.set(id, { ...previous, quantity: quantity - 1 });
  else if (action === 'increase' && menuReady && item?.available && quantity < item.maxQuantity) cart.set(id, { id, name: item.name, price: item.price, quantity: quantity + 1 });
  else return;
  draft = null;
  message('order-message');
  persist();
  const area = document.activeElement?.dataset.area;
  render();
  const remainingQuantity = cart.get(id)?.quantity || 0;
  $('cart-announcement').textContent = `${previous?.name || item?.name || '餐點'}${remainingQuantity ? `已選 ${remainingQuantity} 份` : '已從清單移除'}。清單共 ${cartItems().reduce((sum, value) => sum + value.quantity, 0)} 份，${money(cartTotal())}。`;
  if (area) {
    const next = document.querySelector(`[data-area="${area}"][data-action="${action}"][data-menu-id="${CSS.escape(id)}"]`);
    (next && !next.disabled ? next : document.querySelector(`[data-menu-filter="${menuFilter}"]`))?.focus({ preventScroll: true });
  }
}

function displayRows(items) {
  return items.map(item => `<div class="confirm-row"><span>${esc(item.name)} <small>× ${item.quantity} 份</small></span><span>${money(item.price * item.quantity)}</span></div>`).join('');
}

function reviewOrder(event) {
  event.preventDefault();
  if (sending || memberUI?.isBusy()) return;
  if (!pending && !validCart()) { message('order-message', '請先選擇目前供應中的餐點。'); return; }
  if (!pending && !tableNumbers.includes(Number($('customer-table').value))) { $('customer-table').reportValidity(); return; }
  draft = pending || {
    table: Number($('customer-table').value), notes: $('customer-notes').value.trim(), version,
    displayItems: cartItems().map(item => ({ name: item.name, price: item.price, quantity: item.quantity })),
    items: cartItems().map(item => ({ menuId: item.id, quantity: item.quantity })), total: cartTotal()
  };
  const table = pending ? pending.payload.table : draft.table, notes = pending ? pending.payload.notes : draft.notes;
  const destination = customerBranches.length > 1 ? branchWithId(customerBranch).name + ' ' : '';
  $('confirm-table').textContent = `送到${destination}第 ${String(table).padStart(2, '0')} 桌`;
  $('confirm-items').innerHTML = displayRows(draft.displayItems);
  $('confirm-total').textContent = money(draft.total);
  $('confirm-notes').textContent = notes ? `備註：${notes}` : '';
  $('confirm-notes').hidden = !notes;
  $('confirm-description').textContent = pending ? '重試會確認原本同一筆訂單，請保留原餐點與桌號。' : '確認桌號與餐點後，送出給餐廳。';
  message('confirm-error', pending ? uncertainMessage : '');
  renderCart();
  if (!$('confirm-dialog').open) $('confirm-dialog').showModal();
}

function newRequestId() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = [...bytes].map(value => value.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function receipt(order) {
  const statusMessages = {
    confirmed: ['餐點，接住了！', '訂單已送到餐廳，請安心等候上桌。'],
    preparing: ['餐點正在製作。', '廚房已開始備餐，請安心等候上桌。'],
    ready: ['餐點已備好。', '餐點正在等候送達，請稍候。'],
    served: ['餐點已送達。', '餐廳已確認送餐，祝你用餐愉快。'],
    cancelled: ['這筆訂單已取消。', '如需重新點餐或確認取消原因，請洽服務人員。']
  };
  const [title, description] = statusMessages[order.status] || ['訂單已確認。', '訂單已送到餐廳，目前狀態請洽服務人員。'];
  $('success-title').textContent = title;
  $('success-dialog').querySelector('.dialog-description').textContent = description;
  $('success-dialog').querySelector('.success-mark').textContent = order.status === 'cancelled' ? '−' : '✓';
  $('success-number').textContent = order.number;
  const destination = customerBranches.length > 1 ? branchWithId(customerBranch).name + ' · ' : '';
  $('success-table').textContent = `${destination}${String(order.table).padStart(2, '0')} 桌`;
  $('success-items').innerHTML = displayRows(order.items);
  $('success-total').textContent = money(order.total);
  $('success-dialog').showModal();
}

async function submitOrder() {
  if (sending || memberUI?.isBusy() || (!pending && !draft)) return;
  if (!pending) {
    pending = {
      branchId: customerBranch,
      payload: { version: draft.version, requestId: newRequestId(), table: draft.table, items: draft.items, notes: draft.notes, memberContext: memberUI?.getOrderingContext() ?? null },
      displayItems: draft.displayItems, total: draft.total, member: memberUI?.getMember() ?? null
    };
    if (!persist()) {
      pending = null;
      message('confirm-error', '瀏覽器目前無法暫存訂單。請允許此網站儲存資料，或請服務人員協助點餐。');
      return;
    }
  }
  sending = true;
  message('confirm-error');
  render();
  try {
    const response = await fetchTimed(menuPath('/api/public/orders', pending.branchId ?? DEFAULT_BRANCH), { credentials: 'same-origin', method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(pending.payload) });
    let data;
    try { data = await response.json(); } catch { throw new Error('無法確認訂單回覆。'); }
    if (!response.ok) {
      if (response.status === 409 && data.code === 'MEMBER_ORDER_ACCOUNT_CHANGED') {
        pending.accountMismatch = true;
        persist();
        $('confirm-dialog').close();
        message('order-message', '會員身分已在其他頁面變更。原訂單仍保留，請開啟右上角「會員／我的帳戶」回到原本身分，再重試同一筆訂單。');
        memberUI?.updateLock();
        return;
      }
      if (response.status === 409) {
        pending = null;
        draft = null;
        persist();
        $('confirm-dialog').close();
        message('order-message', '菜單或可供應份數已更新。你的餐點、桌號與備註仍保留，請檢查後再確認送出。');
        await loadMenu({ notice: data.error || '菜單已更新，請重新確認餐點與份數。' });
        return;
      }
      if (response.status === 400 && data.code === 'TABLE_UNAVAILABLE') {
        pending = null;
        draft = null;
        savedTable = '';
        setTableChoices(tableNumbers);
        persist();
        $('confirm-dialog').close();
        message('order-message', data.error);
        await loadMenu();
        return;
      }
      if ([400, 403, 404, 413, 415, 422].includes(response.status)) {
        pending = null;
        draft = null;
        persist();
        $('confirm-dialog').close();
        message('order-message', data.error || '這筆訂單沒有送出，請檢查內容後再試。');
        return;
      }
      const retryMessage = response.status === 429 ? '目前送單較忙，請稍後重試確認同一筆訂單。原餐點與桌號已保留。' : uncertainMessage;
      message('confirm-error', retryMessage);
      message('order-message', retryMessage);
      return;
    }
    const order = data.order;
    if (!order || typeof order.number !== 'string' || !Array.isArray(order.items) || !Number.isFinite(order.total)) throw new Error('無法確認訂單回覆。');
    pending = null;
    draft = null;
    cart.clear();
    $('customer-notes').value = '';
    message('order-message');
    persist();
    $('confirm-dialog').close();
    receipt(order);
    memberUI?.refreshOrders();
    await loadMenu();
  } catch {
    message('confirm-error', uncertainMessage);
    message('order-message', uncertainMessage);
  } finally {
    sending = false;
    render();
  }
}

document.addEventListener('error', event => {
  const image = event.target;
  if (!(image instanceof HTMLImageElement) || !image.classList.contains('dish-photo')) return;
  const source = image.getAttribute('src');
  if (isMenuImageUrl(source)) failedMenuImages.add(source);
  const frame = image.closest('.dish-illustration');
  image.remove(); frame?.classList.remove('has-photo');
  const icon = frame?.querySelector('.dish-icon'); if (icon) icon.hidden = false;
}, true);
document.addEventListener('click', event => {
  if (event.target.closest('[data-member-session-retry]')) { memberUI?.refreshSession(); return; }
  if (event.target.closest('[data-open-member]')) { memberUI?.open(); return; }
  const filter = event.target.closest('button[data-menu-filter]');
  if (filter) { menuFilter = filter.dataset.menuFilter; renderMenu(); return; }
  const category = event.target.closest('button[data-menu-category]');
  if (category) { categoryFilter = category.dataset.menuCategory; renderMenu(); return; }
  if (event.target.closest('[data-menu-reset]')) { menuFilter = 'all'; categoryFilter = 'all'; $('menu-search').value = ''; renderMenu(); $('menu-search').focus({ preventScroll: true }); return; }
  if (event.target.closest('[data-menu-retry]')) { loadMenu(); return; }
  const button = event.target.closest('button[data-action][data-menu-id]');
  if (button && !button.disabled) updateCart(button.dataset.menuId, button.dataset.action);
});
$('menu-search').addEventListener('input', renderMenu);
$('refresh-menu').addEventListener('click', () => loadMenu({ notice: '菜單已更新。請確認清單中的餐點與份數。' }));
$('customer-branch').addEventListener('change', switchCustomerBranch);
$('customer-table').addEventListener('change', () => { savedTable = $('customer-table').value; draft = null; persist(); message('order-message'); renderCart(); });
$('customer-notes').addEventListener('input', () => { draft = null; persist(); $('notes-count').textContent = `${$('customer-notes').value.length} / 200`; });
$('customer-order-form').addEventListener('submit', reviewOrder);
$('submit-order').addEventListener('click', submitOrder);
for (const id of ['edit-order', 'close-confirm']) $(id).addEventListener('click', () => { if (!sending) $('confirm-dialog').close(); });
$('confirm-dialog').addEventListener('cancel', event => { if (sending) event.preventDefault(); });
$('continue-ordering').addEventListener('click', () => { $('success-dialog').close(); $('menu-search').focus({ preventScroll: true }); $('menu').scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' }); });
restore();
memberUI = initializeMemberUI({
  getMenu: () => menu,
  getCart: cartItems,
  locked: () => Boolean(pending) || sending,
  getRecovery: () => pending?.accountMismatch ? { member: pending.member ?? null, context: pending.payload.memberContext ?? null } : null,
  onRecoveryComplete: () => { if (pending) { pending.accountMismatch = false; persist(); message('order-message', '已回到原本身分。請重試確認同一筆訂單，原餐點、桌號與備註仍保留。'); } },
  onFavoritesChange: renderMenu,
  onAccountStateChange: render,
  onReorder: async order => {
    const branch = branchWithId(order.branchId);
    if (branch && branch.id !== customerBranch) throw new Error('請先在點餐首頁切換至' + branch.name + '，再帶入這筆訂單。');
    if (pending || sending || loading) throw new Error('請先完成目前送單或菜單更新，再帶入新的餐點。');
    await loadMenu();
    if (!menuReady || pending || sending) throw new Error('目前無法確認今日菜單，原清單仍保留。請重新連線後再試。');
    const next = new Map(), skipped = [], reduced = [];
    for (const previous of order.items) {
      const dish = getMenuItem(previous.menuId);
      if (!dish || !dish.available || dish.maxQuantity < 1) { skipped.push(previous.name); continue; }
      const requested = (next.get(dish.id)?.quantity || 0) + Number(previous.quantity || 0);
      const quantity = Math.min(dish.maxQuantity, requested);
      if (quantity < requested) reduced.push(dish.name);
      if (quantity > 0) next.set(dish.id, { id: dish.id, name: dish.name, price: dish.price, quantity });
    }
    if (!next.size) throw new Error('這筆訂單的餐點目前都無法供應，原清單仍保留。請從今日菜單重新選擇。');
    cart = next; draft = null;
    savedTable = ''; $('customer-table').value = ''; $('customer-notes').value = '';
    menuFilter = 'all'; categoryFilter = 'all'; $('menu-search').value = '';
    persist(); render();
    message('order-message', `已依今日菜單帶入餐點，尚未送單。請重新確認桌號、份數與備註。${skipped.length ? ` 暫未供應，未加入：${skipped.join('、')}。` : ''}${reduced.length ? ` 份數已依目前供應減少：${[...new Set(reduced)].join('、')}。` : ''}`);
  }
});
renderCart();
void loadBranches();
void loadMenu();
setInterval(checkTableUpdates, 5000);
document.addEventListener('visibilitychange', checkTableUpdates);
window.addEventListener('focus', checkTableUpdates);

