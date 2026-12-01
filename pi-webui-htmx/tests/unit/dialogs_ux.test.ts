import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Workbench } from '@/modules/workbench';
import { clearToasts } from '@/modules/toast';

function loadShell(): void {
  const html = readFileSync(resolve(__dirname, '../../src/templates/shell.html'), 'utf8')
    .replace(/\{\{[^}]*\}\}/g, '');
  document.documentElement.innerHTML = html;
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
}

describe('对话框交互、惰性错误提示与公式根节点匹配', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    clearToasts();
    document.body.replaceChildren();
  });

  it('#rename-dialog 内嵌表单，按回车提交可直接触发重命名保存', async () => {
    loadShell();
    (window as unknown as { htmx: unknown }).htmx = { ajax: vi.fn(), trigger: vi.fn() };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({
      version: 1,
      methods: ['session.start', 'session.prompt', 'session.subscribe', 'session.set_name', 'session.stop', 'worker.list'],
      limits: {},
    }), { status: 200 })));

    const app = new Workbench(() => {});
    vi.spyOn(app.bridge, 'connect').mockImplementation(() => {});
    const req = vi.spyOn(app.bridge, 'request').mockImplementation(async (method) => {
      if (method === 'worker.list') return [{ sessionId: 's1', cwd: '/repo', epoch: 'e1' }];
      return {};
    });
    app.start();
    await vi.waitFor(() => expect(window.htmx.trigger).toHaveBeenCalledWith(document.body, 'models-refresh'), { interval: 1 });

    // 打开重命名弹窗并通过表单 submit（模拟回车）提交
    (app as unknown as { openRename(id: string, title: string): void }).openRename('s1', '旧标题');
    const form = document.getElementById('rename-form') as HTMLFormElement | null;
    expect(form).not.toBeNull();
    (document.getElementById('rename-input') as HTMLInputElement).value = '新标题';
    form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(req).toHaveBeenCalledWith('session.set_name', 's1', { name: '新标题' }, 30_000), { interval: 1 });
    app.dispose();
  });

  it('从 #session-dialog 触发分支导航或克隆时自动关闭 #session-dialog，避免模态叠层', async () => {
    loadShell();
    (window as unknown as { htmx: unknown }).htmx = { ajax: vi.fn(), trigger: vi.fn() };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({
      version: 1,
      methods: ['session.start', 'session.prompt', 'session.subscribe', 'session.clone', 'worker.list'],
      limits: {},
    }), { status: 200 })));

    const app = new Workbench(() => {});
    vi.spyOn(app.bridge, 'connect').mockImplementation(() => {});
    vi.spyOn(app.bridge, 'request').mockResolvedValue([]);
    app.start();

    const sessionDialog = document.getElementById('session-dialog') as HTMLDialogElement;
    sessionDialog.showModal();
    expect(sessionDialog.open).toBe(true);
    sessionDialog.querySelector<HTMLElement>('[data-action="branch"]')!.click();
    await vi.waitFor(() => expect(sessionDialog.open).toBe(false), { interval: 1 });
    app.dispose();
  });

  it('惰性图片加载失败时通过真实 toast 通知用户而不是发无人监听的自定义事件', async () => {
    loadShell();
    const { wireLazy } = await import('@/modules/lazy');
    document.getElementById('turns')!.innerHTML = '<button class="lazy-block" data-lazy="user-image" data-entry-id="u1" data-block-index="0">查看</button>';
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: { message: '图片文件缺失' } }), { status: 404 })));

    const dispose = wireLazy(() => 's1');
    document.querySelector<HTMLElement>('.lazy-block')!.click();
    await vi.waitFor(() => expect(document.getElementById('toast-root')!.textContent).toContain('图片文件缺失'), { interval: 1 });
    dispose();
  });
});
