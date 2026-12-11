import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';

const hash = text => createHash('sha256').update(text).digest('hex');
function fixture() {
  const dir = mkdtempSync(path.join(tmpdir(), 'l10n-check-'));
  const pkg = path.join(dir, 'node_modules/test-pkg'); mkdirSync(pkg, { recursive: true });
  writeFileSync(path.join(dir, 'apply.mjs'), readFileSync(new URL('./apply.mjs', import.meta.url)));
  writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ version: '1.0.0' }));
  const before = 'hello one, hello two', after = '中文一, 中文二';
  writeFileSync(path.join(pkg, 'a.js'), before);
  const entry = { package: 'test-pkg', path: 'a.js', beforeHash: hash(before), afterHash: hash(after), edits: [{ start: 0, end: 9, before: 'hello one', after: '中文一' }, { start: 11, end: 20, before: 'hello two', after: '中文二' }] };
  writeFileSync(path.join(dir, 'patches.json'), JSON.stringify({ packages: { 'test-pkg': '1.0.0' }, files: [entry] }));
  return { dir, pkg, before, after, entry, run: mode => spawnSync(process.execPath, [path.join(dir, 'apply.mjs'), path.join(dir, 'node_modules'), mode], { encoding: 'utf8' }) };
}
test('预检不写盘，应用幂等，逆向逐字节还原', () => {
  const f = fixture();
  assert.equal(f.run('--check').status, 0);
  assert.equal(readFileSync(path.join(f.pkg, 'a.js'), 'utf8'), f.before);
  assert.equal(f.run('--apply').status, 0);
  assert.equal(readFileSync(path.join(f.pkg, 'a.js'), 'utf8'), f.after);
  assert.equal(f.run('--apply').status, 0);
  assert.equal(f.run('--reverse').status, 0);
  assert.equal(readFileSync(path.join(f.pkg, 'a.js'), 'utf8'), f.before);
});
test('版本不符时拒绝写入', () => {
  const f = fixture(); writeFileSync(path.join(f.pkg, 'package.json'), JSON.stringify({ version: '1.1.0' }));
  assert.notEqual(f.run('--apply').status, 0);
  assert.equal(readFileSync(path.join(f.pkg, 'a.js'), 'utf8'), f.before);
});
test('包只存在于 pnpm 隐藏依赖根时同样能定位', () => {
  const f = fixture();
  // pnpm 的传递依赖（如 Pi 1.9 的 pi-codemode）只在 node_modules/.pnpm/node_modules 下有实体，顶层没有链接。
  const hidden = path.join(f.dir, 'node_modules/.pnpm/node_modules');
  mkdirSync(hidden, { recursive: true });
  renameSync(f.pkg, path.join(hidden, 'test-pkg'));
  assert.equal(f.run('--apply').status, 0);
  assert.equal(readFileSync(path.join(hidden, 'test-pkg/a.js'), 'utf8'), f.after);
  assert.equal(f.run('--reverse').status, 0);
  assert.equal(readFileSync(path.join(hidden, 'test-pkg/a.js'), 'utf8'), f.before);
});
test('任意文件漂移时，前面的文件也不写入', () => {
  const f = fixture();
  writeFileSync(path.join(f.pkg, 'b.js'), 'drift');
  writeFileSync(path.join(f.dir, 'patches.json'), JSON.stringify({ packages: { 'test-pkg': '1.0.0' }, files: [f.entry, { ...f.entry, path: 'b.js' }] }));
  assert.notEqual(f.run('--apply').status, 0);
  assert.equal(readFileSync(path.join(f.pkg, 'a.js'), 'utf8'), f.before);
});
