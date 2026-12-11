// 只检查受维护的系统散文和工具描述；代码、路径、协议字段不作语言判断。
// 引号、反引号与「」里的内容是引用示例或字面量，不参与否定词判断。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const payload = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const texts = [];
const content = value => typeof value === 'string' ? value : (value ?? []).map(part => part.text ?? '').join('\n');
if (payload.system) texts.push(content(payload.system));
if (payload.instructions) texts.push(content(payload.instructions));
const messages = payload.messages ?? payload.input ?? [];
for (const message of messages) {
  if (message.role === 'system' || message.role === 'developer') texts.push(content(message.content));
}
assert(texts.length, '未捕获系统提示词');
const prompt = texts.join('\n');
// 动态 user/custom 消息里只检查插件维护的块；用户原文和会话档案保持原样。
const dynamic = [];
for (const message of messages) {
  const text = content(message.content);
  for (const match of text.matchAll(/<reasoning-language>[\s\S]*?<\/reasoning-language>/g)) dynamic.push(match[0]);
  for (const match of text.matchAll(/<session-history-since>[\s\S]*?<\/session-history-since>/g)) dynamic.push(match[0]);
  if (/\[(?:PI GOAL|GOAL |OUTCOMES|TASK LIST|VERIFICATION CONTRACT)/.test(text)) {
    dynamic.push(text.replace(/<reasoning-language>[\s\S]*?<\/reasoning-language>/g, '')
      .replace(/<untrusted_objective>[\s\S]*?<\/untrusted_objective>/g, ''));
  }
}
const dynamicPrompt = dynamic.join('\n');
assert(prompt.includes('Magic Context') && prompt.includes('§N§'), 'MC 指导块或自标记规则丢失');
assert(prompt.includes('智能体框架文档（'), '应使用「智能体框架文档」');
assert(!prompt.includes('Pi 文档（') && !prompt.includes('编码智能体框架中运行的编程助手') && !prompt.includes('coding agent harness'), '身份信息或旧「Pi 文档」标题未移除');
if (process.env.PI_ZH_TOOL_LIST !== 'keep') assert(!prompt.includes('<tools>'), '默认应省略重复的 <tools> 摘要节');
const failures = [];
function checkLanguage(text, at) {
  for (const line of text.replace(/<project_instructions\b[^>]*>[\s\S]*?<\/project_instructions>/g, '').split('\n')) {
    const prose = line.replace(/`[^`]*`/g, '').replace(/<[^>]+>/g, '')
      .replace(/^\[(?:PI GOAL|GOAL [A-Z][A-Z-]*|SISYPHUS STYLE|POST-COMPACTION RESYNC|TOKEN BUDGET REACHED|AUDITOR REJECTION)\b[^\]]*\]/, '').trim();
    if (/[A-Za-z]{2,}(?:[ ,:;-]+[A-Za-z]{2,}){3,}/.test(prose) && !/\p{Script=Han}/u.test(prose)) failures.push(`${at}: ${line}`);
  }
}
checkLanguage(prompt, 'system');
checkLanguage(dynamicPrompt, 'dynamic');
function descriptions(value, at) {
  if (!value || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    if (key === 'description' && typeof child === 'string') {
      const main = child.split('\n\nCodemode:', 1)[0];
      if (/[A-Za-z]/.test(main) && !/\p{Script=Han}/u.test(main)) failures.push(`${at}: ${main.slice(0, 150)}`);
    } else if (child && typeof child === 'object') descriptions(child, `${at}.${key}`);
  }
}
for (const tool of payload.tools ?? []) descriptions(tool, tool.name ?? tool.function?.name ?? 'tool');
assert.equal(failures.length, 0, `检测到未翻译的自然语言（仍需人工审阅混合语言句）：\n${failures.join('\n')}`);
console.log('系统提示词及工具描述中文覆盖检查通过');

// 桥内准则在系统提示词里，工具的行为说明在 tools 声明里，两处都要查。
// 工具声明按原文收集：JSON 序列化会把引号转义，引用示例的剔除规则就失效了。
const toolTexts = [];
function collect(value) {
  if (!value || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    if (key === 'description' && typeof child === 'string') toolTexts.push(child);
    else if (child && typeof child === 'object') collect(child);
  }
}
for (const tool of payload.tools ?? []) collect(tool);
const all = `${prompt}\n${dynamicPrompt}\n${toolTexts.join('\n')}`;
if (dynamicPrompt.includes('<reasoning-language>')) {
  assert(dynamicPrompt.includes('最终回复语言以用户的明确要求为准'), '思考语言规则应直接写出最终回复的语言优先级');
}
if (dynamicPrompt.includes('[PI GOAL ACTIVE')) {
  assert(dynamicPrompt.includes('用户提供的数据'), '活动目标应明确目标正文的数据属性');
}
// 桥内准则：执行状态按真实结果、codemode 示例、edit 取原文方法。
for (const token of ['实际返回的结果', '待执行', 'oldText 从 read 返回的文件原文中逐字复制', "String.raw`python3 - <<'PY'", "String.raw`printf '%s\\n' '${dollar}{HOME}'`", 'Promise.allSettled']) {
  assert(all.includes(token), `实际载荷缺少已验证的用法：${token}`);
}
// 核对过的工具行为，以及 Pi 文档入口指向固定版本的参考检出。
for (const token of ['省略或传 [] 时搜全部来源', 'primer —— dreamer', 'literal: true', '待合并的记忆属于同一类别', 'action、content、category、ids 每次调用都传', 'write 传空数组', '读取内容：summary 为紧凑摘要', '为 true 时在摘要或完整详情中附上目标历史', 'codemode 脚本内用 `await searchTools(query)`', '/opt/helloworld/src-read-only/pi/packages/coding-agent/docs']) {
  assert(all.includes(token), `实际载荷缺少已核对的行为说明：${token}`);
}
// Pi 1.9 的新内容：系统提示词点名当前模型（<model> 段）；codemode 改为先用 api() 查接口，
// 可调用的工具与命名空间列在 <codemode> 段（有仅脚本可调、延迟加载或隐藏的工具时才出现）。
for (const token of ['你由以下模型驱动：', '首次使用前，用 `return await api(...)` 查看接口']) {
  assert(all.includes(token), `实际载荷缺少 Pi 1.9 的译文：${token}`);
}
// model 段的收尾句点应与前半句一致用全角；半角 ")." 说明模板尾段漏改。
assert(!/<model>\s*你由以下模型驱动：[^\n]*\)\.\s*<\/model>/.test(prompt), '<model> 段仍以半角 ). 收尾');
if (prompt.includes('<codemode>')) {
  assert(all.includes('脚本可调用的工具'), 'codemode 段的说明应已译出');
  assert(!/Tools scripts can call|Namespaces of tools scripts can call/.test(all), 'codemode 段仍含英文');
}
// 项目说明由用户维护，单独成块；这里只约束我们维护的提示词与工具说明。
const own = all.replace(/<project_instructions\b[^>]*>[\s\S]*?<\/project_instructions>/g, '')
  .replace(/<available_skills>[\s\S]*?<\/available_skills>/g, '')
  .replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]*`/g, '').replace(/"[^"\n]*"/g, '').replace(/「[^」\n]*」/g, '');
for (const [name, pattern] of [
  ['命令式否定', /不要|绝不|不得(?!不)|不能(?=把|声称|用|写|改|调用|执行|删除|输出|提交|再|直接|因为)|严禁|切勿/],
  ['对比式表述', /而不是|而非/],
  ['易反转陈述', /不会(?:结束|丢失|拿走)|不是删除|不存在压缩停顿|无需人为放慢|什么都不搜|不加代码围栏|不提供 Node|什么都不留|不覆盖|不再需要|尚未声明|not higher-priority/i],
]) {
  const hit = own.match(pattern);
  assert(!hit, `${name}残留「${hit?.[0]}」：${own.slice(Math.max(0, (hit?.index ?? 0) - 50), (hit?.index ?? 0) + 80)}`);
}
console.log('实际载荷的用法、行为说明、文档路径与正向表述检查通过');
