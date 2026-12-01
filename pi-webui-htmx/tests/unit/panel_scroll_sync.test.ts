import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Workspace } from '@/modules/workspace';
import { mountScroll } from '@/modules/scroll';
import { LiveView } from '@/modules/stream';
import { Workbench } from '@/modules/workbench';
import type { BridgeClient } from '@/modules/bridge';
import { clearToasts } from '@/modules/toast';

function loadShell(): void {
  const html = readFileSync(resolve(__dirname, '../../src/templates/shell.html'), 'utf8')
    .replace(/\{\{[^}]*\}\}/g, '');
  document.documentElement.innerHTML = html;
}

describe('工作区面板、滚动、实时归组与会话切换同步', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    localStorage.clear();
    clearToasts();
    document.body.replaceChildren();
  });

  it('首次打开工作区面板会展示当前选中的「变更」Tab 并拉取 git 状态，关闭预览后隐藏预览 Tab 并切回变更', async () => {
    loadShell();
    const trigger = vi.fn();
    (window as unknown as { htmx: unknown }).htmx = { ajax: vi.fn().mockResolvedValue(undefined), trigger };
    vi.stubGlobal('fetch', vi.fn((url: string) => Promise.resolve(String(url).includes('ui/file-image')
      ? new Response('', { status: 404 })
      : new Response('# 文档标题\n正文'))));
    const bridge = Object.assign(new EventTarget(), { request: vi.fn().mockResolvedValue({ roots: ['/repo'] }) });
    const ws = new Workspace(bridge as unknown as BridgeClient, vi.fn());
    ws.setCwd('/repo');
    trigger.mockClear();

    await ws.open();
    expect(document.getElementById('panel-git')!.hidden).toBe(false);
    expect(trigger).toHaveBeenCalledWith(document.body, 'git-status-refresh');

    // 打开一个 Markdown 文件，确认预览 DOM 不包在 <pre> 中
    document.getElementById('file-list')!.innerHTML = '<button class="file-item" data-file-path="/repo/README.md" data-directory="false">README.md</button>';
    document.querySelector<HTMLElement>('[data-file-path]')!.click();
    await vi.waitFor(() => expect(document.querySelector('#panel-preview .markdown')).toBeTruthy(), { interval: 1 });
    expect(document.querySelector('#panel-preview .markdown')!.closest('pre')).toBeNull();
    expect(document.getElementById('tab-preview')!.hidden).toBe(false);

    // 点击关闭预览：预览 Tab 隐藏，自动切回「变更」面板，内容被清理
    document.querySelector<HTMLElement>('[data-action="file-close"]')!.click();
    expect(document.getElementById('panel-preview')!.hidden).toBe(true);
    expect(document.getElementById('tab-preview')!.hidden).toBe(true);
    expect(document.getElementById('panel-preview')!.querySelector('.markdown')).toBeNull();
    expect(document.getElementById('panel-git')!.hidden).toBe(false);
    expect(document.getElementById('tab-git')!.getAttribute('aria-selected')).toBe('true');
    ws.dispose();
  });

  it('侧栏文件区折叠时，分隔条键盘方向键不改写保存的比例', () => {
    loadShell();
    (window as unknown as { htmx: unknown }).htmx = { ajax: vi.fn(), trigger: vi.fn() };
    localStorage.setItem('pi-ui:sidebar-files-collapsed', '1');
    localStorage.setItem('pi-ui:sidebar-files-ratio', '0.45');
    const bridge = Object.assign(new EventTarget(), { request: vi.fn().mockResolvedValue({ roots: [] }) });
    const ws = new Workspace(bridge as unknown as BridgeClient, vi.fn());
    const splitter = document.querySelector<HTMLElement>('.sidebar-splitter')!;
    splitter.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
    expect(localStorage.getItem('pi-ui:sidebar-files-ratio')).toBe('0.45');
    ws.dispose();
  });

  it('beforeSwap 被后置监听器拒绝（如 204）后，afterRequest 清理 pending，不卡死 ResizeObserver 自动滚底', () => {
    document.body.innerHTML = '<button id="jump-latest"></button><div id="chat-scroll"><div id="turns"></div><div id="live"></div></div>';
    const scroller = document.getElementById('chat-scroll')!;
    const turns = document.getElementById('turns')!;
    let height = 600;
    let top = 100;
    Object.defineProperty(scroller, 'scrollHeight', { get: () => height, configurable: true });
    Object.defineProperty(scroller, 'clientHeight', { value: 500, configurable: true });
    Object.defineProperty(scroller, 'scrollTop', { get: () => top, set: (v: number) => { top = v; }, configurable: true });

    let roCallback: (() => void) | undefined;
    vi.stubGlobal('ResizeObserver', class {
      constructor(cb: () => void) { roCallback = cb; }
      observe() {}
      disconnect() {}
    });
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { cb(0); return 1; });
    vi.stubGlobal('cancelAnimationFrame', () => {});

    const scroll = mountScroll();
    // 模拟 workbench 在 mountScroll 之后注册的 beforeSwap 将 shouldSwap 置为 false（如 204）
    const rejectLater = (ev: Event) => { (ev as CustomEvent).detail.shouldSwap = false; };
    document.addEventListener('htmx:beforeSwap', rejectLater);

    document.dispatchEvent(new CustomEvent('htmx:beforeSwap', {
      detail: { target: turns, xhr: { status: 204, getResponseHeader: () => null }, shouldSwap: true },
    }));
    // htmx 跳过 afterSwap，只派发 afterRequest
    document.dispatchEvent(new CustomEvent('htmx:afterRequest', { detail: { target: turns } }));
    document.removeEventListener('htmx:beforeSwap', rejectLater);

    // 流式增高触发 ResizeObserver，必须自动滚底
    height = 1200;
    roCallback?.();
    expect(top).toBe(1200);
    scroll.dispose();
  });

  it('并行工具已归组后被其它工具打断，先前的工具失败仍会更新所属聚合组标题与失败状态', () => {
    document.body.innerHTML = '<div id="live"><div id="live-user"></div><div id="live-flow"></div><p id="live-pending"></p></div>';
    const live = new LiveView(document.getElementById('live')!);
    live.begin('go');
    live.event({ type: 'tool_execution_start', toolCallId: 'c1', toolName: 'bash', args: { command: 'a' } });
    live.event({ type: 'tool_execution_start', toolCallId: 'c2', toolName: 'bash', args: { command: 'b' } });
    live.event({ type: 'tool_execution_start', toolCallId: 'c3', toolName: 'bash', args: { command: 'c' } });
    // 不同工具打断 this.run
    live.event({ type: 'tool_execution_start', toolCallId: 'c4', toolName: 'read', args: { path: 'x' } });
    // 此时 c2 失败
    live.event({ type: 'tool_execution_end', toolCallId: 'c2', isError: true, result: { content: 'boom' } });

    const group = document.querySelector<HTMLElement>('.tool-group')!;
    expect(group.dataset.ok).toBe('false');
    expect(group.querySelector('.tool-group-failed')!.textContent).toContain('1 个失败');
    live.dispose();
  });

  it('切换会话清空用量、上下文占比、本地标题输入并关闭旧会话的顶栏面板；无思考等级时按键不错误解禁下拉', async () => {
    loadShell();
    const ajax = vi.fn().mockResolvedValue(undefined);
    const trigger = vi.fn();
    (window as unknown as { htmx: unknown }).htmx = { ajax, trigger };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({
      version: 1,
      methods: ['session.start', 'session.prompt', 'session.subscribe', 'session.unsubscribe', 'session.state', 'session.thinking_levels', 'worker.list', 'files.roots'],
      limits: {},
    }), { status: 200 })));

    const app = new Workbench(() => {});
    vi.spyOn(app.bridge, 'connect').mockImplementation(() => {});
    vi.spyOn(app.bridge, 'request').mockResolvedValue([]);
    Object.defineProperty(app.bridge, 'connected', { get: () => true });
    app.start();

    document.getElementById('usage')!.textContent = '10 条消息 · $0.1234';
    const ctx = document.getElementById('context-usage')!;
    ctx.hidden = false;
    ctx.textContent = '45% · 90k / 200k';
    (document.getElementById('local-title') as HTMLInputElement).value = '旧会话标题';
    document.getElementById('panel-info')!.hidden = false;
    document.getElementById('panel-system')!.hidden = false;

    (app as unknown as { selectSession(id: string, cwd: string, title: string, push?: boolean): void })
      .selectSession('s-next', '/repo2', '新会话', false);

    expect(document.getElementById('usage')!.textContent).toBe('');
    expect(ctx.hidden).toBe(true);
    expect((document.getElementById('local-title') as HTMLInputElement).value).toBe('');
    expect(document.getElementById('panel-info')!.hidden).toBe(true);
    expect(document.getElementById('panel-system')!.hidden).toBe(true);

    // thinking-select 只有「自动」一项时，输入文字触发 updateControls 不得重新解禁它
    const thinking = document.getElementById('thinking-select') as HTMLSelectElement;
    thinking.replaceChildren(new Option('自动', ''));
    const prompt = document.getElementById('prompt') as HTMLTextAreaElement;
    prompt.value = 'hi';
    prompt.dispatchEvent(new Event('input', { bubbles: true }));
    expect(thinking.disabled).toBe(true);
    app.dispose();
  });

  it('异步读取图片附件期间切换会话不会把旧会话图片串进新会话', async () => {
    loadShell();
    (window as unknown as { htmx: unknown }).htmx = { ajax: vi.fn().mockResolvedValue(undefined), trigger: vi.fn() };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({
      version: 1,
      methods: ['session.start', 'session.prompt', 'session.subscribe', 'worker.list', 'files.roots'],
      limits: {},
    }), { status: 200 })));

    const app = new Workbench(() => {});
    vi.spyOn(app.bridge, 'connect').mockImplementation(() => {});
    vi.spyOn(app.bridge, 'request').mockResolvedValue([]);
    app.start();

    const file = new File([new Uint8Array([1, 2, 3])], 'a.png', { type: 'image/png' });
    const pending = (app as unknown as { attach(files: File[]): Promise<void> }).attach([file]);
    // 在 FileReader 异步读取完成前立即切换会话
    (app as unknown as { selectSession(id: string, cwd: string, title: string, push?: boolean): void })
      .selectSession('s-other', '/other', '其他', false);
    await pending;

    expect(document.querySelectorAll('#attachments .attachment')).toHaveLength(0);
    app.dispose();
  });

  it('历史请求合流时保留新的 leafId 而不是丢失回默认分支', async () => {
    loadShell();
    let releaseFirst!: () => void;
    const ajax = vi.fn()
      .mockImplementationOnce(() => new Promise<void>((r) => { releaseFirst = r; }))
      .mockResolvedValue(undefined);
    (window as unknown as { htmx: unknown }).htmx = { ajax, trigger: vi.fn() };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({
      version: 1,
      methods: ['session.start', 'session.prompt', 'session.subscribe', 'worker.list'],
      limits: {},
    }), { status: 200 })));

    const app = new Workbench(() => {});
    vi.spyOn(app.bridge, 'connect').mockImplementation(() => {});
    app.start();
    (app as unknown as { sessionId: string; diskSession: boolean }).sessionId = 's1';
    (app as unknown as { sessionId: string; diskSession: boolean }).diskSession = true;

    const first = (app as unknown as { refreshHistory(leafId?: string): Promise<void> }).refreshHistory('');
    // 第一次请求在飞时，请求切换到指定 leafId
    await (app as unknown as { refreshHistory(leafId?: string): Promise<void> }).refreshHistory('leaf-42');
    releaseFirst();
    await first;
    await vi.waitFor(() => expect(ajax).toHaveBeenCalledTimes(2), { interval: 1 });
    expect(String(ajax.mock.calls[1]?.[1])).toContain('leafId=leaf-42');
    app.dispose();
  });
});
