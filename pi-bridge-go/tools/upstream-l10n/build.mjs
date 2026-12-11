// 从固定上游包生成可审核的字符串补丁；应用补丁不需要解析器或网络。
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, writeFileSync, statSync, existsSync } from 'node:fs';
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
// pi-codemode 的词条只用于该包与 CLI bundle 里内联的那份副本：其中的短片段（如 " in "）在别的包里另有含义。
const codemodeDict = new Map(load('codemode.json').map(pair => [pair.before, pair.after]));
const guidance = load('mc-guidance.json');
for (const name of ['mc-background.json', 'historian.json', 'mc-taxonomy.json', 'mc-light.json']) Object.assign(guidance, load(name));
const scoped = new Map(Object.entries(load('goal-scoped.json')).map(([fn, pairs]) => [fn, new Map(pairs.map(pair => [pair.before, pair.after]))]));
const scopedUsed = new Set();
const counts = new Set();
const hash = text => createHash('sha256').update(text).digest('hex');
const syntax = (file, text) => file.endsWith('.ts') ? stripTypeScriptTypes(text) : text;
const astOf = (file, text) => parse(syntax(file, text), { ecmaVersion: 'latest', sourceType: 'module', allowHashBang: true });
// 补丁后的文件必须仍能解析；压缩文件只看行列无从定位，报错时带上文件名。
function parseOrThrow(file, text) {
  try { return astOf(file, text); } catch (error) { throw new Error(`${file} 补丁后无法解析：${error.message}\n${text.slice(Math.max(0, error.pos - 200), error.pos + 60)}`, { cause: error }); }
}
const valueOf = node => node.type === 'Literal' && typeof node.value === 'string' ? node.value : node.type === 'TemplateElement' && node.value.cooked !== null ? node.value.cooked : undefined;
// 模板的原始文本：只转义会结束模板或开启插值的字符。
const templateRaw = text => text.replaceAll('\\', '\\\\').replaceAll('`', '\\`').replaceAll('${', '\\${');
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
const PINS = {
  '@earendil-works/pi-coding-agent': '1.9.1',
  '@earendil-works/pi-codemode': '1.9.1',
  '@cortexkit/pi-magic-context': '0.49.132',
  'pi-goal-x': '0.36.1',
};
// pnpm 的传递依赖只在 node_modules/.pnpm/node_modules 下有实体，顶层没有链接（Pi 1.9 的 pi-codemode）。
const packageDir = name => existsSync(path.join(root, name, 'package.json')) ? path.join(root, name) : path.join(root, '.pnpm', 'node_modules', name);
// Pi 的 bundle 把代码并进内容哈希命名的 chunk；上游调整分包后这里要跟着改，漏掉的 chunk 由构建末尾的自检报出。
const PI_FILES = /^(dist\/bundle\/chunks\/chunk-(6RC3ZVZ7|Y4XVD64J|EANOEWGP)\.js|dist\/(config\.js|core\/(system-prompt|skills|messages)\.js|core\/(tools|compaction)\/|extensions\/(codemode\/tool|tool-search\/tool|mcp\/index)\.js))/;
const CODEMODE_BUNDLE = 'dist/bundle/chunks/chunk-Y4XVD64J.js';
// pi-codemode 只改模型读到的说明与 api() 帮助；沙箱运行期的报错保持原文。
const selected = {
  '@earendil-works/pi-coding-agent': relative => PI_FILES.test(relative),
  '@earendil-works/pi-codemode': relative => /^dist\/(discovery|declarations)\.js$/.test(relative),
  '@cortexkit/pi-magic-context': () => true,
  'pi-goal-x': relative => !relative.startsWith('dist/'),
};
// Pi 的 bundle 会改变量名，从未打包版本按常量名获取字面量，再用原文匹配 bundle。
const piRoot = packageDir('@earendil-works/pi-coding-agent');
// 文档路径回到按版本固定的只读参考检出；包内路径会随 pnpm 重装变化。
const PI_DOCS_ROOT = '/opt/helloworld/src-read-only/pi/packages/coding-agent';
const DOC_FUNCTIONS = new Map([
  ['getReadmePath', ['README.md', `${PI_DOCS_ROOT}/README.md`]],
  ['getDocsPath', ['docs', `${PI_DOCS_ROOT}/docs`]],
  ['getExamplesPath', ['examples', `${PI_DOCS_ROOT}/examples`]],
]);
let docEdits = 0;
// tool_search 说明的末段：上游是 "`.`"（半角句点），这里补上脚本内的检索方式。
// codemode 说明的末段同理：文档路径后的收尾句点与别的模板共用，单独换成句号。
// model 段的收尾 ")." 改成全角句号，与前半句的中文一致。
const TEMPLATE_TAILS = [
  { prefix: '# Tool discovery', index: 2, from: '`.', text: '`。codemode 脚本内用 `await searchTools(query)` 检索工具。' },
  { prefix: 'When a script does not work as described: ', index: 1, from: '.', text: '。' },
  { prefix: 'You are powered by the model ', index: 2, from: ').', text: ')。' },
];
let tailEdits = 0;
// 按首段前缀定位的整句改写。MCP 服务器清单的省略行用 "server" + 条件 "s" 表示复数，
// 中文里三段一起改，复数分支置空；否则会出现「个服务器s」。
const TEMPLATE_REWRITES = [
  { prefix: '- … ', from: [' more server', '; find their tools with api()'], to: [' 个服务器', '；其余服务器的工具用 api() 查找'] },
];
let rewriteEdits = 0;
// 指导块四个主分支里，记忆说明之后、智能笔记说明之前的英文空格分隔符。
const SPACERS = [
  { after: 'MEMORY_GUIDANCE', index: 1 },
  { after: 'MEMORY_GUIDANCE_LIGHT', index: 1 },
  { before: 'SMART_NOTE_GUIDANCE', index: 0 },
];
let spacerEdits = 0;
let additionEdits = 0;
let toolListEdits = 0;
// goal 的两个参数上游没有说明：按精确源码插入。dist 一侧类型与枚举的函数名压缩后只剩结构可认，按属性名定位。
const GOAL_ADDITIONS = [
  {
    path: 'extensions/goal-tool-defs.ts', name: 'section', target: 'StringEnum(["summary", "objective", "tasks", "history"] as const)',
    description: '读取内容：summary 为紧凑摘要，objective 为完整目标与契约，tasks 为任务，history 为历史；配合 cursor 分页。',
  },
  {
    path: 'extensions/goal-tool-defs.ts', name: 'include_history', target: 'Type.Boolean()',
    description: '为 true 时在摘要或完整详情中附上目标历史。',
  },
];
for (const addition of GOAL_ADDITIONS) {
  const args = addition.target.slice(0, -1);
  addition.before = `${addition.name}: Type.Optional(${addition.target})`;
  addition.after = `${addition.name}: Type.Optional(${args}${args.endsWith('(') ? '' : ', '}{ description: ${JSON.stringify(addition.description)} }))`;
}
// goal-x 0.36 起发布包带预编译的 dist/，运行时优先加载它（见 extensions/goal.ts），源码补丁要同样落到 dist。
// dist 自带 source map：按它把 dist 里的字面量对回源码字面量，沿用源码一侧已确定的译文（含函数限定的短片段）。
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
function lineStarts(text) {
  const starts = [0];
  for (let at = text.indexOf('\n'); at >= 0; at = text.indexOf('\n', at + 1)) starts.push(at + 1);
  return starts;
}
function lineOf(starts, offset) {
  let low = 0, high = starts.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (starts[mid] <= offset) low = mid; else high = mid - 1;
  }
  return low;
}
// source map 的 mappings：分号分行、逗号分段，字段是相对上一段的 VLQ 偏移；没有源位置的分段只带生成列。
function decodeMappings(text) {
  const lines = [];
  let source = 0, sourceLine = 0, sourceColumn = 0;
  for (const row of text.split(';')) {
    const segments = [];
    let column = 0;
    for (const segment of row.split(',')) {
      if (!segment) continue;
      const fields = [];
      let value = 0, shift = 0;
      for (const char of segment) {
        const digit = B64.indexOf(char);
        value += (digit & 31) * 2 ** shift;
        if (digit & 32) { shift += 5; continue; }
        fields.push(value % 2 ? -Math.floor(value / 2) : value / 2);
        value = 0; shift = 0;
      }
      column += fields[0];
      if (fields.length === 1) { segments.push({ column }); continue; }
      source += fields[1]; sourceLine += fields[2]; sourceColumn += fields[3];
      segments.push({ column, source, sourceLine, sourceColumn });
    }
    lines.push(segments);
  }
  return lines;
}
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
const longestFirst = table => [...table].sort((a, b) => b[0].length - a[0].length);
const ordered = longestFirst(dict), orderedCodemode = longestFirst(codemodeDict), orderedMerged = longestFirst(new Map([...dict, ...codemodeDict]));
function translate(value, table = ordered) {
  let text = value;
  for (const [before, after] of table) {
    if (text === before || ((before.length >= 24 || /^- (Main documentation|Additional docs|Examples): /.test(before)) && text.includes(before))) {
      text = text.split(before).join(after); counts.add(before);
    }
  }
  return text;
}
const manifest = { packages: {}, files: [] };
const strayBundle = [];
// goal 源码一侧收集的字面量：dist 一侧按 source map 回查。
const goalSources = new Map();
const goalTranslated = new Set();
const goalStray = [];
let distAdditions = 0;
for (const name of Object.keys(PINS)) {
  const pkg = packageDir(name);
  const version = JSON.parse(readFileSync(path.join(pkg, 'package.json'), 'utf8')).version;
  assert.equal(version, PINS[name], `${name} 版本不符：${version}`);
  manifest.packages[name] = version;
  const sub = name === 'pi-goal-x' ? 'extensions' : 'dist';
  for (const file of files(path.join(pkg, sub))) {
    const relative = path.relative(pkg, file);
    const allowed = selected[name](relative);
    // bundle 一律过一遍词条：出现译文却在清单之外，说明上游把提示词挪进了新 chunk。
    const bundle = name === '@earendil-works/pi-coding-agent' && relative.startsWith('dist/bundle/');
    if (!allowed && !bundle) continue;
    const source = readFileSync(file, 'utf8'), ast = astOf(file, source), overrides = new Map(), edits = [];
    const literals = [], templates = new Map();
    if (name === 'pi-goal-x') {
      for (const addition of GOAL_ADDITIONS.filter(item => item.path === relative)) {
        const start = source.indexOf(addition.before);
        assert(start >= 0 && start === source.lastIndexOf(addition.before), `goal 参数说明的插入位置变化：${relative} ${addition.before}`);
        edits.push({ start, end: start + addition.before.length, before: addition.before, after: addition.after });
        additionEdits++;
      }
    }
    const template = relative === CODEMODE_BUNDLE ? orderedMerged : name === '@earendil-works/pi-codemode' ? orderedCodemode : ordered;
    if (name === '@earendil-works/pi-coding-agent') {
      walk(ast, (node, ancestors) => {
        if (node.type === 'TemplateLiteral') {
          // bundle 会改变量名，但模板分段不变：按首段前缀定位，只替换指定的那一段。
          for (const spec of TEMPLATE_TAILS) {
            if (!node.quasis[0]?.value.cooked?.startsWith(spec.prefix)) continue;
            const part = node.quasis[spec.index];
            assert.equal(part.value.cooked, spec.from, 'tool_search 说明尾段的上游文本变化');
            overrides.set(part, spec.text); tailEdits++;
          }
          for (const spec of TEMPLATE_REWRITES) {
            if (!node.quasis[0]?.value.cooked?.startsWith(spec.prefix)) continue;
            assert.equal(node.quasis.length, spec.from.length + 1, 'MCP 省略行的模板分段变化');
            const plural = node.expressions[1];
            assert(plural?.type === 'ConditionalExpression' && plural.consequent.value === '' && plural.alternate.value === 's', 'MCP 省略行的复数分支变化');
            node.quasis.slice(1).forEach((part, index) => {
              assert.equal(part.value.cooked, spec.from[index], 'MCP 省略行的上游文本变化');
              overrides.set(part, spec.to[index]);
            });
            overrides.set(plural.alternate, '');
            rewriteEdits++;
          }
        }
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
    if (name === '@cortexkit/pi-magic-context') {
      // 上游可把系统指令改由构建函数生成（0.49.132 的 CURATE_SYSTEM_PROMPT）：译文仍按常量名给出，取函数里 return 的模板。
      const returns = new Map();
      walk(ast, node => {
        if (node.type === 'FunctionDeclaration' && node.id?.type === 'Identifier') for (const stmt of node.body.body) if (stmt.type === 'ReturnStatement') returns.set(node.id.name, stmt.argument);
      });
      walk(ast, node => {
        if (node.type !== 'VariableDeclarator' || node.id.type !== 'Identifier') return;
        // MC 指导块在英文片段之间用空格分隔；中文不需要。按相邻的插值名定位那一段空格。
        // 只处理四个主分支的初始值：withoutSmartNoteGuidance 里同样形状的模板是裁剪用的搜索串，属于程序逻辑。
        if (/^BASE_INTRO/.test(node.id.name)) {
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
        if (node.id.name === 'ENGLISH_LANGUAGE_NAMES') {
          const locale = node.init.arguments?.[0]?.elements?.[0];
          assert.equal(locale?.value, 'en'); overrides.set(locale, 'zh');
        }
        const values = guidance[node.id.name];
        if (!values) return;
        let init = node.init.type === 'ArrowFunctionExpression' ? node.init.body : node.init;
        if (init.type === 'CallExpression') {
          assert(init.callee.type === 'Identifier' && init.arguments.every(argument => argument.type === 'Identifier'), `指导块的生成方式变化：${node.id.name}`);
          init = returns.get(init.callee.name);
          assert(init, `找不到生成 ${node.id.name} 的函数`);
        }
        const parts = init.type === 'TemplateLiteral' ? init.quasis : [init];
        assert.equal(parts.length, values.length, `指导块插值数量变化：${node.id.name}`);
        parts.forEach((part, index) => overrides.set(part, values[index]));
      });
    }
    walk(ast, (node, ancestors) => {
      const value = valueOf(node);
      if (value === undefined) return;
      const parent = ancestors.at(-1);
      const isKey = node.type === 'Literal' && ((parent?.type === 'Property' && parent.key === node) || ['ImportDeclaration', 'ExportNamedDeclaration', 'ExportAllDeclaration'].includes(parent?.type));
      const declaration = ancestors.findLast(item => item.type === 'FunctionDeclaration')?.id?.name;
      const method = ancestors.findLast(item => item.type === 'MethodDefinition' && item.key.type === 'Identifier')?.key.name;
      const variable = ancestors.findLast(item => item.type === 'VariableDeclarator' && item.id.type === 'Identifier')?.id.name;
      const scope = declaration ?? method ?? variable;
      const scopedText = name === 'pi-goal-x' ? scoped.get(scope)?.get(value) : undefined;
      if (scopedText !== undefined) scopedUsed.add(`${scope}\0${value}`);
      const text = overrides.get(node) ?? scopedText ?? translate(value, template);
      // 字面量整体相等或（≥24 字符时）包含关系才替换；属性名、导入导出的模块名不参与。
      const literal = node.type === 'Literal';
      if (isKey) return;
      if (name === 'pi-goal-x') {
        // 模板首段在 source map 里对回模板起始的反引号，索引向前留一位。
        const anchor = !literal && parent?.type === 'TemplateLiteral' && node.start === parent.start + 1 ? parent.start : node.start;
        const item = { anchor, end: node.end, value, text: text === value ? undefined : text, scope };
        literals.push(item);
        if (!literal && parent?.type === 'TemplateLiteral') (templates.get(parent) ?? templates.set(parent, []).get(parent)).push(item);
      }
      if (text === value) return;
      const after = literal ? JSON.stringify(text) : templateRaw(text);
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
    if (name === 'pi-goal-x') {
      for (const quasis of templates.values()) for (const item of quasis) item.quasis = quasis;
      literals.sort((a, b) => a.anchor - b.anchor);
      goalSources.set(relative, { text: source, starts: lineStarts(source), literals });
      for (const item of literals) if (item.text !== undefined) goalTranslated.add(item);
    }
    if (!allowed) {
      if (edits.length) strayBundle.push(relative);
      continue;
    }
    // 内置工具的参数说明进工具声明，输出结构的说明经 api() 展示给模型；载荷检查看不到后者，
    // 所以在构建时核对：补丁后仍是英文的说明就是词典缺条目。
    if (name === '@earendil-works/pi-coding-agent' && relative.startsWith('dist/core/tools/')) {
      const english = [];
      walk(astOf(relative, edits.length ? applyEdits(source, edits) : source), node => {
        const text = node.type === 'Property' && (node.key.name ?? node.key.value) === 'description' ? valueOf(node.value) : undefined;
        if (typeof text === 'string' && /[A-Za-z]/.test(text) && !/\p{Script=Han}/u.test(text)) english.push(`${relative}: ${text}`);
      });
      assert.equal(english.length, 0, `内置工具的说明仍是英文：\n${english.join('\n')}`);
    }
    if (!edits.length) continue;
    const patched = applyEdits(source, edits);
    parseOrThrow(relative, patched);
    manifest.files.push({ package: name, path: relative, beforeHash: hash(source), afterHash: hash(patched), edits });
  }
}
function applyEdits(source, edits) {
  let patched = source;
  for (const edit of [...edits].sort((a, b) => b.start - a.start)) patched = patched.slice(0, edit.start) + edit.after + patched.slice(edit.end);
  return patched;
}
// goal 的 dist/：逐个字面量按 source map 找到源码字面量；源码一侧译过的，这里换成同一句译文。
// 普通字面量按生成位置直接对回；模板分段按「整个模板 + 分段序号」对回。
if (goalSources.size) {
  const lookup = (origin, offset) => {
    let low = 0, high = origin.literals.length - 1, best = -1;
    while (low <= high) {
      const mid = (low + high) >> 1;
      if (origin.literals[mid].anchor <= offset) { best = mid; low = mid + 1; } else high = mid - 1;
    }
    const hit = best >= 0 ? origin.literals[best] : undefined;
    return hit && offset < hit.end ? hit : undefined;
  };
  const dir = path.join(packageDir('pi-goal-x'), 'dist');
  const translatedValues = new Set(load('goal.json').map(pair => pair.before));
  const reached = new Set();
  for (const name of readdirSync(dir).filter(item => item.endsWith('.js'))) {
    const source = readFileSync(path.join(dir, name), 'utf8');
    const map = JSON.parse(readFileSync(path.join(dir, `${name}.map`), 'utf8'));
    const mappings = decodeMappings(map.mappings), starts = lineStarts(source);
    const origins = map.sources.map(relative => goalSources.get(path.posix.normalize(path.posix.join('dist', relative))));
    const edits = [];
    // 生成位置之前最近的一条映射给出源码位置。
    const locate = node => {
      const line = lineOf(starts, node.start), column = node.start - starts[line];
      let segment;
      for (const item of mappings[line] ?? []) {
        if (item.column > column) break;
        segment = item;
      }
      const origin = segment?.source === undefined ? undefined : origins[segment.source];
      return origin && lookup(origin, origin.starts[segment.sourceLine] + segment.sourceColumn);
    };
    walk(astOf(name, source), (node, ancestors) => {
      const value = valueOf(node);
      if (value === undefined) return;
      const template = ancestors.at(-1);
      let literal;
      if (node.type === 'TemplateElement' && template?.type === 'TemplateLiteral') {
        // esbuild 只在模板起始处留映射：先对回整个模板，再按分段序号取对应那一段；分段数或原文对不上就视为未找到。
        const head = locate(template.quasis[0]);
        const part = head?.quasis?.length === template.quasis.length ? head.quasis[template.quasis.indexOf(node)] : undefined;
        if (part?.value === value) literal = part;
      }
      literal ??= locate(node);
      if (literal?.text === undefined) {
        // 函数限定词条以外的原文都是整句独有：dist 里出现同句却对不上任何源码字面量，说明映射失效或上游改了构建方式。
        if (!literal && translatedValues.has(value)) goalStray.push(`${name}: ${value.slice(0, 80)}`);
        return;
      }
      reached.add(literal);
      let text = literal.text;
      if (value !== literal.value) {
        // 构建器会把相邻字面量并成一个，只替换其中的源码片段。
        assert(value.includes(literal.value), `dist 字面量与源码对不上：${name} ${value.slice(0, 60)}`);
        text = value.split(literal.value).join(literal.text);
      }
      edits.push({ start: node.start, end: node.end, before: source.slice(node.start, node.end), after: node.type === 'Literal' ? JSON.stringify(text) : templateRaw(text) });
    });
    walk(astOf(name, source), node => {
      if (node.type !== 'Property' || node.key.type !== 'Identifier' || node.value.type !== 'CallExpression') return;
      const outer = node.value, inner = outer.arguments[0];
      const addition = GOAL_ADDITIONS.find(item => item.name === node.key.name);
      if (!addition || outer.callee?.property?.name !== 'Optional' || inner?.type !== 'CallExpression') return;
      // include_history: X.Optional(X.Boolean())；section: X.Optional(X.StringEnum([…]))。
      // 说明补在内层构造调用的最后一个参数上，与源码一侧一致（补到 Optional 上会被 TypeBox 丢弃）：
      // Boolean() 原本没有参数，StringEnum(…) 已有枚举数组。
      const shape = node.key.name === 'include_history'
        ? (inner.callee?.property?.name === 'Boolean' && inner.arguments.length === 0)
        : (inner.arguments[0]?.elements?.length === 4);
      if (!shape) return;
      const argument = { at: inner.end - 1, text: inner.arguments.length ? ',' : '' };
      edits.push({ start: argument.at, end: argument.at, before: '', after: `${argument.text}{description:${JSON.stringify(addition.description)}}` });
      distAdditions++;
    });
    if (!edits.length) continue;
    const patched = applyEdits(source, edits);
    parseOrThrow(`dist/${name}`, patched);
    manifest.files.push({ package: 'pi-goal-x', path: `dist/${name}`, beforeHash: hash(source), afterHash: hash(patched), edits });
  }
  // 源码里译过的字面量在 dist 里都有对应：没有对应的要么是被裁掉的死代码，要么是映射漏了，逐条看清后再放行。
  const unreached = [...goalTranslated].filter(item => !reached.has(item));
  for (const item of unreached) process.stderr.write(`dist 未覆盖：${item.scope} ${JSON.stringify(item.value.slice(0, 90))}\n`);
  assert.equal(unreached.length, 0, `有 ${unreached.length} 条源码译文在 dist 里没有对应字面量`);
  assert.equal(goalStray.length, 0, `dist 里有 ${goalStray.length} 处已译原文对不上源码：\n${goalStray.slice(0, 10).join('\n')}`);
  assert.equal(distAdditions, GOAL_ADDITIONS.length, 'goal 参数说明在 dist 里应各命中一次');
}
assert.equal(strayBundle.length, 0, `CLI bundle 里有词条、却不在补丁范围的文件：${strayBundle.join('、')}`);
assert.equal(docEdits, 6, 'Pi 文档路径应同时覆盖 SDK 与 CLI 的三处入口');
assert.equal(tailEdits, TEMPLATE_TAILS.length * 2, '模板尾段应同时覆盖未打包版本与 CLI bundle');
assert.equal(rewriteEdits, TEMPLATE_REWRITES.length * 2, 'MCP 省略行应同时覆盖未打包版本与 CLI bundle');
assert.equal(spacerEdits, 6, '指导块四个主分支的片段间空格应全部去掉');
assert.equal(additionEdits, GOAL_ADDITIONS.length, 'goal 新增参数说明应全部命中');
assert.equal(toolListEdits, 2, '工具清单去重应同时覆盖 SDK 与 CLI bundle');
const scopedTotal = [...scoped.values()].reduce((n, values) => n + values.size, 0);
assert.equal(scopedUsed.size, scopedTotal, `goal 的函数限定片段未全部命中：${[...scoped].flatMap(([fn, values]) => [...values.keys()].filter(value => !scopedUsed.has(`${fn}\0${value}`)).map(value => `${fn}: ${value.slice(0, 80)}`)).join('\n')}`);
writeFileSync(path.join(out, 'patches.json'), JSON.stringify(manifest, null, 2) + '\n');
console.log(JSON.stringify({ files: manifest.files.length, edits: manifest.files.reduce((n, file) => n + file.edits.length, 0), matched: counts.size, scoped: scopedUsed.size, total: dict.size }));
