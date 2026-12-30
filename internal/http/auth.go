package httpapi

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"net"
	"net/http"
	"strings"
	"time"

	"gallerygo/internal/auth"
)

const sessionCookie = "__Host-gallerygo_session"

type sessionContextKey struct{}

type authentication struct {
	service *auth.Service
	origin  string
}

type loginRequest struct {
	Username string  `json:"username"`
	Password string  `json:"password"`
	Intent   *string `json:"intent,omitempty"`
}
type passwordRequest struct {
	OldPassword string `json:"old_password"`
	NewPassword string `json:"new_password"`
}
type authenticatedUser struct {
	auth.User
	SessionID string `json:"session_id"`
}

type csrfResponse struct {
	Token     string `json:"token"`
	UserID    string `json:"user_id"`
	ScopeID   string `json:"scope_id"`
	SessionID string `json:"session_id"`
}

func userFromSession(session auth.Session) authenticatedUser {
	return authenticatedUser{User: session.User, SessionID: session.ID}
}

type sessionPage = listPage[auth.Session]

func (a authentication) protect(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		cookie, ok := readSessionCookie(r)
		// A 401 alone cannot distinguish a clean logout from conflicting or
		// revoked credentials. Report only what this session read observed.
		if !ok || cookie.Name == "" {
			if !ok {
				rememberSessionConflict(w, r)
			}
			if r.URL.Path == "/api/v2/auth/me" {
				observation := "absent"
				if !ok {
					observation = "conflict"
				} else if receipts := r.Header.Values("X-GalleryGo-Logout-Receipt"); len(receipts) == 1 &&
					a.service.ConfirmLogout(r.Context(), cookie.markers, receipts[0]) {
					w.Header().Set("X-GalleryGo-Logout-Confirmed", "true")
				}
				w.Header().Set("X-GalleryGo-Session-Cookie", observation)
			}
			requestError(w, auth.ErrUnauthenticated)
			return
		}
		session, err := a.service.AuthenticateAfterLogout(r.Context(), cookie.Value, cookie.markers)
		if err != nil {
			requestError(w, err)
			return
		}
		if r.Method != "GET" && r.Method != "HEAD" {
			if !a.sameOrigin(w, r) {
				return
			}
			if !session.ValidCSRF(r.Header.Get("X-CSRF-Token")) {
				problem(w, 403, "CSRF_REJECTED", "Refresh the session security token and try again.")
				return
			}
		}
		if !readIdentity(w, r, session) {
			return
		}
		ctx := context.WithValue(r.Context(), sessionContextKey{}, session)
		ctx = auth.WithRequestSnapshot(ctx, session)
		next(w, r.WithContext(ctx))
	}
}

func currentSession(r *http.Request) auth.Session {
	return r.Context().Value(sessionContextKey{}).(auth.Session)
}

// Give each issued secret its own expiry target. The suffix is neither a
// credential nor the database verifier; never use it for authorization.
func sessionCookieName(token string) string {
	sum := sha256.Sum256([]byte("gallerygo:v2:cookie-name\x00" + token))
	return sessionCookie + "-" + hex.EncodeToString(sum[:16])
}

const logoutPrefix = "__Host-gallerygo_logout-"

// Reserve a non-credential suffix so even older suffix-aware servers reject it.
const conflictMarker = sessionCookie + "-conflict"

func sessionCookieCandidate(name string) bool {
	return name == sessionCookie || strings.HasPrefix(name, sessionCookie+"-")
}

// Only run after authentication has already refused the header. Preserve the
// refusal across credential expiry without selecting or expiring either login.
func rememberSessionConflict(w http.ResponseWriter, r *http.Request) {
	count := 0
	for _, line := range r.Header.Values("Cookie") {
		if !strings.Contains(line, sessionCookie) {
			continue
		}
		cookies, err := http.ParseCookie(line)
		if err != nil {
			continue
		}
		for _, cookie := range cookies {
			if cookie.Name == conflictMarker {
				return // Do not extend the marker on every blocked request.
			}
			if sessionCookieCandidate(cookie.Name) {
				count++
			}
		}
	}
	if count > 1 {
		http.SetCookie(w, &http.Cookie{
			Name: conflictMarker, Value: "1", Path: "/", Secure: true, HttpOnly: true,
			SameSite: http.SameSiteLaxMode, MaxAge: 30 * 24 * 3600,
		})
	}
}

type browserCookies struct {
	Name, Value string
	markers     []string
}

// An absent cookie permits an anonymous login. Never choose between multiple
// credentials, even if only one of them is currently valid.
func readSessionCookie(r *http.Request) (browserCookies, bool) {
	var found browserCookies
	for _, line := range r.Header.Values("Cookie") {
		if !strings.Contains(line, sessionCookie) && !strings.Contains(line, logoutPrefix) {
			continue
		}
		// Request.Cookies silently skips malformed entries. Do not let that
		// turn an ambiguous header into a single usable credential.
		cookies, err := http.ParseCookie(line)
		if err != nil {
			return browserCookies{}, false
		}
		for _, cookie := range cookies {
			if marker, ok := strings.CutPrefix(cookie.Name, logoutPrefix); ok {
				if len(marker) != 64 || cookie.Value != "1" || len(found.markers) >= auth.MaxLogoutMarkers {
					return browserCookies{}, false
				}
				if _, err := hex.DecodeString(marker); err != nil {
					return browserCookies{}, false
				}
				found.markers = append(found.markers, marker)
				continue
			}
			if cookie.Name == conflictMarker {
				return browserCookies{}, false
			}
			if !sessionCookieCandidate(cookie.Name) {
				continue
			}
			if found.Name != "" || (cookie.Name != sessionCookie && cookie.Name != sessionCookieName(cookie.Value)) {
				return browserCookies{}, false
			}
			found.Name, found.Value = cookie.Name, cookie.Value
		}
	}
	return found, true
}

func (a authentication) sameOrigin(w http.ResponseWriter, r *http.Request) bool {
	if r.Header.Get("Origin") != a.origin || r.Header.Get("Sec-Fetch-Site") == "cross-site" {
		problem(w, 403, "ORIGIN_REJECTED", "A same-origin request is required.")
		return false
	}
	return true
}

func setSessionCookie(w http.ResponseWriter, r *http.Request, session auth.Session) {
	http.SetCookie(w, &http.Cookie{Name: sessionCookieName(session.Token), Value: session.Token, Path: "/", Secure: true, HttpOnly: true, SameSite: http.SameSiteLaxMode, Expires: session.ExpiresAt, MaxAge: max(1, int(time.Until(session.ExpiresAt).Seconds()))})
	expireSessionCookie(w, r)
}

func expireSessionCookie(w http.ResponseWriter, r *http.Request) {
	cookie, ok := readSessionCookie(r)
	if !ok || cookie.Name == "" {
		return
	}
	expireCookie(w, cookie.Name)
}

func expireCookie(w http.ResponseWriter, name string) {
	http.SetCookie(w, &http.Cookie{Name: name, Value: "", Path: "/", Secure: true, HttpOnly: true, SameSite: http.SameSiteLaxMode, Expires: time.Unix(1, 0).UTC(), MaxAge: -1})
}

func peerIP(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return "unknown"
	}
	ip := net.ParseIP(host)
	if ip == nil {
		return "unknown"
	}
	return ip.String()
}

func (a authentication) loginIntent(w http.ResponseWriter, r *http.Request) {
	intent, err := a.service.LoginIntent(r.Context())
	if err != nil {
		requestError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"intent": intent})
}

func (a authentication) login(w http.ResponseWriter, r *http.Request) {
	if !a.sameOrigin(w, r) {
		return
	}
	var input loginRequest
	if !decodeJSON(w, r, &input) {
		return
	}
	if len(input.Username) > 64 || input.Username == "" || input.Password == "" || len(input.Password) > 72 {
		problem(w, 422, "VALIDATION_FAILED", "A username and password within the documented length limits are required.")
		return
	}
	userAgent := r.UserAgent()
	if len(userAgent) > 512 {
		userAgent = userAgent[:512]
	}
	userAgent = strings.ToValidUTF8(userAgent, "")
	cookie, ok := readSessionCookie(r)
	if !ok {
		rememberSessionConflict(w, r)
		problem(w, 409, "SESSION_COOKIE_CONFLICT", "Clear this site's conflicting session cookies before signing in.")
		return
	}
	session, err := a.service.BrowserLogin(r.Context(), input.Username, input.Password, peerIP(r), userAgent, cookie.Value, cookie.markers, input.Intent)
	if errors.Is(err, auth.ErrUnauthenticated) {
		problem(w, 409, "SESSION_COOKIE_CONFLICT", "Clear this site's conflicting session cookies before signing in.")
		return
	}
	if err != nil {
		requestError(w, err)
		return
	}
	setSessionCookie(w, r, session)
	writeJSON(w, 200, userFromSession(session))
}

func (a authentication) me(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, 200, userFromSession(currentSession(r)))
}
func (a authentication) csrf(w http.ResponseWriter, r *http.Request) {
	session := currentSession(r)
	writeJSON(w, 200, csrfResponse{
		Token: session.CSRFToken(), UserID: session.User.ID, ScopeID: session.User.ScopeID, SessionID: session.ID,
	})
}

func (a authentication) logout(w http.ResponseWriter, r *http.Request) {
	session := currentSession(r)
	if err := a.service.Revoke(r.Context(), session, session.ID); err != nil {
		requestError(w, err)
		return
	}
	finishLogout(w, r, session)
	w.Header().Set("X-GalleryGo-Logout-Receipt", session.LogoutReceipt())
	w.WriteHeader(204)
}

// Distinct names prevent an older logout response from replacing a later
// marker. Retire only markers actually observed before this revocation.
func finishLogout(w http.ResponseWriter, r *http.Request, session auth.Session) {
	expireSessionCookie(w, r)
	http.SetCookie(w, &http.Cookie{
		Name: logoutPrefix + session.LogoutMarker(), Value: "1", Path: "/",
		Secure: true, HttpOnly: true, SameSite: http.SameSiteLaxMode,
		MaxAge: int(auth.LogoutMarkerLifetime.Seconds()), Expires: time.Now().UTC().Add(auth.LogoutMarkerLifetime),
	})
	cookies, _ := readSessionCookie(r)
	for _, marker := range cookies.markers {
		expireCookie(w, logoutPrefix+marker)
	}
}

func (a authentication) password(w http.ResponseWriter, r *http.Request) {
	var input passwordRequest
	if !decodeJSON(w, r, &input) {
		return
	}
	if input.OldPassword == "" || len(input.OldPassword) > 72 {
		problem(w, 422, "VALIDATION_FAILED", "The current password is required and must not exceed 72 UTF-8 bytes.")
		return
	}
	session, err := a.service.ChangePassword(r.Context(), currentSession(r), input.OldPassword, input.NewPassword)
	if err != nil {
		requestError(w, err)
		return
	}
	setSessionCookie(w, r, session)
	writeJSON(w, 200, userFromSession(session))
}

func (a authentication) sessions(w http.ResponseWriter, r *http.Request) {
	page, ok := readPage(w, r)
	if !ok {
		return
	}
	items, err := a.service.Sessions(r.Context(), currentSession(r), page.cursor.After, page.limit+1)
	if err != nil {
		requestError(w, err)
		return
	}
	writePage(w, page, items, func(session auth.Session) string { return session.ID })
}

func (a authentication) revoke(w http.ResponseWriter, r *http.Request) {
	session := currentSession(r)
	id := r.PathValue("session_id")
	if err := a.service.Revoke(r.Context(), session, id); err != nil {
		requestError(w, err)
		return
	}
	if id == session.ID {
		finishLogout(w, r, session)
	}
	w.WriteHeader(204)
}
