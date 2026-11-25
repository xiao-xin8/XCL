// MC 外置登录要用到「离线 UUID」：服务端 online-mode=false 时，UUID 由玩家名
// 按固定规则算出来（Java 的 UUID.nameUUIDFromBytes("OfflinePlayer:" + name)）。
//
// 我们必须算得一模一样，否则同一个玩家在「离线服」和「我们的认证服」里会被当成
// 两个不同的人，皮肤、白名单、统计全对不上。所以这里照抄 Java 的位布局：
// 取 md5，再把版本位改成 3、变体位改成 IETF。
package auth

import (
	"crypto/md5"
	"encoding/hex"
	"strings"
)

// OfflineUUID 返回 32 位小写十六进制、不带连字符的 UUID。
//
// 不带连字符是 Yggdrasil 协议的要求（`id` 字段就是这个形状），
// 需要带连字符的展示形式时用 FormatUUID。
func OfflineUUID(name string) string {
	sum := md5.Sum([]byte("OfflinePlayer:" + name))
	sum[6] = (sum[6] & 0x0f) | 0x30 // version 3
	sum[8] = (sum[8] & 0x3f) | 0x80 // variant IETF
	return hex.EncodeToString(sum[:])
}

// FormatUUID 把 32 位无连字符的 UUID 变成 8-4-4-4-12 的展示形式。
// 输入不像 UUID 时原样返回，别在这里制造新的错误路径。
func FormatUUID(id string) string {
	s := strings.ReplaceAll(id, "-", "")
	if len(s) != 32 {
		return id
	}
	return s[0:8] + "-" + s[8:12] + "-" + s[12:16] + "-" + s[16:20] + "-" + s[20:32]
}

// NormalizeUUID 去掉连字符并转小写，方便比较。
func NormalizeUUID(id string) string {
	return strings.ToLower(strings.ReplaceAll(strings.TrimSpace(id), "-", ""))
}
