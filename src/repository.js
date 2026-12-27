import { createRestaurantState, executeAction, inventorySummary, normalizeRestaurantState } from '../dist/operations.js';
import { AuthError, authorizeAction, getSessionUser, handleAuthApi, readJsonBody, requireRole, verifySameOrigin } from './auth.js';
import { handleRecipeSuggestion } from './ai.js';
import { CustomerError, handleCustomerApi } from './customer.js';
import { handleMemberApi } from './members.js';
import { expireLeftovers } from '../dist/leftovers-domain.js';
import { handleLeftoverSearch } from './leftovers.js';
import { isStaffMealAction, getStaffNotifications } from '../dist/staff-meals-domain.js';
import { readActiveStaffRoster } from './staff-meals.js';
import { executeTableTimerAction, getTableTimer } from '../dist/table-timers-domain.js';
import { readMenuImage, uploadMenuImage, requireStoredMenuImage } from './menu-images.js';
import { DEFAULT_BRANCH, branchWithId } from '../dist/branches.js';
import { resolveBranch } from './branches.js';

export class AppError extends Error {
  constructor(message, status = 400, code) { super(message); this.status = status; if (code) this.code = code; }
}
function snapshot(row) { return { version: row.version, state: normalizeRestaurantState(JSON.parse(row.payload)), updatedAt: row.updated_at }; }
function snapshotId(branchId) {
  if (!branchWithId(branchId)) throw new AppError('請選擇有效的分店。');
  return branchId === DEFAULT_BRANCH ? 'main' : 'branch-' + branchId;
}
export async function readState(db, now = Date.now(), branchId = DEFAULT_BRANCH) {
  const id = snapshotId(branchId);
  const select = () => db.prepare('SELECT version, payload, updated_at FROM restaurant_state WHERE id = ?').bind(id).first();
  let row = await select();
  if (!row) {
    const state = createRestaurantState(now);
    if (branchId !== DEFAULT_BRANCH) {
      Object.assign(state, { menu: [], ingredients: [], lots: [], tasks: [], history: [] });
    }
    await db.prepare('INSERT OR IGNORE INTO restaurant_state (id, version, payload, updated_at) VALUES (?, ?, ?, ?)').bind(id, 0, JSON.stringify(state), now).run();
    row = await select();
  }
  if (!row) throw new Error('資料初始化失敗。');
  // Enforce the business-day boundary in storage as well as in order validation.
  // A compare-and-swap prevents archiving from overwriting a concurrent order.
  for (let attempt = 0; attempt < 3; attempt++) {
    const current = snapshot(row);
    if (!expireLeftovers(current.state, now).changed) return current;
    const result = await db.prepare('UPDATE restaurant_state SET version = ?, payload = ?, updated_at = ? WHERE id = ? AND version = ?')
      .bind(current.version + 1, JSON.stringify(current.state), now, id, current.version).run();
    if (result.meta?.changes === 1) return { version: current.version + 1, state: current.state, updatedAt: now };
    row = await select();
    if (!row) throw new Error('資料讀取失敗。');
  }
  throw new AppError('資料正在更新，請稍後重新載入。', 409);
}
function validateActionInput(input) {
  if (!input || !Number.isSafeInteger(input.version) || input.version < 0 || typeof input.requestId !== 'string' || !/^[a-zA-Z0-9-]{8,80}$/.test(input.requestId)) throw new AppError('操作識別或資料版本不正確。');
}
export async function mutateState(db, input, now = Date.now(), { customerMemberId = null, staffUser = null, staffRoster = null, branchId = DEFAULT_BRANCH } = {}) {
  validateActionInput(input);
  const current = await readState(db, now, branchId);
  const staffMealAction = isStaffMealAction(input.action?.type);
  const fingerprint = JSON.stringify({ action: input.action, staff: input.staff, ...(staffMealAction ? { staffUserId: staffUser?.id ?? null } : {}) });
  const customerOrder = input.action?.type === 'createOrder' && input.action.data?.source === 'customer' && input.staff === '客戶點餐' && input.action.data.id === 'customer-' + input.requestId;
  const existingOrder = customerOrder ? current.state.orders.find(order => order.id === input.action.data.id) : null;
  // Owner is supplied only by the public API's authenticated member session.
  // It is frozen at first commit, even when receipts expire or requests race.
  if (existingOrder && (existingOrder.memberId || null) !== customerMemberId) throw new AppError('會員登入狀態已改變。請回到原本的點餐身分，再確認同一筆訂單。', 409, 'MEMBER_ORDER_ACCOUNT_CHANGED');
  const prior = current.state.requests.find(r => r.id === input.requestId);
  if (prior) {
    if (prior.fingerprint !== fingerprint) throw new AppError('同一操作識別不能用於不同內容。', 409);
    if (customerOrder && !existingOrder) throw new AppError('這張訂單已不在目前資料中，請洽服務人員確認。', 409);
    return { ...current, replayed: true };
  }
  // Requests are bounded to 500 records, but an existing customer order remains
  // an idempotency receipt. Its server-generated fingerprint survives menu edits.
  if (existingOrder) {
    if (existingOrder.requestFingerprint !== fingerprint) throw new AppError('同一訂單識別不能用於不同內容。', 409);
    return { ...current, replayed: true };
  }
  if (input.version !== current.version) throw new AppError('其他操作已更新資料，已載入最新版本；請檢查後再操作。', 409);
  if (staffUser && input.action?.type === 'saveRecipe' && input.action.data?.leftover && !current.state.menu.some(dish => dish.id === input.action.data.id)) {
    throw new AppError('即期食材開發的新料理請先到「員工餐與評價」保存配方、製作試吃，再由管理員核准上架。', 400, 'STAFF_MEAL_REQUIRED');
  }
  let next;
  try { next = executeAction(current.state, input.action, input.staff, now, { user: staffUser, roster: staffRoster }); }
  catch (error) { throw new AppError(error.message, error.code === 'TABLE_TIMER_CONFLICT' ? 409 : 400, error.code); }
  if (customerOrder) {
    const order = next.orders.find(order => order.id === input.action.data.id);
    order.requestFingerprint = fingerprint;
    if (customerMemberId) order.memberId = customerMemberId;
  }
  next.requests = [{ id: input.requestId, fingerprint }, ...current.state.requests].slice(0, 500);
  const payload = JSON.stringify(next);
  if (new TextEncoder().encode(payload).length > 800000) throw new AppError('本輪演練資料已達容量上限，請先備份並重新演練。', 413);
  const guardStaff = Boolean(db.staffBranches && staffUser);
  const scopeGuard = guardStaff ? " AND EXISTS (SELECT 1 FROM staff_users WHERE id = ? AND active = 1 AND role = ? AND (role = 'admin' OR branch_id = ?))" : '';
  const scopeArgs = guardStaff ? [staffUser.id, staffUser.role, branchId] : [];
  const result = await db.prepare('UPDATE restaurant_state SET version = ?, payload = ?, updated_at = ? WHERE id = ? AND version = ?' + scopeGuard).bind(current.version + 1, payload, now, snapshotId(branchId), current.version, ...scopeArgs).run();
  if (result.meta?.changes !== 1) throw new AppError('其他操作已更新資料，已載入最新版本；請檢查後再操作。', 409);
  return { version: current.version + 1, state: next, updatedAt: now, replayed: false };
}

// Only confirmed occupancy transitions use the shared restaurant snapshot.
// Raw observations and source health never produce writes or request receipts.
export async function saveAutomaticTableTransition(db, table, event, now) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const current = await readState(db, now);
    const timer = current.state.tableTimers.find(entry => entry.table === table);
    if (!timer) return null;
    const starting = event.type === 'started';
    const round = timer.occupancyRoundStartedAt ?? (timer.autoDining ? timer.startedAt : null);
    if (starting ? round !== null : round === null || round > event.at) return timer;
    const moveTimer = starting ? timer.status === 'idle' && (timer.updatedAt === null || timer.updatedAt < event.at) : timer.autoDining;
    const elapsed = !starting && moveTimer ? getTableTimer(current.state, table, event.at).elapsedMs : null;
    if (moveTimer) executeTableTimerAction(current.state, { type: starting ? 'startTableTimer' : 'resetTableTimer', data: { table, expectedRevision: timer.revision } }, '桌位自動偵測', starting ? event.at : now);
    const next = current.state.tableTimers.find(entry => entry.table === table);
    // A confirmed round stays latched across manual controls and a process restart.
    // When a manual timer owns the controls, only latch metadata is written.
    if (moveTimer) next.updatedAt = now;
    if (starting) {
      next.occupancyRoundStartedAt = event.at;
      if (moveTimer) next.autoDining = true;
    } else {
      delete next.occupancyRoundStartedAt;
      if (moveTimer) next.lastAutoDurationMs = elapsed;
    }
    const payload = JSON.stringify(current.state);
    if (new TextEncoder().encode(payload).length > 800000) throw new AppError('本輪演練資料已達容量上限，請先備份並重新演練。', 413);
    const result = await db.prepare('UPDATE restaurant_state SET version = ?, payload = ?, updated_at = ? WHERE id = ? AND version = ?')
      .bind(current.version + 1, payload, now, 'main', current.version).run();
    if (result.meta?.changes === 1) return next;
  }
  throw new AppError('桌位計時資料正在更新，暫時無法保存。', 409);
}

export async function saveLiveTableSync(db, { sourceId, tables }, now) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const current = await readState(db, now);
    let changed = false;
    for (const [key, report] of Object.entries(tables)) {
      const table = Number(key);
      const lookup = () => current.state.tableTimers.find(entry => entry.table === table);
      let timer = lookup();
      if (!timer || report.phase === 'unknown') continue;
      const seenRound = Boolean(timer.liveRoundId);
      const newRound = report.phase === 'dining' && timer.liveRoundId !== report.roundId;
      const sameSourceNewRound = seenRound && timer.liveSourceId === sourceId && newRound;
      const applyTimer = (type, at, settings = {}) => {
        executeTableTimerAction(current.state, { type, data: { table, expectedRevision: timer.revision, ...settings } }, '即時座位偵測', at);
        timer = lookup();
        timer.updatedAt = now;
      };
      // A new confirmed round from the same process proves a clear happened,
      // even if the network missed all intervening snapshots.
      if (seenRound && (report.clear || sameSourceNewRound)) {
        if (timer.autoDining) {
          applyTimer('resetTableTimer', now);
          timer.liveAutoReset = true;
        }
        delete timer.liveSourceId;
        delete timer.liveRoundId;
        changed = true;
      }
      if (report.phase !== 'dining' || (timer.liveSourceId === sourceId && timer.liveRoundId === report.roundId)) continue;
      const startedAt = Math.max(0, now - report.elapsedMs);
      const adopt = Boolean(timer.liveRoundId);
      if (!adopt && timer.status === 'idle' && (timer.liveAutoReset || timer.updatedAt === null || timer.updatedAt < startedAt)) {
        applyTimer('startTableTimer', startedAt, { mode: 'elapsed' });
        timer.autoDining = true;
      }
      // On a camera-process restart without a verified clear, keep any old
      // timer/override and associate it with the new anonymous round.
      timer.liveSourceId = sourceId;
      timer.liveRoundId = report.roundId;
      changed = true;
    }
    if (!changed) return current.state.tableTimers;
    const payload = JSON.stringify(current.state);
    if (new TextEncoder().encode(payload).length > 800000) throw new AppError('本輪演練資料已達容量上限，請先備份並重新演練。', 413);
    const result = await db.prepare('UPDATE restaurant_state SET version = ?, payload = ?, updated_at = ? WHERE id = ? AND version = ?')
      .bind(current.version + 1, payload, now, 'main', current.version).run();
    if (result.meta?.changes === 1) return current.state.tableTimers;
  }
  throw new AppError('桌位計時資料正在更新，暫時無法保存。', 409);
}

const json = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
export async function handleApi(request, env) {
  const url = new URL(request.url);
  try {
    const imageResponse = await readMenuImage(request, env);
    if (imageResponse) return imageResponse;
    const customerResponse = await handleCustomerApi(request, env, { readState, mutateState });
    if (customerResponse) return customerResponse;
    const memberResponse = await handleMemberApi(request, env, { readState });
    if (memberResponse) return memberResponse;
    if (!env.PUBLIC_SITE && !request.headers.get('oai-authenticated-user-id')) return json({ error: '請使用已登入的私人網站連結。' }, 401);
    if (url.pathname === '/api/menu-images' && request.method === 'POST') return await uploadMenuImage(request, env);
    const occupancy = env.LOCAL_TABLE_OCCUPANCY;
    if (url.pathname === '/api/table-occupancy/samples' && request.method === 'POST' && occupancy?.mode === 'video') {
      if (!occupancy.accepts(request.headers.get('authorization'))) throw new AuthError('桌位偵測來源未授權。', 401);
      return json(await occupancy.observe(await readJsonBody(request)));
    }
    if (['/api/table-occupancy/live', '/api/table-occupancy/live/release'].includes(url.pathname) && request.method === 'POST' && occupancy?.mode === 'live') {
      if (!occupancy.accepts(request.headers.get('authorization'))) throw new AuthError('即時桌位偵測來源未授權。', 401);
      const input = await readJsonBody(request);
      return json(await (url.pathname.endsWith('/release') ? occupancy.release(input) : occupancy.observe(input)));
    }
    const input = request.method === 'POST' ? await readJsonBody(request.clone()) : undefined;
    if (url.pathname === '/api/action' && request.method === 'POST') validateActionInput(input);
    const authResponse = await handleAuthApi(request, env, input);
    if (authResponse) return authResponse;
    const user = await getSessionUser(request, env.DB);
    requireRole(user, ['admin', 'warehouse', 'chef', 'waiter']);
    if (url.pathname === '/api/branch-inventory' && request.method === 'GET') {
      requireRole(user, ['admin', 'warehouse']);
      const branchId = resolveBranch(env.DB, url);
      const current = await readState(env.DB, Date.now(), branchId);
      const items = inventorySummary(current.state).map(({ name, unit, category, available, nearExpiry, low }) => ({ name, unit, category, available, nearExpiry, low }));
      return json({ branchId, items });
    }
    const branchId = resolveBranch(env.DB, url, user);
    if (url.pathname.startsWith('/api/table-camera/')) {
      requireRole(user, ['admin']);
      verifySameOrigin(request);
      const camera = branchId === DEFAULT_BRANCH ? env.LOCAL_TABLE_CAMERA : null;
      if (url.pathname === '/api/table-camera/status' && request.method === 'GET') return json(camera ? await camera.status() : { available: false });
      if (!camera) throw new AuthError('目前服務不提供相機控制，請使用本機網站。', 503);
      if (url.pathname === '/api/table-camera/frame' && request.method === 'GET') {
        const frame = camera.frame(url.searchParams.get('session'));
        return new Response(frame, { status: frame ? 200 : 204, headers: { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'same-origin' } });
      }
      const action = url.pathname.slice('/api/table-camera/'.length);
      if (request.method === 'POST' && ['preview', 'save', 'detect', 'stop'].includes(action)) return json(await camera[action](input));
      throw new AuthError('不支援的相機操作。', 405);
    }
    if (url.pathname === '/api/table-timers/clock' && request.method === 'GET') {
      requireRole(user, ['admin', 'waiter']);
      return json({ serverNow: Date.now() });
    }
    if (url.pathname === '/api/table-occupancy' && request.method === 'GET') {
      requireRole(user, ['admin', 'waiter']);
      return json(occupancy && branchId === DEFAULT_BRANCH ? await occupancy.snapshot() : { enabled: false, simulated: false, tables: [] });
    }
    if (url.pathname === '/api/table-occupancy/live/authorize-config' && request.method === 'POST' && occupancy?.mode === 'live') {
      requireRole(user, ['admin']);
      if (branchId !== DEFAULT_BRANCH) throw new AuthError('此分店尚未設定相機。', 403);
      return json({ authorized: true });
    }
    if (url.pathname === '/api/table-occupancy/simulate' && request.method === 'POST' && occupancy?.mode === 'simulate') {
      requireRole(user, ['admin']);
      if (branchId !== DEFAULT_BRANCH) throw new AuthError('此分店尚未設定相機。', 403);
      return json(await occupancy.simulate(input));
    }
    const readBranch = () => readState(env.DB, Date.now(), branchId);
    if (url.pathname === '/api/state' && request.method === 'GET') return json(await readBranch());
    if (url.pathname === '/api/staff-meals/notifications' && request.method === 'GET') return json({ notifications: getStaffNotifications((await readBranch()).state, user) });
    if (url.pathname === '/api/action' && request.method === 'POST') {
      authorizeAction(user, input.action);
      if (input.action?.type === 'resetDemo' && branchId !== DEFAULT_BRANCH) throw new AuthError('此分店不提供重設示範資料。', 403);
      if (input.action?.type === 'saveRecipe' && input.action.data?.imageUrl) await requireStoredMenuImage(env, input.action.data.imageUrl);
      const staffRoster = input.action?.type === 'openStaffMealRatings' ? await readActiveStaffRoster(env.DB, branchId) : null;
      return json(await mutateState(env.DB, { ...input, staff: user.name }, Date.now(), { staffUser: user, staffRoster, branchId }));
    }
    if (url.pathname === '/api/recipes/suggest' && request.method === 'POST') {
      requireRole(user, ['admin', 'chef']);
      return handleRecipeSuggestion(request, env, user, (await readBranch()).state);
    }
    if (url.pathname === '/api/leftovers/search' && request.method === 'POST') {
      requireRole(user, ['admin', 'chef']);
      return handleLeftoverSearch(request, env, user, (await readBranch()).state);
    }
    return json({ error: '不支援此 API 路徑或方法。' }, 405);
  } catch (error) {
    if (error instanceof AppError || error instanceof AuthError || error instanceof CustomerError) return json({ error: error.message, ...(error.code ? { code: error.code } : {}) }, error.status);
    console.error('Restaurant persistence error:', error.message);
    return json({ error: '資料暫時無法保存，請稍後重試。' }, 503);
  }
}
