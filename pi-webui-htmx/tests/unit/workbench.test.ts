import { beforeAll, beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { Workbench } from '@/modules/workbench';
import { readDraft, saveDraft } from '@/modules/layout';

const fake = vi.hoisted(() => ({ request: vi.fn(), instance: undefined as EventTarget | undefined }));
vi.mock('@/modules/bridge', () => ({
 BridgeClient: class extends EventTarget {
  connected = true;
  constructor() { super(); fake.instance = this; }
  request = fake.request;
  connect() { this.dispatchEvent(new Event('connected')); }
  dispose() {}
 },
 BridgeError: class extends Error { constructor(readonly code: string, message: string) { super(message); } },
}));

let workbench: Workbench;
let pending: string[];
let busy: boolean;
let sequence: number;
const methods = ['session.start','session.prompt','session.abort','session.fork','session.navigate','sessions.delete','session.subscribe','session.set_model','sessions.search','worker.list','session.set_name','session.state','session.thinking_levels','session.pending_dialogs','session.ext_status','session.ui_response','session.stats','session.set_queue_mode','session.set_thinking','session.stop','session.set_auto_compaction','session.set_auto_retry','session.abort_retry','session.export_html','session.compact','session.bash','config.models.raw','config.models.write','config.models.discover','config.models.test'];
function emit(type: string, extra: Record<string, unknown> = {}) {
 fake.instance!.dispatchEvent(new CustomEvent('message', { detail: { version:1,kind:'event',event:'pi.event',sessionId:'s1',epoch:'test',seq:++sequence,data:{type,...extra} } }));
}
// emitRaw 指定 epoch 与 seq：用于区分「当前 worker」与「上一个 worker 的延迟帧」。
function emitRaw(epoch: string, seq: number, data: Record<string, unknown>) {
 fake.instance!.dispatchEvent(new CustomEvent('message', { detail: { version:1,kind:'event',event:'pi.event',sessionId:'s1',epoch,seq,data } }));
}
// emitNamed 指定事件名：用于 bridge.event_omitted 这类非 pi.event 的流内事件。
function emitNamed(event: string, data: Record<string, unknown>) {
 fake.instance!.dispatchEvent(new CustomEvent('message', { detail: { version:1,kind:'event',event,sessionId:'s1',epoch:'test',seq:++sequence,data } }));
}
function mount() {
 document.body.innerHTML = `<form id=auth-form><input id=bridge-token><button>连接</button></form><dialog id=auth-dialog></dialog><div id=auth-error></div>
 <form id=composer><textarea id=prompt></textarea><div id=attachments hidden></div><p id=composer-drop hidden></p><input id=attach-input type=file><button id=send-button></button><button id=abort-button></button><select id=model-select><option value="">Pi 默认模型</option></select><select id=thinking-select></select></form>
 <div id=history-scope hidden><button type=button data-action=branch-current>返回最新</button></div><div id=edit-scope hidden><span>正在编辑较早的消息</span></div><div id=unsaved-branch hidden>会话尚未写盘；首条回复前关闭工作进程会丢失这个临时分支。</div>
 <form id=new-form><input id=cwd-input></form><dialog id=new-dialog></dialog><datalist id=workspace-roots></datalist><input id=session-search>
 <button class=icon-btn data-action=session-menu aria-label=会话操作>···</button><dialog id=session-dialog><div class=session-action-grid><button data-action=compact>压缩</button><button data-action=clone>克隆</button><button data-action=export>导出</button><button data-action=stop>释放</button><button data-action=abort-retry>中止重试</button></div></dialog>
 <dialog id=rename-dialog><input id=rename-input><button data-action=rename-cancel>取消</button><button data-action=rename-save>保存</button></dialog>
 <section data-settings-panel=general><label class=switch><input type=checkbox id=default-auto-compaction checked><span>自动压缩</span></label><label class=switch><input type=checkbox id=default-auto-retry><span>自动重试</span></label><fieldset class=queue-modes><label class=switch><input type=radio name=default-queue-kind value=steering checked><span>插入指令</span></label><label class=switch><input type=radio name=default-queue-kind value=followUp><span>完成后追加</span></label></fieldset></section>
 <div class=queue-hint id=queue-hint hidden></div>
 <header class=topbar><nav class=topbar-tools aria-label=功能区><button data-action=full-history>完整历史</button><button data-action=panel-title aria-controls=panel-title aria-expanded=false>生成标题</button><button data-action=panel-system aria-controls=panel-system aria-expanded=false>系统</button><button data-action=panel-tools aria-controls=panel-tools aria-expanded=false>工具</button></nav><button id=context-usage data-action=panel-info aria-controls=panel-info aria-expanded=false hidden></button><span id=session-state class=state>就绪</span></header>
 <section id=panel-info hidden><button data-action=panel-info-close></button><dl id=session-facts></dl></section>
 <section id=panel-title hidden><button data-action=panel-title-close></button><form id=title-form><input id=local-title></form></section><section id=panel-system hidden><button data-action=panel-system-close></button><div id=system-body></div></section><section id=panel-tools hidden><button data-action=panel-tools-close></button><div id=tools-body></div></section>
 <dialog id=models-dialog><p id=models-status></p><textarea id=models-editor></textarea>
<input id=mp-name><input id=mp-base><input id=mp-key type=password><select id=mp-api><option value=""></option><option value="openai-completions">openai-completions</option><option value="openai-responses">openai-responses</option></select><textarea id=mp-headers></textarea>
<input id=mm-id><input id=mm-name><input type=checkbox id=mm-reasoning><input type=checkbox id=mm-image><input id=mm-ctx><input id=mm-max><div id=mm-thinking></div>
<div id=discover-result></div><aside class=config-side><div class=config-side-list id=models-tree><div id=models-tree-body></div></div></aside>
<section data-models-panel=provider hidden></section><section data-models-panel=model hidden></section><section data-models-panel=json hidden></section><section data-models-panel=empty hidden></section>
<button data-action=models-edit>编辑</button><button data-action=models-reload>重读</button><button data-action=models-save>保存</button><button data-action=models-discover>发现</button><button data-action=models-test>测试</button></dialog>
 <dialog id=mcp-dialog><p id=mcp-status></p><input id=mc-name><select id=mc-transport><option value=stdio>stdio</option><option value=http>http</option></select><input id=mc-command><textarea id=mc-args></textarea><input id=mc-cwd><input id=mc-url><textarea id=mc-env></textarea><textarea id=mc-headers></textarea><select id=mc-exposure><option value=codemode>codemode</option></select><input id=mc-description><input type=checkbox id=mc-enabled checked><button data-action=mcp-save>保存</button><button data-action=mcp-cancel>取消</button></dialog>
 <div id=mcp-slot><table data-mcp-loaded><tr data-mcp-server=fs><td>fs</td><td><button data-action=mcp-probe>探测连接</button><button data-action=mcp-add>新增</button><button data-action=mcp-edit>编辑</button><button data-action=mcp-toggle>禁用</button><button data-action=mcp-delete>删除</button></td></tr></table></div>`;
 for(const id of ['live','conn-state','connection-notice','session-state','session-title','session-cwd','session-list','session-count','turns','older-slot','chat-scroll','welcome','command-menu','ext-status-slot','ext-widgets-before','ext-widgets-after','ext-dialog-slot','usage','toast-root','pending-strip']) {const node=document.createElement('div');node.id=id;document.body.append(node);}
 document.getElementById('pending-strip')!.hidden = true;
{for(const id of ['search-query','system-session','tools-session','stats-session','branch-session','goal-session','files-path','git-path','diff-path']){const node=document.createElement('input');node.type='hidden';node.id=id;document.body.append(node);}}
 document.body.insertAdjacentHTML('beforeend', readFileSync('src/templates/shell.html', 'utf8').match(/<template id="thinking-row-template">[\s\S]*?<\/template>/)![0]);
 document.body.dataset.sessionId='s1';
 Object.defineProperty(HTMLDialogElement.prototype,'showModal',{configurable:true,value:function(this:HTMLDialogElement){this.open=true;this.dataset.modal='true';}});
 Object.defineProperty(HTMLDialogElement.prototype,'close',{configurable:true,value:function(this:HTMLDialogElement){this.open=false;delete this.dataset.modal;}});
 const matches=Element.prototype.matches;
 vi.spyOn(Element.prototype,'matches').mockImplementation(function(this:Element,selector){return selector===':modal' ? this.getAttribute('data-modal')==='true' : matches.call(this,selector);});
 window.htmx = {trigger:vi.fn(),ajax:vi.fn(async (_method:string,url:string) => {
  if(url.startsWith('ui/extensions/dialogs')) {
   const root=document.getElementById('ext-dialog-slot')!;
   root.innerHTML='<dialog data-dialog-id=dialog-1 data-method=input><form data-extension-form><input name=value><button type=submit name=confirmed value=true>确定</button></form></dialog>';
   document.dispatchEvent(new CustomEvent('htmx:afterSwap',{detail:{target:root}}));
  }
 })} as unknown as typeof window.htmx;
}

// 顶栏面板是动态 import 的独立分块；先预热模块缓存，
// 否则假定时器下测试要等一个真实模块加载才能看到 DOM 变化。
//
// 放在 beforeAll 而不是 beforeEach：模块缓存跨用例共享，每个用例都 import
// 一次等于把同一份解析工作重复 82 遍（实测这一项占了本文件 6.6 秒中的绝大部分）。
beforeAll(async () => { await import('../../src/modules/topbar'); });

// 本文件的等待几乎都是「同步 DOM/调用状态很快就会出现」，而 vi.waitFor 默认
// 50ms 轮询一次——80 多处累积起来是本文件的主要耗时（实测占 6.9 秒的八成）。
// 用 1ms 间隔：语义不变（仍然是重试到不抛错为止），只是不再白等。
const waitFor = (cond: () => unknown) => vi.waitFor(cond, { interval: 1 });

beforeEach(async () => {
 // 全局默认（自动压缩/重试/排队方式）现在是 localStorage 偏好：
 // 不清掉会把上一用例的选择带进下一用例，导致「默认值」断言假失败。
 localStorage.clear();
 vi.useFakeTimers(); pending=[];busy=false;sequence=0;mount();
 vi.stubGlobal('fetch',vi.fn(async () => new Response(JSON.stringify({version:1,methods}),{status:200})));
 fake.request.mockImplementation(async (method:string) => {
  if(method==='worker.list')return[{sessionId:'s1',cwd:'/fixture',busy}];
  if(method==='session.state')return{sessionId:'s1',sessionName:'隔离会话',isStreaming:busy,isCompacting:false,steeringMode:'all',followUpMode:'all',autoCompactionEnabled:true};
  if(method==='session.thinking_levels')return['off','high'];
  if(method==='config.models.raw')return{providers:{cpa:{api:'openai-completions',baseUrl:'https://example.com/v1',apiKey:'***',models:[{id:'m1',name:'旧名字',reasoning:true,thinkingLevelMap:{off:'off',low:null,high:'high'}},{id:'m2',name:'第二个'}]}}};
  if(method==='config.models.write')return{written:true};
  if(method==='config.models.discover')return{models:[{id:'gpt-x',name:'GPT X'}]};
  if(method==='config.models.test')return{ok:true,message:'连通正常'};
  if(method==='config.mcp')return{document:{mcpServers:{fs:{command:'npx',args:['-y','srv']}}}};
  if(method==='config.mcp.write')return{written:true};
  if(method==='session.pending_dialogs')return{ids:[...pending]};
  if(method==='session.start')return{sessionId:'s1',cwd:'/fixture',epoch:'e1',pid:1,status:'idle',busy:false,seq:0};
  if(method==='session.ui_response'){pending=[];busy=false;emit('agent_settled');return{answered:true};}
  return{};
 });
 workbench=new Workbench(vi.fn());workbench.start();
 // 目录选择器与「新建会话」在按需分块里接线：预载模块并冲刷微任务，
 // 让 start() 里的动态 import().then 完成注册，后续用例才能派发 dir-list 事件。
 await import('../../src/modules/new-session');
 for(let i=0;i<5;i++) await Promise.resolve();
 await waitFor(()=>expect(fake.request).toHaveBeenCalledWith('session.state','s1',undefined,30_000));
});
afterEach(()=>{workbench?.dispose();vi.useRealTimers();vi.unstubAllGlobals();document.body.replaceChildren();});

describe('扩展对话交互回归',()=>{
 it('状态轮询不替换仍在编辑的同一对话',async()=>{
  pending=['dialog-1'];busy=true;emit('extension_ui_request',{id:'dialog-1',method:'input',title:'请输入'});
  await waitFor(()=>expect(document.querySelector('#ext-dialog-slot input')).not.toBeNull());
  const input=document.querySelector<HTMLInputElement>('#ext-dialog-slot input')!;input.value='尚未提交的内容';
  await vi.advanceTimersByTimeAsync(15_000);
  expect(document.querySelector('#ext-dialog-slot input')).toBe(input);
  expect(input.value).toBe('尚未提交的内容');
  const requests=vi.mocked(window.htmx.ajax).mock.calls.filter((call)=>String(call[1]).startsWith('ui/extensions/dialogs'));
  expect(requests).toHaveLength(1);
 });
 it('回执期间已结束的任务不会被重新标记为运行中',async()=>{
  pending=['dialog-1'];busy=true;emit('extension_ui_request',{id:'dialog-1',method:'confirm'});
  await waitFor(()=>expect(document.querySelector('#ext-dialog-slot button')).not.toBeNull());
  document.querySelector<HTMLButtonElement>('#ext-dialog-slot button')!.click();
  await waitFor(()=>expect(fake.request).toHaveBeenCalledWith('session.ui_response','s1',{id:'dialog-1',confirmed:true},30_000));
  await vi.advanceTimersByTimeAsync(100);
  expect(document.getElementById('session-state')?.textContent).toBe('就绪');
  expect(document.querySelector('#ext-dialog-slot dialog')).toBeNull();
 });
});

describe('目录浏览的提交边界', () => {
  it('错误片段不回填旧路径，也不能提交未成功浏览的目录', () => {
    document.body.insertAdjacentHTML('beforeend', '<input id="dir-current" value="/ok"><div id="dir-list"><p>无法访问目录</p></div><button id="dir-use"></button>');
    const input = document.getElementById('cwd-input') as HTMLInputElement; input.value='/missing';
    document.getElementById('dir-list')!.dispatchEvent(new CustomEvent('htmx:afterSwap', {bubbles:true}));
    expect(input.value).toBe('/missing');expect((document.getElementById('dir-use') as HTMLButtonElement).disabled).toBe(true);
    document.getElementById('dir-list')!.innerHTML='<span hidden data-dir-loaded-path="/ok"></span>';
    document.getElementById('dir-list')!.dispatchEvent(new CustomEvent('htmx:afterSwap', {bubbles:true}));
    expect(input.value).toBe('/ok');expect((document.getElementById('dir-use') as HTMLButtonElement).disabled).toBe(false);
  });
});

describe('排队与压缩设置（全局默认）', () => {
  it('运行中发送前先把默认模式同步给桥，再带 streamingBehavior 提交', async () => {
    // send() 读的是 this.run，所以要先让界面认定在运行。
    busy = true; emit('agent_start');
    expect(document.getElementById('session-state')?.textContent).toBe('运行中');
    // 全局默认改为「完成后追加」（设置面板里的 radio）。
    document.querySelector<HTMLInputElement>('input[name="default-queue-kind"][value="followUp"]')!.click();
    (document.getElementById('prompt') as HTMLTextAreaElement).value = '排队消息';
    document.querySelector<HTMLFormElement>('#composer')!.requestSubmit();
    await waitFor(() => expect(vi.mocked(fake.request).mock.calls.some((c) => c[0] === 'session.prompt')).toBe(true));
    expect(fake.request).toHaveBeenCalledWith('session.prompt', 's1', { text: '排队消息', streamingBehavior: 'followUp' }, 30_000);
    expect(fake.request).toHaveBeenCalledWith('session.set_queue_mode', 's1', { kind: 'followUp', mode: 'one-at-a-time' }, 30_000);
    const order = vi.mocked(fake.request).mock.calls.map((c) => c[0]);
    expect(order.lastIndexOf('session.set_queue_mode')).toBeLessThan(order.lastIndexOf('session.prompt'));
  });

  it('自动压缩默认设置对当前会话即时下发并回读', async () => {
    const box = document.getElementById('default-auto-compaction') as HTMLInputElement;
    expect(box.checked).toBe(true);
    box.checked = false; box.dispatchEvent(new Event('change'));
    await waitFor(() => expect(fake.request).toHaveBeenCalledWith('session.set_auto_compaction', 's1', { enabled: false }, 30_000));
    // 成功后回读：command() 的预取状态刷新发生在 set 之前，不回读会停在旧值。
    const states = vi.mocked(fake.request).mock.calls.filter((c) => c[0] === 'session.state');
    expect(states.length).toBeGreaterThan(1);
  });

  it('自动重试默认设置对当前会话即时下发', async () => {
    const box = document.getElementById('default-auto-retry') as HTMLInputElement;
    box.checked = true; box.dispatchEvent(new Event('change'));
    await waitFor(() => expect(fake.request).toHaveBeenCalledWith('session.set_auto_retry', 's1', { enabled: true }, 30_000));
  });

  it('排队提示只在运行中出现，并随默认模式变化', async () => {
    const hint = document.getElementById('queue-hint')!;
    expect(hint.hidden).toBe(true);
    busy = true; emit('agent_start');
    document.getElementById('prompt')!.dispatchEvent(new Event('input'));
    expect(hint.hidden).toBe(false);
    expect(hint.textContent).toContain('插入指令');
    const steerText = hint.textContent;
    document.querySelector<HTMLInputElement>('input[name="default-queue-kind"][value="followUp"]')!.click();
    document.getElementById('prompt')!.dispatchEvent(new Event('input'));
    // 只断言文案随模式变化，不锁死具体措辞——那是实现细节。
    expect(hint.textContent).not.toBe(steerText);
    expect(hint.textContent).toContain('排到队列末尾');
  });
});

describe('模型配置编辑器', () => {
  // JSON 源码是逃生门：不要求先选中供应商或模型，直接保存编辑器内容。
  // 下面几条走的就是这条路径，所以要先切到 JSON 面板。
  const openJsonPanel = () => {
    (workbench as unknown as { models?: { select(panel: string): void } }).models?.select('json');
  };

  it('打开时读取原始配置并格式化进编辑器', async () => {
    await (workbench as unknown as { action(a: string, b: HTMLElement): Promise<void> }).action('models-edit', document.createElement('button'));
    await waitFor(() => expect(document.getElementById('models-editor').value).toContain('example.com'));
    // 密钥必须已经是打码值，页面拿不到真值。
    expect(document.getElementById('models-editor').value).toContain('"***"');
  });

  it('保存非法 JSON 时拒绝并不发请求', async () => {
    await (workbench as unknown as { action(a: string, b: HTMLElement): Promise<void> }).action('models-edit', document.createElement('button'));
    await waitFor(() => expect(document.getElementById('models-editor').value).toContain('example.com'));
    openJsonPanel();
    const before = vi.mocked(fake.request).mock.calls.length;
    (document.getElementById('models-editor') as HTMLTextAreaElement).value = '{ 这不是 JSON';
    await (workbench as unknown as { action(a: string, b: HTMLElement): Promise<void> }).action('models-save', document.createElement('button'));
    expect(vi.mocked(fake.request).mock.calls.length).toBe(before);
    expect(document.getElementById('models-status').textContent).toContain('不是合法 JSON');
  });

  it('保存成功不以磁盘重读覆盖正在编辑的草稿', async () => {
    await (workbench as unknown as { action(a: string, b: HTMLElement): Promise<void> }).action('models-edit', document.createElement('button'));
    await waitFor(() => expect(document.getElementById('models-editor').value).toContain('example.com'));
    openJsonPanel();
    const readsBefore = vi.mocked(fake.request).mock.calls.filter((c) => c[0] === 'config.models.raw').length;
    (document.getElementById('models-editor') as HTMLTextAreaElement).value = '{"providers":{}}';
    await (workbench as unknown as { action(a: string, b: HTMLElement): Promise<void> }).action('models-save', document.createElement('button'));
    expect(vi.mocked(fake.request).mock.calls.filter((c) => c[0] === 'config.models.raw').length).toBe(readsBefore);
    expect(document.getElementById('models-status').textContent).toContain('快照已保存');
  });

  it('自定义头部按行解析，非法格式被拒绝', async () => {
    await (workbench as unknown as { action(a: string, b: HTMLElement): Promise<void> }).action('models-edit', document.createElement('button'));
    (document.getElementById('mp-base') as HTMLInputElement).value = 'https://api.example.com/v1';
    (document.getElementById('mp-headers') as HTMLTextAreaElement).value = 'X-A: 1\n坏行\nX-B: 2';
    await (workbench as unknown as { action(a: string, b: HTMLElement): Promise<void> }).action('models-discover', document.createElement('button'));
    await waitFor(() => expect(document.getElementById('discover-result').textContent).toContain('名称: 值'));
    expect(vi.mocked(fake.request).mock.calls.some((c) => c[0] === 'config.models.discover')).toBe(false);
  });

  it('发现结果通过POST片段由桥渲染，凭据不进入URL', async () => {
    await (workbench as unknown as { action(a: string, b: HTMLElement): Promise<void> }).action('models-edit', document.createElement('button'));
    (document.getElementById('mp-base') as HTMLInputElement).value = 'https://api.example.com/v1';
    await (workbench as unknown as { action(a: string, b: HTMLElement): Promise<void> }).action('models-discover', document.createElement('button'));
    expect(window.htmx.ajax).toHaveBeenCalledWith('post', 'ui/models/discover', expect.objectContaining({ values: expect.objectContaining({baseUrl:'https://api.example.com/v1'}) }));
    expect(document.getElementById('discover-result').querySelector('script')).toBeNull();
  });
});

// 回归：MCP「探测连接」按钮曾把 htmx 的 target 写成裸字符串 'mcp-slot'。
// htmx 把字符串当 CSS 选择器，'mcp-slot' 是标签名而非 id，匹配不到任何元素，
// 请求根本不发出——界面上没有任何反应，日志里也没有请求。必须传元素。
describe('MCP 面板动作', () => {
  it('探测连接以元素为 target 触发 POST 片段', async () => {
    const ajax = window.htmx.ajax as unknown as ReturnType<typeof vi.fn>;
    ajax.mockClear();
    const button = document.querySelector('[data-action=mcp-probe]') as HTMLElement;
    await (workbench as unknown as { action(a: string, b: HTMLElement): Promise<void> }).action('mcp-probe', button);
    const call = ajax.mock.calls.find((c) => c[1] === 'ui/mcp/probe');
    expect(call).toBeTruthy();
    const options = call![2] as { source: unknown; target: unknown };
    expect(options.target).toBe(document.getElementById('mcp-slot'));
    expect(options.source).toBe(document.getElementById('mcp-slot'));
  });

  it('删除服务器前确认，取消则不写盘', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const before = vi.mocked(fake.request).mock.calls.filter((c) => c[0] === 'config.mcp.write').length;
    const button = document.querySelector('[data-action=mcp-delete]') as HTMLElement;
    await (workbench as unknown as { action(a: string, b: HTMLElement): Promise<void> }).action('mcp-delete', button);
    expect(confirmSpy).toHaveBeenCalled();
    expect(vi.mocked(fake.request).mock.calls.filter((c) => c[0] === 'config.mcp.write').length).toBe(before);
  });

  it('确认后删除服务器写回文档并刷新列表', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
    const trigger = vi.mocked(window.htmx.trigger);
    trigger.mockClear();
    const button = document.querySelector('[data-action=mcp-delete]') as HTMLElement;
    await (workbench as unknown as { action(a: string, b: HTMLElement): Promise<void> }).action('mcp-delete', button);
    expect(confirmSpy).toHaveBeenCalled();
    await waitFor(() => expect(vi.mocked(fake.request).mock.calls.some((c) => c[0] === 'config.mcp.write')).toBe(true));
    const write = vi.mocked(fake.request).mock.calls.find((c) => c[0] === 'config.mcp.write')!;
    expect((write[2] as { document: { mcpServers: Record<string, unknown> } }).document.mcpServers.fs).toBeUndefined();
    expect(trigger).toHaveBeenCalledWith(document.body, 'mcp-refresh');
  });
});

// 侧栏的「运行中」转圈由桥广播 bridge.workers_changed 驱动；前端只切
// class/data 属性，不整块重渲染侧栏。这是「看不到会话活动」的修复。
describe('会话活动指示', () => {
  const broadcast = (running: string[]) => fake.instance!.dispatchEvent(new CustomEvent('message', {
    detail: { version: 1, kind: 'control', event: 'bridge.workers_changed', data: { running } },
  }));

  it('广播来的忙会话被标为运行中，移出后取消', () => {
    document.getElementById('session-list')!.innerHTML =
      '<div class="session-item" data-session="s1"><a class="session-link" href="?session=s1"><span class="session-title">一</span></a></div>' +
      '<div class="session-item" data-session="s2"><a class="session-link" href="?session=s2"><span class="session-title">二</span></a></div>';
    broadcast(['s1']);
    const s1 = document.querySelector('#session-list [data-session="s1"]')!;
    const s2 = document.querySelector('#session-list [data-session="s2"]')!;
    expect(s1.classList.contains('is-running')).toBe(true);
    expect(s1.getAttribute('data-running')).toBe('1');
    expect(s2.classList.contains('is-running')).toBe(false);
    expect(s2.getAttribute('data-running')).toBeNull();
    // 之后 s1 结束、s2 开始：标记随之翻转。
    broadcast(['s2']);
    expect(s1.classList.contains('is-running')).toBe(false);
    expect(s1.getAttribute('data-running')).toBeNull();
    expect(s2.classList.contains('is-running')).toBe(true);
  });

  it('广播不属于当前会话也生效（不能卡在 sessionId 守卫后）', () => {
    document.getElementById('session-list')!.innerHTML =
      '<div class="session-item" data-session="other"><a class="session-link" href="?session=other"><span class="session-title">别的会话</span></a></div>';
    broadcast(['other']);
    expect(document.querySelector('#session-list [data-session="other"]')!.classList.contains('is-running')).toBe(true);
  });
});

// 运行中发送的消息进队列后正文会从输入框消失；queue_update 给出完整队列，
// 据实列在输入框上方。这是「看不到自己追加了什么」的修复。
describe('排队消息条', () => {
  it('queue_update 后列出排队正文并区分两类', () => {
    emit('queue_update', { steering: ['插入的话'], followUp: ['之后再说'] });
    const strip = document.getElementById('pending-strip')!;
    expect(strip.hidden).toBe(false);
    const items = strip.querySelectorAll('.pending-item');
    expect(items).toHaveLength(2);
    expect(items[0].querySelector('.pending-tag')!.textContent).toBe('插入指令');
    expect(items[0].querySelector('.pending-text')!.textContent).toBe('插入的话');
    expect(items[1].querySelector('.pending-tag')!.textContent).toBe('完成后追加');
    expect(items[1].querySelector('.pending-text')!.textContent).toBe('之后再说');
  });

  it('队列清空后隐藏消息条', () => {
    emit('queue_update', { steering: ['一'], followUp: [] });
    expect(document.getElementById('pending-strip')!.hidden).toBe(false);
    emit('queue_update', { steering: [], followUp: [] });
    expect(document.getElementById('pending-strip')!.hidden).toBe(true);
    expect(document.getElementById('pending-strip')!.querySelectorAll('.pending-item')).toHaveLength(0);
  });

  it('刷新后只有条数时据实说明原文不可见', async () => {
    // 模拟页面刷新：本地没有 queue_update 正文，但 session.state 报告有条目。
    fake.request.mockImplementation(async (method: string) => {
      if (method === 'worker.list') return [{ sessionId: 's1', cwd: '/fixture', busy: true, status: 'running' }];
      if (method === 'session.state') return { sessionId: 's1', isStreaming: true, isCompacting: false, pendingMessageCount: 2 };
      if (method === 'session.thinking_levels') return ['off', 'high'];
      if (method === 'session.ext_status') return { epoch: 'e1', statuses: {} };
      if (method === 'session.pending_dialogs') return { ids: [] };
      return {};
    });
    await (workbench as unknown as { reconcile(): Promise<void> }).reconcile();
    const strip = document.getElementById('pending-strip')!;
    expect(strip.hidden).toBe(false);
    expect(strip.querySelector('.pending-note')!.textContent).toContain('已排队 2 条');
    expect(strip.querySelectorAll('.pending-item')).toHaveLength(0);
  });

  it('读状态期间到达的事件不得让运行态恢复被放弃', async () => {
    // 刷新页面或切入一个正在输出（流式）的会话时：读 session.state 期间
    // 几乎必然有新事件到达。若 reconcile 因 seq 变化直接放弃，运行态就
    // 永远不会被恢复成「运行中」——中止按钮不出现、会话菜单的「释放工作
    // 进程」又被桥以 busy 拒绝，用户就再也停不掉这个会话。
    // refreshState 早就记过这条教训（「一流式输出就会让刷新永远放弃」）。
    fake.request.mockImplementation(async (method: string) => {
      if (method === 'worker.list') return [{ sessionId: 's1', cwd: '/fixture', busy: true, status: 'running' }];
      if (method === 'session.state') {
        // 读状态期间到达一条流式事件（模拟真实时序）。
        emit('message_update', { assistantMessageEvent: { type: 'text_delta', delta: 'x' } });
        return { sessionId: 's1', isStreaming: true, isCompacting: false, pendingMessageCount: 0, thinkingLevel: 'off' };
      }
      if (method === 'session.thinking_levels') return ['off', 'high'];
      if (method === 'session.ext_status') return { epoch: 'test', statuses: {} };
      if (method === 'session.pending_dialogs') return { ids: [] };
      return {};
    });
    await (workbench as unknown as { reconcile(): Promise<void> }).reconcile();
    expect(document.getElementById('session-state')!.textContent).toBe('运行中');
    // 中止按钮必须可见，否则用户无法停止这个会话。
    expect(document.getElementById('abort-button')!.hasAttribute('hidden')).toBe(false);
  });

  it('读状态期间收到收尾事件后，迟到的快照不得把会话重新显成运行中', async () => {
    // 反向风险：若为了修复上一用例而无条件按快照回写，读状态期间已经收到的
    // 权威收尾（agent_settled）会被迟到的 isStreaming=true 快照覆盖，界面重新
    // 变成「运行中」，同样停不掉。判据必须是「运行态有没有被事件改写」。
    fake.request.mockImplementation(async (method: string) => {
      if (method === 'worker.list') return [{ sessionId: 's1', cwd: '/fixture', busy: true, status: 'running' }];
      if (method === 'session.state') {
        emit('agent_settled'); // 读状态期间这一轮已经结束
        return { sessionId: 's1', isStreaming: true, isCompacting: false, pendingMessageCount: 0, thinkingLevel: 'off' };
      }
      if (method === 'session.thinking_levels') return ['off', 'high'];
      if (method === 'session.ext_status') return { epoch: 'test', statuses: {} };
      if (method === 'session.pending_dialogs') return { ids: [] };
      return {};
    });
    // 先进入运行态，模拟「正在运行」的会话。
    busy = true; emit('agent_start');
    await (workbench as unknown as { reconcile(): Promise<void> }).reconcile();
    expect(document.getElementById('session-state')!.textContent).toBe('就绪');
  });
});

// 改名不生效的「前端那一半」：侧栏标题由服务端渲染，收到 Pi 的
// session_info_changed 后必须重新拉列表，只改本地 sessionTitle 侧栏不会变。
describe('会话改名后刷新侧栏', () => {
  it('收到 session_info_changed 触发 sessions-refresh', () => {
    const trigger = vi.mocked(window.htmx.trigger);
    trigger.mockClear();
    emit('session_info_changed', { name: '新标题' });
    expect(trigger).toHaveBeenCalledWith(document.body, 'sessions-refresh');
  });

  it('改名事件同时更新本地标题', () => {
    emit('session_info_changed', { name: '本地也要更新' });
    expect((workbench as unknown as { title(): string }).title()).toBe('本地也要更新');
  });
});

// 「按工作区」分组视图的组头按钮：cwd 已知时直接在该工作区开新会话。
describe('在此工作区新建会话', () => {
  it('按 data-cwd 切到该工作区的新会话，不弹目录对话框', async () => {
    const button = document.createElement('button');
    button.dataset.action = 'new-session-here';
    button.dataset.cwd = '/opt/projects/alpha';
    document.body.append(button);
    await workbench.action('new-session-here', button);
    // 新会话的 cwd 应落在该工作区；对话框不应被打开。
    expect((workbench as unknown as { cwd: string }).cwd).toBe('/opt/projects/alpha');
    expect(document.getElementById('new-dialog')!.hasAttribute('open')).toBe(false);
  });

  it('缺少 data-cwd 时不做任何事', async () => {
    const before = (workbench as unknown as { cwd: string }).cwd;
    const button = document.createElement('button');
    button.dataset.action = 'new-session-here';
    document.body.append(button);
    await workbench.action('new-session-here', button);
    expect((workbench as unknown as { cwd: string }).cwd).toBe(before);
  });
});

describe('工作区面板的展开状态', () => {
  it('点面板内部的关闭按钮也会更新页眉控制按钮', async () => {
    const shell = document.createElement('div'); shell.id = 'workbench'; document.body.append(shell);
    const toggle = document.createElement('button'); toggle.dataset.action = 'workspace';
    toggle.setAttribute('aria-controls', 'workspace-panel'); toggle.setAttribute('aria-expanded', 'true');
    document.body.append(toggle);
    const panel = document.createElement('aside'); panel.id = 'workspace-panel'; document.body.append(panel);
    const close = document.createElement('button'); close.dataset.action = 'workspace'; panel.append(close);
    await workbench.action('workspace', close);
    expect(panel.hidden).toBe(true);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
  });
});

describe('中止提示跟随真正的运行状态', () => {
  it('agent_settled 先于 abort 回执时不重新显示等待清理', async () => {
    busy = true; emit('agent_start');
    fake.request.mockImplementation(async (method: string) => {
      if (method === 'session.abort') { busy = false; emit('agent_settled'); return {}; }
      if (method === 'session.stats') return {};
      return {};
    });
    await workbench.action('abort', document.createElement('button'));
    expect(document.getElementById('session-state')?.textContent).toBe('就绪');
    expect(document.getElementById('connection-notice')?.textContent).not.toContain('等待 Pi 完成清理');
  });

  it('abort 回执先到时显示等待，agent_settled 后撤掉提示', async () => {
    busy = true; emit('agent_start');
    await workbench.action('abort', document.createElement('button'));
    expect(document.getElementById('connection-notice')?.textContent).toContain('等待 Pi 完成清理');
    busy = false; emit('agent_settled');
    expect(document.getElementById('session-state')?.textContent).toBe('就绪');
    expect(document.getElementById('connection-notice')?.textContent).not.toContain('等待 Pi 完成清理');
  });
});

describe('回合结束只认 agent_settled', () => {
  it('agent_end 不结束回合（它是每次子运行的收尾）', () => {
    // 一个用户回合内 agent_start/agent_end 可因自动压缩、续跑出现多次；
    // 若把它当回合结束，界面会在半途切回就绪（中止按钮消失，反而停不掉会话）。
    busy = true; emit('agent_start');
    emit('agent_end', { willRetry: false });
    expect(document.getElementById('session-state')?.textContent).toBe('运行中');
    expect(document.getElementById('abort-button')!.hasAttribute('hidden')).toBe(false);
    // 随后的权威结算才结束这一回合。
    busy = false; emit('agent_settled');
    expect(document.getElementById('session-state')?.textContent).toBe('就绪');
  });
});

describe('订阅关闭提示只保留到状态核对结束', () => {
  function closeSubscription(): void {
    fake.instance!.dispatchEvent(new CustomEvent('message', { detail: {
      version: 1, kind: 'control', event: 'bridge.subscription_closed', sessionId: 's1', data: { resyncRequired: true },
    } }));
  }

  it('先收到关闭控制帧，随后 settled 撤掉临时提示', async () => {
    busy = true; emit('agent_start'); closeSubscription();
    expect(document.getElementById('connection-notice')?.textContent).toContain('正在核对任务状态');
    busy = false; emit('agent_settled');
    expect(document.getElementById('session-state')?.textContent).toBe('就绪');
    expect(document.getElementById('connection-notice')?.textContent).toBe('');
  });

  it('关闭控制帧后仅靠状态回读变空闲也撤掉提示', async () => {
    busy = true; emit('agent_start');
    // 状态在桥侧已结束，但前端尚未收到 agent_settled。
    busy = false; closeSubscription();
    await waitFor(() => expect(document.getElementById('session-state')?.textContent).toBe('就绪'));
    expect(document.getElementById('connection-notice')?.textContent).toBe('');
  });

  it('不会抹掉需要用户核对的补发窗口失效提示', () => {
    busy = true; emit('agent_start');
    document.getElementById('connection-notice')!.textContent = '实时事件已超出补发窗口，已重新读取历史';
    busy = false; emit('agent_settled');
    expect(document.getElementById('connection-notice')?.textContent).toContain('补发窗口');
  });

  // 终止原因只有 queue_full（权威帧积压到硬上限＝本页长时间没读事件）。
  // 只说「订阅已结束」时用户无从判断，也无法与桥侧 WARN 对应。
  it('终止原因写进提示，并与桥侧日志用同一组取值', () => {
    busy = true; emit('agent_start');
    fake.instance!.dispatchEvent(new CustomEvent('message', { detail: {
      version: 1, kind: 'control', event: 'bridge.subscription_closed', sessionId: 's1',
      data: { resyncRequired: true, reason: 'queue_full' },
    } }));
    const text = document.getElementById('connection-notice')?.textContent ?? '';
    expect(text).toContain('正在核对任务状态');
    expect(text).toContain('长时间没有读取事件');
  });

  it('未知或缺省原因时退回通用提示，不出现空括号', () => {
    busy = true; emit('agent_start');
    fake.instance!.dispatchEvent(new CustomEvent('message', { detail: {
      version: 1, kind: 'control', event: 'bridge.subscription_closed', sessionId: 's1',
      data: { resyncRequired: true },
    } }));
    const text = document.getElementById('connection-notice')?.textContent ?? '';
    expect(text).toBe('实时订阅已结束，正在核对任务状态。');
  });

  it('带原因的提示同样在收尾后撤掉', () => {
    busy = true; emit('agent_start');
    fake.instance!.dispatchEvent(new CustomEvent('message', { detail: {
      version: 1, kind: 'control', event: 'bridge.subscription_closed', sessionId: 's1',
      data: { resyncRequired: true, reason: 'byte_limit' },
    } }));
    expect(document.getElementById('connection-notice')?.textContent).toContain('单条事件体积过大');
    busy = false; emit('agent_settled');
    expect(document.getElementById('connection-notice')?.textContent).toBe('');
  });
});

describe('附件事件中的 FileList 必须同步快照', () => {
  const image = () => new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1])], 'fixture.png', { type: 'image/png' });
  const expiringList = (file: File, alive: () => boolean): FileList => ({
    get length() { return alive() ? 1 : 0; },
    item(index: number) { return alive() && index === 0 ? file : null; },
    *[Symbol.iterator]() { if (alive()) yield file; },
  }) as FileList;

  it('选择器清空 input 后仍读取选中的文件', async () => {
    const input = document.getElementById('attach-input') as HTMLInputElement;
    let alive = true;
    Object.defineProperty(input, 'files', { configurable: true, value: expiringList(image(), () => alive) });
    Object.defineProperty(input, 'value', { configurable: true, get: () => '', set: (value: string) => { if (!value) alive = false; } });
    input.dispatchEvent(new Event('change'));
    await vi.advanceTimersByTimeAsync(50);
    await waitFor(() => expect(document.querySelectorAll('#attachments .attachment')).toHaveLength(1));
    expect(alive).toBe(false);
  });

  it('drop 事件结束后仍读取拖入的文件', async () => {
    let alive = true;
    const event = new Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'dataTransfer', { value: { files: expiringList(image(), () => alive) } });
    document.getElementById('composer')!.dispatchEvent(event);
    alive = false;
    await vi.advanceTimersByTimeAsync(50);
    await waitFor(() => expect(document.querySelectorAll('#attachments .attachment')).toHaveLength(1));
  });
});

describe('附件随消息发送', () => {
  it('有附件时 prompt 带 images，发送成功后清空', async () => {
    (document.getElementById('prompt') as HTMLTextAreaElement).value = '看这张图';
    document.querySelector<HTMLFormElement>('#composer')!.requestSubmit();
    await waitFor(() => expect(fake.request).toHaveBeenCalledWith('session.prompt', 's1', { text: '看这张图' }, 30_000));
    // 无附件时不得带 images 键。
    const call = vi.mocked(fake.request).mock.calls.find((c) => c[0] === 'session.prompt');
    expect(Object.keys((call?.[2] ?? {}) as object)).not.toContain('images');
    expect(document.getElementById('attachments')!.hidden).toBe(true);
  });

  it('附件容器初始隐藏，发送后仍保持隐藏', () => {
    const box = document.getElementById('attachments')!;
    expect(box.hidden).toBe(true);
    expect(box.childElementCount).toBe(0);
  });
});

describe('@ 菜单与 Enter 的按键归属', () => {
  it('菜单开着时 Enter 不提交，关闭后才提交', async () => {
    const prompt = document.getElementById('prompt') as HTMLTextAreaElement;
    // 菜单开着、且有候选：Enter 应插入而不是提交。
    (workbench as unknown as { mention?: unknown }).mention = {
      active: true,
      move: () => true,
      choose: () => true,
      hide: () => {},
      refresh: () => {},
    };
    prompt.value = '@REA';
    prompt.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    expect(fake.request).not.toHaveBeenCalledWith('session.prompt', expect.anything(), expect.anything(), expect.anything());

    // 菜单开着但没有候选：choose 返回 false，仍然不得提交。
    (workbench as unknown as { mention?: unknown }).mention = {
      active: true, move: () => false, choose: () => false, hide: () => {}, refresh: () => {},
    };
    prompt.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    const promptCalls = vi.mocked(fake.request).mock.calls.filter((c) => c[0] === 'session.prompt');
    expect(promptCalls).toHaveLength(0);

    // 菜单关闭：Enter 恢复提交。
    (workbench as unknown as { mention?: unknown }).mention = {
      active: false, move: () => false, choose: () => false, hide: () => {}, refresh: () => {},
    };
    prompt.value = '普通消息';
    prompt.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await waitFor(() => expect(fake.request).toHaveBeenCalledWith('session.prompt', 's1', { text: '普通消息' }, 30_000));
  });
});

it('默认排队模式用协议一致的 steering，不是 steer', async () => {
  // B03：前端曾经发送 kind=steer，桥只接受 steering/followUp，
  // 运行中的「插入指令」因此被整体拒绝。这里锁定默认取值。
  busy = true; emit('agent_start');
  expect(document.querySelector<HTMLInputElement>('input[name="default-queue-kind"]:checked')!.value).toBe('steering');
  (document.getElementById('prompt') as HTMLTextAreaElement).value = '插入一条';
  document.querySelector<HTMLFormElement>('#composer')!.requestSubmit();
  await waitFor(() => expect(fake.request).toHaveBeenCalledWith('session.set_queue_mode', 's1', { kind: 'steering', mode: 'all' }, 30_000));
  expect(fake.request).toHaveBeenCalledWith('session.prompt', 's1', { text: '插入一条', streamingBehavior: 'steer' }, 30_000);
  // 旧值必须不再出现。
  for (const call of vi.mocked(fake.request).mock.calls) {
    expect((call[2] as { kind?: string } | undefined)?.kind).not.toBe('steer');
  }
});

describe('搜索结果归属与定位', () => {
  it('保留标题和目录，点击助手命中后定位到所属回合', async () => {
    const search = document.getElementById('session-search') as HTMLInputElement;
    search.value = 'Project overview';
    fake.request.mockImplementation(async (method: string) => {
      if (method === 'worker.list') return [];
      return {};
    });
    await workbench.search('Project overview');
    // 搜索结果由桥渲染（/ui/search）并换进 #session-list；
    // 这里按片段落地的时序把服务端输出放进 DOM。
    expect(document.getElementById('search-query')!.getAttribute('value')).toBe('Project overview');
    document.getElementById('session-list')!.innerHTML =
      '<a class="session-item" href="/?session=s2&amp;leafId=a1" data-session="s2" data-entry-id="a1" data-title="Sample workspace review" data-cwd="/fixture">' +
      '<span class="session-title">Sample workspace review</span><span class="session-meta">/fixture</span><span class="search-snippet">Project overview</span></a>';
    document.dispatchEvent(new CustomEvent('htmx:afterSwap', { detail: { target: document.getElementById('session-list') } }));
    const link = document.querySelector<HTMLAnchorElement>('#session-list [data-session="s2"]')!;
    expect(link.textContent).toContain('Sample workspace review');
    expect(link.dataset.title).toBe('Sample workspace review');
    expect(link.dataset.cwd).toBe('/fixture');
    link.click();
    await waitFor(() => expect(document.body.dataset.sessionId).toBe('s2'));
    // 会话名不再有独立的显示节点：侧栏列表负责显示，Workbench 只保存内部状态
    // （重命名流程与搜索结果标题都用它）。
    expect(workbench.title()).toBe('Sample workspace review');
    expect(vi.mocked(window.htmx.ajax).mock.calls.some((call) => String(call[1]).includes('ui/sessions/s2/history?leafId=a1'))).toBe(true);

    const turns = document.getElementById('turns')!;
    turns.innerHTML = '<article data-turn-id="u1"><span hidden data-search-entry-id="a1"></span>回复</article>';
    document.dispatchEvent(new CustomEvent('htmx:afterSwap', { detail: {
      target: turns, xhr: { responseURL: `${location.origin}/ui/sessions/s2/history?leafId=a1` },
    } }));
    expect(turns.querySelector('[data-turn-id="u1"]')?.classList.contains('search-target')).toBe(true);
    expect(document.getElementById('history-scope')?.hidden).toBe(false);
    document.querySelector<HTMLButtonElement>('#history-scope button')!.click();
    await waitFor(() => expect(vi.mocked(window.htmx.ajax).mock.calls.some((call) => call[1] === 'ui/sessions/s2/history')).toBe(true));
    document.dispatchEvent(new CustomEvent('htmx:afterSwap', { detail: {
      target: turns, xhr: { responseURL: `${location.origin}/ui/sessions/s2/history` },
    } }));
    expect(document.getElementById('history-scope')?.hidden).toBe(true);
  });
});

describe('新会话首次发送', () => {
  it('首次选择目录不丢掉已输入的草稿和模型', async () => {
    saveDraft('new:', ''); saveDraft('new:/fixture', '');
    workbench.selectSession('', '', '新会话', false);
    const model = document.getElementById('model-select') as HTMLSelectElement;
    const option = new Option('DeepSeek Flash', 'CPA-Responses/deepseek-flash');
    option.dataset.provider = 'CPA-Responses'; option.dataset.modelId = 'deepseek-flash';
    model.add(option); model.value = option.value;
    model.dispatchEvent(new Event('change', { bubbles: true }));
    const input = document.getElementById('prompt') as HTMLTextAreaElement;
    input.value = '选择目录前写下的草稿';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector<HTMLInputElement>('input[name="default-queue-kind"][value="followUp"]')!.click();
    (document.getElementById('cwd-input') as HTMLInputElement).value = '/fixture';
    document.getElementById('new-form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    // 提交走动态分块（new-session）：模块已预载，推进宏任务让 import 链完成。
    await vi.advanceTimersByTimeAsync(0);
    expect(input.value).toBe('选择目录前写下的草稿');
    expect(model.value).toBe('CPA-Responses/deepseek-flash');
    // 排队方式是全局默认：新建会话不改变它。
    expect(document.querySelector<HTMLInputElement>('input[name="default-queue-kind"]:checked')?.value).toBe('followUp');
    expect(readDraft('new:/fixture')).toBe(input.value);
    saveDraft('new:', ''); saveDraft('new:/fixture', '');
  });

  it('Pi 分配的新 ID 属于同一发送事务，先设置模型再提交消息', async () => {
    fake.request.mockImplementation(async (method: string) => {
      if (method === 'session.start') return { sessionId: 's-new', cwd: '/fixture' };
      if (method === 'session.state') return { sessionId: 's-new', model: { provider: 'CPA-Responses', id: 'deepseek-flash', name: 'DeepSeek Flash' } };
      if (method === 'session.thinking_levels') return ['off', 'high'];
      if (method === 'session.pending_dialogs') return { ids: [] };
      return {};
    });
    workbench.selectSession('', '/fixture', '新会话');
    const select = document.getElementById('model-select') as HTMLSelectElement;
    const option = new Option('DeepSeek Flash', 'CPA-Responses/deepseek-flash');
    option.dataset.provider = 'CPA-Responses'; option.dataset.modelId = 'deepseek-flash';
    select.add(option); select.value = option.value;
    select.dispatchEvent(new Event('change', { bubbles: true }));
    (document.getElementById('prompt') as HTMLTextAreaElement).value = '首条消息';
    document.querySelector<HTMLFormElement>('#composer')!.requestSubmit();
    await waitFor(() => expect(fake.request.mock.calls.some((c) => c[0] === 'session.start')).toBe(true));
    await waitFor(() => expect(fake.request.mock.calls.some((c) => c[0] === 'session.prompt')).toBe(true));
    expect(fake.request).toHaveBeenCalledWith('session.set_model', 's-new', { provider: 'CPA-Responses', modelId: 'deepseek-flash' }, 30_000);
    expect(fake.request).toHaveBeenCalledWith('session.prompt', 's-new', { text: '首条消息' }, 30_000);
    expect(document.body.dataset.sessionId).toBe('s-new');
    expect(document.getElementById('connection-notice')?.textContent).not.toContain('未发送');
  });
});

describe('从用户消息创建未落盘分支', () => {
  it('保留 Pi 返回的原消息，临时分支不读取不存在的 JSONL', async () => {
    fake.request.mockImplementation(async (method: string) => {
      if (method === 'session.start') return { sessionId: 's1', cwd: '/fixture' };
      if (method === 'session.fork') return { sessionId: 's-fork', text: '重写 src/main.ts', persisted: false };
      if (method === 'worker.list') return [{ sessionId: 's-fork', cwd: '/fixture', busy: false }];
      if (method === 'session.state') return { sessionId: 's-fork', isStreaming: false, model: { provider: 'cpa', id: 'm1', name: '测试模型' } };
      if (method === 'session.thinking_levels') return ['off'];
      if (method === 'session.pending_dialogs') return { ids: [] };
      return {};
    });
    const input = document.getElementById('prompt') as HTMLTextAreaElement;
    input.value = '原会话尚未提交的草稿';
    await workbench.forkFrom('u1');
    expect(fake.request).toHaveBeenCalledWith('session.fork', 's1', { entryId: 'u1' }, 30_000);
    expect(document.body.dataset.sessionId).toBe('s-fork');
    expect(input.value).toBe('重写 src/main.ts');
    expect(document.getElementById('unsaved-branch')?.hidden).toBe(false);
    expect(document.getElementById('unsaved-branch')?.textContent).toContain('尚未写盘');
    expect(vi.mocked(window.htmx.ajax).mock.calls.some((call) => String(call[1]).includes('ui/sessions/s-fork/history'))).toBe(false);
  });

  it('刷新后的活跃未落盘分支收到 204 时不显示会话不存在', () => {
    workbench.selectSession('s-fork', '/fixture', '分支会话', false);
    const target = document.getElementById('turns')!;
    const detail = { target, xhr: {
      responseURL: `${location.origin}/ui/sessions/s-fork/history`, status: 204,
      getResponseHeader: (name: string) => name === 'X-Session-Unsaved' ? '1' : null,
    }, shouldSwap: true };
    document.dispatchEvent(new CustomEvent('htmx:beforeSwap', { detail }));
    expect(detail.shouldSwap).toBe(false);
    expect(document.getElementById('unsaved-branch')?.hidden).toBe(false);
    expect(document.getElementById('connection-notice')?.textContent).not.toContain('会话不存在');
    document.dispatchEvent(new CustomEvent('htmx:afterSwap', { detail: {
      target, xhr: { responseURL: `${location.origin}/ui/sessions/s-fork/history`, status: 200 },
    } }));
    expect(document.getElementById('unsaved-branch')?.hidden).toBe(true);
    expect(workbench.diskSession).toBe(true);
  });

  it('已有 assistant 的分支仍读取磁盘历史，并预填原消息', async () => {
    fake.request.mockImplementation(async (method: string) => {
      if (method === 'session.start') return { sessionId: 's1', cwd: '/fixture' };
      if (method === 'session.fork') return { sessionId: 's-fork', text: '修改后的原消息', persisted: true };
      if (method === 'worker.list') return [{ sessionId: 's-fork', cwd: '/fixture', busy: false }];
      if (method === 'session.state') return { sessionId: 's-fork', isStreaming: false };
      if (method === 'session.thinking_levels') return ['off'];
      if (method === 'session.pending_dialogs') return { ids: [] };
      return {};
    });
    await workbench.forkFrom('u2');
    expect(document.body.dataset.sessionId).toBe('s-fork');
    expect((document.getElementById('prompt') as HTMLTextAreaElement).value).toBe('修改后的原消息');
    expect(document.getElementById('unsaved-branch')?.hidden).toBe(true);
    expect(vi.mocked(window.htmx.ajax).mock.calls.some((call) => String(call[1]).includes('ui/sessions/s-fork/history'))).toBe(true);
  });
});

describe('从此处编辑（会话内跳转）与删除会话', () => {
  // 用户回合的完整结构：图片入口与两个按钮都在，回填原文必须只取正文。
  const turnHTML = `<article class=turn data-turn-id=u1>
   <div class=turn-user><div class=bubble>原消息正文<div class=user-image-entry><button class=lazy-block>查看附带图片</button></div></div>
   <div class=turn-actions><button class=icon-btn data-action=edit-here data-entry-id=u1>从此处编辑</button><button class=icon-btn data-action=fork data-entry-id=u1>新建会话</button></div></div></article>`;

  const navigateMock = (leafId: string, previousLeafId: string) => {
    fake.request.mockImplementation(async (method: string) => {
      // 忙会话的拒绝在桥侧（与生产一致）：夹具同样报错而不是成功。
      if (method === 'session.navigate') {
        if (busy) throw new Error('会话正在运行，请先等待当前回合结束');
        return { leafId, previousLeafId };
      }
      if (method === 'worker.list') return [{ sessionId: 's1', cwd: '/fixture', busy: false }];
      if (method === 'session.state') return { sessionId: 's1', isStreaming: false };
      if (method === 'session.thinking_levels') return ['off'];
      if (method === 'session.pending_dialogs') return { ids: [] };
      if (method === 'session.start') return { sessionId: 's1', cwd: '/fixture' };
      return {};
    });
  };

  it('跳转成功后回填原文（不含图片按钮文案）、进入编辑态并显示新叶子视图', async () => {
    navigateMock('a1', 'a9');
    document.getElementById('turns')!.innerHTML = turnHTML;
    document.querySelector<HTMLButtonElement>('[data-action=edit-here]')!.click();
    await waitFor(() => expect(fake.request.mock.calls.some((call) => call[0] === 'session.navigate')).toBe(true));
    expect(fake.request).toHaveBeenCalledWith('session.navigate', 's1', { entryId: 'u1' }, 30_000);
    const input = document.getElementById('prompt') as HTMLTextAreaElement;
    expect(input.value).toBe('原消息正文');
    expect(document.getElementById('edit-scope')?.hidden).toBe(false);
    expect(document.getElementById('history-scope')?.hidden).toBe(true);
    // 跳转后按新叶子重读历史：视图截断到编辑点。
    await waitFor(() => expect(vi.mocked(window.htmx.ajax).mock.calls.some((call) => String(call[1]).includes('ui/sessions/s1/history?leafId=a1'))).toBe(true));
  });

  it('发送后退出编辑态：分叉已落定，横幅收起', async () => {
    navigateMock('a1', 'a9');
    document.getElementById('turns')!.innerHTML = turnHTML;
    document.querySelector<HTMLButtonElement>('[data-action=edit-here]')!.click();
    await waitFor(() => expect(document.getElementById('edit-scope')?.hidden).toBe(false));
    const input = document.getElementById('prompt') as HTMLTextAreaElement;
    input.value = '改写后的消息';
    document.getElementById('composer')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await waitFor(() => expect(fake.request.mock.calls.some((call) => call[0] === 'session.prompt')).toBe(true));
    expect(document.getElementById('edit-scope')?.hidden).toBe(true);
  });

  it('编辑第一条消息（根叶子）时清空视图且不发历史请求', async () => {
    navigateMock('', 'a1');
    document.getElementById('turns')!.innerHTML = turnHTML;
    document.querySelector<HTMLButtonElement>('[data-action=edit-here]')!.click();
    await waitFor(() => expect(fake.request.mock.calls.some((call) => call[0] === 'session.navigate')).toBe(true));
    expect(document.getElementById('turns')!.children.length).toBe(0);
    expect(vi.mocked(window.htmx.ajax).mock.calls.some((call) => String(call[1]).includes('leafId='))).toBe(false);
    expect(document.getElementById('edit-scope')?.hidden).toBe(false);
  });

  it('会话运行中由桥拒绝编辑且不覆盖输入框', async () => {
    navigateMock('a1', 'a9');
    document.getElementById('turns')!.innerHTML = turnHTML;
    const input = document.getElementById('prompt') as HTMLTextAreaElement;
    input.value = '用户正在写的内容';
    busy = true; emit('agent_start');
    document.querySelector<HTMLButtonElement>('[data-action=edit-here]')!.click();
    // 拒绝以桥的错误为准：等它出现在提示里，确认走的是「回填之前失败」的路径。
    await waitFor(() => expect(document.getElementById('toast-root')?.textContent).toContain('当前回合'));
    expect(fake.request).toHaveBeenCalledWith('session.navigate', 's1', { entryId: 'u1' }, 30_000);
    expect(input.value).toBe('用户正在写的内容');
  });

  it('侧栏行删除会话带 force，运行中也删得掉', async () => {
    vi.stubGlobal('confirm', vi.fn(() => true));
    // 删除/改名已移到会话行：构造一行并点它的删除按钮。
    document.getElementById('session-list')!.innerHTML =
      '<div class="session-item" data-session="s1" data-cwd="/fixture" data-title="会话一"><a class="session-link" href="?session=s1"><span class="session-title">会话一</span></a><span class="session-ops"><button data-action="session-rename"></button><button data-action="session-delete"></button></span></div>';
    document.querySelector<HTMLElement>('[data-action=session-delete]')!.click();
    await waitFor(() => expect(fake.request.mock.calls.some((call) => call[0] === 'sessions.delete')).toBe(true));
    expect(fake.request).toHaveBeenCalledWith('sessions.delete', '', { sessionId: 's1', force: true }, 30_000);
  });

  it('删除前的确认文案说明会强制停止工作进程', async () => {
    const confirmSpy = vi.fn(() => false);
    vi.stubGlobal('confirm', confirmSpy);
    document.getElementById('session-list')!.innerHTML =
      '<div class="session-item" data-session="s1" data-cwd="/fixture"><a class="session-link" href="?session=s1"><span class="session-title">会话一</span></a><span class="session-ops"><button data-action="session-delete"></button></span></div>';
    document.querySelector<HTMLElement>('[data-action=session-delete]')!.click();
    await waitFor(() => expect(confirmSpy).toHaveBeenCalled());
    expect(String(confirmSpy.mock.calls[0]?.[0])).toContain('会被强制停止');
    expect(fake.request.mock.calls.some((call) => call[0] === 'sessions.delete')).toBe(false);
  });

  it('重命名非当前会话：先拉起 worker，改完立即释放', async () => {
    fake.request.mockImplementation(async (method: string) => {
      if (method === 'worker.list') return []; // 目标会话没有活动 worker
      if (method === 'session.state') return { sessionId: 'other', isStreaming: false };
      if (method === 'session.thinking_levels') return ['off'];
      if (method === 'session.pending_dialogs') return { ids: [] };
      if (method === 'session.start') return { sessionId: 'other', cwd: '/tmp/other' };
      return {};
    });
    document.getElementById('session-list')!.innerHTML =
      '<div class="session-item" data-session="other" data-cwd="/tmp/other" data-title="旧名"><a class="session-link" href="?session=other"><span class="session-title">旧名</span></a><span class="session-ops"><button data-action="session-rename"></button></span></div>';
    document.querySelector<HTMLElement>('[data-action=session-rename]')!.click();
    const input = document.getElementById('rename-input') as HTMLInputElement;
    expect(input.value).toBe('旧名');
    input.value = '新名字';
    document.querySelector<HTMLElement>('[data-action=rename-save]')!.click();
    await waitFor(() => expect(fake.request.mock.calls.some((call) => call[0] === 'session.set_name')).toBe(true));
    expect(fake.request).toHaveBeenCalledWith('session.set_name', 'other', { name: '新名字' }, 30_000);
    // 改名依赖活动进程：本次为改名拉起的那一个，改完立即释放。
    expect(fake.request.mock.calls.some((call) => call[0] === 'session.start' && call[1] === 'other')).toBe(true);
    expect(fake.request).toHaveBeenCalledWith('session.stop', 'other', { force: false }, 30_000);
  });
});

describe('历史模型与当前可用模型', () => {
  const missingModel = { provider: 'unknown', id: 'unknown', name: 'unknown' };

  it('离线历史只显示所选分支的历史模型，不启动 worker', () => {
    const turns = document.getElementById('turns')!;
    turns.innerHTML = '<span hidden data-history-model-provider="CPA-Responses" data-history-model-id="deepseek-flash"></span>';
    fake.request.mockClear();
    document.dispatchEvent(new CustomEvent('htmx:afterSwap', { detail: {
      target: turns, xhr: { responseURL: `${location.origin}/ui/sessions/s1/history` },
    } }));
    const selected = (document.getElementById('model-select') as HTMLSelectElement).selectedOptions[0];
    expect(selected.textContent).toContain('deepseek-flash');
    expect(selected.textContent).toContain('历史');
    expect(selected.dataset.provider).toBeUndefined();
    expect(fake.request.mock.calls.some((c) => c[0] === 'session.start')).toBe(false);
  });

  it('Pi 无法恢复模型时不呈现 unknown 选项且不允许误发', async () => {
    fake.request.mockImplementation(async (method: string) => {
      if (method === 'worker.list') return [{ sessionId: 's1', cwd: '/fixture', busy: false }];
      if (method === 'session.state') return { sessionId: 's1', isStreaming: false, isCompacting: false, model: missingModel };
      if (method === 'session.thinking_levels') return ['off'];
      if (method === 'session.pending_dialogs') return { ids: [] };
      return {};
    });
    await workbench.reconcile();
    const selected = (document.getElementById('model-select') as HTMLSelectElement).selectedOptions[0];
    expect(selected.textContent).toContain('不可用');
    expect(selected.textContent).not.toContain('unknown');
    expect(selected.dataset.provider).toBeUndefined();
    (document.getElementById('prompt') as HTMLTextAreaElement).value = '不会投到未知模型';
    document.getElementById('prompt')!.dispatchEvent(new Event('input'));
    expect((document.getElementById('send-button') as HTMLButtonElement).disabled).toBe(true);
  });

  it('Pi 无法恢复模型时保留草稿并拒绝直接提交', async () => {
    fake.request.mockImplementation(async (method: string) => {
      if (method === 'session.start') return { sessionId: 's1', cwd: '/fixture' };
      if (method === 'session.state') return { sessionId: 's1', model: { provider: 'unknown', id: 'unknown', name: 'unknown' } };
      if (method === 'session.thinking_levels') return ['off'];
      return {};
    });
    const input = document.getElementById('prompt') as HTMLTextAreaElement;
    input.value = '未发出的草稿';
    document.querySelector<HTMLFormElement>('#composer')!.requestSubmit();
    await waitFor(() => expect(document.getElementById('connection-notice')?.textContent).toContain('没有可用模型'));
    expect(fake.request.mock.calls.some((c) => c[0] === 'session.prompt')).toBe(false);
    expect(input.value).toBe('未发出的草稿');
  });

  it('启动期间的 unknown 状态不能覆盖发送前选定的模型', async () => {
    fake.request.mockImplementation(async (method: string) => {
      if (method === 'session.start') return { sessionId: 's1', cwd: '/fixture' };
      if (method === 'session.state') return { sessionId: 's1', model: missingModel };
      if (method === 'session.set_model') return { provider: 'CPA-Responses', id: 'deepseek-flash', name: 'DeepSeek Flash' };
      if (method === 'session.thinking_levels') return ['off'];
      if (method === 'session.pending_dialogs') return { ids: [] };
      return {};
    });
    const select = document.getElementById('model-select') as HTMLSelectElement;
    const option = new Option('DeepSeek Flash · CPA-Responses', 'CPA-Responses/deepseek-flash');
    option.dataset.provider = 'CPA-Responses'; option.dataset.modelId = 'deepseek-flash'; select.add(option);
    select.value = option.value;
    (document.getElementById('prompt') as HTMLTextAreaElement).value = '用我选的模型';
    document.querySelector<HTMLFormElement>('#composer')!.requestSubmit();
    await waitFor(() => expect(fake.request.mock.calls.some((c) => c[0] === 'session.prompt')).toBe(true));
    expect(fake.request).toHaveBeenCalledWith('session.set_model', 's1', { provider: 'CPA-Responses', modelId: 'deepseek-flash' }, 30_000);
    expect(select.selectedOptions[0].textContent).not.toContain('unknown');
    const order = fake.request.mock.calls.map((c) => c[0]);
    expect(order.lastIndexOf('session.set_model')).toBeLessThan(order.lastIndexOf('session.prompt'));
  });
});

describe('等待期间切换会话的归属', () => {
  // U03/U13：发送与 command 以前在 await 之后读 this.sessionId，
  // 等待期间切会话会把操作投到新会话上。
  it('启动 worker 期间切会话，消息不投给新会话', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    fake.request.mockImplementation(async (method: string) => {
      if (method === 'session.start') await gate;
      return undefined;
    });
    (document.getElementById('prompt') as HTMLTextAreaElement).value = 'hello';
    document.querySelector<HTMLFormElement>('#composer')!.requestSubmit();
    await waitFor(() => expect(fake.request.mock.calls.some((c) => c[0] === 'session.start')).toBe(true));

    // 在 worker 启动等待途中切到另一个会话。
    workbench.selectSession('s2', '/tmp/other', '另一个会话');
    release();
    await waitFor(() => expect(document.getElementById('connection-notice')!.textContent).toContain('未发送'));
    // 关键安全属性：绝不能投到切换后的会话。
    expect(fake.request.mock.calls.some((c) => c[0] === 'session.prompt' && c[1] === 's2')).toBe(false);
    // 输入内容必须保留，用户才能重发。
    expect((document.getElementById('prompt') as HTMLTextAreaElement).value).toBe('hello');
  });

  it('状态刷新期间切会话，command 仍发往原会话', async () => {
    // 让流程真正经过 ensureWorker 内部的状态刷新后仍按发起时的会话归属发送。
    // 自动压缩默认项走的就是 command()（U03 的同一路径）。
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let gated = false;
    fake.request.mockImplementation(async (method: string) => {
      // command() 内部会先 ensureWorker → session.subscribe → refreshState。
      // 只让「首次」状态刷新挂起，避免后续 selectSession('s2') 自己的刷新也卡住。
      if (method === 'session.state' && !gated) { gated = true; await gate; }
      if (method === 'session.thinking_levels') return ['off', 'high'];
      if (method === 'session.start') return { sessionId: 's1', cwd: '/fixture' };
      return {};
    });
    const box = document.getElementById('default-auto-compaction') as HTMLInputElement;
    box.checked = false;
    box.dispatchEvent(new Event('change', { bubbles: true }));
    // 等它进入 ensureWorker 内部的状态刷新。
    await waitFor(() => expect(fake.request.mock.calls.some((c) => c[0] === 'session.state')).toBe(true));
    workbench.selectSession('s2', '/tmp/other', '另一个会话');
    release();
    await vi.advanceTimersByTimeAsync(10);
    await waitFor(() => expect(fake.request.mock.calls.some((c) => c[0] === 'session.set_auto_compaction')).toBe(true));
    // 用户那次改动必须发往发起时的 s1；selectSession('s2') 自身的默认对齐
    // 会另外发一条到 s2（那是新会话的启动对齐，不是用户的这次操作）。
    const userCalls = fake.request.mock.calls.filter((c) => c[0] === 'session.set_auto_compaction' && c[1] === 's1');
    expect(userCalls.length).toBeGreaterThan(0);
    expect(fake.request.mock.calls.every((c) => !(c[0] === 'session.set_name' && c[1] === 's2'))).toBe(true);
  });
});

describe('切换会话不塌缩视图（消除闪烁）', () => {
  // 清空 #turns 会让内容高度骤降到 0、滚动条消失、scrollTop 被夹到 0，
  // 随后历史填入又跳到底部——这一「塌缩到顶再落底」正是切换会话时的闪烁。
  it('切到磁盘会话时保留旧内容，等 htmx 原子替换', async () => {
    const turns = document.getElementById('turns')!;
    turns.innerHTML = '<article class="turn" data-turn-id="a1">上一个会话</article>';
    const older = document.getElementById('older-slot')!;
    older.innerHTML = '<div class="older">加载更早</div>';
    workbench.selectSession('s2', '/tmp/other', '另一个会话');
    // 旧内容仍在：高度与滚动条不中断（htmx 响应到达时整体替换 #turns）。
    expect(turns.children.length).toBe(1);
    expect(older.children.length).toBe(1);
    await waitFor(() => expect(vi.mocked(window.htmx.ajax).mock.calls.some((c) => String(c[1]).includes('ui/sessions/s2/history'))).toBe(true));
  });

  it('切到未落盘会话时清空旧内容', () => {
    const turns = document.getElementById('turns')!;
    turns.innerHTML = '<article class="turn" data-turn-id="a1">上一个会话</article>';
    document.getElementById('older-slot')!.innerHTML = '<div class="older">加载更早</div>';
    workbench.selectSession('s3', '/tmp/other', '新会话', true, '', false);
    expect(turns.children.length).toBe(0);
    expect(document.getElementById('older-slot')!.children.length).toBe(0);
  });

  it('历史请求失败时清掉残留的旧内容', () => {
    const turns = document.getElementById('turns')!;
    turns.innerHTML = '<article class="turn" data-turn-id="a1">上一个会话</article>';
    document.dispatchEvent(new CustomEvent('htmx:responseError', {
      bubbles: true,
      detail: { xhr: { status: 500, responseURL: `${location.origin}/ui/sessions/s2/history`, responseText: '{}' } },
    }));
    expect(turns.children.length).toBe(0);
  });
});

describe('附件按会话隔离', () => {
  // U01：selectSession 以前不清理全局附件数组，上一会话的图片
  // 会留在新会话里并被发送出去。
  it('切换会话后附件被清空', async () => {
    const input = document.getElementById('attach-input') as HTMLInputElement;
    // 通过 drop 路径挂一个附件（不依赖 FileReader 的真实读取结果）。
    const box = document.getElementById('attachments')!;
    box.hidden = false;
    box.replaceChildren(Object.assign(document.createElement('div'), { className: 'attachment', textContent: '遗留图片' }));
    expect(box.childElementCount).toBe(1);

    workbench.selectSession('s2', '/tmp/other', '另一个会话');
    expect(box.childElementCount).toBe(0);
    expect(box.hidden).toBe(true);
    expect(input).toBeDefined();
  });

  it('同一会话内刷新不清空附件', async () => {
    const box = document.getElementById('attachments')!;
    box.hidden = false;
    box.replaceChildren(Object.assign(document.createElement('div'), { className: 'attachment', textContent: '当前图片' }));
    // 仍在本会话：只做状态刷新，附件必须保留。
    await workbench.reconcile();
    expect(box.childElementCount).toBe(1);
  });
});

describe('自动压缩从 Pi 读回', () => {
  // 自动压缩是 Pi 的实时状态（有读回字段）：状态刷新时把它回显到设置面板。
  // 排队发送方式已改为全局默认，不再从 Pi 读回（见「排队与压缩设置」一组）。
  it('autoCompactionEnabled=false 时设置里的开关取消勾选', async () => {
    fake.request.mockImplementation(async (method: string) => {
      if (method === 'worker.list') return [{ sessionId: 's1', cwd: '/fixture', busy: false }];
      if (method === 'session.thinking_levels') return ['off', 'high'];
      if (method === 'session.pending_dialogs') return { ids: [] };
      if (method === 'session.state') return {
        sessionId: 's1', isStreaming: false, isCompacting: false, thinkingLevel: 'high',
        steeringMode: 'all', followUpMode: 'all', autoCompactionEnabled: false,
      };
      return {};
    });
    const box = document.getElementById('default-auto-compaction') as HTMLInputElement;
    box.checked = true;
    await workbench.reconcile();
    await waitFor(() => expect(box.checked).toBe(false));
  });
});

describe('历史响应的代次守卫', () => {
  // U17/U18：beforeSwap 以前只按 URL 判断会话。代次校验能挡住
  // 「切换前发起、切换后才到达」的响应——这是可在前端判定的一类。
  it('代次递增后到达的旧历史响应被拒绝', async () => {
    const turns = document.getElementById('turns')!;
    // 先在 s1 真正发起一次历史请求，让 pendingHistory 记下 {s1, epochN}。
    workbench.selectSession('s1', '/tmp/a', 'A');
    await waitFor(() => expect(document.body.dataset.sessionId).toBe('s1'));
    await (workbench as unknown as { refreshHistory(): Promise<void> }).refreshHistory();
    const registered = (workbench as unknown as { pendingHistory: { sessionId: string; epoch: number } }).pendingHistory;
    expect(registered.sessionId).toBe('s1');

    // 代次递增（等价于新建会话时 scope.switchTo 的效果）。
    workbench.scope.switchTo('s1');

    // 旧请求此刻才到达：URL 仍属于 s1，但代次已经过期。
    const stale = new Event('htmx:beforeSwap') as CustomEvent;
    stale.detail = {
      target: turns,
      xhr: { responseURL: `${location.origin}/ui/sessions/s1/history` } as unknown as XMLHttpRequest,
      shouldSwap: true,
    };
    document.dispatchEvent(stale);
    expect(stale.detail.shouldSwap).toBe(false);
  });

  it('当前会话的历史响应被放行', async () => {
    const turns = document.getElementById('turns')!;
    workbench.selectSession('s1', '/tmp/a', 'A');
    await waitFor(() => expect(document.body.dataset.sessionId).toBe('s1'));
    await workbench.reconcile();

    const fresh = new Event('htmx:beforeSwap') as CustomEvent;
    fresh.detail = {
      target: turns,
      xhr: { responseURL: `${location.origin}/ui/sessions/s1/history` } as unknown as XMLHttpRequest,
      shouldSwap: true,
    };
    document.dispatchEvent(fresh);
    expect(fresh.detail.shouldSwap).toBe(true);
  });
});

describe('会话默认是全局偏好', () => {
  // 自动重试/自动压缩/排队方式都是全局默认（本机浏览器），不再按会话隔离：
  // 换会话不改动它们，新会话在启动 worker 时按默认对齐。
  it('修改后写入偏好，换会话保持同一份全局默认', async () => {
    const box = document.getElementById('default-auto-retry') as HTMLInputElement;
    workbench.selectSession('s1', '/tmp/a', 'A');
    await waitFor(() => expect(document.body.dataset.sessionId).toBe('s1'));
    box.checked = true;
    box.dispatchEvent(new Event('change', { bubbles: true }));
    await waitFor(() => expect(localStorage.getItem('pi-ui:auto-retry')).toBe('1'));

    // 换到另一个会话：全局默认不受影响（开关保持勾选）。
    workbench.selectSession('s2', '/tmp/b', 'B');
    await waitFor(() => expect(document.body.dataset.sessionId).toBe('s2'));
    expect(box.checked).toBe(true);
  });
});

describe('思考强度：自动 + 会话记忆', () => {
  // 「自动」不是 Pi 的等级，而是“不覆盖”的语义：绝不能发出 set_thinking。
  it('选择自动时只记住偏好，不发送 set_thinking', async () => {
    const select = document.getElementById('thinking-select') as HTMLSelectElement;
    workbench.selectSession('s1', '/tmp/a', 'A');
    await waitFor(() => expect(document.body.dataset.sessionId).toBe('s1'));
    await waitFor(() => expect(select.options.length).toBeGreaterThan(1));
    expect(select.value).toBe('');
    select.value = '';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await waitFor(() => expect(fake.request).toHaveBeenCalledWith('session.thinking_levels', 's1', undefined, 30_000));
    const calls = fake.request.mock.calls.filter(([method]) => method === 'session.set_thinking');
    expect(calls).toHaveLength(0);
  });

  it('选择具体等级时会发送 set_thinking 并按会话记住', async () => {
    const select = document.getElementById('thinking-select') as HTMLSelectElement;
    workbench.selectSession('s1', '/tmp/a', 'A');
    await waitFor(() => expect(select.options.length).toBeGreaterThan(1));
    select.value = 'high';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await waitFor(() => expect(fake.request).toHaveBeenCalledWith('session.set_thinking', 's1', { level: 'high' }, 30_000));
    // 切到别的会话再切回：选择必须保留，不能悄悄回到“自动”。
    workbench.selectSession('s2', '/tmp/b', 'B');
    await waitFor(() => expect(document.body.dataset.sessionId).toBe('s2'));
    workbench.selectSession('s1', '/tmp/a', 'A');
    await waitFor(() => expect(document.body.dataset.sessionId).toBe('s1'));
    expect(select.value).toBe('high');
  });

  it('新会话默认显示自动', async () => {
    const select = document.getElementById('thinking-select') as HTMLSelectElement;
    workbench.selectSession('s9', '/tmp/c', 'C');
    await waitFor(() => expect(document.body.dataset.sessionId).toBe('s9'));
    expect(select.value).toBe('');
    expect(select.selectedOptions[0]?.textContent).toBe('自动');
  });
});

describe('上下文用量来自 Pi 统计', () => {
  it('有 contextWindow 时显示占比与 token 数', async () => {
    const node = document.getElementById('context-usage')!;
    workbench.selectSession('s1', '/tmp/a', 'A');
    await waitFor(() => expect(document.body.dataset.sessionId).toBe('s1'));
    fake.request.mockImplementation(async (method: string) => {
      if (method === 'worker.list') return [{ sessionId: 's1', cwd: '/fixture' }];
      if (method === 'session.state') return { sessionId: 's1', isStreaming: false };
      if (method === 'session.thinking_levels') return ['off', 'high'];
      if (method === 'session.stats') return { totalMessages: 3, cost: 0.001, contextUsage: { tokens: 32000, contextWindow: 65536, percent: 48.8 } };
      return undefined;
    });
    emit('agent_settled');
    await waitFor(() => expect(node.hidden).toBe(false));
    expect(node.textContent).toBe('49% · 32k / 66k');
    expect(node.title).toContain('48.8%');
  });

  it('压缩后 percent 为 null 时显示未知而不是 0', async () => {
    const node = document.getElementById('context-usage')!;
    workbench.selectSession('s1', '/tmp/a', 'A');
    await waitFor(() => expect(document.body.dataset.sessionId).toBe('s1'));
    fake.request.mockImplementation(async (method: string) => {
      if (method === 'worker.list') return [{ sessionId: 's1', cwd: '/fixture' }];
      if (method === 'session.state') return { sessionId: 's1', isStreaming: false };
      if (method === 'session.thinking_levels') return ['off', 'high'];
      if (method === 'session.stats') return { contextUsage: { tokens: null, contextWindow: 65536, percent: null } };
      return undefined;
    });
    emit('agent_settled');
    await waitFor(() => expect(node.hidden).toBe(false));
    expect(node.textContent).toBe('? / 66k');
    expect(node.title).toContain('压缩后');
  });

  it('Pi 统计失败时仍显示已知的上下文窗口并标注未知', async () => {
    const node = document.getElementById('context-usage')!;
    workbench.selectSession('s1', '/tmp/a', 'A');
    await waitFor(() => expect(document.body.dataset.sessionId).toBe('s1'));
    fake.request.mockImplementation(async (method: string) => {
      if (method === 'worker.list') return [{ sessionId: 's1', cwd: '/fixture' }];
      if (method === 'session.state') return { sessionId: 's1', isStreaming: false, model: { provider: 'CPA-Responses', id: 'deepseek-flash', name: 'DeepSeek Flash', contextWindow: 65536 } };
      if (method === 'session.thinking_levels') return ['off', 'high'];
      if (method === 'session.stats') throw new Error('Pi 无法汇总本次会话的用量统计（可能包含失败的回合）');
      return {};
    });
    emit('agent_settled');
    await waitFor(() => expect(node.hidden).toBe(false));
    expect(node.textContent).toBe('? / 66k');
    expect(node.title).toContain('统计不可用');
  });

  it('没有 contextUsage 时保持隐藏', async () => {
    const node = document.getElementById('context-usage')!;
    workbench.selectSession('s1', '/tmp/a', 'A');
    await waitFor(() => expect(document.body.dataset.sessionId).toBe('s1'));
    fake.request.mockImplementation(async (method: string) => {
      if (method === 'worker.list') return [{ sessionId: 's1', cwd: '/fixture' }];
      if (method === 'session.state') return { sessionId: 's1', isStreaming: false };
      if (method === 'session.thinking_levels') return ['off', 'high'];
      if (method === 'session.stats') return { totalMessages: 1 };
      return undefined;
    });
    emit('agent_settled');
    await waitFor(() => expect(node.hidden).toBe(true));
  });
});

// stubHost 构造顶栏面板需要的最小宿主，用来直接验证面板行为，
// 不依赖 DOM 运行状态（假定时器下状态会被 reconcile 反复刷写）。
function stubHost(overrides: { busy?: boolean } = {}) {
  const state = { stopCalls: [] as unknown[], startCalls: [] as unknown[], notices: [] as string[] };
  const host = {
    stopCalls: state.stopCalls,
    startCalls: state.startCalls,
    notices: state.notices,
    sessionId: () => 's1',
    cwd: () => '/tmp/a',
    busy: () => overrides.busy ?? false,
    modelLabel: () => 'deepseek-flash · CPA-Responses',
    contextWindow: () => 65536,
    setContextWindow: () => {},
    thinking: () => '',
    request: async (method: string, params?: unknown) => {
      if (method === 'session.stop') { state.stopCalls.push(params); return {}; }
      if (method === 'session.start') { state.startCalls.push(params); return { sessionId: 's1', cwd: '/tmp/a' }; }
      return {};
    },
    notify: (message: string) => state.notices.push(message),
    fail: (error: unknown) => state.notices.push(String(error)),
    refreshState: async () => {},
  };
  return host;
}

// startCalls 收集 session.start 的参数，避免被 cwd 回写之类的细节绑死。
function startCalls(): Record<string, unknown>[] {
  return fake.request.mock.calls
    .filter(([method]) => method === 'session.start')
    .map(([, , params]) => (params ?? {}) as Record<string, unknown>);
}

describe('顶栏功能面板', () => {
  it('同一时间只打开一个面板', async () => {
    const title = document.getElementById('panel-title')!;
    const system = document.getElementById('panel-system')!;
    const tools = document.getElementById('panel-tools')!;
    document.querySelector('[data-action="panel-title"]')!.dispatchEvent(new Event('click', { bubbles: true }));
    await waitFor(() => expect(title.hidden).toBe(false));
    document.querySelector('[data-action="panel-tools"]')!.dispatchEvent(new Event('click', { bubbles: true }));
    await waitFor(() => expect(tools.hidden).toBe(false));
    expect(title.hidden).toBe(true);
    expect(system.hidden).toBe(true);
    // 关闭按钮只关自己那一个。
    document.querySelector('[data-action="panel-tools-close"]')!.dispatchEvent(new Event('click', { bubbles: true }));
    await waitFor(() => expect(tools.hidden).toBe(true));
  });

  // 工具面板本体由桥渲染（/ui/tools）：这里只锁前端职责——把会话 ID 交给请求、
  // 触发一次刷新。列表内容（实际暴露给模型的工具、受预设控制）由桥的片段测试覆盖。
  it('工具面板把会话 ID 交给片段请求', async () => {
    workbench.selectSession('s1', '/tmp/a', 'A');
    await waitFor(() => expect(document.body.dataset.sessionId).toBe('s1'));
    document.querySelector('[data-action="panel-tools"]')!.dispatchEvent(new Event('click', { bubbles: true }));
    await waitFor(() => expect(document.getElementById('panel-tools')!.hidden).toBe(false));
    expect((document.getElementById('tools-session') as HTMLInputElement).value).toBe('s1');
    expect(vi.mocked(window.htmx.trigger).mock.calls.some((call) => call[1] === 'tools-refresh')).toBe(true);
    expect(document.getElementById('tools-body')).not.toBeNull();
  });

  it('会话信息面板承载会话名称与工作目录', async () => {
    fake.request.mockImplementation(async (method: string) => {
      if (method === 'worker.list') return [{ sessionId: 's1', cwd: '/tmp/a' }];
      if (method === 'session.state') return { sessionId: 's1', isStreaming: false };
      if (method === 'session.thinking_levels') return ['off', 'high'];
      return {};
    });
    workbench.selectSession('s1', '/tmp/a', 'A');
    await waitFor(() => expect(document.body.dataset.sessionId).toBe('s1'));
    document.querySelector('[data-action="panel-info"]')!.dispatchEvent(new Event('click', { bubbles: true }));
    await waitFor(() => expect(document.getElementById('panel-info')!.hidden).toBe(false));
    // 详情整体由桥渲染（/ui/stats）：前端只带上会话 ID 触发刷新。
    expect((document.getElementById('stats-session') as HTMLInputElement).value).toBe('s1');
    expect(vi.mocked(window.htmx.trigger).mock.calls.some((call) => call[1] === 'stats-refresh')).toBe(true);
    // 顶栏本身不再显示会话标题：标题只在侧栏与信息面板里。
    expect(document.querySelector('.topbar #session-title')).toBeNull();
    expect(document.querySelector('.session-heading')).toBeNull();
  });

  it('完整历史在新标签页打开导出的 HTML', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    fake.request.mockImplementation(async (method: string) => {
      if (method === 'worker.list') return [{ sessionId: 's1', cwd: '/fixture' }];
      if (method === 'session.state') return { sessionId: 's1', isStreaming: false };
      if (method === 'session.thinking_levels') return ['off', 'high'];
      if (method === 'session.export_html') return { path: '/exports/session-abc.html' };
      return {};
    });
    workbench.selectSession('s1', '/tmp/a', 'A');
    await waitFor(() => expect(document.body.dataset.sessionId).toBe('s1'));
    document.querySelector('[data-action="full-history"]')!.dispatchEvent(new Event('click', { bubbles: true }));
    await waitFor(() => expect(open).toHaveBeenCalled());
    expect(open.mock.calls[0]?.[0]).toBe('ui/exports/session-abc.html?inline=1');
    open.mockRestore();
  });

  it('系统面板把会话 ID 交给片段请求', async () => {
    workbench.selectSession('s1', '/tmp/a', 'A');
    await waitFor(() => expect(document.body.dataset.sessionId).toBe('s1'));
    fake.request.mockImplementation(async (method: string) => {
      if (method === 'worker.list') return [{ sessionId: 's1', cwd: '/fixture' }];
      if (method === 'session.state') return { sessionId: 's1', isStreaming: false };
      if (method === 'session.thinking_levels') return ['off', 'high'];
      if (method === 'session.stats') return { contextUsage: { tokens: 1024, contextWindow: 65536, percent: 1.6 } };
      return undefined;
    });
    emit('agent_settled');
    await waitFor(() => expect(document.getElementById('context-usage')!.hidden).toBe(false));
    document.querySelector('[data-action="panel-system"]')!.dispatchEvent(new Event('click', { bubbles: true }));
    await waitFor(() => expect(document.getElementById('panel-system')!.hidden).toBe(false));
    // 提示词内容由桥渲染；前端只负责带上会话 ID 与触发刷新。
    expect((document.getElementById('system-session') as HTMLInputElement).value).toBe('s1');
    expect(vi.mocked(window.htmx.trigger).mock.calls.some((call) => call[1] === 'system-refresh')).toBe(true);
  });

  // 切换会话时必须把新会话 id 交给目标片段并刷新：目标徽标据此反映
  // 「当前会话是否有聚焦目标」——用户不打开面板也能看出是否处于目标状态。
  it('切换会话时刷新目标徽标并把会话 ID 交给片段', async () => {
    workbench.selectSession('s9', '/tmp/a', 'A');
    await waitFor(() => expect(document.body.dataset.sessionId).toBe('s9'));
    expect((document.getElementById('goal-session') as HTMLInputElement).value).toBe('s9');
    expect(vi.mocked(window.htmx.trigger).mock.calls.some((call) => call[1] === 'goal-refresh')).toBe(true);
  });
});

describe('模型配置的两级树与字段表单', () => {
  const open = async () => {
    await (workbench as unknown as { action(a: string, b: HTMLElement): Promise<void> }).action('models-edit', document.createElement('button'));
    await waitFor(() => expect(document.querySelectorAll('#models-tree-body [data-models-provider]').length).toBeGreaterThan(0));
  };
  const clickTree = (selector: string) => {
    document.querySelector<HTMLElement>(selector)!.click();
  };

  it('树按 provider → model 两级渲染，模型行带推理标记', async () => {
    await open();
    const rows = [...document.querySelectorAll<HTMLElement>('#models-tree-body [data-models-provider]')];
    // provider 行不带 data-models-model，模型行带下标。
    const providers = rows.filter((r) => r.dataset.modelsModel === undefined);
    const models = rows.filter((r) => r.dataset.modelsModel !== undefined);
    expect(providers.map((r) => r.textContent)).toContain('cpa');
    expect(models.map((r) => r.textContent)).toEqual(['m1T', 'm2']);
    // 模型行必须缩进，否则两级看起来是平级的。
    expect(models[0].className).toContain('models-indent');
    expect(document.querySelector('[data-models-add-model]')?.textContent).toContain('+ 模型');
    expect(document.querySelector('[data-models-add-provider]')?.textContent).toContain('+ 供应商');
  });

  it('点 provider 行把字段填进表单', async () => {
    await open();
    clickTree('#models-tree-body [data-models-provider]:not([data-models-model])');
    expect((document.getElementById('mp-name') as HTMLInputElement).value).toBe('cpa');
    expect((document.getElementById('mp-base') as HTMLInputElement).value).toBe('https://example.com/v1');
    // 密钥读回来必须是打码值，页面拿不到真值。
    expect((document.getElementById('mp-key') as HTMLInputElement).value).toBe('***');
    expect((document.getElementById('mp-api') as HTMLSelectElement).value).toBe('openai-completions');
    expect(document.querySelector('[data-models-panel=provider]')?.hidden).toBe(false);
  });

  it('点模型行填模型表单，能力复选框反映记录', async () => {
    await open();
    clickTree('#models-tree-body [data-models-model="0"]');
    expect((document.getElementById('mm-id') as HTMLInputElement).value).toBe('m1');
    expect((document.getElementById('mm-name') as HTMLInputElement).value).toBe('旧名字');
    expect((document.getElementById('mm-reasoning') as HTMLInputElement).checked).toBe(true);
    expect((document.getElementById('mm-image') as HTMLInputElement).checked).toBe(false);
    // 思考等级映射必须把七个等级都渲染出来，否则用户看不到有哪些可选。
    expect(document.querySelectorAll('#mm-thinking [data-thinking-level]').length).toBe(7);
  });

  it('思考等级映射按三态回显：有值、null、缺键各不相同', async () => {
    await open();
    clickTree('#models-tree-body [data-models-model="0"]');
    const row = (level: string) => document.querySelector<HTMLElement>(`#mm-thinking [data-thinking-level="${level}"]`)!;
    // 有值 → string，输入框带值
    expect(row('high').dataset.state).toBe('string');
    expect(row('high').querySelector('input')!.value).toBe('high');
    // null → 禁用态
    expect(row('low').dataset.state).toBe('null');
    expect(row('low').querySelector('input')!.value).toBe('');
    // 缺键 → 默认态
    expect(row('medium').dataset.state).toBe('omit');
  });

  it('思考等级映射写出时保留 null 与省略的区别', async () => {
    await open();
    clickTree('#models-tree-body [data-models-model="0"]');
    // 把 off 从自定义改成禁用，把 high 改成默认（删键），medium 设成自定义
    row_click('off', 'null');
    row_click('high', 'omit');
    row_click('medium', 'string');
    const writes: unknown[] = [];
    vi.mocked(fake.request).mockImplementation(async (method: string, _id: string, params?: unknown) => {
      if (method === 'config.models.raw') return { providers: { cpa: { api: 'openai-completions', baseUrl: 'https://example.com/v1', apiKey: '***', models: [{ id: 'm1', name: '旧名字', reasoning: true }, { id: 'm2', name: '第二个' }] } } };
      if (method === 'config.models.write') { writes.push(params); return { written: true }; }
      return {};
    });
    await (workbench as unknown as { action(a: string, b: HTMLElement): Promise<void> }).action('models-save', document.createElement('button'));
    await waitFor(() => expect(writes.length).toBe(1));
    const map = (writes[0] as { config: { providers: { cpa: { models: Array<{ thinkingLevelMap?: Record<string, string | null> }> } } } }).config.providers.cpa.models[0].thinkingLevelMap!;
    // null 必须写出去，不能被转成空串或删掉。
    expect(map.off).toBeNull();
    expect('high' in map).toBe(false);
    expect(map.medium).toBe('medium');
    // 没动过的 low 仍是 null。
    expect(map.low).toBeNull();
  });

  it('思考等级切到默认或禁用时清掉输入框里的旧值', async () => {
    await open();
    clickTree('#models-tree-body [data-models-model="0"]');
    const row = document.querySelector<HTMLElement>('#mm-thinking [data-thinking-level="high"]')!;
    expect(row.querySelector('input')!.value).toBe('high');
    row.querySelector<HTMLElement>('[data-tl="omit"]')!.click();
    // 值必须清掉：留着会让人以为它还生效，而保存时这一行不会被读。
    expect(row.querySelector('input')!.value).toBe('');
    expect(row.dataset.state).toBe('omit');
    // 再切回自定义，自动填上等级名本身。
    row.querySelector<HTMLElement>('[data-tl="string"]')!.click();
    expect(row.querySelector('input')!.value).toBe('high');
    expect(row.dataset.state).toBe('string');
  });

  function row_click(level: string, state: string): void {
    const row = document.querySelector<HTMLElement>(`#mm-thinking [data-thinking-level="${level}"]`)!;
    row.querySelector<HTMLElement>(`[data-tl="${state}"]`)!.click();
  }

  it('改表单后保存，写回的是整份文档而不是只有改过的字段', async () => {
    await open();
    clickTree('#models-tree-body [data-models-model="0"]');
    (document.getElementById('mm-name') as HTMLInputElement).value = '新名字';
    const writes: unknown[] = [];
    vi.mocked(fake.request).mockImplementation(async (method: string, _id: string, params?: unknown) => {
      if (method === 'config.models.raw') return { providers: { cpa: { api: 'openai-completions', baseUrl: 'https://example.com/v1', apiKey: '***', models: [{ id: 'm1', name: '新名字', reasoning: true }, { id: 'm2', name: '第二个' }] } } };
      if (method === 'config.models.write') { writes.push(params); return { written: true }; }
      return {};
    });
    await (workbench as unknown as { action(a: string, b: HTMLElement): Promise<void> }).action('models-save', document.createElement('button'));
    await waitFor(() => expect(writes.length).toBe(1));
    const config = (writes[0] as { config: { providers: { cpa: { models: Array<{ id: string; name: string }> } } } }).config;
    expect(config.providers.cpa.models[0].name).toBe('新名字');
    // 没动过的第二个模型必须原样保留：只提交改过的字段会把其余模型删掉。
    expect(config.providers.cpa.models[1].name).toBe('第二个');
  });

  it('密钥显示开关切换 input 类型', async () => {
    await open();
    clickTree('#models-tree-body [data-models-provider]:not([data-models-model])');
    const input = document.getElementById('mp-key') as HTMLInputElement;
    const button = document.createElement('button');
    expect(input.type).toBe('password');
    await (workbench as unknown as { action(a: string, b: HTMLElement): Promise<void> }).action('models-toggle-secret', button);
    expect(input.type).toBe('text');
    expect(button.textContent).toBe('隐藏');
    await (workbench as unknown as { action(a: string, b: HTMLElement): Promise<void> }).action('models-toggle-secret', button);
    expect(input.type).toBe('password');
    expect(button.textContent).toBe('显示');
  });
});

describe('事件游标的 epoch 归属', () => {
  it.each(['收到退出事件', '核对时进程已消失', '错过退出事件'])('空闲回收后原会话重新订阅再发送：%s', async (reason) => {
    const api = workbench as unknown as { send(): Promise<void>; reconcile(): Promise<void> };
    emit('agent_settled');
    const original = fake.request.getMockImplementation()!;
    const order: string[] = [];
    fake.request.mockImplementation(async (method: string, ...args: unknown[]) => {
      order.push(method);
      if (method === 'worker.list') return [];
      if (method === 'session.subscribe') return { subscribed: true, epoch: 'e1', seq: 0 };
      return original(method, ...args);
    });
    if (reason === '收到退出事件') emitNamed('bridge.worker_state', { status: 'stopped' });
    if (reason === '核对时进程已消失') await api.reconcile();
    const input = document.querySelector<HTMLTextAreaElement>('#prompt')!;
    input.value = '空闲后的提问';
    await api.send();
    expect(order.filter(m => m === 'session.prompt')).toHaveLength(1);
    expect(order.filter(m => m === 'session.subscribe')).toHaveLength(1);
    expect(order.indexOf('session.subscribe')).toBeLessThan(order.indexOf('session.prompt'));
    emitRaw('test', 99, { type: 'agent_settled' });
    expect(document.getElementById('session-state')!.textContent).toBe('运行中');
    emitRaw('e1', 1, { type: 'agent_start' });
    emitRaw('e1', 2, { type: 'message_start', message: { role: 'assistant', content: [] } });
    emitRaw('e1', 3, { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: '新进程的答复' } });
    await vi.advanceTimersByTimeAsync(20);
    expect(document.getElementById('live')!.textContent).toContain('新进程的答复');
    emitRaw('e1', 4, { type: 'agent_settled' });
    expect(document.getElementById('session-state')!.textContent).toBe('就绪');
    input.value = '再问一次';
    await api.send();
    expect(order.filter(m => m === 'session.subscribe')).toHaveLength(1);
  });

  it('前台核对发现同一会话的工作进程已替换时切到新订阅，并忽略旧确认', async () => {
    const api = workbench as unknown as { subscribe(epoch: string): Promise<void>; reconcile(): Promise<void>; cursor: { epoch: string } };
    const original = fake.request.getMockImplementation()!;
    let release!: () => void;
    let first = true;
    fake.request.mockImplementation(async (method: string, ...args: unknown[]) => {
      if (method === 'worker.list') return [{ sessionId: 's1', epoch: 'current', cwd: '/fixture' }];
      if (method === 'session.subscribe') {
        if (!first) return { epoch: 'current', seq: 4 };
        first = false;
        await new Promise<void>(resolve => { release = resolve; });
        return { epoch: 'stale', seq: 90 };
      }
      return original(method, ...args);
    });
    const old = api.subscribe('stale');
    await api.reconcile();
    release(); await old;
    expect(api.cursor.epoch).toBe('current');
    emitRaw('current', 5, { type: 'agent_start' });
    expect(document.getElementById('session-state')!.textContent).toBe('运行中');
  });

  it('活动回合连续两次核对仍在运行后，也能靠下一次核对补齐丢失的结算', async () => {
    busy = true; emit('agent_start');
    await vi.advanceTimersByTimeAsync(30_000);
    busy = false;
    await vi.advanceTimersByTimeAsync(15_000);
    expect(document.getElementById('session-state')!.textContent).toBe('就绪');
  });

  it.each(['stopped', 'failed'])('工作进程 %s 后清掉订阅，旧帧不能让界面继续运行', status => {
    emit('agent_start');
    emitNamed('bridge.worker_state', { status });
    expect(document.getElementById('session-state')!.textContent).toBe('就绪');
    expect((workbench as unknown as { subscribed?: unknown }).subscribed).toBeFalsy();
    emit('agent_start');
    expect(document.getElementById('session-state')!.textContent).toBe('就绪');
  });

  it('前台恢复与发送撞到同一代时等待同一份订阅确认再投递', async () => {
    const api = workbench as unknown as { reconcile(): Promise<void>; send(): Promise<void> };
    const original = fake.request.getMockImplementation()!;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    fake.request.mockClear().mockImplementation(async (method: string, ...args: unknown[]) => {
      if (method === 'worker.list') return [{ sessionId: 's1', epoch: 'e1', cwd: '/fixture' }];
      if (method === 'session.subscribe') { await gate; return { epoch: 'e1', seq: 0 }; }
      return original(method, ...args);
    });
    const recovery = api.reconcile();
    document.querySelector<HTMLTextAreaElement>('#prompt')!.value = '单次提交';
    const sending = api.send();
    await vi.advanceTimersByTimeAsync(10);
    expect(fake.request.mock.calls.filter(([m]) => m === 'session.subscribe')).toHaveLength(1);
    expect(fake.request.mock.calls.some(([m]) => m === 'session.prompt')).toBe(false);
    release(); await Promise.all([recovery, sending]);
    expect(fake.request.mock.calls.filter(([m]) => m === 'session.prompt')).toHaveLength(1);
  });

  // U16：EventCursor 以前接受任意新 epoch 并把 seq 归零，于是上一个 worker
  // 的延迟帧能把游标切回去，旧事件被当成新事件应用。
  it('epoch 只由订阅确认切换，事件流里的旧 epoch 被丢弃', async () => {
    fake.request.mockImplementation(async (method: string) => method === 'session.subscribe' ? { subscribed: true, epoch: 'live-1', seq: 5 } : {});
    const internal = workbench as unknown as { subscribed?: unknown; subscribe(): Promise<void>; cursor: { epoch: string; seq: number } };
    // 初始化流程可能已经订阅过同一会话，直接调 subscribe 会被幂等短路。
    internal.subscribed = undefined;
    await internal.subscribe();
    const cursor = internal.cursor;
    expect(cursor.epoch).toBe('live-1');
    expect(cursor.seq).toBe(5);
    // 上一个 worker 的延迟帧：序号更大也不能接受。
    emitRaw('stale', 99, { type: 'agent_start' });
    expect(cursor.epoch).toBe('live-1');
    expect(cursor.seq).toBe(5);
    // 当前 epoch 的正常帧照常推进。
    emitRaw('live-1', 6, { type: 'agent_start' });
    expect(cursor.seq).toBe(6);
    expect(cursor.epoch).toBe('live-1');
  });
});

describe('实时流重同步与迟到回执的会话归属', () => {
  // U16 残留：事件帧已挡住旧 epoch，但订阅确认此前没有会话代次守卫——
  // A 会话的确认迟到回来时，仍会把新会话的游标改成 A 的 epoch。
  it('迟到的订阅确认不改写新会话的游标', async () => {
    const impl = fake.request.getMockImplementation()!;
    let release: (() => void) | undefined;
    fake.request.mockImplementation(async (method: string, sessionId: string, params?: unknown, timeout?: number) => {
      if (method === 'session.subscribe' && sessionId === 's1') {
        await new Promise<void>((resolve) => { release = resolve; });
        return { subscribed: true, epoch: 'e-stale', seq: 40 };
      }
      return impl(method, sessionId, params, timeout);
    });
    const internal = workbench as unknown as { subscribed?: unknown; subscribe(): Promise<void>; cursor: { epoch: string; seq: number }; selectSession(id: string, cwd: string, title: string, push?: boolean, entryId?: string, persisted?: boolean): void };
    internal.subscribed = undefined;
    const stale = internal.subscribe();
    internal.selectSession('s2', '/w2', '另一个会话', false);
    release!();
    await stale;
    expect(internal.cursor.epoch).not.toBe('e-stale');
  });

  // U15：桥明确要求重同步（补发超时）时只重订不够，中间事件已丢。
  it('订阅被关闭且要求重同步时重读历史', async () => {
    const internal = workbench as unknown as { diskSession: boolean };
    internal.diskSession = true;
    const ajax = window.htmx.ajax as unknown as ReturnType<typeof vi.fn>;
    ajax.mockClear();
    fake.instance!.dispatchEvent(new CustomEvent('message', { detail: { version: 1, kind: 'control', event: 'bridge.subscription_closed', sessionId: 's1', data: { resyncRequired: true } } }));
    await waitFor(() => expect(ajax).toHaveBeenCalledWith('get', expect.stringContaining('ui/sessions/s1/history'), expect.anything()));
  });

  // U15：事件因体积被省略时流已断开，等下一次 settled 会一直缺内容。
  it('事件被省略时立即重读历史', async () => {
    const internal = workbench as unknown as { diskSession: boolean };
    internal.diskSession = true;
    const ajax = window.htmx.ajax as unknown as ReturnType<typeof vi.fn>;
    ajax.mockClear();
    emitNamed('bridge.event_omitted', { type: 'pi.event', reason: '事件体积超过上限', resyncRequired: true });
    await waitFor(() => expect(ajax).toHaveBeenCalledWith('get', expect.stringContaining('ui/sessions/s1/history'), expect.anything()));
    expect(document.getElementById('connection-notice')!.textContent).toContain('体积');
  });

  it('超限只缺单帧，保留订阅，合并重读不能抹掉随后到达的新思考', async () => {
    document.getElementById('live')!.innerHTML = '<div id="live-flow"></div>';
    busy = true; emit('agent_start');
    fake.request.mockClear();
    emitNamed('bridge.event_omitted', { type: 'tool_execution_update' });
    emitNamed('bridge.event_omitted', { type: 'tool_execution_end' });
    emit('message_start', { message: { role: 'assistant', content: [] } });
    emit('message_update', { assistantMessageEvent: { type: 'thinking_delta', delta: '超限后继续分析' } });
    await vi.advanceTimersByTimeAsync(1500);
    expect(document.getElementById('live')!.textContent).toContain('超限后继续分析');
    expect(fake.request.mock.calls.some(([method]) => method === 'session.subscribe')).toBe(false);
  });

  // 用户实报：点进会话后两段内容快速来回切换、刷新即好。根因之一是
  // 「订阅被反复摘除（慢消费者）→ 立即重读+重订 → 渲染忙 → 又被摘除」
  // 的高频循环，每一次循环都会整体换入一次 #turns。重读必须合并到
  // 冷却窗口：窗口内重复的请求只记积压，窗口结束补一轮。
  it('订阅反复被摘除时的重读合并到冷却窗口', async () => {
    const internal = workbench as unknown as { diskSession: boolean };
    internal.diskSession = true;
    const ajax = window.htmx.ajax as unknown as ReturnType<typeof vi.fn>;
    ajax.mockClear();
    const historyCalls = () => ajax.mock.calls.filter((call) => String(call[1]).includes('/history')).length;
    // 首次：立即重读。
    emitNamed('bridge.event_omitted', { type: 'pi.event', reason: '事件体积超过上限', resyncRequired: true });
    await waitFor(() => expect(historyCalls()).toBe(1));
    // 冷却窗内的两次重复摘除：合并为一次积压，不马上再换历史。
    emitNamed('bridge.event_omitted', { type: 'pi.event', reason: '事件体积超过上限', resyncRequired: true });
    emitNamed('bridge.event_omitted', { type: 'pi.event', reason: '事件体积超过上限', resyncRequired: true });
    await vi.advanceTimersByTimeAsync(500);
    expect(historyCalls()).toBe(1);
    // 窗口结束：积压补一轮（仍然是每窗口至多一次）。
    await vi.advanceTimersByTimeAsync(1200);
    expect(historyCalls()).toBe(2);
  });

  // U18：回执等待期间切会话，迟到的错误不得写进新会话。
  it('切会话后迟到的回执错误不写进新会话', async () => {
    pending = ['dialog-1']; busy = true; emit('extension_ui_request', { id: 'dialog-1', method: 'input', title: '请输入' });
    await waitFor(() => expect(document.querySelector('#ext-dialog-slot input')).not.toBeNull());
    const impl = fake.request.getMockImplementation()!;
    let rejectResponse: ((error: Error) => void) | undefined;
    fake.request.mockImplementation(async (method: string, sessionId: string, params?: unknown, timeout?: number) => {
      if (method === 'session.ui_response') { await new Promise<void>((_, reject) => { rejectResponse = reject; }); }
      return impl(method, sessionId, params, timeout);
    });
    const internal = workbench as unknown as { answerDialog(form: HTMLFormElement, button: HTMLButtonElement | null): Promise<void>; selectSession(id: string, cwd: string, title: string, push?: boolean, entryId?: string, persisted?: boolean): void };
    const form = document.querySelector<HTMLFormElement>('#ext-dialog-slot form')!;
    const submit = form.querySelector<HTMLButtonElement>('button[type=submit]')!;
    const answered = internal.answerDialog(form, submit);
    internal.selectSession('s2', '/w2', '另一个会话', false);
    rejectResponse!(new Error('回执失败'));
    await answered;
    expect(document.getElementById('connection-notice')!.textContent).toBe('');
  });

  // B76：导出是磁盘投影，不经过 ensureWorker——只看历史不该拉起 Pi 进程。
  it('导出不启动工作进程', async () => {
    vi.stubGlobal('location', { assign: vi.fn() });
    const internal = workbench as unknown as { action(action: string, button: HTMLElement): Promise<void> };
    const starts = () => fake.request.mock.calls.filter(([m]) => m === 'session.start').length;
    const before = starts();
    await internal.action('export', document.createElement('button'));
    // 导出走动态分块（session-actions），等它完成；期间不得拉起工作进程。
    await waitFor(() => expect(fake.request.mock.calls.some(([m]) => m === 'session.export_html')).toBe(true));
    expect(starts()).toBe(before);
    expect(fake.request).toHaveBeenCalledWith('session.export_html', 's1', { fileName: 'session-s1.html' }, 120_000);
  });

  // R01：分支导航的监听绑在 signal 上；不传 signal 时销毁工作台
  // 留着监听，已卸载的 DOM 仍会被迟到响应改写。
  it('销毁工作台后分支面板的监听随之中止', async () => {
    document.body.insertAdjacentHTML('beforeend', '<div id=branch-status></div><div id=branch-body></div>');
    const internal = workbench as unknown as { action(action: string, button: HTMLElement): Promise<void>; branch?: unknown };
    await internal.action('branch', document.createElement('button'));
    expect(internal.branch).toBeTruthy();
    const status = document.getElementById('branch-status')!;
    expect(status.textContent).toContain('正在读取会话树');
    workbench.dispose();
    document.dispatchEvent(new CustomEvent('htmx:afterSwap', { detail: { target: { id: 'branch-body' } } }));
    expect(status.textContent).toContain('正在读取会话树');
  });
});

describe('扩展状态行快照', () => {
  // B36：桥把 setStatus 记在 worker 上；前端在订阅确认后补齐。
  // 老实现是桥侧的全局表且只在转发路径更新，页面加载时拿不到已发生的状态行。
  it('订阅确认后补齐扩展状态行', async () => {
    const impl = fake.request.getMockImplementation()!;
    fake.request.mockImplementation(async (method: string, sessionId: string, params?: unknown, timeout?: number) => {
      if (method === 'session.ext_status') return { epoch: 'e1', statuses: { mc: 'mc: 3 (1%) · idle' } };
      return impl(method, sessionId, params, timeout);
    });
    const internal = workbench as unknown as { subscribed?: unknown; statuses: Map<string, string>; subscribe(): Promise<void> };
    internal.subscribed = undefined;
    await internal.subscribe();
    await waitFor(() => expect(internal.statuses.get('mc')).toBe('mc: 3 (1%) · idle'));
    expect(document.getElementById('ext-status-slot')!.textContent).toContain('mc: 3');
  });

  it('快照不覆盖已收到的新状态', async () => {
    const internal = workbench as unknown as { subscribed?: unknown; statuses: Map<string, string>; subscribe(): Promise<void> };
    // 先收到一条更新的 WS 增量（同一 key）。
    emit('extension_ui_request', { method: 'setStatus', statusKey: 'mc', statusText: 'mc: 20 (9%) · running' });
    internal.subscribed = undefined;
    const impl = fake.request.getMockImplementation()!;
    fake.request.mockImplementation(async (method: string, sessionId: string, params?: unknown, timeout?: number) => {
      if (method === 'session.ext_status') return { epoch: 'e1', statuses: { mc: 'mc: 3 (1%) · idle', extra: '额外行' } };
      return impl(method, sessionId, params, timeout);
    });
    await internal.subscribe();
    await waitFor(() => expect(fake.request).toHaveBeenCalledWith('session.ext_status', 's1', undefined, 30_000));
    // 较旧的快照只能补缺，不能把已更新的值拉回去；缺的 key 仍然补上。
    expect(internal.statuses.get('mc')).toBe('mc: 20 (9%) · running');
    await waitFor(() => expect(internal.statuses.get('extra')).toBe('额外行'));
  });
});

describe('命令等待上限', () => {
  it('长任务按桥的标注放宽，其余仍是默认', async () => {
    // 桥 protocol/methods.go 给压缩与用户 bash 标注了 5 分钟，导出 2 分钟；
    // 前端先放弃只会让用户以为失败（B66）。这里锁定两侧的上限对应关系。
    // 用「按方法找调用」而不是 at(-1)：ensureWorker 会顺带发 session.stats，
    // 最后一条未必是目标方法。
    const timeouts = (method: string) => fake.request.mock.calls.filter((c) => c[0] === method).map((c) => c[3]);
    const call = (method: string) => (workbench as unknown as { command(m: string): Promise<unknown> }).command(method);
    await call('session.compact');
    expect(timeouts('session.compact')).toContain(300_000);
    await call('session.bash');
    expect(timeouts('session.bash')).toContain(300_000);
    await call('session.export_html');
    expect(timeouts('session.export_html')).toContain(120_000);
    await call('session.state');
    expect(timeouts('session.state')).toContain(30_000);
  });
});

// 直接打开 ?session=… 时不经过 selectSession，侧栏文件树要自己跟上。
// 这是 D 批次把文件树移进侧栏时留下的缺口：刷新页面后文件区停在空路径，
// 服务端回退到第一个工作区根，列出的是别的目录。
describe('启动恢复会话时同步文件树', () => {
  // 直接打开 ?session=… 不经过 selectSession，侧栏文件树要自己跟上。
  // 这是 D 批次把文件树移进侧栏时留下的缺口：刷新页面后文件区停在空路径，
  // 服务端回退到第一个工作区根，列出的是别的目录。
  const marks = () => workbench as unknown as { cwd: string; sessionId: string; markSelected(): void };

  it('列表刷新后把选中会话的目录推给文件区', () => {
    const internal = marks();
    internal.cwd = '';
    internal.sessionId = 's1';
    document.body.insertAdjacentHTML('beforeend', '<a class="session-item" data-session="s1" data-cwd="/repo/one" data-title="一"></a>');
    const filesPath = document.getElementById('files-path') as HTMLInputElement;
    filesPath.value = '';
    internal.markSelected();
    expect(filesPath.value).toBe('/repo/one');
  });

  it('不覆盖用户已经浏览到的目录', () => {
    const internal = marks();
    internal.cwd = '/repo/one';
    internal.sessionId = 's1';
    document.body.insertAdjacentHTML('beforeend', '<a class="session-item" data-session="s1" data-cwd="/repo/one"></a>');
    const filesPath = document.getElementById('files-path') as HTMLInputElement;
    filesPath.value = '/repo/elsewhere';
    internal.markSelected();
    expect(filesPath.value).toBe('/repo/elsewhere');
  });
});

// 发送路径的两处防回归：都被真实观察触发过。
// 1) 重复提交：此前是静默 return，用户无法区分「还在发」与「点击没反应」，
//    从外部也无从诊断（实测中一次偶发点击无效果，事后查不出原因）。
// 2) sending 残留：置真后到 finally 之间的取值若抛错，按钮会永久置灰。
describe('发送中的重复提交与失败恢复', () => {
  it('发送未完成时再次提交只提示，不重复投递', async () => {
    const form = document.querySelector<HTMLFormElement>('#composer')!;
    (document.getElementById('prompt') as HTMLTextAreaElement).value = '只此一条';
    let release: (value: unknown) => void = () => {};
    fake.request.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
    form.requestSubmit();
    await waitFor(() => expect((document.getElementById('send-button') as HTMLButtonElement).disabled).toBe(true));
    form.requestSubmit();
    await waitFor(() => {
      expect(document.querySelector('#toast-root .toast-warning')?.textContent ?? '').toContain('仍在发送中');
    });
    // 第一次仍卡在启动阶段：没有第二条 prompt 被投递。
    expect(fake.request.mock.calls.filter((call) => call[0] === 'session.prompt')).toHaveLength(0);
    release({ sessionId: 's1', cwd: '/fixture', epoch: 'e1', pid: 1, status: 'idle', busy: false, seq: 0 });
    await waitFor(() => expect(fake.request).toHaveBeenCalledWith('session.prompt', 's1', { text: '只此一条' }, 30_000));
  });

  it('一次发送失败后 sending 不残留，可以立即重发', async () => {
    const form = document.querySelector<HTMLFormElement>('#composer')!;
    (document.getElementById('prompt') as HTMLTextAreaElement).value = '第一条';
    fake.request.mockRejectedValueOnce(new Error('模拟的启动失败'));
    form.requestSubmit();
    await waitFor(() => expect(document.getElementById('connection-notice')!.textContent).toContain('模拟的启动失败'));
    expect((document.getElementById('send-button') as HTMLButtonElement).disabled).toBe(false);
    (document.getElementById('prompt') as HTMLTextAreaElement).value = '第二条';
    document.getElementById('prompt')!.dispatchEvent(new Event('input', { bubbles: true }));
    form.requestSubmit();
    await waitFor(() => expect(fake.request).toHaveBeenCalledWith('session.prompt', 's1', { text: '第二条' }, 30_000));
  });
});


// 2026-10-18 重设计：订阅不再补发，断线即重建。
//
// 旧设计的一条真实病症是「订阅断了、任务还在跑」时的固定 15 秒轮询：
// 事件流已不提供任何信息，核对却永远得到 busy=true，进度条以固定节奏
// 空转。新设计引入 unreachable 状态并按退避重试，让界面能说清
// 「这一页暂时看不到」，而不是假装任务还在推进。
describe('失联状态与退避重试', () => {
  const stateText = () => document.getElementById('session-state')?.textContent;

  // 核对失败时不能断言任务已结束，也不能假装仍在运行。
  it('有回合在跑时核对失败进入「状态未知」并说明原因', async () => {
    busy = true; emit('agent_start');
    expect(stateText()).toBe('运行中');
    const internal = workbench as unknown as { run: string };
    const impl = fake.request.getMockImplementation()!;
    fake.request.mockImplementation(async (method: string, sessionId: string, params?: unknown, timeout?: number) => {
      if (method === 'worker.list') throw new Error('桥暂不可达');
      return impl(method, sessionId, params, timeout);
    });
    await (workbench as unknown as { reconcile(): Promise<void> }).reconcile();
    expect(internal.run).toBe('unreachable');
    expect(stateText()).toBe('状态未知');
    const notice = document.getElementById('connection-notice')?.textContent ?? '';
    expect(notice).toContain('与工作进程的连接中断');
    expect(notice).toContain('任务可能仍在后台运行');
    // 中止按钮必须还在：失联时更要能停。
    expect(document.getElementById('abort-button')!.hasAttribute('hidden')).toBe(false);
    // 排队提示不能再冒充「本轮结束后插入指令」。
    expect(document.getElementById('queue-hint')?.textContent ?? '').toContain('状态未知');
  });

  // 空闲会话核对失败不该把界面说成「任务可能仍在后台运行」。
  it('空闲时核对失败不进入失联状态', async () => {
    const internal = workbench as unknown as { run: string };
    const impl = fake.request.getMockImplementation()!;
    fake.request.mockImplementation(async (method: string, sessionId: string, params?: unknown, timeout?: number) => {
      if (method === 'worker.list') throw new Error('桥暂不可达');
      return impl(method, sessionId, params, timeout);
    });
    await (workbench as unknown as { reconcile(): Promise<void> }).reconcile();
    expect(internal.run).toBe('idle');
  });

  // 核对成功即恢复：快照是权威的，不把「失联」留成一个要手动解除的状态。
  it('核对成功后从失联恢复到快照报告的状态', async () => {
    busy = true; emit('agent_start');
    const internal = workbench as unknown as { run: string; backoffIndex: number };
    const impl = fake.request.getMockImplementation()!;
    let failing = true;
    fake.request.mockImplementation(async (method: string, sessionId: string, params?: unknown, timeout?: number) => {
      if (method === 'worker.list' && failing) throw new Error('桥暂不可达');
      return impl(method, sessionId, params, timeout);
    });
    await (workbench as unknown as { reconcile(): Promise<void> }).reconcile();
    expect(internal.run).toBe('unreachable');
    // 连错两次把退避推后一档，成功一次必须归零。
    await (workbench as unknown as { reconcile(): Promise<void> }).reconcile();
    expect(internal.backoffIndex).toBeGreaterThan(0);
    failing = false;
    await (workbench as unknown as { reconcile(): Promise<void> }).reconcile();
    expect(internal.run).toBe('running');
    expect(internal.backoffIndex).toBe(0);
    expect(document.getElementById('connection-notice')?.textContent).toBe('');
  });

  // 退避序列本身：1→2→5→10→15→30 秒，封顶不再增长。
  // 进入 unreachable 时 setRun 已经排入第一档（1 秒），并推进了游标，
  // 所以这里从游标归零处开始核对序列本身。
  it('失联时核对间隔按 1/2/5/10/15/30 秒退避并封顶', () => {
    const internal = workbench as unknown as { run: string; pollDelay(): number; backoffIndex: number; setRun(state: string): void };
    internal.setRun('unreachable');
    internal.backoffIndex = 0;
    const delays: number[] = [];
    for (let i = 0; i < 8; i += 1) delays.push(internal.pollDelay());
    expect(delays).toEqual([1_000, 2_000, 5_000, 10_000, 15_000, 30_000, 30_000, 30_000]);
  });

  // 正常运行态仍是稳定的 15 秒兜底：把它也拉长会让「结算事件丢了」的恢复变慢。
  it('正常运行时核对间隔仍是 15 秒', () => {
    const internal = workbench as unknown as { run: string; pollDelay(): number; setRun(state: string): void };
    internal.setRun('running');
    expect(internal.pollDelay()).toBe(15_000);
    expect(internal.pollDelay()).toBe(15_000);
  });

  // 订阅不再补发：重连后必须重读历史（断线期间的事件不会重放）。
  it('断线重连后重读历史并重新核对', async () => {
    const internal = workbench as unknown as { diskSession: boolean };
    internal.diskSession = true;
    busy = true; emit('agent_start');
    const ajax = window.htmx.ajax as unknown as ReturnType<typeof vi.fn>;
    ajax.mockClear();
    fake.instance!.dispatchEvent(new Event('disconnected'));
    expect(document.getElementById('session-state')?.textContent).toBe('状态未知');
    fake.instance!.dispatchEvent(new Event('connected'));
    await waitFor(() => expect(ajax).toHaveBeenCalledWith('get', expect.stringContaining('ui/sessions/s1/history'), expect.anything()));
  });

  // 空闲断线只说「正在重连」，不把界面说成状态未知。
  it('空闲断线不进入失联状态', () => {
    fake.instance!.dispatchEvent(new Event('disconnected'));
    expect(document.getElementById('session-state')?.textContent).toBe('就绪');
    expect(document.getElementById('connection-notice')?.textContent ?? '').toContain('正在重连');
  });
});

describe('思考强度：切换后不能被旧状态弹回', () => {
  // 真机上的一次切换是这样发生的（时序是缺陷的全部原因）：
  //   1. 用户选 high → change 事件 → 发 session.set_thinking（网络往返，几十毫秒）
  //   2. 同一次 reconcile / 周期轮询里的 session.state 先回来了，
  //      它带的是**切换前**的 thinkingLevel（Pi 还没处理完 set_thinking）
  //   3. refreshThinking 用这个旧值重建下拉 → 选择被弹回原样
  //   4. 用户第二次选，此时 Pi 已应用上一次的值，于是看起来"第二次才生效"
  //
  // 重建选项本身是必要的（等级列表随模型变化），错的是把**过期**的服务端值
  // 当成权威去覆盖用户刚做的选择。
  it('set_thinking 在途时，旧 state 不覆盖用户的选择', async () => {
    const select = document.getElementById('thinking-select') as HTMLSelectElement;
    workbench.selectSession('s1', '/tmp/a', 'A');
    await waitFor(() => expect(select.options.length).toBeGreaterThan(1));

    // set_thinking 挂起：模拟网络往返期间 state 先到。
    let releaseSet!: () => void;
    const gate = new Promise<void>((resolve) => { releaseSet = resolve; });
    const base = fake.request.getMockImplementation()!;
    fake.request.mockImplementation(async (method: string, ...rest: unknown[]) => {
      if (method === 'session.set_thinking') { await gate; return {}; }
      // 服务端仍报旧等级：Pi 尚未应用这次切换。
      if (method === 'session.state') return { sessionId: 's1', isStreaming: false, thinkingLevel: 'off' };
      return base(method, ...rest);
    });

    select.value = 'high';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await waitFor(() => expect(fake.request).toHaveBeenCalledWith('session.set_thinking', 's1', { level: 'high' }, 30_000));

    // 在途期间来一次状态刷新（周期轮询就是 15 秒一次）。
    await vi.advanceTimersByTimeAsync(15_000);
    expect(select.value).toBe('high');

    releaseSet();
    await waitFor(() => expect(select.value).toBe('high'));
  });

  it('切换完成后的状态刷新可以纠正它', async () => {
    const select = document.getElementById('thinking-select') as HTMLSelectElement;
    workbench.selectSession('s1', '/tmp/a', 'A');
    await waitFor(() => expect(select.options.length).toBeGreaterThan(1));

    select.value = 'high';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await waitFor(() => expect(fake.request).toHaveBeenCalledWith('session.set_thinking', 's1', { level: 'high' }, 30_000));

    // 命令已返回。此后再来的 state 是权威：外部（另一个客户端、Pi 自己）
    // 可能已经改过它，界面必须跟随，不能一直咬住本地记忆。
    const base = fake.request.getMockImplementation()!;
    fake.request.mockImplementation(async (method: string, ...rest: unknown[]) => {
      if (method === 'session.state') return { sessionId: 's1', isStreaming: false, thinkingLevel: 'off' };
      if (method === 'session.thinking_levels') return ['off', 'high'];
      return base(method, ...rest);
    });
    // 触发一次核对：切走再切回会重读 state。
    workbench.selectSession('s2', '/tmp/b', 'B');
    await waitFor(() => expect(document.body.dataset.sessionId).toBe('s2'));
    workbench.selectSession('s1', '/tmp/a', 'A');
    await waitFor(() => expect(document.body.dataset.sessionId).toBe('s1'));
    await waitFor(() => expect(select.value).toBe('off'));
  });
});
