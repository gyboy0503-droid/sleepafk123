import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { AuthError } from './auth.js';
import { TABLE_NUMBERS } from '../dist/table-timers-domain.js';

const MAX_RECORD = 1_400_000;
const CAMERA_STARTUP_TIMEOUT_MS = 15_000;
const emptyTables = numbers => Object.fromEntries(numbers.map(table => [table, { phase: 'unknown', elapsedMs: 0, roundId: null, clear: false }]));

function includeTables(regions, numbers) {
  if (!regions) return null;
  return { frameSize: regions.frameSize, tables: Object.fromEntries(numbers.map(table => [table, regions.tables[table] ?? null])) };
}

export function validateCameraSource(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new AuthError('請選擇相機來源。');
  if (input.kind === 'webcam' && Object.keys(input).length === 2 && Number.isInteger(input.index) && input.index >= 0 && input.index <= 31) return { kind: 'webcam', index: input.index };
  if (input.kind === 'rtsp' && Object.keys(input).length === 2 && typeof input.address === 'string' && input.address.length <= 2048 && !/[\x00-\x20\x7f]/.test(input.address)) {
    try {
      const url = new URL(input.address);
      if (['rtsp:', 'rtsps:'].includes(url.protocol) && url.hostname && !url.hash) return { kind: 'rtsp', address: input.address };
    } catch { /* Do not echo the address or its credentials. */ }
  }
  throw new AuthError('Webcam 編號需為 0～31，監視器需使用有效的 RTSP／RTSPS 網址。');
}

export function validateCameraRegions(input, tableNumbers = TABLE_NUMBERS) {
  const invalid = () => { throw new AuthError('桌框須對應目前已新增的桌號，至少設定一桌，且各桌不能重疊。'); };
  if (!input || Object.keys(input).length !== 2 || !Array.isArray(input.frameSize) || input.frameSize.length !== 2 || input.frameSize.some(n => !Number.isInteger(n) || n < 1 || n > 8192)) invalid();
  if (!input.tables || typeof input.tables !== 'object' || Array.isArray(input.tables) || Object.keys(input.tables).length !== tableNumbers.length || tableNumbers.some(table => !Object.hasOwn(input.tables, table))) invalid();
  const [width, height] = input.frameSize, seen = [];
  for (const box of Object.values(input.tables)) {
    if (box === null) continue;
    if (!Array.isArray(box) || box.length !== 4 || box.some(n => !Number.isInteger(n))) invalid();
    const [a, b, c, d] = box;
    if (!(0 <= a && a < c && c <= width && 0 <= b && b < d && d <= height) || seen.some(([x, y, z, w]) => a < z && x < c && b < w && y < d)) invalid();
    seen.push(box);
  }
  if (!seen.length) invalid();
  return structuredClone(input);
}

export function createLocalTableCamera({ project, dataRoot, occupancy, modelKind, getTableNumbers = () => TABLE_NUMBERS, spawnProcess = spawn, clock = Date.now }) {
  let worker = null, lastError = '', used = false, closed = false;
  let tableNumbers = TABLE_NUMBERS;
  let sourceQueue = Promise.resolve();
  const serializedSource = work => { const next = sourceQueue.then(work); sourceQueue = next.catch(() => {}); return next; };
  const config = resolve(dataRoot, '.data', 'table-camera', 'tables.json');

  async function refreshTables() {
    tableNumbers = await getTableNumbers();
    return tableNumbers;
  }

  function snapshot() {
    if (worker) worker.viewedAt = clock();
    const info = worker?.info;
    const fresh = Boolean(worker?.frame && clock() - worker.frameAt <= 2500);
    const defaultMessage = worker ? '正在啟動 Python 相機服務，請稍候。' : '選擇來源，開啟預覽後即可設定桌框。';
    return { available: true, sessionId: worker?.id ?? null, mode: info?.mode || (worker ? 'starting' : 'stopped'),
      message: lastError || info?.message || defaultMessage,
      sourceLabel: worker?.label || '', targetFps: 28, actualFps: fresh ? info?.actualFps || 0 : 0,
      device: info?.device || '', frameReady: fresh, frameSize: info?.frameSize || null,
      tableNumbers, regions: includeTables(info?.regions, tableNumbers), configRevision: info?.configRevision || 0,
      tables: fresh ? info?.tables || null : null,
      confirmationMs: fresh ? info?.confirmationMs || {} : {},
      syncFailed: worker?.syncFailed || false, lastSyncAt: worker?.lastSyncAt || null };
  }
  function requireWorker(input) {
    if (!worker || input?.sessionId !== worker.id) throw new AuthError('相機已停止或已由另一個視窗重新開啟，請更新畫面。', 409);
    return worker;
  }
  function rejectPending(item, message) {
    for (const request of item.pending.values()) { clearTimeout(request.timeout); request.reject(new AuthError(message, 503)); }
    item.pending.clear();
  }
  function release(item) {
    if (item.claimed) void serializedSource(() => occupancy.release({ sourceId: item.id })).catch(() => {});
  }
  function ended(item, message) {
    clearTimeout(item.startupTimer);
    rejectPending(item, '相機服務已停止，請重新開啟預覽。');
    release(item);
    item.frame = null;
    if (worker !== item) return;
    worker = null;
    if (message) lastError = message;
  }
  function halt(item) {
    item.child.stdin.end();
    // Explicitly stop only our owned child, including blocked capture/model work.
    item.child.kill();
    ended(item);
  }
  function applyInfo(item, record) {
    if (!['preview', 'loading', 'detecting'].includes(record.mode)) return;
    if (record.type === 'status') clearTimeout(item.startupTimer);
    item.info = { mode: record.mode, message: String(record.message || '').slice(0, 400),
      frameSize: record.frameSize, regions: record.regions, configRevision: record.configRevision,
      actualFps: Number.isFinite(record.actualFps) ? Math.max(0, record.actualFps) : 0,
      tables: record.tables || null,
      confirmationMs: record.confirmationMs || {},
      device: record.device === 'GPU' ? 'GPU' : 'CPU' };
  }
  function received(item, record) {
    if (worker !== item) return;
    if (record.type === 'frame') {
      if (typeof record.jpeg !== 'string' || record.jpeg.length > MAX_RECORD) return;
      const frame = Buffer.from(record.jpeg, 'base64');
      if (frame.length > 1_000_000 || frame[0] !== 0xff || frame[1] !== 0xd8) return;
      item.frame = frame; item.frameAt = clock();
    } else if (record.type === 'status' || record.type === 'reply') {
      applyInfo(item, record);
      if (record.type === 'reply') {
        const pending = item.pending.get(record.id);
        if (!pending) return;
        clearTimeout(pending.timeout); item.pending.delete(record.id);
        if (record.ok) pending.resolve(snapshot());
        else pending.reject(new AuthError(String(record.error || '相機操作未完成。').slice(0, 400)));
      }
    } else if (record.type === 'tables' && item.claimed) {
      const sequence = ++item.sequence;
      void serializedSource(async () => {
        if (worker !== item || !item.claimed) return;
        try {
          await occupancy.observe({ sourceId: item.id, sequence, tables: record.tables });
          item.syncFailed = false; item.lastSyncAt = clock();
        } catch { item.syncFailed = true; }
      });
    } else if (record.type === 'fatal') {
      lastError = String(record.error || 'Python 相機服務已中斷。').slice(0, 400);
      halt(item);
    }
  }
  function command(item, action, fields = {}) {
    if (item.pending.size) throw new AuthError('上一個相機操作仍在處理，請稍候。', 409);
    const id = randomUUID();
    return new Promise((resolveReply, reject) => {
      const timeout = setTimeout(() => {
        item.pending.delete(id);
        lastError = '相機操作逾時，已停止相機，請重新開啟預覽。';
        halt(item); reject(new AuthError(lastError, 503));
      }, 60_000);
      item.pending.set(id, { resolve: resolveReply, reject, timeout });
      item.child.stdin.write(JSON.stringify({ id, action, ...fields }) + '\n');
    });
  }

  const idleCheck = setInterval(() => {
    if (worker && !worker.claimed && worker.pending.size === 0 && clock() - worker.viewedAt > 60_000) halt(worker);
  }, 10_000).unref();

  return {
    get occupancy() { return used ? occupancy : null; },
    snapshot,
    async status() { await refreshTables(); return snapshot(); },
    frame(sessionId) {
      const item = requireWorker({ sessionId });
      item.viewedAt = clock();
      return item.frame && clock() - item.frameAt <= 2500 ? item.frame : null;
    },
    async preview(input) {
      if (closed) throw new AuthError('網站服務正在關閉。', 503);
      const source = validateCameraSource(input?.source);
      if (worker) throw new AuthError('相機已開啟。要更換來源，請先按「停止相機」。', 409);
      // Reserve ownership before the first await; parallel tabs cannot open two cameras.
      const item = { id: randomUUID(), label: source.kind === 'webcam' ? `USB Webcam ${source.index}` : 'RTSP 監視器',
        info: null, frame: null, frameAt: 0, viewedAt: clock(), pending: new Map(), sequence: 0, claimed: false, child: null };
      worker = item; lastError = '';
      try {
        const numbers = await refreshTables();
        await mkdir(resolve(config, '..'), { recursive: true });
        if (worker !== item || closed) throw new AuthError('相機啟動已取消。', 409);
        const child = item.child = spawnProcess(process.env.TABLE_OCCUPANCY_PYTHON || 'python', ['-u', '-B', resolve(project, 'tools', 'table-occupancy', 'web_camera.py')], {
          cwd: project, windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'ignore'],
          env: { ...process.env, PYTHONIOENCODING: 'utf-8', TABLE_CAMERA_RTSP: '', OPENAI_API_KEY: '', DATABASE_URL: '' },
        });
        child.stdin.on('error', () => { if (worker === item) { lastError = 'Python 相機連線已中斷，請重新開啟預覽。'; halt(item); } });
        child.once('error', () => ended(item, '無法啟動 Python。請確認電腦可執行 python，或設定 TABLE_OCCUPANCY_PYTHON。'));
        child.once('close', () => ended(item, worker === item ? '相機服務已停止，請重新開啟預覽。' : ''));
        let buffer = '';
        child.stdout.setEncoding('utf8').on('data', chunk => {
          buffer += chunk;
          let newline;
          while ((newline = buffer.indexOf('\n')) !== -1) {
            const line = buffer.slice(0, newline); buffer = buffer.slice(newline + 1);
            if (line.length > MAX_RECORD) { lastError = '相機影像過大，請降低來源解析度後重試。'; halt(item); return; }
            try { received(item, JSON.parse(line)); } catch { lastError = '相機資料格式異常，請重新開啟預覽。'; halt(item); return; }
          }
          if (buffer.length > MAX_RECORD) { lastError = '相機資料格式異常，請重新開啟預覽。'; halt(item); }
        });
        item.startupTimer = setTimeout(() => {
          if (worker !== item) return;
          lastError = 'Python 相機服務啟動逾時。請重新開啟相機預覽。';
          halt(item);
        }, CAMERA_STARTUP_TIMEOUT_MS).unref();
        // Camera credentials stay in private pipes, never process arguments or saved config.
        child.stdin.write(JSON.stringify({ source, config, tableNumbers: numbers, modelKind }) + '\n');
        return snapshot();
      } catch (error) {
        clearTimeout(item.startupTimer);
        if (worker === item) worker = null;
        if (error instanceof AuthError) throw error;
        throw new AuthError('相機預覽無法啟動，請確認 Python 與設定資料夾。', 503);
      }
    },
    async save(input) {
      const numbers = await refreshTables();
      const item = requireWorker(input), regions = validateCameraRegions(input.regions, numbers);
      if (item.info?.mode !== 'preview') throw new AuthError('請在預覽模式設定桌框。', 409);
      if (!Number.isInteger(input.configRevision)) throw new AuthError('請更新桌框設定後重試。', 409);
      return command(item, 'save', { regions, configRevision: input.configRevision, tableNumbers: numbers });
    },
    async detect(input) {
      const numbers = await refreshTables();
      const item = requireWorker(input);
      if (item.info?.mode !== 'preview' || item.pending.size || item.claimed) throw new AuthError('相機正在處理另一個操作。', 409);
      if (!item.info.regions) throw new AuthError('請先設定並儲存桌框。');
      item.claimed = true;
      try {
        await serializedSource(() => occupancy.observe({ sourceId: item.id, sequence: ++item.sequence, tables: emptyTables(numbers) }));
        if (worker !== item) throw new AuthError('相機已停止。', 409);
        used = true;
        return await command(item, 'detect', { tableNumbers: numbers });
      } catch (error) {
        // A released source ID cannot be reused, so a failed start needs a new preview.
        lastError = error instanceof AuthError ? error.message : '偵測啟動失敗，請重新開啟預覽。';
        if (worker === item) halt(item);
        throw error;
      }
    },
    stop(input) {
      const item = requireWorker(input);
      if (item.child) halt(item); else { worker = null; }
      lastError = '';
      return snapshot();
    },
    close() {
      closed = true; clearInterval(idleCheck);
      if (worker?.child) halt(worker); else worker = null;
    },
  };
}
