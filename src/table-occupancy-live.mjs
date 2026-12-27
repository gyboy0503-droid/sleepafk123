import { createHash, timingSafeEqual } from 'node:crypto';
import { AuthError } from './auth.js';
import { readState, saveLiveTableSync } from './repository.js';
import { getTableNumbers, TABLE_NUMBERS } from '../dist/table-timers-domain.js';

export const LIVE_SYNC_TIMEOUT_MS = 65_000;
const PHASES = new Set(['empty', 'waiting', 'dining', 'unknown']);
const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);
const digest = value => createHash('sha256').update(value).digest();
const hasFields = (value, fields) => value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key));

function validateReport(input, tableNumbers) {
  if (!hasFields(input, ['sourceId', 'sequence', 'tables']) || !uuid(input.sourceId) || !Number.isSafeInteger(input.sequence) || input.sequence < 1 ||
      !input.tables || typeof input.tables !== 'object' || Array.isArray(input.tables)) throw new AuthError('即時桌位狀態格式不正確。');
  const allowed = new Set(tableNumbers.map(String));
  // Older sessions may not have calibrated newly created tables yet.
  if (TABLE_NUMBERS.some(table => !Object.hasOwn(input.tables, table)) ||
      Object.keys(input.tables).some(table => !allowed.has(table))) throw new AuthError('即時桌位狀態格式不正確。');
  for (const item of Object.values(input.tables)) {
    if (!hasFields(item, ['phase', 'elapsedMs', 'roundId', 'clear']) || !PHASES.has(item.phase) || typeof item.clear !== 'boolean' ||
        !Number.isSafeInteger(item.elapsedMs) || item.elapsedMs < 0 || item.elapsedMs > 31_536_000_000 ||
        (item.roundId === null ? item.elapsedMs !== 0 || item.phase === 'dining' : !uuid(item.roundId) || item.elapsedMs < 180_000 || !['dining', 'unknown'].includes(item.phase)) ||
        (item.clear && !['empty', 'waiting'].includes(item.phase))) throw new AuthError('即時桌位、計時或離席資訊格式不正確。');
  }
  return input;
}

export function createLiveTableOccupancy({ db, token, clock = Date.now }) {
  const expected = digest('Bearer ' + token);
  let queue = Promise.resolve(), source = null;
  const retired = new Set();
  const fresh = now => source && now >= source.receivedAt && now - source.receivedAt <= LIVE_SYNC_TIMEOUT_MS;

  function serialized(work) {
    const next = queue.then(work);
    queue = next.catch(() => {});
    return next;
  }
  function retire(id) {
    retired.add(id);
    if (retired.size > 16) retired.delete(retired.values().next().value);
  }

  return {
    mode: 'live',
    accepts(header) { return typeof header === 'string' && header.length <= 264 && timingSafeEqual(expected, digest(header)); },
    observe(input) {
      return serialized(async () => {
        const now = clock();
        const { state } = await readState(db, now);
        const report = validateReport(input, getTableNumbers(state));
        if (retired.has(report.sourceId) || (fresh(now) && source.id !== report.sourceId)) throw new AuthError('目前已有即時相機來源，請先關閉原程式。', 409);
        if (source?.id === report.sourceId && report.sequence <= source.sequence) throw new AuthError('收到較舊或重複的桌位狀態；已保留最新狀態。', 409);
        await saveLiveTableSync(db, report, now);
        if (source && source.id !== report.sourceId) retire(source.id);
        source = { id: report.sourceId, sequence: report.sequence, receivedAt: now, tables: report.tables };
        return { accepted: true };
      });
    },
    release(input) {
      if (!hasFields(input, ['sourceId']) || !uuid(input.sourceId)) throw new AuthError('來源識別格式不正確。');
      return serialized(() => {
        if (source?.id === input.sourceId) { retire(source.id); source = null; }
        return { accepted: true };
      });
    },
    snapshot() {
      return serialized(async () => {
        const now = clock(), { state } = await readState(db, now), online = fresh(now);
        return { enabled: true, simulated: false, live: true, tables: state.tableTimers.map(timer => {
          const report = online ? source.tables[timer.table] : null;
          return { table: timer.table, phase: report?.phase === 'unknown' || !report ? 'empty' : report.phase, online: Boolean(report && report.phase !== 'unknown'), auto: Boolean(timer.autoDining && timer.liveRoundId), lastDurationMs: null };
        }) };
      });
    },
  };
}
