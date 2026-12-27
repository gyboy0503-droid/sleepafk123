import { BRANCHES, branchPath, branchWithId } from './branches.js';

// Representative road points on the supplied 1080 × 750 Taiwan e-Map.
const mapPositions = {
  wenming: [78.8, 64],
  jingguo: [59.8, 73.4],
  minzu: [19, 35.8],
};

function format(amount, unit) {
  return Number(amount).toLocaleString('zh-TW', { maximumFractionDigits: 6 }) + ' ' + unit;
}

function stockItem(item) {
  const row = document.createElement('div');
  const label = document.createElement('div');
  const amount = document.createElement('strong');
  const note = document.createElement('small');
  const name = document.createElement('strong');
  row.className = 'branch-stock-row';
  name.textContent = item.name;
  note.textContent = [item.category === 'seasoning' ? '調味料' : '食材', item.low ? '低於庫存門檻' : '', item.nearExpiry > 0 ? '三日內到期 ' + format(item.nearExpiry, item.unit) : ''].filter(Boolean).join(' · ');
  amount.textContent = format(item.available, item.unit);
  label.append(name, note);
  row.append(label, amount);
  return row;
}

export function initializeBranchInventory({ $, auth, getActiveBranch }) {
  const dialog = $('branch-inventory-dialog');
  const status = $('branch-stock-status');
  const list = $('branch-stock-items');
  const controls = [];
  let controller;

  async function showStock(branchId) {
    const branch = branchWithId(branchId);
    controller?.abort();
    const request = new AbortController();
    controller = request;
    $('branch-stock-title').textContent = branch.name + ' · 馬公市' + branch.road;
    for (const button of controls) button.setAttribute('aria-pressed', String(button.dataset.inventoryBranch === branch.id));
    list.replaceChildren();
    status.textContent = '正在讀取庫存…';
    try {
      const data = await auth.request(branchPath('/api/branch-inventory', branch.id), { signal: request.signal });
      if (request.signal.aborted || !dialog.open) return;
      list.replaceChildren(...data.items.map(stockItem));
      status.textContent = data.items.length ? '可用庫存 · ' + data.items.length + ' 種食材與調味料' : '這家分店尚未建立食材庫存。';
    } catch (error) {
      if (!request.signal.aborted && dialog.open) status.textContent = error.message + ' 請再點一次分店標記重試。';
    }
  }

  for (const branch of BRANCHES) {
    const pin = document.createElement('button');
    const choice = document.createElement('button');
    pin.className = 'branch-map-pin';
    choice.className = 'button button-secondary';
    const [x, y] = mapPositions[branch.id];
    pin.style.left = x + '%';
    pin.style.top = y + '%';
    for (const button of [pin, choice]) {
      button.type = 'button';
      button.dataset.inventoryBranch = branch.id;
      button.textContent = branch.name;
      button.addEventListener('click', () => showStock(branch.id));
      controls.push(button);
    }
    $('branch-map').append(pin);
    $('branch-map-choices').append(choice);
  }
  $('open-branch-inventory').addEventListener('click', () => {
    if (!['admin', 'warehouse'].includes(auth.getUser()?.role)) return;
    dialog.showModal();
    void showStock(getActiveBranch());
  });
  dialog.addEventListener('close', () => controller?.abort());
}
