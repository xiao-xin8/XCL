// 跨域：官网直连本服务时需要。
//
// 只按白名单放行，不用 "*"。原因很简单：我们允许带凭据（cookie / Authorization），
// 而浏览器规定「带凭据时 Access-Control-Allow-Origin 不能是 *」—— 要么白名单，
// 要么别用凭据；既然官网要复用登录态，就只能白名单。
package api

import (
	"net/http"
	"strings"
)

// withCORS 给整个路由套一层跨域处理。
//
// 预检（OPTIONS + Access-Control-Request-Method）必须在这里直接返回 204，
// 不能落到业务处理器上 —— 业务只注册了 GET/POST，OPTIONS 会变成 405，
// 而浏览器把 405 当成「跨域被拒」，前端只看到一句笼统的 CORS 错误。
func (s *Server) withCORS(next http.Handler) http.Handler {
	allowed := make(map[string]struct{}, len(s.cfg.CORSOrigins))
	for _, o := range s.cfg.CORSOrigins {
		o = strings.TrimRight(strings.TrimSpace(o), "/")
		if o != "" {
			allowed[o] = struct{}{}
		}
	}

	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		origin := strings.TrimRight(r.Header.Get("Origin"), "/")
		_, ok := allowed[origin]
		if origin != "" && ok {
			w.Header().Set("Access-Control-Allow-Origin", origin)
			w.Header().Set("Access-Control-Allow-Credentials", "true")
			w.Header().Set("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
			w.Header().Set("Access-Control-Allow-Headers", "Content-Type, Authorization, X-XCL-Internal")
			w.Header().Set("Access-Control-Max-Age", "600")
			// 同一个 URL 对不同 Origin 会给出不同响应头，缓存必须按 Origin 分开
			w.Header().Add("Vary", "Origin")
		}

		if r.Method == http.MethodOptions && r.Header.Get("Access-Control-Request-Method") != "" {
			// 不在白名单里的来源也回 204，但不带允许头 —— 浏览器自己会拦下来。
			// 回 403 反而会暴露「这个域名被我们列过」，没必要。
			w.WriteHeader(http.StatusNoContent)
			return
		}
		next.ServeHTTP(w, r)
	})
}
