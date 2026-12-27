import { createHash, timingSafeEqual } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { AuthError } from './auth.js';
import { readState, saveAutomaticTableTransition } from './repository.js';
import { getTableNumbers, TABLE_NUMBERS } from '../dist/table-timers-domain.js';
import { advanceOccupancy, TABLE_OCCUPANCY_SAMPLE_MAX_GAP_MS } from '../dist/table-occupancy-domain.js';

const statuses = new Set(['present', 'absent', 'unknown']);
const own = (input, key) => Object.prototype.hasOwnProperty.call(input, key);
const digest = value => createHash('sha256').update(value).digest();

export function readOccupancyConfig({ project, dataRoot, port, mode, token }) {
  if (port === 6768 && mode !== 'person') throw new Error('6768 保留給 YOLO26n 人物偵測試用。請使用對應啟動檔。');
  if (!mode) return null;
  if (!['simulate', 'video', 'live', 'person'].includes(mode)) throw new Error('桌位偵測模式須為 simulate、video、live 或 person。');
  if (!Number.isInteger(port) || port < 1 || port > 65535 || [4173, 6767].includes(port)) throw new Error('桌位偵測試用必須使用 4173 和 6767 以外的本機埠。');
  if (mode === 'person' && port !== 6768) throw new Error('YOLO26n 人物偵測試用使用本機埠 6768。');
  const qa = resolve(project, '.data', 'qa-runs'), candidate = resolve(dataRoot);
  if (dirname(candidate) !== qa || !/^[a-zA-Z0-9][a-zA-Z0-9-]{0,79}$/.test(basename(candidate))) throw new Error('桌位偵測試用必須使用 .data/qa-runs 下的獨立資料目錄。');
  const calibration = resolve(candidate, '.data', 'table-camera');
  for (const directory of [resolve(project, '.data'), qa, candidate, resolve(candidate, '.data'), ...(mode === 'person' ? [calibration] : [])]) {
    const item = lstatSync(directory, { throwIfNoEntry: false });
    if (item && (!item.isDirectory() || item.isSymbolicLink())) throw new Error('桌位偵測隔離資料夾不可使用連結。');
  }
  // Also reject junctions that may be reported as directories on Windows.
  if (lstatSync(qa, { throwIfNoEntry: false }) && realpathSync(qa) !== resolve(realpathSync(project), '.data', 'qa-runs')) throw new Error('無法確認桌位偵測資料已隔離。');
  for (const suffix of ['', '-wal', '-shm']) {
    const item = lstatSync(resolve(candidate, '.data', 'restaurant.sqlite' + suffix), { throwIfNoEntry: false });
    if (item && (!item.isFile() || item.isSymbolicLink() || item.nlink > 1)) throw new Error('桌位偵測資料檔不可使用連結。');
  }
  if (mode === 'person') {
    if (lstatSync(calibration, { throwIfNoEntry: false }) && realpathSync(calibration) !== resolve(realpathSync(project), '.data', 'qa-runs', basename(candidate), '.data', 'table-camera')) throw new Error('無法確認人物偵測桌框已隔離。');
    const file = lstatSync(resolve(calibration, 'tables.json'), { throwIfNoEntry: false });
    if (file && (!file.isFile() || file.isSymbolicLink() || file.nlink > 1)) throw new Error('人物偵測桌框不可使用連結。');
  }
  if (mode !== 'simulate' && (typeof token !== 'string' || !/^[\x21-\x7e]{32,256}$/.test(token))) throw new Error('影像模式需要 32～256 字元的不含空白來源權杖。');
  return { mode, token };
}

function readSamples(input) {
  const tables = input?.tables;
  if (!tables || typeof tables !== 'object' || Array.isArray(tables) || Object.keys(input).length !== 1 || Object.keys(tables).length !== 3 ||
      TABLE_NUMBERS.some(table => !own(tables, table) || !statuses.has(tables[table]))) throw new AuthError('桌位觀測需包含第 1～3 桌，有人、無人或未知。');
  return TABLE_NUMBERS.map(table => [table, tables[table]]);
}

export function createLocalTableOccupancy({ db, mode, token, clock = Date.now }) {
  const expected = mode === 'video' ? digest('Bearer ' + token) : null;
  const states = new Map(), simulated = new Map();
  let queue = Promise.resolve(), ready = false;
  function serialized(work) {
    const next = queue.then(work);
    queue = next.catch(() => {});
    return next;
  }
  async function project(now) {
    const { state } = await readState(db, now);
    if (!ready) {
      for (const timer of state.tableTimers) {
        const since = timer.occupancyRoundStartedAt ?? (timer.autoDining ? timer.startedAt : null);
        if (since !== null) states.set(timer.table, { phase: 'dining', since, diningSince: since, online: false, lastObservedAt: null });
      }
      ready = true;
    }
    return { enabled: true, simulated: mode === 'simulate', tables: state.tableTimers.map(timer => {
      const current = states.get(timer.table);
      const fresh = Number.isSafeInteger(current?.lastObservedAt) && now >= current.lastObservedAt && now - current.lastObservedAt <= TABLE_OCCUPANCY_SAMPLE_MAX_GAP_MS;
      return { table: timer.table, phase: current?.phase || 'empty', online: Boolean(fresh && current.online), auto: Boolean(timer.autoDining), lastDurationMs: timer.lastAutoDurationMs ?? null };
    }) };
  }
  async function apply(entries, now) {
    if (!ready) await project(now);
    for (const [table, status] of entries) {
      const { state, event } = advanceOccupancy(states.get(table), { now, status });
      if (event) await saveAutomaticTableTransition(db, table, event, now);
      states.set(table, state);
    }
  }
  return {
    mode,
    accepts(header) { return expected !== null && typeof header === 'string' && header.length <= 264 && timingSafeEqual(expected, digest(header)); },
    snapshot() { return serialized(() => project(clock())); },
    observe(input) {
      const entries = readSamples(input), now = clock();
      return serialized(async () => { await apply(entries, now); return { accepted: true }; });
    },
    simulate(input) {
      const invalid = () => { throw new AuthError('請選擇已新增的桌號及有效的模擬訊號。'); };
      if (Object.keys(input).length !== 2 || !statuses.has(input.status)) invalid();
      return serialized(async () => {
        const now = clock(), { state } = await readState(db, now);
        if (!getTableNumbers(state).includes(input.table)) invalid();
        simulated.set(input.table, input.status);
        await apply(simulated, now);
        return project(now);
      });
    },
    tickSimulation() { return serialized(() => apply(simulated, clock())); },
  };
}
