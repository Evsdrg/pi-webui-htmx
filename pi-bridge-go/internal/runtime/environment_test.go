package runtime

import (
	"context"
	"os"
	"strings"
	"testing"
)

func Test工作进程不继承桥凭据(t *testing.T) {
	t.Setenv("PI_BRIDGE_TOKEN", "fixture-secret")
	t.Setenv("PI_RELAY_KEY", "fixture-secret")
	t.Setenv("TEST_PI_API_KEY", "business-key")
	manager, cwd := newTestManager(t, func(cfg *Config) {
		cfg.Env = append(cfg.Env, "PI_BRIDGE_DEVICE_TOKEN=fixture-secret", "FAKE_PI_FORBID_ENV=PI_BRIDGE_TOKEN,PI_BRIDGE_DEVICE_TOKEN,PI_RELAY_KEY", "FAKE_PI_REQUIRE_ENV=TEST_PI_API_KEY")
	})
	if _, err := manager.Start(context.Background(), "", cwd); err != nil {
		t.Fatalf("子进程环境断言失败：%v", err)
	}
}

func Test工作进程默认设置MallocArenaMax且允许覆盖(t *testing.T) {
	countKey := func(env []string, key string) []string {
		prefix := key + "="
		var vals []string
		for _, item := range env {
			if strings.HasPrefix(item, prefix) {
				vals = append(vals, strings.TrimPrefix(item, prefix))
			}
		}
		return vals
	}

	t.Run("缺省时补齐默认值为2", func(t *testing.T) {
		env := workerBaseEnv([]string{"PATH=/usr/bin"}, nil, "/tmp/agent")
		got := countKey(env, "MALLOC_ARENA_MAX")
		if len(got) != 1 || got[0] != "2" {
			t.Fatalf("期望 MALLOC_ARENA_MAX=[2]，实际 %v", got)
		}
		if gotDir := countKey(env, "PI_CODING_AGENT_DIR"); len(gotDir) != 1 || gotDir[0] != "/tmp/agent" {
			t.Fatalf("期望 PI_CODING_AGENT_DIR=[/tmp/agent]，实际 %v", gotDir)
		}
		if gotOff := countKey(env, "PI_OFFLINE"); len(gotOff) != 1 || gotOff[0] != "1" {
			t.Fatalf("期望 PI_OFFLINE=[1]，实际 %v", gotOff)
		}
	})

	t.Run("宿主环境已设置时保留原值", func(t *testing.T) {
		env := workerBaseEnv([]string{"PATH=/usr/bin", "MALLOC_ARENA_MAX=4"}, nil, "/tmp/agent")
		got := countKey(env, "MALLOC_ARENA_MAX")
		if len(got) != 1 || got[0] != "4" {
			t.Fatalf("期望保留宿主值 [4]，实际 %v", got)
		}
	})

	t.Run("cfg.Env显式设置或置空时保留调用方配置", func(t *testing.T) {
		env := workerBaseEnv([]string{"PATH=/usr/bin"}, []string{"MALLOC_ARENA_MAX=8"}, "/tmp/agent")
		if got := countKey(env, "MALLOC_ARENA_MAX"); len(got) != 1 || got[0] != "8" {
			t.Fatalf("期望保留 cfg.Env 值 [8]，实际 %v", got)
		}
		envEmpty := workerBaseEnv([]string{"PATH=/usr/bin"}, []string{"MALLOC_ARENA_MAX="}, "/tmp/agent")
		if got := countKey(envEmpty, "MALLOC_ARENA_MAX"); len(got) != 1 || got[0] != "" {
			t.Fatalf("期望保留显式空值 [\"\"]，实际 %v", got)
		}
	})

	t.Run("真实子进程启动路径下发MALLOC_ARENA_MAX", func(t *testing.T) {
		// 先用 t.Setenv 注册还原点，再取消设置，确保父进程环境里不含该变量。
		t.Setenv("MALLOC_ARENA_MAX", "")
		if err := os.Unsetenv("MALLOC_ARENA_MAX"); err != nil {
			t.Fatalf("取消父进程 MALLOC_ARENA_MAX 失败：%v", err)
		}
		manager, cwd := newTestManager(t, func(cfg *Config) {
			cfg.Env = append(cfg.Env, "FAKE_PI_REQUIRE_ENV=MALLOC_ARENA_MAX")
		})
		if _, err := manager.Start(context.Background(), "", cwd); err != nil {
			t.Fatalf("子进程未收到默认 MALLOC_ARENA_MAX：%v", err)
		}
	})
}
