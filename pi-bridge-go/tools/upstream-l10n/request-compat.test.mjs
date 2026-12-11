// request-compat.ts 的内存与行为单测：
// 验证非目标模型不留快照、minimal 模式不常驻思考明文与加密签名、
// 同轮重试幂等，以及 agent_end / session_shutdown 及时释放快照。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import compatExt, { __testing } from './request-compat.ts';

function mount() {
  const handlers = {};
  compatExt({
    on(name, fn) {
      (handlers[name] ??= []).push(fn);
    },
  });
  return {
    async emit(name, event, ctx) {
      let result;
      for (const fn of handlers[name] ?? []) {
        const out = await fn(event, ctx);
        if (out !== undefined) result = out;
      }
      return result;
    },
  };
}

function makeCtx(sessionId, modelId, api = 'openai-responses', provider = 'offline') {
  return {
    model: { id: modelId, api, provider },
    sessionManager: { getSessionId: () => sessionId },
  };
}

function makeAssistantMessage(id, modelId, thinking, signature) {
  return {
    role: 'assistant',
    provider: 'offline',
    api: 'openai-responses',
    model: modelId,
    content: [
      { type: 'thinking', thinking, thinkingSignature: signature },
      { type: 'toolCall', id: `call_${id}|extra` },
      { type: 'text', text: `回复 ${id}` },
    ],
  };
}

test('非目标模型（如 Claude）在 context 钩子中不保留快照，切换模型时释放旧快照', async () => {
  __testing.clearSnapshots();
  const h = mount();
  const sig = JSON.stringify({ id: 'rs_1', type: 'reasoning', encrypted_content: 'E'.repeat(4096) });
  const msg = makeAssistantMessage('1', 'deepseek-chat', '很长的思考内容', sig);

  await h.emit('context', { messages: [msg] }, makeCtx('s1', 'deepseek-chat'));
  assert.equal(__testing.snapshotCount('s1'), 1);

  // 切到不匹配模型后，不应为该模型保留快照，并应清除同会话遗留的旧快照
  await h.emit('context', { messages: [makeAssistantMessage('2', 'claude-sonnet-4', '思考', sig)] }, makeCtx('s1', 'claude-sonnet-4'));
  assert.equal(__testing.snapshotCount('s1'), 0);
  __testing.clearSnapshots();
});

test('minimal 模式仅保留 id 而不常驻大段明文与 encrypted_content，且可正确补回并幂等', async () => {
  __testing.clearSnapshots();
  const prevMode = process.env.PI_RESPONSES_REASONING_MODE;
  delete process.env.PI_RESPONSES_REASONING_MODE;
  try {
    const h = mount();
    const bigSecret = 'E'.repeat(8192);
    const bigPlain = '思考'.repeat(2048);
    const sig = JSON.stringify({ id: 'rs_min_1', type: 'reasoning', encrypted_content: bigSecret });
    await h.emit('context', { messages: [makeAssistantMessage('1', 'deepseek-reasoner', bigPlain, sig)] }, makeCtx('s2', 'deepseek-reasoner'));

    const serialized = JSON.stringify(__testing.peekSnapshots('s2'));
    assert(!serialized.includes(bigSecret), 'minimal 模式不应在快照中常驻 encrypted_content');
    assert(!serialized.includes(bigPlain), 'minimal 模式不应在快照中常驻完整思考明文');

    const payload = {
      model: 'deepseek-reasoner',
      input: [
        { role: 'system', content: '<rules>\n- 规则\n</rules>\n<docs>\n智能体框架文档（测试）\n</docs>' },
        { type: 'function_call', call_id: 'call_1' },
        { role: 'user', content: '请继续排查这个问题' },
      ],
    };
    const out1 = await h.emit('before_provider_request', { payload }, makeCtx('s2', 'deepseek-reasoner'));
    assert(out1);
    const reasoningItems = payload.input.filter((item) => item.type === 'reasoning');
    assert.equal(reasoningItems.length, 1);
    assert.deepEqual(reasoningItems[0], { type: 'reasoning', status: 'completed', id: 'rs_min_1' });

    // 同轮重试幂等：不重复插入第二个 reasoning item
    await h.emit('before_provider_request', { payload }, makeCtx('s2', 'deepseek-reasoner'));
    assert.equal(payload.input.filter((item) => item.type === 'reasoning').length, 1);

    // 中文思考注入命中新锚点
    const lastUser = payload.input.find((item) => item.role === 'user');
    assert(String(lastUser.content).includes('<reasoning-language>'));

    // 回合结束与切换会话后释放快照，空闲期零常驻
    await h.emit('agent_end', {}, makeCtx('s2', 'deepseek-reasoner'));
    assert.equal(__testing.snapshotCount('s2'), 0);

    await h.emit('context', { messages: [makeAssistantMessage('1', 'deepseek-reasoner', bigPlain, sig)] }, makeCtx('s2', 'deepseek-reasoner'));
    assert.equal(__testing.snapshotCount('s2'), 1);
    // Pi 切换、新建或 fork 会话时，先向旧会话的扩展发出 session_shutdown（agent-session-runtime 的 teardownCurrent）
    await h.emit('session_shutdown', { type: 'session_shutdown', reason: 'resume' }, makeCtx('s2', 'deepseek-reasoner'));
    assert.equal(__testing.snapshotCount('s2'), 0);
  } finally {
    if (prevMode === undefined) delete process.env.PI_RESPONSES_REASONING_MODE;
    else process.env.PI_RESPONSES_REASONING_MODE = prevMode;
    __testing.clearSnapshots();
  }
});

test('只订阅 Pi 扩展事件表里存在的事件', () => {
  const handlers = {};
  compatExt({ on(name, fn) { (handlers[name] ??= []).push(fn); } });
  // 取自 Pi 1.9.1 dist/core/extensions/types.d.ts 的 on(event, …) 重载；Pi 没有 session_switch，
  // 会话切换由旧会话的 session_shutdown 与新会话的 session_start 表示。
  const piEvents = ['context', 'before_provider_request', 'agent_end', 'session_shutdown'];
  for (const name of Object.keys(handlers)) assert(piEvents.includes(name), `订阅了 Pi 不发出的事件：${name}`);
  assert(handlers.session_shutdown, '应通过 session_shutdown 在会话切换时释放快照');
});

test('content 模式与 verbatim 模式保持既有补回语义，损坏签名时 minimal 回退明文', async () => {
  __testing.clearSnapshots();
  const prevMode = process.env.PI_RESPONSES_REASONING_MODE;
  try {
    const h = mount();
    const sig = JSON.stringify({ id: 'rs_cv', type: 'reasoning', encrypted_content: 'ENC_DATA' });

    // content 模式：回传明文 reasoning_text，且不常驻 encrypted_content
    process.env.PI_RESPONSES_REASONING_MODE = 'content';
    await h.emit('context', { messages: [makeAssistantMessage('c', 'deepseek-v4', '中文推理', sig)] }, makeCtx('sc', 'deepseek-v4'));
    assert(!JSON.stringify(__testing.peekSnapshots('sc')).includes('ENC_DATA'), 'content 模式不应常驻 encrypted_content');
    const pContent = { model: 'deepseek-v4', input: [{ type: 'function_call', call_id: 'call_c' }] };
    await h.emit('before_provider_request', { payload: pContent }, makeCtx('sc', 'deepseek-v4'));
    assert.deepEqual(pContent.input[0], {
      type: 'reasoning',
      status: 'completed',
      id: 'rs_cv',
      content: [{ type: 'reasoning_text', text: '中文推理' }],
    });

    // verbatim 模式：原样保留签名对象字段
    process.env.PI_RESPONSES_REASONING_MODE = 'verbatim';
    await h.emit('context', { messages: [makeAssistantMessage('v', 'deepseek-v4', '中文推理', sig)] }, makeCtx('sv', 'deepseek-v4'));
    const pVerbatim = { model: 'deepseek-v4', input: [{ type: 'function_call', call_id: 'call_v' }] };
    await h.emit('before_provider_request', { payload: pVerbatim }, makeCtx('sv', 'deepseek-v4'));
    assert.deepEqual(pVerbatim.input[0], {
      id: 'rs_cv',
      type: 'reasoning',
      encrypted_content: 'ENC_DATA',
      status: 'completed',
    });

    // 损坏签名在 minimal 模式下回退明文
    delete process.env.PI_RESPONSES_REASONING_MODE;
    await h.emit('context', { messages: [makeAssistantMessage('b', 'deepseek-v4', '兜底明文', '{bad-json')] }, makeCtx('sb', 'deepseek-v4'));
    const pBroken = { model: 'deepseek-v4', input: [{ type: 'function_call', call_id: 'call_b' }] };
    await h.emit('before_provider_request', { payload: pBroken }, makeCtx('sb', 'deepseek-v4'));
    assert.deepEqual(pBroken.input[0], {
      type: 'reasoning',
      status: 'completed',
      content: [{ type: 'reasoning_text', text: '兜底明文' }],
    });
  } finally {
    if (prevMode === undefined) delete process.env.PI_RESPONSES_REASONING_MODE;
    else process.env.PI_RESPONSES_REASONING_MODE = prevMode;
    __testing.clearSnapshots();
  }
});
