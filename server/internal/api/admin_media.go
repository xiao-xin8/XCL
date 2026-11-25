// 后台的素材管理（列表 / 下架）。以前在官网读 D1，现在直接读 xcld 的 textures。
//
// 权限：普通管理员能看，只有 superadmin 能下架 —— 和官网时期的规则一致。
// 下架只删记录、不删文件：文件是内容寻址的，可能还被别人的素材记录引用。
package api

import (
	"encoding/json"
	"net/http"
	"strconv"

	"github.com/xin-craft/xcl-server/internal/store"
)

// requireAtLeastAdmin 校验当前令牌的账号角色。返回 false 表示已经写好错误响应。
func (s *Server) requireAtLeastAdmin(w http.ResponseWriter, r *http.Request, needSuper bool) (store.User, bool) {
	_, user, ok := s.current(w, r)
	if !ok {
		return store.User{}, false
	}
	role, err := s.db.UserRole(user.ID)
	if err != nil {
		s.log.Error("读角色失败", "user", user.ID, "err", err)
		s.writeError(w, http.StatusInternalServerError, "server_error", "服务暂时不可用")
		return store.User{}, false
	}
	if role != "admin" && role != "superadmin" {
		s.writeError(w, http.StatusForbidden, "forbidden", "无权限")
		return store.User{}, false
	}
	if needSuper && role != "superadmin" {
		s.writeError(w, http.StatusForbidden, "forbidden", "仅超级管理员可下架素材")
		return store.User{}, false
	}
	return user, true
}

// handleAdminTextures 处理 GET /v1/admin/textures?page=&pageSize=。
func (s *Server) handleAdminTextures(w http.ResponseWriter, r *http.Request) {
	if _, ok := s.requireAtLeastAdmin(w, r, false); !ok {
		return
	}
	q := r.URL.Query()
	page, _ := strconv.Atoi(q.Get("page"))
	if page < 1 {
		page = 1
	}
	size, _ := strconv.Atoi(q.Get("pageSize"))
	if size < 1 || size > 50 {
		size = 20
	}

	total, err := s.db.CountTextures()
	if err != nil {
		s.log.Error("统计素材失败", "err", err)
		s.writeError(w, http.StatusInternalServerError, "server_error", "服务暂时不可用")
		return
	}
	rows, err := s.db.AllTextures(size, (page-1)*size)
	if err != nil {
		s.log.Error("查素材列表失败", "err", err)
		s.writeError(w, http.StatusInternalServerError, "server_error", "服务暂时不可用")
		return
	}

	list := make([]map[string]any, 0, len(rows))
	for _, t := range rows {
		public := 0
		if t.Public {
			public = 1
		}
		list = append(list, map[string]any{
			"id": t.ID, "user_id": t.OwnerUID, "owner": t.Owner,
			"type": t.Type, "name": t.Name, "public": public,
			"created_at": t.CreatedAt * 1000, // 前端按毫秒渲染
			"url":        s.textureURL(r, t.Hash),
		})
	}
	s.writeJSON(w, http.StatusOK, map[string]any{
		"textures": list, "total": total, "page": page, "pageSize": size,
	})
}

// handleAdminDeleteTexture 处理 POST /v1/admin/textures/delete {id}。
func (s *Server) handleAdminDeleteTexture(w http.ResponseWriter, r *http.Request) {
	admin, ok := s.requireAtLeastAdmin(w, r, true)
	if !ok {
		return
	}
	var req struct {
		ID string `json:"id"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<10)).Decode(&req); err != nil {
		s.writeError(w, http.StatusBadRequest, "bad_request", "请求体不是合法 JSON")
		return
	}
	if req.ID == "" {
		s.writeError(w, http.StatusBadRequest, "bad_request", "缺少素材 ID")
		return
	}
	n, err := s.db.DeleteTexture(req.ID)
	if err != nil {
		s.log.Error("下架素材失败", "err", err)
		s.writeError(w, http.StatusInternalServerError, "server_error", "服务暂时不可用")
		return
	}
	if n == 0 {
		s.writeError(w, http.StatusNotFound, "not_found", "素材不存在")
		return
	}
	s.log.Info("下架素材", "id", req.ID, "by", admin.Username)
	s.writeJSON(w, http.StatusOK, map[string]any{"ok": true, "message": "已下架"})
}
