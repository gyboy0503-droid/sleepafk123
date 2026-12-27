import { interpret, handoffText, STATUS } from './domain.js';
import { createRestaurantState, inventorySummary, ORDER_STATUS } from './operations.js';
import { initializeCommerce } from './commerce.js';
import { initializeAuth, ROLE_NAMES } from './auth-ui.js';
import { initializeStaff } from './staff.js';
import { initializeRecipes } from './recipes.js';
import { initializeChefAssistant } from './chef-assistant.js';
import { initializeTableTimers } from './table-timers.js';
import { getTableNumbers, MAX_TABLE_NUMBER } from './table-timers-domain.js';
import { initializeLeftovers } from './leftovers-ui.js';
import { initializeStaffMeals } from './staff-meals-ui.js';
import { BRANCHES, DEFAULT_BRANCH, branchWithId, branchPath } from './branches.js';
import { initializeBranchInventory } from './branch-inventory.js';

let state = createRestaurantState(), version = 0, loaded = false, busy = false, pendingRequest = null;
let filter = 'active', view = 'board', page = 'service', draft = null, draftInput = null, toastTimer, commerce, auth, staffUI, recipes, chefAssistant, tableTimers, leftovers, staffMeals;
const $ = id => document.getElementById(id);
let activeBranch = DEFAULT_BRANCH, changingBranch = false, branchDraft = false;
const scopedApi = /^\/api\/(?:state|action|staff-meals\/notifications|recipes\/suggest|leftovers\/search|table-timers\/clock|table-camera\/[^?]+|table-occupancy(?:\/.*)?)(?:\?|$)/;
function scopePath(path) {
  if (!scopedApi.test(path)) return path;
  if ((auth?.getUser()?.branchId ?? DEFAULT_BRANCH) === activeBranch && activeBranch === DEFAULT_BRANCH) return path;
  return branchPath(path, activeBranch);
}
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const staff = () => auth?.getUser()?.name || '';
const hasRole = (...roles) => !!auth?.getUser() && roles.includes(auth.getUser().role);
const pageAccess = () => auth?.getUser() ? ['orders', 'inventory', 'staff-meals', ...(hasRole('admin', 'waiter') ? ['service', 'table-timers'] : []), ...(hasRole('admin', 'chef') ? ['recipes', 'chef-assistant', 'leftovers'] : []), ...(hasRole('admin') ? ['staff'] : [])] : [];
const defaultPage = () => ({ admin: 'service', waiter: 'service', chef: 'chef-assistant', warehouse: 'inventory' }[auth?.getUser()?.role] || 'service');
const pageNames = { service: '外場服務', 'table-timers': '餐桌計時器', orders: '訂單處理', inventory: '食材與調味料', recipes: '菜單與配方', leftovers: '剩食大作戰', 'chef-assistant': '備餐規劃與教學', 'staff-meals': '員工餐與評價', staff: '帳號管理' };
const compactNavigation = matchMedia('(max-width: 1100px)');
let navigationFocus = null;
document.addEventListener('focusin', event => { navigationFocus = $('enterprise-navigation').contains(event.target) ? event.target : null; });
document.addEventListener('pointerdown', event => { if (!$('enterprise-navigation').contains(event.target)) navigationFocus = null; });
$('enterprise-navigation').open = !compactNavigation.matches;
compactNavigation.addEventListener('change', () => {
  // A hidden summary can lose native focus before the media-query event fires.
  const previousFocus = document.activeElement === document.body ? navigationFocus : document.activeElement;
  const focusInMenu = previousFocus && $('enterprise-navigation').contains(previousFocus);
  const focusOnToggle = previousFocus === $('workspace-menu');
  $('enterprise-navigation').open = !compactNavigation.matches;
  if (compactNavigation.matches && focusInMenu) $('workspace-menu').focus();
  else if (!compactNavigation.matches && focusOnToggle) document.querySelector('[data-page][aria-current="page"]:not([hidden])')?.focus();
});
const isActive = t => !['done', 'cancelled'].includes(t.status);
const ready = () => !!auth?.getUser() && loaded && !busy;
const time = value => new Intl.DateTimeFormat('zh-TW', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Taipei' }).format(value);
function toast(message) { $('toast').textContent = message; $('toast').hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => $('toast').hidden = true, 3500); }
function badge(status) { return `<span class="tag tag-${esc(status)}">${esc(STATUS[status])}</span>`; }
function sync(message) { $('sync-status').textContent = message; }
function setBusy(value) {
  busy = value;
  document.querySelectorAll('button, input, select, textarea').forEach(b => {
    if (value) { b.dataset.wasDisabled = String(b.disabled); b.disabled = true; }
    else { b.disabled = b.dataset.wasDisabled === 'true'; delete b.dataset.wasDisabled; }
  });
}
async function loadState() {
  if (busy || !auth?.getUser()) return;
  setBusy(true); sync('正在讀取保存的資料…');
  try {
    const data = await auth.request('/api/state');
    state = data.state; version = data.version; loaded = true; pendingRequest = null;
    $('load-error').hidden = true; sync(`資料已讀取 · 版本 ${version} · ${time(data.updatedAt)}`);
  } catch (error) { $('load-error-message').textContent = error.message || '連線失敗，請重試。'; $('load-error').hidden = false; sync('尚未取得最新資料'); }
  finally { setBusy(false); if (loaded) render(); }
}
// Timer polling reads shared state without disabling inputs or replacing a
// newer operation. A pending uncertain write still requires explicit refresh.
async function refreshTableTimerState({ manual = false } = {}) {
  if (busy || !loaded || (pendingRequest && !manual) || page !== 'table-timers' || !hasRole('admin', 'waiter')) return false;
  const userId = auth.getUser().id;
  const branchAtRequest = activeBranch;
  const pendingAtRequest = pendingRequest;
  const data = await auth.request('/api/state');
  if (busy || !loaded || activeBranch !== branchAtRequest || pendingRequest !== pendingAtRequest || page !== 'table-timers' || auth.getUser()?.id !== userId || data.version < version) return false;
  state = data.state; version = data.version;
  if (manual) pendingRequest = null;
  $('load-error').hidden = true;
  sync(`資料已讀取 · 版本 ${version} · ${time(data.updatedAt)}`);
  render();
  return true;
}
async function transact(action) {
  if (!ready()) throw new Error('請等待資料讀取或保存完成。');
  const fingerprint = JSON.stringify({ action, staff: staff() });
  if (pendingRequest && pendingRequest.fingerprint !== fingerprint) throw new Error('上一筆操作尚未確認結果，請先按「更新資料」檢查。');
  const input = pendingRequest?.input || { version, requestId: crypto.randomUUID(), staff: staff(), action };
  pendingRequest = { input, fingerprint }; setBusy(true); sync('正在保存操作…');
  let conflict = false;
  try {
    const data = await auth.post('/api/action', input);
    state = data.state; version = data.version; pendingRequest = null; branchDraft = false;
    sync(`已保存 · 版本 ${version} · ${time(data.updatedAt)}`); return data;
  } catch (error) { if (error.status && error.status < 500) pendingRequest = null; conflict = error.status === 409; sync('操作尚未確認保存，請檢查提示後重試'); throw error; }
  finally { setBusy(false); if (conflict) await loadState(); else render(); }
}
function taskActions(task) {
  if (!isActive(task) || !hasRole('admin', 'waiter')) return '';
  const buttons = [];
  if (!task.orderId && task.status === 'pending') buttons.push(['confirm', '已確認，可執行']);
  if (!task.orderId && task.status === 'hold') buttons.push(['release', '條件已達成']);
  if (!task.orderId && task.status === 'queued') buttons.push(['complete', '完成服務']);
  if (task.owner !== staff()) buttons.push(['take', '我來接手']);
  if (!task.orderId) buttons.push(['cancel', '取消']);
  return `<div class="task-actions">${task.orderId ? '<button data-open-orders>到訂單處理</button>' : ''}${buttons.map(([action, label]) => `<button data-task="${esc(task.id)}" data-action="${action}" class="${action === 'cancel' ? 'cancel-action' : ''}">${label}</button>`).join('')}</div>`;
}
function render() {
  if (!auth?.getUser() || !loaded) { applyPermissions(); return; }
  const open = state.tasks.filter(isActive);
  const stock = inventorySummary(state), orderCounts = Object.keys(ORDER_STATUS).map(s => state.orders.filter(o => o.status === s).length);
  const lowCount = stock.filter(item => item.low).length, expiryCount = stock.filter(item => item.nearExpiry > 0).length;
  const activeOrders = state.orders.filter(order => !['served', 'cancelled'].includes(order.status)).length;
  const priorities = {
    admin: [
      ['orders', '處理中訂單', activeOrders, '查看接單、備餐與送達進度'],
      ['inventory', '待補貨食材', lowCount, '先補足低於門檻的材料', 'low'],
      ['leftovers', '即期食材', expiryCount, '查找料理，先開發員工餐再討論上架'],
    ],
    chef: [
      ['leftovers', '即期食材', expiryCount, '選取材料，查找惜食料理來源與草稿'],
      ['orders', '待開始製作', orderCounts[0], '接單已預扣食材，依訂單備餐'],
      ['orders', '製作中', orderCounts[1], '完成備餐後交給外場送達'],
    ],
    warehouse: [
      ['inventory', '待補貨食材', lowCount, '查看可用量並安排補貨', 'low'],
      ['inventory', '三日內到期', expiryCount, '確認批次並提醒廚房優先使用', 'expiring'],
      ['inventory', '有過期批次', stock.filter(item => item.expired > 0).length, '核對批次與耗損原因', 'expired'],
    ],
    waiter: [
      ['orders', '待送餐', orderCounts[2], '餐點已備妥，確認送達桌邊'],
      ['service', '需要確認', open.filter(task => task.status === 'pending').length, '釐清客人需求，再交接給同事'],
      ['orders', '處理中訂單', activeOrders, '掌握廚房進度與客戶點餐'],
    ],
  }[auth.getUser().role] || [];
  $('priority-summary').textContent = priorities.map(([, label, count]) => `${label} ${count}`).join(' · ');
  $('work-priorities').innerHTML = priorities.map(([target, label, count, detail, stockFilter]) => `<button type="button" class="work-priority${target === page ? ' is-current' : ''}" data-work-page="${esc(target)}"${stockFilter ? ` data-work-stock="${esc(stockFilter)}"` : ''}><span class="work-priority-content"><span>${esc(label)}</span><small>${esc(detail)}</small></span><strong>${count}</strong></button>`).join('');
  const metricData = page === 'orders' ? [['已接單', orderCounts[0]], ['製作中', orderCounts[1]], ['待送餐', orderCounts[2]], ['已送餐', orderCounts[3]]] : page === 'inventory' ? [['食材種類', stock.length], ['待補貨', stock.filter(i => i.low).length], ['三日內到期', stock.filter(i => i.nearExpiry > 0).length], ['有過期批次', stock.filter(i => i.expired > 0).length]] : [['待執行', open.filter(t => t.status === 'queued').length], ['需要確認', open.filter(t => t.status === 'pending').length], ['等待條件', open.filter(t => t.status === 'hold').length], ['已完成服務', state.tasks.filter(t => t.status === 'done').length]];
  $('metrics').innerHTML = metricData.map(([label, value]) => `<div class="metric"><span class="metric-label">${label}</span><strong class="metric-value">${value}</strong></div>`).join('');
  $('task-count').textContent = `${open.length} 項未完成`;
  const tableNumbers = getTableNumbers(state);
  const formatTable = table => String(table).padStart(2, '0');
  for (const id of ['table-select', 'order-table']) {
    const select = $(id), selected = select.value;
    if ([...select.options].map(option => Number(option.value)).join(',') !== tableNumbers.join(',')) {
      select.replaceChildren(...tableNumbers.map(table => new Option(`${formatTable(table)} 桌`, table)));
      if (tableNumbers.includes(Number(selected))) select.value = selected;
    }
  }
  $('table-board').innerHTML = tableNumbers.map(table => {
    const tasks = state.tasks.filter(t => t.table === table && (filter === 'active' ? isActive(t) : filter === 'pending' ? t.status === 'pending' : filter === 'closed' ? !isActive(t) : true));
    return `<section class="table-column" aria-label="第 ${table} 桌任務"><div class="table-header"><h2 class="table-number">${formatTable(table)}<span>桌</span></h2><span class="table-count">${tasks.length} 項${filter === 'closed' ? '已結案' : '需求'}</span></div>${tasks.length ? tasks.map(t => `<article class="task" data-id="${esc(t.id)}"><div class="task-head"><h3 class="task-title">${esc(t.title)}</h3>${badge(t.status)}</div>${t.condition && isActive(t) ? `<p class="task-condition">${esc(t.condition)}</p>` : ''}<p class="task-quote">「${esc(t.source)}」</p><div class="task-meta"><span>接手 · ${esc(t.owner)}</span><span>${time(t.updatedAt)}</span></div>${taskActions(t)}</article>`).join('') : `<div class="empty-table"><div class="empty-icon" aria-hidden="true">✓</div><p>${filter === 'pending' ? '沒有待確認需求' : filter === 'closed' ? '尚無結案紀錄' : filter === 'all' ? '尚無服務需求' : '沒有未完成事項'}</p></div>`}</section>`;
  }).join('');
  $('handoff-content').innerHTML = `<div class="handoff-note">待確認需求尚未承諾可執行；等待條件達成後，仍需完成服務。</div>` + tableNumbers.map(table => {
    const tasks = open.filter(t => t.table === table);
    return `<section class="handoff-card"><h3>第 ${table} 桌</h3>${tasks.length ? tasks.map(t => `<div class="handoff-line">${badge(t.status)}<strong>${esc(t.title)}</strong><p>${t.condition ? esc(t.condition) + ' · ' : ''}接手：${esc(t.owner)}</p><p>原話：${esc(t.source)}</p></div>`).join('') : '<p class="secondary">無未完成事項</p>'}</section>`;
  }).join('');
  $('history-content').innerHTML = state.history.length ? [...state.history].sort((a, b) => b.time - a.time).map(e => `<article class="history-item"><div class="history-top"><strong>第 ${e.table} 桌 · ${esc(e.action)} · ${esc(e.title)}</strong><time>${time(e.time)}</time></div><p>${esc(e.staff)} · ${e.from ? esc(STATUS[e.from]) + ' → ' : ''}${esc(STATUS[e.to])}</p><p>依據：「${esc(e.source)}」</p></article>`).join('') : '<p class="secondary">尚無服務紀錄。</p>';
  const warnings = stock.filter(i => i.low || i.nearExpiry || i.expired);
  $('handoff-content').innerHTML += `<section class="handoff-card"><h3>備餐與食材提醒</h3>${state.orders.filter(o => !['served', 'cancelled'].includes(o.status)).map(o => `<p>${esc(o.number)} · 第 ${o.table} 桌 · ${ORDER_STATUS[o.status]}</p>`).join('') || '<p class="secondary">無處理中訂單</p>'}${warnings.map(i => `<p class="secondary">${esc(i.name)}：可用 ${i.available} ${esc(i.unit)}${i.low ? ' · 待補貨' : ''}${i.nearExpiry ? ' · 三日內到期 ' + i.nearExpiry + ' ' + esc(i.unit) : ''}${i.expired ? ' · 過期 ' + i.expired + ' ' + esc(i.unit) : ''}</p>`).join('')}</section>`;
  commerce?.render();
  recipes?.render();
  chefAssistant?.render();
  tableTimers?.render();
  leftovers?.render();
  staffMeals?.render();
  staffUI?.render();
  applyPermissions();
}
function stage(text, table) {
  if (!hasRole('admin', 'waiter')) throw new Error('此帳號沒有外場服務操作權限。');
  if (!ready()) throw new Error('請先讀取資料。');
  draft = interpret(text, table, state.tasks, getTableNumbers(state));
  draftInput = { text, table, version };
  $('proposal-panel').hidden = false;
  $('proposal-panel').innerHTML = `<h3>確認需求再更新</h3>${draft.questions.map(q => `<p class="clarification">${esc(q)}</p>`).join('')}${draft.proposals.map(p => `<div class="proposal"><strong>第 ${p.table} 桌 · ${esc(p.title)}</strong><p>${badge(p.status)}${p.condition ? ' ' + esc(p.condition) : ''}</p><p>${esc(p.reason)}</p><small>依據：「${esc(p.source)}」</small></div>`).join('')}${draft.questions.length ? '<p class="field-note">這段話尚有不確定事項，請補充後重新解析。看板目前維持原狀。</p>' : draft.proposals.length ? '<button class="button button-primary full" id="apply-proposals">確認更新看板</button>' : '<p class="field-note">請補充需求後重新解析。</p>'}`;
  return { proposals: draft.proposals.map(({ expectedVersion, ...p }) => p), questions: draft.questions };
}
async function commitDraft() {
  if (!draft || draft.questions.length || !draft.proposals.length) throw new Error('請先釐清需求再確認更新。');
  if (draftInput.version !== version) throw new Error('資料已更新，請重新解析這段需求。');
  const count = draft.proposals.length;
  await transact({ type: 'applyService', data: { text: draftInput.text, table: draftInput.table } });
  draft = null; $('proposal-panel').hidden = true; $('utterance').value = ''; render(); toast(`已更新 ${count} 項需求`);
  return { updated: count, activeTasks: state.tasks.filter(isActive).length };
}
async function confirm(title, message) {
  $('dialog-title').textContent = title; $('dialog-message').textContent = message;
  const dialog = $('confirm-dialog'); dialog.returnValue = ''; dialog.showModal();
  return new Promise(resolve => dialog.addEventListener('close', () => resolve(dialog.returnValue === 'confirm'), { once: true }));
}
$('capture-form').addEventListener('submit', event => { event.preventDefault(); try { stage($('utterance').value, Number($('table-select').value)); } catch (error) { toast(error.message); } });
$('utterance').addEventListener('input', () => { draft = null; $('proposal-panel').hidden = true; });
$('table-select').addEventListener('change', () => { draft = null; $('proposal-panel').hidden = true; });
$('proposal-panel').addEventListener('click', async event => { if (event.target.closest('#apply-proposals')) { try { await commitDraft(); } catch (error) { toast(error.message); } } });
$('table-board').addEventListener('click', async event => {
  if (event.target.closest('[data-open-orders]')) { setPage('orders'); return; }
  const button = event.target.closest('button[data-task]'); if (!button) return;
  const task = state.tasks.find(t => t.id === button.dataset.task); if (!task) return;
  const action = button.dataset.action;
  const explanations = { cancel: ['取消這項需求？', `第 ${task.table} 桌「${task.title}」將改為已取消，紀錄會保留。`], confirm: ['確認可以執行？', '請先確認廚房或主管已同意，再將這項需求改為待執行。'], release: ['等待條件已達成？', `請確認「${task.condition}」已成立。這會改為待執行，尚未完成送餐。`] };
  if (explanations[action] && !await confirm(...explanations[action])) return;
  try { await transact({ type: 'changeService', data: { id: task.id, action } }); toast(action === 'take' ? '已由你接手' : action === 'complete' ? '已記錄服務完成' : '已更新需求狀態'); } catch (error) { toast(error.message); }
});
function setView(next) {
  view = next;
  document.querySelectorAll('[data-view]').forEach(button => { const selected = button.dataset.view === next; button.setAttribute('aria-selected', selected); button.tabIndex = selected ? 0 : -1; });
  ['board', 'handoff', 'history'].forEach(name => $('view-' + name).hidden = name !== next);
}
document.querySelector('.tabs').addEventListener('click', event => { const button = event.target.closest('[data-view]'); if (button) setView(button.dataset.view); });
document.querySelector('.tabs').addEventListener('keydown', event => { const tabs = [...document.querySelectorAll('[data-view]')]; let index = tabs.indexOf(document.activeElement); if (index < 0) return; if (event.key === 'ArrowRight') index = (index + 1) % tabs.length; else if (event.key === 'ArrowLeft') index = (index - 1 + tabs.length) % tabs.length; else if (event.key === 'Home') index = 0; else if (event.key === 'End') index = tabs.length - 1; else return; event.preventDefault(); setView(tabs[index].dataset.view); tabs[index].focus(); });
document.querySelector('.filter-row').addEventListener('click', event => { const button = event.target.closest('[data-filter]'); if (!button) return; filter = button.dataset.filter; document.querySelectorAll('[data-filter]').forEach(b => b.classList.toggle('active', b === button)); render(); });
const examples = [
  { table: 2, text: '第 2 桌蛋糕等朋友到了再上。', label: '等朋友到了再上蛋糕' },
  { table: 2, text: '第 2 桌朋友到了，現在可以上蛋糕。', label: '朋友到了，可以送蛋糕' },
  { table: 3, text: '第 3 桌主餐能不能提早？我幫你問一下廚房。', label: '先問廚房能否提早出餐' },
  { table: 3, text: '第 3 桌廚房確認可以提早上主餐。', label: '廚房已確認可以提早' },
  { table: 1, text: '第 1 桌要先結帳。', label: '先幫第 1 桌結帳' },
  { table: 1, text: '第 1 桌取消結帳需求。', label: '客人取消結帳需求' },
];
$('examples').innerHTML = examples.map((e, i) => `<button type="button" class="example" data-example="${i}">${esc(e.label)}</button>`).join('');
$('examples').addEventListener('click', event => { const button = event.target.closest('[data-example]'); if (!button) return; const example = examples[button.dataset.example]; $('table-select').value = example.table; $('utterance').value = example.text; stage(example.text, example.table); });
$('reset-demo').addEventListener('click', async () => { if (!ready() || !await confirm('重新開始這輪演練？', '所有已保存的食材、訂單與服務紀錄會重設為初始範例。需要保留時，請先在食材管理下載演練資料。')) return; try { await transact({ type: 'resetDemo', data: { confirm: 'RESET_DEMO' } }); draft = null; filter = 'active'; $('utterance').value = ''; $('proposal-panel').hidden = true; commerce.reset(); document.querySelectorAll('[data-filter]').forEach(b => b.classList.toggle('active', b.dataset.filter === filter)); setView('board'); render(); toast('已恢復初始營運演練資料'); } catch (error) { toast(error.message); } });
$('copy-handoff').addEventListener('click', async () => { const stock = inventorySummary(state).filter(i => i.low || i.nearExpiry || i.expired); const extra = '\n\n備餐與食材提醒\n' + state.orders.filter(o => !['served', 'cancelled'].includes(o.status)).map(o => `${o.number} · 第 ${o.table} 桌 · ${ORDER_STATUS[o.status]}`).join('\n') + '\n' + stock.map(i => `${i.name}：可用 ${i.available} ${i.unit}${i.low ? '；待補貨' : ''}${i.nearExpiry ? '；三日內到期 ' + i.nearExpiry + i.unit : ''}${i.expired ? '；過期 ' + i.expired + i.unit : ''}`).join('\n'); try { await navigator.clipboard.writeText(handoffText(state) + extra); toast('交班摘要已複製'); } catch { toast('瀏覽器未允許複製，請選取畫面上的摘要文字。'); } });
$('show-help').addEventListener('click', () => $('help-dialog').showModal());
$('close-help').addEventListener('click', () => $('help-dialog').close());
const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
if (!Recognition) { $('voice-button').textContent = '此瀏覽器不支援語音'; $('voice-button').disabled = true; }
else {
  let recording = null;
  $('voice-button').addEventListener('click', async () => {
    if (recording) { recording.stop(); return; }
    if (!await confirm('使用瀏覽器語音輸入？', '錄音可能由瀏覽器的語音服務處理。辨識結果會填入輸入框，仍需你確認更新。')) return;
    const recognition = new Recognition(); recording = recognition; recognition.lang = 'zh-TW'; recognition.interimResults = false; recognition.maxAlternatives = 1;
    $('voice-button').textContent = '停止錄音';
    recognition.onresult = event => { $('utterance').value = event.results[0][0].transcript; draft = null; $('proposal-panel').hidden = true; toast('已填入辨識文字，請檢查後解析'); };
    recognition.onerror = () => toast('語音辨識未成功，請改用文字輸入。');
    recognition.onend = () => { recording = null; $('voice-button').textContent = '語音輸入'; };
    try { recognition.start(); } catch { recording = null; $('voice-button').textContent = '語音輸入'; toast('無法開始錄音，請改用文字輸入。'); }
  });
}
function setPage(next) {
  if (!pageAccess().includes(next)) return;
  page = next;
  commerce?.onPageChange(next);
  chefAssistant?.onPageChange(next === 'chef-assistant');
  tableTimers?.onPageChange(next === 'table-timers');
  ['service', 'table-timers', 'orders', 'inventory', 'recipes', 'chef-assistant', 'leftovers', 'staff-meals', 'staff'].forEach(name => $('page-' + name).hidden = name !== next);
  document.querySelectorAll('[data-page]').forEach(b => { b.classList.toggle('active', b.dataset.page === next); if (b.dataset.page === next) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current'); });
  $('page-title').textContent = pageNames[next];
  $('navigation-current').textContent = pageNames[next];
  $('page-group').textContent = document.querySelector(`[data-page="${next}"]`).closest('.nav-group').querySelector('p').textContent;
  if (compactNavigation.matches) {
    const focusInMenu = $('enterprise-navigation').contains(document.activeElement);
    $('enterprise-navigation').open = false;
    if (focusInMenu) $('workspace-menu').focus();
  }
  $('metrics').hidden = ['table-timers', 'recipes', 'chef-assistant', 'leftovers', 'staff-meals', 'staff'].includes(next);
  if (next === 'staff') staffUI?.load();
  if (loaded) render();
}
$('work-priorities').addEventListener('click', event => {
  const button = event.target.closest('[data-work-page]');
  if (!button || !ready()) return;
  setPage(button.dataset.workPage);
  if (button.dataset.workStock) document.querySelector(`[data-stock-filter="${button.dataset.workStock}"]`)?.click();
});
function applyPermissions() {
  const allowed = pageAccess();
  document.querySelectorAll('[data-page]').forEach(button => { button.hidden = !allowed.includes(button.dataset.page); });
  document.querySelectorAll('.nav-group').forEach(group => { group.hidden = ![...group.querySelectorAll('[data-page]')].some(button => allowed.includes(button.dataset.page)); });
  ['service', 'table-timers', 'orders', 'inventory', 'recipes', 'chef-assistant', 'leftovers', 'staff-meals', 'staff'].forEach(name => { $('page-' + name).hidden = !allowed.includes(name) || page !== name; });
  $('reset-demo').hidden = !hasRole('admin') || activeBranch !== DEFAULT_BRANCH;
  $('open-branch-inventory').hidden = !auth?.getUser()?.branchId || !hasRole('admin', 'warehouse');
  renderBranches();
  $('order-form').closest('aside').hidden = !hasRole('admin', 'waiter');
  $('page-orders').querySelector('.commerce-grid').classList.toggle('read-only-orders', !hasRole('admin', 'waiter'));
  $('add-ingredient').hidden = !hasRole('admin', 'warehouse');
  $('scan-barcode').hidden = !hasRole('admin', 'warehouse');
  $('receive-stock').hidden = !hasRole('admin', 'warehouse');
  document.querySelectorAll('[data-stock]').forEach(button => { button.hidden = !hasRole('admin', 'warehouse'); });
}
function renderBranches() {
  const user = auth?.getUser();
  $('active-branch').hidden = !user?.branchId;
  $('active-branch').textContent = branchWithId(activeBranch)?.name || '';
  const switcher = $('workspace-branches');
  switcher.hidden = !user?.branchId || user.role !== 'admin';
  const tableHelp = $('table-timers-add-help');
  if (tableHelp) tableHelp.textContent = `輸入 1～${MAX_TABLE_NUMBER} 的整數。新增後，${activeBranch === DEFAULT_BRANCH ? '顧客點餐和相機桌框設定都可選擇這個桌號。' : '這間分店的顧客點餐頁可選擇這個桌號。'}`;
  for (const button of switcher.querySelectorAll('[data-branch-switch]')) {
    button.setAttribute('aria-pressed', String(button.dataset.branchSwitch === activeBranch));
  }
}
function resetBranchWorkspace() {
  loaded = false; version = 0; pendingRequest = null; state = createRestaurantState(); draft = null; draftInput = null;
  branchDraft = false;
  commerce?.reset(); recipes?.clear();
  leftovers?.clear();
  staffMeals?.clear();
  tableTimers?.clear();
  chefAssistant?.onPageChange(false);
  ['metrics', 'table-board', 'handoff-content', 'history-content', 'order-list', 'inventory-list', 'stock-history'].forEach(id => { $(id).innerHTML = ''; });
  $('proposal-panel').hidden = true; $('utterance').value = ''; $('load-error').hidden = true;
}
async function sessionChanged(session) {
  activeBranch = session.user?.branchId ?? DEFAULT_BRANCH;
  resetBranchWorkspace();
  staffUI?.clear();
  $('enterprise-navigation').open = !compactNavigation.matches;
  document.querySelectorAll('.enterprise-disclosure, #work-overview').forEach(details => { details.open = false; });
  applyPermissions();
  if (session.user) {
    $('current-staff').textContent = session.user.name;
    const home = branchWithId(session.user.branchId);
    $('session-role').textContent = [home?.name, ROLE_NAMES[session.user.role]].filter(Boolean).join(' · ');
    setPage(defaultPage());
    await loadState();
  }
}
$('workspace-branches').replaceChildren(...BRANCHES.map(branch => {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'button button-secondary';
  button.dataset.branchSwitch = branch.id;
  button.textContent = branch.name;
  return button;
}));
$('app-workspace').addEventListener('input', event => {
  if (event.target.closest('#recipe-form, #order-form, #utterance, #page-staff-meals')) branchDraft = true;
});
$('workspace-branches').addEventListener('click', async event => {
  const branch = branchWithId(event.target.closest('[data-branch-switch]')?.dataset.branchSwitch);
  if (!branch || !hasRole('admin') || changingBranch || busy || branch.id === activeBranch) return;
  if (pendingRequest) { toast('請先更新資料，確認上一筆操作後再切換分店。'); return; }
  const userId = auth.getUser().id;
  changingBranch = true;
  try {
    if ((branchDraft || recipes?.hasUnsaved()) && !await confirm('切換到' + branch.name + '？', '切換會放棄目前畫面上尚未儲存的內容。')) return;
    if (busy || pendingRequest || auth.getUser()?.id !== userId || !hasRole('admin')) return;
    activeBranch = branch.id;
    resetBranchWorkspace();
    setPage(page);
    renderBranches();
    await loadState();
    event.target.focus();
  } finally { changingBranch = false; }
});
document.querySelector('.main-nav').addEventListener('click', event => { const b = event.target.closest('[data-page]'); if (b) setPage(b.dataset.page); });
$('refresh-data').addEventListener('click', loadState); $('retry-load').addEventListener('click', loadState);
auth = initializeAuth({ $, onChange: sessionChanged, toast, scopePath });
initializeBranchInventory({ $, auth, getActiveBranch: () => activeBranch });
commerce = initializeCommerce({ $, esc, getState: () => state, transact, toast, confirm, setPage, time, ready, hasRole, applyPermissions });
staffUI = initializeStaff({ $, esc, auth, toast, confirm, applyPermissions, getActiveBranch: () => activeBranch });
recipes = initializeRecipes({ $, esc, getState: () => state, transact, auth, toast, confirm, ready, time, applyPermissions, openStaffMealDraft: async draft => { const imported = await staffMeals.importDraft(draft); if (imported) setPage('staff-meals'); return imported; } });
staffMeals = initializeStaffMeals({ $, esc, getState: () => state, transact, auth, toast, confirm, ready, setPage });
leftovers = initializeLeftovers({ $, esc, getState: () => state, transact, auth, toast, ready, openDraft: async draft => { if (await staffMeals.importDraft(draft)) setPage('staff-meals'); } });
chefAssistant = initializeChefAssistant({ $, esc, getState: () => state, auth, toast, ready });
tableTimers = initializeTableTimers({ $, esc, getState: () => state, transact, auth, toast, confirm, ready, hasRole, refresh: refreshTableTimerState, hasUnconfirmedWrite: () => Boolean(pendingRequest) });
setView('board'); auth.refresh();

// Browser agents share the same review-first flow as the visible interface.
if (document.modelContext?.registerTool) {
  const lifecycle = new AbortController();
  const tools = [
    { name: 'read_service_tasks', title: '讀取服務需求', description: '讀取本次演練的桌號任務、狀態與接手人。', inputSchema: { type: 'object', properties: {}, additionalProperties: false }, annotations: { readOnlyHint: true, untrustedContentHint: true }, execute(input) { if (!input || Object.keys(input).length) throw new Error('不接受額外參數。'); if (!ready()) throw new Error('請先讀取資料。'); return { tasks: state.tasks.map(({ source, version, ...task }) => task) }; } },
    { name: 'read_restaurant_operations', title: '讀取食材與訂單', description: '讀取目前已載入的食材可用量、到期提醒與訂單備餐狀態。更新資料後可取得最新內容。', inputSchema: { type: 'object', properties: {}, additionalProperties: false }, annotations: { readOnlyHint: true, untrustedContentHint: true }, execute(input) { if (!input || Object.keys(input).length) throw new Error('不接受額外參數。'); if (!ready()) throw new Error('請先讀取資料。'); return { version, inventory: inventorySummary(state).map(({ lots, ...i }) => i), orders: state.orders.map(({ allocations, ...o }) => o) }; } },
    { name: 'stage_service_request', title: '預覽服務需求更新', description: '解析一段服務對話並顯示待確認更新，不會更改看板。', inputSchema: { type: 'object', properties: { text: { type: 'string', minLength: 1, maxLength: 500 }, table: { type: 'integer', minimum: 1, maximum: MAX_TABLE_NUMBER } }, required: ['text', 'table'], additionalProperties: false }, annotations: { readOnlyHint: false, untrustedContentHint: true }, execute(input) { if (!input || typeof input.text !== 'string' || !input.text.trim() || input.text.length > 500 || !getTableNumbers(state).includes(input.table) || Object.keys(input).some(k => !['text', 'table'].includes(k))) throw new Error('請提供已設定的桌號與 500 字以內的對話。'); $('utterance').value = input.text; $('table-select').value = input.table; return stage(input.text, input.table); } },
    { name: 'commit_staged_service_request', title: '確認更新服務看板', description: '套用目前已預覽且無歧義的需求，實際更新任務與服務紀錄。', inputSchema: { type: 'object', properties: {}, additionalProperties: false }, annotations: { readOnlyHint: false, untrustedContentHint: true }, execute(input) { if (!input || Object.keys(input).length) throw new Error('不接受額外參數。'); return commitDraft(); } },
  ];
  for (const tool of tools) { try { Promise.resolve(document.modelContext.registerTool(tool, { signal: lifecycle.signal })).catch(() => {}); } catch {} }
  window.addEventListener('pagehide', () => lifecycle.abort(), { once: true });
}
