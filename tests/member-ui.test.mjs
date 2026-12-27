import test from 'node:test';
import assert from 'node:assert/strict';
import { initializeMemberUI } from '../dist/member-ui.js';

const alice = { id: '11111111-1111-4111-8111-111111111111', username: 'alice', name: 'Alice' };
const bob = { id: '22222222-2222-4222-8222-222222222222', username: 'bob', name: 'Bob' };
const tick = () => new Promise(resolve => setImmediate(resolve));

async function until(predicate, message) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (predicate()) return;
    await tick();
  }
  assert.fail(message);
}

// A small DOM boundary for account behaviour, without a browser or restaurant DB.
// It records form events and visible state; it does not emulate layout or validity.
async function setup(t) {
  const globals = new Map(['document', 'CSS', 'matchMedia', 'fetch'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  const nodes = new Map(), requests = [], queued = new Map(), pending = [];
  let actualMember = alice;
  const savedFavorites = new Map([[alice.id, []], [bob.id, []]]);
  function element(id) {
    if (!nodes.has(id)) nodes.set(id, {
      id, value: '', hidden: false, open: false, disabled: false, textContent: '', innerHTML: '', elements: [], dataset: {}, events: new Map(),
      classList: { toggle() {} }, setAttribute() {}, focus() {}, scrollIntoView() {},
      addEventListener(type, handler) { this.events.set(type, handler); },
      showModal() { this.open = true; }, close() { this.open = false; },
      querySelector() { return element(id + '-child'); },
    });
    return nodes.get(id);
  }
  globalThis.document = { getElementById: element, querySelectorAll: () => [], querySelector: () => null, addEventListener() {} };
  globalThis.CSS = { escape: value => value };
  globalThis.matchMedia = () => ({ matches: true });
  globalThis.fetch = async (url, options) => {
    const path = url.split('/').at(-1), method = options.method || 'GET';
    requests.push({ path, method, headers: options.headers, body: options.body });
    const key = method + ' ' + path;
    if (queued.get(key)?.length) return queued.get(key).shift()();
    if (path === 'session') return Response.json({ member: actualMember });
    if (path === 'favorites' && method === 'GET') return Response.json({ menuIds: savedFavorites.get(actualMember?.id) || [] });
    if (path === 'orders') return Response.json({ orders: [] });
    throw new Error('Unexpected test request: ' + key);
  };
  function defer(path, method = 'GET') {
    let finish;
    const promise = new Promise(resolve => { finish = resolve; });
    const item = { finished: false, respond(data, status = 200) { item.finished = true; finish(Response.json(data, { status })); } };
    pending.push(item);
    const key = method + ' ' + path;
    if (!queued.has(key)) queued.set(key, []);
    queued.get(key).push(() => promise);
    return item;
  }
  const ui = initializeMemberUI({
    getMenu: () => [{ id: 'chicken-rice' }, { id: 'tomato-rice' }], getCart: () => [], locked: () => false,
    onFavoritesChange() {}, onAccountStateChange() {}, onReorder() {},
  });
  t.after(async () => {
    for (const item of pending) if (!item.finished) item.respond({ error: 'Test cleanup' }, 500);
    for (let index = 0; index < 5; index++) await tick();
    for (const [key, descriptor] of globals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  });
  await until(() => !ui.isBusy(), 'Initial member discovery did not settle');
  assert.deepEqual(ui.getMember(), alice);
  return { ui, element, requests, defer, savedFavorites, useAccount: member => { actualMember = member; },
    submit(id) { element(id).events.get('submit')({ preventDefault() {} }); },
  };
}

test('目前密碼錯誤的 401 重新確認真實 session，會員 A 不會變成假訪客', async t => {
  const fixture = await setup(t), reply = fixture.defer('password', 'POST');
  fixture.element('member-current-password').value = 'WrongPassword2026!';
  fixture.element('member-new-password').value = 'UpdatedPassword2026!';
  fixture.element('member-new-password-confirm').value = 'UpdatedPassword2026!';
  fixture.submit('member-password-form');
  reply.respond({ error: '目前密碼不正確。' }, 401);
  await until(() => !fixture.ui.isBusy(), 'Password failure did not settle');
  assert.deepEqual(fixture.ui.getMember(), alice);
  assert.equal(fixture.ui.getOrderingContext(), alice.id);
  assert.equal(fixture.ui.isSessionReady(), true);
  assert.equal(fixture.element('member-message').textContent, '目前密碼不正確。');
  assert.equal(fixture.requests.filter(request => request.path === 'session').length, 2);
});

test('身分核對已切換到 B 後，較晚的 A 更名成功回覆不能覆蓋 B', async t => {
  const fixture = await setup(t), olderOrders = fixture.defer('orders'), profileReply = fixture.defer('profile', 'POST');
  const refreshOrders = fixture.ui.refreshOrders();
  fixture.element('member-profile-name').value = 'Alice changed';
  fixture.submit('member-profile-form');
  fixture.useAccount(bob);
  olderOrders.respond({ error: '請重新登入會員。' }, 401);
  await refreshOrders;
  await until(() => fixture.ui.getMember()?.id === bob.id && !fixture.ui.isSessionLoading(), 'New account was not discovered');
  profileReply.respond({ member: { ...alice, name: 'Alice changed' } });
  await until(() => !fixture.ui.isBusy(), 'Late profile reply did not settle');
  assert.deepEqual(fixture.ui.getMember(), bob);
  assert.equal(fixture.ui.getOrderingContext(), bob.id);
  assert.equal(fixture.requests.filter(request => request.path === 'profile').length, 1, 'The mutation must not automatically replay');
});

test('切到 B 後，舊 A 的晚到 401 不會清除 B 或再次核對舊 session', async t => {
  const fixture = await setup(t), olderOrders = fixture.defer('orders');
  const refreshOrders = fixture.ui.refreshOrders();
  fixture.useAccount(bob);
  await fixture.ui.refreshSession();
  assert.deepEqual(fixture.ui.getMember(), bob);
  const sessionReads = fixture.requests.filter(request => request.path === 'session').length;
  olderOrders.respond({ error: 'A 已登出。' }, 401);
  await refreshOrders;
  assert.deepEqual(fixture.ui.getMember(), bob);
  assert.equal(fixture.requests.filter(request => request.path === 'session').length, sessionReads);
});

test('收藏存檔等待中開啟帳戶，背景核對不會覆寫剛儲存的收藏', async t => {
  const fixture = await setup(t), favoriteReply = fixture.defer('favorites', 'POST');
  const save = fixture.ui.toggleFavorite('chicken-rice');
  fixture.ui.open();
  await until(() => !fixture.ui.isSessionLoading(), 'Session check during favorite save did not settle');
  favoriteReply.respond({ menuIds: ['chicken-rice'] });
  await save;
  assert.equal(fixture.ui.isFavorite('chicken-rice'), true);
  assert.equal(fixture.ui.isFavorite('tomato-rice'), false);
  assert.equal(fixture.requests.filter(request => request.path === 'favorites' && request.method === 'GET').length, 1, 'Do not reload an older list while a save is pending');
  fixture.savedFavorites.set(bob.id, ['tomato-rice']);
  fixture.useAccount(bob);
  await fixture.ui.refreshSession();
  assert.deepEqual(fixture.ui.getMember(), bob);
  assert.equal(fixture.ui.isFavorite('chicken-rice'), false, 'A favorites must be cleared on account change');
  assert.equal(fixture.ui.isFavorite('tomato-rice'), true);
});
