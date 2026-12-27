import { DEFAULT_BRANCH, branchWithId } from '../dist/branches.js';

const ROLES = new Set(['admin', 'warehouse', 'chef', 'waiter']);
const SESSION_COOKIE = 'restaurant_session';
const SESSION_TTL = 12 * 60 * 60 * 1000;
const LOGIN_WINDOW = 15 * 60 * 1000;
const PASSWORD_ITERATIONS = 100000;

export class AuthError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}
export const authJson = (value, status = 200, headers = {}) => new Response(JSON.stringify(value), {
  status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers },
});
function hex(bytes) { return [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join(''); }
function fromHex(value) { return Uint8Array.from(value.match(/.{2}/g) || [], byte => parseInt(byte, 16)); }
function randomHex(length) { return hex(crypto.getRandomValues(new Uint8Array(length))); }
async function digest(value) { return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value)))); }
function validatePassword(password) {
  if (typeof password !== 'string' || password.length < 10 || password.length > 128) throw new AuthError('密碼請設定 10～128 個字元。');
  return password;
}
function usernameValue(value) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{2,39}$/.test(value)) throw new AuthError('帳號需為 3～40 個英文字母、數字、底線、句點或連字號，並以英文字母或數字開頭。');
  return value.toLowerCase();
}
function nameValue(value) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 50) throw new AuthError('姓名請填寫 1～50 個字。');
  return value.trim();
}
function roleValue(value) { if (!ROLES.has(value)) throw new AuthError('帳號角色不正確。'); return value; }
export async function hashPassword(password) {
  validatePassword(password);
  const salt = randomHex(16);
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
  const hash = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt: fromHex(salt), iterations: PASSWORD_ITERATIONS, hash: 'SHA-256' }, key, 256);
  return `pbkdf2_sha256$${PASSWORD_ITERATIONS}$${salt}$${hex(new Uint8Array(hash))}`;
}
export async function verifyPassword(password, saved) {
  if (typeof password !== 'string' || password.length > 128 || typeof saved !== 'string') return false;
  const [algorithm, iterations, salt, expected] = saved.split('$');
  if (algorithm !== 'pbkdf2_sha256' || Number(iterations) !== PASSWORD_ITERATIONS || !/^[a-f0-9]{32}$/.test(salt || '') || !/^[a-f0-9]{64}$/.test(expected || '')) return false;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
  const actual = new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', salt: fromHex(salt), iterations: PASSWORD_ITERATIONS, hash: 'SHA-256' }, key, 256));
  const expectedBytes = fromHex(expected);
  let difference = 0;
  for (let index = 0; index < actual.length; index++) difference |= actual[index] ^ expectedBytes[index];
  return difference === 0;
}
function publicUser(row) {
  return { id: row.id, username: row.username, name: row.name, role: row.role, active: Boolean(row.active), ...(row.branch_id ? { branchId: row.branch_id } : {}) };
}
function branchValue(db, value) {
  if (value === undefined) return null;
  if (!db.staffBranches || !branchWithId(value)) throw new AuthError('請選擇有效的所屬分店。');
  return value;
}
export async function listStaffUsers(db) {
  const fields = db.staffBranches ? ', branch_id' : '';
  const jsonField = db.staffBranches ? ", 'branch_id', branch_id" : '';
  const row = await db.prepare(`SELECT json_group_array(json_object('id', id, 'username', username, 'name', name, 'role', role, 'active', active${jsonField})) AS users FROM (SELECT id, username, name, role, active${fields} FROM staff_users ORDER BY created_at, username)`).bind().first();
  return JSON.parse(row?.users || '[]').map(publicUser);
}
function cookieToken(request) {
  const entries = (request.headers.get('cookie') || '').split(';').map(part => part.trim());
  const token = entries.find(part => part.startsWith(SESSION_COOKIE + '='))?.slice(SESSION_COOKIE.length + 1);
  return /^[a-f0-9]{64}$/.test(token || '') ? token : null;
}
function sessionCookie(request, token = '', expires = SESSION_TTL) {
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${Math.floor(expires / 1000)}${new URL(request.url).protocol === 'https:' ? '; Secure' : ''}`;
}
async function startSession(request, db, user, now) {
  const token = randomHex(32);
  await db.prepare('DELETE FROM staff_sessions WHERE expires_at <= ?').bind(now).run();
  // Credential changes racing with login cannot create a session from stale credentials.
  const result = await db.prepare('INSERT INTO staff_sessions (token_hash, user_id, auth_version, created_at, expires_at) SELECT ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM staff_users WHERE id = ? AND username = ? AND password_hash = ? AND role = ? AND auth_version = ? AND active = 1)').bind(await digest(token), user.id, user.auth_version, now, now + SESSION_TTL, user.id, user.username, user.password_hash, user.role, user.auth_version).run();
  if (result.meta?.changes !== 1) throw new AuthError('帳號資訊已變更，請重新登入。', 401);
  if (!(await getSessionUser(new Request(request.url, { headers: { cookie: `${SESSION_COOKIE}=${token}` } }), db, now))) throw new AuthError('帳號資訊已變更，請重新登入。', 401);
  return authJson({ user: publicUser(user), needsSetup: false }, 200, { 'Set-Cookie': sessionCookie(request, token) });
}
export async function getSessionUser(request, db, now = Date.now()) {
  const token = cookieToken(request);
  if (!token) return null;
  const branchField = db.staffBranches ? ', u.branch_id' : '';
  const row = await db.prepare(`SELECT u.id, u.username, u.name, u.role, u.active${branchField} FROM staff_sessions s JOIN staff_users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ? AND u.active = 1 AND s.auth_version = u.auth_version`).bind(await digest(token), now).first();
  return row ? publicUser(row) : null;
}
export function requireRole(user, allowed) {
  if (!user) throw new AuthError('請先登入餐廳員工帳號。', 401);
  if (!allowed.includes(user.role)) throw new AuthError('您的帳號沒有執行這項操作的權限。', 403);
}
export function verifySameOrigin(request) {
  const origin = request.headers.get('origin');
  const site = request.headers.get('sec-fetch-site');
  if ((origin && origin !== new URL(request.url).origin) || site === 'cross-site') throw new AuthError('操作來源不正確。', 403);
}
export async function readJsonBody(request) {
  verifySameOrigin(request);
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') throw new AuthError('請使用 JSON 操作格式。', 415);
  const body = await request.text();
  if (new TextEncoder().encode(body).length > 20000) throw new AuthError('操作內容過長。', 413);
  let input;
  try { input = JSON.parse(body); } catch { throw new AuthError('操作內容無法解析。'); }
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new AuthError('操作內容必須是 JSON 物件。');
  return input;
}
async function needsSetup(db) { return !(await db.prepare('SELECT id FROM staff_users LIMIT 1').bind().first()); }
async function consumeLoginLimit(db, key, limit, now) {
  await db.prepare('INSERT INTO staff_login_limits (key, attempts, window_start) VALUES (?, 1, ?) ON CONFLICT(key) DO UPDATE SET attempts = CASE WHEN window_start <= ? THEN 1 ELSE attempts + 1 END, window_start = CASE WHEN window_start <= ? THEN excluded.window_start ELSE window_start END').bind(key, now, now - LOGIN_WINDOW, now - LOGIN_WINDOW).run();
  const row = await db.prepare('SELECT attempts FROM staff_login_limits WHERE key = ?').bind(key).first();
  if (row.attempts > limit) throw new AuthError('登入嘗試過於頻繁，請於 15 分鐘後再試。', 429);
}
async function login(request, db, input, now) {
  const source = request.headers.get('cf-connecting-ip') || request.headers.get('oai-authenticated-user-id') || 'local';
  const sourceKey = 'source:' + await digest(source);
  await consumeLoginLimit(db, sourceKey, 40, now);
  const username = typeof input.username === 'string' ? input.username.trim().toLowerCase() : '';
  if (username.length > 40 || typeof input.password !== 'string' || input.password.length > 128) throw new AuthError('帳號或密碼不正確。', 401);
  const accountKey = 'account:' + await digest(username);
  await consumeLoginLimit(db, accountKey, 8, now);
  const row = await db.prepare('SELECT * FROM staff_users WHERE username = ?').bind(username).first();
  // A missing account still performs PBKDF2 so account existence is not exposed by response timing.
  const dummyHash = `pbkdf2_sha256$${PASSWORD_ITERATIONS}$00000000000000000000000000000000$${'0'.repeat(64)}`;
  const valid = await verifyPassword(input.password, row?.password_hash || dummyHash);
  if (!valid || !row?.active) throw new AuthError('帳號或密碼不正確，或此帳號已停用。', 401);
  await db.prepare('DELETE FROM staff_login_limits WHERE key = ?').bind(accountKey).run();
  await db.prepare('DELETE FROM staff_login_limits WHERE window_start <= ?').bind(now - LOGIN_WINDOW).run();
  return startSession(request, db, row, now);
}
async function createUser(db, input, now, firstAdmin = false) {
  const row = { id: crypto.randomUUID(), username: usernameValue(input.username), name: nameValue(input.name), role: firstAdmin ? 'admin' : roleValue(input.role), active: 1 };
  const passwordHash = await hashPassword(input.password);
  const branch = firstAdmin ? null : branchValue(db, input.branchId);
  if (db.staffBranches) row.branch_id = branch ?? DEFAULT_BRANCH;
  const fields = 'id, username, name, role, active, password_hash, created_at, updated_at' + (db.staffBranches ? ', branch_id' : '');
  const params = [row.id, row.username, row.name, row.role, 1, passwordHash, now, now];
  if (db.staffBranches) params.push(row.branch_id);
  const placeholders = params.map(() => '?').join(', ');
  const statement = firstAdmin ? `SELECT ${placeholders} WHERE NOT EXISTS (SELECT 1 FROM staff_users)` : `VALUES (${placeholders})`;
  let result;
  try { result = await db.prepare(`INSERT INTO staff_users (${fields}) ${statement}`).bind(...params).run(); }
  catch (error) {
    if (/unique|constraint/i.test(error.message) && !/check|not null/i.test(error.message)) throw new AuthError('這個帳號名稱已被使用。', 409);
    throw error;
  }
  if (result.meta?.changes !== 1) throw new AuthError('管理員已完成建立，請改用登入。', 409);
  return { ...row, password_hash: passwordHash, auth_version: 0 };
}
async function updateUser(db, id, input, actor, now) {
  const current = await db.prepare('SELECT * FROM staff_users WHERE id = ?').bind(id).first();
  if (!current) throw new AuthError('找不到這個員工帳號。', 404);
  const username = input.username === undefined ? null : usernameValue(input.username);
  const name = input.name === undefined ? null : nameValue(input.name);
  const role = input.role === undefined ? null : roleValue(input.role);
  const branch = branchValue(db, input.branchId);
  if (input.active !== undefined && typeof input.active !== 'boolean') throw new AuthError('帳號啟用狀態必須是布林值。');
  const active = input.active === undefined ? null : Number(input.active);
  if (actor.id === id && active === 0) throw new AuthError('您不能停用目前登入的帳號。', 409);
  const passwordHash = input.password === undefined ? null : await hashPassword(input.password);
  // The last-admin guard is part of the UPDATE, so concurrent demotions cannot remove all administrators.
  let result;
  try {
    const branchSet = db.staffBranches ? 'branch_id = COALESCE(?, branch_id), ' : '';
    const branchChanged = db.staffBranches ? ' OR COALESCE(?, branch_id) != branch_id' : '';
    const branchArgs = db.staffBranches ? [branch] : [];
    result = await db.prepare(`UPDATE staff_users SET username = COALESCE(?, username), name = COALESCE(?, name), role = COALESCE(?, role), active = COALESCE(?, active), password_hash = COALESCE(?, password_hash), ${branchSet}auth_version = auth_version + CASE WHEN COALESCE(?, username) != username OR COALESCE(?, role) != role OR COALESCE(?, active) != active OR COALESCE(?, password_hash) != password_hash${branchChanged} THEN 1 ELSE 0 END, updated_at = ? WHERE id = ? AND (active != 1 OR role != 'admin' OR (COALESCE(?, active) = 1 AND COALESCE(?, role) = 'admin') OR EXISTS (SELECT 1 FROM staff_users other WHERE other.active = 1 AND other.role = 'admin' AND other.id != ?))`).bind(username, name, role, active, passwordHash, ...branchArgs, username, role, active, passwordHash, ...branchArgs, now, id, active, role, id).run();
  } catch (error) {
    if (error.code === '23505' || /unique/i.test(error.message || '')) throw new AuthError('這個帳號名稱已被使用。', 409);
    throw new AuthError('帳號更新失敗，請稍後再試。', 503);
  }
  if (result.meta?.changes !== 1) throw new AuthError('至少必須保留一個已啟用的管理員帳號。', 409);
  if ((username !== null && username !== current.username) || (role !== null && role !== current.role) || (active !== null && active !== current.active) || (branch !== null && branch !== current.branch_id) || input.password !== undefined) await db.prepare('DELETE FROM staff_sessions WHERE user_id = ? AND auth_version != (SELECT auth_version FROM staff_users WHERE id = ?)').bind(id, id).run();
  const branchField = db.staffBranches ? ', branch_id' : '';
  return publicUser(await db.prepare(`SELECT id, username, name, role, active${branchField} FROM staff_users WHERE id = ?`).bind(id).first());
}
async function deleteUser(db, id, input, actor) {
  const current = await db.prepare('SELECT id, username FROM staff_users WHERE id = ?').bind(id).first();
  if (!current) throw new AuthError('找不到這個員工帳號。', 404);
  if (actor.id === id) throw new AuthError('您不能刪除目前登入的帳號。', 409);
  if (typeof input.username !== 'string' || input.username !== current.username) throw new AuthError('帳號名稱已變更或刪除確認不正確，請重新確認帳號。', 409);
  // Check the confirmation and last administrator against the actual row in one statement.
  // Restaurant history is stored separately and remains attached to the original user ID.
  const result = await db.prepare("DELETE FROM staff_users WHERE id = ? AND username = ? AND (active != 1 OR role != 'admin' OR EXISTS (SELECT 1 FROM staff_users other WHERE other.active = 1 AND other.role = 'admin' AND other.id != ?))").bind(id, input.username, id).run();
  if (result.meta?.changes !== 1) throw new AuthError('帳號狀態已變更或這是最後一個已啟用的管理員，請重新載入帳號清單。', 409);
  try { await db.prepare('DELETE FROM staff_sessions WHERE user_id = ?').bind(id).run(); }
  catch { /* A deleted user cannot authenticate or pass the session JOIN, even if orphaned session rows remain. */ }
  return { deleted: true, id };
}
export function authorizeAction(user, action) {
  if (action?.type === 'addTable') return requireRole(user, ['admin']);
  requireRole(user, ['admin', 'warehouse', 'chef', 'waiter']);
  if (user.role === 'admin') return;
  if (['rateStaffMeal', 'markStaffNotificationRead'].includes(action?.type)) return;
  const allowed = {
    warehouse: ['addIngredient', 'receiveStock', 'setMinStock', 'wasteStock'],
    chef: ['saveRecipe', 'consumeRecipe', 'saveStaffMealDevelopment', 'prepareStaffMeal', 'openStaffMealRatings', 'closeStaffMealRatings'],
    waiter: ['createOrder', 'applyService', 'changeService', 'startTableTimer', 'pauseTableTimer', 'resetTableTimer'],
  };
  if (allowed[user.role]?.includes(action?.type)) return;
  if (action?.type === 'transitionOrder') {
    const transition = action.data?.expectedStatus + '>' + action.data?.status;
    if (user.role === 'chef' && ['confirmed>preparing', 'preparing>ready'].includes(transition)) return;
    if (user.role === 'waiter' && ['ready>served', 'confirmed>cancelled'].includes(transition)) return;
  }
  throw new AuthError('您的帳號沒有執行這項操作的權限。', 403);
}
export async function handleAuthApi(request, env, input, now = Date.now()) {
  const path = new URL(request.url).pathname;
  if (path === '/api/auth/session' && request.method === 'GET') {
    const setup = await needsSetup(env.DB);
    return authJson({ user: await getSessionUser(request, env.DB, now), needsSetup: setup, aiConfigured: Boolean(env.OPENAI_API_KEY), ...(setup && env.STAFF_SETUP_TOKEN ? { setupTokenRequired: true } : {}) });
  }
  if (path === '/api/auth/setup' && request.method === 'POST') {
    if (!(await needsSetup(env.DB))) throw new AuthError('管理員已完成建立，請改用登入。', 409);
    if (env.PUBLIC_SITE && !env.STAFF_SETUP_TOKEN) throw new AuthError('管理員初始化尚未設定，請聯絡網站擁有者。', 503);
    if (env.STAFF_SETUP_TOKEN) {
      const supplied = typeof input?.setupToken === 'string' && input.setupToken.length <= 256 ? input.setupToken : '';
      const expectedHash = await digest(env.STAFF_SETUP_TOKEN), suppliedHash = await digest(supplied);
      let difference = 0;
      for (let index = 0; index < expectedHash.length; index++) difference |= expectedHash.charCodeAt(index) ^ suppliedHash.charCodeAt(index);
      if (difference) throw new AuthError('管理員初始化碼不正確。', 403);
    }
    return startSession(request, env.DB, await createUser(env.DB, input, now, true), now);
  }
  if (path === '/api/auth/login' && request.method === 'POST') return login(request, env.DB, input, now);
  if (path === '/api/auth/logout' && request.method === 'POST') {
    const token = cookieToken(request);
    if (token) await env.DB.prepare('DELETE FROM staff_sessions WHERE token_hash = ?').bind(await digest(token)).run();
    return authJson({ user: null }, 200, { 'Set-Cookie': sessionCookie(request, '', 0) });
  }
  if (path === '/api/auth/users' || /^\/api\/auth\/users\/[^/]+(?:\/delete)?$/.test(path)) {
    const actor = await getSessionUser(request, env.DB, now);
    requireRole(actor, ['admin']);
    if (path === '/api/auth/users' && request.method === 'GET') {
      return authJson({ users: await listStaffUsers(env.DB) });
    }
    if (path === '/api/auth/users' && request.method === 'POST') return authJson({ user: publicUser(await createUser(env.DB, input, now)) }, 201);
    if (/^\/api\/auth\/users\/[^/]+\/delete$/.test(path) && request.method === 'POST') return authJson(await deleteUser(env.DB, decodeURIComponent(path.slice('/api/auth/users/'.length, -'/delete'.length)), input, actor));
    if (path !== '/api/auth/users' && request.method === 'POST') return authJson({ user: await updateUser(env.DB, decodeURIComponent(path.slice('/api/auth/users/'.length)), input, actor, now) });
  }
  return null;
}
