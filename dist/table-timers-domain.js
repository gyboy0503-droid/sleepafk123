export const TABLE_NUMBERS = Object.freeze([1, 2, 3]);
export const MAX_TABLE_NUMBER = 99;
export const isValidTableNumber = value => Number.isInteger(value) && value >= 1 && value <= MAX_TABLE_NUMBER;

export function getTableNumbers(state) {
  if (!Array.isArray(state?.tableNumbers)) return [...TABLE_NUMBERS];
  return [...new Set([...TABLE_NUMBERS, ...state.tableNumbers.filter(isValidTableNumber)])].sort((a, b) => a - b);
}
const ACTIONS = new Set(['startTableTimer', 'pauseTableTimer', 'resetTableTimer']);
const nonNegativeInteger = value => Number.isSafeInteger(value) && value >= 0;
const timestamp = value => nonNegativeInteger(value) ? value : null;
const defaultTimer = table => ({ table, mode: 'elapsed', status: 'idle', elapsedMs: 0, startedAt: null, durationMs: null, revision: 0, runRevision: 0, updatedAt: null, updatedBy: '' });

// Supply idle timers for newly configured tables and for older snapshots.
export function normalizeTableTimers(value, tableNumbers = TABLE_NUMBERS) {
  const entries = Array.isArray(value) ? value : [];
  return tableNumbers.map(table => {
    const saved = entries.find(timer => timer && typeof timer === 'object' && !Array.isArray(timer) && timer.table === table);
    if (!saved) return defaultTimer(table);
    const durationMs = Number.isSafeInteger(saved.durationMs) && saved.durationMs > 0 && saved.durationMs <= 86400000 ? saved.durationMs : null;
    const mode = saved.mode === 'countdown' && durationMs !== null ? 'countdown' : 'elapsed';
    let status = ['idle', 'running', 'paused'].includes(saved.status) ? saved.status : 'idle';
    const startedAt = timestamp(saved.startedAt);
    if (status === 'running' && startedAt === null) status = 'paused';
    const revision = nonNegativeInteger(saved.revision) ? saved.revision : 0;
    const runRevision = status === 'idle' ? 0 : nonNegativeInteger(saved.runRevision) && saved.runRevision <= revision ? saved.runRevision : revision;
    return {
      table, mode, status,
      elapsedMs: status === 'idle' ? 0 : nonNegativeInteger(saved.elapsedMs) ? saved.elapsedMs : 0,
      startedAt: status === 'running' ? startedAt : null,
      durationMs: mode === 'countdown' ? durationMs : null,
      revision, runRevision,
      updatedAt: timestamp(saved.updatedAt),
      updatedBy: typeof saved.updatedBy === 'string' ? saved.updatedBy.slice(0, 50) : '',
      ...(status === 'running' && saved.autoDining === true ? { autoDining: true } : {}),
      ...(nonNegativeInteger(saved.occupancyRoundStartedAt) ? { occupancyRoundStartedAt: saved.occupancyRoundStartedAt } : {}),
      ...(typeof saved.liveSourceId === 'string' && typeof saved.liveRoundId === 'string' ? { liveSourceId: saved.liveSourceId.slice(0, 36), liveRoundId: saved.liveRoundId.slice(0, 36) } : {}),
      ...(status === 'idle' && saved.liveAutoReset === true ? { liveAutoReset: true } : {}),
      ...(nonNegativeInteger(saved.lastAutoDurationMs) ? { lastAutoDurationMs: saved.lastAutoDurationMs } : {}),
    };
  });
}

export function requireRegisteredTable(state, table) {
  if (!getTableNumbers(state).includes(table)) throw new Error('請選擇已設定的桌號。');
}

// This projection does not change saved state. Countdown timers keep running
// after zero, making overdue time recoverable after refresh or a closed tab.
export function getTableTimer(state, table, now = Date.now()) {
  requireRegisteredTable(state, table);
  if (typeof now !== 'number' || !Number.isFinite(now) || now < 0) throw new Error('計時時間格式不正確。');
  const [timer] = normalizeTableTimers(state?.tableTimers, [table]);
  const runningMs = timer.status === 'running' ? Math.max(0, Math.floor(now - timer.startedAt)) : 0;
  const elapsedMs = Math.min(Number.MAX_SAFE_INTEGER, timer.elapsedMs + runningMs);
  const remainingMs = timer.mode === 'countdown' ? Math.max(0, timer.durationMs - elapsedMs) : null;
  const overtimeMs = timer.mode === 'countdown' ? Math.max(0, elapsedMs - timer.durationMs) : 0;
  return { ...timer, elapsedMs, remainingMs, overtimeMs, isDue: timer.mode === 'countdown' && timer.status !== 'idle' && elapsedMs >= timer.durationMs };
}

export function isTableTimerAction(type) { return ACTIONS.has(type); }

// All timestamps and elapsed values come from the server. Only explicit
// controls are persisted; no periodic tick or due-state write is necessary.
export function executeTableTimerAction(state, action, staff, now = Date.now()) {
  if (!isTableTimerAction(action?.type)) throw new Error('未支援的餐桌計時操作。');
  if (!nonNegativeInteger(now)) throw new Error('計時時間格式不正確。');
  if (typeof staff !== 'string' || !staff.trim() || staff.length > 50) throw new Error('操作人員格式不正確。');
  const data = action.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('餐桌計時操作格式不正確。');
  requireRegisteredTable(state, data.table);
  if (!nonNegativeInteger(data.expectedRevision)) throw new Error('餐桌計時版本不正確，請更新資料後重試。');
  const timers = normalizeTableTimers(state.tableTimers, getTableNumbers(state)), timer = timers.find(timer => timer.table === data.table);
  if (timer.revision !== data.expectedRevision) {
    const error = new Error('這桌計時已由其他操作更新，請更新資料後重試。');
    error.code = 'TABLE_TIMER_CONFLICT';
    throw error;
  }
  if (timer.revision === Number.MAX_SAFE_INTEGER) throw new Error('餐桌計時版本已達上限，請聯絡管理員。');
  const idleStart = action.type === 'startTableTimer' && timer.status === 'idle';
  const fields = idleStart ? ['table', 'expectedRevision', 'mode', 'durationMinutes'] : ['table', 'expectedRevision'];
  if (Object.keys(data).some(key => !fields.includes(key))) throw new Error(idleStart ? '餐桌計時包含不支援的設定；時間由伺服器計算。' : '進行中的計時不能更換設定，請先重設。');

  if (action.type === 'startTableTimer') {
    if (timer.status === 'running') throw new Error('這桌已在計時中。');
    if (idleStart) {
      const mode = data.mode === undefined ? timer.mode : data.mode;
      if (!['elapsed', 'countdown'].includes(mode)) throw new Error('請選擇正計時或倒數計時。');
      if (mode === 'countdown') {
        const minutes = data.durationMinutes === undefined && timer.mode === 'countdown' ? timer.durationMs / 60000 : data.durationMinutes;
        if (!Number.isSafeInteger(minutes) || minutes < 1 || minutes > 1440) throw new Error('倒數時間請填寫 1～1440 分鐘的整數。');
        timer.durationMs = minutes * 60000;
      } else {
        if (data.durationMinutes !== undefined && data.durationMinutes !== null) throw new Error('正計時不接受倒數時間。');
        timer.durationMs = null;
      }
      timer.mode = mode;
      timer.runRevision = timer.revision + 1;
    }
    timer.status = 'running'; timer.startedAt = now;
  } else if (action.type === 'pauseTableTimer') {
    if (timer.status !== 'running') throw new Error('只有進行中的計時可以暫停。');
    timer.elapsedMs = getTableTimer(state, data.table, now).elapsedMs;
    timer.status = 'paused'; timer.startedAt = null;
  } else {
    timer.status = 'idle'; timer.elapsedMs = 0; timer.startedAt = null; timer.runRevision = 0;
  }
  // An explicit employee control owns the timer for the rest of this round.
  delete timer.autoDining;
  delete timer.liveAutoReset;
  timer.revision++; timer.updatedAt = now; timer.updatedBy = staff.trim();
  state.tableTimers = timers;
  return state;
}
