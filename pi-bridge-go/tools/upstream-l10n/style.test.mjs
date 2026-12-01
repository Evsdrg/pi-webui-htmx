// 翻译文案的行为约束：指令写成适用条件、正确动作与正向事实。
// 否定词在被压缩的上下文里丢失会把指令反转，所以主会话的提示词与工具说明里
// 既不用命令式否定，也不用「而不是」「不会……」这类丢了否定词就变成反话的陈述。
// 固定协议、用户原话与引用示例里的否定词不属于此类。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const here = new URL('./', import.meta.url);
const load = file => JSON.parse(readFileSync(new URL(file, here), 'utf8'));
const MAIN_SESSION = ['catalog.json', 'mc-guidance.json', 'mc-light.json', 'mc-taxonomy.json', 'extra.json', 'supplement.json', 'mc-dynamic.json', 'goal.json', 'goal-scoped.json'];
const BACKGROUND = ['mc-background.json', 'historian.json'];
const proseOf = text => text
  .replace(/```[\s\S]*?```/g, '')
  .replace(/`[^`\n]*`/g, '')
  .replace(/"[^"\n]*"/g, '')
  .replace(/「[^」\n]*」/g, '');
const prohibition = /不要|不许|不允许|不应|(?<!该)不该|不得(?!不)|不可(?=[，。；：、\s]|$)|不能(?=[，。；：、把当按对再\s]|$)|绝不|严禁|切勿|\bnever\b|do not|don't|\bmust not\b|\bnot allowed\b/i;
const fragile = /而不是|而非|不会(?:结束|丢失|拿走)|不是删除|不存在压缩停顿|无需人为放慢|什么都不搜|不加代码围栏|不提供 Node|不需要先 cd|较旧项不留|什么都不留|不再|不覆盖|尚未|还没/;
const translated = data => {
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
    const texts = translated(data);
    for (const text of texts) {
      if (typeof text !== 'string') continue;
      for (const line of proseOf(text).split('\n')) {
        // PROHIBITION 的固定触发词枚举是数据，不是让模型执行这些动作。
        if (line.includes('PROHIBITION')) continue;
        assert(!prohibition.test(line), `${file}: ${line.slice(0, 150)}`);
      }
    }
  });
}
for (const file of MAIN_SESSION) {
  test(`${file} 不含丢失否定词就反转的陈述`, () => {
    const data = load(file);
    const texts = translated(data);
    for (const text of texts) {
      if (typeof text !== 'string') continue;
      assert(!fragile.test(proseOf(text)), `${file}: ${fragile.exec(proseOf(text))?.[0]} 出现在 ${text.slice(Math.max(0, proseOf(text).search(fragile) - 40), proseOf(text).search(fragile) + 60)}`);
    }
  });
}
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
  assert(catalog.some(text => text.includes('省略或传 [] 时搜全部来源。')), 'sources 为空数组时搜全部');
  assert(catalog.some(text => text.includes('literal: true')), 'grep 的字面查找方式');
  assert(mc.CTX_MEMORY_DESCRIPTION[0].includes('待合并的记忆属于同一类别'), 'merge 只合并同类别');
  assert(mc.CTX_MEMORY_DESCRIPTION[0].includes('action、content、category、ids 每次调用都传'), '新版 schema 的四个必填字段');
});
test('思考语言规则直接写出最终回复的语言优先级', () => {
  const source = readFileSync(new URL('request-compat.ts', here), 'utf8');
  const block = source.match(/const REASONING_BLOCK_ZH = `([\s\S]*?)`;/)?.[1] ?? '';
  assert(block.includes('最终回复语言以用户的明确要求为准'), '缺少最终回复语言的正向规则');
  assert(!block.includes('不覆盖'), '“不覆盖”丢失否定词后会反转语言优先级');
});
