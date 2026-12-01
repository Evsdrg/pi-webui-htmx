// 固定语言分支的离线检查；不启动模型，不连接生产数据库。
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { pathToFileURL } from 'node:url';

const [root, parser] = process.argv.slice(2);
const { parse } = await import(pathToFileURL(path.resolve(parser)));
const mc = path.join(root, '@cortexkit/pi-magic-context/dist');
const file = readdirSync(mc).find(name => name.endsWith('.js') && readFileSync(path.join(mc, name), 'utf8').includes('function buildMagicContextSection('));
const source = readFileSync(path.join(mc, file), 'utf8');
const ast = parse(source, { ecmaVersion: 'latest', sourceType: 'module' });
const wanted = new Set([...Object.keys(JSON.parse(readFileSync(new URL('./mc-guidance.json', import.meta.url)))), ...Object.keys(JSON.parse(readFileSync(new URL('./mc-light.json', import.meta.url))))]);
const functions = new Set(['buildMagicContextSection', 'withoutSmartNoteGuidance', 'withoutSmartNoteText']);
const code = [];
for (const stmt of ast.body) {
  if (stmt.type === 'VariableDeclaration') for (const decl of stmt.declarations) if (wanted.has(decl.id?.name)) code.push(`var ${source.slice(decl.start, decl.end)};`);
  if (stmt.type === 'FunctionDeclaration' && functions.has(stmt.id.name)) code.push(source.slice(stmt.start, stmt.end));
}
const sandbox = { buildPrimaryLanguageDirective: () => '使用中文回复。' };
vm.createContext(sandbox);
vm.runInContext(code.join('\n') + '\nthis.render = buildMagicContextSection; this.note = withoutSmartNoteText(CTX_NOTE_DESCRIPTION); this.lightNote = withoutSmartNoteText(CTX_NOTE_LIGHT_DESCRIPTION);', sandbox);
let tested = 0;
for (const reduce of [false, true]) for (const dream of [false, true]) for (const temporal of [false, true]) for (const caveman of [false, true]) for (const sub of [false, true]) for (const memory of [false, true]) for (const preset of ['full', 'light']) {
  const value = sandbox.render(null, 20, reduce, dream, temporal, caveman, sub, 'zh', memory, preset, undefined, true);
  assert(value.includes('Magic Context') && /[\u4e00-\u9fff]/.test(value));
  assert(!/(Your context|Your desk|Some things|Every user|History compression|When ctx_reduce|Older work|because of|never follow|and use the time)/i.test(value), `分支残留英文：${[reduce,dream,temporal,caveman,sub,memory,preset]}`);
  if (!sub && !dream) assert(!value.includes('surface_condition'), '未启用智能笔记时不应宣称存在外部检查器');
  tested++;
}
assert(!sandbox.note.includes('surface_condition'), '普通笔记分支仍含智能笔记参数');
assert(!sandbox.lightNote.includes('surface_condition'), '简版普通笔记仍含智能笔记说明');
assert(!sandbox.note.includes('就绪的智能笔记在前'), '普通笔记分支仍描述智能排序');
console.log(`MC 指导块 ${tested} 种分支与普通笔记分支通过`);
