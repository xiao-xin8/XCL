// 账号外观：皮肤、披风、头像的上传与查询。
//
// 这些以前在官网（D1 + KV）里做，现在收到 xcld：图存在内容寻址目录，
// hash 记在 users 表上，客户端查 profile 时由我们签名后下发。
//
// 为什么上传接口用 multipart 而不是 base64 JSON：图片几 MB，base64 要多占 33%，
// 还要在两端各做一次编解码，纯属浪费。
package api

import (
	"errors"
	"io"
	"net/http"

	"github.com/xin-craft/xcl-server/internal/texture"
)

// 上传体积上限。皮肤 256×256 的 PNG 也就几十 KB，8MB 是给「手滑传了张照片」留的余量。
const maxTextureBytes = 8 << 20

// maxAvatarBytes 头像比皮肤小得多，限制更紧一点。
const maxAvatarBytes = 2 << 20

// handleAppearance 返回当前账号的外观，供客户端渲染「我的皮肤」页。
func (s *Server) handleAppearance(w http.ResponseWriter, r *http.Request) {
	_, user, ok := s.current(w, r)
	if !ok {
		return
	}
	a, err := s.db.Appearance(user.ID)
	if err != nil {
		s.log.Error("读外观失败", "user", user.ID, "err", err)
		s.writeError(w, http.StatusInternalServerError, "server_error", "服务暂时不可用")
		return
	}
	out := map[string]any{
		"id":           user.UUID,
		"name":         user.Username,
		"model":        a.TextureModel,
		"skinUrl":      "",
		"capeUrl":      "",
		"avatarUrl":    "",
		"avatarHash":   a.AvatarHash,
	}
	if a.SkinHash != "" {
		out["skinUrl"] = s.textureURL(r, a.SkinHash)
	}
	if a.CapeHash != "" {
		out["capeUrl"] = s.textureURL(r, a.CapeHash)
	}
	if a.AvatarHash != "" {
		out["avatarUrl"] = s.textureURL(r, a.AvatarHash)
	}
	s.writeJSON(w, http.StatusOK, out)
}

// handleUploadSkin 处理 POST /v1/account/skin（multipart）。
//
// 字段：file（PNG）、type（skin|cape）、model（default|slim）、remove=1 表示卸下。
func (s *Server) handleUploadSkin(w http.ResponseWriter, r *http.Request) {
	_, user, ok := s.current(w, r)
	if !ok {
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxTextureBytes+1<<20)
	if err := r.ParseMultipartForm(maxTextureBytes); err != nil {
		s.writeError(w, http.StatusBadRequest, "bad_request", "上传内容过大或格式不对")
		return
	}
	s.saveTexture(w, r, user.ID)
}

// saveTexture 是「已经把 multipart 解析好」之后的公共实现。
// 外部入口（令牌）与内部入口（共享密钥）都走它，避免两套校验跑偏。
func (s *Server) saveTexture(w http.ResponseWriter, r *http.Request, userID int64) {
	kind := r.FormValue("type")
	if kind != "cape" {
		kind = "skin"
	}
	remove := r.FormValue("remove") == "1"

	if remove {
		if err := s.db.SetTexture(userID, kind, "", ""); err != nil {
			s.log.Error("卸下纹理失败", "user", userID, "err", err)
			s.writeError(w, http.StatusInternalServerError, "server_error", "服务暂时不可用")
			return
		}
		s.writeJSON(w, http.StatusOK, map[string]any{"ok": true, "removed": true})
		return
	}

	data, err := readUploadedImage(r, "file", maxTextureBytes)
	if err != nil {
		s.writeError(w, http.StatusBadRequest, "bad_request", err.Error())
		return
	}

	textureKind := texture.Skin
	if kind == "cape" {
		textureKind = texture.Cape
	}
	if _, _, err := texture.Validate(textureKind, data); err != nil {
		msg := "图片需为 PNG，且尺寸符合皮肤规范"
		if errors.Is(err, texture.ErrBadSize) {
			msg = "尺寸不对：皮肤要 64 的整数倍正方形（64~1024，或旧版 64×32），披风要 64×32 的等比倍数（最宽 4096）"
		}
		s.writeError(w, http.StatusBadRequest, "bad_texture", msg)
		return
	}

	hash, err := texture.Save(s.skinDir, data)
	if err != nil {
		s.log.Error("保存纹理失败", "user", userID, "err", err)
		s.writeError(w, http.StatusInternalServerError, "server_error", "服务暂时不可用")
		return
	}

	model := r.FormValue("model")
	if model != "slim" {
		model = "default"
	}
	if err := s.db.SetTexture(userID, kind, hash, model); err != nil {
		s.log.Error("写入纹理 hash 失败", "user", userID, "err", err)
		s.writeError(w, http.StatusInternalServerError, "server_error", "服务暂时不可用")
		return
	}

	s.log.Info("更新纹理", "user", userID, "kind", kind, "hash", hash[:8])
	s.writeJSON(w, http.StatusOK, map[string]any{
		"ok": true, "hash": hash, "url": s.textureURL(r, hash), "model": model,
	})
}

// handleUploadAvatar 处理 POST /v1/account/avatar（multipart，字段 file）。
//
// 头像不走皮肤那套尺寸校验：它只用来在官网/客户端里显示，不参与游戏渲染。
func (s *Server) handleUploadAvatar(w http.ResponseWriter, r *http.Request) {
	_, user, ok := s.current(w, r)
	if !ok {
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxAvatarBytes+1<<20)
	if err := r.ParseMultipartForm(maxAvatarBytes); err != nil {
		s.writeError(w, http.StatusBadRequest, "bad_request", "上传内容过大或格式不对")
		return
	}
	s.saveAvatar(w, r, user.ID)
}

// saveAvatar 是解析完 multipart 之后的公共实现。
func (s *Server) saveAvatar(w http.ResponseWriter, r *http.Request, userID int64) {
	data, err := readUploadedImage(r, "file", maxAvatarBytes)
	if err != nil {
		s.writeError(w, http.StatusBadRequest, "bad_request", err.Error())
		return
	}
	// 头像不参与游戏渲染，只用于官网/客户端展示，格式放开到 PNG / JPEG / WebP。
	// 皮肤才需要严格 PNG（游戏客户端只认 PNG），头像这里只挡明显非图片的内容。
	if !looksLikeImage(data) {
		s.writeError(w, http.StatusBadRequest, "bad_texture", "头像需为 PNG / JPEG / WebP 图片")
		return
	}

	hash, err := texture.Save(s.skinDir, data)
	if err != nil {
		s.log.Error("保存头像失败", "user", userID, "err", err)
		s.writeError(w, http.StatusInternalServerError, "server_error", "服务暂时不可用")
		return
	}
	if err := s.db.SetAvatar(userID, hash); err != nil {
		s.log.Error("写入头像 hash 失败", "user", userID, "err", err)
		s.writeError(w, http.StatusInternalServerError, "server_error", "服务暂时不可用")
		return
	}
	s.writeJSON(w, http.StatusOK, map[string]any{
		"ok": true, "hash": hash, "url": s.textureURL(r, hash),
	})
}

// looksLikeImage 轻量判断是不是图片（只看魔数，不完整解码）。
// 支持 PNG、JPEG、WebP（RIFF....WEBP）。
func looksLikeImage(data []byte) bool {
	if len(data) < 12 {
		return false
	}
	// PNG: 89 50 4E 47
	if data[0] == 0x89 && data[1] == 0x50 && data[2] == 0x4E && data[3] == 0x47 {
		return true
	}
	// JPEG: FF D8 FF
	if data[0] == 0xFF && data[1] == 0xD8 && data[2] == 0xFF {
		return true
	}
	// WebP: RIFF....WEBP
	if data[0] == 'R' && data[1] == 'I' && data[2] == 'F' && data[3] == 'F' &&
		data[8] == 'W' && data[9] == 'E' && data[10] == 'B' && data[11] == 'P' {
		return true
	}
	return false
}

// ---------- 内部入口（官网用共享密钥调，没有 xcld 令牌） ----------

// handleInternalSkin 处理 POST /v1/internal/skin（multipart）。
//
// 字段：account（角色名或邮箱）、file、type、model、remove。逻辑与
// /v1/account/skin 完全一致，只是「这个人是谁」由密钥+account 决定，
// 而不是由 bearer 令牌决定。
func (s *Server) handleInternalSkin(w http.ResponseWriter, r *http.Request) {
	if !s.requireInternal(w, r) {
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxTextureBytes+1<<20)
	if err := r.ParseMultipartForm(maxTextureBytes); err != nil {
		s.writeError(w, http.StatusBadRequest, "bad_request", "上传内容过大或格式不对")
		return
	}
	user, err := s.lookupAccount("", r.FormValue("account"))
	if err != nil {
		s.writeError(w, http.StatusNotFound, "not_found", "账号不存在")
		return
	}
	s.saveTexture(w, r, user.ID)
}

// handleInternalAvatar 处理 POST /v1/internal/avatar（multipart）。
func (s *Server) handleInternalAvatar(w http.ResponseWriter, r *http.Request) {
	if !s.requireInternal(w, r) {
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxAvatarBytes+1<<20)
	if err := r.ParseMultipartForm(maxAvatarBytes); err != nil {
		s.writeError(w, http.StatusBadRequest, "bad_request", "上传内容过大或格式不对")
		return
	}
	user, err := s.lookupAccount("", r.FormValue("account"))
	if err != nil {
		s.writeError(w, http.StatusNotFound, "not_found", "账号不存在")
		return
	}
	s.saveAvatar(w, r, user.ID)
}

// readUploadedImage 从 multipart 里读出文件并卡大小。
func readUploadedImage(r *http.Request, field string, limit int64) ([]byte, error) {
	file, _, err := r.FormFile(field)
	if err != nil {
		return nil, errors.New("缺少文件字段 " + field)
	}
	defer file.Close()
	data, err := io.ReadAll(io.LimitReader(file, limit+1))
	if err != nil {
		return nil, errors.New("读取文件失败")
	}
	if int64(len(data)) > limit {
		return nil, errors.New("文件过大")
	}
	if len(data) == 0 {
		return nil, errors.New("文件是空的")
	}
	return data, nil
}
