# 上游提示词中文补丁

本目录维护 Pi 1.9.1（连同它的依赖 `@earendil-works/pi-codemode` 1.9.1）、Magic Context 0.49.132、
pi-goal-x 0.36.1 的精确版本补丁。
自然语言在原生模板、工具注册描述和参数说明处翻译，CLI bundle 与 SDK 文件同时覆盖；
不再在 `before_provider_request` 上逐词扫描整份系统提示词。

## 覆盖范围与边界

- Pi：默认系统提示词（含点名当前模型的 `<model>` 段）、技能/MCP 引导、内置工具的参数与输出结构说明、
  `<codemode>` 段与 codemode 工具说明、`api()` 的接口帮助（`pi-codemode` 包与 CLI bundle 里内联的那份副本）、
  压缩与分支摘要系统指令。文档入口指向 `/opt/helloworld/src-read-only/pi/packages/coding-agent/` 的固定版本参考检出。
- MC：主会话和子代理指导块、full/light、启停释放/记忆/智能笔记等分支，ctx_* 文案与参数，
  压缩/检索/笔记提醒、动态实体化占位，historian、dreamer 等后台系统指令及转录安全守卫。
  新版 `ctx_memory` 的 action/content/category/ids 均为必填，说明逐 action 给出完整填法。
- pi-goal-x：工具描述与准则、活动/暂停/阻塞/预算/失效检查点等目标状态、草稿、压缩恢复、
  停滞提醒、独立审计器和 Oracle 提示词。协议标记、状态枚举及验证输出标题保持原名；
  带插值的短片段按函数或类方法限定替换，每条都有命中断言。
- `request-compat.ts`：只保留按本轮输入注入中文可见思考要求，以及 Responses 的推理内容恢复。
  沿用既有 `PI_ZH_REASONING`、`PI_RESPONSES_REASONING_*` 开关；它不负责系统提示词翻译。
  快照仅在匹配模型上按当前模式裁剪字段保存，并在 `agent_end` / `session_shutdown` 释放。
  Pi 没有 `session_switch` 事件：新建、恢复、分叉会话时，旧会话的扩展先收到带原因的 `session_shutdown`。
- 默认不重复输出 `<tools>` 摘要节；`PI_ZH_TOOL_LIST=keep` 可恢复。结构化节名和 XML 标记不改名。
- 指令写清适用条件、正确动作与输出范围，避免否定词丢失后形成相反操作。
  执行状态按实际工具结果报告，未发起的调用标为待执行；edit 从 read 原文复制 oldText。
  codemode 的 command 用 String.raw 反引号模板书写，字面 `$` 用变量拼接且 shell 一侧用单引号；
  准则里的示例由 `offline-rpc.mjs` 在真实沙箱里原样执行。协议与用户原话保持原样。
- 后台任务提示词（`mc-background.json`、`historian.json`）只去掉了命令式否定，陈述式否定保留：
  它们是单次调用的短上下文，压缩压力远低于主会话。
- 工具名、参数键、枚举、固定哨兵、代码、路径、引用及上游要求的摘要输出标题保留原文。
  不自动翻译用户的 AGENTS.md、技能正文、第三方 MCP 服务的自定义描述或已有会话历史。
- 本轮没有实施内存读取/缓存算法补丁，没有测得生产内存节省比例。

## 生成和应用

生成只接受上述精确版本的**原版**包，需要独立安装的 acorn 8.15.0 与 Node ≥22.19。
四个包要能从同一个 `node_modules` 根解析（顶层，或 pnpm 的 `.pnpm/node_modules`）；goal-x 用完整的发布包，
因为补丁同时落到源码和预编译的 `dist/`。
包下载/依赖安装应在隔离目录进行，不把生产包当构建输入。生成前先回退旧补丁，或重新安装原版。

```sh
node build.mjs /absolute/path/node_modules /absolute/path/acorn/dist/acorn.mjs
node apply.mjs /absolute/path/node_modules --check
node apply.mjs /absolute/path/node_modules --apply
node apply.mjs /absolute/path/node_modules --reverse
```

`patches.json` 是可审核的精确修改清单，记录版本、每个目标的原版/修改后 SHA-256、修改位置和原文。
`--check` 不写文件。所有目标完成预检后才允许应用；同一补丁可重复应用；版本、哈希或片段不符直接失败。
每个文件以同目录临时文件加 rename 替换，避免原地改写 pnpm 硬链接存储。多个文件之间不构成事务，
**只能在隔离副本或停止 worker 后应用**；不要向正在运行的包目录打补丁。

全局 Pi 与 agent 的 npm 树通常分开安装，可只处理一个包。全局根下要处理两个：`pi-codemode` 是 Pi 的依赖，
顶层没有它的链接，实际在 `node_modules/.pnpm/node_modules` 下，`apply.mjs` 会自己去那里找。

```sh
node apply.mjs /global/node_modules --check @earendil-works/pi-coding-agent
node apply.mjs /global/node_modules --check @earendil-works/pi-codemode
node apply.mjs /global/node_modules --apply @earendil-works/pi-coding-agent
node apply.mjs /global/node_modules --apply @earendil-works/pi-codemode
```

`--reverse` 只还原本补丁覆盖的文件，遇到后来改动拒绝覆盖，不还原配置和数据库。

### 在已打补丁的安装上更新

`apply.mjs` 只认清单里的原版或修改后哈希。改了词条重新构建之后，线上文件处于**上一版**的修改后状态，
直接应用会被拒绝。更新步骤：停桥并确认没有 RPC worker → 用上一版清单 `--reverse` → 用新清单 `--apply`，
两步都覆盖清单里的全部包（全局根的 Pi 与 `pi-codemode`、agent 树的 MC 与 goal-x）。
升级上游版本时，先用旧清单把**旧版本**的文件回退成原版，再升级、再用新清单应用：新装的包是原版，只需 `--apply`。
所以每次发布都把 `patches.json` 与 `apply.mjs` 归档一份（本机在 `pi-work/deploy/l10n-manifests/`），
清单被重建覆盖后又没有归档，就只能退回原版。

全局 Pi 的实际目录由 pnpm 管理，升级后会换成新的哈希目录。从启动脚本解析，不要沿用旧路径：

```sh
root=$(dirname "$(readlink -f "$(command -v pi)")")
rel=$(sed -n 's/.*global\/v11\/\([0-9a-f]*\)\/node_modules\/@earendil-works\/pi-coding-agent\/dist\/bundle\/cli\.js.*/\1/p' "$(command -v pi)" | head -1)
G="$root/global/v11/$rel/node_modules"     # 传给 apply.mjs 的就是它
```

## 从旧汉化扩展迁移

先备份配置和扩展。停桥、确认无 RPC worker 后：

1. 原生补丁应用于 CLI 全局安装的 Pi，以及 agent npm 树中的 MC/goal 包。
   Pi 本体由宿主提供，agent npm 不再保存第二份 Pi 物理副本。
2. 禁用旧 `zh-system-prompt.ts`，安装本目录的 `request-compat.ts`；两者不能同时加载。
3. MC 的 `prompt_surface.guidance_override_path` 与 `tool_descriptions` 会覆盖原生译文，需移除旧覆盖。
   这是 CortexKit 共享配置，迁移前须检查其它宿主是否使用它；语言仍保持 `zh`。
4. 不再执行旧 `mc-zh-notices`：其补丁与新哈希基线重叠。若它已应用，先在副本中还原再预检。
5. 保持 `cacheWarming: "streaming"` 进行升级前后对照；这是原有策略，避免新版默认 idle 干扰测量。
6. 重启后校验包版本、补丁哈希和健康状态。回退要一起恢复旧配置、扩展和软件包。

本机部署路径、备份位置和具体发布时刻记录在仓库外的 `pi-work/deploy/DEPLOY.md`。

## 验证

```sh
node --test *.test.mjs
node check-branches.mjs /node_modules /path/acorn/dist/acorn.mjs
node check-background.mjs /node_modules /path/acorn/dist/acorn.mjs
node check-goal.mjs /node_modules /evidence-parent
node check-payload.mjs /path/to/local-captured-payload.json
# 仅回环网络，脚本生成独立 HOME/XDG/agent；最后打印证据目录
unshare -Urn sh -c 'ip link set lo up && exec node offline-rpc.mjs /node_modules /evidence-parent openai-responses'
# 把准则里的 codemode 示例原样发给真实沙箱，断言它产出 fixture 与原样的 ${HOME}
OFFLINE_CODEMODE_EXAMPLE=guideline unshare -Urn sh -c '…同上…'
# <codemode> 段与 api() 帮助：示例扩展包注册仅脚本可调与延迟加载的工具，脚本逐项查询接口并断言输出为中文
OFFLINE_EXTRA_PACKAGES=$PWD/fixtures/codemode-tools.mjs OFFLINE_CODEMODE_EXAMPLE=api unshare -Urn sh -c '…同上…'
# 回滚演练：把新版本写出的会话放回会话目录，交给旧版本的 Pi 与 agent 树续跑一轮
# offline-session.mjs 核对会话 ID、本轮提问接在原叶节点之后、首个请求带着原分支的历史用户消息
OFFLINE_SESSION_FILE=/path/to/session.jsonl \
OFFLINE_PACKAGES_DIR=/old/agent/npm/node_modules OFFLINE_SEED_NPM=/old/agent/npm \
unshare -Urn sh -c '…offline-rpc.mjs <旧版本的全局 node_modules> …'
# 复核生产布局：Pi 与插件分属两个目录，并带上本地扩展包
OFFLINE_PACKAGES_DIR=/home/cepvor/.pi/agent/npm/node_modules \
OFFLINE_EXTRA_PACKAGES=/opt/helloworld/pi-work/pdf-rag-pi \
unshare -Urn sh -c '…offline-rpc.mjs <全局 node_modules> …'
# managed npm: 包从暂存 npm 树复制到独立 agent；版本钉与实际安装必须一致
OFFLINE_GOAL_EXAMPLE=1 OFFLINE_MANAGED_PACKAGES=1 \
OFFLINE_PACKAGES_DIR=/staged/agent/npm/node_modules OFFLINE_SEED_NPM=/staged/agent/npm \
unshare -Urn sh -c '…offline-rpc.mjs <全局 node_modules> …'
# 用生产 MC 配置的副本验证新版配置加载；独立模型清单中仍只有本地模拟端点
OFFLINE_MC_CONFIG=/home/cepvor/.config/cortexkit/magic-context.jsonc \
unshare -Urn sh -c '…offline-rpc.mjs <全局 node_modules> …'
```

`style.test.mjs` 约束两件事：词条里没有命令式否定；主会话词条里没有「而不是」「不会……」这类
丢了否定词就反转的陈述。引用示例、代码块和 `PROHIBITION` 枚举不计入。
`check-payload` 检查**实际装配出的载荷**（系统提示词、插件维护的动态 user/custom 块与工具声明）：
中文覆盖、已核对的用法和行为说明、文档路径，以及上述两类表述是否残留。Codemode 固定返回类型后缀与主描述分开检查；
协议结构标记不参与语言判断。它是哨兵而不是完备分类器，混合语言句仍需人工审阅。
`<codemode>` 段只在存在仅脚本可调、延迟加载或隐藏的工具时出现，所以要用示例扩展包触发；`api()` 的帮助只出现在
沙箱输出里，由离线脚本直接断言。`OFFLINE_SESSION_FILE` 把会话放回本次运行的会话目录并按会话 id 打开：
放在目录外的文件会被 Pi 挪进会话目录并另起会话，历史进不了上下文。回退演练使用上一步离线运行生成的短会话，
检查会话 ID、本轮提问到原叶节点的父链，以及首个请求中先后出现的历史提问和本轮提问。

`check-goal` 在 `node_modules` 外的临时副本中直接执行目标状态、草稿、压缩恢复、审计器等纯函数，
同时检查实际生成文本；Oracle 的非导出函数用补丁后源码哨兵核对。这些检查不会创建模型会话。

`check-payload` 之前的那段（分支与后台常量）执行提取出的纯字符串拼接，不启动 MC 数据库或后台任务。
包应用/回退测试验证幂等、版本拒绝、漂移时全量预检和逐字节还原。

真实请求装配必须在 `unshare -Urn` 中只启用回环接口，用没有生产凭据的独立 HOME/XDG/agent，
连接返回固定 SSE 的本地模拟端点。**禁止为了验证而请求真实模型**，包括 MC 后台任务。
本轮已验证 Chat Completions、Anthropic Messages、Responses 的请求装配和固定响应回合；
没有验证真实模型的中文输出质量或后台任务的语义效果。

## 维护

升级时重新读取上游模板，用相同离线测试比对，不能改掉版本/哈希检查强行套补丁。
`mc-guidance.json` 等按模板 quasi 分段，构建器严格检查插值数量，保留表达式原样。
`surface_condition:` 和简版的相应分隔符被上游用于删掉未启用说明，不能随意改标点。
按结构定位的改动都在 `build.mjs` 里，数量变化会让构建失败：文档入口的三个函数（SDK 与 CLI 各一份）、
tool_search 说明的尾段、codemode 说明与 model 段的收尾句点（`TEMPLATE_TAILS`）、MCP 服务器清单的省略行、
`BASE_INTRO*` 片段间的空格。goal-x 的函数/方法限定片段位于 `goal-scoped.json`，
每条都必须命中；`get_goal` 两个缺失的参数说明由 `GOAL_ADDITIONS` 做精确源码插入。`withoutSmartNoteGuidance` 里有一段形状相同的模板，
它是裁剪用的搜索串，不属于提示词，改之前先看清所在函数。
Pi 的 CLI bundle 按内容哈希分 chunk，`build.mjs` 的 `PI_FILES` 列出承载提示词的 chunk；
词条命中了清单之外的 bundle 文件，构建失败。`codemode.json` 只用于 `pi-codemode` 和 CLI bundle 里内联的那份副本：
其中的短片段（如 ` in `）在别的包里另有含义。
goal-x 0.36 起发布包带预编译的 `dist/`，运行时优先加载它。dist 一侧按包内 source map 把字面量对回源码：
普通字面量按生成位置，模板分段按「整个模板 + 分段序号」；源码里译过的字面量在 dist 里都必须有对应，对不上就构建失败。
内置工具（`dist/core/tools/`）的 `description` 补丁后须含中文：输出结构的说明只经 `api()` 展示给模型，载荷检查看不到。
写进准则的代码示例要实际执行：第一版字面 `$` 的示例看起来正确，放进沙箱才发现在 shell 双引号里
被 bash 展开成了空串。
新工具/新分支需补译文和实际载荷测试；静态搜索不到旧文案不等于全覆盖。

补丁源文本来自各自固定版本的上游包，应继续遵循包内 LICENSE。补丁不包含模型密钥、用户会话或数据库。
