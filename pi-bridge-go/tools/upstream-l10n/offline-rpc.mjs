// 只在独立网络命名空间中运行；本地 HTTP 端点返回固定内容，不调用模型。
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { writeFile, readFile, mkdir, mkdtemp, cp } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { assertRestoredSession } from './offline-session.mjs';

const [runtimeArg, rootArg, api = 'openai-responses'] = process.argv.slice(2);
assert(runtimeArg, '用法：node offline-rpc.mjs <node_modules> [证据父目录] [API]');
const runtime = path.resolve(runtimeArg);
const root = path.resolve(rootArg ?? tmpdir());
assert(['openai-responses', 'openai-completions', 'anthropic-messages'].includes(api));
const interfaces = (await import('node:os')).networkInterfaces();
assert(Object.values(interfaces).flat().every(address => address.internal), '必须在仅有回环接口的网络命名空间中运行');
const run = await mkdtemp(path.join(root, 'pi-offline-'));
for (const sub of ['agent', 'home', 'config/cortexkit', 'data', 'cache', 'workspace']) await mkdir(path.join(run, sub), { recursive: true });
if (process.env.OFFLINE_SEED_WORKSPACE) await cp(process.env.OFFLINE_SEED_WORKSPACE, path.join(run, 'workspace'), { recursive: true });
const requests = [];
// 可选：模拟模型原样发出一段 codemode 脚本，用来验证准则里的示例能在真实沙箱中运行。
// 取 guideline 时直接读桥内准则的「示例：」后六行，保证被验证的就是模型看到的那段。
// 取 api 时查询接口、命名空间与工具文档，验证 pi-codemode 的 api() 帮助已中文化；
// 这段帮助只出现在沙箱输出里，要配合 OFFLINE_EXTRA_PACKAGES=fixtures/codemode-tools.mjs。
let exampleCode = process.env.OFFLINE_CODEMODE_EXAMPLE ?? '';
if (exampleCode === 'api') {
  exampleCode = [
    'text(await api("nope_xyz"));',
    'text(await api({ namespace: "missing_ns" }));',
    'text(await api({ query: "fixture", namespace: "missing_search_ns" }));',
    'text(await api({ query: "fixture" }));',
    'text(await api("fixture_ns"));',
    'text(await api("bash"));',
    'try { await searchTools(42); } catch (error) { text(String(error)); }',
  ].join('\n');
}
if (exampleCode === 'guideline') {
  const mod = (await import(pathToFileURL(fileURLToPath(new URL('../../internal/runtime/tools-ext.mjs', import.meta.url))).href)).default;
  const handlers = {};
  mod({ on: (name, fn) => (handlers[name] = [...(handlers[name] ?? []), fn]) });
  const options = { toolGuidelines: {} };
  await handlers.before_agent_start[0]({ systemPromptOptions: options }, {});
  const lines = options.toolGuidelines.codemode[0].split('\n');
  const start = lines.findIndex(line => line === '示例：');
  assert(start >= 0, 'codemode 准则缺少「示例：」标记行');
  exampleCode = lines.slice(start + 1, start + 7).join('\n');
}
const server = createServer(async (req, res) => {
  try {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const payload = JSON.parse(Buffer.concat(chunks).toString());
    requests.push({ url: req.url, payload });
    await writeFile(path.join(run, `request-${requests.length}.json`), JSON.stringify(payload, null, 2));
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const event = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
    if (api === 'anthropic-messages') {
      event('message_start', { type: 'message_start', message: { id: 'offline', type: 'message', role: 'assistant', model: 'offline-fixture', content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 0 } } });
      event('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
      event('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '§2§ 本地固定响应。' } });
      event('content_block_stop', { type: 'content_block_stop', index: 0 });
      event('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } });
      event('message_stop', { type: 'message_stop' });
    } else if (api === 'openai-responses' && process.env.OFFLINE_GOAL_EXAMPLE === '1' && requests.length === 1) {
      const call = { id: 'fc_goal', type: 'function_call', call_id: 'call_goal', name: 'create_goal', arguments: '', status: 'in_progress' };
      const args = JSON.stringify({ objective: '验证活动目标提示词、缓存保留条目与历史分页。' });
      event('response.created', { type: 'response.created', response: { id: 'resp_goal', status: 'in_progress', output: [] } });
      event('response.output_item.added', { type: 'response.output_item.added', output_index: 0, item: call });
      event('response.function_call_arguments.delta', { type: 'response.function_call_arguments.delta', output_index: 0, item_id: call.id, delta: args });
      call.status = 'completed'; call.arguments = args;
      event('response.output_item.done', { type: 'response.output_item.done', output_index: 0, item: call });
      event('response.completed', { type: 'response.completed', response: { id: 'resp_goal', status: 'completed', output: [call], usage: { input_tokens: 10, output_tokens: 30, total_tokens: 40, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } } });
    } else if (api === 'openai-responses' && exampleCode && requests.length === 1) {
      const call = { id: 'fc_offline', type: 'function_call', call_id: 'call_example', name: 'codemode', arguments: '', status: 'in_progress' };
      event('response.created', { type: 'response.created', response: { id: 'resp_offline', status: 'in_progress', output: [] } });
      event('response.output_item.added', { type: 'response.output_item.added', output_index: 0, item: call });
      event('response.function_call_arguments.delta', { type: 'response.function_call_arguments.delta', output_index: 0, item_id: call.id, delta: JSON.stringify({ code: exampleCode }) });
      call.status = 'completed'; call.arguments = JSON.stringify({ code: exampleCode });
      event('response.output_item.done', { type: 'response.output_item.done', output_index: 0, item: call });
      event('response.completed', { type: 'response.completed', response: { id: 'resp_offline', status: 'completed', output: [call], usage: { input_tokens: 10, output_tokens: 60, total_tokens: 70, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } } });
    } else if (api === 'openai-responses') {
      const item = { id: 'msg_offline', type: 'message', role: 'assistant', status: 'in_progress', content: [] };
      event('response.created', { type: 'response.created', response: { id: 'resp_offline', status: 'in_progress', output: [] } });
      event('response.output_item.added', { type: 'response.output_item.added', output_index: 0, item });
      event('response.content_part.added', { type: 'response.content_part.added', output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } });
      event('response.output_text.delta', { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: '§2§ 本地固定响应。' });
      item.status = 'completed'; item.content = [{ type: 'output_text', text: '§2§ 本地固定响应。', annotations: [] }];
      event('response.output_item.done', { type: 'response.output_item.done', output_index: 0, item });
      event('response.completed', { type: 'response.completed', response: { id: 'resp_offline', status: 'completed', output: [item], usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } } });
    } else {
      const chunk = { id: 'offline', object: 'chat.completion.chunk', created: 1, model: 'offline-fixture', choices: [{ index: 0, delta: { role: 'assistant', content: '§2§ 本地固定响应。' }, finish_reason: null }] };
      res.write(`data: ${JSON.stringify(chunk)}\n\n`);
      chunk.choices = [{ index: 0, delta: {}, finish_reason: 'stop' }];
      res.write(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
    }
    res.end();
  } catch (error) { res.writeHead(500); res.end(String(error)); }
});
server.listen(0, '127.0.0.1'); await once(server, 'listening');
const port = server.address().port;
// 可选：Pi 与插件分属不同目录时（生产布局），以及需要一并装配的本地扩展包。
const packagesRoot = path.resolve(process.env.OFFLINE_PACKAGES_DIR ?? runtime);
if (process.env.OFFLINE_SEED_NPM) await cp(process.env.OFFLINE_SEED_NPM, path.join(run, 'agent/npm'), { recursive: true });
const managedVersion = async name => JSON.parse(await readFile(path.join(packagesRoot, name, 'package.json'), 'utf8')).version;
const packages = process.env.OFFLINE_MANAGED_PACKAGES === '1'
  ? await Promise.all(['@cortexkit/pi-magic-context', 'pi-goal-x'].map(async name => `npm:${name}@${await managedVersion(name)}`))
  : [path.join(packagesRoot, '@cortexkit/pi-magic-context'), path.join(packagesRoot, 'pi-goal-x')];
packages.push(...(process.env.OFFLINE_EXTRA_PACKAGES ?? '').split(',').filter(Boolean).map(item => path.resolve(item)));
await writeFile(path.join(run, 'agent/settings.json'), JSON.stringify({ packages, cacheWarming: 'streaming', compaction: { enabled: false }, retry: { enabled: false }, defaultProvider: 'offline', defaultModel: 'offline-fixture' }));
await writeFile(path.join(run, 'agent/models.json'), JSON.stringify({ providers: { offline: { baseUrl: `http://127.0.0.1:${port}/v1`, api, apiKey: 'not-a-real-key', models: [{ id: 'offline-fixture', name: '离线固定响应', reasoning: false, input: ['text'], contextWindow: 200000, maxTokens: 1000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }] } } }));
const config = { language: 'zh', historian: { disable: true }, dreamer: { disable: true }, todowrite: { enabled: true }, embedding: { provider: 'local', disable: true } };
const configPath = process.env.OFFLINE_MC_CONFIG;
await writeFile(path.join(run, 'config/cortexkit/magic-context.jsonc'), configPath ? await readFile(configPath, 'utf8') : JSON.stringify(config));
const args = [path.join(runtime, '@earendil-works/pi-coding-agent/dist/bundle/cli.js'), '--mode', 'rpc', '--provider', 'offline', '--model', 'offline-fixture', '--thinking', 'off', '-e', fileURLToPath(new URL('../../internal/runtime/tools-ext.mjs', import.meta.url))];
let saved;
if (process.env.OFFLINE_SESSION_FILE) {
  const lines = (await readFile(process.env.OFFLINE_SESSION_FILE, 'utf8')).trimEnd().split('\n');
  const header = JSON.parse(lines[0]);
  assert(header.type === 'session' && header.id && lines.length > 1, '回退演练需要带历史的 Pi 会话');
  saved = { sessionId: header.id, leafId: JSON.parse(lines.at(-1)).id };
  assert(saved.leafId, '原会话末条缺少 ID');
  header.cwd = path.join(run, 'workspace');
  lines[0] = JSON.stringify(header);
  // 放回本次运行工作目录对应的会话目录，再按会话 id 打开（与 Pi 的默认目录规则一致）。
  // 目录外的文件会被 Pi 挪进会话目录并另起会话，历史进不了上下文；按目录内的文件恢复，
  // 才能验证旧版本读得懂新版本写出的会话。
  const directory = `--${header.cwd.replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`;
  const restored = path.join(run, 'agent/sessions', directory, path.basename(process.env.OFFLINE_SESSION_FILE));
  await mkdir(path.dirname(restored), { recursive: true });
  await writeFile(restored, lines.join('\n') + '\n');
  args.push('--session', header.id);
}
args.push('-e', fileURLToPath(new URL('./request-compat.ts', import.meta.url)));
const env = { PATH: process.env.PATH, HOME: path.join(run, 'home'), PI_CODING_AGENT_DIR: path.join(run, 'agent'), XDG_CONFIG_HOME: path.join(run, 'config'), XDG_DATA_HOME: path.join(run, 'data'), XDG_CACHE_HOME: path.join(run, 'cache'), PI_OFFLINE: '1', PI_SKIP_VERSION_CHECK: '1', LANG: 'C.UTF-8' };
const child = spawn(process.execPath, args, { cwd: path.join(run, 'workspace'), env, stdio: ['pipe', 'pipe', 'pipe'] });
let stdout = '', stderr = '', buffer = '';
const frames = [], pending = new Map();
child.stderr.on('data', d => { stderr += d; });
child.stdout.on('data', d => {
  stdout += d; buffer += d;
  while (buffer.includes('\n')) {
    const at = buffer.indexOf('\n'); const line = buffer.slice(0, at); buffer = buffer.slice(at + 1);
    try { const frame = JSON.parse(line); frames.push(frame); if (frame.type === 'response' && pending.has(frame.id)) { pending.get(frame.id)(frame); pending.delete(frame.id); } } catch {}
  }
});
let seq = 0;
function command(type, fields = {}) { return new Promise((resolve, reject) => {
  const id = `offline-${++seq}`;
  const timer = setTimeout(() => { pending.delete(id); reject(Error(`RPC 超时：${type}`)); }, 20000);
  pending.set(id, result => { clearTimeout(timer); result.success ? resolve(result) : reject(Error(JSON.stringify(result))); });
  child.stdin.write(JSON.stringify({ id, type, ...fields }) + '\n');
}); }
try {
  const state = await command('get_state');
  const commands = await command('get_commands');
  assert(JSON.stringify(commands).includes('ctx-'), 'MC 命令未注册');
  const prompt = `[${path.basename(run)}] 这是隔离测试，只回复一句中文，不要调用工具。`;
  await command('prompt', { message: prompt });
  const deadline = Date.now() + 25000;
  while (!frames.some(f => f.type === 'agent_end') && Date.now() < deadline) await new Promise(r => setTimeout(r, 100));
  assert(frames.some(f => f.type === 'agent_end'), '没有 agent_end');
  if (process.env.OFFLINE_GOAL_EXAMPLE === '1') {
    const ended = frames.filter(f => f.type === 'agent_end').length;
    const targetRequests = requests.length + 1;
    const secondDeadline = Date.now() + 25000;
    while (requests.length < targetRequests && Date.now() < secondDeadline) await new Promise(r => setTimeout(r, 100));
    assert(requests.length >= targetRequests, '活动目标没有自动产生第二次请求');
    while (frames.filter(f => f.type === 'agent_end').length < ended + 1 && Date.now() < secondDeadline) await new Promise(r => setTimeout(r, 100));
    assert(frames.filter(f => f.type === 'agent_end').length >= ended + 1, '活动目标的第二次回合没有 agent_end');
    const goalWire = JSON.stringify(requests[1].payload);
    assert(goalWire.includes('[PI GOAL ACTIVE') && goalWire.includes('用户提供的数据'), '活动目标策略块缺失或未中文化');
  }
  assert(requests.length > 0, '模拟端点未收到载荷');
  if (exampleCode) {
    const outputs = requests.flatMap(item => (item.payload.input ?? []).filter(part => part.type === 'function_call_output').map(part => String(part.output)));
    if (process.env.OFFLINE_CODEMODE_EXAMPLE === 'api') {
      // 分别核对普通名称、指定命名空间、限定命名空间的搜索和有效搜索。
      const help = outputs.join('\n');
      for (const token of ['没有名为', '没有匹配项', '找不到命名空间 "missing_ns"', '找不到命名空间 "missing_search_ns"',
        '最佳匹配："fixture"', 'tools.fixture_script_only(', 'tools.fixture_deferred(', '示例命名空间的使用说明',
        '合并的 stdout 与 stderr', '保存失败的原因', 'searchTools() 需要字符串查询词']) {
        assert(help.includes(token), `api() 帮助缺少译文：${token}\n${help.slice(0, 600)}`);
      }
      console.log('api() 的报错、搜索、命名空间说明与工具文档均为中文');
    } else {
      assert(outputs.some(output => output.includes('fixture')), `准则示例未在真实沙箱中产出预期输出：${outputs.join('\n').slice(0, 600)}`);
      assert(outputs.some(output => output.includes('${HOME}')), `字面 $ 示例未得到原样的 \${HOME}：${outputs.filter(output => !output.includes('fixture')).join('\n').slice(0, 300)}`);
      console.log('codemode 准则示例已在真实沙箱中执行');
    }
  }
  const reply = frames.findLast(frame => frame.type === 'message_end' && frame.message?.role === 'assistant')?.message;
  assert.equal(reply?.stopReason, 'stop', `固定响应未正常完成：${JSON.stringify(reply)}`);
  assert(reply.content.some(part => part.type === 'text' && part.text.includes('本地固定响应')), '缺少固定响应正文');
  const text = JSON.stringify(requests[0].payload);
  assert(text.includes('magic_context') || text.includes('Magic Context'), 'MC 指导块未进入实际载荷');
  assert(text.includes('ctx_reduce') && text.includes('todowrite'), '插件工具未声明');
  const entries = await command('get_entries');
  if (saved) assertRestoredSession(saved, state.data.sessionId, entries.data, requests[0].payload, prompt);
  if (process.env.OFFLINE_GOAL_EXAMPLE === '1') assert(JSON.stringify(entries).includes('pi-goal-live-tails'), '活动目标的缓存保留条目未写入会话');
  await writeFile(path.join(run, 'entries.json'), JSON.stringify(entries));
  console.log(JSON.stringify({ run, api, requests: requests.length, commands: commands.data?.commands?.length, piState: !!state.data, completed: true }));
} finally {
  child.stdin.end();
  const timer = setTimeout(() => child.kill('SIGKILL'), 4000);
  if (child.exitCode === null && child.signalCode === null) await once(child, 'exit').catch(() => {}); clearTimeout(timer);
  server.closeAllConnections(); server.close();
  await writeFile(path.join(run, 'stdout.jsonl'), stdout); await writeFile(path.join(run, 'stderr.log'), stderr);
  console.log(`测试证据：${run}`);
}
