// Package runtime 监督独立的 Pi 工作进程，生命周期不依赖浏览器连接。
package runtime

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"pi-bridge-go/internal/childenv"
	"pi-bridge-go/internal/goal"
	"pi-bridge-go/internal/pi"
	"pi-bridge-go/internal/protocol"
	"pi-bridge-go/internal/sessions"
	"pi-bridge-go/internal/workspace"
)

// Config 是运行时的全部可调项。
//
// 注意这里**没有**补发相关的配置：2026-10-18 的重设计去掉了「按游标补发」
// 这条路径。补发的前提是「断线期间的事件值得重放」，但它同时带来一整套
// 复杂度（epoch/seq 游标、补发环淘汰后的 resync_required、前端据此重读历史
// 与重订的循环），而真正的权威状态（Pi 的 JSONL 与 session.state）本来就可
// 随时重读。现在断线即重建：重连后重读历史与状态，不重放事件。
type Config struct {
	Binary     string
	PrefixArgs []string // 仅供运维与测试追加参数，绝不允许来自网络请求
	Env        []string
	AgentDir   string
	Store      *sessions.Store
	Policy     *workspace.Policy
	Extensions bool
	// MaxWorkers 是活跃工作进程上限；<= 0 表示不限制并发数量。
	// 设为正数且满额时，Start 会先按最久空闲顺序回收 idle 进程，仅在全员繁忙时返回 limit_exceeded。
	MaxWorkers                                             int
	Metrics                                                MetricsSink
	StartTimeout, OperationTimeout, IdleTimeout, StopGrace time.Duration
	MaxFrame                                               int
	SubscriberMessages, SubscriberBytes, EventBytes        int
	// SubscriberHardLimitMessages 是「不可丢弃的权威帧」能积压的条数上限。
	// 慢消费者丢增量是常态；但权威帧丢一条，客户端就会停在不可恢复的状态
	// （例如永远「运行中」），所以只在这里设硬上限：真超了才终止订阅。
	// 订阅队列的容量就是它，因此硬上限之内投递永远是非阻塞的。
	SubscriberHardLimitMessages int
	// SubscriberHardLimitBytes 是权威帧能积压的字节上限。条数上限单独不够：
	// message_end 之类携带整条消息，条数不多也可能很占内存。
	SubscriberHardLimitBytes int
	MaxDialogs               int
	// NavigateExt 是桥内会话跳转扩展的绝对路径；为空表示未启用 session.navigate。
	// NavigateResultDir 存放各 worker 的一次性结果文件（由扩展写入）。
	NavigateExt, NavigateResultDir string
	// CaptureExt 是桥内「实际载荷捕获」扩展的绝对路径；为空表示未启用。
	// CaptureResultDir 是各 worker 按会话 id 写入的捕获结果目录（由扩展写入）。
	CaptureExt, CaptureResultDir string
	// ToolsExt 是桥内「工具集」扩展的绝对路径；为空表示未启用。
	// read-only/full 预设的内置工具名单经它（配合 PI_WEBUI_ACTIVE_TOOLS）施加，
	// 以避开 Pi --tools 白名单连带禁用扩展工具的问题。
	ToolsExt string
	// ReloadExt 是桥内「配置重载」扩展的绝对路径；为空表示未启用 config.reload。
	// ReloadResultDir 存放各 worker 的一次性结果文件（由扩展写入）。
	ReloadExt, ReloadResultDir string
	// WorkerLog 接收 Pi 子进程的 stderr。为 nil 时退回 /dev/null，
	// 即「进程级报错不进日志」的老行为（测试默认不开，避免污染夹具）。
	WorkerLog *WorkerLog
}

// Defaults 给出默认限额与超时。
func Defaults() Config {
	return Config{Binary: "pi", MaxWorkers: 0, StartTimeout: 20 * time.Second, OperationTimeout: 30 * time.Second, IdleTimeout: 2 * time.Minute, StopGrace: time.Second, MaxFrame: 8 << 20, SubscriberMessages: 32, SubscriberBytes: 1 << 20, EventBytes: 256 << 10,
		MaxDialogs: 16, SubscriberHardLimitMessages: 4096, SubscriberHardLimitBytes: 16 << 20}
}

// State 是 Pi 会话状态的对外投影，不包含私有凭据。
// SteeringMode / FollowUpMode / AutoCompactionEnabled 直接来自 Pi 的
// RpcSessionState，可读回；自动重试没有对应的读回字段，只能设置。
type State struct {
	SessionID           string `json:"sessionId"`
	SessionName         string `json:"sessionName,omitempty"`
	ThinkingLevel       string `json:"thinkingLevel,omitempty"`
	IsStreaming         bool   `json:"isStreaming"`
	IsCompacting        bool   `json:"isCompacting"`
	PendingMessageCount int    `json:"pendingMessageCount"`
	MessageCount        int    `json:"messageCount"`
	// SessionFile 是 Pi 当前写入的会话文件；未落盘的新建会话为空。
	SessionFile    string `json:"sessionFile,omitempty"`
	SteeringMode   string `json:"steeringMode,omitempty"`
	FollowUpMode   string `json:"followUpMode,omitempty"`
	AutoCompaction bool   `json:"autoCompactionEnabled"`
	Model          *struct {
		ID       string `json:"id"`
		Name     string `json:"name"`
		Provider string `json:"provider"`
		// ContextWindow 是模型的上下文窗口；0 表示 Pi 未能解析出该模型的目录信息。
		ContextWindow int `json:"contextWindow"`
	} `json:"model"`
}

// workerStatus 是工作进程的生命周期状态。
//
// 取值域是封闭的：以前它是裸 string、字面量散在 9 处赋值点上，
// 拼错一个字母不会被编译器发现，只会在界面上显示成未知状态。
// JSON 标签保持原样，因为它是协议字段（前端按这些字符串分支）。
type workerStatus string

const (
	statusStarting     workerStatus = "starting"
	statusRunning      workerStatus = "running"
	statusIdle         workerStatus = "idle"
	statusWaitingInput workerStatus = "waiting_input"
	statusStopping     workerStatus = "stopping"
	statusStopped      workerStatus = "stopped"
	statusFailed       workerStatus = "failed"
)

// String 便于日志与错误信息使用（fmt 会调用它）。
func (s workerStatus) String() string { return string(s) }

// Info 描述受管工作进程，供列表与订阅确认返回。
type Info struct {
	SessionID string       `json:"sessionId"`
	Epoch     string       `json:"epoch"`
	PID       int          `json:"pid"`
	Cwd       string       `json:"cwd"`
	Status    workerStatus `json:"status"`
	Busy      bool         `json:"busy"`
	Seq       uint64       `json:"seq"`
}

// Manager 维护受管工作进程表，并负责空闲回收与整体关闭。
type Manager struct {
	cfg    Config
	ctx    context.Context
	cancel context.CancelFunc
	// mu 保护 workers、closed 两个字段与它们的读写一致性。
	// 只做短临界区（查表、增删、读标志），绝不在持锁期间启动进程或写盘——
	// 拉起进程要几十到几百毫秒，持锁就等于挡住所有会话的查表。
	mu sync.Mutex
	// startMu 串行化「启动一个 worker」，与 mu 分开是为了让启动这种
	// 慢操作不挡住其他会话的查表。加锁顺序固定为 startMu → mu：
	// 启动路径先取 startMu，再在需要改表时取 mu；反之不成立。
	startMu sync.Mutex
	workers map[string]*Worker
	closed  bool
	metrics MetricsSink
}

// MetricsSink 是运行时刻度接入点；为 nil 时全部退化为空操作。
type MetricsSink interface {
	WorkerStarted()
	WorkerReaped()
	WorkerExited()
	EventPublished()
	EventDropped()
	DialogsExpired(n int)
}

// New 创建管理器并启动空闲回收协程。
func New(cfg Config) *Manager {
	ctx, cancel := context.WithCancel(context.Background())
	m := &Manager{cfg: cfg, ctx: ctx, cancel: cancel, workers: map[string]*Worker{}, metrics: cfg.Metrics}
	go m.reap()
	return m
}

// Context 是管理器级上下文；命令等待基于它，浏览器断开不会取消它。
func (m *Manager) Context() context.Context { return m.ctx }

// Timeout 返回单次命令的默认等待上限。
func (m *Manager) Timeout() time.Duration { return m.cfg.OperationTimeout }

// Get 只查询已在运行的工作进程，不会隐式启动。
func (m *Manager) Get(id string) (*Worker, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	w := m.workers[id]
	if w == nil {
		return nil, protocol.E("worker_not_running", "请先显式启动会话")
	}
	return w, nil
}

// CheckRebindTarget 在身份切换之前检查目标会话是否已被其他 worker 占用。
// 放在切换前才能避免「Pi 已切换、冲突才被发现」的半套状态（B64）。
func (m *Manager) CheckRebindTarget(w *Worker, targetID string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if existing := m.workers[targetID]; existing != nil && existing != w {
		return protocol.E("conflict", "目标会话已有工作进程")
	}
	return nil
}

// StopSession 停止某个会话的工作进程（若在运行），返回是否真的停掉了一个。
// force 透传给 Worker.Stop：忙中的 worker 只有 force 才会被强制停止。
// 删除会话文件前必须调用：否则 Pi 仍持有写入路径，文件被删后它还会继续写。
func (m *Manager) StopSession(id string, force bool) (bool, error) {
	// 进程表的所有访问都必须在 m.mu 下：并发 Start/退出清理会改写它，
	// 这里无锁读取会触发 fatal error（concurrent map read and map write）。
	m.mu.Lock()
	w := m.workers[id]
	m.mu.Unlock()
	if w == nil {
		return false, nil
	}
	if err := w.Stop(force); err != nil {
		return true, err
	}
	return true, nil
}

// ReloadIdle 让所有空闲的受管工作进程重新读取配置，返回成功重载的数量。
//
// 用于「写配置（models.json / mcp.json）之后」：Pi 的 ModelRuntime 只在进程
// 创建时读一次配置，新加的 provider/模型不在内存快照里，set_model 会一直报
// Model not found，直到 worker 重启。这里主动触发扩展 reload，新配置立刻生效。
//
// 只处理空闲 worker：reload 会重启扩展与资源，忙 worker 上的重载会打断正在
// 进行的回合。忙的 worker 跳过即可——它下一次空闲时由回收器回收，重启后自然
// 读到新配置；这条路径不追求「忙会话也立刻生效」。
//
// 逐个尝试且互不影响：某个 worker 重载失败（扩展未启用、进程正退出）只记为该
// 个失败，不阻断其它 worker。
func (m *Manager) ReloadIdle(ctx context.Context) (int, int) {
	m.mu.Lock()
	ws := make([]*Worker, 0, len(m.workers))
	for _, w := range m.workers {
		ws = append(ws, w)
	}
	m.mu.Unlock()
	ok, failed := 0, 0
	for _, w := range ws {
		// 忙检查与重载都在 Reload 内部持锁完成；这里先粗筛一次，
		// 避免为每个忙 worker 白走一遍命令注册表查询。
		w.mu.Lock()
		busy := w.busyLocked() || w.closing || w.reloadResultPath == ""
		w.mu.Unlock()
		if busy {
			continue
		}
		if err := w.Reload(ctx); err != nil {
			failed++
			continue
		}
		ok++
	}
	return ok, failed
}

// List 返回当前受管工作进程状态。
func (m *Manager) List() []Info {
	m.mu.Lock()
	ws := make([]*Worker, 0, len(m.workers))
	for _, w := range m.workers {
		ws = append(ws, w)
	}
	m.mu.Unlock()
	out := []Info{}
	for _, w := range ws {
		out = append(out, w.Info())
	}
	return out
}

// Start 显式启动或恢复一个工作进程。列表与历史查询不会走到这里；
// 只有客户端明确要求启动时才会拉起 Pi。工作进程始终启用全部工具。
func (m *Manager) Start(ctx context.Context, id, cwd string) (*Worker, error) {
	// 串行化冷启动，但不长期持有进程表锁，也不阻塞取消命令。
	m.startMu.Lock()
	defer m.startMu.Unlock()
	if err := ctx.Err(); err != nil {
		return nil, protocol.E("timeout", "启动在拉起进程前被取消")
	}
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return nil, protocol.E("worker_exited", "桥正在关闭")
	}
	if w := m.workers[id]; id != "" && w != nil {
		m.mu.Unlock()
		return w, nil
	}
	m.mu.Unlock()
	// 先校验目标会话与目录合法性，避免无效请求误触发空闲进程淘汰。
	file := ""
	if id != "" {
		h, err := m.cfg.Store.Find(ctx, id)
		if err != nil {
			return nil, err
		}
		if cwd != "" && cwd != h.Cwd {
			return nil, protocol.E("conflict", "恢复会话时 cwd 必须与会话记录一致")
		}
		cwd = h.Cwd
		file = m.cfg.Store.Path(h)
	}
	real, err := m.cfg.Policy.Directory(cwd)
	if err != nil {
		return nil, err
	}
	if err := m.ensureCapacity(ctx); err != nil {
		return nil, err
	}
	w, err := launch(m.cfg, real, file)
	if err != nil {
		return nil, err
	}
	startctx, cancel := context.WithTimeout(m.ctx, m.cfg.StartTimeout)
	defer cancel()
	// 握手超时沿用调用方 ctx，但工作进程寿命独立于浏览器。
	stop := context.AfterFunc(ctx, cancel)
	defer stop()
	state, err := w.State(startctx)
	if err != nil {
		_ = w.Stop(true)
		return nil, err
	}
	if !sessions.ValidID(state.SessionID) || (id != "" && state.SessionID != id) {
		_ = w.Stop(true)
		return nil, protocol.E("conflict", "Pi 返回了不同的会话身份")
	}
	w.mu.Lock()
	w.id = state.SessionID
	w.owner = m
	w.status = statusIdle
	if w.active {
		w.status = statusRunning
	}
	w.mu.Unlock()
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		_ = w.Stop(true)
		return nil, protocol.E("worker_exited", "桥正在关闭")
	}
	if m.workers[state.SessionID] != nil {
		m.mu.Unlock()
		_ = w.Stop(true)
		return nil, protocol.E("conflict", "该会话已有工作进程")
	}
	m.workers[state.SessionID] = w
	if m.metrics != nil {
		m.metrics.WorkerStarted()
	}
	m.mu.Unlock()
	// 退出清理必须按「当前映射」而不是启动时的 ID：fork/clone/switch 会改键，
	// 用捕获的旧 ID 判断会让删除永不发生，注册表里留下已停止的 worker（B10）。
	go func() {
		<-w.done
		m.removeWorker(w)
	}()
	return w, nil
}

// removeWorker 从进程表中按指针摘除已退出的工作进程，幂等且兼容重绑后的会话 ID。
func (m *Manager) removeWorker(w *Worker) {
	m.mu.Lock()
	for id, cur := range m.workers {
		if cur == w {
			delete(m.workers, id)
		}
	}
	m.mu.Unlock()
}

// ensureCapacity 在配置了正数 MaxWorkers 且已满额时，优先按最久空闲顺序回收 idle 进程；
// MaxWorkers <= 0 表示不限制并发，直接放行。仅当所有现有进程均繁忙或正在关闭时返回 limit_exceeded。
// 调用方已持有 startMu，因此执行期间不会有其他 Start 并发插入新进程。
func (m *Manager) ensureCapacity(ctx context.Context) error {
	if m.cfg.MaxWorkers <= 0 {
		return nil
	}
	for {
		if err := ctx.Err(); err != nil {
			return protocol.E("timeout", "启动在腾出空闲进程槽位前被取消")
		}
		m.mu.Lock()
		if m.closed {
			m.mu.Unlock()
			return protocol.E("worker_exited", "桥正在关闭")
		}
		if len(m.workers) < m.cfg.MaxWorkers {
			m.mu.Unlock()
			return nil
		}
		ws := make([]*Worker, 0, len(m.workers))
		for _, w := range m.workers {
			ws = append(ws, w)
		}
		m.mu.Unlock()

		// 不在持有 m.mu 时锁 w.mu，保持与 reap() 一致的无嵌套锁序。
		type candidate struct {
			w            *Worker
			lastActivity time.Time
		}
		var idle []candidate
		for _, w := range ws {
			w.mu.Lock()
			if !w.busyLocked() && !w.closing {
				idle = append(idle, candidate{w: w, lastActivity: w.lastActivity})
			}
			w.mu.Unlock()
		}
		if len(idle) == 0 {
			return protocol.E("limit_exceeded", "活跃工作进程数量已达上限")
		}
		sort.Slice(idle, func(i, j int) bool {
			return idle[i].lastActivity.Before(idle[j].lastActivity)
		})

		evicted := false
		for _, c := range idle {
			if err := c.w.Stop(false); err != nil {
				// 候选者在挑选与停止之间刚刚变忙或停止失败，跳过尝试下一个最久空闲者。
				continue
			}
			// Stop 返回时进程已退出，立即从表里摘除，不必等待退出清理协程调度。
			m.removeWorker(c.w)
			if m.metrics != nil {
				m.metrics.WorkerReaped()
			}
			evicted = true
			break
		}
		if !evicted {
			return protocol.E("limit_exceeded", "活跃工作进程数量已达上限")
		}
	}
}

// reap 定期回收空闲工作进程，让内存随进程退出真正归还。
func (m *Manager) reap() {
	interval := min(time.Second, m.cfg.IdleTimeout/2)
	if interval < 10*time.Millisecond {
		interval = 10 * time.Millisecond
	}
	tick := time.NewTicker(interval)
	defer tick.Stop()
	for {
		select {
		case <-m.ctx.Done():
			return
		case <-tick.C:
			m.mu.Lock()
			ws := make([]*Worker, 0, len(m.workers))
			for _, w := range m.workers {
				ws = append(ws, w)
			}
			m.mu.Unlock()
			now := time.Now()
			for _, w := range ws {
				// 先清理超时对话：Pi 到期会自行解决且不通知桥，
				// 不清理的话 waitingInput 永远为真，worker 永远不会被回收（B48）。
				if n := w.ExpireDialogs(now); n > 0 && m.metrics != nil {
					m.metrics.DialogsExpired(n)
				}
				w.mu.Lock()
				idle := !w.busyLocked() && !w.closing && time.Since(w.lastActivity) >= m.cfg.IdleTimeout
				w.mu.Unlock()
				if idle {
					if m.metrics != nil {
						m.metrics.WorkerReaped()
					}
					go func() { _ = w.stopIfIdle() }()
				}
			}
		}
	}
}

// Close 关闭桥时收敛所有受管进程，并等待它们退出。
func (m *Manager) Close() {
	m.mu.Lock()
	m.closed = true
	m.mu.Unlock()
	m.cancel()
	m.startMu.Lock()
	defer m.startMu.Unlock()
	m.mu.Lock()
	ws := make([]*Worker, 0, len(m.workers))
	for _, w := range m.workers {
		ws = append(ws, w)
	}
	m.mu.Unlock()
	var wg sync.WaitGroup
	for _, w := range ws {
		wg.Add(1)
		go func() { defer wg.Done(); _ = w.Stop(true) }()
	}
	wg.Wait()
}

// queuedEvent 是等待投递给某个订阅者的事件及其占用字节数。
type queuedEvent struct {
	message protocol.Message
	bytes   int64
}

// Subscription 是一个连接对某个工作进程的订阅。
type Subscription struct {
	worker *Worker
	ch     chan queuedEvent
	bytes  atomic.Int64
	// dropped 记录因背压被丢弃的可丢帧数，仅用于诊断。
	dropped atomic.Int64
	once    sync.Once
	// dropReason 记录这一订阅为什么被终止。慢消费者丢增量是设计行为
	// （绝不阻塞 Pi 输出），但客户端只会看到「实时订阅已结束」，事后必须能
	// 分辨是哪条限额触发的——否则只能靠猜。空串表示未被终止。
	dropReason atomic.Value
}

// 订阅被终止的原因。值与协议错误码无关，只用于诊断上报。
// 只有「权威帧积压到硬上限」会终止订阅：那种情况说明读端已彻底停止读取，
// 继续留着只会让内存无界增长。可丢弃的增量帧溢出不算终止。
const DropReasonQueueFull = "queue_full"

// DropReason 返回订阅被摘除的原因；未被摘除时为空串。
func (s *Subscription) DropReason() string {
	reason, _ := s.dropReason.Load().(string)
	return reason
}

// Next 取下一条事件；订阅被终止时返回错误，客户端应据此重读历史与状态。
func (s *Subscription) Next(ctx context.Context) (protocol.Message, error) {
	select {
	case <-ctx.Done():
		return protocol.Message{}, ctx.Err()
	case item, ok := <-s.ch:
		if !ok {
			return protocol.Message{}, errors.New("订阅已终止，需要重新读取历史与状态")
		}
		s.bytes.Add(-item.bytes)
		return item.message, nil
	}
}

// Close 只解除该连接与工作进程的订阅关系，不会中断 Pi 任务。
func (s *Subscription) Close() {
	s.once.Do(func() {
		w := s.worker
		w.mu.Lock()
		if _, ok := w.subs[s]; ok {
			delete(w.subs, s)
			close(s.ch)
		}
		w.mu.Unlock()
	})
}

// Worker 是一个受管 Pi 进程及其连接、订阅与运行状态。
type Worker struct {
	cfg                                Config
	mu                                 sync.Mutex
	id, epoch, cwd                     string
	status                             workerStatus
	cmd                                *exec.Cmd
	client                             *pi.Client
	done                               chan struct{}
	active, queued, uncertain, closing bool
	waitingInput                       bool
	// stopDeadline 是第一次停止流程（三档信号）的总预算终点。
	// closing 之后再次 Stop 只等到这个时刻，不再无限期按着 B50。
	stopDeadline   time.Time
	pendingDialogs map[string]json.RawMessage
	// extStatuses 是插件状态行（setStatus）的快照。挂在 worker 上而不是
	// 传输层：状态行属于「哪个进程」，按 (sessionId, epoch) 天然隔离（B36）。
	extStatuses map[string]string
	// dialogOpened 记录每个对话的登记时间，供超时清理使用。
	dialogOpened map[string]time.Time
	pending      int
	seq          uint64
	lastActivity time.Time
	subs         map[*Subscription]struct{}
	owner        *Manager
	store        *sessions.Store
	// navResultPath 是本 worker 的会话跳转结果文件（扩展写入、桥读取）。
	// 为空表示 session.navigate 未启用。
	navResultPath string
	// navMu 串行化同一 worker 的 session.navigate：结果文件按 worker 共享，
	// 忙检查又是 check-then-act，两个并发跳转会互相覆盖结果文件、串线归属。
	navMu sync.Mutex
	// captureResultDir 是本 worker 的运行时捕获结果目录（按会话 id 命名文件）。
	// 为空表示未启用捕获，/ui/system 与 /ui/tools 回退到 export_html 基线。
	captureResultDir string
	// reloadResultPath 是本 worker 的配置重载结果文件（扩展写入、桥读取）。
	// 为空表示 config.reload 未启用。
	reloadResultPath string
	// logWriter 是这个 worker 的 stderr 落点；进程退出时关闭以冲刷尾串。
	// 为空表示未启用工作进程日志（stderr 走 /dev/null）。
	logWriter *workerLogWriter
}

// turnRunningLocked 判断**回合**是否还在跑；调用时必须已持有锁。
//
// 这是「能不能编辑、跳转、重载」的判据：它只看回合本身的状态，不含在途命令。
//
// 为什么不含 pending：pending 是「有 RPC 命令在途」，与回合无关——前端每
// 15 秒一次的 session.state 轮询、面板刷新、扩展状态查询都会短暂把它加一。
// 把它算进忙碌判定，就会让「空闲会话」在并发的只读查询期间被误判成运行中，
// 用户点「从此处编辑」随机收到「会话正在运行，请先等待当前回合结束」。
// 实测（lab，空闲会话 + 并发轮询）：30 次 session.navigate 有 4 次被误拒；
// 轮询越密、点得越巧，命中率越高。生产上模型请求失败后最容易撞见——
// 那一刻界面刚显示错误、用户第一反应就是去改上一轮提问。
//
// 真正代表「回合在跑」的只有四项：
//   - active：agent_start 之后、agent_settled 之前；
//   - queued：Pi 里还有排队待发的消息；
//   - uncertain：有变更命令结果未定，此时跳转可能让叶子归属串线；
//   - waitingInput：扩展在等人工回执，跳转会打断它。
func (w *Worker) turnRunningLocked() bool {
	return w.active || w.queued || w.uncertain || w.waitingInput
}

// busyLocked 判断是否存在进行中或结果未定的工作；调用时必须已持有锁。
//
// 比 turnRunningLocked 多算一项在途命令（pending）。这个更宽的判定用于
// 「别急着回收或重启进程」的场合：有命令在途时停掉 worker，那条命令的
// 结果就永远拿不到，Pi 侧也可能已部分执行。**不要**用它判断回合状态。
func (w *Worker) busyLocked() bool {
	return w.turnRunningLocked() || w.pending > 0
}

// Info 返回工作进程快照。
func (w *Worker) Info() Info { w.mu.Lock(); defer w.mu.Unlock(); return w.infoLocked() }
func (w *Worker) infoLocked() Info {
	return Info{w.id, w.epoch, w.cmd.Process.Pid, w.cwd, w.status, w.busyLocked(), w.seq}
}

// Subscribe 注册一个有界队列并返回当前状态快照。
//
// 订阅确认里的 epoch/seq 仍是权威起点：客户端用它挡住上一个工作进程的
// 迟到帧（同 epoch 且 seq 递增才接受）。但**不再有补发**——断线期间的事件
// 不重放，重连后由客户端重读历史与状态重建（见 Config 的说明）。
func (w *Worker) Subscribe() (*Subscription, Info, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.closing {
		return nil, Info{}, protocol.E("worker_exited", "工作进程正在关闭")
	}
	if len(w.subs) >= 8 {
		return nil, Info{}, protocol.E("limit_exceeded", "该工作进程的订阅数量已达上限")
	}
	s := &Subscription{worker: w, ch: make(chan queuedEvent, w.hardLimitLocked())}
	w.subs[s] = struct{}{}
	return s, w.infoLocked(), nil
}

// SubscriberCount 返回当前订阅者数量，供测试与诊断核对配额是否被释放。
func (w *Worker) SubscriberCount() int {
	w.mu.Lock()
	defer w.mu.Unlock()
	return len(w.subs)
}

// droppableEvent 判断一条 Pi 事件能否在慢消费者积压时被丢弃。
//
// 判据是「后一条事件会不会覆盖它」：
//   - message_update 的 *_delta 只是给正在生成的块追加内容，该块的最终形态
//     由 message_end 给出；丢了 delta，客户端少看到几个字，但回合结束时
//     仍然是完整正文。
//   - tool_execution_update 携带的是**整段**部分输出（不是增量），下一次
//     update 或 tool_execution_end 会带上完整结果；丢一条中间态无副作用。
//
// 其余事件一律不可丢：agent_start/agent_end/agent_settled 决定运行态，
// message_start/message_end 划出消息边界，tool_execution_start/end 建行与收尾，
// 以及各类控制类事件。丢掉其中任何一条，客户端都会停在一个不可恢复的状态。
//
// 入参在两条路径上形态不同：Pi 事件经 event() 转发时是 json.RawMessage
// （未解析，省一次解码），桥自己发的事件（bridge.worker_state 等）是
// map[string]any。两者都要认——只认 map 时生产路径会把**所有**事件都当成
// 权威帧，增量照样积压到硬上限、订阅照样被终止，等于没修。
func droppableEvent(data any) bool {
	var m map[string]any
	switch v := data.(type) {
	case map[string]any:
		m = v
	case json.RawMessage:
		if json.Unmarshal(v, &m) != nil {
			return false
		}
	case []byte:
		if json.Unmarshal(v, &m) != nil {
			return false
		}
	default:
		return false
	}
	switch m["type"] {
	case "tool_execution_update":
		return true
	case "message_update":
		delta, ok := m["assistantMessageEvent"].(map[string]any)
		if !ok {
			return false
		}
		t, _ := delta["type"].(string)
		return strings.HasSuffix(t, "_delta")
	}
	return false
}

// publishLocked 向所有订阅者投递事件。
//
// 背压策略（2026-10-18 重设计，取代「慢就让订阅整条摘掉」）：
//
//   - 可丢弃的增量帧：条数或字节超过**软上限**就直接丢弃，订阅照常存活。
//     客户端只会少几帧流式片段，回合结束时由权威帧补齐终态。
//   - 不可丢弃的权威帧：条数或字节超过**硬上限**才终止订阅——那种情况说明
//     客户端已经彻底不读了，继续留只会让内存无界增长。未超硬上限时必投。
//
// 队列容量取硬上限条数，因此权威帧在硬上限内一定有位置，投递是非阻塞的：
// 全程不持锁等待，Pi 的输出绝不会被子订阅者拖住。
func (w *Worker) publishLocked(event string, data any) {
	w.seq++
	message := protocol.Message{Version: 1, Kind: "event", SessionID: w.id, StreamID: "worker", Epoch: w.epoch, Seq: w.seq, Event: event, Data: data}
	b, err := json.Marshal(message)
	if err != nil {
		// 单条事件序列化失败不应影响会话本身，记为控制事件并继续。
		w.seq--
		return
	}
	n := int64(len(b))
	if w.cfg.Metrics != nil {
		w.cfg.Metrics.EventPublished()
	}
	droppable := droppableEvent(data)
	for s := range w.subs {
		if droppable {
			// 软上限：条数或字节任一超了就丢这一帧，订阅照常存活。
			if len(s.ch) >= w.softLimitLocked() || s.bytes.Load()+n > int64(w.cfg.SubscriberBytes) {
				w.dropFrameLocked(s)
				continue
			}
			select {
			case s.ch <- queuedEvent{message, n}:
				s.bytes.Add(n)
			default:
				w.dropFrameLocked(s)
			}
			continue
		}
		// 权威帧：硬上限（条数或字节）内必投；超了说明读端已停止读取。
		if len(s.ch) >= w.hardLimitLocked() || s.bytes.Load()+n > int64(w.hardLimitBytesLocked()) {
			w.dropSubscriberLocked(s)
			continue
		}
		select {
		case s.ch <- queuedEvent{message, n}:
			s.bytes.Add(n)
		default:
			// 容量即硬上限条数，走到这里说明上面的条数判断与实际不符
			// （并发读端刚好取走又填满的极端竞态）；按终止处理，绝不等待。
			w.dropSubscriberLocked(s)
		}
	}
}

// dropFrameLocked 记录一次「可丢帧被丢弃」。订阅不受影响，仅计数。
func (w *Worker) dropFrameLocked(s *Subscription) {
	s.dropped.Add(1)
	if w.cfg.Metrics != nil {
		w.cfg.Metrics.EventDropped()
	}
}

// dropSubscriberLocked 终止一个订阅：权威帧积压到硬上限说明读端已停止读取。
// 记录原因并关闭通道，订阅 goroutine 读到关闭即上报。调用方必须已持有 w.mu。
func (w *Worker) dropSubscriberLocked(s *Subscription) {
	delete(w.subs, s)
	s.dropReason.Store(DropReasonQueueFull)
	close(s.ch)
	if w.cfg.Metrics != nil {
		w.cfg.Metrics.EventDropped()
	}
}

// softLimitLocked 返回可丢帧的条数软上限（配置缺省时兜底）。
func (w *Worker) softLimitLocked() int {
	if w.cfg.SubscriberMessages > 0 {
		return w.cfg.SubscriberMessages
	}
	return 32
}

// hardLimitLocked 返回权威帧可积压的条数硬上限（配置缺省时兜底）。
func (w *Worker) hardLimitLocked() int {
	if w.cfg.SubscriberHardLimitMessages > 0 {
		return w.cfg.SubscriberHardLimitMessages
	}
	return 4096
}

// hardLimitBytesLocked 返回权威帧可积压的字节硬上限（配置缺省时兜底）。
// 条数硬上限单独不够：message_end 之类携带整条消息，条数不多也可能很占内存。
func (w *Worker) hardLimitBytesLocked() int {
	if w.cfg.SubscriberHardLimitBytes > 0 {
		return w.cfg.SubscriberHardLimitBytes
	}
	return 16 << 20
}

// event 处理来自 Pi 的原始事件，更新运行状态并转发给订阅者。
func (w *Worker) event(raw json.RawMessage) {
	var ev struct {
		Type     string   `json:"type"`
		ID       string   `json:"id"`
		Method   string   `json:"method"`
		Steering []string `json:"steering"`
		FollowUp []string `json:"followUp"`
	}
	if json.Unmarshal(raw, &ev) != nil {
		return
	}
	// 汉化 pi-goal-x 的界面文案（状态行/通知/对话框）。只改命中的文案，未命中的
	// 原样放行。放在取锁之前做，避免持锁做一次 JSON 往返；快照与增量会用同一份
	// 译文，两处显示不会不一致。
	if ev.Type == "extension_ui_request" {
		if localized, ok := goal.LocalizeUIRequest(raw); ok {
			raw = localized
		}
	}
	// Pi 改名后只把一条 session_info 追加到会话文件尾部，而桥的会话索引靠
	// 「顶层目录戳」判新鲜度——子目录内文件的追加既不改顶层文件数、也不改任何
	// 顶层条目的 mtime，索引看不见这次写入、会继续复用缓存标题。Pi 为此发出
	// session_info_changed（rpc-mode 把它透传到事件流），这里据此主动失效索引，
	// 让下一次列表重建并读回新标题。放在取 worker 锁之前：它与 worker 状态无关，
	// 且 Pi 是「先落盘再发事件」，此刻文件已含新名字。
	if ev.Type == "session_info_changed" && w.cfg.Store != nil {
		w.cfg.Store.NoteExternalRename()
	}
	w.mu.Lock()
	switch ev.Type {
	case "agent_start", "compaction_start", "auto_retry_start", "summarization_retry_scheduled":
		w.active = true
		w.status = statusRunning
		w.lastActivity = time.Now()
	case "agent_settled":
		w.active = false
		w.uncertain = false
		if !w.waitingInput {
			w.status = statusIdle
		}
		w.lastActivity = time.Now()
	case "queue_update":
		w.queued = len(ev.Steering)+len(ev.FollowUp) > 0
	}
	// 扩展 UI 分两类：需要人工输入的才登记为等待中，
	// 无需回执的（setStatus/setWidget/notify/setTitle/set_editor_text）
	// 必须直接转发，否则它们会被当成待回复对话，
	// 让 worker 永久停在 waiting_input 并挡住空闲回收。
	//
	// 登记必须排在体积上限检查之前：超大的 extension_ui_request 也要先
	// 占住对话，否则 Pi 在等回执而桥根本没有记录，扩展永久挂起（B67）。
	if ev.Type == "extension_ui_request" && needsDialogResponse(ev.Method) {
		if _, tracked := w.pendingDialogs[ev.ID]; !tracked {
			if len(w.pendingDialogs) >= w.cfg.MaxDialogs {
				// 超出上限时明确取消，避免 Pi 永久挂起。
				_ = w.client.Notify(map[string]any{"type": "extension_ui_response", "id": ev.ID, "cancelled": true})
				w.publishLocked("pi.event", map[string]any{"type": ev.Type, "id": ev.ID, "method": ev.Method, "reason": "对话数量超过上限，已取消"})
				w.mu.Unlock()
				return
			}
			w.pendingDialogs[ev.ID] = raw
			w.dialogOpened[ev.ID] = time.Now()
			w.waitingInput = true
			w.status = statusWaitingInput
		}
	}
	// 扩展状态行（setStatus）由 worker 自己记一份快照：它只在页面
	// 初次加载与重订阅时用来补齐，WS 增量始终是实时路径。挂在 worker 上
	// 意味着旧进程的状态不会串到新会话，也不会因无浏览器订阅而漏记（B36）。
	if ev.Type == "extension_ui_request" && ev.Method == "setStatus" {
		var st struct {
			StatusKey  string `json:"statusKey"`
			StatusText string `json:"statusText"`
		}
		if json.Unmarshal(raw, &st) == nil {
			w.applyStatusLocked(st.StatusKey, st.StatusText)
		}
	}
	if len(raw) > w.cfg.EventBytes {
		// 单条事件超过体积上限，无法转发：实时层缺了这一段，客户端必须重读历史。
		// 与补发无关（补发已移除），这是「实时流不再完整」的独立信号。
		w.publishLocked("bridge.event_omitted", map[string]any{"type": ev.Type, "reason": "事件体积超过上限"})
		w.mu.Unlock()
		return
	}
	w.publishLocked("pi.event", raw)
	w.mu.Unlock()
}

// maxStatusKeys 是单 worker 能保存的扩展状态行数上限。
// 与传输层老实现一致：64 条足够多个插件共存，且保证有界。
const maxStatusKeys = 64

// applyStatusLocked 更新扩展状态快照；空文本表示插件清除了该行。
// 调用方必须已持有 w.mu。
func (w *Worker) applyStatusLocked(key, text string) {
	if key == "" || len(key) > 128 || len(text) > 4096 {
		return
	}
	if w.extStatuses == nil {
		w.extStatuses = map[string]string{}
	}
	if text == "" {
		delete(w.extStatuses, key)
		return
	}
	if _, exists := w.extStatuses[key]; !exists && len(w.extStatuses) >= maxStatusKeys {
		// 达到上限时淘汰 key 最小的一项，行为确定（map 遍历无序）。
		keys := make([]string, 0, len(w.extStatuses))
		for k := range w.extStatuses {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		delete(w.extStatuses, keys[0])
	}
	w.extStatuses[key] = text
}

// ExtensionStatuses 返回该 worker 的扩展状态快照副本与它所属的 epoch。
// epoch 让调用方把快照与订阅确认对应起来：旧 worker 的快照不会被当成
// 当前会话的状态（B36）。
func (w *Worker) ExtensionStatuses() (string, map[string]string) {
	w.mu.Lock()
	defer w.mu.Unlock()
	out := make(map[string]string, len(w.extStatuses))
	for k, v := range w.extStatuses {
		out[k] = v
	}
	return w.epoch, out
}

// dialogMethods 是需要客户端回复的扩展 UI 方法。
// 与 Pi RPC 模式的 createExtensionUIContext 一致：
// select/confirm/input/editor 会阻塞等结果，其余都是 fire-and-forget。
var dialogMethods = map[string]struct{}{
	"select": {}, "confirm": {}, "input": {}, "editor": {},
}

// needsDialogResponse 判断某个扩展 UI 方法是否期待回执。
func needsDialogResponse(method string) bool {
	_, ok := dialogMethods[method]
	return ok
}

// call 向 Pi 发送命令。mutation 标记有副作用的命令，结果不明时置为待确认。
func (w *Worker) call(ctx context.Context, method string, fields map[string]any, mutation bool) (json.RawMessage, error) {
	w.mu.Lock()
	if w.closing {
		w.mu.Unlock()
		return nil, protocol.E("worker_exited", "工作进程正在关闭")
	}
	w.pending++
	if mutation {
		w.lastActivity = time.Now()
	}
	w.mu.Unlock()
	defer func() { w.mu.Lock(); w.pending--; w.mu.Unlock() }()
	data, err := w.client.Call(ctx, method, fields)
	if err != nil {
		var unknown *pi.UnknownOutcome
		var re *pi.RPCError
		switch {
		case errors.As(err, &unknown):
			if mutation {
				w.mu.Lock()
				w.uncertain = true
				w.mu.Unlock()
				return nil, protocol.E("outcome_unknown", "Pi 可能已接受该命令，请勿自动重试")
			}
			return nil, protocol.E("timeout", "暂时无法获取 Pi 状态")
		case errors.As(err, &re):
			return nil, protocol.E("pi_error", re.Message)
		case errors.Is(err, pi.ErrLimit):
			return nil, protocol.E("limit_exceeded", "Pi 在途命令过多")
		default:
			return nil, protocol.E("worker_exited", "Pi RPC 不可用")
		}
	}
	return data, nil
}

// State 查询 Pi 状态，并确认会话身份没有被意外改变。
// 只有这条路径会做身份校验；身份变更类命令必须用 stateAfterRebind。
func (w *Worker) State(ctx context.Context) (State, error) {
	state, err := w.stateAfterRebind(ctx)
	if err != nil {
		return State{}, err
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.id != "" && w.id != state.SessionID {
		return State{}, protocol.E("conflict", "Pi 改变了会话身份，请停止该工作进程")
	}
	return state, nil
}

// stateAfterRebind 读取状态但不校验身份。
// fork/clone/switch/new 之后 Pi 的会话 ID 本来就会变，
// 那些命令靠它拿到新身份，再交给 Manager.Rebind 原子入表。
func (w *Worker) stateAfterRebind(ctx context.Context) (State, error) {
	w.mu.Lock()
	seq := w.seq
	w.mu.Unlock()
	raw, err := w.call(ctx, "get_state", nil, false)
	if err != nil {
		return State{}, err
	}
	var state State
	if json.Unmarshal(raw, &state) != nil || !sessions.ValidID(state.SessionID) {
		return State{}, protocol.E("pi_error", "Pi 返回的状态无效")
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	if seq == w.seq {
		w.active = state.IsStreaming || state.IsCompacting
		w.queued = state.PendingMessageCount > 0
	}
	return state, nil
}

// Prompt 发送提示词；返回只代表 Pi 已接受，不代表任务完成。
func (w *Worker) Prompt(ctx context.Context, text, behavior string, images []map[string]any) error {
	if text == "" {
		return protocol.E("invalid_params", "提示词不能为空")
	}
	if behavior != "" && behavior != "steer" && behavior != "followUp" {
		return protocol.E("invalid_params", "streamingBehavior 无效")
	}
	fields := messageFields(text, images)
	if behavior != "" {
		fields["streamingBehavior"] = behavior
	}
	_, err := w.call(ctx, "prompt", fields, true)
	return err
}

// messageFields 组装 prompt/steer/follow_up 的公共字段。
// 图片为空时不带 images 键，避免给 Pi 发空数组。
func messageFields(text string, images []map[string]any) map[string]any {
	fields := map[string]any{"message": text}
	if len(images) > 0 {
		fields["images"] = images
	}
	return fields
}

// Abort 先清空队列再中止，否则 abort 之后队列里的消息会继续执行。
func (w *Worker) Abort(ctx context.Context) (json.RawMessage, error) {
	queue, err := w.call(ctx, "clear_queue", nil, true)
	if err != nil {
		return nil, err
	}
	_, err = w.call(ctx, "abort", nil, true)
	if err == nil {
		w.mu.Lock()
		w.active = false
		w.queued = false
		w.uncertain = false
		w.status = statusIdle
		w.lastActivity = time.Now()
		w.mu.Unlock()
	}
	return queue, err
}

// Stop 主动停止工作进程；默认拒绝仍在忙的会话，force 必须显式。
// Stop 停止工作进程。force 为假时若仍在忙则拒绝并提示必须显式强停。
// force 是协议字段（session.stop 的入参），因此保留这个名字。
func (w *Worker) Stop(force bool) error { return w.stop(force, false) }

// stopIfIdle 只在空闲达到 IdleTimeout 时才停止，由回收器调用。
// 与 Stop 分开命名：以前回收器写的是 stop(false, true)，
// 两个相邻布尔读不出哪个是 force、哪个是 idleOnly。
func (w *Worker) stopIfIdle() error { return w.stop(false, true) }

// stop 执行分级停止：关闭 stdin、SIGTERM、SIGKILL，每段都有宽限期。
// 它是 Stop 与 stopIfIdle 的共同实现，请从上面两个具名入口调用。
func (w *Worker) stop(force, idleOnly bool) error {
	w.mu.Lock()
	if w.closing {
		// 已有停止流程在跑（或已跑完）。不能无条件等 done：
		// 第一次强停超时后进程可能永远不退出，那时 done 永不关闭，
		// 而调用者是回复 session.stop 的请求协程——它会连同请求号
		// 一起永久挂住（B50）。改用同一份预算作为上限。
		deadline := w.stopDeadline
		w.mu.Unlock()
		return w.awaitStopped(deadline)
	}
	if !force && w.busyLocked() {
		w.mu.Unlock()
		return protocol.E("busy", "工作进程仍在忙，必须显式使用 force")
	}
	if idleOnly && time.Since(w.lastActivity) < w.cfg.IdleTimeout {
		w.mu.Unlock()
		return nil
	}
	w.closing = true
	w.status = statusStopping
	// 先取消所有待回复对话，否则扩展会在进程退出前一直等待人工输入。
	dialogs := make([]string, 0, len(w.pendingDialogs))
	for id := range w.pendingDialogs {
		dialogs = append(dialogs, id)
	}
	w.pendingDialogs = map[string]json.RawMessage{}
	w.dialogOpened = map[string]time.Time{}
	w.waitingInput = false
	// 预算与下面的步骤数同源，不另写常量——否则改了步骤就会漂。
	steps := w.stopSteps()
	w.stopDeadline = time.Now().Add(time.Duration(len(steps)) * w.cfg.StopGrace)
	w.publishLocked("bridge.worker_state", w.infoLocked())
	w.mu.Unlock()
	for _, id := range dialogs {
		_ = w.client.Notify(map[string]any{"type": "extension_ui_response", "id": id, "cancelled": true})
	}
	for _, step := range steps {
		step.act()
		select {
		case <-w.done:
			return nil
		case <-time.After(w.cfg.StopGrace):
		}
	}
	return protocol.E("timeout", "强杀后工作进程仍未退出")
}

// stopStep 是分级停止的一步：先发出动作，再等一个宽限期。
// 拆成数据是为了让「总预算 = 步骤数 × 宽限期」由结构保证，
// 而不是靠两处各自维护的数字对齐。
// 最后一步超时才算失败：进程在 SIGKILL 之后仍不退出，桥已经无能为力。
type stopStep struct {
	act func()
}

func (w *Worker) stopSteps() []stopStep {
	return []stopStep{
		{act: func() { w.client.CloseInput() }},
		{act: func() { signalGroup(w.cmd, false) }},
		{act: func() {
			signalGroup(w.cmd, true)
			w.client.Close()
		}},
	}
}

// awaitStopped 等进程退出，但不越过第一次停止流程的总预算。
// 预算已耗尽时不再干等：桥已经把三档信号都发过了。
func (w *Worker) awaitStopped(deadline time.Time) error {
	select {
	case <-w.done:
		return nil
	default:
	}
	remaining := time.Until(deadline)
	if remaining <= 0 {
		return protocol.E("timeout", "停止流程已超时，工作进程仍未退出")
	}
	timer := time.NewTimer(remaining)
	defer timer.Stop()
	select {
	case <-w.done:
		return nil
	case <-timer.C:
		return protocol.E("timeout", "停止流程已超时，工作进程仍未退出")
	}
}

// launch 按运维配置启动 Pi 子进程，并接管其 stdio。
// 只接受本机配置参数，不把可执行文件路径或额外 CLI 参数暴露给网络请求。
func launch(cfg Config, cwd, file string) (*Worker, error) {
	epoch := make([]byte, 16)
	if _, err := rand.Read(epoch); err != nil {
		return nil, err
	}
	args := append([]string{}, cfg.PrefixArgs...)
	args = append(args, "--mode", "rpc", "--offline", "--no-approve", "--session-dir", cfg.Store.Dir())
	if file != "" {
		args = append(args, "--session", file)
	}
	// 桥内扩展（会话内跳转）用显式 -e 下发：它不依赖 --extensions，
	// 在禁用扩展发现的实例上同样可用（-e 路径不受 --no-extensions 影响）。
	if cfg.NavigateExt != "" {
		args = append(args, "-e", cfg.NavigateExt)
	}
	// 桥内捕获扩展同样用显式 -e 下发（不受 --no-extensions 影响）。
	if cfg.CaptureExt != "" {
		args = append(args, "-e", cfg.CaptureExt)
	}
	// 桥内工具集扩展：会话启动时把全部已注册工具设为激活（含默认关闭的
	// grep/find/ls 与插件工具），因此不能用 Pi 的 --tools 白名单（见 toolsext.go）。
	if cfg.ToolsExt != "" {
		args = append(args, "-e", cfg.ToolsExt)
	}
	// 桥内配置重载扩展：同样用显式 -e 下发（不受 --no-extensions 影响）。
	if cfg.ReloadExt != "" {
		args = append(args, "-e", cfg.ReloadExt)
	}
	if !cfg.Extensions {
		args = append(args, "--no-extensions", "--no-skills", "--no-prompt-templates", "--no-themes", "--no-context-files")
	}
	cmd := exec.Command(cfg.Binary, args...)
	cmd.Dir = cwd
	env := workerBaseEnv(os.Environ(), cfg.Env, cfg.AgentDir)
	navResultPath := ""
	if cfg.NavigateExt != "" && cfg.NavigateResultDir != "" {
		// 每个 worker 一份结果文件：并发 worker 共用一份会互相覆盖。
		// 变量名不能用 PI_BRIDGE_ 前缀：childenv.Filter 会把它当作桥凭据剥掉，
		// 子进程就再也读不到结果路径了。
		navResultPath = filepath.Join(cfg.NavigateResultDir, hex.EncodeToString(epoch)+".json")
		env = append(env, "PI_WEBUI_NAV_RESULT="+navResultPath)
	}
	if cfg.CaptureExt != "" && cfg.CaptureResultDir != "" {
		// 按会话 id 写入结果目录，扩展与桥对同一份目录达成一致。
		env = append(env, "PI_WEBUI_CAPTURE_DIR="+cfg.CaptureResultDir)
	}
	reloadResultPath := ""
	if cfg.ReloadExt != "" && cfg.ReloadResultDir != "" {
		// 每个 worker 一份结果文件（同跳转扩展的理由：并发会互相覆盖）。
		reloadResultPath = filepath.Join(cfg.ReloadResultDir, hex.EncodeToString(epoch)+".json")
		env = append(env, "PI_WEBUI_RELOAD_RESULT="+reloadResultPath)
	}
	cmd.Env = childenv.Filter(env)
	if err := prepareProcess(cmd); err != nil {
		return nil, err
	}
	inR, inW, err := os.Pipe()
	if err != nil {
		return nil, err
	}
	outR, outW, err := os.Pipe()
	if err != nil {
		inR.Close()
		inW.Close()
		return nil, err
	}
	null, err := os.OpenFile(os.DevNull, os.O_WRONLY, 0)
	if err != nil {
		inR.Close()
		inW.Close()
		outR.Close()
		outW.Close()
		return nil, err
	}
	// stderr 落点：配了 WorkerLog 就写进有界轮转文件，否则退回 /dev/null
	// （老行为：进程级报错不进日志）。
	//
	// 必须先把 Writer 准备好再 Start：exec 会在 Start 时把该 fd 交给子进程，
	// 之后子进程的任何写入都经它成行落到日志里。
	var stderr io.Writer = null
	var logWriter *workerLogWriter
	tag := hex.EncodeToString(epoch)[:8]
	if cfg.WorkerLog != nil {
		logWriter = cfg.WorkerLog.Writer(tag)
		stderr = logWriter
	}
	cmd.Stdin = inR
	cmd.Stdout = outW
	cmd.Stderr = stderr
	if err = cmd.Start(); err != nil {
		inR.Close()
		inW.Close()
		outR.Close()
		outW.Close()
		null.Close()
		if logWriter != nil {
			_ = logWriter.Close()
		}
		return nil, protocol.E("worker_exited", fmt.Sprintf("无法启动 Pi 可执行文件：%T", err))
	}
	inR.Close()
	outW.Close()
	null.Close()
	w := &Worker{
		cfg:            cfg,
		epoch:          hex.EncodeToString(epoch),
		cwd:            cwd,
		status:         statusStarting,
		cmd:            cmd,
		done:           make(chan struct{}),
		lastActivity:   time.Now(),
		subs:           map[*Subscription]struct{}{},
		pendingDialogs: map[string]json.RawMessage{},
		dialogOpened:   map[string]time.Time{},
		store:          cfg.Store,
		navResultPath:  navResultPath,
		logWriter:      logWriter,
	}
	if cfg.CaptureExt != "" && cfg.CaptureResultDir != "" {
		w.captureResultDir = cfg.CaptureResultDir
	}
	if reloadResultPath != "" {
		w.reloadResultPath = reloadResultPath
	}
	w.owner = nil // 由 Manager.Start 在入表前赋值
	w.client = pi.New(inW, outR, cfg.MaxFrame, w.event)
	w.client.Start()
	processDone := make(chan error, 1)
	go func() { processDone <- cmd.Wait() }()
	go func() {
		var exitErr error
		select {
		case exitErr = <-processDone:
		case <-w.client.Done():
			signalGroup(cmd, false)
			select {
			case exitErr = <-processDone:
			case <-time.After(cfg.StopGrace):
				signalGroup(cmd, true)
				exitErr = <-processDone
			}
		}
		// 主进程退出后，子孙进程可能仍持有管道；只回收它自己的进程组。
		signalGroup(cmd, true)
		select {
		case <-w.client.Done():
		case <-time.After(cfg.StopGrace):
			w.client.Close()
		}
		w.mu.Lock()
		w.active = false
		w.queued = false
		w.uncertain = false
		w.waitingInput = false
		w.closing = true
		// 退出协程自己置 closing 时也要给一个预算：否则并发进来的 Stop 看到
		// closing=true 却拿着零值 stopDeadline，会立刻谎报 timeout——而进程
		// 其实马上就要退出（done 就在下面几行关闭）。
		if w.stopDeadline.IsZero() {
			w.stopDeadline = time.Now().Add(cfg.StopGrace)
		}
		w.status = statusStopped
		if exitErr != nil {
			w.status = statusFailed
		}
		w.publishLocked("bridge.worker_state", w.infoLocked())
		for s := range w.subs {
			delete(w.subs, s)
			close(s.ch)
		}
		w.mu.Unlock()
		if cfg.Metrics != nil {
			cfg.Metrics.WorkerExited()
		}
		if navResultPath != "" {
			// 结果文件只服务于活着的 worker，进程退出即清理。
			_ = os.Remove(navResultPath)
		}
		// cmd.Wait 返回时 exec 的 stderr 拷贝协程已结束，之后不再有 Write；
		// 此时关闭可安全冲刷「没有换行结尾」的尾串（那往往是最后的报错）。
		if w.logWriter != nil {
			_ = w.logWriter.Close()
		}
		close(w.done)
	}()
	return w, nil
}

// workerBaseEnv 组装 Pi 子进程的基础环境（桥凭据过滤仍由调用方经 childenv.Filter 完成）。
// 在宿主与 cfg.Env 均未显式声明 MALLOC_ARENA_MAX 时默认设为 2，抑制 Linux glibc 多核
// malloc arena 膨胀（实测 25 MB 会话下可减少约 70 MB RSS，且不限制总内存上限）。
func workerBaseEnv(hostEnv, extraEnv []string, agentDir string) []string {
	env := make([]string, 0, len(hostEnv)+len(extraEnv)+6)
	env = append(env, hostEnv...)
	env = append(env, extraEnv...)
	env = withDefaultEnv(env, "MALLOC_ARENA_MAX", "2")
	env = append(env, "PI_CODING_AGENT_DIR="+agentDir, "PI_OFFLINE=1")
	return env
}

// withDefaultEnv 在环境列表中尚无 key 时追加默认值；调用方若已显式声明（含空值）则保持不变。
func withDefaultEnv(env []string, key, value string) []string {
	prefix := key + "="
	for _, entry := range env {
		if strings.HasPrefix(entry, prefix) {
			return env
		}
	}
	return append(env, prefix+value)
}

// nowUTC 返回当前 UTC 时间，集中一处便于测试替换。
func nowUTC() time.Time { return time.Now().UTC() }

// EventForTest 供测试直接注入一条 Pi 事件，验证扩展 UI 分类逻辑。
func (w *Worker) EventForTest(raw json.RawMessage) { w.event(raw) }
