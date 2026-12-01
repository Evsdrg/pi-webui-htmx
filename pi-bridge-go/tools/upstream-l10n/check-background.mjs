// 从静态 AST 提取原生系统指令并装配插值，只执行纯字符串构造。
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { pathToFileURL } from 'node:url';
const [root, parser] = process.argv.slice(2);
const { parse } = await import(pathToFileURL(path.resolve(parser)));
const mc = path.join(root, '@cortexkit/pi-magic-context/dist');
const source = readFileSync(path.join(mc, 'index.js'), 'utf8');
const translations = Object.assign({}, ...['mc-background.json', 'historian.json', 'mc-taxonomy.json'].map(file => JSON.parse(readFileSync(new URL(file, import.meta.url)))));
const declarations = new Map();
for (const stmt of parse(source, { ecmaVersion: 'latest', sourceType: 'module' }).body) for (const item of stmt.declarations ?? []) if (item.id.type === 'Identifier') declarations.set(item.id.name, item);
const code = [];
const seen = new Set();
function take(name) {
  if (seen.has(name)) return;
  const item = declarations.get(name); assert(item, `缺少插值常量 ${name}`); seen.add(name);
  if (item.init.type === 'TemplateLiteral') for (const exp of item.init.expressions) {
    assert.equal(exp.type, 'Identifier', `出现非纯变量插值 ${name}`); take(exp.name);
  } else assert(item.init.type === 'Literal', `出现非纯字面量 ${name}`);
  code.push(`var ${source.slice(item.start, item.end)};`);
}
for (const name of Object.keys(translations)) take(name);
const sandbox = {}; vm.createContext(sandbox); vm.runInContext(code.join('\n'), sandbox);
for (const name of Object.keys(translations)) {
  const value = sandbox[name]; assert.equal(typeof value, 'string'); assert(/[\u4e00-\u9fff]/.test(value), `未翻译：${name}`);
  assert(!/You are |Your task |Use this EXACT format|### How to score|## Memory taxonomy/.test(value), `系统指令残留英文：${name}`);
  if (name === 'COMPARTMENT_AGENT_SYSTEM_PROMPT') for (const token of ['<compartment', '<p1>', '<p4>', '<messages_processed>', '<unprocessed_from>', 'PROJECT_RULES', 'ctx_expand']) assert(value.includes(token), `丢失协议标记 ${token}`);
}
const pi = path.join(root, '@earendil-works/pi-coding-agent/dist');
const utils = readFileSync(path.join(pi, 'core/compaction/utils.js'), 'utf8');
assert(utils.includes('你是上下文摘要助手'));
const bundle = readdirSync(path.join(pi, 'bundle/chunks')).filter(f => f.endsWith('.js')).map(f => readFileSync(path.join(pi, 'bundle/chunks', f), 'utf8'));
assert(bundle.some(s => s.includes('你是上下文摘要助手')), 'CLI bundle 没有摘要译文');
for (const token of ['自上次实体化以来，新增内容为空', '待摘要的历史 transcript 数据', '结构化重压缩模式仅输出 compartments', '当前配置停用了 dreamer', '这是 historian 草稿']) {
  assert(source.includes(token), `MC 动态提示词缺少译文：${token}`);
}
assert(!source.includes('NEVER a task for you') && !source.includes('Structural recomp mode:'), 'MC 动态提示词仍含易反转的英文边界');
console.log(`${Object.keys(translations).length} 个 MC 后台常量、动态提示词及 Pi SDK/CLI 摘要指令通过`);
