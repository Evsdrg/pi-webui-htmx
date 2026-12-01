// 桥内工具集扩展：工具激活与 shell 命令的超时兜底。
//
// 一、把 Pi 当前注册的**全部**工具设为激活。
// 为什么需要它：Pi 默认只激活 read/bash/edit/write；grep/find/ls 虽已注册
// 但默认关闭。桥希望模型拿到全部工具（含 grep/find/ls 与已装插件注册的工具），
// 而不使用 `--tools` 白名单——那条路会**连带禁用扩展工具**（magic-context 的
// ctx_*、pi-goal-x 的 goal 工具会一起消失），`--exclude-tools` 也无法“额外启用”。
// 做法：会话启动时用 pi.getAllTools() 取全部已注册工具名，setActiveTools() 一次性激活。
// 插件工具可能在 session_start 之后才注册，因此下一个宏任务再校正一次，
// 并在 before_agent_start 再对齐一次（每轮开始前）。
//
// 二、shell 命令默认超时。
// Pi 的 bash/powershell 只在模型显式传 timeout 时才计时（参数说明原文是
// "no default timeout"），而模型几乎从不传；一条挂起的命令会让会话永久停在
// 工具执行里，只能手动中止。这里在 tool_call 上给缺省的调用补一个上限
// （codemode 脚本发出的嵌套调用同样经过 tool_call），并在提示词规则里告诉模型
// 这个默认值、要求预计更久的命令自己传 timeout。超时后 Pi 会杀掉整个进程组，
// 模型收到 "Command timed out after 300 seconds"。
const isTool = (tool) => tool && typeof tool.name === "string";

const DEFAULT_TIMEOUT_SECONDS = 300;
const SHELL_TOOLS = ["bash", "powershell"];
// 模型说明、代码与错误文本里的引用保持原文；这里描述的都是可直接执行的动作。
// 否定词在被压缩的上下文里丢失会把指令反转，因此每句先写适用条件和正确动作。
const TIMEOUT_GUIDELINE =
  `bash/powershell 的 timeout 默认 ${DEFAULT_TIMEOUT_SECONDS} 秒（本环境已为未指定的命令自动补上）。` +
  `预计会超过 ${DEFAULT_TIMEOUT_SECONDS} 秒的命令（完整构建、全量测试、依赖安装、大文件下载等）` +
  "必须显式传更大的 timeout（单位秒）；服务、watch 等常驻进程用 nohup … & 放到后台运行。";

// bash 每次从会话 cwd 启动。需要其它目录时，只在该次命令里切换。
const CWD_GUIDELINE =
  "bash 每次从会话当前工作目录启动，直接写目标命令。" +
  "目标目录不同，使用 `cd <目标目录> && …`；每次调用是独立 shell。";

// 会话里已出现过「脚本写完后直接收尾，却称客户端拒绝」的误报；当时没有发起该调用。
// 这条属于所有工具，而不只 codemode。状态与下一步都由实际调用和结果确定。
const EXECUTION_GUIDELINE =
  "报告执行状态时，以该调用实际返回的结果为准。还有待完成的操作，就继续调用对应工具；" +
  "尚未发起的调用标为“待执行”，并写出下一步。外部拒绝的判定以对应的明确失败结果为依据，" +
  "失败时保留工具名和原始错误。";

// oldText 必须来自文件当前内容，不从已有 diff 或估计的缩进重建。
const EDIT_GUIDELINE =
  "oldText 从 read 返回的文件原文中逐字复制，包含缩进和换行；片段以在当前文件中唯一为准。" +
  "出现多处时扩大上下文范围；同一文件的多处改动合并到一次 edit，oldText 区域两两分离。";

// 两个示例由 offline-rpc.mjs（OFFLINE_CODEMODE_EXAMPLE=guideline）在真实沙箱里原样执行。
// 「示例：」之后固定是六行代码。字面 `$` 的那条在 shell 一侧用单引号：双引号里的
// ${VAR} 会被 bash 当成空变量展开，实测得到 "dpkg-query: error in show format: may not be empty string"。
const CODEMODE_GUIDELINE = [
  "bash 的 command 用 String.raw 的反引号模板书写：换行、单引号、双引号和反斜杠都原样保留。",
  "命令里需要字面 `$` 时（如 `${VAR}`、`$(cmd)`），用字符串变量提供再拼接，shell 一侧用单引号。",
  "示例：",
  "const command = String.raw`python3 - <<'PY'",
  'print("fixture")',
  "PY`;",
  "text(await tools.bash({ command, timeout: 300 }));",
  'const dollar = "$";',
  "text(await tools.bash({ command: String.raw`printf '%s\\n' '${dollar}{HOME}'` }));",
  "Promise.allSettled 的结果逐项读取 status、value 或 reason。",
].join("\n");

const TOOL_GUIDELINES = { edit: EDIT_GUIDELINE, codemode: CODEMODE_GUIDELINE };

export default function bridgeToolset(pi) {
  const apply = () => {
    try {
      const names = pi.getAllTools().filter(isTool).map((tool) => tool.name);
      if (names.length) pi.setActiveTools(names);
    } catch {
      /* 工具注册表尚未就绪等情况：留给下一次钩子重试 */
    }
  };

  pi.on("session_start", () => {
    apply();
    setImmediate(apply);
  });

  pi.on("before_agent_start", (event) => {
    apply();
    const options = event?.systemPromptOptions;
    if (!options || typeof options !== "object") return;
    const guidelines = (options.toolGuidelines ??= {});
    for (const name of SHELL_TOOLS) {
      const rules = (guidelines[name] ??= []);
      if (!rules.includes(TIMEOUT_GUIDELINE)) rules.push(TIMEOUT_GUIDELINE);
    }
    // cd 那条只挂在 bash 下：powershell 里是 Set-Location，措辞不同，
    // 硬套过去会让模型按 bash 的语义写 PowerShell。
    const bashRules = (guidelines.bash ??= []);
    if (!bashRules.includes(CWD_GUIDELINE)) bashRules.push(CWD_GUIDELINE);
    for (const [name, rule] of Object.entries(TOOL_GUIDELINES)) {
      const rules = (guidelines[name] ??= []);
      if (!rules.includes(rule)) rules.push(rule);
    }
    const promptRules = (options.promptGuidelines ??= []);
    if (!promptRules.includes(EXECUTION_GUIDELINE)) promptRules.push(EXECUTION_GUIDELINE);
  });

  // tool_call 处理器抛错会让 Pi 拦下这次调用，所以只在输入形态确定时改写。
  // null 与缺省同义：Pi 会把 null 当作非法超时直接报错。
  pi.on("tool_call", (event) => {
    if (!SHELL_TOOLS.includes(event?.toolName)) return;
    const input = event.input;
    if (!input || typeof input !== "object" || Array.isArray(input)) return;
    if (input.timeout == null) input.timeout = DEFAULT_TIMEOUT_SECONDS;
  });
}
