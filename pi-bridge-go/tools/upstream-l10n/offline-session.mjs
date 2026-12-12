import assert from 'node:assert/strict';

function textOf(message) {
  if (typeof message.content === 'string') return message.content;
  return message.content.filter(part => part.type === 'text' || part.type === 'input_text').map(part => part.text).join('\n');
}

export function assertRestoredSession(saved, sessionId, { entries, leafId }, payload, prompt) {
  assert.equal(sessionId, saved.sessionId, '恢复的会话 ID 不符');
  // get_entries 按追加顺序返回所有分支；只沿当前叶节点的父链核对新旧两轮提问。
  const byId = new Map(entries.map(entry => [entry.id, entry]));
  const branch = [];
  for (let id = leafId; id; ) {
    const entry = byId.get(id);
    assert(entry && branch.length < entries.length, '会话父链缺失或成环');
    branch.push(entry);
    id = entry.parentId;
  }
  const split = branch.findIndex(entry => entry.id === saved.leafId);
  assert(split > 0 && branch.slice(0, split).some(entry => entry.message?.role === 'user' && textOf(entry.message) === prompt),
    '本轮提问没有接在原叶节点之后');
  const previous = branch.slice(split).find(entry => entry.message?.role === 'user');
  const history = previous && textOf(previous.message);
  assert(history?.trim(), '原分支缺少可核验的历史用户消息');

  // Messages 可能合并相邻用户消息；只拼接用户正文，排除系统提示词与工具结果。
  const wire = (payload.input ?? payload.messages).filter(item => item.role === 'user').map(textOf).join('\n');
  const current = wire.indexOf(prompt);
  assert(current >= 0 && wire.slice(0, current).includes(history), '首个请求缺少历史用户消息或提问顺序不符');
}
