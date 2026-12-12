import { BridgeClient, BridgeError } from './bridge';
import { LiveView, EventCursor, record, text, runStateAfter, hasVisibleText, type RunState } from './stream';
import { closeMobileSidebar, readDraft, readPreference, saveDraft, savePreference } from './layout';
import { addFiles, toWire, formatSize, WIRE_BUDGET } from './attachments';
import type { Attachment } from './attachments';
import type { Capabilities, EventMessage, Message, Method, WorkerInfo } from '@/types/protocol';
import type { TopbarHost } from './topbar';
import { closeDialog, el, elOrNull, openDialog } from './dom';
import { mountFragmentRequests } from './fragment-requests';
import { SessionScope } from './scope';
import { absoluteUrl, relativeSocketUrl } from '../lib/url';
import type { Scope } from './scope';

const DIALOGS = new Set(['select','confirm','input','editor']);
const ABORT_PENDING_NOTICE = '已请求中止，等待 Pi 完成清理。';
const SUBSCRIPTION_CHECK_NOTICE = '实时订阅已结束，正在核对任务状态。';
// 摘除原因对应的补充说明。前缀与 SUBSCRIPTION_CHECK_NOTICE 保持一致，
// 清空提示的判断才能用一个 startsWith 覆盖全部变体。
// 现在只有 queue_full（权威帧积压到硬上限，读端已彻底停止读取）；
// 可丢增量溢出不再终止订阅，所以 byte_limit 只保留给旧桥的残留上报。
const SUBSCRIPTION_REASON_NOTE: Record<string, string> = {
  queue_full: '（本页长时间没有读取事件）',
  byte_limit: '（单条事件体积过大）',
};
function subscriptionClosedNotice(reason: unknown): string {
  const note = typeof reason === 'string' ? SUBSCRIPTION_REASON_NOTE[reason] : undefined;
  return note ? `${SUBSCRIPTION_CHECK_NOTICE}${note}` : SUBSCRIPTION_CHECK_NOTICE;
}
// UNREACHABLE_NOTICE：连状态核对都失败时的提示。此时不能断言任务已结束，
// 也不能假装仍在运行——明确说「这一页看不到」，并说明恢复后会自动核对。
const UNREACHABLE_PREFIX = '与工作进程的连接中断';
const UNREACHABLE_NOTICE = `${UNREACHABLE_PREFIX}，暂时无法获取任务状态；任务可能仍在后台运行。恢复连接后会自动核对。`;
/** 是否是「订阅已结束」这一类提示（含带原因的变体）。 */
function isSubscriptionNotice(text: string): boolean { return text.startsWith(SUBSCRIPTION_CHECK_NOTICE); }
/** 是否是「与工作进程失联」的提示。 */
function isUnreachableNotice(text: string): boolean { return text.startsWith(UNREACHABLE_PREFIX); }

// 重订退避：订阅被终止或核对失败后，按固定序列拉长间隔重试，
// 而不是每 15 秒硬拉一次（旧轮询在「任务仍在跑但事件流已断」时
// 会永远以固定节奏刷进度，用户看到的是无意义的重复请求）。
// 序列上限 30 秒；任一成功（收到权威帧或核对成功）立即归零。
const RECONNECT_DELAYS_MS = [1_000, 2_000, 5_000, 10_000, 15_000, 30_000];

// 长任务命令的等待上限，与桥 protocol/methods.go 的 Spec.Timeout 对应。
// 桥侧给的时间更长，前端先放弃只会让用户以为失败（B66）。
const COMMAND_TIMEOUTS: Partial<Record<Method, number>> = {
  'session.compact': 300_000,
  'session.bash': 300_000,
  'session.export_html': 120_000,
};

function commandTimeout(method: Method): number {
  return COMMAND_TIMEOUTS[method] ?? 30_000;
}
interface State { sessionId: string; sessionName?: string; isStreaming: boolean; isCompacting: boolean; thinkingLevel?: string; model?: { id: string; provider: string; name: string } | null; pendingMessageCount?: number; steeringMode?: string; followUpMode?: string; autoCompactionEnabled?: boolean }
type ModelChoice = { provider: string; id: string; name: string };

function knownModel(model: State['model']): model is ModelChoice {
  return !!model?.provider && !!model.id && model.provider.toLowerCase() !== 'unknown' && model.id.toLowerCase() !== 'unknown';
}

/** textList 把事件里的一个字段收成字符串数组；非数组或非字符串项一律丢弃。 */
function textList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

export class Workbench {
  // WS 端点用**相对路径**解析：本地形态下是 `{host}/api/v1/ws`，
  // 经 relay 的设备前缀形态下是 `{host}/d/{id}/api/v1/ws`——
  // 同一份产物在两种部署下都指向正确的前缀（B54）。
  readonly bridge = new BridgeClient(relativeSocketUrl('api/v1/ws'));
  private capabilities = new Set<Method>();
  private abort = new AbortController();
  private sessionId = document.body.dataset.sessionId ?? '';
  /**
   * 会话作用域。切会话时代次递增，所有在途凭证立即失效——
   * 这是「等待期间切会话不要把操作投到新会话」的唯一依据（U03/U13）。
   */
  private scope = new SessionScope(this.sessionId);
  private cwd = '';
  private run: RunState = 'idle';
  private sending = false;
  private diskSession = !!this.sessionId;
  private cursor = new EventCursor();
  private live = new LiveView(el('live'));
  private attachments: Attachment[] = [];
  /** 附件批次的串行队列，见 attach 的说明（U20）。 */
  private attachQueue: Promise<void> = Promise.resolve();
  /**
   * pendingHistory 登记最近一次历史请求的归属。
   * beforeSwap 用它判断「这个响应是否还属于当前会话与当前代次」，
   * 只看 URL 无法覆盖 A→B→A（U17/U18）。
   */
  private pendingHistory: { sessionId: string; epoch: number } = { sessionId: '', epoch: 0 };
  private searchFocus: { sessionId: string; entryId: string; epoch: number } | undefined;
  /**
   * thinkingBySession 按会话记住思考强度选择；空字符串表示「自动」——
   * 不向 Pi 发送 set_thinking，由 Pi 自己按 settings 与模型能力决定。
   */
  private thinkingBySession = new Map<string, string>();
  /**
   * thinkingPending 记录「这次切换的 set_thinking 还在途中」的会话。
   *
   * 为什么需要它：切换是异步的——change 事件发出命令后，下一次
   * session.state 可能先回来，而它带的是**切换前**的 thinkingLevel
   * （Pi 还没处理完）。把这个过期值当成权威去重建下拉，用户刚做的选择
   * 就被弹回去了，要再选一次才生效。表现就是「第一次切换弹回来，第二次
   * 才真的切换过去」。
   *
   * 在途期间不覆盖用户的选择；命令返回后才恢复「服务端是权威」。
   */
  private thinkingPending = new Set<string>();
  private statuses = new Map<string, string>();
  private widgets = new Map<string, { lines: string[]; placement: string }>();
  private commands: { name: string; description: string }[] = [];
  private commandsLoaded = false;
  private commandsLoading = -1;
  private commandMod: typeof import('./commands') | undefined;
  private packagesLoaded = false;
  private mcpLoaded = false;
  private poll: ReturnType<typeof setInterval> | undefined;
  private searchTimer: ReturnType<typeof setTimeout> | undefined;
  private historyLoading = '';
  private historyRefreshPending: { leafId: string } | null = null;
  /** renameTarget 是「重命名会话」对话框当前指向的会话 id（空表示未打开）。 */
  private renameTarget = '';
  private subscribed?: { epoch: string; ready: Promise<void> };
  private dialogsLoading = false;
  private dialogsDirty = false;
  private cancelSessionFragments = () => {};
  private workspace: import('./workspace').Workspace | undefined;
  private models: import('./models').ModelsEditor | undefined;
  private branch: import('./branch').BranchNavigator | undefined;
  private mcp: import('./mcp').McpEditor | undefined;
  private mention: import('./mention').FileCompleter | undefined;
  private currentModel: ModelChoice | undefined;
  private historicalModel: { provider: string; id: string } | undefined;
  private modelIntent: { provider: string; id: string } | undefined;
  private modelUnavailable = false;
  /** sessionTitle 是当前会话名；侧栏列表负责显示，这里只保存供重命名等流程使用。 */
  private sessionTitle = '';
  /** searchQuery 记录当前搜索词，用于在片段落地后判断结果是否已过期。 */
  private searchQuery = '';
  /** contextWindow 记录当前模型的上下文窗口，供「系统」面板显示。 */
  private contextWindow = 0;
  /** queued 是当前会话的排队消息（steering 插入指令 / followUp 完成后追加）。
      Pi 的 queue_update 每次都给出**完整队列**，所以这里直接整份替换，不做增量。 */
  private queued: { steering: string[]; followUp: string[] } = { steering: [], followUp: [] };
  /** pendingCount 是 Pi 报告的排队条数（session.state.pendingMessageCount）。
      页面刷新后历史 queue_update 已不在重放窗口里，靠它至少能据实说「有 N 条排队」。 */
  private pendingCount = 0;

  constructor(private readonly bottom: () => void) {}
  start(): void {
    // 文件浏览器已常驻侧栏下半，Workspace 不能再等右面板第一次打开才装载——
    // 那之前侧栏里的目录点击没有任何监听。仍是动态 import：它拉进 highlight、
    // ansi、terminal 等只在用到时才需要的依赖，首屏预算不受影响。
    void import('./workspace').then(({ Workspace }) => {
      if (this.abort.signal.aborted) return;
      this.workspace = new Workspace(this.bridge, (err) => this.fail(err));
      if (this.cwd) this.workspace.setCwd(this.cwd);
    }).catch((err) => { if (!this.abort.signal.aborted) this.fail(err); });
    const signal = this.abort.signal;
    this.cancelSessionFragments = mountFragmentRequests(() => this.scope.epoch, signal);
    this.bridge.addEventListener('connected', () => {
      this.setConnection(true);
      this.resetBackoff();
      // 重连后**重读快照**：断线期间的事件不会补发（见桥侧 Config 说明），
      // 历史与运行态只能靠不变量重建。reconcile 内会重订、读 session.state
      // 与用量；历史由 runResync 那一支补齐（若曾有回合在跑）。
      if (this.run !== 'idle') {
        this.live.clear();
        void this.refreshHistory().catch((err) => this.fail(err));
      }
      void this.reconcile().catch((err) => this.fail(err));
    }, { signal });
    this.bridge.addEventListener('disconnected', () => {
      this.subscribed = undefined; this.setConnection(false);
      // 有回合在跑时不能说「重连就好」——这一页已经收不到任何事件了。
      // 标成 unreachable，轮询改走退避，界面明说状态未知。
      if (this.run !== 'idle') {
        this.setRun('unreachable');
        this.notice(UNREACHABLE_NOTICE);
      } else {
        this.notice('连接已断开，正在重连。已提交的任务继续在本地运行；不会自动重发命令。');
      }
    }, { signal });
    this.bridge.addEventListener('message', (event) => this.onMessage((event as CustomEvent<Message>).detail), { signal });
    el('auth-form').addEventListener('submit', (event) => { event.preventDefault(); void this.login(); }, { signal });
    el('composer').addEventListener('submit', (event) => { event.preventDefault(); void this.send(); }, { signal });
    // 单个 keydown 处理器，@ 菜单优先。
    // 曾经这里是两个监听：第一个无条件 requestSubmit()，第二个才想
    // preventDefault()——那时表单已经提交，半个查询（"@"）就被当成
    // 消息发出去了。合并不但修掉这个顺序问题，也避免再长出第三个。
    el<HTMLTextAreaElement>('prompt').addEventListener('keydown', (event) => {
      if (this.mention?.active) {
        if (event.key === 'ArrowDown') { event.preventDefault(); this.mention.move(1); return; }
        if (event.key === 'ArrowUp') { event.preventDefault(); this.mention.move(-1); return; }
        // Enter/Tab 一律消费：没有候选也绝不放行，否则 "@" 会被提交。
        if (event.key === 'Enter' || event.key === 'Tab') { this.mention.choose(); event.preventDefault(); return; }
        if (event.key === 'Escape') { event.preventDefault(); this.mention.hide(); return; }
      }
      if (this.commandMod?.commandsActive()) {
        if (event.key === 'ArrowDown') { event.preventDefault(); this.commandMod.moveCommand(1); return; }
        if (event.key === 'ArrowUp') { event.preventDefault(); this.commandMod.moveCommand(-1); return; }
        if (event.key === 'Enter' || event.key === 'Tab') { this.commandMod.chooseCommand(); event.preventDefault(); return; }
        if (event.key === 'Escape') { event.preventDefault(); this.commandMod.hideCommands(); return; }
      }
      if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); el<HTMLFormElement>('composer').requestSubmit(); }
    }, { signal });
    el<HTMLTextAreaElement>('prompt').addEventListener('input', () => {
      this.saveCurrentDraft();
      const val = el<HTMLTextAreaElement>('prompt').value;
      if (val.startsWith('/') && !val.includes(' ') && !this.commandsLoaded && this.sessionId && this.bridge.connected) {
        void this.loadCommands(false);
      } else {
        this.showCommands();
      }
      // @ 补全是增强功能：它出任何问题都不能挡住 updateControls，
      // 否则发送按钮与排队提示会停在一个错误状态上。
      try { this.mention?.refresh(); } catch (error) { console.warn('@ 补全刷新失败', error); }
      this.updateControls();
    }, { signal });
    // 目录选择器与「新建会话」按需加载（低频交互，不占首屏预算）。
    void import('./new-session').then((m) => { if (!this.abort.signal.aborted) m.wireDirectory(this.abort.signal); });
    el('new-form').addEventListener('submit', (event) => {
      event.preventDefault();
      void import('./new-session').then((m) => m.submitNewSession(this.newSessionHost())).catch((err) => this.fail(err));
    }, { signal });
    elOrNull('rename-form')?.addEventListener('submit', (event) => {
      event.preventDefault();
      void this.saveRename(event.currentTarget as HTMLElement).catch((err) => this.fail(err));
    }, { signal });
    el('session-search').addEventListener('input', () => {
      clearTimeout(this.searchTimer); const query = el<HTMLInputElement>('session-search').value.trim();
      this.searchTimer = setTimeout(() => void this.search(query), 250);
    }, { signal });
    el('model-select').addEventListener('change', () => void this.changeModel().catch((err) => this.fail(err)), { signal });
    this.wireAttachments();
    void this.wireMention();
    void this.wireLazy();
    // 会话默认（自动压缩 / 自动重试 / 运行中发送方式）是全局设置：
    // 改动时对当前已启动的会话立即生效，新会话在 ensureWorker 里按默认对齐。
    // 自动压缩有 Pi 读回字段；自动重试没有，只能 set 后不回读。
    el('default-auto-compaction').addEventListener('change', async (event) => {
      const enabled = (event.target as HTMLInputElement).checked;
      savePreference('auto-compaction', enabled ? '1' : '0');
      if (!this.sessionId) return;
      try {
        await this.command('session.set_auto_compaction', { enabled });
        this.notify(enabled ? '已开启自动压缩。' : '已关闭自动压缩。');
        // 回读：command() 内的预取状态刷新发生在 set 之前，不回读会停在旧值。
        await this.refreshState();
      } catch (err) { this.fail(err); void this.refreshState(); }
    }, { signal });
    el('default-auto-retry').addEventListener('change', (event) => {
      const enabled = (event.target as HTMLInputElement).checked;
      savePreference('auto-retry', enabled ? '1' : '0');
      if (!this.sessionId) return;
      void this.command('session.set_auto_retry', { enabled }).then(() => this.notify(enabled ? '已开启自动重试。' : '已关闭自动重试。')).catch((err) => this.fail(err));
    }, { signal });
    for (const option of document.querySelectorAll<HTMLInputElement>('input[name="default-queue-kind"]')) {
      option.addEventListener('change', () => {
        if (!option.checked) return;
        this.saveDefaultQueueKind(option.value === 'followUp' ? 'followUp' : 'steering');
        this.updateControls();
      }, { signal });
    }
    el('thinking-select').addEventListener('change', () => {
      const level = el<HTMLSelectElement>('thinking-select').value;
      const id = this.sessionId;
      this.thinkingBySession.set(id, level);
      // 「自动」= 不覆盖：不发命令，只记住本地偏好。Pi 没有对应的读回字段，
      // 因此不能用一次假 set 把状态「确认」下来。
      if (!level) { this.notify('思考强度已设为自动：由模型与 Pi 配置决定。'); return; }
      // 标记在途：期间到达的 session.state 带的是切换前的值，不能拿它
      // 重建下拉（见 thinkingPending 的说明）。按会话记，切走再切回也不会串。
      this.thinkingPending.add(id);
      void this.command('session.set_thinking', { level })
        .then(() => { if (this.sessionId === id) void this.refreshThinking(level); })
        .catch((err) => this.fail(err))
        .finally(() => { this.thinkingPending.delete(id); });
    }, { signal });
    el('title-form').addEventListener('submit', (event) => { event.preventDefault(); void this.topbar().then((m) => m.saveLocalTitle(this.host)).catch((err) => this.fail(err)); }, { signal });
    // 点击与快捷键均采用单点委托，避免在 document 上重复挂载多组监听。
    document.addEventListener('click', (event) => this.onClick(event), { signal });
    document.addEventListener('keydown', (event) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        void this.newSession().catch((err) => this.fail(err));
        return;
      }
      if (event.key === 'Escape') {
        for (const panel of ['panel-info', 'panel-title', 'panel-system', 'panel-tools', 'panel-mc', 'panel-goal']) {
          if (!el(panel).hidden) { this.toggleTopPanel(panel, false); return; }
        }
      }
    }, { signal });
    window.addEventListener('popstate', () => this.selectSession(new URL(location.href).searchParams.get('session') ?? '', '', '会话', false), { signal });
    document.addEventListener('visibilitychange', () => { if (!document.hidden && this.bridge.connected) void this.reconcile().catch((err) => this.fail(err)); }, { signal });
    document.addEventListener('htmx:beforeSwap', (event) => {
      const detail = (event as CustomEvent).detail as { target?: HTMLElement; xhr?: XMLHttpRequest; shouldSwap: boolean };
      const url = detail.xhr?.responseURL;
      if (!url) return;
      const response = new URL(url);
      // 按会话 ID 拒绝只是第一层：A→B→A 时两个代次共用同一个 URL，
      // 单看 URL 会放行旧代次的响应（U17/U18）。代次由 scope 记录，
      // 请求发起时一并登记，这里同时校验两者。
      if (detail.target?.id === 'turns') {
        const wanted = this.pendingHistory;
        const sameSession = response.pathname === this.historyPath(wanted.sessionId);
        const sameEpoch = wanted.epoch === this.scope.epoch && wanted.sessionId === this.scope.current;
        if (!sameSession || !sameEpoch) detail.shouldSwap = false;
        else if (detail.xhr?.status === 204 && detail.xhr.getResponseHeader('X-Session-Unsaved') === '1') {
          this.diskSession = false;
          el('unsaved-branch').hidden = false;
          detail.shouldSwap = false;
          // 会话未落盘：没有历史可显示，清掉切换时保留的上一个会话内容。
          el('turns').replaceChildren(); el('older-slot').replaceChildren();
        }
      }
      if (detail.target?.id === 'ext-dialog-slot' && response.searchParams.get('sessionId') !== this.sessionId) detail.shouldSwap = false;
    }, { signal });
    document.addEventListener('htmx:afterSwap', (event) => {
      const detail = (event as CustomEvent).detail as { target?: HTMLElement; elt?: HTMLElement; xhr?: XMLHttpRequest };
      const target = detail?.target;
      if (target?.id === 'packages-slot') this.packagesLoaded = detail.xhr?.status === 200 && !!target.querySelector('[data-packages-loaded]');
      if (target?.id === 'mcp-slot') this.mcpLoaded = detail.xhr?.status === 200 && !!target.querySelector('[data-mcp-loaded]');
      const inSessionList = target?.id === 'session-list' || (detail?.elt instanceof HTMLElement && !!detail.elt.closest('#session-list'));
      if (inSessionList) { this.markSelected(); this.finishSearch(detail?.xhr); }
      if (target?.id === 'ext-dialog-slot') this.openExtensionDialog();
      if (target?.id === 'turns') {
        const url = detail.xhr?.responseURL ? new URL(detail.xhr.responseURL) : undefined;
        if (url && (url.pathname !== this.historyPath(this.sessionId) || url.searchParams.has('before'))) return;
        this.diskSession = true; el('unsaved-branch').hidden = true;
        el('history-scope').hidden = !url?.searchParams.has('leafId');
        const marker = target.querySelector<HTMLElement>('[data-history-model-provider]');
        if (marker) {
          const provider = marker.dataset.historyModelProvider ?? '';
          const id = marker.dataset.historyModelId ?? '';
          this.historicalModel = provider && id ? { provider, id } : undefined;
          this.renderModel();
        }
        const focus = this.searchFocus;
        if (focus && focus.sessionId === this.sessionId && focus.epoch === this.scope.epoch && url?.searchParams.get('leafId') === focus.entryId) {
          const entry = Array.from(target.querySelectorAll<HTMLElement>('[data-search-entry-id]'))
            .find((node) => node.dataset.searchEntryId === focus.entryId);
          const turn = entry?.closest<HTMLElement>('[data-turn-id]');
          if (turn) {
            turn.classList.add('search-target'); turn.tabIndex = -1;
            turn.focus({ preventScroll: true }); turn.scrollIntoView?.({ block: 'center' });
          }
          this.searchFocus = undefined;
        }
      }
      if (target?.id === 'model-select') this.renderModel();
    }, { signal });
    document.addEventListener('htmx:responseError', (event) => {
      const xhr = (event as CustomEvent).detail?.xhr as XMLHttpRequest | undefined;
      // 历史请求失败：清掉切换时保留的上一个会话内容，别让它挂在新会话名下。
      if (xhr?.responseURL?.includes('/history')) { el('turns').replaceChildren(); el('older-slot').replaceChildren(); }
      if (xhr?.status === 401) { this.showLogin(); return; }
      if (xhr) { let message = `请求失败（${xhr.status}）`; try { message = text(record(record(JSON.parse(xhr.responseText)).error).message) || message; } catch { /* 保留状态码。 */ } this.fail(new Error(message)); }
    }, { signal });
    document.addEventListener('htmx:sendError', () => this.fail(new Error('无法读取页面内容，请检查桥的连接。')), { signal });
    document.addEventListener('submit', (event) => {
      const form = event.target as HTMLFormElement;
      if (form.matches('[data-extension-form]')) { event.preventDefault(); void this.answerDialog(form, (event as SubmitEvent).submitter as HTMLButtonElement | null); }
    }, { signal });
    // 低频核对可修复后台标签丢失的结束事件；不访问未运行的 Pi。
    // 间隔按运行态分档：空闲不轮询（没有要核对的东西），运行中 15 秒，
    // 订阅已断（unreachable）时走退避序列——旧实现是固定 15 秒硬拉，
    // 在事件流已断、任务仍在跑时会让进度条以固定节奏空转。
    this.poll = setInterval(() => this.pollTick(), 1_000);
    el<HTMLTextAreaElement>('prompt').value = readDraft(this.draftKey());
    void this.authenticate();
  }

  private async authenticate(): Promise<void> {
    try {
      const response = await fetch('api/v1/capabilities', { cache: 'no-store' });
      if (response.status === 401) { this.showLogin(); return; }
      if (!response.ok) throw new Error(`读取桥能力失败（${response.status}）`);
      const caps = await response.json() as Capabilities;
      if (caps.version !== 1 || !Array.isArray(caps.methods) || !['session.start','session.prompt','session.subscribe'].every((method) => caps.methods.includes(method as Method))) throw new Error('桥的协议或核心能力不兼容');
      this.capabilities = new Set(caps.methods);
      if (caps.limits?.wsRequestBytes) this.bridge.setMaxRequestBytes(caps.limits.wsRequestBytes);
      document.dispatchEvent(new CustomEvent('pi:capabilities', { detail: caps }));
      closeDialog('auth-dialog');
      this.refreshSessions(); window.htmx.trigger(document.body, 'models-refresh');
      if (this.sessionId) { el('welcome').hidden = true; el('chat-scroll').dataset.resetScroll = 'true'; void this.refreshHistory(); }
      this.bridge.connect();
    } catch (error) { this.fail(error); this.setConnection(false); }
  }
  private showLogin(): void { openDialog('auth-dialog'); }
  private async login(): Promise<void> {
    const input = el<HTMLInputElement>('bridge-token');
    const button = el<HTMLButtonElement>('auth-form').querySelector('button')!;
    button.disabled = true; el('auth-error').textContent = '';
    try {
      const response = await fetch('api/v1/auth', { method: 'POST', headers: { Authorization: `Bearer ${input.value}` } });
      if (!response.ok) throw new Error(response.status === 401 ? '令牌无效，请重试。' : `登录失败（${response.status}）`);
      input.value = ''; await this.authenticate();
    } catch (error) { el('auth-error').textContent = error instanceof Error ? error.message : '登录失败'; }
    finally { button.disabled = false; }
  }
  private request<T = unknown>(method: Method, params?: unknown, session = this.sessionId): Promise<T> {
    if (!this.capabilities.has(method)) return Promise.reject(new BridgeError('unsupported_method', `当前桥不支持 ${method}`));
    return this.bridge.request<T>(method, session, params, commandTimeout(method));
  }
  private async ensureWorker(scope: Scope = this.scope.current$()): Promise<Scope> {
    const oldId = this.sessionId;
    if (!oldId && !this.cwd) { await this.newSession(); throw new Error('请先选择工作目录，再发送消息。'); }
    // 「会话默认」（自动压缩/自动重试/运行中发送方式）在启动时对齐：
    // 每个新拉起的工作进程先按默认设置一次，之后的改动即时下发。
    const autoCompaction = readPreference('auto-compaction') !== '0';
    const autoRetry = readPreference('auto-retry') === '1';
    const info = await this.request<WorkerInfo>('session.start', { cwd: this.cwd }, oldId);
    if (!scope.alive()) throw new Error('会话已切换，本条消息未发送；内容已保留，请手动重发。');
    let activeScope = scope;
    if (!oldId) {
      // Pi 分配新 ID 是本次发送自身的身份迁移；旧 scope 失效后必须
      // 交给新代次继续执行，不能误判为用户主动切换会话。
      this.scope.switchTo(info.sessionId);
      this.cancelSessionFragments();
      activeScope = this.scope.current$();
      this.sessionId = info.sessionId; this.cwd = info.cwd;
      document.body.dataset.sessionId = this.sessionId;
      document.dispatchEvent(new CustomEvent('pi:session-changed'));
      history.replaceState(null, '', `${location.pathname}?session=${encodeURIComponent(this.sessionId)}`);
    }
    this.cwd = info.cwd;
    const ready = this.subscribe(info.epoch);
    await ready;
    if (!activeScope.alive()) return activeScope;
    if (this.subscribed?.ready !== ready) throw new Error('工作进程已变化，请重试。');
    // 对齐默认设置：命令都固定发往本次启动的会话（失败不阻塞发送）。
    await this.request('session.set_auto_compaction', { enabled: autoCompaction }, activeScope.sessionId).catch(() => {});
    await this.request('session.set_auto_retry', { enabled: autoRetry }, activeScope.sessionId).catch(() => {});
    await this.refreshState(activeScope);
    // 启动后立刻取一次统计：上下文用量只有 worker 持有模型时才非空，
    // 等到第一轮 settled 才显示会让用户以为没有这个指标。
    void this.refreshUsage(activeScope);
    return activeScope;
  }
  /** refreshUsage 拉取会话统计，填充底栏用量与顶栏上下文占比。 */
  private refreshUsage(scope: Scope): void {
    if (!scope.alive()) return;
    void this.topbar().then((m) => m.renderUsage(this.host, scope.sessionId)).catch(() => {});
  }
  /**
   * command 把目标会话固定为发起时那一个。
   *
   * 以前是 await ensureWorker() 之后再用 this.request 的默认参数读
   * this.sessionId——等待期间切会话，操作就落到了新会话上（U03）。
   * 现在 target 在发起时取定，整条链路都显式传它。
   */
  private async command<T = unknown>(method: Method, params?: unknown, scope: Scope = this.scope.current$()): Promise<T> {
    const activeScope = await this.ensureWorker(scope);
    return this.request<T>(method, params, activeScope.sessionId);
  }
  // refreshState 读取一次会话状态并同步界面。
  // 只按会话作用域守卫：状态读取发生在已处理的事件之后，内容是更新的；
  // 若再用 seq 比较，一流式输出就会让刷新永远放弃，模型下拉停留在占位项。
  private async refreshState(scope: Scope = this.scope.current$()): Promise<void> {
    let state: State;
    try { state = await this.request<State>('session.state', undefined, scope.sessionId); } catch { return; }
    if (!scope.alive()) return;
    if (state.sessionName) this.sessionTitle = state.sessionName;
    this.applyStateModel(state);
    await this.refreshThinking(state.thinkingLevel);
    this.refreshQueueState(state);
  }
  private subscribe(epoch = ''): Promise<void> {
    // 会话 ID 跨空闲回收不变，订阅却只属于一代工作进程。发送和前台核对
    // 并发时等待同一份确认；换代、切会话或断线后旧确认失效。
    if (!this.sessionId) return Promise.resolve();
    if (this.subscribed && (!epoch || this.subscribed.epoch === epoch)) return this.subscribed.ready;
    const scope = this.scope.current$();
    const ready: Promise<void> = this.request<{ epoch?: string; seq?: number }>('session.subscribe', {}, scope.sessionId).then(ack => {
      if (!scope.alive() || this.subscribed?.ready !== ready) return;
      if (ack?.epoch) {
        this.subscribed.epoch = ack.epoch;
        this.cursor.begin(ack.epoch, ack.seq);
      }
      this.resetBackoff();
      void this.pullExtensionStatus(scope).catch(() => {});
    }, err => {
      if (this.subscribed?.ready === ready) this.subscribed = undefined;
      throw err;
    });
    this.subscribed = { epoch, ready };
    return ready;
  }
  // pullExtensionStatus 在订阅确认后补齐扩展状态行。
  // 桥把 setStatus 记在 worker 上（B36），所以页面加载、重订阅与
  // 重连后都能拿到已发生的状态行，不必等插件下次 setStatus。
  // 只补本地缺的 key：快照可能比已收到的 WS 增量旧，覆盖会让状态倒退。
  private async pullExtensionStatus(scope: Scope): Promise<void> {
    const data = await this.request<{ epoch?: string; statuses?: Record<string, string> }>('session.ext_status');
    if (!scope.alive() || (this.subscribed?.epoch && data.epoch !== this.subscribed.epoch)) return;
    for (const [key, value] of Object.entries(record(data.statuses))) {
      const line = text(value).slice(0, 2048);
      if (line && !this.statuses.has(key) && this.statuses.size < 64) this.statuses.set(key, line);
    }
    this.renderExtensions();
  }
  // 合并窗口：首个请求立即执行，随后进入冷却窗；窗口内的重复请求只记
  // 一次「待补」，窗口结束时若仍有积压就再执行一轮。效果是重订节奏被
  // 压到冷却窗一级，给主线程留出消费事件的时间，循环自行消散。
  private resyncAt = 0;
  private resyncTimer: ReturnType<typeof setTimeout> | undefined;
  private resyncPending = false;
  private static readonly RESYNC_COOLDOWN_MS = 1200;
  // resyncDeferred 在冷却窗口内时记下积压并返回 true。
  private resyncDeferred(): boolean {
    const now = Date.now();
    if (this.resyncTimer === undefined && now - this.resyncAt >= Workbench.RESYNC_COOLDOWN_MS) return false;
    this.resyncPending = true;
    return true;
  }
  // runResync 执行一轮「重读历史 + 重订阅」并开启新窗口。
  private runResync(): void {
    if (!this.bridge.connected) return;
    this.resyncAt = Date.now();
    void this.refreshHistory().catch((err) => this.fail(err));
    void this.reconcile().catch((err) => this.fail(err));
    clearTimeout(this.resyncTimer);
    this.resyncTimer = setTimeout(() => {
      this.resyncTimer = undefined;
      if (!this.resyncPending) return;
      this.resyncPending = false;
      // 补读期间可能已经收到新段落，实时层等回合结算后再交给历史接管。
      this.runResync();
    }, Workbench.RESYNC_COOLDOWN_MS);
  }

  // ---- 状态核对：按运行态分档的轮询与退避 ----
  //
  // 旧实现是一个固定的 15 秒 setInterval：只要 run !== 'idle' 就拉一次。
  // 问题在于「订阅断了但任务仍在跑」这个状态——事件流已经不提供任何信息，
  // 15 秒一次的核对却永远得到 busy=true，于是进度条以固定节奏空转，用户
  // 看不出是「任务真的在跑」还是「这一页已经失联」。
  //
  // 现在分三档：
  //   - idle：不轮询。没有要核对的回合，轮询只会制造无谓请求。
  //   - running/retrying/compacting/waiting_input：15 秒核对一次。事件流
  //     是主路径，轮询只兜「结算事件在途中丢失」。
  //   - unreachable：按 RECONNECT_DELAYS_MS 退避重试（1→2→5→10→15→30 秒）。
  //     每次失败把间隔拉长一档，成功一次就归零。
  private pollDue = 0;
  private backoffIndex = 0;
  /** resetBackoff 在收到权威事件或核对成功后归零退避。 */
  private resetBackoff(): void { this.backoffIndex = 0; }
  // schedulePoll 依据当前运行态安排下一次核对。
  // 与旧的固定间隔相比，这里的间隔是**状态相关**的：任务结束就不再轮询，
  // 失联则逐步退避，不会把「这一页看不到」伪装成「任务还在推进」。
  private schedulePoll(): void {
    if (this.run === 'idle') { this.pollDue = 0; return; }
    this.pollDue = Date.now() + this.pollDelay();
  }
  // pollDelay 返回当前应使用的间隔，并把游标推进一档。
  // 只有 unreachable 才退避：正常运行时 15 秒是稳定的兜底节奏，
  // 把它也拉长会让「结算事件丢了」的恢复越来越慢。
  private pollDelay(): number {
    if (this.run !== 'unreachable') return 15_000;
    const at = Math.min(this.backoffIndex, RECONNECT_DELAYS_MS.length - 1);
    // 下标由 Math.min 夹在数组范围内；这里仍给兜底值以满足
    // noUncheckedIndexedAccess，不依赖类型断言。
    const delay = RECONNECT_DELAYS_MS[at] ?? 30_000;
    this.backoffIndex = Math.min(this.backoffIndex + 1, RECONNECT_DELAYS_MS.length - 1);
    return delay;
  }
  // pollTick 是每秒一次的调度器：只在该核对时动作，空闲时什么都不做。
  // 用「一秒一跳 + 到期判断」而不是每次改状态都重设 setTimeout：
  // 后者在事件密集时会被反复清掉重设，核对可能永远排不上。
  private pollTick(): void {
    if (this.pollDue === 0 || document.hidden || !this.bridge.connected) return;
    if (Date.now() < this.pollDue) return;
    this.pollDue = 0;
    void this.reconcile().catch(() => {}).finally(() => {
      // 状态未变时 setRun 不会安排下一次核对。
      if (!this.pollDue) this.schedulePoll();
    });
  }
  private async reconcile(): Promise<void> {
    const scope = this.scope.current$();
    const prior = this.subscribed;
    // 核对失败不再冒泡成一条 toast：它是「这一页暂时看不到状态」，
    // 由 unreachable 状态与提示条表达。往上层抛会让每秒调度器刷出一串弹窗。
    let workers: WorkerInfo[];
    try {
      workers = await this.request<WorkerInfo[]>('worker.list', undefined, '');
    } catch {
      if (!scope.alive() || prior !== this.subscribed) return;
      this.markUnreachable();
      return;
    }
    if (!scope.alive() || prior !== this.subscribed) return;
    const worker = workers.find((w) => w.sessionId === this.sessionId);
    if (!worker) {
      // 工作进程不在了：任务不可能还在跑，明确回到就绪。
      this.subscribed = undefined;
      this.currentModel = undefined; this.modelUnavailable = false; this.renderModel();
      this.clearQueued();
      this.resetBackoff();
      this.setRun('idle'); return;
    }
    this.cwd = worker.cwd;
    const ready = this.subscribe(worker.epoch);
    await ready;
    if (!scope.alive() || this.subscribed?.ready !== ready) return;
    // 运行态的权威来源是事件流。读状态期间若运行态已被事件改写，就不要再按快照
    // 回写：刷新页面或切入一个正在输出的会话时，读 state 期间必然有流式事件到达，
    // 早先按 cursor.seq 整体放弃，运行态永远回不到「运行中」——中止按钮不出现，
    // 而「释放工作进程」又被桥以 busy 拒绝，用户再也停不掉这个会话（refreshState
    // 早就记过这条教训：「一流式输出就会让刷新永远放弃」）。
    // 判据是「运行态有没有被改写」，不是「事件流有没有动」：纯粹的流式增量
    // （message_update 等）不改运行态，不会误伤这次恢复；而读状态期间若已收到
    // 权威的收尾事件（agent_settled/agent_end），迟到的快照也不会把已结束的会话
    // 重新显成「运行中」。
    const runBefore = this.run;
    let state: State;
    try {
      state = await this.request<State>('session.state');
    } catch {
      if (!scope.alive() || this.subscribed?.ready !== ready) return;
      this.markUnreachable();
      return;
    }
    if (!scope.alive() || this.subscribed?.ready !== ready) return;
    // 核对成功：退避归零，下一次失败又从最短间隔开始。
    this.resetBackoff();
    const wasBusy = this.run !== 'idle';
    const busy = state.isStreaming || state.isCompacting || (state.pendingMessageCount ?? 0) > 0;
    // 只在运行态没有被事件改写时才按快照回写，避免迟到的快照盖掉权威事件。
    if (this.run === runBefore) {
      // 从 unreachable 恢复时也走这里：快照是权威的，任务若已结束就回到就绪，
      // 不把「失联」当成一个需要用户手动解除的状态。
      this.setRun(busy ? (state.isCompacting ? 'compacting' : 'running') : 'idle');
    }
    // 刷新后历史 queue_update 已不在重放窗口内：至少按 Pi 报告的条数据实显示，
    // 不猜正文（本地有 queue_update 正文时 setQueued 已渲染，这里不覆盖）。
    this.pendingCount = state.pendingMessageCount ?? 0;
    if (!this.queued.steering.length && !this.queued.followUp.length) this.renderQueued();
    if (state.sessionName) this.sessionTitle = state.sessionName;
    this.applyStateModel(state);
    if (wasBusy && !busy) await this.settled();
    else {
      // 提示条按「当前是否还需要它」清空：
      // - 失联提示只要核对成功就该撤——无论任务是否仍在跑，我们都已知晓状态；
      // - 订阅已结束的临时提示仍保留到回合结束（既有语义，见 settled）。
      const notice = el('connection-notice').textContent ?? '';
      if (isUnreachableNotice(notice) || (!busy && isSubscriptionNotice(notice))) this.notice('');
    }
    await this.refreshThinking(state.thinkingLevel);
    this.refreshQueueState(state);
    // 降级轮询（unreachable 期间的退避重试）也刷新用量：否则上下文占比与
    // 消息数会一直停在失联前的那一刻，用户无从判断任务是否还在推进。
    // 正常路径的结算与周期核对不需要它，多一次请求没有收益。
    if (runBefore === 'unreachable' || this.run === 'unreachable') this.refreshUsage(scope);
    await this.refreshDialogs();
  }
  /**
   * markUnreachable 记录「这一页暂时看不到任务状态」。
   *
   * 只有在本来就有回合在跑时才进入 unreachable：空闲会话核对失败
   * 不该把界面说成「任务可能仍在后台运行」。进入后不再每 15 秒硬拉，
   * 改由 schedulePoll 按退避序列重试（见 RECONNECT_DELAYS_MS）。
   */
  private markUnreachable(): void {
    if (this.run === 'idle') return;
    this.setRun('unreachable');
    this.notice(UNREACHABLE_NOTICE);
    // setRun 只在状态**变化**时排下一轮；连续失败时状态已经是 unreachable，
    // 若不再排一次，pollDue 会停在 0 上——轮询就此永久停摆，界面永远
    // 停在「状态未知」，连恢复都等不到。
    this.schedulePoll();
  }
  private selectSession(id: string, cwd: string, title: string, push = true, entryId = '', persisted = true): void {
    // 注意：这里刻意不重置 pendingHistory。它记录的是「最近一次发起的历史
    // 请求」的归属，切换会话后代次已变，迟到的旧响应会被 beforeSwap 拒绝；
    // 若在这里改写成当前值，就识别不出「切换前发起、切换后才到达」的响应。
    this.saveCurrentDraft(); const previous = this.sessionId; this.scope.switchTo(id);
    this.cancelSessionFragments();
    this.searchFocus = entryId ? { sessionId: id, entryId, epoch: this.scope.epoch } : undefined;
    if (previous && this.bridge.connected) void this.request('session.unsubscribe', undefined, previous).catch(() => {});
    this.sessionId = id; this.subscribed = undefined; this.cwd = cwd; this.diskSession = !!id && persisted; this.cursor.reset(); this.live.clear();
    // 排队消息属于上一个会话：切换后立即清空，新的 queue_update / state 会补上。
    this.clearQueued();
    this.currentModel = undefined; this.historicalModel = undefined; this.modelIntent = undefined; this.modelUnavailable = false;
    const modelSelect = el<HTMLSelectElement>('model-select');
    modelSelect.querySelectorAll('option[data-runtime-model]').forEach((option) => option.remove());
    this.renderModel();
    this.statuses.clear(); this.widgets.clear(); this.renderExtensions();
    this.commands = []; this.commandsLoaded = false;
    this.mention?.hide(); this.commandMod?.hideCommands();
    // 切会话清空旧会话的用量、本地标题草稿并收起与会话绑定的顶栏面板，避免把上个会话的数据挂在新会话上。
    this.contextWindow = 0;
    const usage = elOrNull('usage'); if (usage) usage.textContent = '';
    const ctx = elOrNull('context-usage'); if (ctx) { ctx.hidden = true; ctx.textContent = ''; ctx.title = ''; }
    const localTitle = elOrNull<HTMLInputElement>('local-title'); if (localTitle) localTitle.value = '';
    for (const pid of ['panel-info', 'panel-title', 'panel-system', 'panel-tools']) {
      const node = elOrNull(pid);
      if (node && !node.hidden) node.hidden = true;
      document.querySelector(`[data-action="${pid}"][aria-controls="${pid}"]`)?.setAttribute('aria-expanded', 'false');
    }
    // 切到「会加载磁盘历史」的会话时**不同步清空 #turns**：清空会让内容高度骤降到 0，
    // 滚动条随之消失、scrollTop 被夹到 0，随后历史填入又跳到底部——这一「塌缩到顶再
    // 落底」正是切换会话时的闪烁。留着旧内容等 htmx 原子替换，高度与滚动条都不中断。
    // 仅在没有历史可载（无会话 / 未落盘）时才清空；历史请求失败或服务端回「未落盘」
    // 时会在对应分支补清，避免上一个会话的内容留在新会话名下。
    el('ext-dialog-slot').replaceChildren();
    if (!(id && this.diskSession)) { el('turns').replaceChildren(); el('older-slot').replaceChildren(); }
    el('history-scope').hidden = true; el('unsaved-branch').hidden = !id || persisted;
    // 编辑横幅属于上一个会话的叶子位置，切换后必须清掉。
    el('edit-scope').hidden = true;
    el('welcome').hidden = !!id; this.sessionTitle = title;
    // 发送进行中不覆盖输入框：那条消息还没发出去，切换会话后
    // 用户要能在这里继续重发（U13）。其余情况照常载入目标会话草稿。
    // 附件按会话隔离：上一会话的图片不能留在新会话里被发送出去（U01）。
    this.clearAttachments();
    // 思考强度按会话记住；没有记录时显示「自动」。
    const rememberedThinking = this.thinkingBySession.get(id);
    const thinkingSelect = el<HTMLSelectElement>('thinking-select');
    thinkingSelect.value = rememberedThinking && Array.from(thinkingSelect.options).some((option) => option.value === rememberedThinking) ? rememberedThinking : '';
    if (!this.sending) el<HTMLTextAreaElement>('prompt').value = readDraft(this.draftKey());
    document.body.dataset.sessionId = id;
    document.dispatchEvent(new CustomEvent('pi:session-changed'));
    this.setRun('idle'); this.notice(''); closeMobileSidebar();
    // URL 里的路径部分要保留：设备前缀部署时文档在 `/d/{id}/`，
    // 写死 `/?session=…` 会把地址栏（以及之后的相对解析）拽回根路径（B54）。
    if (push) {
      const path = location.pathname;
      history.pushState(null, '', id ? `${path}?session=${encodeURIComponent(id)}` : path);
    }
    this.markSelected(); el('chat-scroll').dataset.resetScroll = 'true';
    if (id && this.diskSession) void this.refreshHistory(entryId);
    // 文件树常驻侧栏，但 Workspace 是懒加载的：已装载时统一由 workspace.setCwd 同步
    // （避免重复触发 files-refresh）；尚未装载时直接把新目录交给片段。
    if (this.workspace) {
      this.workspace.setCwd(this.cwd);
    } else {
      const filesPath = elOrNull<HTMLInputElement>('files-path');
      if (filesPath && filesPath.value !== this.cwd) {
        filesPath.value = this.cwd;
        window.htmx.trigger(document.body, 'files-refresh');
      }
    }
    // 目标与工作区/会话绑定：切换会话时把当前 id 交给目标片段并刷新，
    // 让输入栏上方的目标徽标立刻反映这个会话是否有聚焦目标。
    const goalSession = elOrNull<HTMLInputElement>('goal-session');
    if (goalSession) goalSession.value = id;
    window.htmx.trigger(document.body, 'goal-refresh');
    this.syncNewSessionButton();
    // 连上之后补一次：页面可能在 ?session= 之外打开，也可能一个会话都没选。
    void this.reconcile().then(() => {
      const pathInput = elOrNull<HTMLInputElement>('files-path');
      if (!pathInput || pathInput.value) return;
      void this.bridge.request<{ roots: string[] }>('files.roots', undefined, '').then((data) => {
        const first = data.roots[0] ?? '';
        if (first && !pathInput.value) {
          pathInput.value = first;
          window.htmx.trigger(document.body, 'files-refresh');
        }
      }).catch(() => { /* 读不到根时留空提示，不打扰用户 */ });
    }).catch(() => { /* reconcile 自己会报错 */ });
  }
  /** 惰性获取 MCP 编辑器（按需分块，不占首屏预算）。 */
  private async mcpEditor(): Promise<import('./mcp').McpEditor> {
    if (!this.mcp) {
      const { McpEditor } = await import('./mcp');
      this.mcp = new McpEditor(this.bridge, (err) => this.fail(err));
    }
    return this.mcp;
  }
  /** 打开「设置与扩展」并切换到指定分节。模型配置不在这里：它由顶栏与
      * 输入框下方的模型选择器负责，设置面板只管本机外观与已装扩展。 */
  private openSettings(section: string): void {
    const dialog = document.getElementById('settings-dialog') as HTMLDialogElement | null;
    if (!dialog) return;
    for (const item of document.querySelectorAll<HTMLElement>('[data-settings-section]')) {
      const active = item.dataset.settingsSection === section;
      if (active) item.setAttribute('aria-current', 'page'); else item.removeAttribute('aria-current');
    }
    for (const panel of document.querySelectorAll<HTMLElement>('[data-settings-panel]')) {
      panel.hidden = panel.dataset.settingsPanel !== section;
    }
    const sub = document.getElementById('settings-sub');
    if (sub) sub.textContent = section === 'extensions' ? '已安装的包' : section === 'mcp' ? 'MCP 服务器' : '外观与对话';
    openDialog('settings-dialog');
    if (section === 'extensions') window.htmx.trigger(document.body, 'packages-refresh');
    if (section === 'mcp') window.htmx.trigger(document.body, 'mcp-refresh');
    // 「会话默认」控件是全局偏好：每次打开设置时按偏好回显，
    // 避免显示值与实际生效的偏好两处各说各话。
    if (section === 'general') this.syncDefaultControls();
  }

  // newSession 打开「新建会话」对话框（逻辑在按需分块 new-session.ts）。
  private async newSession(): Promise<void> {
    const m = await import('./new-session');
    await m.openNewSession(this.newSessionHost());
  }
  private newSessionHost(): import('./new-session').Host {
    return {
      request: (method, params, session) => this.request(method, params, session),
      selectSession: (id, cwd, title) => this.selectSession(id, cwd, title),
      currentCwd: () => this.cwd,
      firstDirectory: () => !this.sessionId && !this.cwd,
      selectedModel: () => this.selectedModel(),
      applyModelIntent: (model) => { this.modelIntent = model; this.renderModel(); },
      saveDraft: (key, text) => saveDraft(key, text),
      updateControls: () => this.updateControls(),
      syncButton: () => this.syncNewSessionButton(),
      fail: (error) => this.fail(error),
    };
  }
  /** 侧栏按钮上的路径展示。家目录缩写不在客户端做：桥没有暴露 home，
      * 而猜一个前缀会把别人的路径改错。超长路径由 CSS 做左省略，
      * 保留最有信息量的尾部（与 Pi Web 的 PathLabel 同一手法）。 */
  private displayPath(path: string): string {
    return path || '新建会话';
  }

  /** 侧栏「新建会话」按钮显示当前工作目录。 */
  private syncNewSessionButton(): void {
    const label = document.getElementById('new-session-cwd');
    const button = document.getElementById('new-session-btn');
    if (!label || !button) return;
    label.textContent = this.displayPath(this.cwd);
    button.title = this.cwd || '新建会话';
  }
  private async send(): Promise<void> {
    const input = el<HTMLTextAreaElement>('prompt'); const message = input.value.trim();
    if (!message) return;
    // trim 不会去掉零宽/格式字符：整条只有它们时消息会渲染成一个空白气泡，
    // 这里明确拒绝（而不是静默——按钮是亮的，用户需要知道为什么没发出去）。
    if (!hasVisibleText(message)) { this.notify('内容只有不可见字符，未发送。', 'warning'); return; }
    if (this.sending) {
      // 发送进行中再次提交：不能静默吞掉——用户无法区分「上一条仍在发」与
      // 「点击没反应」。注意可达路径是**回车提交**：disabled 的按钮不会派发
      // click，但表单提交不受按钮禁用限制，所以「灰着按钮再敲回车」会走到这里。
      // 输入内容保持原样，用户不会丢掉刚写的东西。
      this.notify('上一条消息仍在发送中，请稍候。', 'warning');
      return;
    }
    // sending 置真之后到 finally 之间不得有未受保护的取值：一旦抛错，
    // sending 会永久为真，按钮永久置灰，之后每次点击都被静默吞掉。
    this.sending = true; this.updateControls();
    // 排队意图必须在 ensureWorker 之前取：它会刷新会话状态，
    // 而刷新会把单选按钮重置成 Pi 的当前值，晚一步读就丢了用户的选择。
    const busy = this.run !== 'idle';
    const queuedKind = busy ? this.defaultQueueKind() : undefined;
    const selectedModel = this.selectedModel();
    try {
      const scope = this.scope.current$(); const draftKey = this.draftKey();
      const activeScope = await this.ensureWorker(scope);
      if (!activeScope.alive()) {
        // 会话已切换：不能把消息投到新会话（U13），也不静默丢弃。
        // 抛出而不是 return，让 catch 统一给出可见提示；输入与附件未清空。
        throw new Error('会话已切换，本条消息未发送；内容已保留，请手动重发。');
      }
      if (!busy) {
        if (selectedModel) {
          await this.request('session.set_model', { provider: selectedModel.provider, modelId: selectedModel.id }, activeScope.sessionId);
          if (!activeScope.alive()) throw new Error('会话已切换，本条消息未发送；内容已保留，请手动重发。');
          this.modelIntent = undefined; this.modelUnavailable = false;
          this.selectModel(selectedModel.provider, selectedModel.id);
        } else if (this.modelUnavailable) {
          throw new Error('当前会话没有可用模型。请配置模型或从列表中选一个可用模型后重试；消息仍保留在输入框。');
        }
        // 「自动」不发送 set_thinking：那是「不覆盖」的语义，不是某个具体等级。
        const level = this.thinkingChoice();
        if (level) {
          await this.request('session.set_thinking', { level }, activeScope.sessionId).catch(() => {});
          if (!activeScope.alive()) throw new Error('会话已切换，本条消息未发送；内容已保留，请手动重发。');
        }
        this.live.begin(message); this.setRun('running'); el('welcome').hidden = true;
      }
      const images = this.attachments;
      // 发送前按 base64 总量校验：超出预算时超限帧会直接断开 WS 连接，
      // 那比一条可读的错误提示糟得多（U05）。
      const wireBytes = images.reduce((sum, item) => sum + item.data.length, 0);
      if (wireBytes > WIRE_BUDGET) {
        throw new Error(`附件总体积超过 ${Math.floor(WIRE_BUDGET / 1024 / 1024)} MB，请减少图片或压缩后重试。`);
      }
      // 目标会话固定为发起时那一个：等待期间切换也不改投（U13）。
      if (busy && queuedKind) await this.sendQueued(message, queuedKind, images, activeScope);
      else await this.request('session.prompt', { text: message, ...(images.length ? { images: toWire(images) } : {}) }, activeScope.sessionId);
      if (!activeScope.alive()) return;
      // 消息已从跳转后的位置发出：分叉落定，编辑横幅与一次性旧报错可以收了。
      el('edit-scope').hidden = true;
      const curNotice = el('connection-notice').textContent ?? '';
      if (curNotice && curNotice !== ABORT_PENDING_NOTICE && !isSubscriptionNotice(curNotice) && !isUnreachableNotice(curNotice)) this.notice('');
      if (input.value.trim() === message) input.value = '';
      saveDraft(draftKey, ''); this.saveCurrentDraft();
      this.clearAttachments();
      if (busy) this.notify('消息已排队');
      void this.refreshThinking().catch((err) => this.fail(err));
    } catch (error) { this.fail(error); if (this.bridge.connected) void this.reconcile().catch(() => {}); }
    finally { this.sending = false; this.updateControls(); }
  }
  private onMessage(message: Message): void {
    if (message.kind === 'response') return;
    if (message.event === 'terminal.output' || message.event === 'bridge.terminal_closed') { this.workspace?.event(message); return; }
    // 忙闲广播是全局的（不属于任何会话），要在 sessionId 守卫之前处理：
    // 侧栏要在别的会话、别的浏览器里也显示「运行中」转圈。
    if (message.kind === 'control' && message.event === 'bridge.workers_changed') {
      this.applyRunning(record(message.data).running);
      return;
    }
    if (message.sessionId !== this.sessionId) return;
    if (message.kind === 'control') {
      if (message.event === 'bridge.subscription_closed') {
        // 提示保留到状态核对结束；重订与重读走同一合并窗口，订阅被反复
        // 终止时不得形成高频循环（见 runResync）。
        // 原因只有 queue_full：权威帧积压到硬上限，说明本页已长时间没有
        // 读取事件。带上原因，用户与日志才能对上桥侧那条 WARN。
        this.subscribed = undefined;
        if (this.run !== 'idle') this.notice(subscriptionClosedNotice(record(message.data).reason));
        if (this.resyncDeferred()) return;
        this.runResync();
      }
      return;
    }
    const event = message as EventMessage;
    if (!this.cursor.accept(event.epoch, event.seq)) return;
    // 收到权威事件说明实时流已恢复：退避归零，下次失联又从最短间隔重试。
    this.resetBackoff();
    if (event.event === 'worker.exited' || (event.event === 'bridge.worker_state' && ['stopped', 'failed'].includes(text(record(event.data).status)))) {
      this.subscribed = undefined; this.setRun('idle'); return;
    }
    if (event.event === 'bridge.event_omitted') {
      // 只缺少这一帧：订阅和游标仍有效，重订反而会错过紧随其后的增量。
      if (this.resyncDeferred()) return;
      this.notice('有事件因体积被省略，已重新读取历史以补齐内容。');
      this.runResync();
      void this.refreshDialogs().catch((err) => this.fail(err));
      return;
    }
    if (event.event !== 'pi.event') return;
    const data = record(event.data);
    if (!this.subscribed && data.type !== 'agent_settled') return;
    // queue_update 的 steering/followUp 各含**完整队列**：运行中发送的消息
    // 进了队列就从输入框消失，这里据实把它们列出来（只读）。
    if (data.type === 'queue_update') this.setQueued(data);
    // 会话被改名（Pi 的 set_session_name，也可能来自 /mcp 等外部会话）：
    // 侧栏标题由服务端渲染，必须重新拉一次列表；否则本地只更新了 sessionTitle，
    // 侧栏仍显示旧名（「改名不生效」的另一半原因，桥侧那半是索引缓存）。
    if (data.type === 'session_info_changed') this.onSessionRenamed(text(data.name));
    // 收尾只认 agent_settled（一次用户回合的最终结束）。agent_end 不用：它是
    // 每次**子运行**的收尾，一个用户回合内可因自动压缩/续跑出现多次，拿它判结束
    // 会在半途把界面切回就绪（中止按钮消失，反而停不掉会话）。事件丢失时的兜底
    // 由 reconcile 轮询承担——它读 Pi 的真实状态，能双向纠正（见 reconcile）。
    this.setRun(runStateAfter(this.run, data));
    if (data.type === 'agent_start' && el('live').hidden) this.live.begin();
    this.live.event(data);
    if (data.type === 'agent_settled') void this.settled().catch((err) => this.fail(err));
    if (data.type === 'extension_ui_request') this.extension(data);
  }
  private async settled(): Promise<void> {
    this.setRun('idle'); this.live.finish(); this.diskSession = true;
    const notice = el('connection-notice').textContent ?? '';
    if (notice === ABORT_PENDING_NOTICE || isSubscriptionNotice(notice) || isUnreachableNotice(notice)) this.notice('');
    const id = this.sessionId;
    await this.refreshHistory();
    if (id !== this.sessionId) return;
    // 刷新期间排队消息可能已经启动了下一轮（settled → 队列续跑之间没有
    // 用户操作）：此时清实时层会把新一轮刚画上的内容抹掉，是双重显示与
    // 「空白用户消息」的来源之一。只有仍空闲时才清。
    if (this.run === 'idle' && el('turns').querySelector('[data-turn-id]')) this.live.clear();
    this.refreshSessions();
    await this.refreshUsage(this.scope.current$());
    // 一轮结束：目标状态可能刚变化（创建/完成/暂停/新任务），刷新徽标与面板。
    window.htmx.trigger(document.body, 'goal-refresh');
  }
  // gotoLeaf 查看指定分支。leafId 为空表示回到磁盘上可恢复的当前分支。
  // 这只是查看，不改 Pi 的状态；要真正确认一个分支仍然走「从此处分支」。
  private gotoLeaf(leafId: string): void {
    if (!this.sessionId || !this.diskSession) return;
    // 与 refreshHistory 同一条通道：归属登记、in-flight 合流与冷却窗口
    // 都复用，分支视图不会与主历史并发交换（两个响应都会覆盖 #turns）。
    void this.refreshHistory(leafId)
      .then(() => { if (leafId) this.notify(`已切换到分支 ${leafId.slice(0, 8)} 的视图`); })
      .catch((error) => this.fail(error));
  }
  // forkFrom 是「新建会话」的唯一实现：回合上的按钮与分支导航面板都走
  // 这里。曾经两处各写一遍，后写的那份还少了对话框关闭，于是从面板
  // fork 成功后弹窗不消失。它让 Pi 把所选位置之前的历史复制进一个新
  // 会话文件，当前会话不受影响；要留在原会话继续编辑请用 editHere。
  private async forkFrom(entryId: string): Promise<void> {
    if (!entryId) { this.notify('缺少要分支的条目 ID', 'warning'); return; }
    try {
      const result = record(await this.command('session.fork', { entryId }));
      const id = text(result.sessionId);
      if (!id) { this.notify('Pi 没有返回新会话 ID', 'warning'); return; }
      this.selectSession(id, this.cwd, '分支会话', true, '', result.persisted !== false);
      const input = el<HTMLTextAreaElement>('prompt');
      input.value = text(result.text);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.focus();
      closeDialog('branch-dialog');
    } catch (error) { this.fail(error); }
  }
  // 低频会话结构操作（「从此处编辑」的会话内跳转、删除会话）在独立
  // 分块里按需加载（与 branch/models 同一策略），不占首屏预算。
  // openRename 打开行内重命名对话框，带入当前标题。
  private openRename(id: string, title: string): void {
    this.renameTarget = id;
    el<HTMLInputElement>('rename-input').value = title;
    openDialog('rename-dialog');
    const input = el<HTMLInputElement>('rename-input');
    input.focus();
    input.select();
  }
  private async saveRename(source: HTMLElement): Promise<void> {
    const name = el<HTMLInputElement>('rename-input').value.trim();
    if (!name || !this.renameTarget) { closeDialog('rename-dialog'); return; }
    const target = this.renameTarget; this.renameTarget = '';
    try {
      await this.sessionAction('rename', source, target, name);
    } finally { closeDialog('rename-dialog'); this.renameTarget = ''; }
  }
  private async sessionAction(kind: string, button: HTMLElement, targetId = '', name = ''): Promise<void> {
    const scope = this.scope.current$();
    const { run } = await import('./session-actions');
    await run(kind, {
      command: (m, p) => this.command(m, p, scope),
      request: (m, p, s) => this.request(m, p, s === undefined ? '' : s),
      refreshHistory: this.refreshHistory.bind(this),
      selectSession: this.selectSession.bind(this),
      refreshSessions: this.refreshSessions.bind(this),
      fail: this.fail.bind(this),
      notify: this.notify.bind(this),
      alive: () => scope.alive(),
      sessionId: targetId || this.sessionId,
      cwd: this.cwd,
      name,
    }, button);
  }
  private historyPath(sessionId: string): string {
    return absoluteUrl(`ui/sessions/${encodeURIComponent(sessionId)}/history`).pathname;
  }
  private async refreshHistory(leafId = ''): Promise<void> {
    if (!this.sessionId || !this.diskSession) return;
    if (this.historyLoading === this.sessionId) {
      // 同会话已有请求在飞：不并发（多个响应都会交换，视图会来回跳）。
      // 记下待补（含最新请求的 leafId），完成后按最新意图再读一次。
      this.historyRefreshPending = { leafId };
      return;
    }
    const id = this.sessionId; this.historyLoading = id;
    // 归属随请求一起登记，beforeSwap 才能拒绝旧代次的响应（U17/U18）。
    this.pendingHistory = { sessionId: id, epoch: this.scope.epoch };
    const query = leafId ? `?leafId=${encodeURIComponent(leafId)}` : '';
    try { await window.htmx.ajax('get', `ui/sessions/${encodeURIComponent(id)}/history${query}`, { target: '#turns', swap: 'innerHTML' }); }
    finally {
      if (this.historyLoading === id) this.historyLoading = '';
      if (this.historyRefreshPending && this.sessionId === id) {
        const next = this.historyRefreshPending;
        this.historyRefreshPending = null;
        void this.refreshHistory(next.leafId).catch((err) => this.fail(err));
      }
    }
  }
  private refreshSessions(): void {
    // 搜索结果与普通列表共用 #session-list；刷新列表说明已经退出搜索。
    this.searchQuery = '';
    const searchInput = elOrNull<HTMLInputElement>('search-query');
    if (searchInput) searchInput.value = '';
    window.htmx.trigger(document.body, 'sessions-refresh');
  }
  private markSelected(): void {
    for (const link of document.querySelectorAll<HTMLElement>('[data-session]')) {
      link.classList.toggle('selected', link.dataset.session === this.sessionId);
      if (link.dataset.session === this.sessionId && !this.cwd) { this.cwd = link.dataset.cwd ?? ''; this.sessionTitle = link.dataset.title ?? '会话'; }
    }
    el('session-count').textContent = String(document.querySelectorAll('[data-session]').length);
    // 直接打开 ?session=…（刷新、分享链接、从别处跳回）不会经过 selectSession，
    // 侧栏文件树就停在空路径上——服务端回退到第一个工作区根，列出的不是这个
    // 会话的目录。这里补一次，只在文件区还没目录时才推，不覆盖用户手动浏览的位置。
    const filesPath = document.getElementById('files-path') as HTMLInputElement | null;
    if (filesPath && !filesPath.value && this.cwd) {
      // 有 Workspace 就走它的 setCwd：它同时更新自己的「当前目录」，
      // 否则它的迟到响应守卫会把这次响应当成旧目录的（见 workspace.ts）。
      if (this.workspace) this.workspace.setCwd(this.cwd);
      else { filesPath.value = this.cwd; window.htmx.trigger(document.body, 'files-refresh'); }
    }
  }
  private async search(query: string): Promise<void> {
    if (!query) { this.refreshSessions(); return; }
    // 搜索结果是「数据 → HTML」，交给桥渲染（/ui/search），
    // 前端只用 htmx 把片段换进去。之前在这里用 createElement 搭
    // 列表，等于把后端的排版抄了一份。
    this.searchQuery = query;
    el<HTMLInputElement>('search-query').value = query;
    window.htmx.trigger(document.body, 'search-refresh');
  }
  /** finishSearch 只在 /ui/search 响应落地时核对：若用户已清空搜索框，切回完整列表；不响应 ui/sessions 以避免循环刷新。 */
  private finishSearch(xhr?: XMLHttpRequest): void {
    const url = xhr?.responseURL;
    if (!url || new URL(url, location.href).pathname !== absoluteUrl('ui/search').pathname) return;
    const current = el<HTMLInputElement>('session-search').value.trim();
    if (!current && this.searchQuery) { clearTimeout(this.searchTimer); this.refreshSessions(); }
  }
  private async refreshThinking(selected?: string): Promise<void> {
    if (!this.sessionId) return; const id = this.sessionId;
    const levels = await this.request<string[]>('session.thinking_levels');
    if (id !== this.sessionId) return;
    const select = el<HTMLSelectElement>('thinking-select');
    // “自动”不是 Pi 的等级，而是“不覆盖”的 UI 语义：不发送 set_thinking，
    // 由 Pi 按 settings 的 defaultThinkingLevel 与模型自身能力决定。
    const remembered = this.thinkingBySession.get(id);
    // 优先级：在途切换 > 服务端值 > 本地记忆 > 当前显示。
    //
    // 为什么在途切换压过服务端值：切换是异步的，change 之后的下一次
    // session.state 常常先回来，带的是**切换前**的等级（Pi 还没处理完
    // set_thinking）。把它当权威就会把用户刚做的选择弹回去——表现正是
    // 「第一次切换弹回来、第二次才生效」。
    // 命令返回后（thinkingPending 清掉）服务端重新成为权威：外部改了它，
    // 界面必须跟随，不能一直咬住本地记忆。
    const current = this.thinkingPending.has(id)
      ? (remembered ?? select.value)
      : (selected ?? remembered ?? select.value);
    select.replaceChildren(new Option('自动', ''), ...levels.map((level) => new Option(level, level)));
    select.value = levels.includes(current) ? current : '';
    select.disabled = this.run !== 'idle' || !levels.length;
  }
  // 思考强度按会话记住上次选择：Pi 不提供“未设置”的读回字段，
  // 界面只能用本机会话级偏好表达“自动”，不能假装知道 Pi 的实时值。
  private thinkingChoice(): string { return el<HTMLSelectElement>('thinking-select').value; }
  // 顶栏面板按需加载：首屏不承担这段代码，点击/提交时才 import。
  private topbar(): Promise<typeof import('./topbar')> { return import('./topbar'); }
  private toggleTopPanel(target: string, force?: boolean): void {
    void this.topbar().then((m) => m.toggle(this.host, target, force)).catch((err) => this.fail(err));
  }
  // topbarHost 把顶栏面板需要的最小能力交给独立模块，避免把面板逻辑留在首屏包内。
  /** title 暴露当前会话名，供测试与重命名流程读取。 */
  title(): string { return this.sessionTitle; }

  private get host(): TopbarHost {
    return {
      sessionId: () => this.sessionId,
      cwd: () => this.cwd,
      busy: () => this.run !== 'idle',
      modelLabel: () => this.currentModel ? `${this.currentModel.id} · ${this.currentModel.provider}` : (this.modelUnavailable ? '当前不可用' : '未选择'),
      contextWindow: () => this.contextWindow,
      setContextWindow: (value) => { this.contextWindow = value; },
      thinking: () => el<HTMLSelectElement>('thinking-select').value,
      setTitle: (title) => { this.sessionTitle = title; },
      request: (method, params, session) => this.request(method, params, session),
      notify: (message, kind) => this.notify(message, kind),
      fail: (error) => this.fail(error),
      refreshState: () => this.refreshState(),
    };
  }
  private selectedModel(): { provider: string; id: string } | undefined {
    const option = el<HTMLSelectElement>('model-select').selectedOptions[0];
    return option?.dataset.provider && option.dataset.modelId ? { provider: option.dataset.provider, id: option.dataset.modelId } : undefined;
  }
  private applyStateModel(state: State): void {
    if (!('model' in state)) return;
    this.currentModel = knownModel(state.model) ? { ...state.model, name: state.model.name || state.model.id } : undefined;
    this.modelUnavailable = !this.currentModel;
    // 上下文窗口来自模型元数据，与用量统计是否可用无关：统计失败时也要能显示它。
    const window = (state.model as { contextWindow?: number } | undefined)?.contextWindow;
    if (typeof window === 'number' && window > 0) this.contextWindow = window;
    this.renderModel();
  }
  private renderModel(): void {
    const select = el<HTMLSelectElement>('model-select');
    select.querySelectorAll('option[data-model-status]').forEach((option) => option.remove());
    if (this.modelIntent) {
      const option = Array.from(select.options).find((item) => item.dataset.provider === this.modelIntent?.provider && item.dataset.modelId === this.modelIntent?.id);
      if (option) { select.value = option.value; select.title = option.title || option.textContent?.trim() || ''; this.updateControls(); return; }
    }
    if (this.currentModel) {
      this.selectModel(this.currentModel.provider, this.currentModel.id, this.currentModel.name);
    } else if (this.historicalModel || this.modelUnavailable) {
      const model = this.historicalModel;
      const label = model ? `${model.id}（${this.modelUnavailable ? '不可用' : '历史'}）` : '当前模型不可用';
      const option = new Option(label, '__model-status__');
      option.disabled = true; option.dataset.modelStatus = 'true'; select.insertBefore(option, select.firstChild);
      select.value = option.value;
    } else {
      select.value = '';
    }
    select.title = this.historicalModel && !this.currentModel
      ? `${this.historicalModel.provider}/${this.historicalModel.id} · ${this.modelUnavailable ? '历史模型，当前不可用' : '历史模型，待启动确认'}`
      : (select.selectedOptions[0]?.title || select.selectedOptions[0]?.textContent?.trim() || '');
    this.updateControls();
  }
  private selectModel(provider: string, id: string, name = id): void {
    this.currentModel = { provider, id, name };
    const select = el<HTMLSelectElement>('model-select');
    let option = Array.from(select.options).find((item) => item.dataset.provider === provider && item.dataset.modelId === id);
    if (!option) { option = new Option(name, `${provider}/${id}`); option.title = `${provider}/${id}`; option.dataset.provider = provider; option.dataset.modelId = id; option.dataset.runtimeModel = 'true'; select.add(option); }
    select.value = option.value;
    select.title = option.title || option.textContent?.trim() || '';
  }
  private async changeModel(): Promise<void> {
    const selected = this.selectedModel();
    this.modelIntent = selected;
    if (!selected || !this.sessionId) { this.renderModel(); return; }
    const scope = this.scope.current$();
    try {
      await this.command('session.set_model', { provider: selected.provider, modelId: selected.id }, scope);
      if (!scope.alive()) return;
      this.modelIntent = undefined; this.modelUnavailable = false;
      this.selectModel(selected.provider, selected.id);
      await this.refreshState(scope);
    } catch (error) {
      if (scope.alive()) { this.modelIntent = undefined; this.renderModel(); }
      throw error;
    }
  }
  private extension(event: Record<string, unknown>): void {
    const method = text(event.method);
    if (DIALOGS.has(method)) { void this.refreshDialogs().catch((err) => this.fail(err)); return; }
    if (method === 'notify') { this.notify(text(event.message), text(event.notifyType)); return; }
    if (method === 'setTitle') { document.title = text(event.title).slice(0, 200) || 'Pi · 工作台'; return; }
    if (method === 'set_editor_text') { el<HTMLTextAreaElement>('prompt').value = text(event.text).slice(0, 200_000); this.updateControls(); return; }
    if (method === 'setStatus') { const key = text(event.statusKey).slice(0, 128); if (!key) return; if (!event.statusText) this.statuses.delete(key); else if (this.statuses.has(key) || this.statuses.size < 64) this.statuses.set(key, text(event.statusText).slice(0, 2048)); }
    if (method === 'setWidget') {
      const key = text(event.widgetKey).slice(0, 128); if (!key) return;
      if (!Array.isArray(event.widgetLines)) this.widgets.delete(key);
      else if (this.widgets.has(key) || this.widgets.size < 32) this.widgets.set(key, { lines: event.widgetLines.slice(0, 64).map((line) => text(line).slice(0, 1000)), placement: text(event.widgetPlacement) });
    }
    this.renderExtensions();
  }
  private renderExtensions(): void {
    el('ext-status-slot').textContent = Array.from(this.statuses).sort(([a],[b]) => a.localeCompare(b)).map(([,value]) => value).join(' · ');
    el('ext-widgets-before').replaceChildren(); el('ext-widgets-after').replaceChildren();
    for (const [key, widget] of this.widgets) { const node = document.createElement('div'); node.className = 'ext-widget'; node.dataset.widgetKey = key; node.textContent = widget.lines.join('\n'); el(widget.placement === 'belowEditor' ? 'ext-widgets-after' : 'ext-widgets-before').append(node); }
  }
  private async refreshDialogs(): Promise<void> {
    if (!this.sessionId) return;
    this.dialogsDirty = true;
    if (this.dialogsLoading) return;
    this.dialogsLoading = true;
    try {
      while (this.dialogsDirty && this.sessionId) {
        this.dialogsDirty = false;
        const id = this.sessionId; const scope = this.scope.current$();
        const pending = await this.request<{ ids: string[] }>('session.pending_dialogs');
        if (!scope.alive()) continue;
        const shown = Array.from(el('ext-dialog-slot').querySelectorAll<HTMLElement>('[data-dialog-id]')).map((node) => node.dataset.dialogId!).sort();
        const wanted = [...pending.ids].sort();
        if (JSON.stringify(shown) === JSON.stringify(wanted)) continue;
        if (!wanted.length) { el('ext-dialog-slot').replaceChildren(); continue; }
        await window.htmx.ajax('get', `ui/extensions/dialogs?sessionId=${encodeURIComponent(id)}`, { target: '#ext-dialog-slot', swap: 'innerHTML' });
        scope.write(() => this.openExtensionDialog());
      }
    } finally { this.dialogsLoading = false; }
  }
  private openExtensionDialog(): void {
    const dialog = el('ext-dialog-slot').querySelector<HTMLDialogElement>('dialog');
    if (!dialog || dialog.matches(':modal')) return; if (dialog.open) dialog.close(); dialog.showModal();
    dialog.addEventListener('cancel', (event) => { event.preventDefault(); const form = dialog.querySelector<HTMLFormElement>('form'); if (form) void this.answerDialog(form, null); }, { once: true });
  }
  private async answerDialog(form: HTMLFormElement, button: HTMLButtonElement | null): Promise<void> {
    const dialog = form.closest<HTMLDialogElement>('dialog')!;
    // 归属在回复前固定：回执等待期间切了会话，迟到的成功与错误
    // 都不得改动新会话的对话框、状态行或提示（U18）。
    const scope = this.scope.current$();
    const params: Record<string, unknown> = { id: dialog.dataset.dialogId };
    if (!button || button.name === 'cancelled') params.cancelled = true;
    else if (button.name === 'confirmed') params.confirmed = button.value === 'true';
    else params.value = new FormData(form).get('value') ?? '';
    for (const btn of form.querySelectorAll('button')) btn.disabled = true;
    try { await this.request('session.ui_response', params); if (!scope.alive()) return; dialog.close(); dialog.remove(); await this.refreshDialogs(); await this.reconcile(); }
    catch (error) { if (!scope.alive()) return; this.fail(error); for (const btn of form.querySelectorAll('button')) btn.disabled = false; }
  }
  // 斜杠命令菜单的渲染在按需分块 commands.ts（低频交互，不占首屏）。
  private showCommands(showAll = false): void {
    void import('./commands').then((m) => {
      if (this.abort.signal.aborted) return;
      this.commandMod = m;
      m.buildCommands(this.commands, showAll);
    });
  }
  private async loadCommands(startWorker: boolean, showAll = false): Promise<void> {
    const scope = this.scope.current$();
    // 仅对同一会话代次做去重；切换会话或用户显式点击「/」按钮时不被旧请求阻塞。
    if (this.commandsLoading === scope.generation && !startWorker) return;
    this.commandsLoading = scope.generation;
    try {
      const list = startWorker
        ? await this.command<Record<string, unknown>[]>('session.commands', undefined, scope)
        : await this.request<Record<string, unknown>[]>('session.commands', undefined, scope.sessionId);
      if (!scope.alive()) return;
      this.commands = list.map((c) => ({ name: text(c.name), description: text(c.description) }));
      this.commandsLoaded = true;
      this.showCommands(showAll);
    } catch (error) {
      if (startWorker) throw error;
    } finally {
      if (this.commandsLoading === scope.generation) this.commandsLoading = -1;
    }
  }
  private onClick(event: MouseEvent): void {
    if (!(event.target instanceof Element)) return;
    const target = event.target;
    if (this.commandMod?.commandsActive() && !target.closest('#command-menu,#prompt,[data-action="commands"]')) {
      this.commandMod.hideCommands();
    }
    // 设置面板左侧导航：切换常规 / 扩展 / MCP，按需拉取远程片段。
    const settingsNav = target.closest<HTMLElement>('[data-settings-section]');
    if (settingsNav?.dataset.settingsSection) {
      const section = settingsNav.dataset.settingsSection;
      for (const other of document.querySelectorAll<HTMLElement>('[data-settings-section]')) {
        if (other === settingsNav) other.setAttribute('aria-current', 'page'); else other.removeAttribute('aria-current');
      }
      for (const panel of document.querySelectorAll<HTMLElement>('[data-settings-panel]')) {
        panel.hidden = panel.dataset.settingsPanel !== section;
      }
      if (section === 'extensions' && !this.packagesLoaded) window.htmx.trigger(document.body, 'packages-refresh');
      if (section === 'mcp' && !this.mcpLoaded) window.htmx.trigger(document.body, 'mcp-refresh');
      return;
    }
    // 模型配置对话框左侧树与「JSON 源码」切换。
    if (elOrNull<HTMLDialogElement>('models-dialog')?.open) {
      const treeNode = target.closest<HTMLElement>('#models-tree [data-models-provider],#models-tree [data-models-add-model],#models-tree [data-models-add-provider]');
      if (treeNode && this.models?.handleClick(treeNode)) { event.preventDefault(); return; }
      const modelsSection = target.closest<HTMLElement>('[data-models-section]');
      if (modelsSection?.dataset.modelsSection === 'json') { this.models?.select('json'); return; }
    }
    // 顶栏面板内部的瞬时交互（工具选中项、复制按钮）。
    // 只用到时才加载：这块逻辑不在首次交互路径上，没必要占首屏预算。
    if (target.closest('[data-tool-select],[data-copy-value]')) {
      void import('./panels').then((module) => module.panelClick(event)).catch((error) => this.fail(error));
      return;
    }
    // 分支面板的两个动作由片段里的 data-branch-* 声明，交给模块翻译；
    // 模块可能还没加载（面板未开过），所以先问一句。
    if (this.branch?.handleClick(event)) return;
    // 行内操作按钮（改名/删除）优先于整行导航：它们嵌在 [data-session] 行里，
    // 若先判 [data-session] 就会把点击当成打开会话。
    const action = target.closest<HTMLElement>('[data-action]');
    if (action) {
      if (action.dataset.action === 'rename-save' && action.closest('#rename-form')) event.preventDefault();
      void this.action(action.dataset.action ?? '', action).catch((error) => this.fail(error));
      return;
    }
    const link = target.closest<HTMLElement>('[data-session]');
    if (link) { event.preventDefault(); this.selectSession(link.dataset.session ?? '', link.dataset.cwd ?? '', link.dataset.title ?? '会话', true, link.dataset.entryId ?? ''); return; }
    const command = target.closest<HTMLElement>('[data-command]');
    if (command) {
      const name = command.dataset.command ?? '';
      if (this.commandMod) this.commandMod.applyCommand(name);
      else void import('./commands').then((m) => { if (this.abort.signal.aborted) return; this.commandMod = m; m.applyCommand(name); });
      return;
    }
  }
  private async action(action: string, button: HTMLElement): Promise<void> {
    // 顶栏功能面板：开/关都走这一条委托。片段（目标徽标等）里后插入的
    // 同类按钮因此也能生效。
    if (action.startsWith('panel-')) {
      const closing = action.endsWith('-close');
      this.toggleTopPanel(closing ? action.slice(0, -'-close'.length) : action, closing ? false : undefined);
      return;
    }
    switch (action) {
      case 'new': await this.newSession(); break;
      // 「按工作区」分组视图的组头按钮：cwd 已知，直接在该工作区开新会话，
      // 不弹目录选择器（见 new-session.ts 的 startSessionIn）。
      case 'new-session-here': {
        const cwd = button.dataset.cwd ?? '';
        if (!cwd) break;
        const m = await import('./new-session');
        if (this.abort.signal.aborted) break;
        m.startSessionIn(this.newSessionHost(), cwd);
        break;
      }
      case 'full-history': await this.topbar().then((m) => m.openFullHistory(this.host)); break;
      case 'latest': this.bottom(); break;
      case 'refresh-sessions': this.refreshSessions(); break;
      case 'models-refresh': window.htmx.trigger(document.body, 'models-refresh'); break;
      case 'settings': this.openSettings('general'); break;
      case 'branch': {
        closeDialog('session-dialog');
        if (!this.branch) {
          const { BranchNavigator } = await import('./branch');
          if (this.abort.signal.aborted) return;
          this.branch ??= new BranchNavigator(this.bridge, (err) => this.fail(err), (leafId) => this.gotoLeaf(leafId), (entryId) => void this.forkFrom(entryId), () => this.sessionId, this.abort.signal);
        }
        openDialog('branch-dialog');
        await this.branch.open();
        break;
      }
      case 'branch-refresh': await this.branch?.refresh(); break;
      case 'branch-current': this.gotoLeaf(''); break;
      case 'models-edit': {
        if (!this.models) { const { ModelsEditor } = await import('./models'); if (this.abort.signal.aborted) return; this.models ??= new ModelsEditor(this.bridge, (err) => this.fail(err)); }
        openDialog('models-dialog');
        await this.models.open();
        break;
      }
      case 'models-toggle-secret': this.models?.toggleSecret(button); break;
      case 'models-delete-provider': {
        if (!this.models) break;
        if (!confirm('删除整个供应商会同时移除它下面的全部模型，确定？')) break;
        this.models.deleteProvider();
        break;
      }
      case 'models-delete-model': {
        if (!this.models) break;
        this.models.deleteModel();
        break;
      }
      case 'models-reload': await this.models?.reload(); break;
      case 'models-save': await this.models?.save(); break;
      case 'models-discover': await this.models?.discover(); break;
      case 'models-test': await this.models?.test(); break;
      case 'models-catalog': await this.models?.catalog(); break;
      case 'mcp-refresh': window.htmx.trigger(document.body, 'mcp-refresh'); break;
      case 'mcp-probe': {
        // target 用元素而不是字符串：htmx 把裸字符串当 CSS 选择器，
        // 'mcp-slot' 会被当成标签名而匹配不到，请求根本不发出。
        const slot = el('mcp-slot');
        await window.htmx.ajax('post', 'ui/mcp/probe', { source: slot, target: slot, swap: 'innerHTML' });
        break;
      }
      case 'mcp-add': await (await this.mcpEditor()).openAdd(); break;
      case 'mcp-edit': {
        const name = button.closest<HTMLElement>('[data-mcp-server]')?.dataset.mcpServer ?? '';
        if (name) await (await this.mcpEditor()).openEdit(name);
        break;
      }
      case 'mcp-toggle': {
        const name = button.closest<HTMLElement>('[data-mcp-server]')?.dataset.mcpServer ?? '';
        if (name) await (await this.mcpEditor()).toggle(name);
        break;
      }
      case 'mcp-delete': {
        const name = button.closest<HTMLElement>('[data-mcp-server]')?.dataset.mcpServer ?? '';
        if (name && confirm(`删除 MCP 服务器「${name}」？这会改写 mcp.json。`)) await (await this.mcpEditor()).remove(name);
        break;
      }
      case 'mcp-save': await this.mcp?.save(); break;
      case 'mcp-cancel': closeDialog('mcp-dialog'); break;
      case 'session-menu': {
        openDialog('session-dialog');
        if (this.sessionId) await this.refreshState();
        break;
      }
      case 'abort':
        await this.request('session.abort');
        if (this.run !== 'idle') this.notice(ABORT_PENDING_NOTICE);
        break;
      case 'session-rename': {
        const id = button.closest<HTMLElement>('[data-session]')?.dataset.session ?? '';
        if (id) this.openRename(id, button.closest<HTMLElement>('[data-session]')?.dataset.title ?? '');
        break;
      }
      case 'session-delete': {
        const id = button.closest<HTMLElement>('[data-session]')?.dataset.session ?? '';
        if (id) await this.sessionAction('delete', button, id);
        break;
      }
      case 'rename-save': await this.saveRename(button); break;
      case 'rename-cancel': this.renameTarget = ''; closeDialog('rename-dialog'); break;
      case 'compact': closeDialog('session-dialog'); this.setRun('compacting'); try { await this.command('session.compact'); await this.refreshHistory(); } finally { await this.reconcile(); } break;
      case 'clone': closeDialog('session-dialog'); await this.sessionAction('clone', button); break;
      case 'fork': await this.forkFrom(button.dataset.entryId ?? ''); break;
      case 'edit-here': await this.sessionAction('edit', button); break;
      case 'stop':
        closeDialog('session-dialog');
        // 失联时状态可能已经过期（本页看不到真实繁忙度），桥会以 busy 拒绝
        // 不带 force 的请求。这条退路正是「这一页停不掉任务」的解药：
        // 只有用户显式点了「释放」才强停，绝不自动升级。
        try {
          await this.request('session.stop', { force: this.run === 'unreachable' });
        } catch (error) {
          if (this.run !== 'unreachable') throw error;
          // 仍然拒绝：明确告诉用户还需要显式强停，而不是把错误吞掉。
          if (!confirm('桥报告工作进程仍在忙。强制结束它会丢弃本轮未完成的输出，只保留磁盘上已写入的历史。确定强制释放？')) throw error;
          await this.request('session.stop', { force: true });
        }
        this.setRun('idle'); this.resetBackoff(); this.notice('工作进程已释放，历史保留在磁盘。');
        break;
      case 'copy-turn': await import('./commands').then((m) => m.copyTurn(button, this.notify.bind(this))); break;
      case 'commands': {
        if (this.commandMod?.commandsActive()) { this.commandMod.hideCommands(); break; }
        await this.loadCommands(true, true);
        const prompt = el<HTMLTextAreaElement>('prompt');
        if (!prompt.value.trim()) {
          prompt.value = '/';
          prompt.dispatchEvent(new Event('input', { bubbles: true }));
        }
        prompt.focus();
        break;
      }
      case 'export': closeDialog('session-dialog'); await this.sessionAction('export', button); break;
      case 'abort-retry': closeDialog('session-dialog'); await this.command('session.abort_retry'); this.notify('已请求中止重试。'); await this.reconcile(); break;
      case 'attach': el<HTMLInputElement>('attach-input').click(); break;
      case 'workspace': {
        const panel = el('workspace-panel'); panel.hidden = !panel.hidden; el('workbench').dataset.rightPanel = panel.hidden ? 'closed' : 'open';
        document.querySelector<HTMLElement>('[aria-controls="workspace-panel"]')?.setAttribute('aria-expanded', String(!panel.hidden));
        if (!panel.hidden) { this.workspace?.setCwd(this.cwd); await this.workspace?.open(); } break;
      }
    }
  }
  // refreshQueueState 只保留自动压缩的读回：它是 Pi 的实时状态。
  // 排队发送方式现在是全局默认（设置面板），不再从 Pi 读回；自动重试没有
  // 读回字段，同样不在这里处理。
  private refreshQueueState(state: State): void {
    const compaction = document.getElementById('default-auto-compaction') as HTMLInputElement | null;
    if (compaction && state.autoCompactionEnabled !== undefined) compaction.checked = state.autoCompactionEnabled;
    this.updateControls();
  }
  // wireAttachments 接管文件选择、粘贴与拖拽三条入口。
  // 拖拽用计数器而不是 dragenter/dragleave 配对：子元素穿越会误触发 leave。
  private wireAttachments(): void {
    const signal = this.abort.signal;
    const picker = el<HTMLInputElement>('attach-input');
    picker.addEventListener('change', () => { if (picker.files) void this.attach(picker.files); picker.value = ''; }, { signal });
    el<HTMLTextAreaElement>('prompt').addEventListener('paste', (event) => {
      const files = Array.from(event.clipboardData?.files ?? []);
      if (!files.length) return;
      event.preventDefault();
      void this.attach(files);
    }, { signal });
    let depth = 0;
    const composer = el('composer');
    const dropHint = el('composer-drop');
    composer.addEventListener('dragenter', (event) => { event.preventDefault(); depth++; composer.classList.add('dragging'); dropHint.hidden = false; }, { signal });
    composer.addEventListener('dragover', (event) => event.preventDefault(), { signal });
    composer.addEventListener('dragleave', () => { if (--depth <= 0) { depth = 0; composer.classList.remove('dragging'); dropHint.hidden = true; } }, { signal });
    composer.addEventListener('drop', (event) => {
      event.preventDefault(); depth = 0; composer.classList.remove('dragging'); dropHint.hidden = true;
      if (event.dataTransfer?.files.length) void this.attach(event.dataTransfer.files);
    }, { signal });
  }

  // wireLazy 接线惰性内容占位符。事件委托只绑一次，
  // 历史整块替换后无需重新绑定；模块加载失败不影响其余功能。
  private async wireLazy(): Promise<void> {
    try {
      const { wireLazy } = await import('./lazy');
      wireLazy(() => this.sessionId, this.abort.signal);
    } catch (error) { console.warn('惰性内容接线失败', error); }
  }

  // wireMention 动态加载 @ 补全。它只在用户真的打 @ 时才有用，
  // 不值得进首屏包；加载失败也不该影响其余功能。
  private async wireMention(): Promise<void> {
    try {
      const { FileCompleter } = await import('./mention');
      this.mention = new FileCompleter(el<HTMLTextAreaElement>('prompt'), document.getElementById('mention-menu'), () => this.cwd,
        // files.index 无 query 时返回 {files}，有 query 时返回 {matches}；
        // @ 后刚打完还没有查询词，走的是前者，这里要兜住。
        (cwd, query) => this.request<{ files?: string[]; matches?: { path: string }[] }>('files.index', { path: cwd, query })
          .then((r) => (r.matches ?? (r.files ?? []).map((path) => ({ path })))),
        this.abort.signal);
    } catch (error) { console.warn('@ 补全加载失败', error); }
  }

  /**
   * attach 串行处理附件批次。
   *
   * 必须串行：addFiles 的额度判断读的是「调用时」的数组，两个并发批次
   * 各自看到旧的空数组，随后合并成 16 张，越过 8 张上限（U20）。
   * 队列让每一批都在上一批落地之后才判断额度。
   */
  private async attach(files: FileList | File[]): Promise<void> {
    // FileList 在清空选择器或 drop 事件结束后可能立即变空；排队前快照并固定归属作用域。
    const batch = Array.from(files);
    const scope = this.scope.current$();
    const previous = this.attachQueue;
    // 无论上一批成功与否都要释放队列，否则一次失败会永久堵住后续附件。
    const run = previous.then(() => this.attachBatch(batch, scope)).catch((error) => { if (scope.alive()) this.fail(error); });
    this.attachQueue = run.then(() => undefined, () => undefined);
    return run;
  }

  private async attachBatch(files: File[], scope: Scope): Promise<void> {
    if (!scope.alive()) return;
    const { added, rejected } = await addFiles(files, this.attachments);
    if (!scope.alive()) return;
    if (rejected.length) this.notify(rejected.join('；'), 'warning');
    if (!added.length) return;
    this.attachments = this.attachments.concat(added);
    this.renderAttachments();
  }

  private renderAttachments(): void {
    const box = el('attachments');
    box.replaceChildren();
    box.hidden = this.attachments.length === 0;
    this.attachments.forEach((item, index) => {
      const cell = document.createElement('div');
      cell.className = 'attachment';
      const image = document.createElement('img');
      image.src = `data:${item.mimeType};base64,${item.data}`;
      image.alt = item.name;
      const remove = document.createElement('button');
      remove.type = 'button'; remove.textContent = '×'; remove.setAttribute('aria-label', `移除 ${item.name}`);
      remove.addEventListener('click', () => { this.attachments.splice(index, 1); this.renderAttachments(); });
      const meta = document.createElement('span');
      meta.className = 'attachment-meta'; meta.textContent = formatSize(item.size);
      cell.append(image, remove, meta);
      box.append(cell);
    });
  }

  private clearAttachments(): void { this.attachments = []; this.renderAttachments(); }
  private draftKey(): string { return this.sessionId || `new:${this.cwd}`; }
  // defaultQueueKind 读全局默认的「运行中发送方式」。
  private defaultQueueKind(): 'steering' | 'followUp' {
    return readPreference('queue-kind') === 'followUp' ? 'followUp' : 'steering';
  }
  private saveDefaultQueueKind(kind: 'steering' | 'followUp'): void { savePreference('queue-kind', kind); }
  // syncDefaultControls 把全局默认回显到设置面板的控件上。
  private syncDefaultControls(): void {
    const compaction = document.getElementById('default-auto-compaction') as HTMLInputElement | null;
    if (compaction) compaction.checked = readPreference('auto-compaction') !== '0';
    const retry = document.getElementById('default-auto-retry') as HTMLInputElement | null;
    if (retry) retry.checked = readPreference('auto-retry') === '1';
    const kind = this.defaultQueueKind();
    for (const option of document.querySelectorAll<HTMLInputElement>('input[name="default-queue-kind"]')) {
      option.checked = option.value === kind;
    }
  }
  private saveCurrentDraft(): void { saveDraft(this.draftKey(), el<HTMLTextAreaElement>('prompt').value); }
  private setConnection(online: boolean): void { el('conn-state').textContent = online ? '已连接' : '未连接'; el('conn-state').className = `state state-${online ? 'online' : 'offline'}`; if (online) this.notice(''); this.updateControls(); }
  private setRun(state: RunState): void {
    const changed = this.run !== state;
    this.run = state;
    el('session-state').textContent = {idle:'就绪',running:'运行中',retrying:'重试中',compacting:'压缩中',waiting_input:'等待确认',unreachable:'状态未知'}[state];
    if (changed) {
      // 进入 unreachable 从最短间隔开始（退避是「连续失败」才拉长）；
      // 回到正常状态则清掉游标，下次失联重新从 1 秒起。
      if (state === 'unreachable') this.backoffIndex = 0;
      else this.resetBackoff();
      this.schedulePoll();
    }
    this.updateControls();
  }
  /** applyRunning 按桥广播的忙闲快照切换侧栏行的「运行中」转圈。
      只切 class/data 属性，不整块重渲染侧栏——避免每次忙闲变化都抖动。
      找不到对应行的会话（未加载到当前页）自然忽略。 */
  private applyRunning(running: unknown): void {
    const set = new Set(Array.isArray(running) ? running.filter((id): id is string => typeof id === 'string') : []);
    for (const row of document.querySelectorAll<HTMLElement>('#session-list [data-session]')) {
      const active = set.has(row.dataset.session ?? '');
      row.classList.toggle('is-running', active);
      if (active) row.dataset.running = '1'; else delete row.dataset.running;
    }
  }
  /** setQueued 用 Pi 的完整队列快照替换本地排队状态并重绘。 */
  private setQueued(data: Record<string, unknown>): void {
    this.queued = { steering: textList(data.steering), followUp: textList(data.followUp) };
    this.renderQueued();
  }
  /** onSessionRenamed 处理 Pi 的 set_session_name 落地。
      侧栏标题由服务端渲染（含桥侧索引重读），所以必须重新拉列表；
      本地 sessionTitle 只用于「会话操作」等流程，单改它不会让侧栏变化。 */
  private onSessionRenamed(name: string): void {
    if (name) this.sessionTitle = name;
    this.refreshSessions();
  }
  /** clearQueued 清空本地排队状态（切换会话、结束、abort 时调用）。 */
  private clearQueued(): void {
    if (!this.queued.steering.length && !this.queued.followUp.length && !this.pendingCount) return;
    this.queued = { steering: [], followUp: [] };
    this.pendingCount = 0;
    this.renderQueued();
  }
  /** renderQueued 把排队消息画进输入框上方的条里。 */
  private renderQueued(): void {
    const strip = el('pending-strip');
    strip.replaceChildren();
    const rows: Array<{ tag: string; body: string }> = [];
    for (const body of this.queued.steering) rows.push({ tag: '插入指令', body });
    for (const body of this.queued.followUp) rows.push({ tag: '完成后追加', body });
    if (!rows.length && this.pendingCount > 0) {
      // 刷新后历史 queue_update 已不在重放窗口内：据实说明有条数但看不到原文，
      // 不假装知道内容。
      const note = document.createElement('div');
      note.className = 'pending-note';
      note.textContent = `已排队 ${this.pendingCount} 条（刷新前的原文不可见）`;
      strip.append(note);
      strip.hidden = false;
      return;
    }
    for (const row of rows) {
      const item = document.createElement('div');
      item.className = 'pending-item';
      const tag = document.createElement('span');
      tag.className = 'pending-tag';
      tag.textContent = row.tag;
      const body = document.createElement('span');
      body.className = 'pending-text';
      body.textContent = row.body;
      body.title = row.body;
      item.append(tag, body);
      strip.append(item);
    }
    strip.hidden = rows.length === 0;
  }
  private updateControls(): void {
    el<HTMLButtonElement>('send-button').disabled = !this.bridge.connected || this.sending || !el<HTMLTextAreaElement>('prompt').value.trim() || (this.modelUnavailable && !this.selectedModel());
    el('abort-button').hidden = this.run === 'idle';
    const hint = el('queue-hint');
    const busy = this.run !== 'idle';
    hint.hidden = !busy;
    if (busy) {
      hint.textContent = this.run === 'unreachable'
        // 失联时不能断言任务还在跑，也不能断言它已结束：说清「按排队处理」，
        // 用户才知道这条消息不会立刻开始。
        ? '状态未知：发送将按排队处理，恢复连接后才会确认'
        : this.defaultQueueKind() === 'steering' ? '本轮结束后插入指令' : '排到队列末尾，本轮完成后追加';
    }
    el<HTMLSelectElement>('model-select').disabled = busy;
    const thinking = el<HTMLSelectElement>('thinking-select');
    thinking.disabled = busy || !this.sessionId || thinking.options.length <= 1;
  }
  // sendQueued 在运行中发送：先把模式同步给桥，再带 streamingBehavior 提交。
  // 不先同步的话，用户改了 radio 但桥仍是旧模式，行为与界面显示不一致。
  private async sendQueued(text: string, kind: 'steering' | 'followUp', images: Attachment[], scope: Scope): Promise<void> {
    // 排队模式与消息都必须发往发起时那个会话，不能跟着 this.sessionId 漂移。
    await this.request('session.set_queue_mode', { kind, mode: kind === 'steering' ? 'all' : 'one-at-a-time' }, scope.sessionId);
    // 队列配置叫 steering，Pi prompt 的 streamingBehavior 则叫 steer。
    await this.request('session.prompt', { text, streamingBehavior: kind === 'steering' ? 'steer' : 'followUp', ...(images.length ? { images: toWire(images) } : {}) }, scope.sessionId);
  }
  private notice(message: string): void { el('connection-notice').textContent = message; el('connection-notice').hidden = !message; }
  private notify(message: string, kind = 'info'): void { void import('./toast').then(({showToast}) => showToast(message, kind === 'error' ? 'error' : kind === 'warning' ? 'warning' : 'info')); }
  private fail(error: unknown): void { const message = error instanceof Error ? error.message : '操作失败'; this.notify(message, 'error'); this.notice(message); }
  dispose(): void { this.saveCurrentDraft(); this.abort.abort(); clearInterval(this.poll); clearTimeout(this.searchTimer); clearTimeout(this.resyncTimer); this.live.dispose(); this.models?.dispose(); this.mcp?.dispose(); this.workspace?.dispose(); this.bridge.dispose(); }
}
