// 皮肤/披风这一层的最小基础件：校验、内容寻址存储、textures 属性签名。
//
// 为什么签名这么讲究：Minecraft 客户端拿到 profile 里的 `textures` 属性后，
// 会用 meta 里公布的公钥验 signature。验不过就当这个属性不存在 —— 不报错、
// 不提示，只是继续用默认皮肤。所以「存了图但没签名」在游戏里和「什么都没做」
// 长得一模一样，这也是外置登录最容易卡住的地方。
//
// 协议细节（照 Mojang 的 profile property 约定）：
//   - value = base64(JSON)，不带换行
//   - signature = RSA-SHA1-PKCS1v15 对 value 这段字符串本身 签名
//     （不是对 JSON 签，也不是对摘要签，顺序错一步就废）
package texture

import (
	"bytes"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha1"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	_ "image/png" // 注册 PNG 解码器，供尺寸校验用
	"os"
	"path/filepath"
	"time"
)

var (
	// ErrNotPNG 表示上传的不是合法 PNG。
	ErrNotPNG = errors.New("不是合法的 PNG")
	// ErrBadSize 表示尺寸不符合 Minecraft 的皮肤/披风规格。
	ErrBadSize = errors.New("尺寸不符合要求")
)

// Kind 区分皮肤与披风，两者的尺寸规则不同。
type Kind int

const (
	Skin Kind = iota
	Cape
)

// 尺寸规则：
//   - 皮肤：现代格式是 64 的整数倍正方形（64/128/192/256/512…）；
//     旧格式只接受原尺寸 64×32 —— 128×64 这种「2 倍旧版」客户端会画花，
//     宁可拒掉让重传，也别放进游戏里出洋相。
//   - 披风：64×32 的等比倍数（128×64、512×256、2560×1280 都是常见的高清披风）。
//
// 上限只用来挡住「一眼不是贴图的巨型文件」，不参与兼容性判断：
// 原版客户端只认 64×64 / 64×32，高清要靠 OptiFine 或 HD 皮肤 Mod（512、甚至更高），
// 能不能显示由玩家客户端决定，不该由账号服务替他们拒绝。
const (
	maxSkinSide  = 1024
	maxCapeWidth = 4096
)

// Validate 校验 PNG 与尺寸。返回宽高，方便日志里记下传了什么。
func Validate(kind Kind, data []byte) (int, int, error) {
	cfg, format, err := image.DecodeConfig(bytes.NewReader(data))
	if err != nil || format != "png" {
		return 0, 0, ErrNotPNG
	}
	w, h := cfg.Width, cfg.Height

	if kind == Cape {
		if w%64 == 0 && h%32 == 0 && w/64 == h/32 && w >= 64 && w <= maxCapeWidth {
			return w, h, nil
		}
		return w, h, fmt.Errorf("%w：披风应为 64×32 的等比倍数（最宽 %d），实际 %d×%d",
			ErrBadSize, maxCapeWidth, w, h)
	}

	// 现代格式：正方形，64 的整数倍
	if w == h && w%64 == 0 && w >= 64 && w <= maxSkinSide {
		return w, h, nil
	}
	// 旧格式：只有原尺寸
	if w == 64 && h == 32 {
		return w, h, nil
	}
	return w, h, fmt.Errorf("%w：皮肤应为 64 的整数倍正方形（64~%d）或 64×32，实际 %d×%d",
		ErrBadSize, maxSkinSide, w, h)
}

// Hash 是内容寻址用的地址：sha256 十六进制。
//
// 内容寻址的好处是同一张图传一百次只占一份，并且 URL 天然可以做长缓存
// （内容变了 URL 就变了）。
func Hash(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

// Save 把图片写进 dir/<hash 前两位>/<hash>.png 并返回 hash。
// 已存在则直接返回（同一张图重复上传是常态）。
func Save(dir string, data []byte) (string, error) {
	if dir == "" {
		return "", errors.New("没有配置皮肤存储目录")
	}
	hash := Hash(data)
	sub := filepath.Join(dir, hash[:2])
	if err := os.MkdirAll(sub, 0o755); err != nil {
		return "", fmt.Errorf("创建皮肤目录：%w", err)
	}
	path := filepath.Join(sub, hash+".png")
	if _, err := os.Stat(path); err == nil {
		return hash, nil
	}
	// 先写临时文件再改名：中途失败不会留下半张图被当成「已有」
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, 0o644); err != nil {
		return "", fmt.Errorf("写皮肤文件：%w", err)
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return "", fmt.Errorf("落盘皮肤文件：%w", err)
	}
	return hash, nil
}

// Path 由 hash 反推文件路径（传给静态服务用）。
func Path(dir, hash string) (string, bool) {
	if len(hash) != 64 {
		return "", false
	}
	for _, c := range hash {
		if (c < '0' || c > '9') && (c < 'a' || c > 'f') {
			return "", false // 只接受小写十六进制，顺手挡掉路径穿越
		}
	}
	return filepath.Join(dir, hash[:2], hash+".png"), true
}

// Textures 是一次签名要用的数据，空表示没有。
type Textures struct {
	SkinURL string
	CapeURL string
	// SkinModel 是皮肤模型："" / "default"（steve 宽手臂）或 "slim"（alex 细手臂）。
	//
	// 这个字段不是可选的装饰 —— MC 客户端按它选手臂宽度，
	// 漏写会把 slim 皮肤画成宽手臂（贴图错位、手臂发黑），而且不报任何错。
	// 只有 SKIN 存在时才有意义。
	SkinModel string
}

// Build 生成 profile property 的 value 与 signature。
//
// 没有皮肤也没有披风时返回空串，调用方据此不往 properties 里塞东西 ——
// 塞一个空 textures 反而会让某些客户端画成全黑。
func Build(profileID, profileName string, t Textures, key *rsa.PrivateKey, now time.Time) (string, string, error) {
	if t.SkinURL == "" && t.CapeURL == "" {
		return "", "", nil
	}
	tex := map[string]any{}
	if t.SkinURL != "" {
		skin := map[string]any{"url": t.SkinURL}
		model := t.SkinModel
		if model != "slim" {
			model = "default"
		}
		// Mojang 协议：metadata.model 必须是对象里的一个字段，不能省。
		// 省掉等价于 default，slim 玩家会被画成宽手臂。
		skin["metadata"] = map[string]string{"model": model}
		tex["SKIN"] = skin
	}
	if t.CapeURL != "" {
		tex["CAPE"] = map[string]string{"url": t.CapeURL}
	}
	payload := map[string]any{
		"timestamp":   now.UnixMilli(),
		"profileId":   profileID,
		"profileName": profileName,
		"textures":    tex,
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		return "", "", fmt.Errorf("编码 textures：%w", err)
	}
	value := base64.StdEncoding.EncodeToString(raw)

	digest := sha1.Sum([]byte(value))
	sig, err := rsa.SignPKCS1v15(rand.Reader, key, crypto.SHA1, digest[:])
	if err != nil {
		return "", "", fmt.Errorf("签名 textures：%w", err)
	}
	return value, base64.StdEncoding.EncodeToString(sig), nil
}

// Verify 只在测试里用：拿公钥反验一遍，确保签名与 value 真的是配套的。
func Verify(value, signature string, key *rsa.PrivateKey) error {
	sig, err := base64.StdEncoding.DecodeString(signature)
	if err != nil {
		return fmt.Errorf("解码签名：%w", err)
	}
	digest := sha1.Sum([]byte(value))
	return rsa.VerifyPKCS1v15(&key.PublicKey, crypto.SHA1, digest[:], sig)
}

// ReadSize 从 PNG 头里直接读宽高，不解码像素（大图也很快）。
// 只给需要「不信任来源」的场合用；正常路径走 Validate。
func ReadSize(data []byte) (int, int, bool) {
	if len(data) < 24 || !bytes.Equal(data[:8], []byte{0x89, 'P', 'N', 'G', 0x0d, 0x0a, 0x1a, 0x0a}) {
		return 0, 0, false
	}
	w := binary.BigEndian.Uint32(data[16:20])
	h := binary.BigEndian.Uint32(data[20:24])
	return int(w), int(h), true
}
