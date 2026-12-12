package main

import (
	"bytes"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"unicode"
)

// policyFields are the only keys the browser may send for an operational
// policy. The BFF adds the live-guard proof and refuses anything else.
var policyFields = []string{
	"logLevel", "logFormat",
	"inviteTtl", "pairingTtl", "enrollChallengeTtl", "enrollGrantTtl",
	"conversationIdleTtl", "clarificationTimeout", "turnTimeout",
	"maxMessageBytes", "maxMessageBodyBytes",
	"peerQps", "peerBurst", "peerMaxConcurrentTurns", "peerDailyRequestCap",
	"deliveryRetryBaseBackoff", "deliveryRetryMaxBackoff", "deliveryMaxAttempts", "deliveryAckTimeout",
	"wssReadTimeout", "wssWriteTimeout", "wssPingInterval", "wssHandshakeTimeout",
	"wssMaxConnections", "wssMaxConnPerIp", "wssAcceptQps", "wssAcceptBurst",
	"ownerLiveGuardTtl",
	"skillMaxReadBytes", "skillPollFallback", "bindingsMode", "skillWrite",
}

func (s *server) mountSettings(mux *http.ServeMux) {
	if s.signer == nil {
		return
	}
	mux.HandleFunc("POST /api/hub/policy", s.requireSession(s.requireRole(roleAdmin, s.handlePolicy)))
	mux.HandleFunc("POST /api/hub/edge", s.requireSession(s.requireRole(roleAdmin, s.handleEdge)))
}

func (s *server) handlePolicy(w http.ResponseWriter, r *http.Request) {
	if !s.writes.allow() {
		w.Header().Set("Retry-After", "60")
		problem(w, http.StatusTooManyRequests, "too many write actions, slow down")
		return
	}
	if !sameOrigin(r) {
		problem(w, http.StatusForbidden, "cross-origin request refused")
		return
	}
	var body map[string]any
	if !decodeObject(w, r, &body, maxWriteBody) {
		return
	}
	pw, _ := body["password"].(string)
	delete(body, "password")
	if pw == "" || len(pw) > maxPasswordLen {
		problem(w, http.StatusBadRequest, "password is required")
		return
	}
	if !s.stepUp(w, currentUser(r).Name, pw) {
		return
	}
	allowed := map[string]bool{}
	for _, k := range policyFields {
		allowed[k] = true
	}
	out := map[string]any{}
	for k, v := range body {
		if !allowed[k] {
			problem(w, http.StatusBadRequest, "unsupported field")
			return
		}
		switch n := v.(type) {
		case string:
			if !cleanText(n, 32, false) {
				problem(w, http.StatusBadRequest, "invalid "+k)
				return
			}
			out[k] = n
		case float64:
			out[k] = n
		default:
			problem(w, http.StatusBadRequest, "invalid "+k)
			return
		}
	}
	for _, k := range policyFields {
		if _, ok := out[k]; !ok {
			problem(w, http.StatusBadRequest, k+" required")
			return
		}
	}
	s.forwardSigned(w, r, "admin.policy", "policy", "/v1/admin/policy", http.MethodPut, out)
}

func (s *server) handleEdge(w http.ResponseWriter, r *http.Request) {
	if !s.writes.allow() {
		w.Header().Set("Retry-After", "60")
		problem(w, http.StatusTooManyRequests, "too many write actions, slow down")
		return
	}
	if !sameOrigin(r) {
		problem(w, http.StatusForbidden, "cross-origin request refused")
		return
	}
	var body struct {
		Mode     string `json:"mode"`
		Domain   string `json:"domain"`
		Token    string `json:"token"`
		Password string `json:"password"`
	}
	if !decodeObject(w, r, &body, maxWriteBody) {
		return
	}
	if body.Password == "" || len(body.Password) > maxPasswordLen {
		problem(w, http.StatusBadRequest, "password is required")
		return
	}
	if !s.stepUp(w, currentUser(r).Name, body.Password) {
		return
	}
	if body.Mode != "ngrok" && body.Mode != "domain" {
		problem(w, http.StatusBadRequest, "invalid mode")
		return
	}
	if body.Domain != "" && !cleanText(body.Domain, 253, false) {
		problem(w, http.StatusBadRequest, "invalid domain")
		return
	}
	if body.Token != "" && !tokenText(body.Token) {
		problem(w, http.StatusBadRequest, "invalid token")
		return
	}
	out := map[string]any{"mode": body.Mode, "domain": body.Domain}
	if body.Token != "" {
		out["token"] = body.Token
	}
	s.forwardSigned(w, r, "admin.edge", "edge", "/v1/admin/edge", http.MethodPut, out)
}

func tokenText(v string) bool {
	if len(v) < 8 || len(v) > 255 {
		return false
	}
	for _, r := range v {
		if unicode.IsLetter(r) || unicode.IsDigit(r) || r == '_' || r == '-' {
			continue
		}
		return false
	}
	return true
}

func decodeObject(w http.ResponseWriter, r *http.Request, dst any, max int64) bool {
	r.Body = http.MaxBytesReader(w, r.Body, max)
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil || dec.More() {
		problem(w, http.StatusBadRequest, "invalid request body")
		return false
	}
	return true
}

func (s *server) forwardSigned(w http.ResponseWriter, r *http.Request, action, resource, path, method string, fields map[string]any) {
	proof, err := s.signer.prove(action, resource)
	if err != nil {
		problem(w, http.StatusInternalServerError, "signing failed")
		return
	}
	if user := currentUser(r).Name; user != "" {
		fields["dashboardUser"] = user
	}
	fields["liveGuard"] = proof
	out, err := json.Marshal(fields)
	if err != nil {
		problem(w, http.StatusInternalServerError, "request error")
		return
	}
	u := *s.hubBase
	u.Path = path
	req, err := http.NewRequestWithContext(r.Context(), method, u.String(), bytes.NewReader(out))
	if err != nil {
		problem(w, http.StatusInternalServerError, "request error")
		return
	}
	req.Header.Set("Authorization", "Bearer "+s.cfg.HubToken)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	resp, err := s.hub.Do(req)
	if err != nil {
		slog.Warn("dashboard settings failed", "user", currentUser(r).Name, "action", action, "error", "hub unreachable")
		problem(w, http.StatusBadGateway, "hub unreachable")
		return
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(io.LimitReader(resp.Body, maxHubBody+1))
	if err != nil || len(data) > maxHubBody {
		problem(w, http.StatusBadGateway, "hub response unusable")
		return
	}
	slog.Info("dashboard settings", "user", currentUser(r).Name, "action", action, "status", resp.StatusCode)
	switch resp.StatusCode {
	case http.StatusOK, http.StatusBadRequest:
		ctype := resp.Header.Get("Content-Type")
		if ctype == "" {
			ctype = "application/json; charset=utf-8"
		}
		if strings.Contains(ctype, "problem") {
			// The browser reads title. Pass the Hub's safe title through.
			w.Header().Set("Content-Type", "application/json; charset=utf-8")
		} else {
			w.Header().Set("Content-Type", ctype)
		}
		w.WriteHeader(resp.StatusCode)
		_, _ = w.Write(data)
	case http.StatusForbidden:
		problem(w, http.StatusBadGateway, "hub rejected the signed proof (is HUB_DASHBOARD_PUBLIC_KEY this dashboard's key?)")
	default:
		problem(w, http.StatusBadGateway, "hub error")
	}
}
