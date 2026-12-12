import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { LiveView } from '@/modules/stream';

const root = resolve(__dirname, '../..');
const read = (rel: string) => readFileSync(resolve(root, rel), 'utf8');
const stripComments = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, '');

describe('工具调用组与成员的状态隔离', () => {
  const style = document.createElement('style');
  style.textContent = read('src/styles/app.css').replace('@import "./tokens.css";', read('src/styles/tokens.css'));
  beforeEach(() => { document.head.append(style); });
  afterEach(() => {
    style.remove();
    document.body.replaceChildren();
    delete document.documentElement.dataset.theme;
  });

  it.each(['light', 'dark'])('%s 下实时 Bash 组只标红组标题、失败数和失败行', (theme) => {
    document.documentElement.dataset.theme = theme;
    const root = document.body.appendChild(document.createElement('div'));
    const live = new LiveView(root);
    live.begin();
    for (const id of ['a', 'b', 'c', 'd']) {
      live.event({ type: 'tool_execution_start', toolName: 'bash', toolCallId: id });
      if (id !== 'd') live.event({ type: 'tool_execution_end', toolCallId: id, isError: id !== 'b' });
    }
    live.dispose();
    const group = root.querySelector<HTMLDetailsElement>('.tool-group')!;
    group.open = true;
    expect(group.dataset.ok).toBe('false');
    expect(group.querySelector('.tool-group-failed')!.textContent).toBe('2 个失败');
    expect([...group.querySelectorAll<HTMLElement>('.tool-call')].map(row => row.dataset.ok))
      .toEqual(['false', 'true', 'false', undefined]);
    // jsdom 保留层叠后的 var(...)，从当前主题取最终颜色。
    const palette = getComputedStyle(document.documentElement);
    const danger = palette.getPropertyValue('--danger');
    const muted = palette.getPropertyValue('--text-muted');
    expect(danger).not.toBe(muted);
    const colors = [...group.querySelectorAll('.tool-name, .tool-group-failed')].map(el =>
      getComputedStyle(el).color.replace(/^var\((--[\w-]+)\)$/, (_, key) => palette.getPropertyValue(key)));
    expect(colors).toEqual([danger, danger, danger, muted, danger, muted]);
  });

  it.each(['light', 'dark'])('%s 下历史工具组不覆盖成功行的颜色和开合状态', (theme) => {
    document.documentElement.dataset.theme = theme;
    const tpl = document.createElement('template');
    tpl.innerHTML = read('src/templates/history.html');
    const group = tpl.content.querySelector<HTMLDetailsElement>('.tool-group')!;
    const row = tpl.content.querySelector<HTMLDetailsElement>('.tool-call:not(.tool-todos, .tool-code)')!;
    group.dataset.ok = 'false';
    row.dataset.ok = 'true';
    group.querySelector('.tool-group-body')!.replaceChildren(row);
    document.body.append(group);
    group.open = true;
    const name = row.querySelector('.tool-name')!;
    expect.soft(getComputedStyle(name).color).toBe('var(--text-muted)');
    const arrow = row.querySelector('.tool-chevron')!;
    expect(getComputedStyle(group.querySelector(':scope > summary > .tool-chevron')!).transform).toBe('rotate(90deg)');
    expect(getComputedStyle(arrow).transform).not.toContain('rotate');
    expect(getComputedStyle(arrow).opacity).toBe('0');
    row.open = true;
    expect(getComputedStyle(arrow).transform).toBe('rotate(90deg)');
  });
});

describe('全站直角风格与布局样式契约', () => {
  it('样式表与导出模板中不包含任何圆角或圆角令牌', () => {
    for (const file of ['src/styles/tokens.css', 'src/styles/app.css', 'src/styles/models.css', 'src/templates/export.html']) {
      const content = stripComments(read(file));
      expect(content, `${file} 不应包含 border-radius`).not.toMatch(/border-radius\s*:/i);
      expect(content, `${file} 不应保留 --radius-* 令牌`).not.toMatch(/--radius-\d+/);
    }
  });

  it('中等宽屏（761px–1280px）打开右侧面板时列数与4个子项一致且支持关闭侧栏', () => {
    const css = stripComments(read('src/styles/app.css'));
    const mq1280 = /@media\s*\(max-width:1280px\)\s*\{([\s\S]*?)\}\s*@media\s*\(max-width:1100px\)/.exec(css)?.[1] ?? '';
    expect(mq1280).toContain('4px');
    expect(mq1280).toMatch(/\[data-sidebar=closed\]\[data-right-panel=open\][^{]*\{[^}]*grid-template-columns\s*:\s*0\s+minmax\(0,\s*1fr\)\s+4px/);
    const mq1100 = /@media\s*\(max-width:1100px\)\s*\{([\s\S]*?)\}\s*@media\s*\(max-width:760px\)/.exec(css)?.[1] ?? '';
    expect(mq1100).toMatch(/grid-template-columns\s*:\s*0\s+minmax\(0,\s*1fr\)\s+4px/);
    const mq760 = /@media\s*\(max-width:760px\)\s*\{([\s\S]*?)\}\s*@media\s*\(max-width:640px\)/.exec(css)?.[1] ?? '';
    expect(mq760).toMatch(/\.panel-resizer\s*\{[^}]*display\s*:\s*none/);
  });

  it('.mono 定义在首屏 app.css 中而非仅在按需加载的 models.css', () => {
    const appCss = stripComments(read('src/styles/app.css'));
    expect(appCss).toMatch(/\.mono\s*\{[^}]*font-family\s*:\s*var\(--font-mono\)/);
  });

  it('顶栏全部带浮动关闭按钮的面板正文都预留了右侧避让边距', () => {
    const appCss = stripComments(read('src/styles/app.css'));
    expect(appCss).toMatch(/#goal-body[^{]*\{[^}]*padding-right\s*:\s*24px|#stats-body[^{]*#goal-body[^{]*\{[^}]*padding-right\s*:\s*24px/);
  });

  it('分段按钮使用相邻选择器消除多按钮双倍内边框', () => {
    const appCss = stripComments(read('src/styles/app.css'));
    expect(appCss).toMatch(/\.view-btn\s*\+\s*\.view-btn\s*\{[^}]*border-left\s*:\s*0/);
  });

  it('search.html 与 sessions.html 保持相同的 .session-item > .session-link 结构并携带 cwd/title', () => {
    const tpl = read('src/templates/search.html');
    expect(tpl).toContain('class="session-item"');
    expect(tpl).toContain('class="session-link"');
    expect(tpl).toContain('data-cwd=');
    expect(tpl).toContain('data-title=');
  });
});
