import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { wrapDatabase } from '../src/local-db.mjs';
import { handleApi, readState } from '../src/repository.js';
import { validateMenuImage } from '../src/menu-images.js';
import { createLocalMenuImageStore } from '../src/local-menu-images.mjs';
import { MAX_MENU_IMAGE_BYTES } from '../dist/menu-images.js';

const base = 'https://restaurant.test';
const project = fileURLToPath(new URL('../', import.meta.url));
// Genuine 2 x 3 raster fixtures, encoded independently by Pillow.
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAADCAIAAAA2iEnWAAAAFElEQVR4nGO8YyPHwMDAxAAGUAoAGBQBPMzOZb8AAAAASUVORK5CYII=', 'base64');
const jpeg = Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAADAAIDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDHooor5o/ST//Z', 'base64');
const webp = Buffer.from('UklGRjwAAABXRUJQVlA4IDAAAADQAQCdASoCAAMAAUAmJaACdLoB+AADsAD+7HDf/NgQM0Ppg/92T/bJ/tk/+MAAAAA=', 'base64');
const password = 'menu-image-test-password';
const request = (path, body, cookie, extraHeaders = {}) => new Request(base + path, { method: body === undefined ? 'GET' : 'POST', headers: { 'oai-authenticated-user-id': 'test-owner', ...(body === undefined ? {} : { 'Content-Type': 'application/json', Origin: base }), ...(cookie ? { Cookie: cookie } : {}), ...extraHeaders }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
function imageRequest(bytes, type = 'image/png', cookie, headers = {}) {
  return new Request(base + '/api/menu-images', { method: 'POST', headers: { 'oai-authenticated-user-id': 'test-owner', Origin: base, 'Content-Type': type, ...(cookie ? { Cookie: cookie } : {}), ...headers }, body: bytes });
}
async function setup(t) {
  const sqlite = new DatabaseSync(':memory:');
  const journal = JSON.parse(readFileSync(new URL('../drizzle/meta/_journal.json', import.meta.url), 'utf8'));
  for (const entry of journal.entries) sqlite.exec(readFileSync(new URL(`../drizzle/${entry.tag}.sql`, import.meta.url), 'utf8'));
  t.after(() => sqlite.close());
  const qa = resolve(project, '.data/qa-runs'); await mkdir(qa, { recursive: true });
  const dataRoot = await mkdtemp(resolve(qa, 'menu-images-'));
  const env = { DB: wrapDatabase(sqlite), MENU_IMAGES: createLocalMenuImageStore(dataRoot) };
  const response = await handleApi(request('/api/auth/setup', { username: 'admin', name: '管理員', password }), env);
  assert.equal(response.status, 200);
  return { sqlite, env, dataRoot, cookie: response.headers.get('set-cookie').split(';')[0] };
}
async function roleCookie(env, adminCookie, role) {
  const created = await handleApi(request('/api/auth/users', { username: role, name: role, password, role }, adminCookie), env);
  assert.equal(created.status, 201);
  const login = await handleApi(request('/api/auth/login', { username: role, password }), env);
  assert.equal(login.status, 200);
  return login.headers.get('set-cookie').split(';')[0];
}
async function upload(env, cookie, bytes = png, type = 'image/png') {
  const response = await handleApi(imageRequest(bytes, type, cookie), env);
  assert.equal(response.status, 201, await response.clone().text());
  return (await response.json()).imageUrl;
}
async function saveDish(env, cookie, imageUrl, overrides = {}) {
  const current = await readState(env.DB);
  const data = { ...current.state.menu[0], ...overrides };
  if (imageUrl !== undefined) data.imageUrl = imageUrl;
  else delete data.imageUrl;
  return handleApi(request('/api/action', { version: current.version, requestId: crypto.randomUUID(), action: { type: 'saveRecipe', data } }, cookie), env);
}

test('PNG、JPEG、WebP真實影像通過檔頭、尺寸與結尾檢查', () => {
  for (const [bytes, contentType, extension] of [[png, 'image/png', 'png'], [jpeg, 'image/jpeg', 'jpg'], [webp, 'image/webp', 'webp']]) {
    assert.deepEqual(validateMenuImage(bytes, contentType), { extension, contentType, width: 2, height: 3 });
  }
});
test('圖片上傳只有管理員與廚師可操作，未登入及其他角色被拒', async t => {
  const { env, cookie, dataRoot } = await setup(t);
  assert.equal((await handleApi(imageRequest(png), env)).status, 401);
  const warehouse = await roleCookie(env, cookie, 'warehouse'), waiter = await roleCookie(env, cookie, 'waiter'), chef = await roleCookie(env, cookie, 'chef');
  assert.equal((await handleApi(imageRequest(png, 'image/png', warehouse), env)).status, 403);
  assert.equal((await handleApi(imageRequest(png, 'image/png', waiter), env)).status, 403);
  await upload(env, cookie); await upload(env, chef);
  assert.equal((await readdir(resolve(dataRoot, '.data/menu-images'))).length, 1);
});
test('跨站上傳、SVG／HTML、偽造格式及損壞圖檔不寫入儲存', async t => {
  const { env, cookie, dataRoot } = await setup(t);
  assert.equal((await handleApi(imageRequest(png, 'image/png', cookie, { Origin: 'https://evil.test' }), env)).status, 403);
  assert.equal((await handleApi(imageRequest(png, 'image/png', cookie, { 'Sec-Fetch-Site': 'cross-site' }), env)).status, 403);
  assert.equal((await handleApi(imageRequest('<svg onload="alert(1)"/>', 'image/svg+xml', cookie), env)).status, 415);
  assert.equal((await handleApi(imageRequest('<html>invalid</html>', 'image/png', cookie), env)).status, 400);
  assert.equal((await handleApi(imageRequest(jpeg, 'image/png', cookie), env)).status, 400);
  const brokenPng = Buffer.from(png); brokenPng[45] ^= 1;
  const brokenWebp = Buffer.from(webp); brokenWebp[4] ^= 1;
  for (const [bytes, type] of [[brokenPng, 'image/png'], [jpeg.subarray(0, jpeg.length - 2), 'image/jpeg'], [brokenWebp, 'image/webp'], [new Uint8Array(), 'image/png']]) assert.equal((await handleApi(imageRequest(bytes, type, cookie), env)).status, 400);
  await assert.rejects(readdir(resolve(dataRoot, '.data/menu-images')), { code: 'ENOENT' });
});
test('專用圖片上限1MiB，其他JSON操作仍受20KB限制', async t => {
  const { env, cookie } = await setup(t);
  assert.equal((await handleApi(imageRequest(new Uint8Array(MAX_MENU_IMAGE_BYTES + 1), 'image/png', cookie), env)).status, 413);
  assert.equal((await handleApi(imageRequest(png, 'image/png', cookie, { 'Content-Length': String(MAX_MENU_IMAGE_BYTES + 1) }), env)).status, 413);
  const oversized = request('/api/action', { extra: 'x'.repeat(20001) }, cookie);
  assert.equal((await handleApi(oversized, env)).status, 413);
});
test('同內容以SHA256去重且公開取得原圖，HEAD與無效路徑正確', async t => {
  const { env, cookie, dataRoot } = await setup(t);
  const first = await upload(env, cookie), second = await upload(env, cookie);
  const hash = createHash('sha256').update(png).digest('hex');
  assert.equal(first, '/api/menu-images/' + hash + '.png'); assert.equal(first, second);
  const response = await handleApi(new Request(base + first), env);
  assert.equal(response.status, 200); assert.equal(response.headers.get('content-type'), 'image/png');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff'); assert.equal(response.headers.get('cross-origin-resource-policy'), 'same-origin');
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), png);
  const head = await handleApi(new Request(base + first, { method: 'HEAD' }), env);
  assert.equal(head.status, 200); assert.equal(head.headers.get('content-length'), String(png.length)); assert.equal(await head.text(), '');
  for (const path of ['/api/menu-images/invalid.png', '/api/menu-images/' + '0'.repeat(64) + '.svg', '/api/menu-images/' + '0'.repeat(64) + '.png']) assert.equal((await handleApi(new Request(base + path), env)).status, 404);
  assert.deepEqual(await readdir(resolve(dataRoot, '.data/menu-images')), [hash + '.png']);
});
test('菜單只存短路徑，替換與移除後正確回應，漏傳欄位保留既有圖', async t => {
  const { env, cookie } = await setup(t);
  const imageUrl = await upload(env, cookie);
  assert.equal((await saveDish(env, cookie, imageUrl)).status, 200);
  assert.equal((await readState(env.DB)).state.menu[0].imageUrl, imageUrl);
  let menu = await (await handleApi(new Request(base + '/api/public/menu'), env)).json();
  assert.equal(menu.menu[0].imageUrl, imageUrl);
  assert.equal((await saveDish(env, cookie, undefined, { name: '已修改菜名' })).status, 200);
  assert.equal((await readState(env.DB)).state.menu[0].imageUrl, imageUrl);
  const replacement = await upload(env, cookie, jpeg, 'image/jpeg');
  assert.equal((await saveDish(env, cookie, replacement)).status, 200);
  assert.equal((await readState(env.DB)).state.menu[0].imageUrl, replacement);
  assert.equal((await saveDish(env, cookie, null)).status, 200);
  menu = await (await handleApi(new Request(base + '/api/public/menu'), env)).json();
  assert.equal(Object.hasOwn(menu.menu[0], 'imageUrl'), false);
  const serialized = JSON.stringify((await readState(env.DB)).state);
  assert.ok(!serialized.includes(png.toString('base64')) && !serialized.includes('data:image'));
});
test('偽造或不存在的圖片識別不能存進配方，既有配方原狀', async t => {
  const { env, cookie } = await setup(t), before = await readState(env.DB);
  for (const url of ['/api/menu-images/' + 'f'.repeat(64) + '.png', 'https://evil.test/picture.jpg', 'data:image/png;base64,abcd', '/api/menu-images/../secret.png']) {
    assert.equal((await saveDish(env, cookie, url)).status, 400);
    assert.deepEqual(await readState(env.DB), before);
  }
});
test('未設定圖片儲存明確拒絕上傳，不影響既有菜單操作', async t => {
  const { env, cookie } = await setup(t); delete env.MENU_IMAGES;
  assert.equal((await handleApi(imageRequest(png, 'image/png', cookie), env)).status, 503);
  assert.equal((await saveDish(env, cookie, undefined, { name: '舊菜單無圖片' })).status, 200);
  assert.equal((await handleApi(new Request(base + '/api/public/menu'), env)).status, 200);
});
test('重建本機儲存實例仍能讀圖，資料根隔離且並行去重不留暫存', async t => {
  const { env, cookie, dataRoot } = await setup(t), path = await upload(env, cookie, webp, 'image/webp');
  const store = createLocalMenuImageStore(dataRoot), key = path.split('/').at(-1);
  assert.deepEqual(Buffer.from(await (await store.get(key)).arrayBuffer()), webp);
  await Promise.all([store.put(key, webp), store.put(key, webp)]);
  assert.deepEqual(await readdir(resolve(dataRoot, '.data/menu-images')), [key]);
  assert.deepEqual(await readFile(resolve(dataRoot, '.data/menu-images', key)), webp);
  const otherRoot = await mkdtemp(resolve(project, '.data/qa-runs/menu-images-other-'));
  assert.equal(await createLocalMenuImageStore(otherRoot).get(key), null);
  await assert.rejects(() => store.put('../escape.png', png), /識別/);
});
