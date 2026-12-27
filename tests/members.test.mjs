import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { wrapDatabase } from '../src/local-db.mjs';
import { AuthError, authJson, getSessionUser, hashPassword, verifyPassword, handleAuthApi } from '../src/auth.js';
import { getMemberSession, handleMemberApi } from '../src/members.js';
import { createRestaurantState } from '../dist/operations.js';
import { handleApi } from '../src/repository.js';

const base = 'https://restaurant.test', now = Date.parse('2026-10-11T04:00:00Z');
const password = 'MemberPassword2026!', replacement = 'NewMemberPassword2026!';
const window = 15 * 60 * 1000, ttl = 7 * 24 * 60 * 60 * 1000;
function setup(t) {
  const sqlite = new DatabaseSync(':memory:');
  const journal = JSON.parse(readFileSync(new URL('../drizzle/meta/_journal.json', import.meta.url), 'utf8'));
  for (const entry of journal.entries) sqlite.exec(readFileSync(new URL(`../drizzle/${entry.tag}.sql`, import.meta.url), 'utf8'));
  t.after(() => sqlite.close());
  const state = createRestaurantState(now);
  return { sqlite, env: { DB: wrapDatabase(sqlite) }, state, readState: async () => ({ version: 0, state }) };
}
function request(path, method = 'GET', input, cookie, headers = {}, origin = base) {
  return new Request(origin + path, { method, headers: { ...(input === undefined ? {} : { 'Content-Type': 'application/json', Origin: origin }), ...(cookie ? { Cookie: cookie } : {}), ...headers }, ...(input === undefined ? {} : { body: JSON.stringify(input) }) });
}
const cookieOf = response => response.headers.get('set-cookie')?.split(';')[0];
async function api(fixture, path, { method = 'GET', input, cookie, headers, at = now, db, readState } = {}) {
  try { return await handleMemberApi(request(path, method, input, cookie, headers), db ? { ...fixture.env, DB: db } : fixture.env, { readState: readState || fixture.readState }, at); }
  catch (failure) { if (failure instanceof AuthError) return authJson({ error: failure.message, ...(failure.code ? { code: failure.code } : {}) }, failure.status); throw failure; }
}
async function register(fixture, username = 'member', at = now) {
  const response = await api(fixture, '/api/member/register', { method: 'POST', input: { username, name: '會員姓名', password }, at });
  assert.equal(response.status, 201, await response.clone().text());
  return { member: (await response.json()).member, cookie: cookieOf(response), response };
}
async function login(fixture, username = 'member', attempted = password, at = now) {
  return api(fixture, '/api/member/login', { method: 'POST', input: { username, password: attempted }, at });
}

test('新會員遷移只新增獨立表，既有餐廳快照與員工資料保持原值', async t => {
  const sqlite = new DatabaseSync(':memory:'); t.after(() => sqlite.close());
  for (const tag of ['0000_bent_master_mold', '0001_staff_auth']) sqlite.exec(readFileSync(new URL(`../drizzle/${tag}.sql`, import.meta.url), 'utf8'));
  const payload = JSON.stringify(createRestaurantState(now)), hash = await hashPassword(password);
  sqlite.prepare('INSERT INTO restaurant_state (id, version, payload, updated_at) VALUES (?, ?, ?, ?)').run('main', 17, payload, now);
  sqlite.prepare('INSERT INTO staff_users (id, username, name, role, active, password_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('staff-existing', 'admin', '原管理員', 'admin', 1, hash, now, now);
  const snapshot = sqlite.prepare('SELECT * FROM restaurant_state').get(), staff = sqlite.prepare('SELECT * FROM staff_users').get();
  sqlite.exec(readFileSync(new URL('../drizzle/0002_customer_members.sql', import.meta.url), 'utf8'));
  assert.deepEqual(sqlite.prepare('SELECT * FROM restaurant_state').get(), snapshot);
  assert.deepEqual(sqlite.prepare('SELECT * FROM staff_users').get(), staff);
  assert.equal(sqlite.prepare('SELECT count(*) AS n FROM member_users').get().n, 0);
});

test('會員註冊只建立獨立會員身份，雜湊密碼和七天 cookie 不公開秘密', async t => {
  const fixture = setup(t), first = await register(fixture, 'Member.One');
  assert.deepEqual(first.member, { id: first.member.id, username: 'member.one', name: '會員姓名' });
  assert.match(first.response.headers.get('set-cookie'), /^restaurant_member_session=[a-f0-9]{64}; Path=\/; HttpOnly; SameSite=Strict; Max-Age=604800; Secure$/);
  const user = fixture.sqlite.prepare('SELECT * FROM member_users').get(), session = fixture.sqlite.prepare('SELECT * FROM member_sessions').get();
  assert.notEqual(user.password_hash, password);
  assert.equal(await verifyPassword(password, user.password_hash), true);
  assert.notEqual(session.token_hash, first.cookie.split('=')[1]);
  assert.equal(session.expires_at - session.created_at, ttl);
  assert.equal(fixture.sqlite.prepare('SELECT count(*) AS n FROM staff_users').get().n, 0);
  assert.equal(user.role, undefined);
  assert.deepEqual(await getMemberSession(request('/api/member/session', 'GET', undefined, first.cookie), fixture.env.DB, now), first.member);
  const body = await (await api(fixture, '/api/member/session', { cookie: first.cookie })).json();
  assert.deepEqual(body, { member: first.member }); assert.equal(JSON.stringify(body).includes('password'), false);
  assert.equal(await getSessionUser(request('/api/state', 'GET', undefined, first.cookie), fixture.env.DB, now), null);
  const http = await handleMemberApi(request('/api/member/login', 'POST', { username: 'member.one', password }, null, {}, 'http://127.0.0.1:4187'), fixture.env, { readState: fixture.readState }, now);
  assert.equal(http.status, 200); assert.doesNotMatch(http.headers.get('set-cookie'), /; Secure/);
});

test('員工與會員可有相同帳號，兩類 session 互不授權且收藏只屬於登入會員', async t => {
  const fixture = setup(t), member = await register(fixture, 'shared');
  const staff = await handleAuthApi(request('/api/auth/setup', 'POST', { username: 'shared', name: '管理員', password }), fixture.env, { username: 'shared', name: '管理員', password }, now);
  const staffCookie = cookieOf(staff);
  assert.equal(await getMemberSession(request('/api/member/session', 'GET', undefined, staffCookie), fixture.env.DB, now), null);
  assert.equal((await api(fixture, '/api/member/favorites', { cookie: staffCookie })).status, 401);
  const save = await api(fixture, '/api/member/favorites', { method: 'POST', cookie: member.cookie, input: { menuIds: ['chicken-rice'] } });
  assert.equal(save.status, 200);
  assert.equal((await getSessionUser(request('/api/state', 'GET', undefined, staffCookie), fixture.env.DB, now)).role, 'admin');
  assert.deepEqual(await (await api(fixture, '/api/member/favorites', { cookie: member.cookie })).json(), { menuIds: ['chicken-rice'] });
});

test('註冊欄位和長度由伺服器驗證，不能傳入角色、會員 ID 或收藏', async t => {
  const fixture = setup(t), valid = { username: 'member', name: '姓名', password };
  for (const input of [{ ...valid, role: 'admin' }, { ...valid, id: 'someone' }, { ...valid, favorites: [] }, { ...valid, username: 'ab' }, { ...valid, username: '_member' }, { ...valid, username: '成員' }, { ...valid, username: 'a'.repeat(41) }, { ...valid, name: ' ' }, { ...valid, name: '名'.repeat(51) }, { ...valid, password: 'short' }, { ...valid, password: 'p'.repeat(129) }]) {
    assert.equal((await api(fixture, '/api/member/register', { method: 'POST', input })).status, 400);
  }
  assert.equal(fixture.sqlite.prepare('SELECT count(*) AS n FROM member_users').get().n, 0);
  const member = await register(fixture);
  assert.equal((await api(fixture, '/api/member/profile', { method: 'POST', cookie: member.cookie, input: { name: '新姓名', username: 'hijack' } })).status, 400);
  assert.equal((await api(fixture, '/api/member/password', { method: 'POST', cookie: member.cookie, input: { currentPassword: password, password: replacement, memberId: member.member.id } })).status, 400);
});

test('帳號名稱不分大小寫，並行註冊相同名稱僅建立一人，登入錯誤不揭露是否存在', async t => {
  const fixture = setup(t);
  const results = await Promise.all(['parallel', 'PARALLEL'].map(username => api(fixture, '/api/member/register', { method: 'POST', input: { username, name: username, password } })));
  assert.deepEqual(results.map(response => response.status).sort(), [201, 409]);
  assert.equal(fixture.sqlite.prepare('SELECT count(*) AS n FROM member_users').get().n, 1);
  const correct = await login(fixture, '  PaRaLlEl  '); assert.equal(correct.status, 200);
  const existing = await login(fixture, 'parallel', 'wrong-password'), missing = await login(fixture, 'missing', 'wrong-password');
  assert.equal(existing.status, 401); assert.equal(missing.status, 401);
  assert.deepEqual(await existing.json(), await missing.json());
});

test('所有會員 POST 要求同源 JSON 和 20KB 限制，GET session 匿名僅回 null', async t => {
  const fixture = setup(t), paths = ['register', 'login', 'logout', 'profile', 'password', 'favorites'];
  for (const name of paths) {
    const path = '/api/member/' + name;
    assert.equal((await api(fixture, path, { method: 'POST', input: {}, headers: { Origin: 'https://evil.test' } })).status, 403);
    assert.equal((await api(fixture, path, { method: 'POST', input: {}, headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
    assert.equal((await api(fixture, path, { method: 'POST', input: {}, headers: { 'Content-Type': 'text/plain' } })).status, 415);
  }
  assert.equal((await api(fixture, '/api/member/register', { method: 'POST', input: { name: '名'.repeat(8000) } })).status, 413);
  assert.deepEqual(await (await api(fixture, '/api/member/session')).json(), { member: null });
  assert.equal((await api(fixture, '/api/member/profile', { method: 'POST', input: { name: '他人' } })).status, 401);
  assert.equal((await api(fixture, '/api/member/favorites')).status, 401);
  assert.equal((await api(fixture, '/api/member/session', { method: 'POST', input: {} })).status, 405);
  assert.equal((await api(fixture, '/api/member/unknown')).status, 405);
  assert.equal(await api(fixture, '/api/member/orders'), null);
  assert.equal(await api(fixture, '/api/public/menu'), null);
});

test('收藏可儲存停用餐點，檢查餐點是否存在、重複、數量及會員身份，讀寫不更動庫存快照', async t => {
  const fixture = setup(t), first = await register(fixture), second = await register(fixture, 'other');
  fixture.state.menu[0].active = false;
  const before = structuredClone(fixture.state);
  let response = await api(fixture, '/api/member/favorites', { method: 'POST', cookie: first.cookie, input: { menuIds: ['chicken-rice', 'tomato-rice'] } });
  assert.equal(response.status, 200); assert.deepEqual(await response.json(), { menuIds: ['chicken-rice', 'tomato-rice'] });
  assert.deepEqual(await (await api(fixture, '/api/member/favorites', { cookie: second.cookie })).json(), { menuIds: [] });
  for (const menuIds of [['unknown'], ['tomato-rice', 'tomato-rice'], [1], new Array(51).fill('tomato-rice'), null]) {
    assert.equal((await api(fixture, '/api/member/favorites', { method: 'POST', cookie: first.cookie, input: { menuIds } })).status, 400);
  }
  assert.equal((await api(fixture, '/api/member/favorites', { method: 'POST', cookie: first.cookie, input: { menuIds: [], memberId: second.member.id } })).status, 400);
  assert.deepEqual(await (await api(fixture, '/api/member/favorites', { cookie: first.cookie })).json(), { menuIds: ['chicken-rice', 'tomato-rice'] });
  response = await api(fixture, '/api/member/favorites', { method: 'POST', cookie: first.cookie, input: { menuIds: [] }, readState: async () => fixture.state });
  assert.equal(response.status, 200); assert.deepEqual(await response.json(), { menuIds: [] });
  assert.deepEqual(fixture.state, before);
});

test('更名只改姓名，收藏保留；會員改密驗證目前密碼並撤銷所有舊 session', async t => {
  const fixture = setup(t), first = await register(fixture), anotherLogin = await login(fixture), oldCookie2 = cookieOf(anotherLogin);
  await api(fixture, '/api/member/favorites', { method: 'POST', cookie: first.cookie, input: { menuIds: ['tomato-rice'] } });
  const renamed = await api(fixture, '/api/member/profile', { method: 'POST', cookie: first.cookie, input: { name: '  新姓名  ' } });
  assert.deepEqual(await renamed.json(), { member: { ...first.member, name: '新姓名' } });
  const incorrect = await api(fixture, '/api/member/password', { method: 'POST', cookie: first.cookie, input: { currentPassword: 'wrong-password', password: replacement } });
  assert.equal(incorrect.status, 401);
  assert.ok(await getMemberSession(request('/api/member/session', 'GET', undefined, first.cookie), fixture.env.DB, now));
  const changed = await api(fixture, '/api/member/password', { method: 'POST', cookie: first.cookie, input: { currentPassword: password, password: replacement } });
  assert.equal(changed.status, 200);
  const freshCookie = cookieOf(changed); assert.notEqual(freshCookie, first.cookie);
  assert.equal(await getMemberSession(request('/api/member/session', 'GET', undefined, first.cookie), fixture.env.DB, now), null);
  assert.equal(await getMemberSession(request('/api/member/session', 'GET', undefined, oldCookie2), fixture.env.DB, now), null);
  assert.equal((await login(fixture)).status, 401);
  assert.equal((await login(fixture, 'member', replacement)).status, 200);
  assert.deepEqual(await (await api(fixture, '/api/member/favorites', { cookie: freshCookie })).json(), { menuIds: ['tomato-rice'] });
  assert.equal(fixture.sqlite.prepare('SELECT auth_version FROM member_users').get().auth_version, 1);
});

test('登出只撤銷會員 cookie，到期、錯誤 cookie 不續用，清 cookie 採一致安全屬性', async t => {
  const fixture = setup(t), member = await register(fixture);
  assert.equal(await getMemberSession(request('/api/member/session', 'GET', undefined, member.cookie), fixture.env.DB, now + ttl), null);
  assert.equal(await getMemberSession(request('/api/member/session', 'GET', undefined, 'restaurant_member_session=invalid'), fixture.env.DB, now), null);
  const response = await api(fixture, '/api/member/logout', { method: 'POST', input: {}, cookie: member.cookie });
  assert.equal(response.status, 200); assert.deepEqual(await response.json(), { member: null });
  assert.match(response.headers.get('set-cookie'), /HttpOnly; SameSite=Strict; Max-Age=0; Secure/);
  assert.equal(await getMemberSession(request('/api/member/session', 'GET', undefined, member.cookie), fixture.env.DB, now), null);
  assert.equal((await api(fixture, '/api/member/logout', { method: 'POST', input: {} })).status, 200);
});

test('登入嘗試限制持久保存在會員表，帳號八次、來源四十次並於十五分鐘恢復', async t => {
  const fixture = setup(t); await register(fixture);
  for (let index = 0; index < 8; index++) assert.equal((await login(fixture, 'member', 'wrong-password')).status, 401);
  assert.equal((await login(fixture)).status, 429);
  assert.equal(fixture.sqlite.prepare("SELECT attempts FROM member_auth_limits WHERE key LIKE 'login:account:%'").get().attempts, 9);
  assert.equal(fixture.sqlite.prepare('SELECT count(*) AS n FROM staff_login_limits').get().n, 0);
  const restarted = { ...fixture, env: { DB: wrapDatabase(fixture.sqlite) } };
  assert.equal((await login(restarted, 'member', password, now + 1)).status, 429);
  assert.equal((await login(restarted, 'member', password, now + window + 1)).status, 200);
  for (let index = 0; index < 39; index++) assert.equal((await login(restarted, '!invalid', password, now + window + 2)).status, 401);
  assert.equal((await login(restarted, '!invalid', password, now + window + 2)).status, 429);
});

test('註冊來源每小時三十次，錯誤輸入也計入限制，時間到才恢復', async t => {
  const fixture = setup(t), invalid = { username: 'ab', name: '姓名', password };
  for (let index = 0; index < 30; index++) assert.equal((await api(fixture, '/api/member/register', { method: 'POST', input: invalid })).status, 400);
  assert.equal((await api(fixture, '/api/member/register', { method: 'POST', input: { username: 'member', name: '姓名', password } })).status, 429);
  assert.equal((await api(fixture, '/api/member/register', { method: 'POST', input: invalid, at: now + 60 * 60 * 1000 })).status, 400);
  assert.equal(fixture.sqlite.prepare('SELECT count(*) AS n FROM member_users').get().n, 0);
});

test('改密的目前密碼猜測也受帳號限制，錯誤嘗試不會改掉有效密碼或撤銷 session', async t => {
  const fixture = setup(t), member = await register(fixture);
  for (let index = 0; index < 8; index++) assert.equal((await api(fixture, '/api/member/password', { method: 'POST', cookie: member.cookie, input: { currentPassword: 'wrong-password', password: replacement } })).status, 401);
  assert.equal((await api(fixture, '/api/member/password', { method: 'POST', cookie: member.cookie, input: { currentPassword: password, password: replacement } })).status, 429);
  assert.equal(await verifyPassword(password, fixture.sqlite.prepare('SELECT password_hash FROM member_users').get().password_hash), true);
  assert.ok(await getMemberSession(request('/api/member/session', 'GET', undefined, member.cookie), fixture.env.DB, now));
  assert.equal((await api(fixture, '/api/member/password', { method: 'POST', cookie: member.cookie, input: { currentPassword: password, password: replacement }, at: now + window + 1 })).status, 200);
});

test('登入驗證後密碼被更動，不會發出舊憑證 session；舊版本即使未刪除也無效', async t => {
  const fixture = setup(t), member = await register(fixture), newHash = await hashPassword(replacement);
  let interrupted = false;
  const racing = { prepare(sql) {
    if (!interrupted && sql.startsWith('INSERT INTO member_sessions')) {
      interrupted = true;
      fixture.sqlite.prepare('UPDATE member_users SET password_hash = ?, auth_version = auth_version + 1 WHERE id = ?').run(newHash, member.member.id);
    }
    return fixture.env.DB.prepare(sql);
  } };
  const response = await api(fixture, '/api/member/login', { method: 'POST', input: { username: 'member', password }, db: racing });
  assert.equal(response.status, 401);
  assert.equal(fixture.sqlite.prepare('SELECT count(*) AS n FROM member_sessions').get().n, 1, '舊版本 session 留在表中，但 join 已拒絕');
  assert.equal(await getMemberSession(request('/api/member/session', 'GET', undefined, member.cookie), fixture.env.DB, now), null);
});

test('並行改密只允許一個舊憑證成功，更名與收藏不能藉競態覆寫或繼續使用已撤銷 session', async t => {
  const fixture = setup(t), member = await register(fixture);
  const changes = await Promise.all([replacement, 'OtherNewPassword2026!'].map(next => api(fixture, '/api/member/password', { method: 'POST', cookie: member.cookie, input: { currentPassword: password, password: next } })));
  assert.deepEqual(changes.map(response => response.status).sort(), [200, 401]);
  assert.equal(fixture.sqlite.prepare('SELECT auth_version FROM member_users').get().auth_version, 1);
  const validCookie = cookieOf(changes.find(response => response.status === 200));
  const current = fixture.sqlite.prepare('SELECT * FROM member_users').get();
  assert.ok(await verifyPassword(replacement, current.password_hash) || await verifyPassword('OtherNewPassword2026!', current.password_hash));
  for (const [path, input, sqlPrefix] of [['/api/member/profile', { name: '不該保存' }, 'UPDATE member_users SET name'], ['/api/member/favorites', { menuIds: ['tomato-rice'] }, 'UPDATE member_users SET favorites_json']]) {
    let interrupted = false;
    const racing = { prepare(sql) {
      if (!interrupted && sql.startsWith(sqlPrefix)) {
        interrupted = true; fixture.sqlite.prepare('UPDATE member_users SET auth_version = auth_version + 1 WHERE id = ?').run(member.member.id);
      }
      return fixture.env.DB.prepare(sql);
    } };
    let cookie = validCookie;
    if (path.endsWith('favorites')) {
      const correct = await verifyPassword(replacement, current.password_hash) ? replacement : 'OtherNewPassword2026!';
      cookie = cookieOf(await login(fixture, 'member', correct));
    }
    const response = await api(fixture, path, { method: 'POST', cookie, input, db: racing });
    assert.equal(response.status, 401);
  }
  const final = fixture.sqlite.prepare('SELECT * FROM member_users').get();
  assert.equal(final.name, '會員姓名'); assert.equal(final.favorites_json, '[]'); assert.equal(final.password_hash, current.password_hash);
});

test('改密的舊 session 清理不能刪掉同時用新密碼取得的新版本 session', async t => {
  const fixture = setup(t), member = await register(fixture);
  let inserted = false;
  const racing = { prepare(sql) {
    if (!inserted && sql.startsWith('DELETE FROM member_sessions WHERE user_id')) {
      inserted = true;
      fixture.sqlite.prepare('INSERT INTO member_sessions (token_hash, user_id, auth_version, created_at, expires_at) VALUES (?, ?, ?, ?, ?)').run('new-session-token-hash', member.member.id, 1, now, now + ttl);
    }
    return fixture.env.DB.prepare(sql);
  } };
  const response = await api(fixture, '/api/member/password', { method: 'POST', cookie: member.cookie, input: { currentPassword: password, password: replacement }, db: racing });
  assert.equal(response.status, 200);
  assert.equal(fixture.sqlite.prepare('SELECT auth_version FROM member_sessions WHERE token_hash = ?').get('new-session-token-hash').auth_version, 1);
  assert.equal(fixture.sqlite.prepare('SELECT count(*) AS n FROM member_sessions WHERE auth_version = 0').get().n, 0);
});

test('完整 API 的頁面會員身分 assertion 拒絕跨分頁換帳戶讀寫，同會員可操作，沒有header仍以cookie授權', async t => {
  const currentTime = Date.now(), fixture = setup(t), first = await register(fixture, 'first', currentTime), second = await register(fixture, 'second', currentTime);
  const firstHeaders = { 'X-Member-Context': first.member.id }, secondHeaders = { 'X-Member-Context': second.member.id };
  const before = fixture.sqlite.prepare('SELECT * FROM member_users WHERE id = ?').get(second.member.id);
  for (const [path, method, input] of [
    ['/api/member/favorites', 'GET', undefined],
    ['/api/member/favorites', 'POST', { menuIds: ['chicken-rice'] }],
    ['/api/member/profile', 'POST', { name: '不該改B' }],
    ['/api/member/password', 'POST', { currentPassword: password, password: replacement }],
    ['/api/member/logout', 'POST', {}],
  ]) {
    const response = await handleApi(request(path, method, input, second.cookie, firstHeaders), fixture.env);
    assert.equal(response.status, 409, await response.clone().text());
    assert.equal((await response.json()).code, 'MEMBER_ACCOUNT_CHANGED');
  }
  assert.deepEqual(fixture.sqlite.prepare('SELECT * FROM member_users WHERE id = ?').get(second.member.id), before);
  assert.ok(await getMemberSession(request('/api/member/session', 'GET', undefined, second.cookie), fixture.env.DB, currentTime));
  const saved = await handleApi(request('/api/member/favorites', 'POST', { menuIds: ['chicken-rice'] }, second.cookie, secondHeaders), fixture.env);
  assert.equal(saved.status, 200); assert.deepEqual(await saved.json(), { menuIds: ['chicken-rice'] });
  const favorites = await handleApi(request('/api/member/favorites', 'GET', undefined, second.cookie, secondHeaders), fixture.env);
  assert.deepEqual(await favorites.json(), { menuIds: ['chicken-rice'] });
  const noAssertion = await handleApi(request('/api/member/profile', 'POST', { name: 'B的新稱呼' }, second.cookie), fixture.env);
  assert.equal(noAssertion.status, 200); assert.equal((await noAssertion.json()).member.id, second.member.id);
  const malformed = await handleApi(request('/api/member/favorites', 'GET', undefined, second.cookie, { 'X-Member-Context': 'invalid' }), fixture.env);
  assert.equal(malformed.status, 400);
  // Session discovery and recovery login/logout deliberately need no stale-page assertion.
  const session = await handleApi(request('/api/member/session', 'GET', undefined, second.cookie, firstHeaders), fixture.env);
  assert.equal((await session.json()).member.id, second.member.id);
});
