package main

import (
	"bytes"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"time"
	"unicode"
)

// writeRoute is one allow-listed Hub mutation. The browser supplies only the
// named text field; the BFF adds the live-guard proof, which the browser can
// never forge because the signing key lives only here.
type writeRoute struct {
	action  string // Hub live-guard action, e.g. "peer.revoke"
	hubPath string // "%s" is replaced by the validated id ("" = no id)
	field   string // the single client-supplied text field
	hasID   bool
	maxLen  int
}

const maxWriteBody = 4 << 10

// writeLimiter caps write actions per minute across the whole dashboard (a
// single-admin tool): a stolen session cannot mass-mint invites or revoke.
type writeLimiter struct {
	mu    sync.Mutex
	times []time.Time
	max   int
	now   func() time.Time
}

func (l *writeLimiter) allow() bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := l.now()
	kept := l.times[:0]
	for _, t := range l.times {
		if now.Sub(t) < time.Minute {
			kept = append(kept, t)
		}
	}
	l.times = kept
	if len(l.times) >= l.max {
		return false
	}
	l.times = append(l.times, now)
	return true
}

func (l *writeLimiter) refund() {
	if l == nil {
		return
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if n := len(l.times); n > 0 {
		l.times = l.times[:n-1]
	}
}

// writeHold spends one write slot. refund gives it back when the request was invalid.
type writeHold struct{ lim *writeLimiter }

func (h *writeHold) refund() {
	if h != nil && h.lim != nil {
		h.lim.refund()
		h.lim = nil
	}
}

func (h *writeHold) keep() {
	if h != nil {
		h.lim = nil
	}
}

var writeRoutes = map[string]writeRoute{
	"POST /api/hub/invites":                    {"peer.invite", "/v1/invites", "label", false, 128},
	"POST /api/hub/invites/{id}/revoke":        {"invite.revoke", "/v1/invites/%s/revoke", "reason", true, 64},
	"POST /api/hub/peers/{id}/revoke":          {"peer.revoke", "/v1/peers/%s/revoke", "reason", true, 64},
	"POST /api/hub/peers/{id}/purge":           {"peer.purge", "/v1/peers/%s/purge", "reason", true, 64},
	"POST /api/hub/peers/{id}/description":     {"peer.describe", "/v1/peers/%s/description", "description", true, 512},
	"POST /api/hub/peers/{id}/display-name":    {"peer.rename", "/v1/peers/%s/display-name", "displayName", true, 64},
	"POST /api/hub/peers/{id}/tags":            {"peer.tag", "/v1/peers/%s/tags", "tags", true, 400},
	"POST /api/hub/peers/{id}/autostart":       {"peer.autostart", "/v1/peers/%s/autostart", "autostart", true, 3},
	"POST /api/hub/peers/{id}/bindings":        {"binding.set", "/v1/peers/%s/bindings", "agentId", true, 64},
	"POST /api/hub/peers/{id}/bindings/remove": {"binding.remove", "/v1/peers/%s/bindings/remove", "agentId", true, 64},
	"POST /api/hub/pairings/{id}/reject":       {"pairing.reject", "/v1/pairings/%s/reject", "reason", true, 64},
	"POST /api/hub/health/{id}/ack":            {"health.ack", "/v1/health/%s/ack", "reason", true, 64},
	"POST /api/hub/links/{id}/remove":          {"link.remove", "/v1/links/%s/remove", "reason", true, 64},
}

// mountWrites registers the write routes. Without a signing key nothing is
// mounted, so the dashboard stays strictly read-only.
func (s *server) mountWrites(mux *http.ServeMux) {
	if s.signer == nil {
		return
	}
	s.mountApprove(mux)
	s.mountSettings(mux)
	s.mountSkills(mux)
	s.mountSkillPackages(mux)
	s.mountLinks(mux)
	for pattern, rt := range writeRoutes {
		mux.HandleFunc(pattern, s.requireSession(s.handleWrite(rt)))
	}
}

var agentRe = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,63}$`)

var tagRe = regexp.MustCompile(`^[a-z0-9][a-z0-9._:-]*$`)

const (
	maxTags   = 10
	maxTagLen = 32
)

// parseTags turns "Finance, region:id" into ["finance","region:id"]: split on
// commas, trim, lowercase, drop blanks and duplicates. ok=false when a tag is
// malformed or there are too many. An empty input clears the tags.
func parseTags(raw string) (tags []string, ok bool) {
	seen := map[string]bool{}
	tags = []string{}
	for _, p := range strings.Split(raw, ",") {
		t := strings.ToLower(strings.TrimSpace(p))
		if t == "" || seen[t] {
			continue
		}
		if len(t) > maxTagLen || !tagRe.MatchString(t) {
			return nil, false
		}
		seen[t] = true
		tags = append(tags, t)
	}
	return tags, len(tags) <= maxTags
}

func cleanText(v string, max int, allowEmpty bool) bool {
	if (!allowEmpty && strings.TrimSpace(v) == "") || len(v) > max {
		return false
	}
	for _, r := range v {
		if unicode.IsControl(r) || unicode.Is(unicode.Cf, r) { // any control rune (even newline) and invisible/bidi format chars
			return false
		}
	}
	return true
}

func (s *server) handleWrite(rt writeRoute) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		hold := s.openWrite(w, r)
		if hold == nil {
			return
		}
		defer hold.refund()
		id := ""
		if rt.hasID {
			id = r.PathValue("id")
			if !idRe.MatchString(id) {
				problem(w, http.StatusBadRequest, "invalid id")
				return
			}
		}
		var body map[string]string
		r.Body = http.MaxBytesReader(w, r.Body, maxWriteBody)
		dec := json.NewDecoder(r.Body)
		if err := dec.Decode(&body); err != nil || dec.More() {
			problem(w, http.StatusBadRequest, "invalid request body")
			return
		}
		for k := range body {
			if k != rt.field {
				problem(w, http.StatusBadRequest, "unsupported field")
				return
			}
		}
		val, present := body[rt.field]
		if !present {
			problem(w, http.StatusBadRequest, rt.field+" required")
			return
		}
		// description, display name and tags may be cleared with an empty value.
		clearable := rt.field == "description" || rt.field == "displayName" || rt.field == "tags"
		if !cleanText(val, rt.maxLen, clearable) {
			problem(w, http.StatusBadRequest, "invalid "+rt.field)
			return
		}
		if rt.field == "agentId" && !agentRe.MatchString(val) {
			problem(w, http.StatusBadRequest, "invalid agentId")
			return
		}
		if rt.field == "agentId" && s.refuseHidden(w, "", val) { // a binding is an owner-side agent's setting
			return
		}
		var sendVal any = val
		var tags []string
		if rt.field == "tags" {
			parsed, ok := parseTags(val)
			if !ok {
				problem(w, http.StatusBadRequest, "invalid tags")
				return
			}
			tags = parsed
			sendVal = tags
		}
		if rt.field == "autostart" { // "on" | "off" -> bool; anything else is refused, never read as off
			if val != "on" && val != "off" {
				problem(w, http.StatusBadRequest, "autostart must be on or off")
				return
			}
			sendVal = val == "on"
		}
		resource := id
		switch rt.action {
		case "peer.invite":
			resource = contentResource(val)
		case "peer.describe", "peer.rename":
			resource = contentResource(id, val)
		case "peer.tag":
			resource = contentResource(append([]string{id}, tags...)...)
		case "peer.autostart":
			flag := "false"
			if sendVal == true {
				flag = "true"
			}
			resource = contentResource(id, flag)
		}
		hold.keep()
		proof, err := s.signer.prove(rt.action, resource)
		if err != nil {
			problem(w, http.StatusInternalServerError, "signing failed")
			return
		}
		out, _ := json.Marshal(map[string]any{rt.field: sendVal, "liveGuard": proof})

		path := rt.hubPath
		if rt.hasID {
			path = strings.Replace(path, "%s", url.PathEscape(id), 1)
		}
		u := *s.hubBase
		u.Path = path
		req, err := http.NewRequestWithContext(r.Context(), http.MethodPost, u.String(), bytes.NewReader(out))
		if err != nil {
			problem(w, http.StatusInternalServerError, "request error")
			return
		}
		req.Header.Set("Authorization", "Bearer "+s.cfg.HubToken)
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Accept", "application/json")

		resp, err := s.hub.Do(req)
		if err != nil {
			slog.Warn("dashboard write failed", "user", currentUser(r).Name, "action", rt.action, "target", id, "error", "hub unreachable")
			problem(w, http.StatusBadGateway, "hub unreachable")
			return
		}
		defer resp.Body.Close()
		data, err := io.ReadAll(io.LimitReader(resp.Body, maxHubBody+1))
		if err != nil || len(data) > maxHubBody {
			problem(w, http.StatusBadGateway, "hub response unusable")
			return
		}
		slog.Info("dashboard write", "user", currentUser(r).Name, "action", rt.action, "target", id, "status", resp.StatusCode)
		switch resp.StatusCode {
		case http.StatusOK, http.StatusCreated, http.StatusBadRequest, http.StatusNotFound, http.StatusConflict:
			w.Header().Set("Content-Type", "application/json; charset=utf-8")
			w.WriteHeader(resp.StatusCode)
			_, _ = w.Write(data)
		case http.StatusForbidden:
			problem(w, http.StatusBadGateway, "hub rejected the signed proof (is HUB_DASHBOARD_PUBLIC_KEY this dashboard's key?)")
		default:
			problem(w, http.StatusBadGateway, "hub error")
		}
	}
}
