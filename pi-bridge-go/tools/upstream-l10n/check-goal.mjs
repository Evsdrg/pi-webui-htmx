// 直接执行补丁后的 goal 提示词生成器；不创建模型会话，也不访问网络。
import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';

const [rootArg, parentArg] = process.argv.slice(2);
assert(rootArg, '用法：node check-goal.mjs <node_modules> [证据父目录]');
const root = path.resolve(rootArg);
const run = await mkdtemp(path.join(path.resolve(parentArg ?? tmpdir()), 'goal-check-'));
const pkg = path.join(run, 'package');
// 复制时跟随链接：pnpm 布局或合并视图里的包目录是指向实体的链接，Node 不为 node_modules 下的文件剥离类型。
await cp(path.join(root, 'pi-goal-x'), pkg, { recursive: true, dereference: true });
await symlink(root, path.join(run, 'node_modules'), 'dir');
await mkdir(path.join(run, 'workspace/.pi/goals'), { recursive: true });
await writeFile(path.join(run, 'workspace/.pi/pi-goal-x-settings.json'), JSON.stringify({ stallTimeoutMinutes: 1 }));
const load = relative => import(pathToFileURL(path.join(pkg, relative)).href);
const prompts = await load('extensions/prompts/goal-prompts.ts');
const drafts = await load('extensions/prompts/goal-draft-prompts.ts');
const contexts = await load('extensions/goal-context-parts.ts');
const compaction = await load('extensions/goal-compaction.ts');
const accounting = await load('extensions/goal-accounting.ts');
const auditor = await load('extensions/goal-auditor.ts');
const { GoalWatch } = await load('extensions/goal-watch.ts');
const texts = [];
const add = (name, value) => {
  const text = typeof value === 'string' ? value : [value?.state, value?.counters, value?.ephemeral].filter(Boolean).join('\n');
  assert(text, `${name} 生成了空提示词`);
  texts.push({ name, text });
};
const base = {
  id: 'offline-goal', objective: '验证新版目标提示词的语言与执行边界。', status: 'active', autoContinue: true,
  usage: { tokensUsed: 120, activeSeconds: 5 }, sisyphus: false,
  createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString(),
  currentTaskId: 'task-1', verificationContract: '实际载荷全部通过中文覆盖检查。',
  taskList: { blockCompletion: true, tasks: [{ id: 'task-1', title: '检查提示词', status: 'pending', verificationContract: '看到实际证据。', subtasks: [] }] },
};
add('active', prompts.goalPrompt(base, {}));
add('sisyphus', prompts.goalPrompt({ ...base, sisyphus: true }, {}));
add('stale', prompts.staleContinuationPrompt('stale-goal', base));
add('unfocused', prompts.unfocusedOpenGoalsPrompt(2));
add('draft-ask', drafts.goalDraftingPrompt('整理目标', 'goal', undefined, 'ask'));
add('draft-propose', drafts.goalDraftingPrompt('整理目标', 'sisyphus', undefined, 'propose'));
add('post-compaction', compaction.buildPostCompactionGoalDelta({ goal: base, ledgerEvents: [], otherOpenCount: 1 }));
add('context-usage', accounting.contextUsageLine({ tokens: 500, contextWindow: 1000 }));
add('context-usage-empty', accounting.contextUsageLine());

function coreFor(goal, options = {}) {
  const goalsById = new Map(goal ? [[goal.id, goal]] : [['open-1', { ...base, id: 'open-1' }]]);
  return {
    state: { goal, goalsById, openGoals: () => [...goalsById.values()] },
    runtime: {
      getCheckpointGoalId: () => options.checkpoint ?? null,
      isPostCompactReminderPending: () => false,
      clearPostCompactReminder() {},
      consumePostBudgetReminder: () => options.budgetReminder === true,
    },
    scheduler: { isDenied: () => options.denied === true },
    isActionableContinuationGoal: () => options.actionable !== false,
    watch: { checkStall: () => '' },
    loadedCommands: undefined,
  };
}
for (const status of ['active', 'paused', 'blocked', 'budget_limited', 'complete']) {
  const goal = { ...base, status, stopReason: status === 'paused' ? 'agent' : undefined, pauseReason: status === 'paused' || status === 'blocked' ? '等待外部条件。' : undefined };
  add(`state-${status}`, contexts.goalContextParts(coreFor(goal, { budgetReminder: status === 'budget_limited' }), { cwd: path.join(run, 'workspace') }));
}
add('state-stale', contexts.goalContextParts(coreFor(base, { checkpoint: 'stale-goal', denied: true }), { cwd: path.join(run, 'workspace') }));
add('state-unfocused', contexts.goalContextParts(coreFor(null), { cwd: path.join(run, 'workspace') }));
const waiting = {
  ...base, tokenBudget: 1000,
  scheduler: { phase: 'waiting', wait: { reason: '等待外部构建完成。', id: 'wait-1', deadline: new Date(Date.now() + 60000).toISOString(), nextCheckAt: Date.now() + 30000, remainingChecks: 2 } },
};
add('active-wait-budget', prompts.goalPrompt(waiting, { showContextUsage: true }));
const watch = new GoalWatch({ session: { goal: base }, goalService: { appendEvents() {} }, getCommands: () => undefined });
watch.lastActivityAt = Date.now() - 120000;
add('stalled', watch.checkStall({ cwd: path.join(run, 'workspace'), ui: { notify() {} } }));
add('auditor-prompt', auditor.buildGoalAuditorPrompt({ goal: base, detailedSummary: '已执行验证。', completionSummary: '执行者声称已完成。', warmContext: '已有的实际证据。', settings: {} }));
const resources = await childSystemPrompt();
async function childSystemPrompt() {
  const { resourceLoader } = await auditor.childSessionResources(path.join(run, 'workspace'), false);
  return resourceLoader.getSystemPrompt();
}
add('auditor-system', resources);
const oracleSource = await readFile(path.join(pkg, 'extensions/goal-oracle.ts'), 'utf8');
assert(oracleSource.includes('以只读方式排查阻塞') && oracleSource.includes('结构化建议'), 'Oracle 提示词未中文化');
assert(!oracleSource.includes('Never modify files') && !oracleSource.includes('Do not mark the goal'), 'Oracle 仍含易反转的英文边界');

const failures = [];
for (const { name, text } of texts) {
  const own = text.replace(/<(?:untrusted_objective|objective|verification_contract|goal_topic|executor_claim|warm_context)>[\s\S]*?<\/[a-z_]+>/g, '');
  for (const line of own.split('\n')) {
    const prose = line.replace(/```[\s\S]*?```/g, '').replace(/`[^`]*`/g, '').replace(/<[^>]+>/g, '')
      .replace(/^\[(?:PI GOAL|GOAL [A-Z][A-Z-]*|SISYPHUS STYLE|POST-COMPACTION RESYNC|TOKEN BUDGET REACHED|AUDITOR REJECTION)\b[^\]]*\]/, '').trim();
    if (/[A-Za-z]{2,}(?:[ ,:;-]+[A-Za-z]{2,}){3,}/.test(prose) && !/\p{Script=Han}/u.test(prose)) failures.push(`${name}: ${line}`);
    if (/不要|绝不|不得(?!不)|严禁|切勿|\bnever\b|do not|\bmust not\b|不覆盖|不再需要|尚未声明/i.test(prose)) failures.push(`${name}: 易反转表述 ${line}`);
  }
}
assert.equal(failures.length, 0, `goal 分支提示词检查失败：\n${failures.join('\n')}`);
await writeFile(path.join(run, 'texts.json'), JSON.stringify(texts, null, 2) + '\n');
console.log(`goal 的 ${texts.length} 个实际生成分支通过中文与正向表述检查`);
console.log(`测试证据：${run}`);
