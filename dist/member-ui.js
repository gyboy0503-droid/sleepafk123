const $ = id => document.getElementById(id);
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const money = value => `NT$ ${Number(value || 0).toLocaleString('zh-TW', { maximumFractionDigits: 2 })}`;
import { branchWithId } from './branches.js';

const statuses = { confirmed: '已接單', preparing: '製作中', ready: '待送餐', served: '已送達', cancelled: '已取消' };

export function initializeMemberUI({ getMenu, getCart, locked, getRecovery = () => null, onRecoveryComplete = () => {}, onFavoritesChange, onAccountStateChange, onReorder }) {
  let member = null, favorites = new Set(), orders = [], generation = 0;
  let busy = false, sessionLoading = false, sessionReady = false, favoritesBusy = false, ordersLoading = false;
  let sessionNeedsRefresh = false;
  let favoritesRevision = 0;
  let reorderCandidate = null;
  const dialog = $('member-dialog');

  function showMessage(text = '', error = false) {
    $('member-message').textContent = text;
    $('member-message').hidden = !text;
    $('member-message').classList.toggle('error', error);
    if (error && dialog.open && text) $('member-message').scrollIntoView({ block: 'nearest', behavior: 'instant' });
  }

  function current(account, revision) { return member?.id === account && generation === revision; }

  function applyMember(next) {
    const valid = next && typeof next.id === 'string' && typeof next.username === 'string' && typeof next.name === 'string';
    const newMember = valid ? { id: next.id, username: next.username, name: next.name } : null;
    if (newMember?.id !== member?.id) {
      generation++;
      favoritesRevision++;
      favorites.clear(); orders = []; reorderCandidate = null;
      $('member-reorder-confirm').hidden = true;
      favoritesBusy = false; ordersLoading = false;
      onFavoritesChange();
    }
    member = newMember;
    $('member-profile-name').value = member?.name || '';
    renderState();
    onAccountStateChange();
  }

  async function request(path, payload, { skipContext = false } = {}) {
    const requestAccount = member?.id;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      const response = await fetch(`/api/member/${path}`, {
        credentials: 'same-origin', cache: 'no-store', signal: controller.signal,
        headers: { ...(payload === undefined ? {} : { 'Content-Type': 'application/json' }), ...(!skipContext && requestAccount && ['favorites', 'orders', 'profile', 'password', 'logout'].includes(path) ? { 'X-Member-Context': requestAccount } : {}) },
        ...(payload === undefined ? {} : { method: 'POST', body: JSON.stringify(payload) })
      });
      const data = await response.json();
      if (!response.ok) {
        const error = new Error(data.error || (response.status === 401 ? '請重新登入會員。' : '會員功能暫時無法使用，請稍後再試。'));
        error.status = response.status;
        error.code = data.code;
        throw error;
      }
      return data;
    } catch (error) {
      if (error.name === 'AbortError') throw new Error('會員連線逾時，請確認連線後再試一次。');
      if (error instanceof TypeError || error instanceof SyntaxError) throw new Error('目前無法連上會員服務，請稍後重試。');
      throw error;
    } finally { clearTimeout(timer); }
  }

  async function reconcileError(error, account, revision) {
    if (!current(account, revision)) return true;
    if (error.status !== 401 && error.code !== 'MEMBER_ACCOUNT_CHANGED') return false;
    if (sessionLoading) sessionNeedsRefresh = true;
    else await refreshSession();
    showMessage(error.code === 'MEMBER_ACCOUNT_CHANGED' ? '會員身分已在其他頁面變更。請核對目前帳戶，再重新操作；剛才的操作沒有自動重送。' : error.message, true);
    return true;
  }

  function showTab(tab) {
    const group = ['login', 'register'].includes(tab) ? ['login', 'register'] : ['orders', 'settings'];
    for (const name of group) {
      const button = $(`member-${name}-tab`), active = name === tab;
      button.setAttribute('aria-selected', String(active));
      button.tabIndex = active ? 0 : -1;
      $(`member-${name}-panel`).hidden = !active;
    }
    showMessage();
  }

  function updateLock() {
    const orderLocked = locked(), recovery = getRecovery();
    $('member-lock-note').hidden = !orderLocked || Boolean(recovery);
    $('member-recovery').hidden = !recovery;
    if (recovery) {
      const isGuest = recovery.context === null;
      $('member-recovery-description').textContent = isGuest
        ? '這筆訂單原本以訪客送出。其他頁面的登入已改變目前身分，請先登出會員，保留原訂單再重試。'
        : `這筆訂單原本使用${recovery.member?.name ? `「${recovery.member.name}」` : '另一個會員帳戶'}。請回到原會員，再確認同一筆訂單。`;
      $('member-recovery-form').hidden = isGuest;
      $('member-recovery-guest').hidden = !isGuest;
      if (recovery.member?.username) {
        $('member-recovery-username').value = recovery.member.username;
        $('member-recovery-username').readOnly = true;
      } else $('member-recovery-username').readOnly = false;
    }
    for (const formId of ['member-login-form', 'member-register-form', 'member-profile-form', 'member-password-form']) {
      for (const field of $(formId).elements) field.disabled = busy || sessionLoading || !sessionReady || orderLocked;
    }
    for (const field of $('member-recovery-form').elements) field.disabled = busy || sessionLoading || !recovery;
    $('member-recovery-guest').disabled = busy || sessionLoading || !recovery;
    $('member-logout').disabled = busy || sessionLoading || orderLocked;
    $('member-close').disabled = busy;
    $('member-refresh-orders').disabled = ordersLoading || busy || sessionLoading;
    $('member-confirm-reorder').disabled = busy || orderLocked;
    $('member-cancel-reorder').disabled = busy;
    for (const button of document.querySelectorAll('[data-member-reorder]')) button.disabled = busy || orderLocked;
    $('member-login-submit').textContent = busy ? '正在處理…' : '登入會員';
    $('member-register-submit').textContent = busy ? '正在處理…' : '建立會員';
  }

  function renderState() {
    $('member-entry-label').textContent = member ? '我的帳戶' : '會員';
    $('member-entry').setAttribute('aria-label', member ? `我的帳戶，${member.name}` : '會員登入與註冊');
    $('member-title').textContent = member ? '你好，歡迎回來。' : '歡迎，好好吃飯。';
    $('member-subtitle').textContent = member ? '看看這一餐的進度，也把喜歡的餐點留給下一次。' : '收藏喜歡的餐點，下次點餐更順手。也可以直接以訪客點餐。';
    $('member-guest').hidden = Boolean(member);
    $('member-dashboard').hidden = !member;
    $('member-name').textContent = member?.name || '';
    $('member-username').textContent = member ? `會員帳號 · ${member.username}` : '';
    renderOrders();
    updateLock();
  }

  function orderTime(value) {
    const date = new Date(value);
    return Number.isFinite(date.getTime()) ? new Intl.DateTimeFormat('zh-TW', { timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).format(date) : '';
  }

  function renderOrders() {
    $('member-orders').setAttribute('aria-busy', String(ordersLoading));
    if (!member) { $('member-orders').innerHTML = ''; return; }
    if (ordersLoading && !orders.length) { $('member-orders').innerHTML = '<div class="member-empty">正在讀取你的訂單…</div>'; return; }
    $('member-orders').innerHTML = orders.length ? orders.map(order => {
      const status = statuses[order.status] ? order.status : 'unknown';
      return `<article class="member-order"><div class="member-order-heading"><div><strong>${esc(order.number)}</strong><time>${esc(orderTime(order.createdAt))}</time></div><span class="member-order-status status-${status}">${statuses[status] || '狀態待確認'}</span></div><p class="member-order-table">${order.branchId ? esc(branchWithId(order.branchId)?.name) + " · " : ""}${esc(String(order.table).padStart(2, '0'))} 桌 · ${order.items.reduce((sum, item) => sum + Number(item.quantity || 0), 0)} 份</p><ul>${order.items.map(item => `<li><span>${esc(item.name)} <small>× ${esc(item.quantity)}</small></span><span>${money(item.price * item.quantity)}</span></li>`).join('')}</ul>${order.notes ? `<p class="member-order-notes">備註：${esc(order.notes)}</p>` : ''}<div class="member-order-bottom"><strong>${money(order.total)}</strong><button type="button" class="secondary-button" data-member-reorder="${esc(order.id)}">再點一次<span aria-hidden="true">↗</span></button></div></article>`;
    }).join('') : '<div class="member-empty"><span aria-hidden="true">☷</span><strong>下一餐，從這裡開始。</strong><p>登入後送出的訂單會出現在這裡。<br>你可以查看狀態，或把餐點加入新的清單。</p></div>';
    updateLock();
  }

  async function refreshOrders() {
    if (!member || ordersLoading) return;
    const account = member.id, revision = generation;
    ordersLoading = true; renderOrders(); updateLock();
    try {
      const data = await request('orders');
      if (current(account, revision)) {
        orders = Array.isArray(data.orders) ? data.orders.filter(order => typeof order.id === 'string' && typeof order.number === 'string' && Array.isArray(order.items)).slice(0, 50) : [];
        renderOrders();
      }
    } catch (error) { if (!await reconcileError(error, account, revision) && current(account, revision)) showMessage(error.message, true); }
    finally { if (current(account, revision)) { ordersLoading = false; renderOrders(); updateLock(); } }
  }

  async function refreshFavorites() {
    if (!member || favoritesBusy) return;
    const account = member.id, revision = generation, favoriteVersion = favoritesRevision;
    try {
      const data = await request('favorites');
      if (current(account, revision) && favoriteVersion === favoritesRevision) { favorites = new Set(Array.isArray(data.menuIds) ? data.menuIds.filter(id => typeof id === 'string') : []); onFavoritesChange(); }
    } catch (error) { if (!await reconcileError(error, account, revision) && current(account, revision)) showMessage(error.message, true); }
  }

  async function refreshSession() {
    if (sessionLoading) return;
    sessionLoading = true;
    $('member-connection').hidden = false; $('member-connection-text').textContent = '正在確認會員狀態…'; $('member-retry-session').hidden = true;
    updateLock(); onAccountStateChange();
    try {
      const data = await request('session');
      applyMember(data.member);
      sessionReady = true;
      $('member-connection').hidden = true;
      if (member) await Promise.allSettled([refreshFavorites(), refreshOrders()]);
    } catch (error) {
      sessionReady = false;
      $('member-connection-text').textContent = error.message;
      $('member-retry-session').hidden = false;
    } finally {
      sessionLoading = false; updateLock(); onAccountStateChange();
      if (sessionNeedsRefresh) { sessionNeedsRefresh = false; queueMicrotask(refreshSession); }
    }
  }

  function canMutate(recoveryKind) {
    if (busy || sessionLoading || !sessionReady) return false;
    const recovery = getRecovery();
    if (locked() && !(recoveryKind === 'guest' && recovery?.context === null) && !(recoveryKind === 'member' && typeof recovery?.context === 'string')) {
      showMessage('原訂單的結果還沒確認，請先重試同一筆訂單，再變更會員帳戶。', true);
      return false;
    }
    return true;
  }

  async function mutate(path, payload, { recoveryKind, success } = {}) {
    if (!canMutate(recoveryKind)) return;
    const recovery = recoveryKind ? getRecovery() : null;
    const account = member?.id, revision = generation;
    busy = true; showMessage(); updateLock(); onAccountStateChange();
    try {
      const data = await request(path, payload, { skipContext: recoveryKind === 'guest' });
      if (['profile', 'password'].includes(path) && !current(account, revision)) {
        if (sessionLoading) sessionNeedsRefresh = true;
        else await refreshSession();
        showMessage('會員身分已變更，已重新核對目前帳戶。請確認帳戶後再操作，原操作不會自動重送。', true);
        return;
      }
      if (['login', 'register', 'profile', 'password'].includes(path)) {
        if (!data.member?.id) throw new Error('會員回覆尚未確認，請重新連線。');
        applyMember(data.member);
      } else if (path === 'logout') applyMember(null);
      if (recoveryKind === 'member' && member?.id !== recovery.context) throw new Error('登入的帳戶與原訂單不同。原訂單仍保留，請使用原會員帳戶。');
      if (recoveryKind) { onRecoveryComplete(); $('member-recovery-password').value = ''; }
      for (const id of ['member-login-password', 'member-register-password', 'member-register-password-confirm', 'member-current-password', 'member-new-password', 'member-new-password-confirm']) $(id).value = '';
      if (member && ['login', 'register'].includes(path)) { showTab('orders'); await Promise.allSettled([refreshFavorites(), refreshOrders()]); }
      showMessage(success || '帳戶已更新。');
    } catch (error) {
      // A lost login/logout reply may already have changed the cookie. Re-read the session before enabling new orders.
      if (['login', 'register', 'logout'].includes(path) && error.code !== 'MEMBER_ACCOUNT_CHANGED') { await refreshSession(); showMessage(error.message, true); }
      else if (!await reconcileError(error, account, revision)) showMessage(error.message, true);
    } finally { busy = false; renderState(); onAccountStateChange(); }
  }

  async function toggleFavorite(id) {
    if (!member) { open(); showMessage('登入會員，就能收藏喜歡的餐點。'); return; }
    if (favoritesBusy || busy || !getMenu().some(item => item.id === id)) return;
    const account = member.id, revision = generation, next = new Set(favorites);
    favoritesRevision++;
    if (next.has(id)) next.delete(id); else next.add(id);
    favoritesBusy = true; onFavoritesChange();
    try {
      const data = await request('favorites', { menuIds: [...next] });
      if (current(account, revision)) { favorites = new Set(Array.isArray(data.menuIds) ? data.menuIds : []); onFavoritesChange(); }
    } catch (error) {
      if (!await reconcileError(error, account, revision) && current(account, revision)) { open(); showMessage(error.message, true); }
    }
    finally {
      if (current(account, revision)) { favoritesBusy = false; onFavoritesChange(); document.querySelector(`[data-member-favorite="${CSS.escape(id)}"]`)?.focus({ preventScroll: true }); }
    }
  }

  async function reorder(order) {
    if (!member || busy || locked()) { showMessage('請先確認原訂單的送單結果，再建立新的點餐清單。', true); return; }
    busy = true; showMessage('正在確認今日菜單與可供應份數…'); updateLock(); onAccountStateChange();
    let reordered = false;
    try {
      await onReorder(order);
      reorderCandidate = null; $('member-reorder-confirm').hidden = true; dialog.close();
      reordered = true;
    } catch (error) { showMessage(error.message || '目前無法帶入餐點，請稍後重試。', true); }
    finally { busy = false; updateLock(); onAccountStateChange(); }
    if (reordered) { $('customer-table').focus({ preventScroll: true }); $('cart').scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' }); }
  }

  function open() {
    showMessage(); renderState();
    if (!dialog.open) dialog.showModal();
    if (!sessionLoading && !busy) refreshSession();
  }

  $('member-entry').addEventListener('click', open);
  $('member-close').addEventListener('click', () => { if (!busy) dialog.close(); });
  dialog.addEventListener('cancel', event => { if (busy) event.preventDefault(); });
  dialog.addEventListener('close', () => { reorderCandidate = null; $('member-reorder-confirm').hidden = true; });
  $('member-retry-session').addEventListener('click', refreshSession);
  for (const button of document.querySelectorAll('[data-member-tab]')) {
    button.addEventListener('click', () => showTab(button.dataset.memberTab));
    button.addEventListener('keydown', event => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const tabs = [...button.parentElement.querySelectorAll('[data-member-tab]')], index = tabs.indexOf(button);
      const next = event.key === 'Home' ? tabs[0] : event.key === 'End' ? tabs.at(-1) : tabs[(index + (event.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length];
      showTab(next.dataset.memberTab); next.focus();
    });
  }
  $('member-login-form').addEventListener('submit', event => { event.preventDefault(); mutate('login', { username: $('member-login-username').value.trim(), password: $('member-login-password').value }, { success: '已登入，歡迎回來。' }); });
  $('member-register-form').addEventListener('submit', event => {
    event.preventDefault();
    if ($('member-register-password').value !== $('member-register-password-confirm').value) { showMessage('兩次密碼不同，請再確認一次。', true); $('member-register-password-confirm').focus(); return; }
    mutate('register', { name: $('member-register-name').value.trim(), username: $('member-register-username').value.trim(), password: $('member-register-password').value }, { success: '會員已建立，下一餐也歡迎回來。' });
  });
  $('member-profile-form').addEventListener('submit', event => { event.preventDefault(); mutate('profile', { name: $('member-profile-name').value.trim() }, { success: '你的稱呼已更新。' }); });
  $('member-password-form').addEventListener('submit', event => {
    event.preventDefault();
    if ($('member-new-password').value !== $('member-new-password-confirm').value) { showMessage('兩次新密碼不同，請再確認一次。', true); $('member-new-password-confirm').focus(); return; }
    mutate('password', { currentPassword: $('member-current-password').value, password: $('member-new-password').value }, { success: '密碼已更新，目前仍保持登入；其他裝置需以新密碼重新登入。' });
  });
  $('member-logout').addEventListener('click', () => mutate('logout', {}, { success: '已登出會員，仍可繼續訪客點餐。' }));
  $('member-recovery-form').addEventListener('submit', event => { event.preventDefault(); mutate('login', { username: $('member-recovery-username').value.trim(), password: $('member-recovery-password').value }, { recoveryKind: 'member', success: '已回到原會員。請關閉會員視窗，再重試確認同一筆訂單。' }); });
  $('member-recovery-guest').addEventListener('click', () => mutate('logout', {}, { recoveryKind: 'guest', success: '已回到訪客點餐。請關閉會員視窗，再重試確認同一筆訂單。' }));
  $('member-refresh-orders').addEventListener('click', refreshOrders);
  $('member-view-favorites').addEventListener('click', () => { dialog.close(); const filter = document.querySelector('[data-menu-filter="favorites"]'); filter.click(); filter.focus({ preventScroll: true }); $('menu').scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' }); });
  $('member-orders').addEventListener('click', event => {
    const button = event.target.closest('[data-member-reorder]');
    if (!button || button.disabled || locked() || busy) return;
    const order = orders.find(item => item.id === button.dataset.memberReorder);
    if (!order) return;
    if (getCart().length) {
      reorderCandidate = order;
      $('member-reorder-description').textContent = `將用 ${order.number} 的餐點替換目前清單。餐點依今日價格與供應重新確認，桌號和備註請重新填寫。`;
      $('member-reorder-confirm').hidden = false; updateLock(); $('member-confirm-reorder').focus();
    } else reorder(order);
  });
  $('member-confirm-reorder').addEventListener('click', () => { if (reorderCandidate) reorder(reorderCandidate); });
  $('member-cancel-reorder').addEventListener('click', () => { reorderCandidate = null; $('member-reorder-confirm').hidden = true; });
  document.addEventListener('click', event => { const button = event.target.closest('[data-member-favorite]'); if (button && !button.disabled) toggleFavorite(button.dataset.memberFavorite); });
  refreshSession();
  return { getMember: () => member ? { ...member } : null, getOrderingContext: () => member?.id || null, isFavorite: id => favorites.has(id), hasMember: () => Boolean(member), isBusy: () => busy || sessionLoading || !sessionReady, isSessionReady: () => sessionReady, isSessionLoading: () => sessionLoading, isFavoriteBusy: () => favoritesBusy, toggleFavorite, updateLock, refreshSession, refreshOrders, open };
}
