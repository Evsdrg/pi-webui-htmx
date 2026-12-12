// 翻译文案的行为约束：指令写成适用条件、正确动作与正向事实。
// 否定词在被压缩的上下文里丢失会把指令反转，因此主会话、摘要、桥侧准则及后台提示词
// 均禁止命令式否定与易反转陈述。固定协议、用户原话与引用示例里的否定词不计入。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { piSummaryTranslations } from './pi-summaries.mjs';

const here = new URL('./', import.meta.url);
const load = file => JSON.parse(readFileSync(new URL(file, here), 'utf8'));
const MAIN_SESSION = ['catalog.json', 'mc-guidance.json', 'mc-light.json', 'mc-taxonomy.json', 'extra.json', 'supplement.json', 'codemode.json', 'mc-dynamic.json', 'goal.json', 'goal-scoped.json'];
const BACKGROUND = ['mc-background.json', 'historian.json'];
const proseOf = text => text
  .replace(/```[\s\S]*?```/g, '')
  .replace(/`[^`\n]*`/g, '')
  .replace(/"[^"\n]*"/g, '')
  .replace(/「[^」\n]*」/g, '');
const prohibition = /不要|不许|不允许|不应|(?<!该)不该|不得(?!不)|不可(?=[，。；：、\s]|$)|不能(?=[，。；：、把当按对再\s]|$)|绝不|严禁|切勿|\bnever\b|do not|don't|\bmust not\b|\bnot allowed\b/i;
const fragile = /而不是|而非|不会(?:结束|丢失|拿走|拆分)|不是删除|不存在压缩停顿|无需人为放慢|什么都不搜|不加代码围栏|不提供 Node|不需要先 cd|较旧项不留|什么都不留|不再|不覆盖|尚未|还没/;
const translated = data => {
  if (typeof data === 'string') return [data];
  if (Array.isArray(data)) return data.flatMap(translated);
  if (data && typeof data === 'object') {
    if (typeof data.after === 'string') return [data.after];
    return Object.values(data).flatMap(translated);
  }
  return [];
};

for (const file of [...MAIN_SESSION, ...BACKGROUND]) {
  test(`${file} 不含命令式否定`, () => {
    const data = load(file);
    for (const text of translated(data)) {
      if (typeof text !== 'string') continue;
      for (const line of proseOf(text).split('\n')) {
        if (line.includes('PROHIBITION')) continue;
        assert(!prohibition.test(line), `${file}: ${line.slice(0, 150)}`);
      }
    }
  });
  test(`${file} 不含丢失否定词就反转的陈述`, () => {
    const data = load(file);
    for (const text of translated(data)) {
      if (typeof text !== 'string') continue;
      const clean = proseOf(text);
      assert(!fragile.test(clean), `${file}: ${fragile.exec(clean)?.[0]} 出现在 ${clean.slice(Math.max(0, clean.search(fragile) - 40), clean.search(fragile) + 60)}`);
    }
  });
}
test('pi-summaries.mjs 与 tools-ext.mjs 不含命令式否定或易反转陈述', async () => {
  for (const text of Object.values(piSummaryTranslations).flat()) {
    const clean = proseOf(text);
    assert(!prohibition.test(clean), `pi-summaries.mjs 含命令式否定：${clean.slice(0, 120)}`);
    assert(!fragile.test(clean), `pi-summaries.mjs 含易反转陈述：${clean.slice(0, 120)}`);
  }
  const mod = (await import('../../internal/runtime/tools-ext.mjs')).default;
  const handlers = {};
  mod({ on: (name, fn) => (handlers[name] = [...(handlers[name] ?? []), fn]) });
  const options = { toolGuidelines: {}, promptGuidelines: [] };
  await handlers.before_agent_start[0]({ systemPromptOptions: options }, {});
  for (const text of [...Object.values(options.toolGuidelines).flat(), ...options.promptGuidelines]) {
    const clean = proseOf(text);
    assert(!prohibition.test(clean), `tools-ext.mjs 含命令式否定：${clean.slice(0, 120)}`);
    assert(!fragile.test(clean), `tools-ext.mjs 含易反转陈述：${clean.slice(0, 120)}`);
  }
});
test('身份开场白已移除，Pi 文档已改名为智能体框架文档', () => {
  const catalog = load('catalog.json');
  const supplement = load('supplement.json');
  const extra = load('extra.json');
  const preambleTargets = [
    'You are an expert coding assistant operating inside pi, a coding agent harness. You help users by reading files, executing commands, editing code, and writing new files.',
    'You are a coding assistant running inside pi, a coding agent harness. Help users inspect files, run commands, and modify code.',
  ];
  for (const before of preambleTargets) {
    const entry = [...supplement, ...catalog].find(item => item.before === before);
    assert(entry, `缺少身份句映射：${before}`);
    assert.equal(entry.after, '', '身份句应直接移除（空串）');
  }
  for (const item of [...catalog, ...extra]) {
    assert(!item.after.includes('Pi 文档'), `不应残留「Pi 文档」：${item.after}`);
  }
  assert(extra.some(item => item.after.includes('智能体框架文档（')), '应使用「智能体框架文档」');
});
test('Pi 1.9 的模型段、codemode 新说明与 api() 帮助有译文，旧版 codemode 词条退场', () => {
  const before = new Set([...load('catalog.json'), ...load('supplement.json'), ...load('codemode.json')].map(item => item.before));
  assert(before.has('You are powered by the model '), '<model> 段的身份句应有译文');
  for (const token of ['Run JavaScript in a sandbox:', 'Before first use, `return await api(...)` shows APIs:', 'Tools scripts can call: ', 'Namespaces of tools scripts can call', 'codemode tool declaration:', 'a value; `await api(']) {
    assert([...before].some(text => text.includes(token)), `缺少 codemode 新说明：${token}`);
  }
  for (const stale of ['Globals:', 'Nested tools:', ' (tools not listed)', ' (some tools not listed)', 'a string', 'a value; `await describeTool(']) {
    assert(!before.has(stale), `1.7 的 codemode 词条应随上游移除：${stale}`);
  }
});
test('MC 的释放规则与既有调用同批，Historian 只描述自身消息', () => {
  const guidance = load('mc-guidance.json');
  for (const key of ['BASE_INTRO', 'BASE_INTRO_LIGHT', 'CTX_REDUCE_DESCRIPTION', 'SUBAGENT_REDUCE_INTRO', 'SUBAGENT_REDUCE_INTRO_LIGHT']) {
    const text = guidance[key].join('\n');
    assert(text.includes('同批'), `${key} 应写明与本来就要发起的调用同批`);
    assert(text.includes('小项保持原样'), `${key} 应写明小项保持原样`);
  }
  assert.equal(load('mc-background.json').CURATE_SYSTEM_PROMPT.length, 6, '策展提示词按上游构建函数的模板分成 6 段');
  const historian = load('historian.json').COMPARTMENT_AGENT_SYSTEM_PROMPT.join('\n');
  assert(historian.includes('只描述自身消息'), 'Historian 应写明每段只描述自身消息');
  assert(historian.includes('归入包含该消息的分段'), 'Historian 应写明结果归入包含该消息的分段');
});
test('四级压缩提醒与独立提醒均随已有工具调用同批释放', () => {
  const reminders = load('extra.json').filter(item => item.before.includes('ctx_reduce'));
  assert.equal(reminders.length, 5);
  for (const { after } of reminders) {
    assert.match(after, /同批.*ctx_reduce|ctx_reduce.*同批/);
    assert.doesNotMatch(after, /立即|现在用|调用前|先用|再继续/);
  }
});
test('mc-background.json 与 historian.json 保持精简篇幅', () => {
  const bgChars = translated(load('mc-background.json')).reduce((n, s) => n + s.length, 0);
  const histChars = translated(load('historian.json')).reduce((n, s) => n + s.length, 0);
  assert(bgChars > 0 && bgChars <= 6500, `mc-background.json 篇幅异常（${bgChars} 字）`);
  assert(histChars > 0 && histChars <= 6500, `historian.json 篇幅异常（${histChars} 字）`);
});
test('Historian 仅在工作连续服务同一目标时延长分段', () => {
  const rule = load('historian.json').COMPARTMENT_AGENT_SYSTEM_PROMPT.join('').split('\n').find(line => line.includes('分段只描述自身消息'));
  assert.match(rule, /仅当.*同一目标.*才.*延/);
  assert.match(rule, /切换.*归入包含该消息的分段/);
  assert.match(rule, /例如.*评审已通过/);
});
test('策展提示词中四条操作示例各自闭合行内代码', () => {
  const parts = load('mc-background.json').CURATE_SYSTEM_PROMPT;
  for (let i = 0; i < 4; i++) {
    assert(parts[i].endsWith('- `') && parts[i + 1].startsWith('`：'), `第 ${i + 1} 条操作的反引号未配对`);
  }
});
test('分支摘要指向刚离开的分支，保留摘要起始标记', () => {
  const entry = load('catalog.json').find(item => item.before.includes('a branch that this conversation came back from'));
  assert.match(entry.after, /刚.*离开.*分支.*\n\n<summary>\n$/);
});
test('指定的命名空间不存在时保留对象类型', () => {
  const entry = load('codemode.json').find(item => item.before === '// no namespace named "');
  assert.match(entry.after, /命名空间.*"$/);
});
test('MC 的标记与工具编号含义保留', () => {
  const mc = load('mc-guidance.json');
  const guidance = Object.values(mc).flat().join('\n');
  for (const token of ['§N§', '<session-history>', 'ctx_reduce', 'ctx_expand']) assert(guidance.includes(token), token);
  for (const token of ['tag=N', 'message=N', '`start`/`end`', '直接阅读']) assert(mc.CTX_EXPAND_DESCRIPTION[0].includes(token), token);
  assert(mc.CTX_NOTE_DESCRIPTION[0].includes('\n- surface_condition:'), '上游按此前缀裁剪普通笔记说明');
  assert(mc.SELF_TAG_GUIDANCE[0].includes('纯工具调用消息直接发出工具调用'));
});
test('核对过的用法写进了说明', () => {
  const catalog = load('catalog.json').map(item => item.after);
  const mc = load('mc-guidance.json');
  assert(catalog.some(text => text.includes('省略或传 [] 时搜全部来源')), 'sources 为空数组时搜全部');
  assert(catalog.some(text => text.includes('literal: true')), 'grep 的字面查找方式');
  assert(mc.CTX_MEMORY_DESCRIPTION[0].includes('待合并的记忆属于同一类别'), 'merge 只合并同类别');
  assert(mc.CTX_MEMORY_DESCRIPTION[0].includes('action、content、category、ids 每次调用都传'), '新版 schema 的四个必填字段');
});
test('思考语言规则与宿主识别锚点同步对齐', () => {
  const source = readFileSync(new URL('request-compat.ts', here), 'utf8');
  const block = source.match(/const REASONING_BLOCK_ZH = `([\s\S]*?)`;/)?.[1] ?? '';
  assert(block.includes('最终回复语言以用户的明确要求为准'), '缺少最终回复语言的正向规则');
  assert(!block.includes('不覆盖'), '“不覆盖”丢失否定词后会反转语言优先级');
  assert(source.includes('智能体框架文档（'), 'HARNESS_PROMPT_MARKERS 应同步更新为智能体框架文档');
  assert(!source.includes('你是在 Pi 编码智能体框架中运行的编程助手'), 'HARNESS_PROMPT_MARKERS 不应依赖已移除的身份句');
});
