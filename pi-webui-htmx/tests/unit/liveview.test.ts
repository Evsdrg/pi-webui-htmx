import { afterEach, describe, expect, it, vi } from 'vitest';
import { LiveView } from '@/modules/stream';

// 实时正文的 markdown 渲染：真实模块会加载 marked+dompurify，测试里替换成
// 一个可预测的极简变换（只处理 **粗体**），断言的是「流式文本经过渲染器」
// 这条链路与节流语义，而不是 marked 的行为。
vi.mock('@/modules/markdown', () => ({
  safeMarkdown: async (source: string) => `<p>${source.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')}</p>`,
}));

// 实时时间线的 DOM：用户气泡 + 时间线容器 + 等待提示。
// 工作段（details.live-group）与正文段（.streaming-text）由 LiveView 交替创建。
function mount(): HTMLElement {
  const root = document.createElement('div');
  root.innerHTML = '<div id=live hidden><div id=live-user hidden></div><div id=live-flow></div><p id=live-pending hidden></p></div>';
  document.body.append(root);
  return root;
}

// stubSyncRaf 让每帧同步执行，正文段立即可断言。
function stubSyncRaf(): void {
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { callback(0); return 1; });
  vi.stubGlobal('cancelAnimationFrame', () => {});
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

describe('实时思考增量', () => {
  // U21：旧实现每个 delta 都「读整段 textContent + 拼 + 写回」，
  // 最多 40K 字符被反复复制。改为增量追加文本节点。
  it('增量追加文本节点，不做整段重写', () => {
    const root = mount();
    const view = new LiveView(root);
    view.begin();
    view.event({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: '甲' } });
    const el = root.querySelector('.live-think')!;
    const appendSpy = vi.spyOn(el, 'append');
    const setter = vi.spyOn(el, 'textContent', 'set');

    view.event({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: '乙' } });

    expect(appendSpy).toHaveBeenCalledTimes(1);
    // 关键：不得再整段写回 textContent。
    expect(setter).not.toHaveBeenCalled();
    expect(el.textContent).toBe('甲乙');
    root.remove();
  });

  // 2026-10-18 用户截图：一条只有竖线、没有文字的空块。
  // 模型偶尔只发换行/空格的 thinking_delta；这类增量不该建出思考块，
  // 否则 .live-think 非空（躲过 :empty）却只有空白，左侧竖线就成了一条空线。
  it('纯空白思考增量不建空块', () => {
    const root = mount();
    const view = new LiveView(root);
    view.begin();
    view.event({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: '\n\n  ' } });
    expect(root.querySelector('.live-think')).toBeNull();
    // 先来空白、再来真内容：仍能正常建块并只含真内容。
    view.event({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: '正文' } });
    const el = root.querySelector('.live-think');
    expect(el?.textContent).toBe('正文');
    root.remove();
  });

  it('持续输出时思考全文不超过原有上限', () => {
    const root = mount();
    const view = new LiveView(root);
    view.begin();
    const big = 'x'.repeat(1000);
    for (let i = 0; i < 60; i++) view.event({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: big } });
    const el = root.querySelector('.live-think')!;
    expect((el.textContent ?? '').length).toBe(40_000);
    root.remove();
  });

  it('begin 之后重新计数', () => {
    const root = mount();
    const view = new LiveView(root);
    view.begin();
    view.event({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: 'y'.repeat(1000) } });
    view.begin();
    view.event({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: 'z' } });
    const el = root.querySelector('.live-think')!;
    expect(el.textContent).toBe('z');
    root.remove();
  });
});

describe('实时预览截断与续写', () => {
  function setup() {
    vi.useFakeTimers();
    const root = mount().querySelector<HTMLElement>('#live')!;
    const view = new LiveView(root);
    view.begin('任务');
    const send = (type: 'text_delta' | 'thinking_delta', delta: string) => {
      view.event({ type: 'message_update', assistantMessageEvent: { type, delta } });
    };
    const contents = (selector: string) => [...root.querySelectorAll(selector)].map(el => el.textContent ?? '');
    return { root, view, send, contents };
  }

  it('同帧正文越过上限后仍保留最新增量，缓冲在下一段思考前落下', () => {
    const { root, send, contents } = setup();
    for (let i = 0; i < 5; i++) send('text_delta', 'x'.repeat(50_000));
    send('text_delta', '正文末尾');
    send('thinking_delta', '后续思考');
    const body = contents('.streaming-text').join('');
    expect(body.slice(-4)).toBe('正文末尾');
    expect(body.length).toBeLessThanOrEqual(200_000);
    expect(root.textContent).toContain('上限');
    expect(contents('.live-think')).toEqual(['后续思考']);
  });

  it('思考已渲染到上限后，同长度的窗口仍跟随最新内容', async () => {
    const { send, contents } = setup();
    send('thinking_delta', 'x'.repeat(40_000));
    await vi.advanceTimersByTimeAsync(350);
    for (const tail of ['第一次', '第二次']) {
      send('thinking_delta', tail);
      await vi.advanceTimersByTimeAsync(350);
      const body = contents('.live-think').join('');
      expect(body.slice(-3)).toBe(tail);
      expect(body.length).toBeLessThanOrEqual(40_000);
    }
  });

  it('持续越过思考上限时，同一帧的小增量不会反复重写整块', () => {
    const { root, send } = setup();
    send('thinking_delta', 'x'.repeat(40_000));
    const pre = root.querySelector('.live-think')!;
    const setter = vi.spyOn(pre, 'textContent', 'set');
    for (let i = 0; i < 100; i++) send('thinking_delta', `第${i}步`);
    vi.advanceTimersByTime(20);
    expect(pre.textContent?.endsWith('第99步')).toBe(true);
    expect(setter.mock.calls.length).toBeLessThanOrEqual(1);
    expect(root.textContent?.match(/预览已达上限/g)).toHaveLength(1);
  });

  it('首个思考增量就超限时立即显示尾部，不从半个字符开始', () => {
    const { send, contents } = setup();
    send('thinking_delta', '𠮷' + '新'.repeat(39_999));
    const thought = contents('.live-think')[0];
    expect(thought?.length).toBe(39_999);
    expect(thought?.[0]).toBe('新');
  });

  it('同一轮的下一条消息能在工具调用后继续显示思考和正文，不建空思考块', () => {
    const { view, send, contents } = setup();
    send('thinking_delta', 'x'.repeat(40_001));
    send('text_delta', 'y'.repeat(200_001));
    view.event({ type: 'message_end' });
    view.event({ type: 'tool_execution_start', toolName: 'read', toolCallId: 'r' });
    view.event({ type: 'tool_execution_end', toolCallId: 'r', result: { content: '结果' } });
    view.event({ type: 'message_start', message: { role: 'assistant' } });
    send('thinking_delta', '继续思考');
    send('text_delta', '继续回答');
    vi.advanceTimersByTime(20);
    expect(contents('.live-think').at(-1)).toBe('继续思考');
    expect(contents('.streaming-text').at(-1)).toBe('继续回答');
    expect(contents('.live-think')).not.toContain('');
    expect(contents('.tool-output')).toEqual(['结果']);
  });

  it('工作段内两次思考之间的正文即使未到下一帧也必须分段', () => {
    const { root, send } = setup();
    send('thinking_delta', '甲');
    send('text_delta', '乙');
    send('thinking_delta', '丙');
    vi.advanceTimersByTime(20);
    expect([...root.querySelectorAll('.live-think, .streaming-text')].map(el => el.textContent)).toEqual(['甲', '乙', '丙']);
  });

  it('消息切换不把新思考写进旧块，也不丢掉节流窗口内的末尾增量', async () => {
    const { view, send, contents } = setup();
    send('thinking_delta', '甲');
    await vi.advanceTimersByTimeAsync(350);
    send('thinking_delta', '乙');
    view.event({ type: 'message_end' });
    view.event({ type: 'message_start' });
    send('thinking_delta', '丙');
    await vi.advanceTimersByTimeAsync(350);
    expect(contents('.live-think')).toEqual(['甲乙', '丙']);
  });

  it('连续多条大消息共用两类上限，不逐条重置预算或累积空工作段', () => {
    const { root, view, send, contents } = setup();
    for (let i = 0; i < 20; i++) {
      view.event({ type: 'message_start' });
      send('thinking_delta', 'a'.repeat(15_000) + `思考${i}`);
      send('text_delta', 'b'.repeat(60_000) + `正文${i}`);
    }
    vi.advanceTimersByTime(20);
    const thoughts = contents('.live-think').join('');
    const texts = contents('.streaming-text').join('');
    expect(thoughts.slice(-4)).toBe('思考19');
    expect(texts.slice(-4)).toBe('正文19');
    expect(thoughts.length).toBeLessThanOrEqual(40_000);
    expect(texts.length).toBeLessThanOrEqual(200_000);
    expect(root.querySelectorAll('.live-group').length).toBe(contents('.live-think').length);
  });

  it('重同步清理丢弃旧缓冲，未收到新的 begin 也能继续显示思考与正文', async () => {
    const { root, view, send, contents } = setup();
    send('thinking_delta', 'x'.repeat(40_001));
    send('text_delta', 'y'.repeat(200_001));
    view.clear();
    expect(root.hidden).toBe(true);
    view.event({ type: 'message_start', message: { role: 'assistant' } });
    send('thinking_delta', '新思考');
    expect(root.hidden).toBe(false);
    expect(root.querySelector<HTMLDetailsElement>('.live-group')?.open).toBe(true);
    send('text_delta', '新正文');
    await vi.advanceTimersByTimeAsync(1600);
    expect(contents('.live-think')).toEqual(['新思考']);
    expect(contents('.streaming-text')).toEqual(['新正文']);
    expect(root.textContent).not.toContain('上限');
  });

  it('首次接入运行中的会话，未经过 begin 直接收到正文也能显示', () => {
    stubSyncRaf();
    const root = mount().querySelector<HTMLElement>('#live')!;
    const view = new LiveView(root);
    view.event({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '接续正文' } });
    expect(root.hidden).toBe(false);
    expect(root.querySelector('.streaming-text')?.textContent).toBe('接续正文');
    view.dispose();
  });
});

describe('实时思考的 markdown 渲染', () => {
  // 思考内容含大量 markdown（行内代码/列表/加粗）。运行期间若只有纯文本，
  // 用户看到的是原始语法；这里锁「思考块也走同一条渲染管线」。
  it('思考内容按 markdown 渲染，且保留流式增量', async () => {
    const root = mount();
    const view = new LiveView(root);
    view.begin();
    view.event({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: '先看 `main.go`，**重点**在这' } });
    const el = root.querySelector<HTMLElement>('.live-think')!;
    // 增量到达后应是渲染过的富文本（测试桩只处理加粗）。
    await vi.waitFor(() => expect(el.querySelector('strong')?.textContent).toBe('重点'));
    // 再来的增量仍要出现在同一块里（不新建块、不丢内容）。
    view.event({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: '，**继续**' } });
    await vi.waitFor(() => expect(el.textContent).toContain('继续'));
    expect(root.querySelectorAll('.live-think').length).toBe(1);
    root.remove();
  });
});

describe('实时思考块的标题', () => {
  // 实时层的思考正文此前只有一条左导线，没有标题行——和工作段标题
  // （「思考中… · N 次工具调用」）不是一回事，用户看到的是「丢标题」。
  // 历史层每块都有「思考 · 持续了 N 秒」，两侧应当同构。
  it('思考块带自己的标题行，且与正文同属一块', () => {
    const root = mount();
    const view = new LiveView(root);
    view.begin();
    view.event({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: '第一步：先看目录' } });
    const block = root.querySelector('.live-think')?.closest('details.thinking-block') ?? null;
    expect(block).not.toBeNull();
    expect(block?.querySelector('summary')?.textContent).toContain('思考');
    // 标题必须和历史侧同构：灯泡图标 + 「思考」文案，而不只是一个词。
    // 2026-10-18 截图：实时层只剩「思考」两个字，图标的空位与「思考」标签都丢了。
    expect(block?.querySelector('summary .thinking-icon')).not.toBeNull();
    expect(block?.querySelector('summary .thinking-preview')?.textContent).toBe('思考');
    // 后续增量仍落在同一标题下的正文里。
    view.event({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: '，再看文件' } });
    expect(root.querySelectorAll('details.thinking-block').length).toBe(1);
    expect(root.querySelector('.live-think')?.textContent).toContain('再看文件');
    root.remove();
  });

  it('相邻工具调用之间出现新思考时另起一块并带新标题', () => {
    const root = mount();
    const view = new LiveView(root);
    view.begin();
    view.event({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: '甲' } });
    view.event({ type: 'tool_execution_start', toolName: 'bash', toolCallId: 'c1', args: { command: 'ls' } });
    view.event({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: '乙' } });
    const blocks = root.querySelectorAll('details.thinking-block');
    expect(blocks.length).toBe(2);
    expect([...blocks].every(b => b.querySelector('summary')?.textContent?.includes('思考'))).toBe(true);
    root.remove();
  });
});

describe('实时过程摘要与时间线', () => {
  it('工作段运行中展开，仍显示当前动作，思考预览每 1500ms 尾沿更新', () => {
    vi.useFakeTimers();
    const root = mount();
    const view = new LiveView(root);
    view.begin('调查项目');
    view.event({ type: 'message_start' });
    view.event({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: '先检查目录' } });
    const group = root.querySelector<HTMLDetailsElement>('.live-group')!;
    const status = group.querySelector('.live-status')!;
    const preview = group.querySelector('.live-preview')!;
    // 运行中默认展开：工具/思考在回合进行时直接可见（ZCode 的「运行中摊开」）。
    expect(group.open).toBe(true);
    expect(status.textContent).toContain('思考中');
    expect(preview.textContent).toContain('先检查目录');
    view.event({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: '，再读取配置' } });
    expect(preview.textContent).not.toContain('再读取配置');
    vi.advanceTimersByTime(1499);
    expect(preview.textContent).not.toContain('再读取配置');
    vi.advanceTimersByTime(1);
    expect(preview.textContent).toContain('再读取配置');
    view.event({ type: 'tool_execution_start', toolName: 'read' });
    expect(status.textContent).toContain('read');
    expect(root.querySelector('.live-tool')?.textContent).toContain('read');
    root.remove();
  });

  it('实时工具行显示命令与文件路径，长命令截断', () => {
    const root = mount();
    const view = new LiveView(root);
    view.begin();
    view.event({ type: 'tool_execution_start', toolName: 'bash', toolCallId: 'c1', args: { command: 'curl -fsSL https://example.test/install.sh | sh' } });
    expect(root.querySelector('.live-tool')?.textContent).toContain('bash');
    // 运行期间必须能看到 bash 在跑什么（此前对 bash 一律返回空预览）。
    expect(root.querySelector('.live-tool')?.textContent).toContain('curl -fsSL https://example.test/install.sh');
    const long = 'x'.repeat(300);
    view.event({ type: 'tool_execution_start', toolName: 'bash', toolCallId: 'c2', args: { command: long + ' --tail' } });
    const rows = root.querySelectorAll('.live-tool');
    const preview = rows[1]?.querySelector('.tool-preview')?.textContent ?? '';
    expect(preview.length).toBeLessThanOrEqual(121); // 120 + 省略号
    expect(preview.endsWith('…')).toBe(true);
    // 多行命令只取第一行进预览。
    view.event({ type: 'tool_execution_start', toolName: 'bash', toolCallId: 'c3', args: { command: 'cd /tmp\nrm -rf nothing' } });
    expect(root.querySelectorAll('.live-tool')[2]?.querySelector('.tool-preview')?.textContent).toBe('cd /tmp');
    view.event({ type: 'tool_execution_start', toolName: 'read', toolCallId: 'c4', args: { path: '/workspace/src/main.go' } });
    expect(root.querySelectorAll('.live-tool')[3]?.textContent).toContain('/workspace/src/main.go');
    root.remove();
  });

  it('bash 输出随 partialResult 流式显示，按 toolCallId 归属到对应行', () => {
    stubSyncRaf();
    const root = mount();
    const view = new LiveView(root);
    view.begin();
    view.event({ type: 'tool_execution_start', toolName: 'bash', toolCallId: 'a', args: { command: 'ls' } });
    view.event({ type: 'tool_execution_start', toolName: 'bash', toolCallId: 'b', args: { command: 'pwd' } });
    view.event({ type: 'tool_execution_update', toolCallId: 'a', partialResult: { content: [{ type: 'text', text: '第一行\n' }] } });
    view.event({ type: 'tool_execution_update', toolCallId: 'a', partialResult: { content: [{ type: 'text', text: '第一行\n第二行' }] } });
    view.event({ type: 'tool_execution_update', toolCallId: 'b', partialResult: { content: [{ type: 'text', text: '/workspace' }] } });
    const rows = root.querySelectorAll('.live-tool');
    // partialResult 是累积输出：直接整体替换，不逐块追加（追加会重复）。
    expect(rows[0]?.querySelector('.tool-output')?.textContent).toBe('第一行\n第二行');
    expect(rows[1]?.querySelector('.tool-output')?.textContent).toBe('/workspace');
    // 输出不覆盖调用本身：命令仍在自己的块里（历史侧同一结构）。
    expect(rows[0]?.querySelector('.tool-command')?.textContent).toBe('ls');
    expect(rows[1]?.querySelector('.tool-command')?.textContent).toBe('pwd');
    root.remove();
  });

  it('tool_execution_end 收尾：结果文本、错误配色与状态', () => {
    stubSyncRaf();
    const root = mount();
    const view = new LiveView(root);
    view.begin();
    view.event({ type: 'tool_execution_start', toolName: 'bash', toolCallId: 'a', args: { command: 'make' } });
    view.event({ type: 'tool_execution_end', toolCallId: 'a', isError: true, result: { content: [{ type: 'text', text: 'make: *** [all] Error 2' }] } });
    const row = root.querySelector<HTMLElement>('.live-tool')!;
    expect(row.dataset.state).toBe('done');
    expect(row.dataset.ok).toBe('false');
    expect(row.querySelector('.tool-output')?.textContent).toBe('make: *** [all] Error 2');
    expect(row.querySelector('.tool-command')?.textContent).toBe('make');
    // 成功路径 data-ok=true（历史配色同一套选择器）。
    view.event({ type: 'tool_execution_start', toolName: 'bash', toolCallId: 'b', args: { command: 'true' } });
    view.event({ type: 'tool_execution_end', toolCallId: 'b', isError: false, result: { content: [{ type: 'text', text: '' }] } });
    expect(root.querySelectorAll<HTMLElement>('.live-tool')[1]?.dataset.ok).toBe('true');
    root.remove();
  });

  it('超长 bash 输出只保留尾部并标明省略', () => {
    stubSyncRaf();
    const root = mount();
    const view = new LiveView(root);
    view.begin();
    view.event({ type: 'tool_execution_start', toolName: 'bash', toolCallId: 'a', args: { command: 'cat big' } });
    const huge = 'A'.repeat(30_000) + 'TAIL';
    view.event({ type: 'tool_execution_update', toolCallId: 'a', partialResult: { content: [{ type: 'text', text: huge }] } });
    const body = root.querySelector('.tool-output')?.textContent ?? '';
    expect(body.length).toBeLessThan(25_000);
    expect(body).toContain('TAIL');
    expect(body).toContain('已省略');
    root.remove();
  });

  it('正文段落在工作段之间，而不是堆到末尾', () => {
    stubSyncRaf();
    const root = mount();
    const view = new LiveView(root);
    view.begin('任务');
    view.event({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: '先想' } });
    view.event({ type: 'tool_execution_start', toolName: 'read' });
    view.event({ type: 'message_start' });
    view.event({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '正文A' } });
    view.event({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '，继续' } });
    view.event({ type: 'tool_execution_start', toolName: 'edit' });
    const flow = root.querySelector('#live-flow')!;
    const groups = flow.querySelectorAll<HTMLElement>('.live-group');
    // 工作段进行中：活动信号只挂在最新一段，旧段不再扫光。
    expect(groups[0]!.hasAttribute('data-active')).toBe(false);
    expect(groups[1]!.hasAttribute('data-active')).toBe(true);
    view.event({ type: 'message_start' });
    view.event({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '正文B' } });

    const kinds = [...flow.children].map((node) => (node.tagName === 'DETAILS' ? 'work' : 'text'));
    expect(kinds).toEqual(['work', 'text', 'work', 'text']);
    const texts = [...flow.querySelectorAll('.streaming-text')].map((node) => node.textContent);
    expect(texts).toEqual(['正文A，继续', '正文B']);
    // 各工作段只含自己的工具：read 在第一段、edit 在第二段。
    expect(groups[0]!.textContent).toContain('read');
    expect(groups[0]!.textContent).not.toContain('edit');
    expect(groups[1]!.textContent).toContain('edit');
    // 正文开始流式后活动信号交给光标：最新的工作段也停止扫光。
    expect(groups[1]!.hasAttribute('data-active')).toBe(false);
    root.remove();
  });

  it('回合结算时收起运行中展开的工作段', () => {
    stubSyncRaf();
    const root = mount();
    const view = new LiveView(root);
    view.begin('任务');
    view.event({ type: 'tool_execution_start', toolName: 'read' });
    const group = root.querySelector<HTMLDetailsElement>('.live-group')!;
    expect(group.open).toBe(true);
    view.finish();
    // 结算：收起，避免与随后折叠的历史过程组之间闪高度差。
    expect(group.open).toBe(false);
    root.remove();
  });

  // 用户实报：流式期间正文显示为原始 markdown（`**粗体**`、表格语法），
  // 要等结算重读历史才正常。实时段必须也走 markdown 渲染（节流）。
  it('流式正文按节流渲染 markdown，未达节流间隔前保持纯文本', async () => {
    vi.useFakeTimers();
    stubSyncRaf();
    const root = mount();
    const view = new LiveView(root);
    view.begin('问题');
    view.event({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '**重点**' } });
    const seg = root.querySelector<HTMLElement>('.streaming-text')!;
    // 节流窗口内：纯文本撑着（还没到渲染时刻）。
    expect(seg.textContent).toBe('**重点**');
    await vi.advanceTimersByTimeAsync(349);
    expect(seg.querySelector('strong')).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    // 渲染后：markdown 生效，且不再含原始标记。
    expect(seg.querySelector('strong')?.textContent).toBe('重点');
    expect(seg.textContent).not.toContain('**');
    root.remove();
  });

  it('超长正文段不做实时渲染，保持纯文本', async () => {
    vi.useFakeTimers();
    stubSyncRaf();
    const root = mount();
    const view = new LiveView(root);
    view.begin('问题');
    const big = 'x'.repeat(61_000);
    view.event({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: big } });
    await vi.advanceTimersByTimeAsync(500);
    const seg = root.querySelector<HTMLElement>('.streaming-text')!;
    expect(seg.querySelector('p')).toBeNull();
    expect(seg.textContent?.length).toBe(big.length);
    root.remove();
  });

  it('开始处理前显示等待提示，第一段内容出现后隐藏', () => {
    const root = mount();
    const view = new LiveView(root);
    view.begin('问题');
    const pending = root.querySelector<HTMLElement>('#live-pending')!;
    expect(pending.hidden).toBe(false);
    expect(pending.textContent).toContain('正在处理');
    view.event({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '回复' } });
    expect(pending.hidden).toBe(true);
    root.remove();
  });

  it('纯空白与丢弃标记的正文段保持隐藏，出现真内容才显示', () => {
    stubSyncRaf();
    const root = mount();
    const view = new LiveView(root);
    view.begin('问题');
    view.event({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '\n\n' } });
    const seg = root.querySelector<HTMLElement>('.streaming-text')!;
    expect(seg.hidden).toBe(true);
    // 提供商把文本丢弃后的占位标记也不该显示成气泡。
    view.event({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '[dropped ]' } });
    expect(seg.hidden).toBe(true);
    expect(seg.textContent).not.toContain('[dropped');
    view.event({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '真内容' } });
    expect(seg.hidden).toBe(false);
    expect(seg.textContent).toBe('真内容');
    root.remove();
  });

  // 用户实报：AI 阶段小结并继续任务时，时间线上多出一条「空白用户消息」。
  // 路径是 settled 的 clear() 之后又来了一帧增量（排队消息续跑 / 重连补发）：
  // clear() 只清用户气泡的文字、没复位 hidden，增量把实时层重新显示时，
  // 一个空的用户气泡就露出来了。
  it('clear 之后新的增量不会露出空白用户气泡', () => {
    stubSyncRaf();
    const root = mount();
    const view = new LiveView(root);
    view.begin('消息');
    const user = root.querySelector<HTMLElement>('#live-user')!;
    expect(user.hidden).toBe(false);
    view.clear();
    // settled 清理后，新一轮的增量到来（没有经过 begin）。
    view.event({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '续跑' } });
    expect(user.hidden).toBe(true);
    expect(user.textContent).toBe('');
    // 新一轮的真实内容仍在。
    expect(root.querySelector('.streaming-text')?.textContent).toContain('续跑');
    root.remove();
  });

  it('刷新后直接恢复思考流不显示初始空用户气泡', () => {
    const root = mount();
    const view = new LiveView(root);
    const user = root.querySelector<HTMLElement>('#live-user')!;
    // 模板初始态下 parent hidden 会遮挡 user，但它本身却是可见态。
    // 中途刷新后没有 agent_start 重播，首条 thinking_delta 会直接显示 parent。
    expect(user.hidden).toBe(true);
    view.event({ type: 'message_start', message: { role: 'assistant', content: [] } });
    view.event({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: '刷新后的继续思考' } });
    expect(root.hidden).toBe(false);
    expect(user.hidden).toBe(true);
    expect(user.textContent).toBe('');
    expect(root.querySelector('.live-think')?.textContent).toBe('刷新后的继续思考');
    root.remove();
  });
});

// ---- 实时聚合：相邻同名工具在运行中就归组 ----
//
// 历史侧已按「相邻同名 ≥3」归组，但实时流此前逐行铺开：模型连续发
// bash ×46 时，运行期间用户看到的就是 46 个等高行。这里对齐历史侧
// 的判据与外观（同一套 .tool-group 结构），让运行中与结算后一致。
describe('实时工具聚合', () => {
  const startTool = (view: LiveView, name: string, callId: string, args: Record<string, unknown> = {}) => {
    view.event({ type: 'tool_execution_start', toolName: name, toolCallId: callId, args });
    view.event({ type: 'tool_execution_end', toolCallId: callId, result: { content: [{ type: 'text', text: 'ok' }] } });
  };

  it('连续三个同名工具归成一个组', () => {
    stubSyncRaf();
    const root = mount();
    const view = new LiveView(root);
    view.begin();
    startTool(view, 'bash', 'c1', { command: 'ls' });
    startTool(view, 'bash', 'c2', { command: 'pwd' });
    startTool(view, 'bash', 'c3', { command: 'id' });
    const groups = root.querySelectorAll('.tool-group');
    expect(groups.length).toBe(1);
    expect(groups[0]!.querySelector('.tool-name')!.textContent).toBe('bash ×3');
    // 组内保留三次调用
    expect(groups[0]!.querySelectorAll('.live-tool').length).toBe(3);
    // 外层不应再有裸工具行
    expect(root.querySelectorAll('#live-flow > .live-items > .live-tool').length).toBe(0);
  });

  it('两次同名不归组', () => {
    stubSyncRaf();
    const root = mount();
    const view = new LiveView(root);
    view.begin();
    startTool(view, 'bash', 'c1', { command: 'ls' });
    startTool(view, 'bash', 'c2', { command: 'pwd' });
    expect(root.querySelectorAll('.tool-group').length).toBe(0);
    expect(root.querySelectorAll('.live-tool').length).toBe(2);
  });

  it('不同工具打断连续序列', () => {
    stubSyncRaf();
    const root = mount();
    const view = new LiveView(root);
    view.begin();
    startTool(view, 'bash', 'c1', { command: 'ls' });
    startTool(view, 'bash', 'c2', { command: 'pwd' });
    startTool(view, 'read', 'c3', { path: '/a' });
    startTool(view, 'bash', 'c4', { command: 'id' });
    // 没有连续 3 次同名，整段都不归组
    expect(root.querySelectorAll('.tool-group').length).toBe(0);
    expect(root.querySelectorAll('.live-tool').length).toBe(4);
  });

  it('思考打断连续序列', () => {
    stubSyncRaf();
    const root = mount();
    const view = new LiveView(root);
    view.begin();
    startTool(view, 'bash', 'c1', { command: 'ls' });
    startTool(view, 'bash', 'c2', { command: 'pwd' });
    view.event({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: '再查一下' } });
    startTool(view, 'bash', 'c3', { command: 'id' });
    expect(root.querySelectorAll('.tool-group').length).toBe(0);
  });

  it('组内仍能按 toolCallId 收到流式输出与结束状态', () => {
    stubSyncRaf();
    const root = mount();
    const view = new LiveView(root);
    view.begin();
    // 先起三行让它们成组
    for (const id of ['c1', 'c2', 'c3']) {
      view.event({ type: 'tool_execution_start', toolName: 'bash', toolCallId: id, args: { command: 'ls ' + id } });
    }
    // 组已成立；后续输出必须落到组内那一行
    view.event({ type: 'tool_execution_update', toolCallId: 'c2', partialResult: { content: [{ type: 'text', text: 'streaming-out' }] } });
    const rows = root.querySelectorAll('.tool-group .live-tool');
    expect(rows.length).toBe(3);
    const row2 = Array.from(rows).find((r) => (r as HTMLElement).dataset.toolCallId === 'c2')!;
    expect(row2.querySelector('.tool-output')!.textContent).toContain('streaming-out');
    view.event({ type: 'tool_execution_end', toolCallId: 'c2', result: { content: [{ type: 'text', text: 'done' }] } });
    expect((row2 as HTMLElement).dataset.state).toBe('done');
  });

  it('组标题计入失败数', () => {
    stubSyncRaf();
    const root = mount();
    const view = new LiveView(root);
    view.begin();
    view.event({ type: 'tool_execution_start', toolName: 'bash', toolCallId: 'c1', args: { command: 'ls' } });
    view.event({ type: 'tool_execution_start', toolName: 'bash', toolCallId: 'c2', args: { command: 'pwd' } });
    view.event({ type: 'tool_execution_start', toolName: 'bash', toolCallId: 'c3', args: { command: 'id' } });
    view.event({ type: 'tool_execution_end', toolCallId: 'c2', isError: true, result: { content: [{ type: 'text', text: 'boom' }] } });
    const group = root.querySelector('.tool-group')!;
    expect(group.getAttribute('data-ok')).toBe('false');
    expect(group.querySelector('.tool-group-failed')!.textContent).toContain('1');
  });
});

// 跨回合复位：run 候选持有上一回合的行引用，clear 时必须一并清空。
// 否则下一回合的同名工具会往已移除的行里追加，标题计数越滚越大。
describe('实时聚合跨回合复位', () => {
  it('clear 之后同名工具重新从零计数', () => {
    stubSyncRaf();
    const root = mount();
    const view = new LiveView(root);
    const run = (ids: string[]) => {
      for (const id of ids) {
        view.event({ type: 'tool_execution_start', toolName: 'bash', toolCallId: id, args: { command: 'ls' } });
        view.event({ type: 'tool_execution_end', toolCallId: id, result: { content: [{ type: 'text', text: 'ok' }] } });
      }
    };
    view.begin();
    run(['a1', 'a2', 'a3']);
    expect(root.querySelectorAll('.tool-group').length).toBe(1);

    view.clear();
    view.begin();
    run(['b1', 'b2']);
    // 新回合只有 2 次同名：不该成组，也不该继承上一回合的计数。
    expect(root.querySelectorAll('.tool-group').length).toBe(0);
    expect(root.querySelectorAll('.live-tool').length).toBe(2);
  });
});
