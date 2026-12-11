# AGENTS.md

## 项目背景

本仓库是**自托管的 Pi 工作台**：一个 Go 桥 + 一个 HTMX 前端，浏览器通过桥驱动
本机的 `pi --mode rpc` 子进程。仓库由两个原独立仓合并而来（历史完整保留），
两个目录并排：

| 目录 | 内容 |
|---|---|
| `pi-bridge-go/` | Go 桥：HTTP/WS 接入、worker 生命周期、会话索引、工作区、终端、relay/隧道 |
| `pi-webui-htmx/` | HTMX 前端与 UI 包：Go 模板、TypeScript 交互增强、三表 CSS |

改动可能同时落在两边（例如新增片段端点要改桥的渲染函数 + 模板 + hx 属性和契约测试）。

## 固定环境

- Go 1.27.1（`go.mod`）；Node ≥ 20.19，pnpm 11.22（`packageManager` 锁定）
- Pi：`pi --mode rpc`，开发基准 1.9.1（协议 v1；2026-12-11 由 1.7.0 升级）。
  本机 MC 基准 0.49.132，pi-goal-x 基准 0.36.1；升级前后用断网、回环固定响应验证 RPC 与提示词。
  系统提示词汉化补丁位于 `pi-bridge-go/tools/upstream-l10n/`，覆盖 Pi、`pi-codemode`、MC、goal
  四个包，不修改协议标记；
  agent 的 npm 树只装 MC/goal 等插件，Pi 本体由全局宿主提供，避免重复类与初始化。
  本机 `cacheWarming` 显式保持 `streaming`，避免新版默认 idle 改变内存对照。
- 本机生产：以 systemd 服务运行，绑在私有组网（EasyTier）地址上，浏览器经组网
  **直连 http**（2026-10-15 由「caddy 网关反代终止 TLS」改为本地直连，网关已停用；
  具体地址属部署细节，不写进仓库）。因此访问是**非安全上下文**——`crypto.randomUUID`、
  `navigator.clipboard` 均不存在，前端一律走 `src/lib/` 的探测封装，且不得在模块顶层
  调用它们。`--public-origin` 必须写成实际访问来源（http 来源 → Cookie 不带 `Secure`）
- 产物放在仓库外，不以任何形式提交
- 改前端产物后**必须重启桥**（桥在启动时快照 manifest 与入口资源名，刷新页面无效）

## 硬约束

**构建与服务分离**：`pnpm build` 会清空 `dist/`。因此**只在检出里构建，绝不构建
被服务的目录**——桥的 `--ui-dir` 指向仓库外的已发布副本，构建产物经发布流程原子
落盘（新资源先写、清单最后替换、旧哈希资源保留，最后重启）。在检出里构建不会
动到线上；反过来，任何直接写部署目录的构建都会删掉正在被引用的资源、造成白屏
（2026-10-11 实际发生过）。发布入口是 `pi-work/deploy/publish-ui.sh`（构建→校验→
原子发布→重启，含 `--bundle` 供无 node 的部署机使用与 `rollback`）。

**数据权威**：Pi 的 JSONL 是会话正文、工具结果与分支的唯一权威。桥持久化只允许：
配对设备、允许根、桥设置、可重建的本地索引；SQLite 只用于桥元数据，**绝不作为
Pi 会话的第二份副本**。Magic Context 的 `context.db` 只读打开（`mode=ro`）。

**安全边界**：网页不能新增或修改 `!command` 形式的凭据表达式；模型密钥只留在桥
所在机器。桥不是沙箱——Pi 及其扩展以用户身份运行，工作区检查不是 OS 隔离。
反代注入上游凭据时，网关认证必须覆盖全部路径（被排除的路径会连带拿到注入凭据）。

**上传是唯一的写入口**：`POST /ui/files/upload` 永不覆盖（目标存在即 409）、目标
父目录须在工作区根内且已存在、并拒绝受保护目录（桥可执行文件所在目录、UI 发布
目录、状态目录、agent 目录，由 `main.go` 的 `protectWritable` 按运行时事实声明）。
这三条不是可调参数——放宽任何一条，「网页能写文件」就变成「网页能接管服务」。
体积上限与 `files.read` 同源（默认 4 MiB），超限时不留半截文件；经隧道另受 relay
的 4 MiB 请求体上限约束，分片上传属未立项。

「固定目标」模式（`base`+`sessionId`，落点 `<base>/piwebui/<会话id>/`）会写到
工作区根外，因此 `base` 只能取 `--upload-base` 白名单里的目录；网页不能指定任意
绝对路径，否则等于「能写全盘」。会话 id 拼进路径前按单段安全成分校验。

写路径的实现纪律（复审踩过的两个坑，改动前务必读）：**全程 `os.Root`**——对 base
做一次 `EvalSymlinks` 不等于后续拼接安全，中间层符号链接会一路跟到根外；且
`os.Root` 允许跟随**指向根内**的相对链接，因此受保护判定必须在建目录之后用
`EvalSymlinks` 的真实路径**再判一次**，不能只比对拼出来的字符串。缓存的根句柄
绑定的是打开时那个 inode，取用前须用 `os.SameFile` 与当前路径比对，否则根目录
被重建后写入会落进已消失的旧目录。三种目标模式互斥，并存一律 400，不按优先级猜。

**跨目录改动**：两侧分别提交并同时通过才算完成；`PI_WEBUI_DIR=../pi-webui-htmx
go test -race ./...` 覆盖跨目录契约，缺 UI 直接失败。

**中文规范**：注释、日志、错误消息、文档用中文；标识符与协议字段保持英文。
改任何中文文案前先查术语表 `pi-work/research-prompt/MC-zh-glossary.md`（唯一术语来源）。

**前端预算**：首屏自有代码 40 KiB / 总计 50 KiB（gzip），由 `pnpm check` 强制；
KaTeX、Mermaid、xterm 必须按需动态导入。

## 常用命令

```bash
# 桥
cd pi-bridge-go
gofmt -l . ; go vet ./... ; staticcheck ./...     # 必须全干净
go test -race -count=1 ./...                      # 19 个包
PI_WEBUI_DIR=../pi-webui-htmx go test -race ./... # 含跨目录契约

# 前端
cd pi-webui-htmx
pnpm test && pnpm typecheck && pnpm build && pnpm check
```

开发循环见 [pi-webui-htmx/docs/DEVELOPMENT.md](pi-webui-htmx/docs/DEVELOPMENT.md)
与 [pi-bridge-go/docs/DEVELOPMENT.md](pi-bridge-go/docs/DEVELOPMENT.md)。

## 工作方式

- 改动前先写**准确反例**（红），再改实现；完成后跑全量验证（上面两条命令）。
- 涉及订阅、游标、快照语义时，同时验证补发顺序（先补发、后确认）与迟到响应的归属守卫。
- 报告进度时以代码与实测为依据，不用「看起来没问题」结论；未验证项明确标注。

## 文档

| 文档 | 内容 |
|---|---|
| [README.md](README.md) | 项目总览与快速开始 |
| [pi-bridge-go/README.md](pi-bridge-go/README.md) | 桥：安装、选项、首次模型配置、部署形态 |
| [pi-bridge-go/api/v1/protocol.md](pi-bridge-go/api/v1/protocol.md) | 协议 v1：入口、方法、事件、限额 |
| [pi-bridge-go/docs/DEVELOPMENT.md](pi-bridge-go/docs/DEVELOPMENT.md) | 桥的开发细节与已知限制 |
| [pi-webui-htmx/docs/DEVELOPMENT.md](pi-webui-htmx/docs/DEVELOPMENT.md) | 前端开发细节与常见坑 |
