import { TABLE_NUMBERS, getTableNumbers } from './table-timers-domain.js';

export const STATUS = Object.freeze({ queued: '待執行', pending: '待確認', hold: '等待條件', done: '已完成', cancelled: '已取消' });
const active = task => !['done', 'cancelled'].includes(task.status);
const categories = [
  { item: '餐具', pattern: /餐具|叉子|湯匙|筷子/, title: '補送餐具' },
  { item: '加水', pattern: /加水|冰水|溫水|熱水|(?:杯|送|補|的)水/, title: '加水' },
  { item: '結帳', pattern: /結帳|買單|付款/, title: '協助結帳' },
  { item: '催菜', pattern: /催菜|催一下|催餐/, title: '詢問出餐進度' },
  { item: '蛋糕', pattern: /蛋糕/, title: '送上蛋糕' },
  { item: '甜點', pattern: /甜點|提拉米蘇/, title: '送上甜點' },
  { item: '主餐', pattern: /主餐/, title: '送上主餐' },
  { item: '飲料', pattern: /飲料|咖啡/, title: '送上飲料' },
];
const chineseDigits = { 一: 1, 二: 2, 兩: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
function numeral(value) {
  if (/^\d+$/.test(value)) return Number(value);
  if (!value.includes('十')) return chineseDigits[value];
  const [tens, units] = value.split('十');
  if (value.split('十').length !== 2) return NaN;
  return (tens ? chineseDigits[tens] : 1) * 10 + (units ? chineseDigits[units] : 0);
}
const tablePattern = /(?:第\s*)?(\d+|[一二兩三四五六七八九十]+)\s*(?:號\s*)?桌/g;
const ambiguous = /剛剛那(?:個|桌)|那一桌|那桌|他們那桌|這一桌|這桌|前面那(?:個|桌)/;
const cancellation = /取消|不用了|不需要了|不要了|不用(?:再)?(?:送|上|結帳|買單|加水|催)|不(?:要|需).*了/;
const tentative = /(?:幫.*問|問一下|詢問.*能|能不能|可不可以|是否可以|可以.*嗎|能.*嗎|還沒確認|尚未確認|待確認)/;
const agreed = /(?:廚房|主管).*(?:確認|同意|可以)|(?:已經|已|確認).*(?:同意|可以)|確認可以/;
const fulfilled = /(?:送|上|加|補|結帳|買單|處理|完成).*(?:好了|完了|完畢)|已(?:經)?(?:完成|送到|送達|結帳)|已上桌/;
const release = /現在(?:可以|就|要)?(?:上|送|出)|可以(?:上|送)(?:了|甜點|蛋糕|主餐)|朋友(?:已經|已)?到(?:了|齊)|人(?:已經|已)?到齊/;

export function initialState(now = Date.now()) {
  const tasks = [
    { id: 'seed-1', table: 1, item: '餐具', title: '補送兩套餐具', status: 'queued', condition: '', owner: '小安', source: '第 1 桌再幫我們拿兩套餐具。', createdAt: now - 180000, updatedAt: now - 180000, version: 1 },
    { id: 'seed-2', table: 2, item: '蛋糕', title: '送上生日蛋糕', status: 'hold', condition: '朋友抵達後再上', owner: '小晴', source: '第 2 桌生日蛋糕等朋友到再上。', createdAt: now - 120000, updatedAt: now - 120000, version: 1 },
    { id: 'seed-3', table: 3, item: '主餐', title: '確認主餐能否提早送上', status: 'pending', condition: '需向廚房確認', owner: '阿哲', source: '第 3 桌主餐能不能提早？我幫你問一下廚房。', createdAt: now - 60000, updatedAt: now - 60000, version: 1 },
  ];
  return { tasks, history: tasks.map(task => ({ id: 'history-' + task.id, taskId: task.id, table: task.table, action: '建立演練情境', title: task.title, from: '', to: task.status, source: task.source, staff: task.owner, time: task.createdAt })) };
}

function splitByTables(text, defaultTable) {
  const matches = [...text.matchAll(tablePattern)];
  if (!matches.length) return [{ table: defaultTable, text }];
  const blocks = [];
  const prefix = text.slice(0, matches[0].index).trim().replace(/[，,：:]$/, '');
  if (prefix && categories.some(c => c.pattern.test(prefix))) blocks.push({ table: defaultTable, text: prefix });
  matches.forEach((m, i) => blocks.push({ table: numeral(m[1]), text: text.slice(m.index, matches[i + 1]?.index ?? text.length) }));
  return blocks;
}

function dishTitle(item, text) {
  if (item === '餐具') {
    const amount = text.match(/([一二兩三四五六七八九十\d]+)\s*(?:套|份|支|雙)/);
    return amount ? `補送${amount[1]}套餐具` : '補送餐具';
  }
  if (item === '加水') return /溫水/.test(text) ? '送溫水' : /冰水/.test(text) ? '送冰水' : /熱水/.test(text) ? '送熱水' : '加水';
  if (item === '蛋糕' && /生日/.test(text)) return '送上生日蛋糕';
  if (['蛋糕', '甜點', '主餐', '飲料'].includes(item) && /提早|提前/.test(text)) return '提早送上' + item;
  return categories.find(c => c.item === item).title;
}

export function interpret(text, selectedTable, tasks = [], tableNumbers = TABLE_NUMBERS) {
  const source = String(text ?? '').trim();
  const proposals = [], questions = [];
  if (!source) return { proposals, questions: ['請先輸入服務對話。'] };
  if (source.length > 500) return { proposals, questions: ['一次請輸入 500 字以內。'] };
  if (ambiguous.test(source)) return { proposals, questions: ['這段話有不明確的指涉，請寫出桌號與需求，例如「第 2 桌取消上蛋糕」。'] };
  const working = tasks.map(t => ({ ...t }));
  const blocks = splitByTables(source, Number(selectedTable));
  for (const block of blocks) {
    if (!tableNumbers.includes(block.table)) { questions.push('請確認桌號是否已在「餐桌計時器」設定。'); continue; }
    let clauses = block.text.split(/[。；;，,\n]|(?:並且|然後|以及|還有|而且)/).map(s => s.trim()).filter(Boolean);
    // A follow-up such as「我幫你問」belongs to the immediately preceding request.
    for (let i = clauses.length - 1; i > 0; i--) {
      if (!categories.some(c => c.pattern.test(clauses[i])) && /問|確認|同意/.test(clauses[i])) { clauses[i - 1] += '，' + clauses[i]; clauses.splice(i, 1); }
    }
    for (let i = clauses.length - 2; i >= 0; i--) {
      if (!categories.some(c => c.pattern.test(clauses[i])) && /朋友.*到|人.*到齊/.test(clauses[i]) && (categories.some(c => c.pattern.test(clauses[i + 1])) || release.test(clauses[i + 1]))) {
        clauses[i + 1] = clauses[i] + '，' + clauses[i + 1]; clauses.splice(i, 1);
      }
    }
    for (let i = clauses.length - 1; i > 0; i--) {
      if (/^(?:改成|改為|換成)/.test(clauses[i]) && categories.some(c => c.pattern.test(clauses[i - 1]))) {
        clauses[i - 1] += '，' + clauses[i]; clauses.splice(i, 1);
      }
    }
    for (let clause of clauses) {
      let matched = categories.filter(c => c.pattern.test(clause));
      if (matched.some(c => c.item === '蛋糕')) matched = matched.filter(c => c.item !== '甜點');
      // No cross-task action is inferred from a pronoun or a general statement.
      if (!matched.length) {
        if (/朋友.*到|現在可以上|現在可以送|人.*到齊/.test(clause)) {
          const held = working.filter(t => t.table === block.table && t.status === 'hold' && ['蛋糕', '甜點', '主餐', '飲料'].includes(t.item));
          if (held.length === 1) matched = [categories.find(c => c.item === held[0].item)];
          else questions.push(`第 ${block.table} 桌：請說明現在可以送哪個餐點。`);
        } else questions.push(`「${clause}」尚無法確定服務需求，請補充餐具、加水、結帳、催菜或餐點名稱。`);
        if (!matched.length) continue;
      }
      if (matched.length > 1 && /取消|不用|不要|改成|改為|先別|先不要/.test(clause)) {
        questions.push(`第 ${block.table} 桌：這段包含多種需求，請分句說明要取消或修改哪一項。`); continue;
      }
      for (const category of matched) {
        const candidates = working.filter(t => t.table === block.table && t.item === category.item && active(t));
        if (candidates.length > 1) { questions.push(`第 ${block.table} 桌有多筆「${category.item}」，請先在看板選擇要處理的任務。`); continue; }
        const existing = candidates[0];
        const modified = /改成|改為|換成/.test(clause);
        let action = 'upsert', status = 'queued', condition = '', title = dishTitle(category.item, clause), reason = '建立待執行的服務需求';
        if (modified && /冰水|溫水|熱水/.test(clause)) {
          const replacement = clause.split(/改成|改為|換成/).at(-1);
          title = dishTitle(category.item, replacement); reason = '修改既有的送水需求';
        } else if (tentative.test(clause) && !agreed.test(clause)) {
          status = 'pending'; condition = '需向廚房或主管確認'; title = `確認${category.item}需求`; reason = '詢問或未確認的需求，先保留待確認狀態';
          if (cancellation.test(clause)) { questions.push(`第 ${block.table} 桌：這是詢問能否取消，請先確認決定後再更新。`); continue; }
        } else if (cancellation.test(clause) && !(/先不(?:要)?(?:上|送)|先別(?:上|送)/.test(clause) && !/取消/.test(clause))) {
          action = 'cancel'; status = 'cancelled'; reason = '取消這一項需求，保留原始紀錄';
        } else if (fulfilled.test(clause)) {
          action = 'complete'; status = 'done'; reason = '有明確的服務完成回報';
        } else if (/等.*(?:再|才)(?:上|送|出)|先不(?:要)?(?:上|送)|先別(?:上|送)/.test(clause)) {
          status = 'hold';
          const wait = clause.match(/等(.+?)(?:再|才)(?:上|送|出)/);
          condition = wait ? wait[1].replace(/我(?:的)?/, '').replace(/到(?:了)?$/, '抵達') + '後再上' : '等待客人再次通知';
          reason = '承諾已成立，等待指定條件再執行';
        } else if (release.test(clause)) {
          action = 'release'; reason = '解除等待，改為待執行；尚未完成送餐';
        } else if (agreed.test(clause)) {
          reason = '已收到確認，可以安排執行';
        } else if (existing) { status = existing.status; condition = existing.condition; reason = '更新既有需求，保留原先的確認與等待狀態'; }
        if (['cancel', 'complete', 'release'].includes(action) && !existing) { questions.push(`第 ${block.table} 桌沒有處理中的「${category.item}」可供${action === 'cancel' ? '取消' : action === 'complete' ? '完成' : '解除等待'}。`); continue; }
        if (action === 'release' && existing?.status !== 'hold') { questions.push(`第 ${block.table} 桌的「${category.item}」目前不是等待條件，請在看板確認需求。`); continue; }
        if (existing && !modified && !(existing.status === 'pending' && agreed.test(clause))) title = existing.title;
        const p = { table: block.table, item: category.item, title, action, status, condition, reason, source: clause, existingId: existing?.id ?? null, expectedVersion: existing?.version ?? null };
        if (proposals.some(e => e.table === p.table && e.item === p.item)) { questions.push(`第 ${block.table} 桌的「${category.item}」在同一段有多次變更，請分次確認。`); continue; }
        proposals.push(p);
        if (existing) Object.assign(existing, { status, condition, title });
      }
    }
  }
  // A mixed clear/unclear utterance is not partially applied without the user clarifying.
  return { proposals, questions: [...new Set(questions)] };
}

export function applyProposal(state, proposal, staff, now = Date.now(), id = globalThis.crypto.randomUUID()) {
  if (!getTableNumbers(state).includes(proposal.table) || !categories.some(c => c.item === proposal.item) || !Object.hasOwn(STATUS, proposal.status)) throw new Error('需求格式不正確。');
  const existing = proposal.existingId ? state.tasks.find(t => t.id === proposal.existingId) : null;
  if (proposal.existingId && (!existing || existing.version !== proposal.expectedVersion || !active(existing))) throw new Error('任務已更新，請重新解析。');
  if (existing && (existing.table !== proposal.table || existing.item !== proposal.item)) throw new Error('任務與桌號不一致。');
  if (!existing && proposal.action !== 'upsert') throw new Error('找不到可更新的任務。');
  if (!existing && state.tasks.some(t => t.table === proposal.table && t.item === proposal.item && active(t))) throw new Error('同一項需求已存在，請重新解析。');
  const from = existing?.status ?? '';
  const task = existing ?? { id, table: proposal.table, item: proposal.item, createdAt: now, version: 0 };
  Object.assign(task, { title: proposal.title, status: proposal.status, condition: proposal.condition, source: proposal.source, owner: existing?.owner ?? staff, updatedAt: now, version: task.version + 1 });
  if (!existing) state.tasks.push(task);
  state.history.unshift({ id: id + '-event', taskId: task.id, table: task.table, title: task.title, action: proposal.action === 'cancel' ? '取消需求' : proposal.action === 'complete' ? '完成服務' : proposal.action === 'release' ? '解除等待' : existing ? '更新需求' : '新增需求', from, to: task.status, source: proposal.source, staff, time: now });
  return task;
}

export function changeTask(state, id, action, staff, now = Date.now()) {
  const task = state.tasks.find(t => t.id === id);
  if (!task || !active(task)) throw new Error('這項需求已結案。');
  const allowed = { confirm: ['pending'], release: ['hold'], complete: ['queued'], cancel: ['queued', 'hold', 'pending'], take: ['queued', 'hold', 'pending'] };
  if (!allowed[action]?.includes(task.status)) throw new Error('請先確認需求或解除等待，再完成服務。');
  const from = task.status;
  const labels = { confirm: '確認需求', release: '解除等待', complete: '完成服務', cancel: '取消需求', take: '接手需求' };
  if (action === 'confirm' || action === 'release') { task.status = 'queued'; task.condition = ''; if (action === 'confirm') task.title = dishTitle(task.item, task.source); }
  if (action === 'complete') task.status = 'done';
  if (action === 'cancel') { task.status = 'cancelled'; task.condition = ''; }
  if (action === 'take') task.owner = staff;
  task.updatedAt = now; task.version++;
  state.history.unshift({ id: globalThis.crypto.randomUUID(), taskId: task.id, table: task.table, title: task.title, action: labels[action], from, to: task.status, source: `${staff}在看板${labels[action]}。`, staff, time: now });
  return task;
}

export function handoffText(state) {
  const lines = ['接得住｜交班摘要', ''];
  for (const table of getTableNumbers(state)) {
    const tasks = state.tasks.filter(t => t.table === table && active(t));
    lines.push(`第 ${table} 桌`);
    lines.push(...(tasks.length ? tasks.map(t => `• [${STATUS[t.status]}] ${t.title}${t.condition ? '；' + t.condition : ''}；接手：${t.owner}`) : ['• 無未完成事項']));
    lines.push('');
  }
  lines.push('待確認事項需先確認；解除等待代表可以執行，尚未完成服務。');
  return lines.join('\n');
}
