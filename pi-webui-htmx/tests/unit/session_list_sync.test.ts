import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Workbench } from '@/modules/workbench';
import { mountUploadTarget } from '@/modules/layout';
import { clearToasts } from '@/modules/toast';

function loadShell(): void {
  const html = readFileSync(resolve(__dirname, '../../src/templates/shell.html'), 'utf8')
    .replace(/\{\{[^}]*\}\}/g, '');
  document.documentElement.innerHTML = html;
}

describe('会话列表刷新循环、翻页同步与认证后上传白名单', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    localStorage.clear();
    clearToasts();
    document.body.replaceChildren();
  });

  it('搜索框非空时触发 sessions-refresh 不会引发无限刷新循环', async () => {
    loadShell();
    const trigger = vi.fn();
    (window as unknown as { htmx: unknown }).htmx = { ajax: vi.fn().mockResolvedValue(undefined), trigger };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({
      version: 1,
      methods: ['session.start', 'session.prompt', 'session.subscribe', 'worker.list'],
      limits: {},
    }), { status: 200 })));

    const app = new Workbench(() => {});
    vi.spyOn(app.bridge, 'connect').mockImplementation(() => {});
    app.start();
    await vi.waitFor(() => expect(trigger).toHaveBeenCalledWith(document.body, 'sessions-refresh'), { interval: 1 });
    trigger.mockClear();

    const input = document.getElementById('session-search') as HTMLInputElement;
    input.value = 'foo';
    // 模拟用户点刷新或回合结束刷新列表（返回 ui/sessions 片段）
    document.querySelector<HTMLElement>('[data-action="refresh-sessions"]')!.click();
    expect(trigger).toHaveBeenCalledTimes(1);
    trigger.mockClear();

    const list = document.getElementById('session-list')!;
    document.dispatchEvent(new CustomEvent('htmx:afterSwap', {
      detail: { target: list, xhr: { responseURL: 'http://localhost:3000/ui/sessions', status: 200 } },
    }));
    // 绝不能再次触发 sessions-refresh（否则无限循环）
    expect(trigger).not.toHaveBeenCalledWith(document.body, 'sessions-refresh');
    app.dispose();
  });

  it('点击「加载更多会话」（outerHTML 替换按钮）后仍更新 #session-count 与选中高亮', async () => {
    loadShell();
    (window as unknown as { htmx: unknown }).htmx = { ajax: vi.fn().mockResolvedValue(undefined), trigger: vi.fn() };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({
      version: 1,
      methods: ['session.start', 'session.prompt', 'session.subscribe', 'worker.list'],
      limits: {},
    }), { status: 200 })));
    document.body.dataset.sessionId = 's2';

    const app = new Workbench(() => {});
    vi.spyOn(app.bridge, 'connect').mockImplementation(() => {});
    app.start();

    const list = document.getElementById('session-list')!;
    list.innerHTML = `
      <div class="session-item" data-session="s1" data-cwd="/a" data-title="一"><a class="session-link" href="?session=s1">一</a></div>
      <div class="session-item" data-session="s2" data-cwd="/b" data-title="二"><a class="session-link" href="?session=s2">二</a></div>
    `;
    const newRow = list.querySelector('[data-session="s2"]')!;
    // htmx outerHTML 替换「加载更多」按钮时，detail.elt 是新换入节点，detail.target 是已脱离的旧按钮
    const detachedButton = document.createElement('button');
    document.dispatchEvent(new CustomEvent('htmx:afterSwap', {
      detail: { target: detachedButton, elt: newRow, xhr: { responseURL: 'http://localhost:3000/ui/sessions?offset=1', status: 200 } },
    }));

    expect(document.getElementById('session-count')!.textContent).toBe('2');
    expect(newRow.classList.contains('selected')).toBe(true);
    app.dispose();
  });

  it('sessions.html 与 sessions-grouped.html 的 hx-include 指向真实的 #session-view-value', () => {
    for (const file of ['src/templates/sessions.html', 'src/templates/sessions-grouped.html']) {
      const content = readFileSync(resolve(__dirname, '../..', file), 'utf8');
      expect(content).not.toMatch(/#session-view(?=["',\s])/);
      expect(content).toContain('#session-view-value');
    }
  });

  it('mountUploadTarget 不在未登录前发 capabilities 请求，认证后接收白名单并随会话切换更新预览路径', () => {
    loadShell();
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    localStorage.setItem('pi-ui:upload-to-cwd', '0');
    localStorage.setItem('pi-ui:upload-base', '/scratch');
    const abort = new AbortController();
    mountUploadTarget(abort.signal);

    // 挂载阶段不抢发网络请求（避免未登录 401）
    expect(fetchMock).not.toHaveBeenCalled();

    // 认证完成后广播 capabilities，白名单与 datalist 生效
    document.dispatchEvent(new CustomEvent('pi:capabilities', { detail: { uploadBases: ['/tmp', '/scratch'] } }));
    const opts = [...document.querySelectorAll('#upload-base-options option')].map((o) => (o as HTMLOptionElement).value);
    expect(opts).toEqual(['/tmp', '/scratch']);

    // 切换会话后预览路径同步更新为新 sessionId
    document.body.dataset.sessionId = 'sess-42';
    document.dispatchEvent(new CustomEvent('pi:session-changed'));
    expect(document.getElementById('upload-base-hint')!.textContent).toContain('/scratch/piwebui/sess-42');
    abort.abort();
  });

  it('退出搜索触发 refreshSessions 时清空隐藏域 #search-query，避免后续列表请求携带陈旧词', async () => {
    loadShell();
    const trigger = vi.fn();
    (window as unknown as { htmx: unknown }).htmx = { ajax: vi.fn().mockResolvedValue(undefined), trigger };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({
      version: 1,
      methods: ['session.start', 'session.prompt', 'session.subscribe', 'worker.list'],
      limits: {},
    }), { status: 200 })));

    const app = new Workbench(() => {});
    try {
      vi.spyOn(app.bridge, 'connect').mockImplementation(() => {});
      app.start();
      await vi.waitFor(() => expect(trigger).toHaveBeenCalledWith(document.body, 'sessions-refresh'), { interval: 1 });

      await (app as unknown as { search(q: string): Promise<void> }).search('needle');
      expect((document.getElementById('search-query') as HTMLInputElement).value).toBe('needle');

      await (app as unknown as { search(q: string): Promise<void> }).search('');
      expect((document.getElementById('search-query') as HTMLInputElement).value).toBe('');
    } finally {
      app.dispose();
    }
  });

  it('Workspace 已装载时切换工作区只触发一次 files-refresh，且打开中的变更面板随之刷新', async () => {
    loadShell();
    const trigger = vi.fn();
    (window as unknown as { htmx: unknown }).htmx = { ajax: vi.fn().mockResolvedValue(undefined), trigger };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({
      version: 1,
      methods: ['session.start', 'session.prompt', 'session.subscribe', 'worker.list'],
      limits: {},
    }), { status: 200 })));

    const app = new Workbench(() => {});
    try {
      vi.spyOn(app.bridge, 'connect').mockImplementation(() => {});
      vi.spyOn(app.bridge, 'request').mockResolvedValue([]);
      app.start();
      await vi.waitFor(() => expect((app as unknown as { workspace?: unknown }).workspace).toBeTruthy(), { interval: 1 });

      // 打开右侧面板并展示变更标签页
      document.getElementById('workspace-panel')!.hidden = false;
      document.getElementById('panel-git')!.hidden = false;
      trigger.mockClear();

      const list = document.getElementById('session-list')!;
      list.innerHTML = '<div class="session-item" data-session="s-next" data-cwd="/proj/b" data-title="B"><a class="session-link" href="?session=s-next">B</a></div>';
      list.querySelector<HTMLElement>('[data-session="s-next"]')!.click();

      const filesTriggers = trigger.mock.calls.filter(([, name]) => name === 'files-refresh');
      const gitTriggers = trigger.mock.calls.filter(([, name]) => name === 'git-status-refresh');
      expect(filesTriggers).toHaveLength(1);
      expect(gitTriggers).toHaveLength(1);
      expect((document.getElementById('git-path') as HTMLInputElement).value).toBe('/proj/b');
    } finally {
      app.dispose();
    }
  });
});
