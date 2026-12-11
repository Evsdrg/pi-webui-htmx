// 精确版本和哈希双校验；所有文件预检完成后才允许写入。
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, renameSync, realpathSync, statSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';

const [rootArg, mode = '--check', selected] = process.argv.slice(2);
assert(rootArg && ['--check', '--apply', '--reverse'].includes(mode), '用法：node apply.mjs <node_modules> [--check|--apply|--reverse] [包名]');
const root = realpathSync(rootArg);
const manifest = JSON.parse(readFileSync(new URL('./patches.json', import.meta.url), 'utf8'));
const hash = text => createHash('sha256').update(text).digest('hex');
assert(!selected || Object.hasOwn(manifest.packages, selected), '补丁清单中不存在所选包');
const packageRoots = new Map();
for (const [name, version] of Object.entries(manifest.packages)) {
  if (selected && selected !== name) continue;
  // pnpm 的传递依赖只在 node_modules/.pnpm/node_modules 下有实体，顶层没有链接（如 Pi 1.9 的 pi-codemode）。
  const direct = path.join(root, name);
  const packageRoot = realpathSync(existsSync(path.join(direct, 'package.json')) ? direct : path.join(root, '.pnpm', 'node_modules', name));
  const pkg = JSON.parse(readFileSync(path.join(packageRoot, 'package.json'), 'utf8'));
  assert.equal(pkg.version, version, `${name} 版本不符，拒绝套用旧补丁`);
  packageRoots.set(name, packageRoot);
}
const pending = [];
const files = manifest.files.filter(item => packageRoots.has(item.package));
for (const item of files) {
  const packageRoot = packageRoots.get(item.package);
  const file = realpathSync(path.join(packageRoot, item.path));
  assert(file.startsWith(packageRoot + path.sep), '补丁目标越出所选包');
  const text = readFileSync(file, 'utf8');
  const digest = hash(text);
  assert([item.beforeHash, item.afterHash].includes(digest), `文件已漂移，拒绝改写：${item.path}`);
  const reverse = mode === '--reverse';
  if (digest === (reverse ? item.beforeHash : item.afterHash)) continue;
  let result = text;
  if (reverse) {
    let delta = 0;
    const edits = [...item.edits].sort((a, b) => a.start - b.start).map(edit => {
      const start = edit.start + delta;
      delta += edit.after.length - edit.before.length;
      return { ...edit, start, end: start + edit.after.length };
    });
    for (const edit of edits.reverse()) {
      assert.equal(result.slice(edit.start, edit.end), edit.after);
      result = result.slice(0, edit.start) + edit.before + result.slice(edit.end);
    }
  } else {
    for (const edit of [...item.edits].sort((a, b) => b.start - a.start)) {
      assert.equal(result.slice(edit.start, edit.end), edit.before);
      result = result.slice(0, edit.start) + edit.after + result.slice(edit.end);
    }
  }
  assert.equal(hash(result), reverse ? item.beforeHash : item.afterHash);
  pending.push({ file, result });
}
if (mode !== '--check') {
  for (const { file, result } of pending) {
    const temporary = `${file}.l10n-${process.pid}`;
    writeFileSync(temporary, result, { flag: 'wx', mode: statSync(file).mode });
    renameSync(temporary, file);
  }
}
console.log(`${mode}：校验 ${files.length} 个文件，${pending.length} 个需要处理`);
