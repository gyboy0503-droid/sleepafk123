import { AuthError, authJson, hashPassword, verifyPassword, readJsonBody } from './auth.js';

import { availableBranches } from './branches.js';

const COOKIE = 'restaurant_member_session';
const SESSION_TTL = 7 * 24 * 60 * 60 * 1000;
const LOGIN_WINDOW = 15 * 60 * 1000;
const REGISTER_WINDOW = 60 * 60 * 1000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DUMMY_HASH = `pbkdf2_sha256$100000$00000000000000000000000000000000$${'0'.repeat(64)}`;
const hex = bytes => [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');
const digest = async value => hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))));
const publicMember = row => ({ id: row.id, username: row.username, name: row.name });

function onlyFields(input, fields) {
  if (Object.keys(input).some(key => !fields.includes(key))) throw new AuthError('操作包含不支援的欄位。');
}
function usernameValue(value) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{2,39}$/.test(value)) throw new AuthError('帳號需為 3～40 個英文字母、數字、底線、句點或連字號，並以英文字母或數字開頭。');
  return value.toLowerCase();
}
function nameValue(value) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 50) throw new AuthError('姓名請填寫 1～50 個字。');
  return value.trim();
}
function passwordValue(value) {
  if (typeof value !== 'string' || value.length < 10 || value.length > 128) throw new AuthError('密碼請設定 10～128 個字元。');
  return value;
}
function cookieToken(request) {
  const value = (request.headers.get('cookie') || '').split(';').map(part => part.trim()).find(part => part.startsWith(COOKIE + '='))?.slice(COOKIE.length + 1);
  return /^[a-f0-9]{64}$/.test(value || '') ? value : null;
}
function sessionCookie(request, token = '', ttl = SESSION_TTL) {
  return `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${Math.floor(ttl / 1000)}${new URL(request.url).protocol === 'https:' ? '; Secure' : ''}`;
}
async function loadSession(request, db, now) {
  const token = cookieToken(request);
  if (!token) return null;
  return db.prepare('SELECT u.*, s.token_hash FROM member_sessions s JOIN member_users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ? AND s.auth_version = u.auth_version').bind(await digest(token), now).first();
}
export async function getMemberSession(request, db, now = Date.now()) {
  const row = await loadSession(request, db, now);
  return row ? publicMember(row) : null;
}
async function requireSession(request, db, now) {
  const row = await loadSession(request, db, now);
  if (!row) throw new AuthError('請先登入會員帳號。', 401);
  verifyMemberContext(request, row);
  return row;
}
// The header asserts the page's known account. Cookie identity still supplies
// all authority; an absent assertion remains compatible with ordinary API clients.
export function verifyMemberContext(request, member) {
  const expected = request.headers.get('x-member-context');
  if (expected === null) return;
  if (!UUID.test(expected)) throw new AuthError('會員頁面身分不正確，請重新確認登入狀態。');
  if (expected.toLowerCase() !== member?.id) {
    const failure = new AuthError('會員已在其他頁面切換，請確認目前帳戶後重新操作。', 409);
    failure.code = 'MEMBER_ACCOUNT_CHANGED';
    throw failure;
  }
}
async function startSession(request, db, member, now, status = 200) {
  const token = hex(crypto.getRandomValues(new Uint8Array(32)));
  await db.prepare('DELETE FROM member_sessions WHERE expires_at <= ?').bind(now).run();
  // A password change invalidates old versions immediately, even before cleanup.
  // The guarded INSERT rejects login verified against a superseded password.
  const result = await db.prepare('INSERT INTO member_sessions (token_hash, user_id, auth_version, created_at, expires_at) SELECT ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM member_users WHERE id = ? AND password_hash = ? AND auth_version = ?)').bind(await digest(token), member.id, member.auth_version, now, now + SESSION_TTL, member.id, member.password_hash, member.auth_version).run();
  if (result.meta?.changes !== 1) throw new AuthError('會員登入資訊已變更，請重新登入。', 401);
  const current = await loadSession(new Request(request.url, { headers: { Cookie: `${COOKIE}=${token}` } }), db, now);
  if (!current) throw new AuthError('會員登入資訊已變更，請重新登入。', 401);
  return authJson({ member: publicMember(current) }, status, { 'Set-Cookie': sessionCookie(request, token) });
}
async function sourceKey(request) {
  return await digest(request.headers.get('cf-connecting-ip') || request.headers.get('oai-authenticated-user-id') || 'local');
}
async function consumeLimit(db, key, limit, window, now) {
  await db.prepare('INSERT INTO member_auth_limits (key, attempts, window_start) VALUES (?, 1, ?) ON CONFLICT(key) DO UPDATE SET attempts = CASE WHEN window_start <= ? THEN 1 ELSE attempts + 1 END, window_start = CASE WHEN window_start <= ? THEN excluded.window_start ELSE window_start END').bind(key, now, now - window, now - window).run();
  const row = await db.prepare('SELECT attempts FROM member_auth_limits WHERE key = ?').bind(key).first();
  if (row.attempts > limit) throw new AuthError(window === REGISTER_WINDOW ? '註冊嘗試過於頻繁，請於 1 小時後再試。' : '登入或密碼驗證嘗試過於頻繁，請於 15 分鐘後再試。', 429);
  await db.prepare('DELETE FROM member_auth_limits WHERE window_start <= ?').bind(now - REGISTER_WINDOW).run();
}
async function register(request, db, input, now) {
  onlyFields(input, ['username', 'name', 'password']);
  await consumeLimit(db, 'register:source:' + await sourceKey(request), 30, REGISTER_WINDOW, now);
  const row = { id: crypto.randomUUID(), username: usernameValue(input.username), name: nameValue(input.name), auth_version: 0, password_hash: await hashPassword(passwordValue(input.password)) };
  try {
    await db.prepare('INSERT INTO member_users (id, username, name, password_hash, auth_version, favorites_json, created_at, updated_at) VALUES (?, ?, ?, ?, 0, ?, ?, ?)').bind(row.id, row.username, row.name, row.password_hash, '[]', now, now).run();
  } catch (failure) {
    if (/unique|constraint/i.test(failure.message) && !/check|not null/i.test(failure.message)) throw new AuthError('這個會員帳號名稱已被使用。', 409);
    throw failure;
  }
  return startSession(request, db, row, now, 201);
}
async function login(request, db, input, now) {
  onlyFields(input, ['username', 'password']);
  await consumeLimit(db, 'auth:source:' + await sourceKey(request), 40, LOGIN_WINDOW, now);
  let username;
  try { username = usernameValue(typeof input.username === 'string' ? input.username.trim() : input.username); }
  catch { throw new AuthError('帳號或密碼不正確。', 401); }
  if (typeof input.password !== 'string' || input.password.length > 128) throw new AuthError('帳號或密碼不正確。', 401);
  const accountKey = 'login:account:' + await digest(username);
  await consumeLimit(db, accountKey, 8, LOGIN_WINDOW, now);
  const row = await db.prepare('SELECT * FROM member_users WHERE username = ?').bind(username).first();
  const valid = await verifyPassword(input.password, row?.password_hash || DUMMY_HASH);
  if (!valid || !row) throw new AuthError('帳號或密碼不正確。', 401);
  const response = await startSession(request, db, row, now);
  await db.prepare('DELETE FROM member_auth_limits WHERE key = ?').bind(accountKey).run();
  return response;
}
async function updateName(request, db, input, now) {
  onlyFields(input, ['name']);
  const row = await requireSession(request, db, now), name = nameValue(input.name);
  const result = await db.prepare('UPDATE member_users SET name = ?, updated_at = ? WHERE id = ? AND auth_version = ? AND EXISTS (SELECT 1 FROM member_sessions WHERE token_hash = ? AND user_id = ? AND auth_version = ? AND expires_at > ?)').bind(name, now, row.id, row.auth_version, row.token_hash, row.id, row.auth_version, now).run();
  if (result.meta?.changes !== 1) throw new AuthError('會員登入資訊已變更，請重新登入。', 401);
  const current = await requireSession(request, db, now);
  return authJson({ member: publicMember(current) });
}
async function changePassword(request, db, input, now) {
  onlyFields(input, ['currentPassword', 'password']);
  const row = await requireSession(request, db, now);
  const password = passwordValue(input.password);
  await consumeLimit(db, 'auth:source:' + await sourceKey(request), 40, LOGIN_WINDOW, now);
  await consumeLimit(db, 'password:account:' + row.id, 8, LOGIN_WINDOW, now);
  if (!await verifyPassword(input.currentPassword, row.password_hash)) throw new AuthError('目前密碼不正確。', 401);
  const passwordHash = await hashPassword(password);
  // Compare credentials and session inside the UPDATE. Parallel changes verified
  // against one old password cannot both succeed or revive a revoked session.
  const result = await db.prepare('UPDATE member_users SET password_hash = ?, auth_version = auth_version + 1, updated_at = ? WHERE id = ? AND password_hash = ? AND auth_version = ? AND EXISTS (SELECT 1 FROM member_sessions WHERE token_hash = ? AND user_id = ? AND auth_version = ? AND expires_at > ?)').bind(passwordHash, now, row.id, row.password_hash, row.auth_version, row.token_hash, row.id, row.auth_version, now).run();
  if (result.meta?.changes !== 1) throw new AuthError('會員登入資訊已變更，請重新登入。', 401);
  await db.prepare('DELETE FROM member_sessions WHERE user_id = ? AND auth_version <= ?').bind(row.id, row.auth_version).run();
  await db.prepare('DELETE FROM member_auth_limits WHERE key = ?').bind('password:account:' + row.id).run();
  return startSession(request, db, { ...row, password_hash: passwordHash, auth_version: row.auth_version + 1 }, now);
}
async function saveFavorites(request, db, input, readState, now) {
  onlyFields(input, ['menuIds']);
  const row = await requireSession(request, db, now);
  const ids = input.menuIds;
  if (!Array.isArray(ids) || ids.length > 50 || ids.some(id => typeof id !== 'string' || !id || id.length > 80) || new Set(ids).size !== ids.length) throw new AuthError('收藏請提供最多 50 個不重複的有效餐點識別。');
  const menus = await Promise.all(availableBranches(db).map(async branch => {
    const snapshot = await readState(db, now, branch.id);
    return (snapshot?.state || snapshot)?.menu || [];
  }));
  const known = new Set(menus.flatMap(menu => menu.map(dish => dish.id)));
  if (ids.some(id => !known.has(id))) throw new AuthError('收藏包含不存在的餐點，請重新整理菜單。');
  // Replace one JSON column atomically; never read/merge/write another user's list.
  const result = await db.prepare('UPDATE member_users SET favorites_json = ?, updated_at = ? WHERE id = ? AND auth_version = ? AND EXISTS (SELECT 1 FROM member_sessions WHERE token_hash = ? AND user_id = ? AND auth_version = ? AND expires_at > ?)').bind(JSON.stringify(ids), now, row.id, row.auth_version, row.token_hash, row.id, row.auth_version, now).run();
  if (result.meta?.changes !== 1) throw new AuthError('會員登入資訊已變更，請重新登入。', 401);
  return authJson({ menuIds: ids });
}

export async function handleMemberApi(request, env, { readState } = {}, now = Date.now()) {
  const path = new URL(request.url).pathname;
  if (path === '/api/member/orders' || !path.startsWith('/api/member/')) return null;
  const method = request.method, db = env.DB;
  if (path === '/api/member/session' && method === 'GET') return authJson({ member: await getMemberSession(request, db, now) });
  if (path === '/api/member/favorites' && method === 'GET') {
    const row = await requireSession(request, db, now);
    return authJson({ menuIds: JSON.parse(row.favorites_json) });
  }
  if (method !== 'POST' || !['/api/member/register', '/api/member/login', '/api/member/logout', '/api/member/profile', '/api/member/password', '/api/member/favorites'].includes(path)) throw new AuthError('會員操作方式不正確。', 405);
  const input = await readJsonBody(request);
  if (path === '/api/member/register') return register(request, db, input, now);
  if (path === '/api/member/login') return login(request, db, input, now);
  if (path === '/api/member/profile') return updateName(request, db, input, now);
  if (path === '/api/member/password') return changePassword(request, db, input, now);
  if (path === '/api/member/favorites') return saveFavorites(request, db, input, readState, now);
  onlyFields(input, []);
  if (request.headers.has('x-member-context')) await requireSession(request, db, now);
  const token = cookieToken(request);
  if (token) await db.prepare('DELETE FROM member_sessions WHERE token_hash = ?').bind(await digest(token)).run();
  return authJson({ member: null }, 200, { 'Set-Cookie': sessionCookie(request, '', 0) });
}
