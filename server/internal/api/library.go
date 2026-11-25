// 素材库与已购皮肤/披风（以前在官网 D1 + KV，现在收到 xcld）。
//
//	GET  /v1/account/textures        我上传的 / 公开的素材（带图片地址）
//	POST /v1/account/textures        上传素材（multipart）
//	POST /v1/account/textures/equip  把某条素材穿到角色上
//	GET  /v1/account/skins|capes     已购的内建皮肤、披风
//	POST /v1/account/skins|capes/own 记一条已购
//
// ID 沿用官网时期的 s_<hash24> / c_<hash24>，迁移过来的数据前端不用改。
// 文件仍然内容寻址存在 skins/ 目录，和下发 textures 属性用的是同一套。
package api

import (
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"strings"
	"time"

	"github.com/xin-craft/xcl-server/internal/store"
	"github.com/xin-craft/xcl-server/internal/texture"
)

// textureView 是给前端看的素材条目（字段名沿用官网时期的写法）。
type textureView struct {
	ID        string `json:"id"`
	Type      string `json:"type"`
	Name      string `json:"name"`
	Public    int    `json:"public"`
	CreatedAt int64  `json:"created_at"`
	URL       string `json:"url"`
}

func (s *Server) textureViews(r *http.Request, list []store.Texture) []textureView {
	out := make([]textureView, 0, len(list))
	for _, t := range list {
		public := 0
		if t.Public {
			public = 1
		}
		out = append(out, textureView{
			ID:        t.ID,
			Type:      t.Type,
			Name:      t.Name,
			Public:    public,
			CreatedAt: t.CreatedAt,
			URL:       s.textureURL(r, t.Hash),
		})
	}
	return out
}

// handleTextures 处理 GET /v1/account/textures?scope=mine|public&type=skin|cape。
func (s *Server) handleTextures(w http.ResponseWriter, r *http.Request) {
	_, user, ok := s.current(w, r)
	if !ok {
		return
	}
	q := r.URL.Query()
	kind := q.Get("type")
	if kind != "cape" {
		kind = "skin"
	}
	var (
		list []store.Texture
		err  error
	)
	if q.Get("scope") == "public" {
		list, err = s.db.PublicTextures(kind)
	} else {
		list, err = s.db.TexturesByUser(user.ID, kind)
	}
	if err != nil {
		s.log.Error("查素材失败", "err", err)
		s.writeError(w, http.StatusInternalServerError, "server_error", "服务暂时不可用")
		return
	}
	s.writeJSON(w, http.StatusOK, map[string]any{"textures": s.textureViews(r, list)})
}

// handleUploadTexture 处理 POST /v1/account/textures（multipart）。
//
// 字段：file、type（skin|cape）、name（可选）、public（0|1）。
// ID 由内容哈希决定，同一份内容重复上传是幂等的。
func (s *Server) handleUploadTexture(w http.ResponseWriter, r *http.Request) {
	_, user, ok := s.current(w, r)
	if !ok {
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxTextureBytes+1<<20)
	if err := r.ParseMultipartForm(maxTextureBytes); err != nil {
		s.writeError(w, http.StatusBadRequest, "bad_request", "上传内容过大或格式不对")
		return
	}
	kind := r.FormValue("type")
	if kind != "cape" {
		kind = "skin"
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
		s.writeError(w, http.StatusBadRequest, "bad_texture", "图片需为 PNG，且尺寸符合规范")
		return
	}

	sum := sha256.Sum256(data)
	full := hex.EncodeToString(sum[:])
	id := string(kind[0]) + "_" + full[:24]
	name := strings.TrimSpace(r.FormValue("name"))
	if name == "" {
		name = id
	}
	if runes := []rune(name); len(runes) > 40 {
		name = string(runes[:40])
	}
	isPublic := r.FormValue("public") == "1"

	if existing, err := s.db.TextureByID(id); err == nil {
		// 同一份内容已经入库：幂等返回（别人的公开素材也不重复占空间）
		s.writeJSON(w, http.StatusOK, map[string]any{
			"id": existing.ID, "type": existing.Type, "name": existing.Name,
			"public": boolToInt(existing.Public), "url": s.textureURL(r, existing.Hash),
		})
		return
	}

	hash, err := texture.Save(s.skinDir, data)
	if err != nil {
		s.log.Error("保存素材失败", "err", err)
		s.writeError(w, http.StatusInternalServerError, "server_error", "服务暂时不可用")
		return
	}
	if err := s.db.AddTexture(store.Texture{
		ID: id, UserID: user.ID, Type: kind, Name: name,
		Public: isPublic, Hash: hash, CreatedAt: time.Now().Unix(),
	}); err != nil {
		s.log.Error("写素材失败", "err", err)
		s.writeError(w, http.StatusInternalServerError, "server_error", "服务暂时不可用")
		return
	}
	// 公开素材有奖励：+3/个，每天最多 3 次（规则与官网一致）
	gained := int64(0)
	if isPublic {
		gained = s.grantPublicTexturePoints(user.ID, kind, name, time.Now())
	}
	s.writeJSON(w, http.StatusOK, map[string]any{
		"id": id, "type": kind, "name": name, "public": boolToInt(isPublic),
		"url": s.textureURL(r, hash), "points": gained,
	})
}

// handleEquipTexture 处理 POST /v1/account/textures/equip（JSON）。
//
// body: { id, model }。只能穿自己的素材或公开素材；穿的行为等价于一次上传，
// 只是文件早就在库里的，不用再传一遍字节。
func (s *Server) handleEquipTexture(w http.ResponseWriter, r *http.Request) {
	_, user, ok := s.current(w, r)
	if !ok {
		return
	}
	var req struct {
		ID    string `json:"id"`
		Model string `json:"model"`
	}
	if !s.decode(w, r, &req) {
		return
	}
	id := strings.TrimSpace(req.ID)
	if id == "" {
		s.writeError(w, http.StatusBadRequest, "bad_request", "缺少素材 id")
		return
	}
	t, err := s.db.TextureByID(id)
	if err != nil {
		s.writeError(w, http.StatusNotFound, "not_found", "素材不存在")
		return
	}
	if t.UserID != user.ID && !t.Public {
		s.writeError(w, http.StatusForbidden, "forbidden", "这不是你的素材")
		return
	}
	model := req.Model
	if model != "slim" {
		model = "default"
	}
	if err := s.db.SetTexture(user.ID, t.Type, t.Hash, model); err != nil {
		s.log.Error("装备素材失败", "err", err)
		s.writeError(w, http.StatusInternalServerError, "server_error", "服务暂时不可用")
		return
	}
	s.writeJSON(w, http.StatusOK, map[string]any{
		"ok": true, "hash": t.Hash, "url": s.textureURL(r, t.Hash), "model": model,
	})
}

// handleOwned 处理 GET /v1/account/skins 与 /v1/account/capes。
func (s *Server) handleOwned(kind string) http.HandlerFunc {
	key := "skins"
	if kind == "cape" {
		key = "capes"
	}
	return func(w http.ResponseWriter, r *http.Request) {
		_, user, ok := s.current(w, r)
		if !ok {
			return
		}
		ids, err := s.db.OwnedIDs(kind, user.ID)
		if err != nil {
			s.log.Error("查已购失败", "err", err)
			s.writeError(w, http.StatusInternalServerError, "server_error", "服务暂时不可用")
			return
		}
		s.writeJSON(w, http.StatusOK, map[string]any{key: ids})
	}
}

// handleOwn 处理 POST /v1/account/skins/own 与 /v1/account/capes/own。
//
// body: { id }。id 是站点静态目录里的文件名，不允许路径分隔符。
func (s *Server) handleOwn(kind string) http.HandlerFunc {
	key := "skins"
	if kind == "cape" {
		key = "capes"
	}
	return func(w http.ResponseWriter, r *http.Request) {
		_, user, ok := s.current(w, r)
		if !ok {
			return
		}
		var req struct {
			ID string `json:"id"`
		}
		if !s.decode(w, r, &req) {
			return
		}
		id := strings.TrimSpace(req.ID)
		// id 只是记在库里、由前端拼成静态地址，服务端从不拿它当路径用；
		// 所以只挡真正的路径分隔符和 "."/".."，别把带点的素材名（比如
		// 「初音未来Miku 公式服ver.」）一起误杀。
		if id == "" || id == "." || id == ".." || strings.ContainsAny(id, "/\\") {
			s.writeError(w, http.StatusBadRequest, "bad_request", "素材 id 不合法")
			return
		}
		if err := s.db.AddOwned(kind, user.ID, id, time.Now()); err != nil {
			s.log.Error("写已购失败", "err", err)
			s.writeError(w, http.StatusInternalServerError, "server_error", "服务暂时不可用")
			return
		}
		ids, err := s.db.OwnedIDs(kind, user.ID)
		if err != nil {
			s.log.Error("查已购失败", "err", err)
			s.writeError(w, http.StatusInternalServerError, "server_error", "服务暂时不可用")
			return
		}
		s.writeJSON(w, http.StatusOK, map[string]any{key: ids})
	}
}

func boolToInt(v bool) int {
	if v {
		return 1
	}
	return 0
}
