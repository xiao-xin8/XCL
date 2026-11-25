// 改密码。官网（服务器侧）要接这块，所以必须有；客户端改密也一样走它。
//
// 语义要点：
//   - 必须验旧密码：只有 bearer 令牌不足以改密（令牌泄露就等于账号被夺）；
//   - 改完作废其它登录态：自己这次不动，否则刚改完就被踢，体感极差；
//   - MC 外置登录令牌全部作废：密码变了，旧令牌不该继续能进服。
package api

import (
	"encoding/json"
	"errors"
	"net/http"
	"time"

	"github.com/xin-craft/xcl-server/internal/auth"
)

type changePasswordRequest struct {
	OldPassword string `json:"oldPassword"`
	NewPassword string `json:"newPassword"`
}

// handleChangePassword 处理 POST /v1/auth/password（需登录）。
func (s *Server) handleChangePassword(w http.ResponseWriter, r *http.Request) {
	session, user, ok := s.current(w, r)
	if !ok {
		return
	}

	var req changePasswordRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8<<10)).Decode(&req); err != nil {
		s.writeError(w, http.StatusBadRequest, "bad_request", "请求体不是合法 JSON")
		return
	}
	if len(req.NewPassword) > maxPasswordInput {
		s.writeError(w, http.StatusBadRequest, "bad_request", "新密码太长")
		return
	}
	if err := auth.ValidatePassword(req.NewPassword); err != nil {
		s.writeError(w, http.StatusBadRequest, "bad_password", "密码要 8~128 个字符")
		return
	}

	_, hash, err := s.db.UserByName(user.Username)
	if err != nil {
		s.log.Error("改密时查账号失败", "user", user.ID, "err", err)
		s.writeError(w, http.StatusInternalServerError, "server_error", "服务暂时不可用")
		return
	}
	if err := auth.VerifyPassword(hash, req.OldPassword); err != nil {
		if errors.Is(err, auth.ErrBadHashFormat) {
			s.log.Error("库里的密码哈希坏了", "user", user.ID, "err", err)
			s.writeError(w, http.StatusInternalServerError, "server_error", "服务暂时不可用")
			return
		}
		s.writeError(w, http.StatusForbidden, "bad_credentials", "原密码不对")
		return
	}

	newHash, err := auth.HashPassword(req.NewPassword)
	if err != nil {
		s.log.Error("生成新密码哈希失败", "err", err)
		s.writeError(w, http.StatusInternalServerError, "server_error", "服务暂时不可用")
		return
	}
	if err := s.db.SetPassword(user.ID, newHash); err != nil {
		s.log.Error("写入新密码失败", "user", user.ID, "err", err)
		s.writeError(w, http.StatusInternalServerError, "server_error", "服务暂时不可用")
		return
	}

	// 作废除本次之外的全部会话：别人手上的旧令牌立刻失效，自己这边无感。
	if err := s.db.RevokeOtherSessions(user.ID, session.ID, time.Now()); err != nil {
		s.log.Warn("作废其它会话失败", "user", user.ID, "err", err)
	}
	// MC 外置登录令牌没有「当前这一个」的概念，全清
	_, _ = s.db.RevokeUserYggTokens(user.ID)

	s.log.Info("账号改密", "user", user.ID, "ip", s.clientIP(r))
	s.writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}
