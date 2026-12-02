// 从固定上游包生成可审核的字符串补丁；应用补丁不需要解析器或网络。
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, writeFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { stripTypeScriptTypes } from 'node:module';
import { createHash } from 'node:crypto';
import { piSummaryTranslations } from './pi-summaries.mjs';

const [rootArg, parser] = process.argv.slice(2);
assert(rootArg && parser, '用法：node build.mjs <原版 node_modules> <acorn.mjs>');
const root = path.resolve(rootArg), out = path.dirname(fileURLToPath(import.meta.url));
const { parse } = await import(pathToFileURL(path.resolve(parser)).href);
const load = name => JSON.parse(readFileSync(path.join(out, name), 'utf8'));
const pairs = ['catalog.json', 'supplement.json', 'extra.json', 'mc-dynamic.json', 'goal.json'].flatMap(load);
const dict = new Map(pairs.map(pair => [pair.before, pair.after]));
const guidance = load('mc-guidance.json');
for (const name of ['mc-background.json', 'historian.json', 'mc-taxonomy.json', 'mc-light.json']) Object.assign(guidance, load(name));
const scoped = new Map(Object.entries(load('goal-scoped.json')).map(([fn, pairs]) => [fn, new Map(pairs.map(pair => [pair.before, pair.after]))]));
const scopedUsed = new Set();
const counts = new Set();
const hash = text => createHash('sha256').update(text).digest('hex');
const syntax = (file, text) => file.endsWith('.ts') ? stripTypeScriptTypes(text) : text;
const astOf = (file, text) => parse(syntax(file, text), { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true });
function walk(node, visit, ancestors = []) {
  if (!node || typeof node !== 'object') return;
  if (node.type) visit(node, ancestors);
  const next = node.type ? [...ancestors, node] : ancestors;
  for (const [key, child] of Object.entries(node)) {
    if (key === 'regex') continue;
    if (Array.isArray(child)) for (const value of child) walk(value, visit, next);
    else if (child && typeof child === 'object') walk(child, visit, next);
  }
}
function files(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory() && !['node_modules', 'vendor'].includes(entry.name)) return files(file);
    return entry.isFile() && /\.(js|ts)$/.test(file) && !file.endsWith('.d.ts') ? [file] : [];
  });
}
// Pi 的 bundle 变量会改名，从未打包版本按常量名获取字面量，再用原文匹配 bundle。
const piRoot = path.join(root, '@earendil-works/pi-coding-agent');
// 文档路径回到按版本固定的只读参考检出；包内路径会随 pnpm 重装变化。
const PI_DOCS_ROOT = '/opt/helloworld/src-read-only/pi/packages/coding-agent';
const DOC_FUNCTIONS = new Map([
  ['getReadmePath', ['README.md', `${PI_DOCS_ROOT}/README.md`]],
  ['getDocsPath', ['docs', `${PI_DOCS_ROOT}/docs`]],
  ['getExamplesPath', ['examples', `${PI_DOCS_ROOT}/examples`]],
]);
let docEdits = 0;
// tool_search 说明的末段：上游是 "`.`"（半角句点），这里补上脚本内的检索方式。
const TEMPLATE_TAILS = [
  { prefix: '# Tool discovery', index: 2, from: '`.', text: '`。codemode 脚本内用 `await searchTools(query)` 检索工具。' },
];
let tailEdits = 0;
// 指导块四个主分支里，记忆说明之后、智能笔记说明之前的英文空格分隔符。
const SPACERS = [
  { after: 'MEMORY_GUIDANCE', index: 1 },
  { after: 'MEMORY_GUIDANCE_LIGHT', index: 1 },
  { before: 'SMART_NOTE_GUIDANCE', index: 0 },
];
let spacerEdits = 0;
let additionEdits = 0;
let toolListEdits = 0;
const GOAL_ADDITIONS = [
  {
    path: 'extensions/goal-core-tools.ts',
    before: 'section: Type.Optional(StringEnum(["summary", "objective", "tasks", "history"] as const))',
    after: 'section: Type.Optional(StringEnum(["summary", "objective", "tasks", "history"] as const, { description: "读取内容：summary 为紧凑摘要，objective 为完整目标与契约，tasks 为任务，history 为历史；配合 cursor 分页。" }))',
  },
  {
    path: 'extensions/goal-core-tools.ts',
    before: 'include_history: Type.Optional(Type.Boolean())',
    after: 'include_history: Type.Optional(Type.Boolean({ description: "为 true 时在摘要或完整详情中附上目标历史。" }))',
  },
];
for (const relative of ['utils', 'compaction', 'branch-summarization']) {
  const file = path.join(piRoot, `dist/core/compaction/${relative}.js`);
  walk(astOf(file, readFileSync(file, 'utf8')), node => {
    const values = piSummaryTranslations[node.id?.name];
    if (node.type !== 'VariableDeclarator' || !values) return;
    const parts = node.init.type === 'TemplateLiteral' ? node.init.quasis : [node.init];
    assert.equal(parts.length, values.length, `摘要插值数量变化：${node.id.name}`);
    parts.forEach((part, index) => {
      const value = part.type === 'TemplateElement' ? part.value.cooked : part.value;
      if (value) dict.set(value, values[index]);
    });
  });
}
const ordered = [...dict].sort((a, b) => b[0].length - a[0].length);
function translate(value) {
  let text = value;
  for (const [before, after] of ordered) {
    if (text === before || ((before.length >= 24 || /^- (Main documentation|Additional docs|Examples): /.test(before)) && text.includes(before))) {
      text = text.split(before).join(after); counts.add(before);
    }
  }
  return text;
}
const manifest = { packages: {}, files: [] };
for (const name of ['@earendil-works/pi-coding-agent', '@cortexkit/pi-magic-context', 'pi-goal-x']) {
  const pkg = path.join(root, name);
  manifest.packages[name] = JSON.parse(readFileSync(path.join(pkg, 'package.json'))).version;
  assert.equal(manifest.packages[name], { '@earendil-works/pi-coding-agent': '1.7.0', '@cortexkit/pi-magic-context': '0.49.93', 'pi-goal-x': '0.35.5' }[name]);
  for (const file of files(path.join(pkg, name === 'pi-goal-x' ? 'extensions' : 'dist'))) {
    const relative = path.relative(pkg, file);
    if (name === '@earendil-works/pi-coding-agent' && !/^(dist\/bundle\/chunks\/chunk-(Q6QBNASS|G5K7SYL7|D5E4JUBX)\.js|dist\/(config\.js|core\/(system-prompt|skills|messages)\.js|core\/(tools|compaction)\/|extensions\/(codemode\/tool|tool-search\/tool|mcp\/index)\.js))/.test(relative)) continue;
    const source = readFileSync(file, 'utf8'), ast = astOf(file, source), overrides = new Map(), edits = [];
    if (name === 'pi-goal-x') for (const addition of GOAL_ADDITIONS.filter(item => item.path === relative)) {
      const start = source.indexOf(addition.before);
      assert(start >= 0 && start === source.lastIndexOf(addition.before), `goal 参数说明的插入位置变化：${relative} ${addition.before}`);
      edits.push({ start, end: start + addition.before.length, before: addition.before, after: addition.after });
      additionEdits++;
    }
    walk(ast, node => {
      // bundle 会改变量名，但模板分段不变：按首段前缀定位，只替换指定的那一段。
      if (name === '@earendil-works/pi-coding-agent' && node.type === 'TemplateLiteral') {
        for (const spec of TEMPLATE_TAILS) {
          if (!node.quasis[0]?.value.cooked?.startsWith(spec.prefix)) continue;
          const part = node.quasis[spec.index];
          assert.equal(part.value.cooked, spec.from, 'tool_search 说明尾段的上游文本变化');
          overrides.set(part, spec.text); tailEdits++;
        }
      }
      if (node.type !== 'VariableDeclarator' || name !== '@cortexkit/pi-magic-context') return;
      // MC 指导块在英文片段之间用空格分隔；中文不需要。按相邻的插值名定位那一段空格。
      // 只处理四个主分支的初始值：withoutSmartNoteGuidance 里同样形状的模板是裁剪用的搜索串，属于程序逻辑。
      if (/^BASE_INTRO/.test(node.id?.name ?? '')) {
        walk(node.init, inner => {
          if (inner.type !== 'TemplateLiteral') return;
          for (const spec of SPACERS) {
            const anchor = spec.after ? inner.expressions[spec.index - 1] : inner.expressions[spec.index];
            if (anchor?.type !== 'Identifier' || anchor.name !== (spec.after ?? spec.before)) continue;
            const part = inner.quasis[spec.index];
            assert.equal(part.value.cooked, ' ', '指导块片段间分隔符的上游文本变化');
            overrides.set(part, ''); spacerEdits++;
          }
        });
      }
      if (node.id?.name === 'ENGLISH_LANGUAGE_NAMES') {
        const locale = node.init.arguments?.[0]?.elements?.[0];
        assert.equal(locale?.value, 'en'); overrides.set(locale, 'zh');
      }
      const values = guidance[node.id?.name];
      if (!values) return;
      const init = node.init.type === 'ArrowFunctionExpression' ? node.init.body : node.init;
      const parts = init.type === 'TemplateLiteral' ? init.quasis : [init];
      assert.equal(parts.length, values.length, `指导块插值数量变化：${node.id.name}`);
      parts.forEach((part, index) => overrides.set(part, values[index]));
    });
    if (name === '@earendil-works/pi-coding-agent') {
      walk(ast, (node, ancestors) => {
        if (node.type !== 'ReturnStatement') return;
        const fn = ancestors.findLast(item => item.type === 'FunctionDeclaration')?.id?.name;
        const doc = DOC_FUNCTIONS.get(fn);
        if (!doc) return;
        const call = node.argument;
        const join = call?.arguments?.[0];
        const target = join?.arguments?.[1];
        if (call?.callee?.name !== 'resolve' || join?.type !== 'CallExpression' || !/^join\d*$/.test(join.callee?.name) || join.arguments?.[0]?.callee?.name !== 'getPackageDir') return;
        assert.equal(target?.value, doc[0], '文档入口的上游结构变化');
        if (process.env.PI_L10N_SKIP_DOC_STAT !== '1') statSync(doc[1]); // 只读验证参考文档或目录存在，路径与参考检出一致。
        overrides.set(node, `return ${JSON.stringify(doc[1])};`);
        edits.push({ start: node.start, end: node.end, before: source.slice(node.start, node.end), after: `return ${JSON.stringify(doc[1])};` });
        docEdits++;
      });
    }
    walk(ast, (node, ancestors) => {
      const parent = ancestors.at(-1);
      const literal = node.type === 'Literal' && typeof node.value === 'string';
      const quasi = node.type === 'TemplateElement' && node.value.cooked !== null;
      if (!literal && !quasi) return;
      if (literal && ((parent?.type === 'Property' && parent.key === node) || ['ImportDeclaration', 'ExportNamedDeclaration', 'ExportAllDeclaration'].includes(parent?.type))) return;
      const value = literal ? node.value : node.value.cooked;
      const declaration = ancestors.findLast(item => item.type === 'FunctionDeclaration')?.id?.name;
      const method = ancestors.findLast(item => item.type === 'MethodDefinition' && item.key.type === 'Identifier')?.key.name;
      const variable = ancestors.findLast(item => item.type === 'VariableDeclarator' && item.id.type === 'Identifier')?.id.name;
      const scope = declaration ?? method ?? variable;
      const scopedText = name === 'pi-goal-x' ? scoped.get(scope)?.get(value) : undefined;
      if (scopedText !== undefined) scopedUsed.add(`${scope}\0${value}`);
      const text = overrides.get(node) ?? scopedText ?? translate(value);
      if (text === value) return;
      const after = literal ? JSON.stringify(text) : text.replaceAll('\\', '\\\\').replaceAll('`', '\\`').replaceAll('${', '\\${');
      edits.push({ start: node.start, end: node.end, before: source.slice(node.start, node.end), after });
    });
    // 延续已有的工具清单去重：保持结构化节名，默认不重复声明工具摘要（同时覆盖 SDK 与 CLI bundle）。
    if (name === '@earendil-works/pi-coding-agent' && (relative === 'dist/core/system-prompt.js' || relative.startsWith('dist/bundle/chunks/'))) {
      walk(ast, node => {
        if (node.type !== 'AssignmentExpression' || node.left.type !== 'MemberExpression' || node.left.property.name !== 'tools' || node.right.type !== 'TemplateLiteral') return;
        if (!node.right.quasis.some(part => part.value.cooked?.includes('Additional tools may be available.'))) return;
        edits.push({ start: node.start, end: node.start, before: '', after: '(process.env.PI_ZH_TOOL_LIST === "keep" && (' });
        edits.push({ start: node.end, end: node.end, before: '', after: '))' }); toolListEdits++;
      });
    }
    if (!edits.length) continue;
    let patched = source;
    for (const edit of edits.sort((a, b) => b.start - a.start)) patched = patched.slice(0, edit.start) + edit.after + patched.slice(edit.end);
    astOf(file, patched);
    manifest.files.push({ package: name, path: relative, beforeHash: hash(source), afterHash: hash(patched), edits });
  }
}
assert.equal(docEdits, 6, 'Pi 文档路径应同时覆盖 SDK 与 CLI 的三处入口');
assert.equal(tailEdits, TEMPLATE_TAILS.length * 2, '模板尾段应同时覆盖未打包版本与 CLI bundle');
assert.equal(spacerEdits, 6, '指导块四个主分支的片段间空格应全部去掉');
assert.equal(additionEdits, GOAL_ADDITIONS.length, 'goal 新增参数说明应全部命中');
assert.equal(toolListEdits, 2, '工具清单去重应同时覆盖 SDK 与 CLI bundle');
const scopedTotal = [...scoped.values()].reduce((n, values) => n + values.size, 0);
assert.equal(scopedUsed.size, scopedTotal, `goal 的函数限定片段未全部命中：${[...scoped].flatMap(([fn, values]) => [...values.keys()].filter(value => !scopedUsed.has(`${fn}\0${value}`)).map(value => `${fn}: ${value.slice(0, 80)}`)).join('\n')}`);
writeFileSync(path.join(out, 'patches.json'), JSON.stringify(manifest, null, 2) + '\n');
console.log(JSON.stringify({ files: manifest.files.length, edits: manifest.files.reduce((n, file) => n + file.edits.length, 0), matched: counts.size, scoped: scopedUsed.size, total: dict.size }));
