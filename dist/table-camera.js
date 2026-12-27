import { TABLE_NUMBERS } from './table-timers-domain.js';

const API = '/api/table-camera/';
const emptyRegions = (frameSize, tables) => ({ frameSize, tables: Object.fromEntries(tables.map(table => [table, null])) });

export function initializeTableCamera({ $, auth, hasRole, onSync }) {
  const root = $('table-camera-root');
  const modelKind = document.documentElement.dataset.cameraModel;
  let modelLabel = '自訓座位模型', trackingLabel = 'occupied_seat（有人座位）', otherLabel = 'empty_seat 是空位。';
  if (modelKind === 'customer-staff') {
    modelLabel = '自訓顧客／店員模型';
    trackingLabel = 'Customer（顧客）';
    otherLabel = 'Staff（店員）只顯示辨識框。';
  } else if (modelKind === 'person') {
    modelLabel = 'YOLO26n 人物偵測試用';
    trackingLabel = 'person（人）';
    otherLabel = '';
  }
  const rule = `${trackingLabel}的辨識框碰到桌框並持續滿 3 分鐘，桌卡會自動開始計時，從首次確認入座回算。${otherLabel}`;
  root.innerHTML = `<section class="table-camera" aria-labelledby="table-camera-title">
    <header class="table-camera-heading"><div><p class="table-timers-kicker">相機自動計時</p><h3 id="table-camera-title">框選座位，自動記錄用餐時間</h3><p>可使用網站所在電腦的內建或 USB Webcam，也可接 RTSP 監視器。</p></div><span class="table-timers-count">${modelLabel} · 目標 28 FPS</span></header>
    <div class="table-camera-source"><div><label for="table-camera-source">影像來源</label><select id="table-camera-source"><option value="webcam">內建／USB Webcam</option><option value="rtsp">RTSP 監視器</option></select></div><div id="table-camera-webcam-field"><label for="table-camera-index">相機編號</label><input id="table-camera-index" type="number" min="0" max="31" step="1" value="0"><p>通常從 0 開始。如果沒有畫面或開到紅外線鏡頭，停止後改試 1。</p></div><div id="table-camera-rtsp-field" hidden><label for="table-camera-rtsp">RTSP 串流網址</label><input id="table-camera-rtsp" type="password" autocomplete="off" spellcheck="false" placeholder="rtsp://…"><p>只用於本次連線，不儲存網址或帳密。</p></div></div>
    <div class="table-camera-actions"><button id="table-camera-preview" type="button" class="button button-secondary">開啟相機預覽</button><button id="table-camera-stop" type="button" class="button button-secondary" disabled>停止相機</button></div>
    <div class="table-camera-status"><strong id="table-camera-state" role="status" aria-live="polite">正在檢查相機服務…</strong><span id="table-camera-fps">目標 28 FPS · 尚未偵測</span><p id="table-camera-message"></p><p id="table-camera-confirmation" hidden></p></div>
    <p id="table-camera-error" class="form-error" role="alert" hidden></p>
    <div id="table-camera-view" hidden><div class="table-camera-stage"><canvas id="table-camera-canvas" width="960" height="540" aria-label="相機預覽與餐桌框選畫面">可使用下方座標欄位設定桌框。</canvas><p id="table-camera-no-frame">等待相機畫面…</p></div>
      <div class="table-camera-editor"><div><label for="table-camera-table">正在編輯</label><select id="table-camera-table"></select></div><button id="table-camera-clear-region" class="button button-secondary" type="button">清除這桌的框</button><button id="table-camera-reload-regions" class="button button-secondary" type="button">還原已儲存桌框</button></div>
      <p class="table-camera-help">選擇桌號後，在畫面拖曳畫框；重新拖曳可調整位置與大小。框住座位並避開走道，各桌不可重疊。也可使用下方座標欄位。</p>
      <fieldset id="table-camera-coordinates" class="table-camera-coordinates"><legend>目前桌框座標（原始畫面像素）</legend>${[['left', '左'], ['top', '上'], ['right', '右'], ['bottom', '下']].map(([key, label]) => `<div><label for="table-camera-${key}">${label}</label><input type="number" min="0" step="1" id="table-camera-${key}"></div>`).join('')}</fieldset>
      <p id="table-camera-regions-summary" class="table-camera-help"></p>
      <div class="table-camera-actions"><button id="table-camera-save" type="button" class="button button-secondary">儲存桌框</button><button id="table-camera-detect" type="button" class="button button-primary">開始偵測</button></div></div>
    <p class="table-camera-note">${rule}每秒判斷一次，連續 6 次有效結果皆無人就歸零。狀態改變時同步桌卡，持續偵測時每 30 秒核對。關閉頁面後，偵測會持續到按「停止相機」或關閉網站服務。</p>
  </section>`;
  let visible = false, generation = 0, sessionGeneration = 0, operation = 0;
  let status = null, draft = null, dirty = false, baseRevision = 0, busy = false;
  let tableNumbers = [];
  let lastSyncedPhases = '';
  let statusTimer, frameTimer, statusRequest, frameRequest, bitmap = null, drawing = null;
  const canvas = $('table-camera-canvas'), context = canvas.getContext('2d');
  const coordinateKeys = ['left', 'top', 'right', 'bottom'];
  const selected = () => $('table-camera-table').value;
  const active = () => visible && !document.hidden && hasRole('admin');
  const canEdit = () => status?.mode === 'preview' && status.frameReady && !busy;
  const message = text => { $('table-camera-error').textContent = text; $('table-camera-error').hidden = !text; };
  const closeBitmap = () => { bitmap?.close(); bitmap = null; context.clearRect(0, 0, canvas.width, canvas.height); };

  function updateTableOptions(numbers) {
    const next = numbers.map(String);
    if (next.length === tableNumbers.length && next.every((table, index) => table === tableNumbers[index])) return;
    const select = $('table-camera-table'), previous = selected();
    tableNumbers = next;
    select.replaceChildren(...tableNumbers.map(table => new Option(`第 ${table} 桌`, table)));
    if (tableNumbers.includes(previous)) select.value = previous;
  }

  function draw() {
    context.fillStyle = '#14232b'; context.fillRect(0, 0, canvas.width, canvas.height);
    if (bitmap) context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    if (!draft) return;
    const [width, height] = draft.frameSize;
    const scaleX = canvas.width / width, scaleY = canvas.height / height;
    for (const table of tableNumbers) {
      const box = draft.tables[table];
      if (!box || box.some(n => !Number.isFinite(n))) continue;
      const [a, b, c, d] = box, chosen = selected() === table;
      const timing = status?.mode === 'detecting' ? status.tables?.[table] : null;
      const color = timing ? ({ empty: '#5ee7c1', waiting: '#f5be55', dining: '#ff7f78', unknown: '#bcc3ca' })[timing.phase] || '#bcc3ca' : chosen ? '#f5be55' : '#5ee7c1';
      context.lineWidth = chosen ? 4 : 2;
      context.strokeStyle = color;
      context.strokeRect(a * scaleX, b * scaleY, (c - a) * scaleX, (d - b) * scaleY);
      context.font = 'bold 19px sans-serif';
      const seconds = Math.floor((timing?.elapsedMs || 0) / 1000);
      const confirmation = Math.floor((status?.confirmationMs?.[table] || 0) / 1000);
      const elapsed = timing?.roundId ? ` ${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`
        : timing?.phase === 'waiting' ? ` 確認 ${Math.min(180, confirmation)} / 180秒` : '';
      // Seat predictions are labeled at their top edge. Put the desk name
      // near its lower edge during inference so the labels remain readable.
      const labelY = status?.mode === 'detecting' ? Math.max(0, d * scaleY - 28) : b * scaleY;
      const labelText = `第 ${table} 桌${elapsed}`;
      context.fillStyle = '#12232b'; context.fillRect(a * scaleX, labelY, context.measureText(labelText).width + 10, 28);
      context.fillStyle = color; context.fillText(labelText, a * scaleX + 5, labelY + 21);
    }
  }
  function coordinates() {
    const box = draft?.tables[selected()];
    coordinateKeys.forEach((key, i) => { $( 'table-camera-' + key).value = box?.[i] ?? ''; });
  }
  function render() {
    root.hidden = !hasRole('admin') || status?.available === false;
    if (root.hidden) return;
    const opened = Boolean(status?.sessionId), editing = canEdit();
    $('table-camera-state').textContent = ({ stopped: '相機尚未開啟', starting: '相機開啟中', preview: '預覽與桌框設定', loading: '模型載入中', detecting: '自動偵測中' })[status?.mode] || '正在檢查相機服務…';
    $('table-camera-message').textContent = status?.message || '';
    if (status?.mode === 'detecting' && status.tables && tableNumbers.some(table => !Object.hasOwn(status.tables, table))) {
      $('table-camera-message').textContent += ' 停止相機並重新開啟預覽後，即可為新桌號畫框。';
    }
    $('table-camera-fps').textContent = status?.mode === 'detecting' ? `目標 28 FPS · 實際 ${status.actualFps.toFixed(1)} FPS · ${status.device}` : '目標 28 FPS · 尚未偵測';
    if (status?.syncFailed) $('table-camera-message').textContent += ' 桌卡同步暫時失敗，將於下一輪重試。';
    const waiting = tableNumbers.filter(table => status?.tables?.[table]?.phase === 'waiting');
    const confirmation = $('table-camera-confirmation');
    confirmation.hidden = waiting.length === 0;
    confirmation.textContent = waiting.map(table => `第 ${table} 桌正在確認入座 ${Math.floor((status.confirmationMs?.[table] || 0) / 1000)} / 180 秒`).join('、');
    $('table-camera-preview').disabled = opened || busy || !status;
    $('table-camera-stop').disabled = !opened;
    for (const key of ['source', 'index', 'rtsp']) $('table-camera-' + key).disabled = opened || busy;
    $('table-camera-view').hidden = !opened;
    $('table-camera-no-frame').hidden = Boolean(bitmap && status?.frameReady);
    for (const key of ['table', 'clear-region', 'reload-regions', 'save', ...coordinateKeys]) $('table-camera-' + key).disabled = !editing;
    $('table-camera-detect').disabled = !editing || dirty || !status?.regions;
    $('table-camera-save').textContent = busy ? '正在處理…' : dirty ? '儲存桌框（有未儲存修改）' : '儲存桌框';
    $('table-camera-regions-summary').textContent = tableNumbers.map(table => `第 ${table} 桌：${draft?.tables[table] ? '已框選' : '未設定'}`).join('　') + (dirty ? '；儲存後才能開始偵測。' : '');
    canvas.classList.toggle('is-editing', editing);
  }
  function accept(next) {
    if (next.sessionId !== status?.sessionId) {
      dirty = false; draft = null; closeBitmap();
    }
    status = next;
    const syncedPhases = status?.mode === 'detecting' && status.lastSyncAt && !status.syncFailed
      ? JSON.stringify([status.sessionId, Object.entries(status.tables || {}).map(([table, item]) => [table, item.phase, item.roundId])]) : '';
    if (syncedPhases && lastSyncedPhases !== syncedPhases) {
      lastSyncedPhases = syncedPhases;
      onSync();
    }
    updateTableOptions(status.tableNumbers ?? TABLE_NUMBERS);
    const sameSize = (a, b) => a?.length === 2 && b?.length === 2 && a.every((n, i) => n === b[i]);
    if (status.frameSize && draft && !sameSize(draft.frameSize, status.frameSize)) {
      draft = emptyRegions(status.frameSize, tableNumbers); dirty = true;
      baseRevision = status.configRevision || 0; coordinates();
      message('相機解析度已變更，請在新畫面重新框選並儲存。');
    }
    if (!dirty) {
      const incompatible = status.regions && status.frameSize && !sameSize(status.regions.frameSize, status.frameSize);
      draft = incompatible ? emptyRegions(status.frameSize, tableNumbers) : status.regions ? structuredClone(status.regions) : status.frameSize ? emptyRegions(status.frameSize, tableNumbers) : null;
      if (incompatible) { dirty = true; message('相機解析度已變更，請在新畫面重新框選並儲存。'); }
      baseRevision = status.configRevision || 0; coordinates();
    }
    if (draft) {
      draft.tables = Object.fromEntries(tableNumbers.map(table => [table, draft.tables[table] ?? null]));
    }
    if (!status.frameReady) closeBitmap();
    draw(); render();
  }
  async function poll() {
    if (!active() || statusRequest) return;
    const epoch = generation, currentOperation = operation, request = new AbortController(); statusRequest = request;
    const timeout = setTimeout(() => request.abort(), 5000);
    try {
      const next = await auth.request(API + 'status', { signal: request.signal });
      if (epoch === generation && currentOperation === operation && active()) accept(next);
    } catch (error) {
      if (epoch === generation && active()) { message('暫時無法取得相機狀態，正在重試。'); closeBitmap(); }
    } finally { clearTimeout(timeout); if (statusRequest === request) statusRequest = null; }
  }
  async function frames() {
    if (!active()) return;
    const epoch = generation, began = performance.now(), run = status?.sessionId;
    if (run && !frameRequest) {
      const request = new AbortController(); frameRequest = request;
      const timeout = setTimeout(() => request.abort(), 3000);
      try {
        const response = await fetch(auth.scopePath(API + 'frame?session=' + encodeURIComponent(run)), { credentials: 'same-origin', cache: 'no-store', signal: request.signal });
        if (response.status === 401) { if (epoch === generation) auth.expire(); return; }
        if (response.ok && response.status !== 204) {
          const next = await createImageBitmap(await response.blob());
          if (epoch !== generation || run !== status?.sessionId || !active()) next.close();
          else {
            bitmap?.close(); bitmap = next;
            if (canvas.width !== next.width || canvas.height !== next.height) { canvas.width = next.width; canvas.height = next.height; }
            draw(); $('table-camera-no-frame').hidden = true;
          }
        } else if (epoch === generation) { closeBitmap(); render(); }
      } catch { if (epoch === generation) { closeBitmap(); render(); } }
      finally { clearTimeout(timeout); if (frameRequest === request) frameRequest = null; }
    }
    if (active() && epoch === generation) frameTimer = setTimeout(frames, Math.max(status?.sessionId ? 1000 / 28 - (performance.now() - began) : 250, 0));
  }
  async function action(name, payload) {
    if (!hasRole('admin') || (busy && name !== 'stop')) return;
    const epoch = sessionGeneration, token = ++operation;
    busy = true; message(''); render();
    try {
      const next = await auth.request(API + name, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload), signal: AbortSignal.timeout(65000) });
      if (epoch !== sessionGeneration || token !== operation) return;
      if (name === 'save') dirty = false;
      accept(next);
      if (['detect', 'stop'].includes(name)) onSync();
    } catch (error) {
      if (epoch === sessionGeneration && token === operation) { message(error.message || '相機操作未完成。'); void poll(); }
    } finally {
      if (epoch === sessionGeneration && token === operation) { busy = false; render(); }
    }
  }
  $('table-camera-source').addEventListener('change', () => {
    const rtsp = $('table-camera-source').value === 'rtsp';
    $('table-camera-rtsp-field').hidden = !rtsp; $('table-camera-webcam-field').hidden = rtsp;
    $('table-camera-rtsp').value = '';
  });
  $('table-camera-preview').addEventListener('click', () => {
    const source = $('table-camera-source').value === 'rtsp' ? { kind: 'rtsp', address: $('table-camera-rtsp').value.trim() } : { kind: 'webcam', index: Number($('table-camera-index').value) };
    $('table-camera-rtsp').value = '';
    void action('preview', { source });
  });
  $('table-camera-stop').addEventListener('click', () => { void action('stop', { sessionId: status?.sessionId }); });
  $('table-camera-save').addEventListener('click', () => { void action('save', { sessionId: status?.sessionId, configRevision: baseRevision, regions: draft }); });
  $('table-camera-detect').addEventListener('click', () => { void action('detect', { sessionId: status?.sessionId }); });
  $('table-camera-table').addEventListener('change', () => { coordinates(); draw(); });
  $('table-camera-clear-region').addEventListener('click', () => { if (canEdit() && draft) { draft.tables[selected()] = null; dirty = true; coordinates(); draw(); render(); } });
  $('table-camera-reload-regions').addEventListener('click', () => { dirty = false; message(''); accept(status); });
  for (const key of coordinateKeys) $('table-camera-' + key).addEventListener('input', () => {
    if (!canEdit() || !draft) return;
    draft.tables[selected()] = coordinateKeys.map(k => $('table-camera-' + k).value === '' ? null : Number($('table-camera-' + k).value));
    dirty = true; draw(); render();
  });
  function point(event) {
    const rect = canvas.getBoundingClientRect(), [width, height] = draft.frameSize;
    return [Math.max(0, Math.min(width, Math.round((event.clientX - rect.left) * width / rect.width))), Math.max(0, Math.min(height, Math.round((event.clientY - rect.top) * height / rect.height)))];
  }
  canvas.addEventListener('pointerdown', event => {
    if (!canEdit() || !draft || event.button !== 0) return;
    event.preventDefault(); canvas.setPointerCapture(event.pointerId);
    drawing = { pointer: event.pointerId, start: point(event), table: selected() };
  });
  canvas.addEventListener('pointermove', event => {
    if (!drawing || drawing.pointer !== event.pointerId || !canEdit()) return;
    const [x, y] = point(event), [a, b] = drawing.start;
    draft.tables[drawing.table] = [Math.min(a, x), Math.min(b, y), Math.max(a, x), Math.max(b, y)];
    dirty = true; coordinates(); draw(); render();
  });
  for (const name of ['pointerup', 'pointercancel', 'lostpointercapture']) canvas.addEventListener(name, () => { drawing = null; });
  function stopPolling() {
    generation++; clearInterval(statusTimer); clearTimeout(frameTimer);
    statusRequest?.abort(); frameRequest?.abort(); statusRequest = null; frameRequest = null;
    closeBitmap(); drawing = null;
  }
  function startPolling() {
    stopPolling();
    if (!active()) return;
    void poll(); void frames(); statusTimer = setInterval(poll, 1000);
  }
  document.addEventListener('visibilitychange', () => { if (visible) startPolling(); });
  root.hidden = true;
  return {
    refreshTables: poll,
    onPageChange(next) {
      const nextVisible = Boolean(next && hasRole('admin'));
      if (nextVisible === visible) return;
      visible = nextVisible; root.hidden = !visible; startPolling();
    },
    clear() {
      sessionGeneration++; operation++; visible = false; stopPolling();
      status = null; draft = null; dirty = false; busy = false; lastSyncedPhases = ''; $('table-camera-rtsp').value = ''; message(''); root.hidden = true;
    },
  };
}
