// Command pi-bridge 是本地桥入口：管理 Pi 工作进程，提供受控的 HTTP/WS 接口。
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"pi-bridge-go/internal/management"
	"pi-bridge-go/internal/observe"
	"pi-bridge-go/internal/presentation"
	"pi-bridge-go/internal/protocol"
	run "pi-bridge-go/internal/runtime"
	"pi-bridge-go/internal/sessions"
	"pi-bridge-go/internal/storage"
	"pi-bridge-go/internal/terminal"
	"pi-bridge-go/internal/transport"
	"pi-bridge-go/internal/tunnel"
	"pi-bridge-go/internal/workspace"
)

func main() {
	if err := serve(); err != nil {
		slog.Error("桥已停止", "错误", err)
		os.Exit(1)
	}
}

func serve() error {
	cache, err := os.UserCacheDir()
	if err != nil {
		return err
	}
	listen := flag.String("listen", "127.0.0.1:30142", "监听地址：环回地址，或私有/overlay 网段地址（后者必须同时指定 --public-origin）")
	publicOriginRaw := flag.String("public-origin", "", "对外访问来源，例如 https://example.com:39080；声明后 Host/Origin 也接受它，Cookie 的 Secure 跟随其 scheme")
	relayURL := flag.String("relay", "", "云端转发器地址，例如 wss://relay.example.com；为空表示仅本地")
	deviceID := flag.String("device-id", "", "设备标识；启用 --relay 时必填")
	deviceName := flag.String("device-name", "", "设备显示名，随配对信息一起登记")
	root := flag.String("workspace", "", "必填：允许的工作区根目录")
	binary := flag.String("pi", "pi", "Pi 可执行文件路径")
	stateDir := flag.String("state-dir", filepath.Join(cache, "pi-bridge-go"), "桥自有的运行目录")
	agentDir := flag.String("agent-dir", "", "Pi 配置目录，缺省使用隔离的 state-dir/agent")
	extensions := flag.Bool("extensions", false, "加载 Pi 已配置资源；项目信任仍保持拒绝")
	noExtensions := flag.Bool("no-extensions", false, "确认本实例**有意**不加载扩展（agent-dir 已配插件时用于绕过启动守卫）")
	uiDir := flag.String("ui-dir", "", "pi-webui-htmx 检出目录；为空则禁用 UI 层，只提供 JSON/WS API")
	idle := flag.Duration("idle-timeout", 2*time.Minute, "空闲工作进程的回收时间")
	maxWorkers := flag.Int("max-workers", 0, "活跃工作进程上限（0 表示不限制并发）")
	maxTerminals := flag.Int("max-terminals", 4, "并发终端上限")
	terminalIdle := flag.Duration("terminal-idle", 10*time.Minute, "空闲终端的回收时间")
	uploadBase := flag.String("upload-base", "/tmp", "上传「固定目标」模式允许的基路径，逗号分隔（落点恒为 <base>/piwebui/<会话id>/）")
	flag.Parse()

	if *root == "" {
		return errors.New("必须指定 --workspace")
	}
	if *relayURL != "" && *deviceID == "" {
		return errors.New("启用 --relay 时必须提供 --device-id")
	}
	if *relayURL != "" && !strings.HasPrefix(*relayURL, "ws://") && !strings.HasPrefix(*relayURL, "wss://") {
		return errors.New("--relay 必须以 ws:// 或 wss:// 开头")
	}
	token := os.Getenv("PI_BRIDGE_TOKEN")
	if len(token) < 32 {
		return errors.New("请设置 PI_BRIDGE_TOKEN，至少 32 个随机字符")
	}
	publicOrigin, err := transport.ParsePublicOrigin(*publicOriginRaw)
	if err != nil {
		return err
	}
	host, _, err := net.SplitHostPort(*listen)
	if err != nil {
		return err
	}
	ip := net.ParseIP(host)
	if ip == nil {
		return errors.New("--listen 必须是 IP:端口")
	}
	if !ip.IsLoopback() {
		// 非环回监听等于把桥暴露给隧道/局域网对端，因此要求两件事：
		// 地址本身不是可路由到公网的地址，且部署者显式声明对外来源。
		if !privateOrOverlay(ip) {
			return errors.New("--listen 只接受环回、私有网段或 overlay 网段地址")
		}
		if !publicOrigin.Enabled() {
			return errors.New("绑定非环回地址时必须显式指定 --public-origin")
		}
	}
	if err := validateWorkerFlags(*idle, *maxWorkers); err != nil {
		return err
	}

	policy, err := workspace.New([]string{*root})
	if err != nil {
		return err
	}
	absolute, err := filepath.Abs(*stateDir)
	if err != nil {
		return err
	}
	sessionDir := filepath.Join(absolute, "sessions")
	if *agentDir == "" {
		*agentDir = filepath.Join(absolute, "agent")
	} else {
		*agentDir, err = filepath.Abs(*agentDir)
		if err != nil {
			return err
		}
	}
	exportDir := filepath.Join(absolute, "exports")
	// 工作进程日志目录：Pi 子进程的 stderr 落在这里（有界轮转）。
	// 此前它被指向 /dev/null，Pi 的进程级报错不进任何日志。
	logDir := filepath.Join(absolute, "logs")
	for _, dir := range []string{absolute, sessionDir, *agentDir, exportDir, logDir} {
		if err = os.MkdirAll(dir, 0700); err != nil {
			return err
		}
	}

	if err := extensionsGuardError(*agentDir, *extensions, *noExtensions); err != nil {
		return err
	}

	store, err := sessions.New(sessionDir, policy, sessions.DefaultLimits())
	if err != nil {
		return err
	}
	defer store.Close()

	receipts, err := storage.NewReceipts(filepath.Join(absolute, "receipts"), storage.DefaultLimits())
	if err != nil {
		return err
	}
	defer receipts.Close()

	// 方法集合与能力清单同源，避免新增命令时漏登记指标。
	metrics := observe.NewMetrics(observe.NewMethods(transport.SupportedMethods...))

	cfg := run.Defaults()
	cfg.Binary = *binary
	cfg.AgentDir = *agentDir
	cfg.Store = store
	cfg.Policy = policy
	cfg.Extensions = *extensions
	cfg.IdleTimeout = *idle
	cfg.MaxWorkers = *maxWorkers
	cfg.Metrics = metrics
	// 会话内跳转（「从此处编辑」）依赖桥内扩展：随进程 -e 下发，结果经结果目录回传。
	navExt, navResults, err := run.InstallNavigateExt(absolute)
	if err != nil {
		return err
	}
	cfg.NavigateExt = navExt
	cfg.NavigateResultDir = navResults
	// 运行时载荷捕获（/ui/system、/ui/tools 显示真正下发给模型的提示词与工具）：
	// 同一套桥内扩展机制，随进程 -e 下发，结果按会话 id 写入结果目录。
	captureExt, captureResults, err := run.InstallCaptureExt(absolute)
	if err != nil {
		return err
	}
	cfg.CaptureExt = captureExt
	cfg.CaptureResultDir = captureResults
	// 工具集扩展：read-only/full 预设的内置工具名单经它施加，避免用
	// --tools 白名单时连带禁用 magic-context / pi-goal-x 等扩展工具。
	toolsExt, err := run.InstallToolsExt(absolute)
	if err != nil {
		return err
	}
	cfg.ToolsExt = toolsExt
	// 配置重载扩展：写 models.json/mcp.json 后让当前 worker 重新读取配置，
	// 使新模型立刻可用，而不必等 worker 重启（见 reload-ext.mjs）。
	reloadExt, reloadResults, err := run.InstallReloadExt(absolute)
	if err != nil {
		return err
	}
	cfg.ReloadExt = reloadExt
	cfg.ReloadResultDir = reloadResults
	// Pi 子进程的 stderr 落进有界轮转日志：进程级报错（供应商 5xx、模型未找到、
	// 扩展加载失败）此前被 /dev/null 吞掉，只能靠会话 JSONL 的投影反推。
	cfg.WorkerLog = run.NewWorkerLog(logDir, run.DefaultLogLimits())
	files, err := workspace.NewFiles(policy, workspace.DefaultLimits())
	if err != nil {
		return err
	}
	defer files.Close()
	// 上传是桥里唯一的写入口，因此必须在那里拒绝「写进去就能接管本服务」的
	// 目录。清单按**运行时事实**给，不写死部署路径：桥自己的可执行文件所在
	// 目录、UI 发布目录、状态目录、agent 目录。前两者尤其致命——可执行文件
	// 被替换 = 远程代码执行，UI 目录被替换 = 向所有浏览器注入脚本。
	//
	// 桥自己的位置**只能**用 os.Executable() 取：--pi 是 Pi 的路径，不是桥的。
	// 实测这个混淆会让部署目录整个漏保护——deploy/pi-bridge 就在 deploy 下，
	// 而 deploy/ui 因为 --ui-dir 被保护，看上去「目录已经被护住了」。
	self, err := os.Executable()
	if err != nil {
		// 取不到真实路径时不能静默跳过：那会让上传可以覆盖桥自己。
		return fmt.Errorf("无法确定桥自身的可执行文件路径，拒绝在不设防的情况下启动：%w", err)
	}
	files.Protect(protectWritable(self, *uiDir, *stateDir, *agentDir)...)
	// 固定目标上传（<base>/piwebui/<会话id>/）会写到工作区根之外，
	// 因此可用基路径必须由启动方声明：网页只能在白名单里选，传任意绝对
	// 路径进来一律拒绝。声明了但不存在的目录会被跳过（见 SetUploadBases）。
	files.SetUploadBases(strings.Split(*uploadBase, ",")...)
	if len(files.UploadBases()) == 0 && strings.TrimSpace(*uploadBase) != "" {
		slog.Warn("--upload-base 里没有任何可用的基路径，上传只能落在当前目录", "值", *uploadBase)
	}
	// 受保护目录优先于上传白名单。两者撞上时上传会一直 403，而用户只看到
	// 「该目录不允许写入」——把撞车的目录打出来，否则这是最难查的一类配置错。
	if shadowed := files.ShadowedUploadBases(); len(shadowed) > 0 {
		slog.Warn("--upload-base 里的这些目录同时也在受保护清单里，写入会被拒绝", "目录", shadowed)
	}

	termCfg := terminal.Defaults()
	termCfg.MaxTerminals = *maxTerminals
	termCfg.IdleTimeout = *terminalIdle
	terminals := terminal.NewManager(termCfg)
	defer terminals.Close()

	manager := run.New(cfg)
	defer manager.Close()

	ln, err := net.Listen("tcp", *listen)
	if err != nil {
		return err
	}
	var ui *presentation.Renderer
	if *uiDir != "" {
		rendered, err := presentation.LoadFromDir(*uiDir, transport.SupportedMethods...)
		if err != nil {
			return fmt.Errorf("加载 UI 包失败：%w", err)
		}
		ui = rendered
		slog.Info("已加载 UI 包", "目录", *uiDir, "模板数", len(ui.TemplateNames()))
	} else {
		slog.Info("未指定 --ui-dir，UI 层禁用")
	}

	piConfig := management.NewConfig(*agentDir, management.DefaultLimits())
	// MCP 探测要运行 `pi mcp list --json`：需要 Pi 可执行文件路径，
	// 以及一个工作目录（项目级 .pi/mcp.json 按 cwd 解析）。
	piConfig.SetPiBinary(*binary)
	piConfig.SetWorkspace(*root)
	handler, err := transport.New(transport.Options{
		Manager: manager, Store: store, Terminals: terminals, Files: files,
		Config: piConfig, Discovery: management.DefaultDiscoveryLimits(),
		ExportDir: exportDir, Receipts: receipts, Metrics: metrics,
		Token: token, Host: ln.Addr().String(), PublicOrigin: publicOrigin,
		UI: ui, WorkspaceRoot: *root,
	})
	if err != nil {
		return err
	}

	// 云端隧道：本地主动外连，relay 只搬运字节。
	var tunnelClient *tunnel.Client
	var bridge *transport.TunnelBridge
	if *relayURL != "" {
		deviceToken := os.Getenv("PI_BRIDGE_DEVICE_TOKEN")
		if deviceToken == "" {
			return errors.New("启用 --relay 时必须设置 PI_BRIDGE_DEVICE_TOKEN")
		}
		bridge = transport.NewTunnelBridge(handler, nil, 8, 5*time.Minute)
		handler.SetTunnelBridge(bridge)
		cfg := tunnel.Defaults()
		cfg.RelayURL = *relayURL
		cfg.DeviceID = *deviceID
		cfg.DeviceToken = deviceToken
		// 发送队列必须装得下单帧最大响应：HTTPEnvelope.Body 是 []byte，
		// JSON 序列化走 base64（约 1.33×）再加信封开销。默认 2 MiB 会让
		// 8 MiB 预算内的图片/导出响应被 Send 直接拒绝、静默丢弃，云端
		// 挂到 504，而本地直连一切正常。按响应预算派生并留一倍余量。
		cfg.QueueBytes = 2*bridge.ResponseBudget() + (1 << 20)
		tunnelClient = tunnel.NewClient(cfg, bridge)
		bridge.SetSender(tunnelClient.Send)
		go tunnelClient.Run(context.Background())
		slog.Info("已启用云端隧道", "转发器", *relayURL, "设备", *deviceID, "设备名", *deviceName)
	}
	server := &http.Server{Handler: handler, ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 15 * time.Second, WriteTimeout: 15 * time.Second, IdleTimeout: 60 * time.Second, MaxHeaderBytes: 16 << 10}

	sigctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- server.Serve(ln) }()
	slog.Info("桥已监听", "地址", "http://"+ln.Addr().String(), "协议", protocol.Version, "pi", *binary)

	select {
	case <-sigctx.Done():
	case err = <-done:
		if !errors.Is(err, http.ErrServerClosed) {
			return fmt.Errorf("HTTP 服务：%w", err)
		}
	}
	// 关闭顺序：先隧道接入层（取消虚拟连接），再管理器（连带取消已升级的 WS 连接），
	// 最后才是 HTTP Shutdown——Shutdown 本身不负责已升级的连接。
	if bridge != nil {
		bridge.Close()
	}
	manager.Close()
	ctx, stop := context.WithTimeout(context.Background(), 5*time.Second)
	defer stop()
	return server.Shutdown(ctx)
}

// extensionsGuardError 在「agent 目录已配插件却没开扩展」时返回错误。
//
// 桥默认不带插件启动（--extensions 是显式开关）；systemd 单元、文档示例、
// 换机部署都容易漏传它，于是「装了插件却没生效」会静默发生。这里把这种
// 漏配变成启动期硬失败：要么 --extensions 加载，要么 --no-extensions 明确
// 表示本实例不要插件。只读本地文件，不联网。
func extensionsGuardError(agentDir string, extensions, noExtensions bool) error {
	if extensions || noExtensions {
		return nil
	}
	exts, pkgs := management.NewConfig(agentDir, management.DefaultLimits()).ConfiguredPlugins()
	if exts == 0 && pkgs == 0 {
		return nil
	}
	return fmt.Errorf("agent 目录已配置插件（扩展 %d 个、包 %d 个）但未开扩展："+
		"加 --extensions 加载，或加 --no-extensions 明确表示本实例不加载插件", exts, pkgs)
}

// validateWorkerFlags 校验工作进程空闲超时与并发上限参数。
// maxWorkers == 0 表示不限制并发数量，依靠空闲超时回收闲置进程。
func validateWorkerFlags(idle time.Duration, maxWorkers int) error {
	if idle < time.Second || maxWorkers < 0 {
		return errors.New("空闲超时或工作进程上限取值无效")
	}
	return nil
}

// privateOrOverlay 判断监听地址是否属于「不会路由到公网」的网段：
// RFC1918 私有地址、IPv6 ULA、链路本地，以及 RFC6598 的 100.64.0.0/10
// （运营商级 NAT，Tailscale / EasyTier 这类 overlay 常用）。
// 桥一旦绑定这类地址，对端就是隧道/局域网里的设备，而不是整个互联网。
func privateOrOverlay(ip net.IP) bool {
	if ip.IsPrivate() || ip.IsLinkLocalUnicast() {
		return true
	}
	if v4 := ip.To4(); v4 != nil {
		return v4[0] == 100 && v4[1]&0xc0 == 64
	}
	return false
}

// protectWritable 列出上传写入时一律拒绝的目录。
//
// 判据是「写进去就能接管本服务或污染所有浏览器」，而不是「这些目录重要」：
//
//	桥自身可执行文件所在目录  可执行文件可被替换 → 远程代码执行
//	UI 发布目录        外壳与 assets 可被替换 → 向所有浏览器注入脚本
//	状态目录 / agent 目录  会话索引、凭据、receipts 与插件配置都在里面
//
// 目录按真实路径交给 workspace.Protect；解析失败的项原样保留（宁严勿松）。
// 空值与不存在的目录直接跳过——它们本来就写不进去。
func protectWritable(selfExe, uiDir, stateDir, agentDir string) []string {
	var out []string
	if selfExe != "" {
		// 传进来的是可执行文件本身（os.Executable 的结果），保护它所在的目录：
		// 同名替换、改名替换、旁边放一个同名脚本都在这条之内。
		if abs, err := filepath.Abs(selfExe); err == nil {
			out = append(out, filepath.Dir(abs))
		}
	}
	for _, d := range []string{uiDir, stateDir, agentDir} {
		if d == "" {
			continue
		}
		if abs, err := filepath.Abs(d); err == nil {
			out = append(out, abs)
		}
	}
	return out
}
