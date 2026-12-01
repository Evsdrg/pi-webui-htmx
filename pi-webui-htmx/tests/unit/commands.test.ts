import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { buildCommands, chooseCommand, commandsActive, moveCommand } from '@/modules/commands';
import { Workbench } from '@/modules/workbench';

describe('斜杠命令菜单交互', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    document.body.replaceChildren();
  });

  function setup(): { prompt: HTMLTextAreaElement; menu: HTMLElement } {
    document.body.innerHTML = '<textarea id="prompt"></textarea><div id="command-menu" hidden></div>';
    return {
      prompt: document.getElementById('prompt') as HTMLTextAreaElement,
      menu: document.getElementById('command-menu')!,
    };
  }

  it('过滤后无匹配时隐藏菜单，不留空边框盒', () => {
    const { prompt, menu } = setup();
    prompt.value = '/zzz';
    const shown = buildCommands([
      { name: 'compact', description: '压缩上下文' },
      { name: 'clear', description: '清空' },
    ]);
    expect(shown).toEqual([]);
    expect(menu.hidden).toBe(true);
    expect(commandsActive()).toBe(false);
  });

  it('支持键盘上下移动与回车选中命令并触发 input 事件', () => {
    const { prompt, menu } = setup();
    const onInput = vi.fn();
    prompt.addEventListener('input', onInput);
    prompt.value = '/c';
    buildCommands([
      { name: 'compact', description: '压缩上下文' },
      { name: 'clear', description: '清空' },
    ]);
    expect(menu.hidden).toBe(false);
    expect(commandsActive()).toBe(true);
    expect(menu.querySelectorAll('button')[0]!.getAttribute('aria-selected')).toBe('true');

    expect(moveCommand(1)).toBe(true);
    expect(menu.querySelectorAll('button')[1]!.getAttribute('aria-selected')).toBe('true');

    expect(chooseCommand()).toBe(true);
    expect(prompt.value).toBe('/clear ');
    expect(menu.hidden).toBe(true);
    expect(onInput).toHaveBeenCalledTimes(1);
  });

  it('点击命令菜单外区域时自动关闭，且旧会话未返回的命令请求不阻塞新会话加载', async () => {
    const html = readFileSync(resolve(__dirname, '../../src/templates/shell.html'), 'utf8')
      .replace(/\{\{[^}]*\}\}/g, '');
    document.documentElement.innerHTML = html;
    const trigger = vi.fn();
    (window as unknown as { htmx: unknown }).htmx = { ajax: vi.fn().mockResolvedValue(undefined), trigger };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({
      version: 1,
      methods: ['session.start', 'session.prompt', 'session.subscribe', 'session.commands', 'worker.list'],
      limits: {},
    }), { status: 200 })));

    const app = new Workbench(() => {});
    vi.spyOn(app.bridge, 'connect').mockImplementation(() => {});
    vi.spyOn(app.bridge, 'connected', 'get').mockReturnValue(true);

    let resolveOld!: (value: unknown) => void;
    const req = vi.spyOn(app.bridge, 'request').mockImplementation((method, sessionId) => {
      if (method === 'session.commands' && sessionId === 's-old') {
        return new Promise((r) => { resolveOld = r; });
      }
      if (method === 'session.commands' && sessionId === 's-new') {
        return Promise.resolve([{ name: 'help', description: '帮助' }]);
      }
      return Promise.resolve([]);
    });

    try {
      app.start();
      await vi.waitFor(() => expect(trigger).toHaveBeenCalledWith(document.body, 'sessions-refresh'), { interval: 1 });
      const list = document.getElementById('session-list')!;
      list.innerHTML = `
        <div class="session-item" data-session="s-old" data-cwd="/a" data-title="旧"><a class="session-link" href="?session=s-old">旧</a></div>
        <div class="session-item" data-session="s-new" data-cwd="/b" data-title="新"><a class="session-link" href="?session=s-new">新</a></div>
      `;
      list.querySelector<HTMLElement>('[data-session="s-old"]')!.click();
      const prompt = document.getElementById('prompt') as HTMLTextAreaElement;
      prompt.value = '/';
      prompt.dispatchEvent(new Event('input', { bubbles: true }));
      await vi.waitFor(() => expect(req).toHaveBeenCalledWith('session.commands', 's-old', undefined, 30000), { interval: 1 });

      // 在旧请求悬而未决时切到新会话，再输入 / 必须能正常拉取新会话命令
      list.querySelector<HTMLElement>('[data-session="s-new"]')!.click();
      prompt.value = '/';
      prompt.dispatchEvent(new Event('input', { bubbles: true }));
      await vi.waitFor(() => expect(document.getElementById('command-menu')!.hidden).toBe(false), { interval: 1 });
      expect(document.querySelector('#command-menu button[data-command="help"]')).not.toBeNull();

      // 点击外部空白区域关闭命令菜单
      document.getElementById('turns')!.click();
      expect(document.getElementById('command-menu')!.hidden).toBe(true);

      resolveOld([{ name: 'stale', description: '旧命令' }]);
    } finally {
      app.dispose();
    }
  });
});
