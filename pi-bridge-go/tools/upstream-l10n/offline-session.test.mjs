import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assertRestoredSession } from './offline-session.mjs';

const saved = { sessionId: 'original', leafId: 'saved' };
const user = (id, parentId, text) => ({ id, parentId, type: 'message', message: { role: 'user', content: [{ type: 'text', text }] } });
const entries = [
  user('old', null, '旧问题'),
  { id: 'saved', parentId: 'old', type: 'message', message: { role: 'assistant' } },
  { id: 'system', parentId: 'saved', type: 'message', message: { role: 'system' } },
  user('new', 'system', '本轮问题'),
  { id: 'end', parentId: 'new', type: 'custom' },
];
const input = [{ role: 'user', content: [{ type: 'input_text', text: '§1§ 旧问题' }] }, { role: 'user', content: '本轮问题' }];
const check = (payload, rows = entries, sessionId = saved.sessionId) =>
  assertRestoredSession(saved, sessionId, { entries: rows, leafId: 'end' }, payload, '本轮问题');

test('恢复的分支可跨过系统消息和自定义条目，兼容三种请求格式', () => {
  check({ input });
  check({ messages: [{ role: 'user', content: '旧问题' }, input[1]] });
  check({ messages: [{ role: 'user', content: [{ type: 'text', text: '旧问题' }, { type: 'text', text: '本轮问题' }] }] });
});

test('会话不符、原叶节点落在旁支、旧问题仅在旁支时均拒绝', () => {
  assert.throws(() => check({ input }, entries, 'other'), /会话 ID/);
  assert.throws(() => check({ input }, entries.map(e => e.id === 'system' ? { ...e, parentId: 'old' } : e)), /原叶节点/);
  assert.throws(() => check({ input }, entries.map(e => e.id === 'saved' ? { ...e, parentId: null } : e)), /历史用户消息/);
});

test('历史必须在首个请求的本轮提问之前，系统或工具里的同名文本不算', () => {
  for (const prior of [[], [{ role: 'system', content: '旧问题' }], [{ role: 'user', content: [{ type: 'tool_result', text: '旧问题' }] }]]) {
    assert.throws(() => check({ input: [...prior, input[1]] }), /首个请求/);
  }
  assert.throws(() => check({ input: input.toReversed() }), /首个请求/);
  assert.throws(() => check({ input }, entries.map(e => e.id === 'new' ? { ...e, parentId: 'new' } : e)), /父链/);
});
