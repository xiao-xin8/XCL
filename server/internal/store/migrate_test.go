package store

import (
	"database/sql"
	"path/filepath"
	"testing"

	"github.com/xin-craft/xcl-server/internal/auth"
)

// 线上库是「老结构 + 有数据」，加列必须能就地升级并补齐 UUID。
func TestMigrateAddsUUIDToLegacyDB(t *testing.T) {
	path := filepath.Join(t.TempDir(), "xcl.db")

	// 手工造一个「没有 uuid 列」的老库
	raw, err := sql.Open("sqlite", "file:"+filepath.ToSlash(path))
	if err != nil {
		t.Fatalf("打开原始库：%v", err)
	}
	if _, err := raw.Exec(`CREATE TABLE users (
		id            INTEGER PRIMARY KEY AUTOINCREMENT,
		username      TEXT    NOT NULL COLLATE NOCASE,
		email         TEXT    NOT NULL DEFAULT '',
		password_hash TEXT    NOT NULL,
		created_at    INTEGER NOT NULL,
		last_login_at INTEGER NOT NULL DEFAULT 0,
		banned        INTEGER NOT NULL DEFAULT 0,
		banned_reason TEXT    NOT NULL DEFAULT ''
	)`); err != nil {
		t.Fatalf("建老表：%v", err)
	}
	if _, err := raw.Exec(
		`INSERT INTO users (username, password_hash, created_at) VALUES ('legacy', 'hash', 1)`); err != nil {
		t.Fatalf("插老数据：%v", err)
	}
	_ = raw.Close()

	// 用正式入口打开：应当自动加列并补 UUID
	s, err := Open(path)
	if err != nil {
		t.Fatalf("升级老库：%v", err)
	}
	defer s.Close()

	u, _, err := s.UserByName("legacy")
	if err != nil {
		t.Fatalf("查老账号：%v", err)
	}
	if u.UUID != auth.OfflineUUID("legacy") {
		t.Fatalf("老账号 UUID 应按 offline 规则补齐，实际 %q", u.UUID)
	}

	// 再开一次不能报错（幂等）
	s2, err := Open(path)
	if err != nil {
		t.Fatalf("重复打开应幂等：%v", err)
	}
	_ = s2.Close()
}
