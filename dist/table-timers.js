import { getTableNumbers, getTableTimer, isValidTableNumber, MAX_TABLE_NUMBER } from './table-timers-domain.js';
import { initializeTableCamera } from './table-camera.js';

const clockTime = value => new Intl.DateTimeFormat('zh-TW', { timeZone: 'Asia/Taipei', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).format(value);
const duration = (milliseconds, roundUp = false) => {
  const total = Math.max(0, (roundUp ? Math.ceil : Math.floor)(milliseconds / 1000));
  return [Math.floor(total / 3600), Math.floor(total / 60) % 60, total % 60].map(value => String(value).padStart(2, '0')).join(':');
};
const validMinutes = value => String(value).trim() !== '' && Number.isInteger(Number(value)) && Number(value) >= 1 && Number(value) <= 1440;
const occupancyLabels = Object.freeze({ unknown: '偵測中斷', empty: '座位區無人', waiting: '入座確認中', dining: '偵測到佔用', leaving: '離席確認中' });
const occupancyPhases = new Set(['empty', 'waiting', 'dining', 'leaving']);
const simulationChoices = [['present', '有人'], ['absent', '無人'], ['unknown', '中斷']];

function timerCard(table) {
  return `<article class="table-timer-card" id="table-timer-${table}" data-table-timer="${table}" aria-labelledby="table-timer-title-${table}">
    <header class="table-timer-header"><h3 id="table-timer-title-${table}">第 <span>${table}</span> 桌</h3><span class="table-timer-status" id="table-timer-status-${table}" role="status" aria-live="polite" aria-atomic="true">尚未開始</span></header>
    <div id="table-occupancy-${table}" class="table-occupancy-card" hidden><div class="table-occupancy-status-row"><span class="table-occupancy-badge" id="table-occupancy-status-${table}" role="status" aria-live="polite" aria-atomic="true">偵測中斷</span><span class="table-occupancy-auto" id="table-occupancy-auto-${table}" hidden>自動計時</span></div><p class="table-occupancy-last" id="table-occupancy-last-${table}" hidden></p><div class="table-occupancy-controls" id="table-occupancy-sim-${table}" role="group" aria-label="第 ${table} 桌模擬訊號" hidden>${simulationChoices.map(([status, label]) => `<button type="button" class="button button-secondary" data-occupancy-table="${table}" data-occupancy-signal="${status}" aria-label="第 ${table} 桌模擬${label}">${label}</button>`).join('')}</div></div>
    <div class="table-timer-display"><p id="table-timer-readout-label-${table}">已經過</p><div role="timer" aria-live="off" aria-labelledby="table-timer-title-${table} table-timer-readout-label-${table}"><span class="table-timer-readout" id="table-timer-readout-${table}">00:00:00</span></div><span class="table-timer-units">時：分：秒</span></div>
    <div class="table-timer-settings"><div><label for="table-timer-mode-${table}">計時方式</label><select id="table-timer-mode-${table}" data-timer-mode="${table}" aria-describedby="table-timer-hint-${table}"><option value="elapsed">正計時</option><option value="countdown">倒數計時</option></select></div><div id="table-timer-minutes-field-${table}" hidden><label for="table-timer-minutes-${table}">倒數分鐘</label><input id="table-timer-minutes-${table}" data-timer-minutes="${table}" type="number" inputmode="numeric" min="1" max="1440" step="1" value="90" aria-describedby="table-timer-minutes-note-${table} table-timer-error-${table}"><p id="table-timer-minutes-note-${table}">1～1440 分鐘</p></div></div>
    <p class="table-timer-hint" id="table-timer-hint-${table}">開始前可選擇正計時或倒數計時。</p>
    <p class="form-error table-timer-error" id="table-timer-error-${table}" role="alert" hidden></p>
    <div class="table-timer-actions"><button id="table-timer-start-${table}" type="button" class="button button-primary" data-timer-action="start" data-timer-table="${table}">開始</button><button id="table-timer-pause-${table}" type="button" class="button button-primary" data-timer-action="pause" data-timer-table="${table}" hidden>暫停</button><button id="table-timer-reset-${table}" type="button" class="button button-secondary" data-timer-action="reset" data-timer-table="${table}" disabled>歸零</button></div>
    <p class="table-timer-updated" id="table-timer-updated-${table}">尚無操作紀錄</p>
  </article>`;
}

export function initializeTableTimers({ $, esc, getState, transact, auth, toast, confirm, ready, hasRole, refresh, hasUnconfirmedWrite = () => false }) {
  const root = $('table-timers-root'), drafts = new Map(), errors = new Map(), notified = new Map();
  let visible = false, generation = 0, sessionGeneration = 0, tickInterval, pollInterval, pending = null, currentSync = null;
  let clockAnchor = null, lastSyncAt = null, syncError = '', attemptedSync = false;
  let occupancy = null, occupancyFailed = false, occupancyRequest = null, simulationPending = false, simulationError = '';
  const allowed = () => hasRole('admin', 'waiter');
  const active = () => visible && !document.hidden && allowed();
  const canAddTable = () => hasRole('admin') && ready() && !pending && !hasUnconfirmedWrite() && navigator.onLine !== false;
  const now = () => clockAnchor ? clockAnchor.serverNow + Math.max(0, performance.now() - clockAnchor.monotonicAt) : null;
  const setText = (element, value) => { if (element.textContent !== value) element.textContent = value; };

  root.innerHTML = `<div class="table-timers-heading"><div><p class="table-timers-kicker">餐桌時間管理</p><h2>每一桌，時間一眼看清。</h2><p>正計時記錄用餐經過時間，倒數計時提醒預定結束時間。各桌可以獨立操作。</p></div><span id="table-timers-count" class="table-timers-count"></span></div>
    <div class="table-timers-sync"><div><strong id="table-timers-sync-title">尚未與伺服器校時</strong><p id="table-timers-sync-message" role="status" aria-live="polite">開啟此頁後，會自動核對最新餐桌時間。</p></div><button id="table-timers-refresh" type="button" class="button button-secondary">重新同步</button></div>
    <section id="table-timers-management" class="table-timers-management" aria-labelledby="table-timers-management-title" hidden>
      <h3 id="table-timers-management-title">桌號管理</h3>
      <p id="table-timers-add-help">輸入 1～${MAX_TABLE_NUMBER} 的整數。新增後，顧客點餐和相機桌框設定都可選擇這個桌號。</p>
      <form id="table-timers-add-form" novalidate>
        <div><label for="table-timers-add-number">新桌號</label><input id="table-timers-add-number" type="number" inputmode="numeric" min="1" max="${MAX_TABLE_NUMBER}" step="1" required aria-describedby="table-timers-add-help table-timers-add-error"></div>
        <button id="table-timers-add-submit" type="submit" class="button button-primary">新增桌號</button>
      </form>
      <p id="table-timers-add-error" class="form-error" role="alert" hidden></p>
    </section>
    <section id="table-occupancy-summary" class="table-occupancy-summary" aria-labelledby="table-occupancy-title" hidden><div><h3 id="table-occupancy-title">座位區偵測</h3><p>以座位區是否有人估算佔用時間。不會結帳，也不表示餐桌已清潔。可用原有計時按鈕手動接手。</p></div><p id="table-occupancy-live-note" class="table-occupancy-simulation-note" hidden>即時相機：YOLO 目標 28 FPS，每秒判斷桌位，每 30 秒同步各桌計時狀態。管理員可在下方操作相機。</p><p id="table-occupancy-simulation-note" class="table-occupancy-simulation-note" hidden>模擬訊號：用各桌的按鈕測試有人、無人或偵測中斷。沒有使用相機。</p><p id="table-occupancy-simulation-error" class="form-error" role="alert" hidden></p></section>
    <div id="table-camera-root" hidden></div>
    <div id="table-timers-grid" class="table-timers-grid"></div>
    <p class="table-timers-note">本頁每 10 秒核對其他同事的操作。倒數到時後會顯示已超時，並繼續累計超時時間；暫時離線時，請留意同步狀態。</p>`;

  const camera = initializeTableCamera({ $, auth, hasRole, onSync: () => { void synchronize({ manual: true }); } });
  const fields = new Map();
  const addInput = $('table-timers-add-number'), addError = $('table-timers-add-error');
  const findFields = table => ({
    card: $('table-timer-' + table), mode: $('table-timer-mode-' + table), minutes: $('table-timer-minutes-' + table),
    minutesField: $('table-timer-minutes-field-' + table), label: $('table-timer-readout-label-' + table), readout: $('table-timer-readout-' + table),
    status: $('table-timer-status-' + table), hint: $('table-timer-hint-' + table), error: $('table-timer-error-' + table),
    start: $('table-timer-start-' + table), pause: $('table-timer-pause-' + table), reset: $('table-timer-reset-' + table), updated: $('table-timer-updated-' + table),
    occupancy: $('table-occupancy-' + table), occupancyStatus: $('table-occupancy-status-' + table), occupancyAuto: $('table-occupancy-auto-' + table),
    occupancyLast: $('table-occupancy-last-' + table), occupancyControls: $('table-occupancy-sim-' + table),
  });

  function syncCards() {
    const tables = getTableNumbers(getState());
    const grid = $('table-timers-grid');
    for (const [table, field] of fields) {
      if (tables.includes(table)) continue;
      field.card.remove(); fields.delete(table); drafts.delete(table); errors.delete(table); notified.delete(table);
    }
    let next = null;
    for (let i = tables.length - 1; i >= 0; i--) {
      const table = tables[i];
      if (!fields.has(table)) {
        if (next) next.insertAdjacentHTML('beforebegin', timerCard(table));
        else grid.insertAdjacentHTML('beforeend', timerCard(table));
        fields.set(table, findFields(table));
      }
      next = fields.get(table).card;
    }
    setText($('table-timers-count'), `${tables.length} 桌獨立計時`);
  }

  function showAddError(message = '', invalid = false) {
    setText(addError, message); addError.hidden = !message;
    if (invalid) { addInput.setAttribute('aria-invalid', 'true'); addInput.focus(); }
    else addInput.removeAttribute('aria-invalid');
  }

  function renderTableManagement() {
    $('table-timers-management').hidden = !hasRole('admin');
    const disabled = !canAddTable();
    addInput.disabled = disabled;
    const submit = $('table-timers-add-submit');
    submit.disabled = disabled;
    setText(submit, pending?.action === 'addTable' ? '正在新增…' : '新增桌號');
  }

  function timerAt(table) {
    // Before the first successful calibration, preserve persisted elapsed time rather than
    // making an unverified assumption about the computer's wall clock.
    const stored = getTableTimer(getState(), table, 0);
    return getTableTimer(getState(), table, now() ?? stored.startedAt ?? 0);
  }

  function draftFor(table, timer = timerAt(table)) {
    if (!drafts.has(table)) drafts.set(table, { mode: timer.mode, minutes: String(timer.durationMs ? timer.durationMs / 60000 : 90), dirty: false });
    return drafts.get(table);
  }

  function renderSync() {
    const syncing = currentSync?.generation === generation, offline = navigator.onLine === false;
    let title, message;
    if (hasUnconfirmedWrite() && !(syncing && currentSync.manual)) {
      title = '上一筆操作待確認';
      message = `${offline ? '目前離線。' : ''}上一筆操作尚未確認是否已保存，請按「重新同步」核對目前餐桌資料，再繼續操作。`;
    } else if (offline) {
      title = '目前離線，操作尚無法同步';
      message = lastSyncAt ? `最近成功同步 ${clockTime(lastSyncAt)}。讀數依最近校時繼續推算，連線後請再次核對。` : '尚未完成校時，保留最後保存的讀數；連線後請重新同步。';
    } else if (syncError) {
      title = '暫時無法同步';
      message = `${syncError} ${lastSyncAt ? `最近成功同步 ${clockTime(lastSyncAt)}，讀數依最近校時推算。` : '尚未完成校時，目前保留最後保存的讀數。'}`;
    } else if (syncing) {
      title = '正在核對餐桌時間…';
      message = lastSyncAt ? `最近成功同步 ${clockTime(lastSyncAt)}。` : '正在取得最新資料與伺服器時間。';
    } else if (lastSyncAt) {
      title = '已與伺服器同步';
      message = `最近成功同步 ${clockTime(lastSyncAt)}。此頁開啟時，每 10 秒核對一次。`;
    } else {
      title = '尚未與伺服器校時';
      message = '目前保留最後保存的讀數；完成校時後，會自動更新經過與剩餘時間。';
    }
    setText($('table-timers-sync-title'), title);
    setText($('table-timers-sync-message'), message);
    root.querySelector('.table-timers-sync').classList.toggle('is-stale', hasUnconfirmedWrite() || offline || Boolean(syncError) || !lastSyncAt);
    $('table-timers-refresh').disabled = !allowed() || !ready() || Boolean(pending) || syncing;
  }

  function tick() {
    for (const [table, field] of fields) {
      const timer = timerAt(table), draft = draftFor(table, timer);
      const mode = timer.status === 'idle' ? draft.mode : timer.mode;
      const isDue = timer.status !== 'idle' && timer.isDue;
      let readout, label;
      if (timer.status === 'idle' && mode === 'countdown') {
        label = '設定倒數'; readout = validMinutes(draft.minutes) ? duration(Number(draft.minutes) * 60000) : '--:--:--';
      } else if (isDue) {
        label = '已超時'; readout = duration(timer.overtimeMs);
      } else if (mode === 'countdown') {
        label = '剩餘時間'; readout = duration(timer.remainingMs, true);
      } else {
        label = '已經過'; readout = duration(timer.elapsedMs);
      }
      const cameraWaiting = occupancy?.enabled && occupancy.tables?.some(item => item.table === table && item.online && item.phase === 'waiting');
      const status = timer.status === 'idle' ? cameraWaiting ? '確認入座中' : '尚未開始' : timer.status === 'paused' ? isDue ? '已到時・已暫停' : '已暫停' : isDue ? '已到時・持續計時' : timer.autoDining ? '自動計時中' : mode === 'countdown' ? '倒數中' : '正計時中';
      setText(field.label, label); setText(field.readout, readout); setText(field.status, status);
      field.card.classList.toggle('is-due', isDue);
      field.card.classList.toggle('is-running', timer.status === 'running');
      field.card.classList.toggle('is-paused', timer.status === 'paused');
      if (timer.status === 'idle') notified.delete(table);
      if (isDue && clockAnchor && active() && notified.get(table) !== timer.runRevision) {
        notified.set(table, timer.runRevision); toast(`第 ${table} 桌倒數已到時，請留意用餐時間。`);
      }
    }
  }

  function renderOccupancy() {
    const enabled = allowed() && occupancy?.enabled === true;
    const simulated = enabled && occupancy.simulated === true;
    const canSimulate = simulated && hasRole('admin');
    const offline = navigator.onLine === false;
    $('table-occupancy-summary').hidden = !enabled;
    $('table-occupancy-live-note').hidden = !(enabled && occupancy.live === true);
    const simulationNote = $('table-occupancy-simulation-note');
    simulationNote.hidden = !simulated;
    if (simulated) setText(simulationNote, canSimulate ? '模擬訊號：用各桌的按鈕測試有人、無人或偵測中斷。沒有使用相機。' : '目前顯示模擬訊號，沒有使用相機。');
    const error = $('table-occupancy-simulation-error');
    error.hidden = !canSimulate || !simulationError;
    setText(error, canSimulate ? simulationError : '');
    for (const [table, field] of fields) {
      field.occupancy.hidden = !enabled;
      field.occupancyControls.hidden = !canSimulate;
      for (const button of field.occupancyControls.querySelectorAll('button')) button.disabled = !canSimulate || offline || occupancyFailed || simulationPending || !ready() || Boolean(pending) || hasUnconfirmedWrite();
      if (!enabled) continue;
      const data = occupancy.tables.find(row => row?.table === table);
      const phase = !data?.online || offline || occupancyFailed || !occupancyPhases.has(data.phase) ? 'unknown' : data.phase;
      field.occupancyStatus.dataset.phase = phase;
      setText(field.occupancyStatus, occupancyLabels[phase]);
      field.occupancyAuto.hidden = data?.auto !== true;
      if (data?.online && data.phase === 'waiting' && timerAt(table).status === 'idle') {
        setText(field.hint, '相機確認入座持續滿 3 分鐘後，這桌會自動開始計時。');
      }
      const last = data?.lastDurationMs;
      field.occupancyLast.hidden = !Number.isSafeInteger(last) || last < 0;
      if (!field.occupancyLast.hidden) setText(field.occupancyLast, `上一輪自動佔用：約 ${duration(last)}`);
    }
  }

  async function syncOccupancy({ replace = false } = {}) {
    if (!active()) return;
    if (occupancyRequest && !replace) return;
    occupancyRequest?.controller.abort();
    const task = { controller: new AbortController(), generation, timedOut: false };
    occupancyRequest = task;
    const timeout = setTimeout(() => { task.timedOut = true; task.controller.abort(); }, 4500);
    try {
      // Occupancy is optional. Its transport must not expire the session or
      // stall the independently authorized clock and manual controls.
      const response = await fetch(auth.scopePath('/api/table-occupancy'), { credentials: 'same-origin', cache: 'no-store', signal: task.controller.signal });
      if (!response.ok) throw new Error('暫時無法取得座位偵測。');
      const data = await response.json();
      if (typeof data?.enabled !== 'boolean' || !Array.isArray(data.tables)) throw new Error('座位狀態回覆不正確。');
      if (occupancyRequest !== task || generation !== task.generation || !active()) return;
      occupancy = data; occupancyFailed = false;
    } catch {
      if (occupancyRequest !== task || generation !== task.generation || (task.controller.signal.aborted && !task.timedOut)) return;
      occupancyFailed = true;
    } finally {
      clearTimeout(timeout);
      if (occupancyRequest === task) { occupancyRequest = null; renderOccupancy(); }
    }
  }

  function render() {
    syncCards(); renderTableManagement();
    for (const [table, field] of fields) {
      const timer = timerAt(table), draft = draftFor(table, timer);
      if (timer.status !== 'idle' || !draft.dirty) {
        draft.mode = timer.mode;
        draft.minutes = String(timer.durationMs ? timer.durationMs / 60000 : 90);
        draft.dirty = false;
      }
      // Keep the same inputs in the DOM, including incomplete edits while another table refreshes.
      if (field.mode.value !== draft.mode) field.mode.value = draft.mode;
      if (field.minutes.value !== draft.minutes) field.minutes.value = draft.minutes;
      field.minutesField.hidden = draft.mode !== 'countdown';
      const disabled = !allowed() || !ready() || Boolean(pending) || hasUnconfirmedWrite();
      field.mode.disabled = disabled || timer.status !== 'idle';
      field.minutes.disabled = disabled || timer.status !== 'idle';
      field.start.hidden = timer.status === 'running'; field.pause.hidden = timer.status !== 'running';
      field.start.disabled = disabled; field.pause.disabled = disabled;
      field.reset.disabled = disabled || timer.status === 'idle';
      setText(field.start, pending?.table === table && pending.action === 'start' ? '正在保存…' : timer.status === 'paused' ? '繼續' : occupancy?.live ? '手動開始' : '開始');
      setText(field.pause, pending?.table === table && pending.action === 'pause' ? '正在保存…' : '暫停');
      setText(field.reset, pending?.table === table && pending.action === 'reset' ? pending.confirming ? '等待確認…' : '正在保存…' : '歸零');
      setText(field.hint, timer.status === 'idle' ? '開始前可選擇方式；倒數預設 90 分鐘，可自行調整。' : '歸零後才能更換計時方式或倒數分鐘。');
      const message = errors.get(table) || '';
      setText(field.error, message); field.error.hidden = !message;
      if (!message) field.minutes.removeAttribute('aria-invalid');
      setText(field.updated, timer.updatedAt ? `最近操作：${typeof timer.updatedBy === 'string' && timer.updatedBy ? timer.updatedBy + ' · ' : ''}${clockTime(timer.updatedAt)}` : '尚無操作紀錄');
    }
    tick(); renderSync(); renderOccupancy();
    if (active() && ready() && !attemptedSync && !pending) queueMicrotask(() => { void synchronize(); });
  }

  async function synchronize({ manual = false } = {}) {
    if (!active() || !ready() || pending || currentSync?.generation === generation) return;
    if (navigator.onLine !== false) void syncOccupancy();
    if (!manual && hasUnconfirmedWrite()) { renderSync(); return; }
    attemptedSync = true;
    if (navigator.onLine === false) { renderSync(); return; }
    const task = { generation, manual, controller: new AbortController() }; currentSync = task;
    renderSync();
    try {
      const updated = await refresh({ manual });
      if (generation !== task.generation || !active() || updated === false) return;
      if (manual) { errors.clear(); simulationError = ''; render(); }
      const began = performance.now();
      const response = await auth.request('/api/table-timers/clock', { signal: task.controller.signal });
      const received = performance.now();
      if (generation !== task.generation || !active()) return;
      if (!Number.isFinite(response.serverNow) || response.serverNow <= 0) throw new Error('伺服器時間回覆不正確，請重新同步。');
      clockAnchor = { serverNow: response.serverNow + (received - began) / 2, monotonicAt: received };
      lastSyncAt = clockAnchor.serverNow; syncError = '';
      tick();
    } catch (error) {
      if (generation === task.generation && error.name !== 'AbortError') syncError = error.message || '無法取得最新資料，請稍後重試。';
    } finally {
      if (currentSync === task) currentSync = null;
      if (generation === task.generation) renderSync();
    }
  }

  function stop() {
    clearInterval(tickInterval); clearInterval(pollInterval);
    tickInterval = null; pollInterval = null;
    currentSync?.controller.abort(); currentSync = null;
    occupancyRequest?.controller.abort(); occupancyRequest = null;
  }
  function start() {
    stop();
    if (!active()) return;
    tickInterval = setInterval(tick, 1000);
    pollInterval = setInterval(() => { void synchronize(); }, 10000);
    tick(); void synchronize();
  }
  function onPageChange(next) {
    const nextVisible = Boolean(next && allowed());
    camera.onPageChange(nextVisible);
    if (nextVisible === visible) { if (visible) render(); return; }
    visible = nextVisible; generation++; stop();
    if (visible) { render(); start(); }
  }
  function clear() {
    camera.clear();
    visible = false; generation++; sessionGeneration++; stop(); pending = null;
    drafts.clear(); errors.clear(); notified.clear();
    clockAnchor = null; lastSyncAt = null; syncError = ''; attemptedSync = false;
    occupancy = null; occupancyFailed = false; simulationPending = false; simulationError = '';
    addInput.value = ''; showAddError();
    render();
  }

  addInput.addEventListener('input', () => showAddError());
  $('table-timers-add-form').addEventListener('submit', async event => {
    event.preventDefault();
    if (!canAddTable()) return;
    const table = addInput.valueAsNumber;
    if (!isValidTableNumber(table)) {
      showAddError(`請輸入 1～${MAX_TABLE_NUMBER} 的整數桌號。`, true); return;
    }
    if (fields.has(table)) {
      showAddError(`第 ${table} 桌已經存在，請輸入其他桌號。`, true); return;
    }
    const epoch = sessionGeneration;
    pending = { table, action: 'addTable' }; showAddError(); render();
    try {
      await transact({ type: 'addTable', data: { table } });
      if (epoch !== sessionGeneration) return;
      addInput.value = '';
      toast(`已新增第 ${table} 桌。`);
      void camera.refreshTables?.();
    } catch (error) {
      if (epoch === sessionGeneration) showAddError(error.message || '新增尚未確認，請重新同步後再試。');
    } finally {
      if (epoch === sessionGeneration) { pending = null; render(); }
    }
  });

  root.addEventListener('input', event => {
    const input = event.target.closest('[data-timer-minutes]'); if (!input) return;
    const table = Number(input.dataset.timerMinutes), draft = draftFor(table);
    draft.minutes = input.value; draft.dirty = true; errors.delete(table); input.removeAttribute('aria-invalid');
    fields.get(table).error.hidden = true; tick();
  });
  root.addEventListener('change', event => {
    const select = event.target.closest('[data-timer-mode]'); if (!select) return;
    const table = Number(select.dataset.timerMode), draft = draftFor(table);
    draft.mode = select.value; draft.dirty = true; errors.delete(table);
    fields.get(table).minutesField.hidden = draft.mode !== 'countdown'; fields.get(table).error.hidden = true; tick();
  });
  root.addEventListener('click', async event => {
    const simulated = event.target.closest('[data-occupancy-signal]');
    if (simulated) {
      if (simulated.disabled || !active() || !hasRole('admin') || occupancy?.enabled !== true || occupancy.simulated !== true || simulationPending) return;
      const table = Number(simulated.dataset.occupancyTable), status = simulated.dataset.occupancySignal;
      if (!fields.has(table) || !simulationChoices.some(([choice]) => choice === status)) return;
      const epoch = sessionGeneration;
      simulationPending = true; simulationError = ''; renderOccupancy();
      try {
        await auth.post('/api/table-occupancy/simulate', { table, status });
        if (epoch !== sessionGeneration) return;
        await syncOccupancy({ replace: true });
        if (epoch === sessionGeneration && active()) void synchronize();
      } catch (error) {
        if (epoch === sessionGeneration) simulationError = error.message || '未取得模擬結果，請重新同步。';
      } finally {
        if (epoch === sessionGeneration) { simulationPending = false; renderOccupancy(); }
      }
      return;
    }
    const button = event.target.closest('[data-timer-action]');
    if (!button || !allowed() || !ready() || pending || hasUnconfirmedWrite()) return;
    const table = Number(button.dataset.timerTable), action = button.dataset.timerAction, timer = timerAt(table), draft = draftFor(table, timer);
    const data = { table, expectedRevision: timer.revision }, epoch = sessionGeneration;
    if (action === 'start' && timer.status === 'idle') {
      if (draft.mode === 'countdown' && !validMinutes(draft.minutes)) {
        errors.set(table, '倒數時間請輸入 1～1440 的整數分鐘。'); render();
        fields.get(table).minutes.setAttribute('aria-invalid', 'true'); fields.get(table).minutes.focus(); return;
      }
      data.mode = draft.mode; data.durationMinutes = draft.mode === 'countdown' ? Number(draft.minutes) : null;
    }
    errors.delete(table); pending = { table, action, confirming: action === 'reset' }; render();
    let saved = false;
    try {
      if (action === 'reset' && !await confirm(`將第 ${table} 桌歸零？`, '讀數會歸零並停止計時，原計時方式與倒數分鐘會保留。其他餐桌不受影響。')) return;
      if (epoch !== sessionGeneration) return;
      pending.confirming = false; render();
      await transact({ type: { start: 'startTableTimer', pause: 'pauseTableTimer', reset: 'resetTableTimer' }[action], data });
      if (epoch !== sessionGeneration) return;
      draft.dirty = false; if (action === 'reset') notified.delete(table);
      saved = true;
      toast(`第 ${table} 桌${action === 'reset' ? '已歸零' : action === 'pause' ? '已暫停' : timer.status === 'paused' ? '已繼續計時' : '已開始計時'}。`);
    } catch (error) {
      if (epoch === sessionGeneration) errors.set(table, error.message || '操作未確認保存，請重新同步後再試。');
    } finally {
      if (epoch === sessionGeneration) { pending = null; render(); if (saved && active()) void synchronize(); }
    }
  });
  $('table-timers-refresh').addEventListener('click', () => { void synchronize({ manual: true }); });
  document.addEventListener('visibilitychange', () => {
    if (!visible) return;
    generation++; stop();
    if (!document.hidden) start();
  });
  window.addEventListener('focus', () => { if (active()) void synchronize(); });
  window.addEventListener('online', () => { if (active()) { renderTableManagement(); void synchronize(); } });
  window.addEventListener('offline', () => { if (visible) { renderSync(); renderOccupancy(); renderTableManagement(); } });
  render();
  return { render, onPageChange, clear };
}
