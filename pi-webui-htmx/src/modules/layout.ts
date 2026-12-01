import { elOrNull } from './dom';
import { baseApproved, effectiveBase, readUploadTarget, resolveUploadDir, saveUploadTarget } from './upload-target';

export function readPreference(key: string): string { try { return localStorage.getItem(`pi-ui:${key}`) ?? ''; } catch { return ''; } }
export function savePreference(key: string, value: string): void { try { localStorage.setItem(`pi-ui:${key}`, value); } catch { /* 禁用存储时保持当前页面可用。 */ } }
export function clampSidebar(width: number): number { return Number.isFinite(width) ? Math.min(380, Math.max(200, width)) : 260; }
type Draft = { key: string; text: string };
function drafts(): Draft[] {
  try { const value = JSON.parse(readPreference('drafts') || '[]') as unknown; return Array.isArray(value) ? value.filter((v): v is Draft => !!v && typeof v === 'object' && typeof v.key === 'string' && typeof v.text === 'string').slice(0, 8) : []; } catch { return []; }
}
export function readDraft(key: string): string { return drafts().find((d) => d.key === key)?.text ?? ''; }
export function saveDraft(key: string, text: string): void {
  const next = drafts().filter((d) => d.key !== key);
  if (text) next.unshift({ key, text: text.slice(0, 20_000) });
  savePreference('drafts', JSON.stringify(next.slice(0, 8)));
}
export function mountLayout(): () => void {
  const abort = new AbortController();
  const shell = document.getElementById('workbench')!;
  // 主题接线按需加载：首屏防闪烁由 shell.html 内联脚本完成，交互逻辑
  // 放独立分块，不占首屏预算（与 branch/models 同一策略）。
  void import('./theme').then(({ mountTheme }) => { if (!abort.signal.aborted) mountTheme(abort.signal); });
  // 对话字号与行宽：两个滑块写的是 .conversation 上的 CSS 变量，
  // 数值标签同步显示，让用户知道当前是哪一档。
  const conv = document.getElementById('main')!;
  const font = document.getElementById('chat-font-size') as HTMLInputElement | null;
  const width = document.getElementById('chat-width') as HTMLInputElement | null;
  const widthFull = document.getElementById('chat-width-full') as HTMLInputElement | null;
  const syncChat = () => {
    if (font) { const offset = Number(font.value) || 0; conv.style.setProperty('--chat-font-offset', `${offset}px`); const label = document.getElementById('chat-font-size-value'); if (label) label.textContent = offset === 0 ? '（默认）' : `${offset > 0 ? '+' : ''}${offset}px`; }
    if (width) {
      // 顶满不是另一档像素值，而是解除行宽限制：变量给 100%，
      // 消息区/输入区的居中内边距（max(20px, …)）自动退到最小呼吸边距。
      const full = widthFull?.checked === true;
      const w = Number(width.value) || 820;
      conv.style.setProperty('--chat-width', full ? '100%' : `${w}px`);
      width.disabled = full;
      const label = document.getElementById('chat-width-value'); if (label) label.textContent = full ? '顶满' : `${w}px`;
    }
  };
  // 用 || 而不是 ??：readPreference 在没有存过时返回空串，不是 null。
  // 空串赋给 range 会让浏览器自己挑一个默认值（规格上是 min 与 max 的中点），
  // 于是「从未设置过」的用户一进来就看到 +1px 这类莫名其妙的偏移。
  if (font) { font.value = readPreference('chat-font-offset') || '0'; font.addEventListener('input', () => { syncChat(); savePreference('chat-font-offset', font.value); }, { signal: abort.signal }); }
  if (width) { width.value = readPreference('chat-width') || '820'; width.addEventListener('input', () => { if (widthFull?.checked) return; syncChat(); savePreference('chat-width', width.value); }, { signal: abort.signal }); }
  if (widthFull) {
    widthFull.checked = readPreference('chat-width-full') === '1';
    widthFull.addEventListener('change', () => { savePreference('chat-width-full', widthFull.checked ? '1' : '0'); syncChat(); }, { signal: abort.signal });
  }
  syncChat();
  const collapsed = document.getElementById('process-collapsed') as HTMLInputElement | null;
  let processCollapsed = readPreference('process-collapsed') !== '0';
  const initialized = new WeakSet<HTMLDetailsElement>();
  const syncProcess = (force = false) => {
    for (const group of document.querySelectorAll<HTMLDetailsElement>('#turns details.turn-process')) {
      if (!force && initialized.has(group)) continue;
      group.open = !processCollapsed;
      initialized.add(group);
    }
  };
  if (collapsed) {
    collapsed.checked = processCollapsed;
    collapsed.addEventListener('change', () => {
      processCollapsed = collapsed.checked;
      savePreference('process-collapsed', processCollapsed ? '1' : '0');
      syncProcess(true);
    }, { signal: abort.signal });
  }
  syncProcess();
  document.body.addEventListener('htmx:afterSwap', () => syncProcess(), { signal: abort.signal });
  // 会话列表视图（时间线 / 按工作区）记忆。
  // 选中态与携带的 view 值由本地偏好与服务端 OOB 片段共同维护；
  // 监听挂在 document 委托，避免服务端 OOB outerHTML 整块替换 #view-switch 后监听失活。
  // 初始化只同步控件与隐藏域，不在认证完成前抢发 sessions-refresh（由 Workbench 认证后统一拉取）。
  const syncView = (value?: string) => {
    const view = value ?? readPreference('session-view');
    const want = view === 'workspace' ? 'workspace' : 'timeline';
    const root = document.getElementById('view-switch');
    root?.querySelectorAll<HTMLButtonElement>('.view-btn').forEach((button) => {
      button.setAttribute('aria-pressed', String(button.dataset.view === want));
    });
    const carrier = document.getElementById('session-view-value') as HTMLInputElement | null;
    if (carrier) carrier.value = want;
    savePreference('session-view', want);
    return want;
  };
  if (document.getElementById('view-switch')) syncView();
  document.addEventListener('click', (event) => {
    const button = event.target instanceof Element ? event.target.closest<HTMLElement>('#view-switch .view-btn') : null;
    if (button) syncView(button.dataset.view);
  }, { signal: abort.signal });
  document.body.addEventListener('htmx:afterSwap', () => {
    // 服务端换入的整块控件已经带上 aria-pressed，这里只把偏好对齐。
    const carrier = document.getElementById('session-view-value') as HTMLInputElement | null;
    if (carrier) savePreference('session-view', carrier.value === 'workspace' ? 'workspace' : 'timeline');
  }, { signal: abort.signal });
  const resize = document.querySelector<HTMLElement>('.sidebar-resizer')!;
  let reclampPanel = () => {};
  let drag: { x: number; width: number; pointer: number } | null = null;
  const setWidth = (width: number) => {
    const w = clampSidebar(width);
    shell.style.setProperty('--sidebar-width', `${w}px`);
    resize.setAttribute('aria-valuenow', String(w));
    reclampPanel();
    return w;
  };
  setWidth(Number(readPreference('sidebar-width')) || 260);
  resize.setAttribute('aria-valuemin', '200'); resize.setAttribute('aria-valuemax', '380');
  resize.addEventListener('pointerdown', (event) => { drag = { x: event.clientX, width: document.getElementById('sidebar')!.getBoundingClientRect().width, pointer: event.pointerId }; resize.setPointerCapture(event.pointerId); shell.setAttribute('data-resizing', ''); }, { signal: abort.signal });
  resize.addEventListener('pointermove', (event) => { if (drag) setWidth(drag.width + event.clientX - drag.x); }, { signal: abort.signal });
  // 拖动期间关掉容器宽度过渡：否则每次 pointermove 都在追一个正在动画的目标值，手感发黏。
  const end = () => { if (!drag) return; drag = null; shell.removeAttribute('data-resizing'); savePreference('sidebar-width', resize.getAttribute('aria-valuenow') ?? '260'); };
  resize.addEventListener('pointerup', end, { signal: abort.signal });
  resize.addEventListener('pointercancel', end, { signal: abort.signal });
  resize.addEventListener('lostpointercapture', end, { signal: abort.signal });
  resize.addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return; event.preventDefault();
    savePreference('sidebar-width', String(setWidth(Number(resize.getAttribute('aria-valuenow')) + (event.key === 'ArrowLeft' ? -10 : 10))));
  }, { signal: abort.signal });
  // 右侧工作区面板的宽度。与左侧同一套交互，但可达范围按视口算：
  // 上限是「主区至少还剩 MIN_MAIN_W」，写死像素在 4K 屏上会显得没拖开。
  const panelResize = document.querySelector<HTMLElement>('.panel-resizer');
  if (panelResize) {
    const MIN_PANEL_W = 260;
    // 主区最小宽度：再窄对话正文就没法读了。
    const MIN_MAIN_W = 420;
    const panelOpen = () => shell.dataset.rightPanel === 'open';
    // 侧栏展开时要从可用宽度里扣除侧栏宽度，否则能把主对话区挤到不足 MIN_MAIN_W。
    const sidebarOccupied = () => shell.dataset.sidebar === 'closed'
      ? 0
      : (Number.parseFloat(shell.style.getPropertyValue('--sidebar-width')) || 260);
    const maxPanelWidth = () => Math.max(MIN_PANEL_W, shell.getBoundingClientRect().width - sidebarOccupied() - MIN_MAIN_W);
    const clampPanel = (width: number) => Number.isFinite(width)
      ? Math.round(Math.min(maxPanelWidth(), Math.max(MIN_PANEL_W, width)))
      : 390;
    const setPanelWidth = (width: number) => {
      const w = clampPanel(width);
      shell.style.setProperty('--panel-width', `${w}px`);
      panelResize.setAttribute('aria-valuenow', String(w));
      panelResize.setAttribute('aria-valuemin', String(MIN_PANEL_W));
      panelResize.setAttribute('aria-valuemax', String(Math.round(maxPanelWidth())));
      return w;
    };
    reclampPanel = () => {
      if (!panelOpen()) return;
      setPanelWidth(Number.parseFloat(shell.style.getPropertyValue('--panel-width')) || 390);
    };
    // 恢复时也要夹：换个窄屏打开，旧宽度可能让主区消失。
    setPanelWidth(Number(readPreference('panel-width')) || 390);
    let panelDrag: { x: number; width: number } | null = null;
    panelResize.addEventListener('pointerdown', (event) => {
      if (!panelOpen()) return;
      const current = Number.parseFloat(shell.style.getPropertyValue('--panel-width')) || 390;
      panelDrag = { x: event.clientX, width: current };
      panelResize.setPointerCapture(event.pointerId);
      shell.setAttribute('data-resizing', '');
    }, { signal: abort.signal });
    // 面板在右侧：向左拖是变宽。直接按指针算目标宽度，不累计增量——
    // 增量式在钳到边界后会把"多drag的距离"丢掉，手感是"拖回来一半才动"。
    panelResize.addEventListener('pointermove', (event) => {
      if (!panelDrag) return;
      setPanelWidth(panelDrag.width - (event.clientX - panelDrag.x));
    }, { signal: abort.signal });
    const endPanel = () => {
      if (!panelDrag) return;
      panelDrag = null;
      shell.removeAttribute('data-resizing');
      savePreference('panel-width', panelResize.getAttribute('aria-valuenow') ?? '390');
    };
    panelResize.addEventListener('pointerup', endPanel, { signal: abort.signal });
    panelResize.addEventListener('pointercancel', endPanel, { signal: abort.signal });
    panelResize.addEventListener('lostpointercapture', endPanel, { signal: abort.signal });
    panelResize.addEventListener('keydown', (event) => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      if (!panelOpen()) return;
      event.preventDefault();
      const current = Number.parseFloat(shell.style.getPropertyValue('--panel-width')) || 390;
      const next = setPanelWidth(current + (event.key === 'ArrowLeft' ? 20 : -20));
      savePreference('panel-width', String(next));
    }, { signal: abort.signal });
    // 视口变窄时把宽度重新夹回可达范围，否则主区会被挤没。
    window.addEventListener('resize', () => setPanelWidth(Number.parseFloat(shell.style.getPropertyValue('--panel-width')) || 390), { signal: abort.signal });
  }
  const toggle = document.querySelector<HTMLElement>('[aria-controls="sidebar"]');
  const syncExpanded = () => toggle?.setAttribute('aria-expanded', String(matchMedia('(max-width:760px)').matches
    ? shell.dataset.mobileSidebar === 'open' : shell.dataset.sidebar !== 'closed'));
  syncExpanded();
  window.addEventListener('resize', syncExpanded, { signal: abort.signal });
  document.addEventListener('click', (event) => {
    const button = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-action=sidebar],[data-close-dialog]') : null;
    if (!button) return;
    if (button.hasAttribute('data-close-dialog')) { button.closest('dialog')?.close(); return; }
    if (matchMedia('(max-width:760px)').matches) {
      const open = shell.dataset.mobileSidebar !== 'open'; shell.dataset.mobileSidebar = open ? 'open' : 'closed';
      (document.querySelector('.sidebar-backdrop') as HTMLElement).hidden = !open;
    } else {
      shell.dataset.sidebar = shell.dataset.sidebar === 'closed' ? 'open' : 'closed';
      reclampPanel();
    }
    syncExpanded();
  }, { signal: abort.signal });
  document.addEventListener('keydown', (event) => { if (event.key === 'Escape') closeMobileSidebar(); }, { signal: abort.signal });
  // 顶栏高度同步给 --topbar-h：顶栏面板是贴顶栏下沿的下拉浮层，
  // 需要知道它有多高。CSS 里有断点默认值，这里量真实值兜底——
  // 状态文字变长、按钮换行都会让实际高度偏离默认值。
  let observer: ResizeObserver | undefined;
  const topBar = document.querySelector<HTMLElement>('.topbar');
  if (topBar) {
    const sync = () => document.querySelector<HTMLElement>('.conversation')?.style.setProperty('--topbar-h', `${topBar.getBoundingClientRect().height}px`);
    sync();
    if (typeof ResizeObserver === 'function') { observer = new ResizeObserver(sync); observer.observe(topBar); }
    window.addEventListener('resize', sync, { signal: abort.signal });
  }
  return () => { observer?.disconnect(); abort.abort(); };
}

/**
 * mountUploadTarget 接线设置页的「上传目标」。
 *
 * 三块内容：
 *   1. 「上传到当前目录」开关 → 决定 base 字段是否可用；
 *   2. 基路径输入框 → datalist 里列出 capabilities 报的可用目录，
 *      填了未批准的路径时给即时提示（桥仍会拒绝，但让用户早点知道）；
 *   3. 落点预览 → 把「会放到哪」直接写出来，而不是让用户自己拼路径。
 *
 * 读 capabilities 是异步的：失败时只是没有 datalist 与预览里的白名单，
 * 输入与保存照常可用——设置本身是本机偏好，不该依赖网络往返。
 */
export function mountUploadTarget(signal: AbortSignal): void {
  const toCurrent = elOrNull<HTMLInputElement>('upload-to-cwd');
  const field = elOrNull('upload-base-field');
  const base = elOrNull<HTMLInputElement>('upload-base');
  const options = elOrNull('upload-base-options');
  const hint = elOrNull('upload-base-hint');
  if (!toCurrent || !field || !base) return;
  const approved: string[] = [];

  // 提示整段重建，而不是「先清空再补一句」。
  //
  // 旧写法用 hint.textContent = '' 清空，那会把里面的 <span id="upload-resolved">
  // 一起删掉——之后每次 sync 都往一个已脱离文档的节点里写，用户看到的预览
  // 永远停在第一次的值（实测就是这样：切开关后预览不更新）。
  const renderHint = (target: { toCurrent: boolean; base: string }, dir: string): void => {
    if (!hint) return;
    const want = effectiveBase(target).replace(/\/+$/, '');
    // 白名单为空说明桥没有配置任何基路径（或还没读到 capabilities）：
    // 这时不报错，只让上传时的 403 去说明真相。
    if (!target.toCurrent && approved.length > 0 && !baseApproved(want, approved)) {
      hint.replaceChildren(`这个目录没有被桥批准。可用：${approved.join('、')}`);
      return;
    }
    const code = Object.assign(document.createElement('code'), { className: 'mono', textContent: dir });
    hint.replaceChildren('文件会放到 ', code, '。只接受桥启动时批准的目录。');
  };

  const sync = (): void => {
    const target = { toCurrent: toCurrent.checked, base: base.value };
    field.hidden = toCurrent.checked;
    renderHint(target, resolveUploadDir(target, document.body.dataset.sessionId ?? ''));
  };

  toCurrent.checked = readUploadTarget().toCurrent;
  base.value = readUploadTarget().base;
  toCurrent.addEventListener('change', () => { saveUploadTarget({ toCurrent: toCurrent.checked, base: base.value }); sync(); }, { signal });
  base.addEventListener('input', () => { saveUploadTarget({ toCurrent: toCurrent.checked, base: base.value }); sync(); }, { signal });
  sync();

  // 由 Workbench 认证后广播 capabilities（避免未登录前抢发 401，也省去重复请求）。
  document.addEventListener('pi:capabilities', (event) => {
    const data = (event as CustomEvent<{ uploadBases?: string[] }>).detail;
    approved.length = 0;
    for (const item of data?.uploadBases ?? []) approved.push(item);
    if (options) {
      options.replaceChildren(...approved.map((item) => Object.assign(document.createElement('option'), { value: item })));
    }
    sync();
  }, { signal });
  // 会话切换时同步落点预览里的 <会话id>。
  document.addEventListener('pi:session-changed', () => sync(), { signal });
}

export function closeMobileSidebar(): void {
  const shell = document.getElementById('workbench'); if (shell) shell.dataset.mobileSidebar = 'closed';
  const backdrop = document.querySelector<HTMLElement>('.sidebar-backdrop'); if (backdrop) backdrop.hidden = true;
  if (window.matchMedia?.('(max-width:760px)').matches) document.querySelector<HTMLElement>('[aria-controls="sidebar"]')?.setAttribute('aria-expanded', 'false');
}
