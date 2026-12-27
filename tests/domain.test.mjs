import test from 'node:test';
import assert from 'node:assert/strict';
import { initialState, interpret, applyProposal, changeTask, handoffText } from '../dist/domain.js';

function parse(text, table = 1, tasks = []) { return interpret(text, table, tasks); }
function commit(state, text, table = 1) {
  const result = parse(text, table, state.tasks);
  assert.deepEqual(result.questions, [], JSON.stringify(result.questions));
  for (const p of result.proposals) applyProposal(state, p, '小安', 1000000);
  return result;
}
test('清楚的服務需求建立待執行任務', () => {
  const r = parse('第 3 桌幫我們加水。');
  assert.equal(r.proposals.length, 1); assert.equal(r.proposals[0].table, 3); assert.equal(r.proposals[0].status, 'queued');
});
test('文字桌號優先於選單', () => { assert.equal(parse('二桌補餐具。', 1).proposals[0].table, 2); });
test('沒有文字桌號時使用明確選定的桌號', () => { assert.equal(parse('補餐具。', 3).proposals[0].table, 3); });
test('我幫你問不能變成已確認', () => {
  const r = parse('第 3 桌主餐能不能提早？我幫你問一下廚房。');
  assert.equal(r.proposals[0].status, 'pending');
});
test('將同句詢問附在前一需求', () => { assert.equal(parse('第 3 桌主餐能不能提早，我幫你問一下廚房。').proposals[0].status, 'pending'); });
test('等朋友到了再上是等待條件', () => {
  const r = parse('第 2 桌蛋糕等朋友到了再上。');
  assert.equal(r.proposals[0].status, 'hold'); assert.match(r.proposals[0].condition, /朋友/);
});
test('解除等待更新同一任務並且不是完成', () => {
  const s = initialState(); commit(s, '第 2 桌朋友到了，現在可以上蛋糕。', 2);
  assert.equal(s.tasks.length, 3); assert.equal(s.tasks.find(t => t.id === 'seed-2').status, 'queued');
});
test('可解除同桌唯一的餐點等待', () => {
  const r = parse('朋友到了，現在可以上。', 2, initialState().tasks);
  assert.deepEqual(r.questions, []); assert.equal(r.proposals[0].existingId, 'seed-2');
});
test('廚房明確同意後更新原待確認任務', () => {
  const s = initialState(); commit(s, '第 3 桌廚房確認可以提早上主餐。', 3);
  assert.equal(s.tasks.find(t => t.id === 'seed-3').status, 'queued'); assert.equal(s.tasks.length, 3);
});
test('先新增結帳再取消，只取消結帳需求', () => {
  const s = initialState(); commit(s, '第 1 桌先結帳。'); commit(s, '第 1 桌取消结帳需求。'.replace('结', '結'));
  assert.equal(s.tasks.find(t => t.item === '結帳').status, 'cancelled'); assert.equal(s.tasks.find(t => t.item === '餐具').status, 'queued');
});
test('冰水改溫水更新既有任務而非取消', () => {
  const s = { tasks: [], history: [] }; commit(s, '第 2 桌送冰水。', 2); commit(s, '第 2 桌不要冰水了，改成溫水。', 2);
  assert.equal(s.tasks.length, 1); assert.equal(s.tasks[0].title, '送溫水'); assert.equal(s.tasks[0].status, 'queued');
});
test('同句兩桌的需求和條件保持分離', () => {
  const r = parse('第 1 桌要加水，第 2 桌的甜點等朋友到再上。');
  assert.deepEqual(r.questions, []); assert.deepEqual(r.proposals.map(p => [p.table, p.status]), [[1, 'queued'], [2, 'hold']]);
});
test('同句兩桌取消與解除等待分開處理', () => {
  const s = initialState(); commit(s, '第 1 桌加水。');
  commit(s, '第 1 桌加水取消，第 2 桌朋友到了，可以上蛋糕。');
  assert.equal(s.tasks.find(t => t.table === 1 && t.item === '加水').status, 'cancelled'); assert.equal(s.tasks.find(t => t.id === 'seed-2').status, 'queued');
});
test('重複催促不重複建立任務', () => {
  const s = initialState(); commit(s, '第 1 桌幫我們補餐具。'); assert.equal(s.tasks.filter(t => t.table === 1 && t.item === '餐具').length, 1);
});
test('明確完成回報只完成匹配項目', () => {
  const s = initialState(); commit(s, '第 1 桌餐具送好了。');
  assert.equal(s.tasks.find(t => t.id === 'seed-1').status, 'done'); assert.equal(s.tasks.find(t => t.id === 'seed-2').status, 'hold');
});
test('含糊指涉需釐清而不改動任務', () => {
  const s = initialState(), before = structuredClone(s); const r = parse('第 1 桌剛剛那個不用了。', 1, s.tasks);
  assert.equal(r.proposals.length, 0); assert.ok(r.questions.length); assert.deepEqual(s, before);
});
test('支援範圍外的桌號不會誤改成選定桌號', () => { const r = parse('第 7 桌加水。', 1); assert.equal(r.proposals.length, 0); assert.ok(r.questions.length); });
test('多項任務的模糊取消要求先釐清', () => { const r = parse('第 1 桌餐具和結帳都不要了。'); assert.equal(r.proposals.length, 0); assert.ok(r.questions.length); });
test('沒有待辦時不會憑空取消或完成', () => { assert.ok(parse('第 1 桌取消結帳。').questions.length); assert.ok(parse('第 1 桌餐具送好了。').questions.length); });
test('失效的預覽不能覆蓋新狀態', () => {
  const s = initialState(); const p = parse('第 1 桌取消餐具。', 1, s.tasks).proposals[0]; changeTask(s, 'seed-1', 'take', '小晴');
  assert.throws(() => applyProposal(s, p, '小安'), /已更新/); assert.equal(s.tasks[0].status, 'queued');
});
test('待確認和等待條件不能直接從看板完成', () => {
  const s = initialState(); assert.throws(() => changeTask(s, 'seed-2', 'complete', '小安')); assert.throws(() => changeTask(s, 'seed-3', 'complete', '小安'));
});
test('交班摘要列出未完成事項並排除結案', () => {
  const s = initialState(); changeTask(s, 'seed-1', 'complete', '小安'); const text = handoffText(s);
  assert.doesNotMatch(text, /補送兩套餐具/); assert.match(text, /等待條件/); assert.match(text, /待確認/);
});
test('不會將詢問是否可取消直接執行', () => { const r = parse('第 1 桌能不能取消餐具？', 1, initialState().tasks); assert.equal(r.proposals.length, 0); assert.ok(r.questions.length); });
test('空白與過長對話都不修改狀態', () => { assert.ok(parse(' ').questions.length); assert.equal(parse('餐具'.repeat(300)).proposals.length, 0); });
test('再次提及主餐不等於廚房已確認', () => { const s = initialState(); commit(s, '第 3 桌主餐還沒來。', 3); assert.equal(s.tasks.find(t => t.id === 'seed-3').status, 'pending'); });
test('再次提及蛋糕不會移除等待條件', () => { const s = initialState(); commit(s, '第 2 桌提醒一下蛋糕。', 2); assert.equal(s.tasks.find(t => t.id === 'seed-2').status, 'hold'); });
test('先不要送保留待客人通知的需求', () => { const r = parse('第 2 桌先不要上蛋糕了。', 2, initialState().tasks); assert.equal(r.proposals[0].status, 'hold'); });
test('確認後的任務名稱轉為可執行的服務', () => { const s = initialState(); changeTask(s, 'seed-3', 'confirm', '小安'); assert.equal(s.tasks.find(t => t.id === 'seed-3').title, '提早送上主餐'); });
