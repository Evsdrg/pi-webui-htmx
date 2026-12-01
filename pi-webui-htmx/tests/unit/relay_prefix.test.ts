import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Workbench } from '@/modules/workbench';
import { Workspace } from '@/modules/workspace';
import { clearToasts } from '@/modules/toast';

function loadShell(baseHref = 'http://localhost:3000/'): void {
  const html = readFileSync(resolve(__dirname, '../../src/templates/shell.html'), 'utf8')
    .replace(/\{\{[^}]*\}\}/g, '');
  document.documentElement.innerHTML = html;
  const base = document.querySelector('base') ?? document.head.appendChild(document.createElement('base'));
  base.href = baseHref;
}

describe('Relay 设备前缀与活 FileList 上传回归', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    clearToasts();
    history.replaceState(null, '', '/');
    document.head.replaceChildren();
    document.body.replaceChildren();
  });

  it('在 /d/{id}/ 前缀下历史片段能通过 beforeSwap/afterSwap 校验，新建会话不破坏地址前缀', async () => {
    loadShell('http://localhost:3000/d/dev-1/');
    history.replaceState(null, '', '/d/dev-1/');
    const ajax = vi.fn().mockResolvedValue(undefined);
    const trigger = vi.fn();
    (window as unknown as { htmx: unknown }).htmx = { ajax, trigger };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({
      version: 1,
      methods: ['session.start', 'session.prompt', 'session.subscribe', 'session.state', 'session.set_auto_compaction', 'session.set_auto_retry', 'session.stats', 'session.thinking_levels', 'worker.list', 'session.ext_status', 'session.pending_dialogs', 'files.roots'],
      limits: { wsRequestBytes: 97 * 1024 * 1024 },
    }), { status: 200 })));

    const app = new Workbench(() => {});
    vi.spyOn(app.bridge, 'connect').mockImplementation(() => {});
    vi.spyOn(app.bridge, 'request').mockImplementation(async (method) => {
      if (method === 'session.start') return { sessionId: 's-new', cwd: '/repo', epoch: 'e1' };
      if (method === 'session.subscribe') return { epoch: 'e1', seq: 0 };
      if (method === 'session.state') return { sessionId: 's-new', isStreaming: false, isCompacting: false, model: { provider: 'p', id: 'm', name: 'M' } };
      if (method === 'session.thinking_levels') return [];
      if (method === 'worker.list') return [];
      if (method === 'session.ext_status') return { statuses: {} };
      if (method === 'session.pending_dialogs') return { ids: [] };
      return {};
    });
    Object.defineProperty(app.bridge, 'connected', { get: () => true });
    app.start();
    await vi.waitFor(() => expect(trigger).toHaveBeenCalledWith(document.body, 'models-refresh'), { interval: 1 });

    // 先手动写入 cwd 与消息并触发发送，验证 ensureWorker 保留 /d/dev-1/ 前缀
    (app as unknown as { cwd: string }).cwd = '/repo';
    (document.getElementById('prompt') as HTMLTextAreaElement).value = 'hello';
    document.getElementById('composer')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(location.search).toBe('?session=s-new'), { interval: 1 });
    expect(location.pathname).toBe('/d/dev-1/');

    // 模拟在 /d/dev-1/ 下刷新历史并触发 beforeSwap 与 afterSwap
    (app as unknown as { diskSession: boolean }).diskSession = true;
    await (app as unknown as { refreshHistory(): Promise<void> }).refreshHistory();
    const turns = document.getElementById('turns')!;
    const beforeDetail = {
      target: turns,
      xhr: { responseURL: 'http://localhost:3000/d/dev-1/ui/sessions/s-new/history', status: 200, getResponseHeader: () => null },
      shouldSwap: true,
    };
    document.dispatchEvent(new CustomEvent('htmx:beforeSwap', { detail: beforeDetail }));
    expect(beforeDetail.shouldSwap).toBe(true);

    turns.innerHTML = '<span hidden data-history-model-provider="p" data-history-model-id="m-hist"></span>';
    document.dispatchEvent(new CustomEvent('htmx:afterSwap', {
      detail: { target: turns, xhr: { responseURL: 'http://localhost:3000/d/dev-1/ui/sessions/s-new/history', status: 200 } },
    }));
    expect((app as unknown as { historicalModel?: { id: string } }).historicalModel?.id).toBe('m-hist');
    app.dispose();
  });

  it('侧栏文件上传在 input.value 清空前快照活 FileList，真实浏览器下不会丢文件', async () => {
    loadShell();
    (window as unknown as { htmx: unknown }).htmx = { ajax: vi.fn(), trigger: vi.fn() };
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true, path: '/repo/demo.txt', size: 2 }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const bridge = { addEventListener: vi.fn(), request: vi.fn().mockResolvedValue({ roots: ['/repo'] }) } as unknown as import('@/modules/bridge').BridgeClient;
    const ws = new Workspace(bridge, () => {});
    ws.setCwd('/repo');

    const input = document.getElementById('upload-input') as HTMLInputElement;
    // 模拟真实浏览器的活 FileList：input.value = '' 会同步清空 files 内容
    const backing = [new File(['hi'], 'demo.txt', { type: 'text/plain' })];
    const liveList = {
      get length() { return backing.length; },
      item(i: number) { return backing[i] ?? null; },
      [Symbol.iterator]() { return backing[Symbol.iterator](); },
      get 0() { return backing[0]; },
    };
    Object.defineProperty(input, 'files', { get: () => liveList, configurable: true });
    Object.defineProperty(input, 'value', {
      get: () => (backing.length ? 'C:\\fakepath\\demo.txt' : ''),
      set: (v: string) => { if (v === '') backing.length = 0; },
      configurable: true,
    });

    input.dispatchEvent(new Event('change'));
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledWith('ui/files/upload', expect.anything()), { interval: 1 });
    ws.dispose();
  });
});
