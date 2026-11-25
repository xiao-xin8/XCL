package auth

import (
	"strings"
	"testing"

	"golang.org/x/crypto/bcrypt"
)

// 迁移来的账号是 bcrypt，必须能登；登完要能被识别为「该升级」。
func TestBcryptCompat(t *testing.T) {
	const password = "Migrate#123"
	hash, err := bcrypt.GenerateFromPassword([]byte(password), 10)
	if err != nil {
		t.Fatalf("生成 bcrypt：%v", err)
	}
	encoded := string(hash)
	if !strings.HasPrefix(encoded, "$2") {
		t.Fatalf("bcrypt 哈希应以 $2 开头：%s", encoded)
	}

	if err := VerifyPassword(encoded, password); err != nil {
		t.Fatalf("bcrypt 密码应验证通过：%v", err)
	}
	if err := VerifyPassword(encoded, "wrong"); err == nil {
		t.Fatal("错误密码应被拒")
	}
	if !NeedsRehash(encoded) {
		t.Fatal("bcrypt 应标记为需要重算")
	}

	// argon2id 不应被标记为需要重算
	argonHash, err := HashPassword(password)
	if err != nil {
		t.Fatalf("生成 argon2：%v", err)
	}
	if NeedsRehash(argonHash) {
		t.Fatal("argon2id 不该被判为需要重算")
	}
	if err := VerifyPassword(argonHash, password); err != nil {
		t.Fatalf("argon2 密码应验证通过：%v", err)
	}
}
