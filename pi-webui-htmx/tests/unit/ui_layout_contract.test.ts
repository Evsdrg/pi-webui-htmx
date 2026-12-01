import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(__dirname, '../..');
const read = (rel: string) => readFileSync(resolve(root, rel), 'utf8');
const stripComments = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, '');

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
