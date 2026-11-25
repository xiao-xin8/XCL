// 皮肤属性的签名密钥。
//
// Minecraft 客户端不是「看到 textures 字段就画」——它要验证这个属性是认证服签的，
// 验不过就当没有皮肤（症状是「接口都成功了但游戏里还是默认皮肤」，极难排查）。
// 所以公钥必须出现在两个地方：
//   1. 根路径 meta 的 signaturePublickey / signaturePublickeys
//   2. GET /minecraftservices/publickeys（新客户端用它做密钥轮换）
//
// 私钥落盘到数据目录，权限 0600。换掉它等于所有已签发的皮肤属性失效，
// 客户端重新拉一次 profile 才会恢复，所以「不存在才生成」而不是每次启动重生。
package api

import (
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"encoding/pem"
	"errors"
	"fmt"
	"os"
	"path/filepath"
)

const signKeyFile = "texture-sign-key.pem"

// loadOrCreateSignKey 从 dir 读签名私钥，没有就生成一把。
// dir 为空时退化为「只放内存」，不落盘（仅测试用；生产必须传数据目录）。
func loadOrCreateSignKey(dir string) (*rsa.PrivateKey, error) {
	if dir != "" {
		path := filepath.Join(dir, signKeyFile)
		raw, err := os.ReadFile(path)
		if err == nil {
			block, _ := pem.Decode(raw)
			if block == nil {
				return nil, fmt.Errorf("签名私钥 %s 不是 PEM", path)
			}
			key, err := x509.ParsePKCS8PrivateKey(block.Bytes)
			if err != nil {
				return nil, fmt.Errorf("解析签名私钥：%w", err)
			}
			rsaKey, ok := key.(*rsa.PrivateKey)
			if !ok {
				return nil, errors.New("签名私钥不是 RSA")
			}
			return rsaKey, nil
		}
		if !errors.Is(err, os.ErrNotExist) {
			return nil, fmt.Errorf("读签名私钥：%w", err)
		}
	}

	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		return nil, fmt.Errorf("生成签名密钥：%w", err)
	}
	if dir == "" {
		return key, nil
	}

	der, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		return nil, fmt.Errorf("编码签名私钥：%w", err)
	}
	path := filepath.Join(dir, signKeyFile)
	if err := os.WriteFile(path, pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der}), 0o600); err != nil {
		return nil, fmt.Errorf("写入签名私钥：%w", err)
	}
	return key, nil
}

// publicKeyPEM 返回 PKIX 形式的公钥 PEM，就是 meta 与 publickeys 接口要的字符串。
func publicKeyPEM(key *rsa.PrivateKey) (string, error) {
	der, err := x509.MarshalPKIXPublicKey(&key.PublicKey)
	if err != nil {
		return "", fmt.Errorf("编码公钥：%w", err)
	}
	return string(pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: der})), nil
}
