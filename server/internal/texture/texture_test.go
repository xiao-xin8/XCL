package texture

import (
	"bytes"
	"crypto/rand"
	"crypto/rsa"
	"image"
	"image/color"
	"image/png"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func makePNG(t *testing.T, w, h int) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	img.Set(0, 0, color.RGBA{R: 255, A: 255})
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatalf("编码 PNG：%v", err)
	}
	return buf.Bytes()
}

func TestValidateSizes(t *testing.T) {
	cases := []struct {
		name string
		kind Kind
		w, h int
		ok   bool
	}{
		{"旧版皮肤 64x32", Skin, 64, 32, true},
		{"现代皮肤 64x64", Skin, 64, 64, true},
		{"高清 128x128", Skin, 128, 128, true},
		{"高清 512x512", Skin, 512, 512, true},
		{"非整数倍 100x100", Skin, 100, 100, false},
		{"比例不对 128x64", Skin, 128, 64, false},
		{"过大 1088x1088", Skin, 1088, 1088, false},
		{"披风 64x32", Cape, 64, 32, true},
		{"高清披风 512x256", Cape, 512, 256, true},
		{"高清披风 2560x1280", Cape, 2560, 1280, true},
		{"披风给了方形", Cape, 64, 64, false},
		{"超宽披风 4160x2080", Cape, 4160, 2080, false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			_, _, err := Validate(c.kind, makePNG(t, c.w, c.h))
			if c.ok && err != nil {
				t.Fatalf("应当通过，实际：%v", err)
			}
			if !c.ok && err == nil {
				t.Fatal("应当被拒，却通过了")
			}
		})
	}
}

func TestValidateRejectsNonPNG(t *testing.T) {
	if _, _, err := Validate(Skin, []byte("GIF89a not a png")); err == nil {
		t.Fatal("非 PNG 应被拒")
	}
}

func TestSaveIsContentAddressed(t *testing.T) {
	dir := t.TempDir()
	data := makePNG(t, 64, 64)

	h1, err := Save(dir, data)
	if err != nil {
		t.Fatalf("保存：%v", err)
	}
	h2, err := Save(dir, data)
	if err != nil {
		t.Fatalf("重复保存：%v", err)
	}
	if h1 != h2 {
		t.Fatalf("同一张图应有同一个 hash：%s vs %s", h1, h2)
	}
	if h1 != Hash(data) {
		t.Fatalf("hash 应为内容的 sha256")
	}

	path, ok := Path(dir, h1)
	if !ok {
		t.Fatal("合法 hash 应能推出路径")
	}
	got, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("读回文件：%v", err)
	}
	if !bytes.Equal(got, data) {
		t.Fatal("读回的内容与写入不一致")
	}

	// 目录结构是 <前两位>/<hash>.png
	if filepath.Base(filepath.Dir(path)) != h1[:2] {
		t.Fatalf("目录分层不对：%s", path)
	}
}

func TestPathRejectsTraversal(t *testing.T) {
	dir := t.TempDir()
	for _, bad := range []string{
		"../../etc/passwd",
		"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/",
		"ZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZ",
		"short",
	} {
		if _, ok := Path(dir, bad); ok {
			t.Fatalf("应当拒绝：%q", bad)
		}
	}
}

func TestBuildAndVerify(t *testing.T) {
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("生成密钥：%v", err)
	}

	value, sig, err := Build("abc123", "xiaoxin", Textures{
		SkinURL: "https://mcauth.example.com/textures/aa/bb.png",
	}, key, time.Now())
	if err != nil {
		t.Fatalf("生成属性：%v", err)
	}
	if value == "" || sig == "" {
		t.Fatal("有皮肤时应同时产出 value 与 signature")
	}
	if err := Verify(value, sig, key); err != nil {
		t.Fatalf("签名应能被公钥验证：%v", err)
	}

	// 没有皮肤也没有披风：不返回属性，避免客户端画出全黑
	emptyValue, emptySig, err := Build("abc123", "xiaoxin", Textures{}, key, time.Now())
	if err != nil {
		t.Fatalf("空皮肤不应报错：%v", err)
	}
	if emptyValue != "" || emptySig != "" {
		t.Fatal("没有皮肤时不应产出属性")
	}

	// 篡改 value 后签名必须验不过
	if err := Verify(value+"x", sig, key); err == nil {
		t.Fatal("被篡改的 value 不应通过验签")
	}
}

func TestReadSize(t *testing.T) {
	data := makePNG(t, 64, 32)
	w, h, ok := ReadSize(data)
	if !ok || w != 64 || h != 32 {
		t.Fatalf("读尺寸失败：%d×%d ok=%v", w, h, ok)
	}
	if _, _, ok := ReadSize([]byte("not a png at all")); ok {
		t.Fatal("非 PNG 不应给出尺寸")
	}
}
