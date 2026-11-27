// Package secure 提供「加密落盘」的小盒子。
//
// 用它的只有一类数据：必须能还原成原文、但又不该以明文躺在数据库里的东西
// （比如联机房间的 network-secret —— 加入方必须拿到原文才能组网，存哈希没用）。
//
// 密钥放数据目录里的单独文件（0600），不塞进数据库：库被拖走（备份、误传、
// 注入读文件）时，没有那把钥匙就还原不出任何一条 secret。
//
// 为什么是 AES-GCM 而不是自己拼一套：GCM 自带完整性校验，密文被改一个字节
// 解出来就是错误而不是垃圾明文，省掉一个「要不要加 HMAC」的决策。
package secure

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
)

// keySize 是 AES-256 的密钥长度。
const keySize = 32

// Box 是一个已就绪的加解密器。并发安全（AEAD 本身无状态）。
type Box struct {
	aead cipher.AEAD
}

// New 用给定密钥构造。密钥长度必须是 32 字节。
func New(key []byte) (*Box, error) {
	if len(key) != keySize {
		return nil, fmt.Errorf("密钥长度必须是 %d 字节，实际 %d", keySize, len(key))
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, fmt.Errorf("初始化 AES：%w", err)
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, fmt.Errorf("初始化 GCM：%w", err)
	}
	return &Box{aead: aead}, nil
}

// LoadOrCreate 从 dir/name 读密钥，不存在就生成一个（0600）。
//
// dir 为空时不落盘，只在内存里生成一把 —— 仅供测试，进程重启后旧密文就解不开了。
func LoadOrCreate(dir, name string) (*Box, error) {
	if dir == "" {
		key := make([]byte, keySize)
		if _, err := io.ReadFull(rand.Reader, key); err != nil {
			return nil, fmt.Errorf("生成临时密钥：%w", err)
		}
		return New(key)
	}

	path := filepath.Join(dir, name)
	data, err := os.ReadFile(path)
	if err == nil {
		if len(data) != keySize {
			return nil, fmt.Errorf("密钥文件 %s 长度不对（%d 字节）", path, len(data))
		}
		return New(data)
	}
	if !errors.Is(err, os.ErrNotExist) {
		return nil, fmt.Errorf("读密钥文件：%w", err)
	}

	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, fmt.Errorf("创建数据目录：%w", err)
	}
	key := make([]byte, keySize)
	if _, err := io.ReadFull(rand.Reader, key); err != nil {
		return nil, fmt.Errorf("生成密钥：%w", err)
	}
	// O_EXCL：两个进程同时首次启动时只有一个能写成功，避免各自拿一把钥匙
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		if errors.Is(err, os.ErrExist) {
			// 对方刚写完，读它的
			data, readErr := os.ReadFile(path)
			if readErr != nil {
				return nil, fmt.Errorf("读密钥文件：%w", readErr)
			}
			if len(data) != keySize {
				return nil, fmt.Errorf("密钥文件 %s 长度不对", path)
			}
			return New(data)
		}
		return nil, fmt.Errorf("创建密钥文件：%w", err)
	}
	if _, err := f.Write(key); err != nil {
		_ = f.Close()
		return nil, fmt.Errorf("写密钥文件：%w", err)
	}
	if err := f.Close(); err != nil {
		return nil, fmt.Errorf("关闭密钥文件：%w", err)
	}
	return New(key)
}

// Seal 加密并做 base64。空串原样返回空串（「没有密码」不该变成一个密文）。
func (b *Box) Seal(plain string) (string, error) {
	if plain == "" {
		return "", nil
	}
	nonce := make([]byte, b.aead.NonceSize())
	if _, err := io.ReadFull(rand.Reader, nonce); err != nil {
		return "", fmt.Errorf("生成 nonce：%w", err)
	}
	out := b.aead.Seal(nonce, nonce, []byte(plain), nil)
	return base64.RawStdEncoding.EncodeToString(out), nil
}

// Open 解密。失败一律返回错误 —— 调用方不要把它当成「这个房间没密钥」，
// 那会把一个密钥文件损坏变成一堆「连不上」的幽灵问题。
func (b *Box) Open(sealed string) (string, error) {
	if sealed == "" {
		return "", nil
	}
	raw, err := base64.RawStdEncoding.DecodeString(sealed)
	if err != nil {
		return "", fmt.Errorf("密文不是合法 base64：%w", err)
	}
	ns := b.aead.NonceSize()
	if len(raw) < ns {
		return "", errors.New("密文长度不足")
	}
	plain, err := b.aead.Open(nil, raw[:ns], raw[ns:], nil)
	if err != nil {
		return "", fmt.Errorf("解密失败（密钥可能换过）：%w", err)
	}
	return string(plain), nil
}
