import { orderPreview } from '../dist/operations.js';
import { isDishPublished } from '../dist/leftovers-domain.js';
import { getTableNumbers, isValidTableNumber } from '../dist/table-timers-domain.js';
import { readJsonBody } from './auth.js';
import { getMemberSession, verifyMemberContext } from './members.js';
import { isMenuImageUrl } from '../dist/menu-images.js';
import { availableBranches, resolveBranch } from './branches.js';

export class CustomerError extends Error {
  constructor(message, status = 400, code) { super(message); this.status = status; if (code) this.code = code; }
}

const json = (value, status = 200) => new Response(JSON.stringify(value), {
  status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
});
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const orderLimits = new WeakMap();
const LIMIT_WINDOW = 60_000;

function onlyFields(value, allowed, message) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !allowed.includes(key))) throw new CustomerError(message);
}
function normalizeOrder(input) {
  onlyFields(input, ['version', 'requestId', 'table', 'items', 'notes', 'memberContext'], '點餐內容包含不支援的欄位。');
  if (Object.hasOwn(input, 'memberContext') && input.memberContext !== null && (typeof input.memberContext !== 'string' || !UUID.test(input.memberContext))) throw new CustomerError('點餐身分不正確，請重新確認會員登入狀態。');
  if (!Number.isSafeInteger(input.version) || input.version < 0) throw new CustomerError('菜單版本不正確，請重新載入菜單。');
  if (typeof input.requestId !== 'string' || !UUID.test(input.requestId)) throw new CustomerError('訂單識別不正確，請重新確認訂單。');
  if (!isValidTableNumber(input.table)) throw new CustomerError('請選擇有效的桌號。');
  if (!Array.isArray(input.items) || !input.items.length || input.items.length > 50) throw new CustomerError('請選擇 1～50 項餐點。');
  const seen = new Set();
  const items = input.items.map(item => {
    onlyFields(item, ['menuId', 'quantity'], '餐點內容只能包含餐點識別與份數。');
    if (typeof item.menuId !== 'string' || !item.menuId || item.menuId.length > 80 || seen.has(item.menuId)) throw new CustomerError('餐點識別不正確或重複，請重新選擇。');
    if (!Number.isSafeInteger(item.quantity) || item.quantity < 1 || item.quantity > 20) throw new CustomerError('每項餐點請選擇 1～20 份。');
    seen.add(item.menuId);
    return { menuId: item.menuId, quantity: item.quantity };
  }).sort((a, b) => a.menuId.localeCompare(b.menuId));
  if (input.notes !== undefined && (typeof input.notes !== 'string' || input.notes.length > 200)) throw new CustomerError('餐點備註最多可填寫 200 字。');
  const requestId = input.requestId.toLowerCase();
  return { version: input.version, requestId, ...(Object.hasOwn(input, 'memberContext') ? { memberContext: typeof input.memberContext === 'string' ? input.memberContext.toLowerCase() : null } : {}), staff: '客戶點餐', action: { type: 'createOrder', data: { id: 'customer-' + requestId, table: input.table, items, notes: (input.notes || '').trim(), source: 'customer' } } };
}

// This small local application limits attempts in memory. A deployed multi-instance
// restaurant should move this limit to a shared store or its ingress rate limiter.
function consumeOrderLimit(request, db, now) {
  let sources = orderLimits.get(db);
  if (!sources) { sources = new Map(); orderLimits.set(db, sources); }
  for (const [key, value] of sources) if (value.start <= now - LIMIT_WINDOW) sources.delete(key);
  const source = request.headers.get('cf-connecting-ip') || 'local';
  if (!sources.has(source) && sources.size >= 5000) throw new CustomerError('點餐目前較繁忙，請稍後再試。', 429);
  const value = sources.get(source) || { start: now, attempts: 0 };
  value.attempts++;
  sources.set(source, value);
  if (value.attempts > 12) throw new CustomerError('送出訂單過於頻繁，請於一分鐘後再試。', 429);
}

export function publicMenu(state, now = Date.now()) {
  return state.menu.filter(dish => isDishPublished(dish, now)).map(dish => {
    // Recipe instructions and quantities belong to the kitchen. Customers receive
    // only an ingredient-name summary and a bounded number of available servings.
    const ingredientNames = Object.keys(dish.recipe || {}).map(id => state.ingredients.find(ingredient => ingredient.id === id))
      .filter(ingredient => ingredient && (ingredient.category || 'ingredient') === 'ingredient')
      .map(ingredient => ingredient.name);
    const description = ingredientNames.slice(0, 6).join('、') + (ingredientNames.length > 6 ? '等' : '');
    let maxQuantity = 0;
    for (let quantity = 1; quantity <= 20; quantity++) {
      try { if (!orderPreview(state, [{ menuId: dish.id, quantity }], now).sufficient) break; }
      catch { break; }
      maxQuantity = quantity;
    }
    return { id: dish.id, name: dish.name, price: dish.price, description, available: maxQuantity > 0, maxQuantity,
      category: ['food', 'drink'].includes(dish.category) ? dish.category : null,
      promotionText: typeof dish.promotionText === 'string' ? dish.promotionText : '',
      featured: Boolean(dish.leftover) && maxQuantity > 0,
      ...(isMenuImageUrl(dish.imageUrl) ? { imageUrl: dish.imageUrl } : {}) };
  });
}

function publicOrder(order) {
  return { id: order.id, number: order.number, table: order.table, status: order.status, items: order.items.map(({ name, quantity, price }) => ({ name, quantity, price })), total: order.total };
}

export async function handleCustomerApi(request, env, { readState, mutateState }) {
  const url = new URL(request.url), path = url.pathname;
  if (path === '/api/public/branches' && request.method === 'GET') return json({ branches: availableBranches(env.DB) });
  if (path !== '/api/public/menu' && path !== '/api/public/tables' && path !== '/api/public/orders' && path !== '/api/member/orders') return null;
  if (path === '/api/member/orders' && request.method === 'GET') {
    const member = await getMemberSession(request, env.DB);
    if (!member) throw new CustomerError('請先登入會員，查看自己的訂單紀錄。', 401);
    verifyMemberContext(request, member);
    const ordersByBranch = await Promise.all(availableBranches(env.DB).map(async branch => {
      const current = await readState(env.DB, Date.now(), branch.id);
      return current.state.orders.filter(order => order.source === 'customer' && order.memberId === member.id)
        .map(order => ({
          ...publicOrder(order),
          ...(env.DB.staffBranches ? { branchId: branch.id } : {}),
          items: order.items.map(({ menuId, name, quantity, price }) => ({ menuId, name, quantity, price })),
          notes: order.notes || '',
          createdAt: order.createdAt,
        }));
    }));
    const orders = ordersByBranch.flat().sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id)).slice(0, 50);
    return json({ orders, limit: 50 });
  }
  const branchId = resolveBranch(env.DB, url);
  const readBranch = () => readState(env.DB, Date.now(), branchId);
  if (path === '/api/public/menu' && request.method === 'GET') {
    const current = await readBranch();
    return json({ version: current.version, menu: publicMenu(current.state), tableNumbers: getTableNumbers(current.state) });
  }
  if (path === '/api/public/tables' && request.method === 'GET') {
    const current = await readBranch();
    return json({ tableNumbers: getTableNumbers(current.state) });
  }
  if (path === '/api/public/orders' && request.method === 'POST') {
    const input = normalizeOrder(await readJsonBody(request));
    const member = await getMemberSession(request, env.DB), memberId = member?.id || null;
    // This field is an assertion about the current cookie, never an authority
    // for assigning ownership. It detects another tab switching the account.
    if (Object.hasOwn(input, 'memberContext') && input.memberContext !== memberId) throw new CustomerError('會員登入狀態已改變。請回到原本的點餐身分，再確認同一筆訂單。', 409, 'MEMBER_ORDER_ACCOUNT_CHANGED');
    // A response lost in transit must remain recoverable even after new-order
    // attempts hit the limit. mutateState still verifies the original content.
    const current = await readBranch();
    const alreadyKnown = current.state.orders.some(order => order.id === input.action.data.id) || current.state.requests.some(receipt => receipt.id === input.requestId);
    if (!alreadyKnown) {
      if (!getTableNumbers(current.state).includes(input.action.data.table)) throw new CustomerError('這個桌號目前不在點餐選單中，請更新菜單後重新選擇。', 400, 'TABLE_UNAVAILABLE');
      consumeOrderLimit(request, env.DB, Date.now());
    }
    let result;
    try {
      try { result = await mutateState(env.DB, input, undefined, { customerMemberId: memberId, branchId }); }
      catch (error) {
        if (error.status !== 409 || error.code === 'MEMBER_ORDER_ACCOUNT_CHANGED') throw error;
        // Two submissions of the same UUID can read the same version before one
        // commits. Re-read once with the unchanged request so its receipt can win
        // over the version conflict. A different UUID retains its stale version.
        result = await mutateState(env.DB, input, undefined, { customerMemberId: memberId, branchId });
      }
    }
    catch (error) {
      // Shortages in the private API include exact stock amounts; the public API
      // must not expose those quantities or other recipe details.
      if (error.status === 400) throw new CustomerError('餐點已更新、售完或材料不足，請更新菜單後重新選擇。');
      throw error;
    }
    const order = result.state.orders.find(value => value.id === input.action.data.id);
    if (!order) throw new CustomerError('這張訂單已不在目前資料中，請洽服務人員確認。', 409);
    return json({ order: publicOrder(order), replayed: result.replayed }, result.replayed ? 200 : 201);
  }
  return json({ error: '不支援此 API 路徑或方法。' }, 405);
}
