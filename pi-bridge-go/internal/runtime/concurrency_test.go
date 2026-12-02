package runtime

import (
	"context"
	"errors"
	"testing"
	"time"

	"pi-bridge-go/internal/protocol"
)

func hasWorker(m *Manager, id string) bool {
	w, err := m.Get(id)
	return err == nil && w != nil
}

func TestMaxWorkers为零时不限制并发(t *testing.T) {
	m, cwd := newTestManager(t, func(cfg *Config) {
		cfg.MaxWorkers = 0
		cfg.IdleTimeout = 5 * time.Minute
	})
	ctx := context.Background()
	ids := []string{"sess-u1", "sess-u2", "sess-u3", "sess-u4", "sess-u5"}
	for _, id := range ids {
		t.Setenv("FAKE_PI_SESSION_ID", id)
		if _, err := m.Start(ctx, "", cwd); err != nil {
			t.Fatalf("MaxWorkers=0 时启动 %s 失败: %v", id, err)
		}
	}
	if got := len(m.List()); got != len(ids) {
		t.Fatalf("期望 5 个并发工作进程全部存活，实际 %d", got)
	}
}

func TestMaxWorkers满额时优先淘汰最久空闲进程(t *testing.T) {
	m, cwd := newTestManager(t, func(cfg *Config) {
		cfg.MaxWorkers = 2
		cfg.IdleTimeout = 5 * time.Minute
	})
	ctx := context.Background()

	t.Setenv("FAKE_PI_SESSION_ID", "sess-old")
	wOld, err := m.Start(ctx, "", cwd)
	if err != nil {
		t.Fatalf("启动 sess-old 失败: %v", err)
	}
	t.Setenv("FAKE_PI_SESSION_ID", "sess-new")
	wNew, err := m.Start(ctx, "", cwd)
	if err != nil {
		t.Fatalf("启动 sess-new 失败: %v", err)
	}

	// 明确拉开空闲时间，避免快机器上时间戳相同导致顺序不确定。
	now := time.Now()
	wOld.mu.Lock()
	wOld.lastActivity = now.Add(-10 * time.Second)
	wOld.mu.Unlock()
	wNew.mu.Lock()
	wNew.lastActivity = now.Add(-1 * time.Second)
	wNew.mu.Unlock()

	t.Setenv("FAKE_PI_SESSION_ID", "sess-third")
	wThird, err := m.Start(ctx, "", cwd)
	if err != nil {
		t.Fatalf("存在空闲进程时启动 sess-third 应通过淘汰空闲成功，实际报错: %v", err)
	}
	if wThird.Info().SessionID != "sess-third" {
		t.Fatalf("新会话 ID 异常: %+v", wThird.Info())
	}
	if hasWorker(m, "sess-old") {
		t.Fatal("最久空闲的 sess-old 应已被淘汰")
	}
	if !hasWorker(m, "sess-new") || !hasWorker(m, "sess-third") {
		t.Fatalf("期望保留 sess-new 与 sess-third，实际列表: %+v", m.List())
	}
}

func TestMaxWorkers满额且存在繁忙进程时不误杀繁忙进程(t *testing.T) {
	m, cwd := newTestManager(t, func(cfg *Config) {
		cfg.MaxWorkers = 2
		cfg.IdleTimeout = 5 * time.Minute
	})
	ctx := context.Background()

	t.Setenv("FAKE_PI_SESSION_ID", "sess-busy")
	wBusy, err := m.Start(ctx, "", cwd)
	if err != nil {
		t.Fatalf("启动 sess-busy 失败: %v", err)
	}
	t.Setenv("FAKE_PI_SESSION_ID", "sess-idle")
	wIdle, err := m.Start(ctx, "", cwd)
	if err != nil {
		t.Fatalf("启动 sess-idle 失败: %v", err)
	}

	// sess-busy 虽更早活跃但处于繁忙状态，必须跳过并淘汰空闲的 sess-idle。
	now := time.Now()
	wBusy.mu.Lock()
	wBusy.lastActivity = now.Add(-30 * time.Second)
	wBusy.active = true
	wBusy.mu.Unlock()
	wIdle.mu.Lock()
	wIdle.lastActivity = now.Add(-1 * time.Second)
	wIdle.mu.Unlock()

	t.Setenv("FAKE_PI_SESSION_ID", "sess-next")
	if _, err := m.Start(ctx, "", cwd); err != nil {
		t.Fatalf("存在空闲进程 sess-idle 时应成功启动 sess-next: %v", err)
	}
	if !hasWorker(m, "sess-busy") {
		t.Fatal("繁忙进程 sess-busy 不得被淘汰")
	}
	if hasWorker(m, "sess-idle") {
		t.Fatal("空闲进程 sess-idle 应被淘汰")
	}
	if !hasWorker(m, "sess-next") {
		t.Fatal("新进程 sess-next 应在表中")
	}
	// 释放测试人为置位的 active，确保 t.Cleanup 关闭流畅。
	wBusy.mu.Lock()
	wBusy.active = false
	wBusy.mu.Unlock()
}

func TestMaxWorkers满额且全员繁忙时返回limit_exceeded(t *testing.T) {
	m, cwd := newTestManager(t, func(cfg *Config) {
		cfg.MaxWorkers = 2
		cfg.IdleTimeout = 5 * time.Minute
	})
	ctx := context.Background()

	t.Setenv("FAKE_PI_SESSION_ID", "sess-b1")
	w1, err := m.Start(ctx, "", cwd)
	if err != nil {
		t.Fatalf("启动 sess-b1 失败: %v", err)
	}
	t.Setenv("FAKE_PI_SESSION_ID", "sess-b2")
	w2, err := m.Start(ctx, "", cwd)
	if err != nil {
		t.Fatalf("启动 sess-b2 失败: %v", err)
	}
	w1.mu.Lock()
	w1.active = true
	w1.mu.Unlock()
	w2.mu.Lock()
	w2.active = true
	w2.mu.Unlock()
	defer func() {
		w1.mu.Lock()
		w1.active = false
		w1.mu.Unlock()
		w2.mu.Lock()
		w2.active = false
		w2.mu.Unlock()
	}()

	t.Setenv("FAKE_PI_SESSION_ID", "sess-b3")
	_, err = m.Start(ctx, "", cwd)
	var pe *protocol.Error
	if !errors.As(err, &pe) || pe.Code != "limit_exceeded" {
		t.Fatalf("全员繁忙时应返回 limit_exceeded，实际: %v", err)
	}
	if got := len(m.List()); got != 2 {
		t.Fatalf("两个繁忙进程应保持存活，实际数量: %d", got)
	}
}

func TestMaxWorkers满额时无效请求不淘汰空闲进程(t *testing.T) {
	m, cwd := newTestManager(t, func(cfg *Config) {
		cfg.MaxWorkers = 1
		cfg.IdleTimeout = 5 * time.Minute
	})
	ctx := context.Background()

	t.Setenv("FAKE_PI_SESSION_ID", "sess-keep")
	if _, err := m.Start(ctx, "", cwd); err != nil {
		t.Fatalf("启动 sess-keep 失败: %v", err)
	}
	_, err := m.Start(ctx, "no-such-session", cwd)
	var pe *protocol.Error
	if !errors.As(err, &pe) || pe.Code != "not_found" {
		t.Fatalf("不存在的会话应返回 not_found，实际: %v", err)
	}
	if !hasWorker(m, "sess-keep") {
		t.Fatal("无效的 Start 请求不应淘汰已有的空闲进程")
	}
}
