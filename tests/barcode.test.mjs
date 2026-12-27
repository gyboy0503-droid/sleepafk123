import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { createRestaurantState, executeAction, normalizeRestaurantState, normalizeBarcode, findIngredientByBarcode } from '../dist/operations.js';
import { createBarcodeDecoder, initializeBarcode, PRODUCT_BARCODE_FORMATS } from '../dist/barcode.js';
import { wrapDatabase } from '../src/local-db.mjs';
import { mutateState, readState, handleApi } from '../src/repository.js';

const now = Date.parse('2026-10-10T04:00:00Z');
const seed = () => createRestaurantState(now);
const addData = { name: '掃碼麵粉', unit: 'g', category: 'ingredient', quantity: 500, minStock: 100, expiresAt: '2030-12-31', barcode: '0012345678905' };
const act = (state, type, data) => executeAction(state, { type, data }, '倉管', now);

test('商品條碼保留前導零與大小寫，掃碼槍末尾換行可移除', () => {
  assert.equal(normalizeBarcode(' 0012345678905\r\n', true), '0012345678905');
  assert.equal(normalizeBarcode('PACK-A_01', true), 'PACK-A_01');
  assert.equal(normalizeBarcode(), '');
  for (const value of [123, null, '包裝條碼', 'A B', 'A\nB', 'x'.repeat(65), '\x00ABC']) assert.throws(() => normalizeBarcode(value));
  assert.throws(() => normalizeBarcode('', true));
});

test('既有無條碼快照可載入，原食材、庫存與訂單保留', () => {
  const old = seed(), before = structuredClone(old);
  const loaded = normalizeRestaurantState(old);
  assert.deepEqual(loaded.ingredients, before.ingredients); assert.deepEqual(loaded.lots, before.lots);
  assert.deepEqual(old, before); assert.equal(findIngredientByBarcode(loaded, '0012345678905'), null);
});

test('首次確認新增保存食材條碼，重新掃碼查找不修改任何庫存', () => {
  const saved = act(seed(), 'addIngredient', addData), before = structuredClone(saved);
  const item = findIngredientByBarcode(saved, addData.barcode);
  assert.equal(item.name, addData.name); assert.equal(item.barcode, addData.barcode);
  assert.deepEqual(saved, before); assert.equal(saved.ingredients.length, 7);
});

test('同一商品條碼不能新增另一食材，拒絕時沒有部分批次或異動', () => {
  const saved = act(seed(), 'addIngredient', addData), before = structuredClone(saved);
  assert.throws(() => act(saved, 'addIngredient', { ...addData, name: '另一麵粉' }), /條碼已綁定/);
  assert.deepEqual(saved, before);
});

test('補貨可把首次掃描的商品條碼綁定既有食材，往後補貨保留綁定', () => {
  let saved = act(seed(), 'receiveStock', { ingredientId: 'rice', quantity: 10, expiresAt: addData.expiresAt, barcode: addData.barcode });
  assert.equal(saved.ingredients.length, 6); assert.equal(findIngredientByBarcode(saved, addData.barcode).id, 'rice');
  saved = act(saved, 'receiveStock', { ingredientId: 'rice', quantity: 20, expiresAt: addData.expiresAt });
  assert.equal(findIngredientByBarcode(saved, addData.barcode).id, 'rice');
  saved = act(saved, 'receiveStock', { ingredientId: 'rice', quantity: 30, expiresAt: addData.expiresAt, barcode: addData.barcode });
  assert.equal(saved.stockHistory.length, 3);
});

test('補貨不能搶用其他食材條碼；無效條碼或数量皆不改原資料', () => {
  const saved = act(seed(), 'addIngredient', addData), before = structuredClone(saved);
  for (const data of [
    { ingredientId: 'rice', barcode: addData.barcode, quantity: 10 },
    { ingredientId: 'rice', barcode: 123, quantity: 10 },
    { ingredientId: 'rice', barcode: 'NEW-CODE', quantity: -1 },
  ]) assert.throws(() => act(saved, 'receiveStock', { ...data, expiresAt: addData.expiresAt }));
  assert.deepEqual(saved, before);
});

test('補貨表單可明確移除條碼綁定，其他舊呼叫不會移除', () => {
  const saved = act(seed(), 'addIngredient', addData), item = findIngredientByBarcode(saved, addData.barcode);
  const cleared = act(saved, 'receiveStock', { ingredientId: item.id, quantity: 1, expiresAt: addData.expiresAt, barcode: '' });
  assert.equal(findIngredientByBarcode(cleared, addData.barcode), null); assert.equal(cleared.ingredients.length, 7);
});

function database(t, auth = false) {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(new URL('../drizzle/0000_bent_master_mold.sql', import.meta.url), 'utf8'));
  if (auth) {
    const journal = JSON.parse(readFileSync(new URL('../drizzle/meta/_journal.json', import.meta.url), 'utf8'));
    for (const entry of journal.entries.slice(1)) sqlite.exec(readFileSync(new URL('../drizzle/' + entry.tag + '.sql', import.meta.url), 'utf8'));
  }
  t.after(() => sqlite.close()); return { sqlite, db: wrapDatabase(sqlite) };
}

test('條碼經過既有快照儲存與重新讀取仍可查找，重播不重複入庫', async t => {
  const { db } = database(t);
  const input = { version: 0, requestId: crypto.randomUUID(), staff: '倉管', action: { type: 'addIngredient', data: addData } };
  const saved = await mutateState(db, input, now);
  const reloaded = await readState(db, now + 1000);
  assert.equal(findIngredientByBarcode(reloaded.state, addData.barcode).name, addData.name);
  assert.deepEqual((await mutateState(db, input, now + 2000)).state, saved.state);
});

test('商品條碼建立／綁定權限由員工 session 判斷，廚師和服務員無法偽造倉管', async t => {
  const { db } = database(t, true), env = { DB: db }, base = 'https://restaurant.test';
  const request = (path, body, cookie) => new Request(base + path, { method: 'POST', headers: { 'oai-authenticated-user-id': 'owner', 'content-type': 'application/json', origin: base, ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body) });
  const password = 'barcode-password-2026';
  const setup = await handleApi(request('/api/auth/setup', { username: 'admin', name: '管理員', password }), env);
  assert.equal(setup.status, 200, await setup.clone().text());
  const adminCookie = setup.headers.get('set-cookie').split(';')[0], cookies = {};
  for (const role of ['warehouse', 'chef', 'waiter']) {
    assert.equal((await handleApi(request('/api/auth/users', { username: role, name: role, password, role }, adminCookie), env)).status, 201);
    const login = await handleApi(request('/api/auth/login', { username: role, password }), env);
    cookies[role] = login.headers.get('set-cookie').split(';')[0];
  }
  const action = (type, data, version = 0) => ({ version, requestId: crypto.randomUUID(), staff: '偽造倉管', role: 'admin', action: { type, data } });
  for (const role of ['chef', 'waiter']) {
    assert.equal((await handleApi(request('/api/action', action('addIngredient', addData), cookies[role]), env)).status, 403);
    assert.equal((await handleApi(request('/api/action', action('receiveStock', { ingredientId: 'rice', quantity: 10, expiresAt: addData.expiresAt, barcode: 'RICE-CODE' }), cookies[role]), env)).status, 403);
  }
  const savedResponse = await handleApi(request('/api/action', action('addIngredient', addData), cookies.warehouse), env);
  assert.equal(savedResponse.status, 200);
  const saved = await savedResponse.json();
  assert.equal(saved.state.stockHistory[0].staff, 'warehouse');
  assert.equal((await handleApi(request('/api/action', action('addIngredient', { ...addData, name: '另一麵粉' }, saved.version), adminCookie), env)).status, 400);
  assert.deepEqual((await readState(db)).state, saved.state);
});

// Rasterize a known EAN-13 fixture, including its guard bars and quiet zones.
// The actual vendored decoder reads pixels here; decoder output is not mocked.
function barcodeCanvas(blank = false) {
  const left = ['0001101', '0011001', '0010011', '0111101', '0100011', '0110001', '0101111', '0111011', '0110111', '0001011'];
  const even = left.map(pattern => [...pattern].reverse().map(bit => bit === '1' ? '0' : '1').join(''));
  const right = left.map(pattern => [...pattern].map(bit => bit === '1' ? '0' : '1').join(''));
  const value = '5901234123457', parity = 'LGGLLG';
  const bits = '0'.repeat(12) + '101' + [...value.slice(1, 7)].map((digit, index) => (parity[index] === 'L' ? left : even)[Number(digit)]).join('') + '01010' + [...value.slice(7)].map(digit => right[Number(digit)]).join('') + '101' + '0'.repeat(12);
  const width = bits.length * 3, height = 120, pixels = new Uint8ClampedArray(width * height * 4).fill(255);
  if (!blank) for (let y = 12; y < height - 12; y++) for (let x = 0; x < width; x++) if (bits[Math.floor(x / 3)] === '1') pixels.fill(0, (y * width + x) * 4, (y * width + x) * 4 + 3);
  const canvas = { width, height, getContext: () => ({ drawImage() {}, getImageData: () => ({ data: pixels }) }) };
  return { canvas, video: { videoWidth: width, videoHeight: height }, value };
}

test('沒有原生 BarcodeDetector 時，實際本地 ZXing 解碼 EAN-13 像素', async () => {
  const fixture = barcodeCanvas(), decoder = await createBarcodeDecoder({ BarcodeDetectorClass: null, makeCanvas: () => fixture.canvas });
  assert.equal(decoder.kind, 'zxing');
  assert.deepEqual(await decoder.detect(fixture.video), [{ rawValue: fixture.value }]);
});

test('原生辨識器支援全部商品格式才啟用；原生解碼錯誤自動切換本地解碼', async () => {
  const fixture = barcodeCanvas(); let nativeCalls = 0;
  class Detector {
    static async getSupportedFormats() { return PRODUCT_BARCODE_FORMATS; }
    constructor({ formats }) { assert.deepEqual(formats, PRODUCT_BARCODE_FORMATS); }
    async detect() { nativeCalls++; throw new Error('native unavailable'); }
  }
  const decoder = await createBarcodeDecoder({ BarcodeDetectorClass: Detector, makeCanvas: () => fixture.canvas });
  assert.equal(decoder.kind, 'native'); assert.equal((await decoder.detect(fixture.video))[0].rawValue, fixture.value); assert.equal(nativeCalls, 1);
  class Partial { static async getSupportedFormats() { return ['ean_13']; } }
  assert.equal((await createBarcodeDecoder({ BarcodeDetectorClass: Partial, makeCanvas: () => fixture.canvas })).kind, 'zxing');
});

class FakeElement {
  constructor() { this.events = {}; this.value = ''; this.hidden = false; this.open = false; this.textContent = ''; this.srcObject = null; this.readyState = 2; }
  addEventListener(name, handler) { (this.events[name] ||= []).push(handler); }
  async emit(name) { await Promise.all((this.events[name] || []).map(handler => handler({ preventDefault() {} }))); }
  showModal() { this.open = true; }
  close() { this.open = false; this.emit('close'); }
  focus() { this.focused = true; }
  async play() {}
}
function scannerHarness(t, options = {}) {
  const documentBefore = globalThis.document, listenerBefore = globalThis.addEventListener, secureBefore = globalThis.isSecureContext;
  const document = new FakeElement(); document.hidden = false;
  globalThis.document = document; globalThis.addEventListener = () => {}; globalThis.isSecureContext = true;
  t.after(() => { globalThis.document = documentBefore; globalThis.addEventListener = listenerBefore; globalThis.isSecureContext = secureBefore; });
  const elements = new Map(), $ = id => { if (!elements.has(id)) elements.set(id, new FakeElement()); return elements.get(id); };
  const accepted = [], toasts = []; let calls = 0, stops = 0, role = options.role || 'warehouse';
  const stream = { getTracks: () => [{ stop: () => stops++ }] };
  const mediaDevices = options.mediaDevices || { async getUserMedia(constraints) { calls++; assert.equal(constraints.video.facingMode.ideal, 'environment'); assert.equal(constraints.audio, false); return stream; } };
  const scanner = initializeBarcode({ $, ready: () => true, hasRole: (...roles) => roles.includes(role), toast: message => toasts.push(message), onBarcode: code => accepted.push(code), createDecoder: async () => ({ detect: async () => [] }), mediaDevices });
  t.after(() => scanner.clear());
  return { $, scanner, accepted, toasts, document, calls: () => calls, stops: () => stops, setRole(value) { role = value; } };
}

test('開啟掃碼與手動輸入不要求相機，也不自動新增食材', async t => {
  const h = scannerHarness(t); await h.$('scan-barcode').emit('click');
  assert.equal(h.calls(), 0); h.$('barcode-value').value = addData.barcode;
  await h.$('barcode-form').emit('submit'); assert.deepEqual(h.accepted, [addData.barcode]); assert.equal(h.calls(), 0); assert.equal(h.$('barcode-dialog').open, false);
});

test('無權限角色不能開啟掃碼或使用手動查找', async t => {
  const h = scannerHarness(t, { role: 'chef' }); await h.$('scan-barcode').emit('click');
  assert.equal(h.$('barcode-dialog').open, false); assert.equal(h.toasts.length, 1);
  h.$('barcode-value').value = addData.barcode; await h.$('barcode-form').emit('submit'); assert.deepEqual(h.accepted, []);
});

test('相機點擊才啟用，關閉、頁面切換及登出 clear 皆停止鏡頭', async t => {
  const h = scannerHarness(t);
  for (const close of [() => h.$('barcode-dialog').close(), () => h.scanner.onPageChange('recipes'), () => h.scanner.clear()]) {
    h.scanner.open(); await h.$('barcode-start-camera').emit('click'); assert.notEqual(h.$('barcode-video').srcObject, null);
    const before = h.stops(); close(); assert.ok(h.stops() > before); assert.equal(h.$('barcode-video').srcObject, null);
  }
  assert.equal(h.calls(), 3);
});

test('相機權限拒絕顯示可操作說明，手動輸入仍可查找', async t => {
  const h = scannerHarness(t, { mediaDevices: { async getUserMedia() { throw Object.assign(new Error('blocked'), { name: 'NotAllowedError' }); } } });
  h.scanner.open(); await h.$('barcode-start-camera').emit('click');
  assert.match(h.$('barcode-error').textContent, /網站權限.*掃碼槍／手動輸入/); assert.equal(h.$('barcode-start-camera').disabled, false);
  h.$('barcode-value').value = addData.barcode; await h.$('barcode-form').emit('submit'); assert.deepEqual(h.accepted, [addData.barcode]);
});

test('相機權限等待期間關閉視窗，晚到的串流會立刻停止', async t => {
  let resolveStream, stops = 0;
  const h = scannerHarness(t, { mediaDevices: { getUserMedia() { return new Promise(resolve => { resolveStream = resolve; }); } } });
  h.scanner.open(); const pending = h.$('barcode-start-camera').emit('click'); await Promise.resolve(); await Promise.resolve();
  assert.equal(typeof resolveStream, 'function'); h.scanner.clear(); resolveStream({ getTracks: () => [{ stop() { stops++; } }] }); await pending;
  assert.equal(stops, 1); assert.equal(h.$('barcode-video').srcObject, null); assert.equal(h.$('barcode-dialog').open, false);
});
