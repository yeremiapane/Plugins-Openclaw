package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"
)

const (
	maxSkillBody    = 24 << 10
	maxConfigRaw    = 1 << 20
	maxSkillContent = 16 << 10
	skillAction     = "skill.manage"
)

var skillNameRe = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,63}$`)

// skillGuardResource must equal the Hub's api.SkillGuardResource: it binds the
// signed proof to the exact command, content included.
func skillGuardResource(peerID, agentID, op, skill, content string) string {
	sum := sha256.Sum256([]byte(peerID + "\n" + agentID + "\n" + op + "\n" + skill + "\n" + content))
	return hex.EncodeToString(sum[:])
}

type skillRequest struct {
	PeerID  string `json:"peerId"`
	AgentID string `json:"agentId"`
	Op      string `json:"op"`
	Skill   string `json:"skill"`
	Content string `json:"content"`
}

// validSkillSource mirrors the Hub's domain.ValidSkillSource.
func validSkillSource(s string) bool {
	if len(s) < 8 || len(s) > 2048 {
		return false
	}
	if !strings.HasPrefix(s, "https://") && !strings.HasPrefix(s, "npm:") {
		return false
	}
	for _, r := range s {
		if r <= 0x20 || r == 0x7f {
			return false
		}
	}
	return true
}

// mountSkills registers remote skill management (operators and admins).
func (s *server) mountSkills(mux *http.ServeMux) {
	// The command list carries skill bodies read back from machines, so it is operator-only.
	mux.HandleFunc("GET /api/hub/skill-commands", s.requireSession(s.requireRole(roleOperator, func(w http.ResponseWriter, r *http.Request) {
		s.forward(w, r, "/v1/skill-commands")
	})))
	mux.HandleFunc("GET /api/hub/skills/{id}/events", s.requireSession(s.requireRole(roleOperator, s.handleSkillEvents)))
	mux.HandleFunc("POST /api/hub/skills", s.requireSession(s.requireRole(roleOperator, s.handleSkillWrite)))
}

func (s *server) handleSkillWrite(w http.ResponseWriter, r *http.Request) {
	if !s.writes.allow() {
		w.Header().Set("Retry-After", "60")
		problem(w, http.StatusTooManyRequests, "too many write actions, slow down")
		return
	}
	if !sameOrigin(r) {
		problem(w, http.StatusForbidden, "cross-origin request refused")
		return
	}
	var req skillRequest
	r.Body = http.MaxBytesReader(w, r.Body, maxConfigRaw+maxSkillBody)
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	if err := dec.Decode(&req); err != nil || dec.More() {
		problem(w, http.StatusBadRequest, "invalid request body")
		return
	}
	if (req.Op != "put" && req.Op != "delete" && req.Op != "get" && req.Op != "install" && req.Op != "inspect" && req.Op != "config-get" && req.Op != "config-put" && req.Op != "config-models" && req.Op != "config-raw-get" && req.Op != "config-raw-put" && req.Op != "secret-key" && req.Op != "model-install" && req.Op != "model-login" && req.Op != "agent-add" && req.Op != "agent-update" && req.Op != "agent-delete" && req.Op != "ext-get" && req.Op != "ext-act") || !skillNameRe.MatchString(req.Skill) {
		problem(w, http.StatusBadRequest, "invalid op or skill name")
		return
	}
	// These ops run code or delete data on a machine, so they are admin-only, not operator.
	switch req.Op {
	case "install", "config-raw-put", "agent-delete", "ext-act":
		if roleRank(currentUser(r).Role) < roleRank(roleAdmin) {
			problem(w, http.StatusForbidden, "your role ("+currentUser(r).Role+") may not do this; it needs admin")
			return
		}
	}
	if req.PeerID != "" && !idRe.MatchString(req.PeerID) {
		problem(w, http.StatusBadRequest, "invalid peerId")
		return
	}
	if req.AgentID == "" || len(req.AgentID) > 80 || !cleanText(req.AgentID, 80, false) {
		problem(w, http.StatusBadRequest, "invalid agentId")
		return
	}
	if s.refuseHidden(w, req.PeerID, req.AgentID) {
		return
	}
	if req.Op == "install" || req.Op == "inspect" {
		// The machine downloads the source itself; only the link travels (and is signed).
		if !validSkillSource(req.Content) {
			problem(w, http.StatusBadRequest, "invalid source: use an https link or npm:<package>")
			return
		}
	} else if req.Op == "agent-add" || req.Op == "agent-update" || req.Op == "agent-delete" {
		if req.Skill != "agent" || !validConfigPatch(req.Content) {
			problem(w, http.StatusBadRequest, "invalid agent request")
			return
		}
		if req.Op == "agent-delete" && !validAgentDelete(req.Content, req.AgentID) {
			problem(w, http.StatusBadRequest, "deleting needs the agent id typed as confirmation")
			return
		}
	} else if req.Op == "ext-get" || req.Op == "ext-act" {
		if req.Skill != "ext" || !validConfigPatch(req.Content) {
			problem(w, http.StatusBadRequest, "invalid tools request")
			return
		}
		if req.Op == "ext-act" {
			sealed, msg := sealExtSecret(req.Content)
			if msg != "" {
				problem(w, http.StatusBadRequest, msg)
				return
			}
			if msg = extActSafe(sealed); msg != "" {
				problem(w, http.StatusBadRequest, msg)
				return
			}
			req.Content = sealed // a credential, when present, goes on only as ciphertext
		}
	} else if req.Op == "secret-key" || req.Op == "model-install" || req.Op == "model-login" {
		if req.Skill != "config" {
			problem(w, http.StatusBadRequest, "invalid settings request")
			return
		}
		if req.Op == "secret-key" && req.Content != "" {
			problem(w, http.StatusBadRequest, "invalid settings request")
			return
		}
		if req.Op == "model-login" && (!validConfigPatch(req.Content) || !validLoginRequest(req.Content)) {
			problem(w, http.StatusBadRequest, "invalid settings request")
			return
		}
		if req.Op == "model-install" {
			sealed, msg := sealModelInstall(req.Content)
			if msg != "" {
				problem(w, http.StatusBadRequest, msg)
				return
			}
			if strings.Contains(sealed, `"apiKey"`) || strings.Contains(sealed, `"publicKey"`) {
				problem(w, http.StatusBadRequest, "credential was not sealed")
				return
			}
			req.Content = sealed // only ciphertext goes on from here
		}
	} else if strings.HasPrefix(req.Op, "config-") {
		bad := req.Skill != "config"
		switch req.Op {
		case "config-put":
			bad = bad || !validConfigPatch(req.Content)
		case "config-models":
			bad = bad || (req.Content != "" && !validConfigPatch(req.Content))
		case "config-raw-put":
			bad = bad || req.Content == "" || len(req.Content) > maxConfigRaw || strings.ContainsRune(req.Content, 0)
		default: // config-get, config-raw-get
			bad = bad || req.Content != ""
		}
		if bad {
			problem(w, http.StatusBadRequest, "invalid settings request")
			return
		}
	} else if req.Op != "put" && req.Content != "" || req.Op == "put" && (req.Content == "" || len(req.Content) > maxSkillContent || !strings.HasPrefix(req.Content, "---\n")) {
		problem(w, http.StatusBadRequest, "invalid skill content")
		return
	}
	proof, err := s.signer.prove(skillAction, skillGuardResource(req.PeerID, req.AgentID, req.Op, req.Skill, req.Content))
	if err != nil {
		problem(w, http.StatusInternalServerError, "signing failed")
		return
	}
	out, _ := json.Marshal(map[string]any{
		"peerId": req.PeerID, "agentId": req.AgentID, "op": req.Op, "skill": req.Skill, "content": req.Content, "liveGuard": proof,
	})
	u := *s.hubBase
	u.Path = "/v1/skill-commands"
	hreq, err := http.NewRequestWithContext(r.Context(), http.MethodPost, u.String(), bytes.NewReader(out))
	if err != nil {
		problem(w, http.StatusInternalServerError, "request error")
		return
	}
	hreq.Header.Set("Authorization", "Bearer "+s.cfg.HubToken)
	hreq.Header.Set("Content-Type", "application/json")
	hreq.Header.Set("Accept", "application/json")
	resp, err := s.hub.Do(hreq)
	if err != nil {
		problem(w, http.StatusBadGateway, "hub unreachable")
		return
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(io.LimitReader(resp.Body, maxHubBody+1))
	if err != nil || len(data) > maxHubBody {
		problem(w, http.StatusBadGateway, "hub response unusable")
		return
	}
	slog.Info("dashboard skill command", "user", currentUser(r).Name, "op", req.Op, "skill", req.Skill, "agent", req.AgentID, "peer", req.PeerID, "status", resp.StatusCode)
	switch resp.StatusCode {
	case http.StatusOK, http.StatusBadRequest, http.StatusNotFound:
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.WriteHeader(resp.StatusCode)
		_, _ = w.Write(data)
	case http.StatusForbidden:
		problem(w, http.StatusBadGateway, "hub rejected the signed proof")
	default:
		problem(w, http.StatusBadGateway, "hub error")
	}
}

// handleSkillEvents relays the Hub's server-sent status stream for one skill
// command, so the browser waits for the answer instead of polling. It carries
// the same data as GET /api/hub/skill-commands, so it has the same role gate.
func (s *server) handleSkillEvents(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if !idRe.MatchString(id) {
		problem(w, http.StatusBadRequest, "invalid id")
		return
	}
	fl, ok := w.(http.Flusher)
	if !ok {
		problem(w, http.StatusInternalServerError, "streaming unsupported")
		return
	}
	u := *s.hubBase
	u.Path = "/v1/skill-commands/" + id + "/events"
	req, err := http.NewRequestWithContext(r.Context(), http.MethodGet, u.String(), nil)
	if err != nil {
		problem(w, http.StatusInternalServerError, "request error")
		return
	}
	req.Header.Set("Authorization", "Bearer "+s.cfg.HubToken)
	req.Header.Set("Accept", "text/event-stream")
	// The shared Hub client has a 15s total timeout, which would cut the stream.
	stream := &http.Client{Transport: s.hub.Transport, CheckRedirect: s.hub.CheckRedirect}
	resp, err := stream.Do(req)
	if err != nil {
		problem(w, http.StatusBadGateway, "hub unreachable")
		return
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		problem(w, http.StatusBadGateway, "hub refused the stream")
		return
	}
	// The server's 60s write timeout is for ordinary responses.
	_ = http.NewResponseController(w).SetWriteDeadline(time.Time{})
	h := w.Header()
	h.Set("Content-Type", "text/event-stream")
	h.Set("Cache-Control", "no-store")
	h.Set("X-Accel-Buffering", "no")
	w.WriteHeader(http.StatusOK)
	fl.Flush()
	buf := make([]byte, 4096)
	for {
		n, err := resp.Body.Read(buf)
		if n > 0 {
			if _, werr := w.Write(buf[:n]); werr != nil {
				return
			}
			fl.Flush()
		}
		if err != nil {
			return
		}
	}
}

// validConfigPatch mirrors the Hub: a small JSON object of setting names to scalars.
func validConfigPatch(s string) bool {
	if len(s) < 2 || len(s) > maxSkillContent {
		return false
	}
	var m map[string]any
	if err := json.Unmarshal([]byte(s), &m); err != nil || len(m) == 0 || len(m) > 32 {
		return false
	}
	for k, v := range m {
		if k == "" || len(k) > 64 {
			return false
		}
		switch x := v.(type) {
		case string:
			// A sealed credential is ciphertext, longer than an ordinary setting.
			limit := 512
			if k == "sealed" {
				limit = 1024
			}
			// An MCP OAuth redirect pasted from the browser address bar.
			if k == "code" {
				limit = 2000
			}
			if len(x) > limit || strings.ContainsAny(x, "\x00\r\n") {
				return false
			}
		case float64, bool:
		default:
			return false
		}
	}
	return true
}

// sealModelInstall turns the browser's {provider,label,apiKey,publicKey} into the
// {provider,label,sealed} the machine opens. The plaintext key never leaves this function.
func sealModelInstall(content string) (string, string) {
	var in struct {
		Provider  string `json:"provider"`
		Label     string `json:"label"`
		APIKey    string `json:"apiKey"`
		PublicKey string `json:"publicKey"`
	}
	if err := json.Unmarshal([]byte(content), &in); err != nil {
		return "", "invalid request"
	}
	if !modelProviderRe.MatchString(in.Provider) || (in.Label != "" && !modelLabelRe.MatchString(in.Label)) {
		return "", "invalid provider or label"
	}
	if len(in.APIKey) < 8 || len(in.APIKey) > 400 || strings.ContainsAny(in.APIKey, " \t\r\n\x00") {
		return "", "the key does not look like an API key"
	}
	sealed, err := sealTo(in.PublicKey, []byte(in.APIKey))
	if err != nil {
		return "", "could not protect the key for that machine"
	}
	out, _ := json.Marshal(map[string]string{"provider": in.Provider, "label": in.Label, "sealed": sealed})
	return string(out), ""
}

// sealExtSecret replaces a plain "secret" (plus the machine's "publicKey") in a tools request with
// "sealed" ciphertext, so the Hub and the queue never see the credential. No secret: unchanged.
func sealExtSecret(content string) (string, string) {
	var in map[string]any
	if err := json.Unmarshal([]byte(content), &in); err != nil {
		return "", "invalid request"
	}
	secret, has := in["secret"]
	if !has {
		if _, bad := in["sealed"]; bad || in["publicKey"] != nil {
			return "", "invalid request"
		}
		return content, ""
	}
	s, _ := secret.(string)
	pub, _ := in["publicKey"].(string)
	if _, bad := in["sealed"]; bad || len(s) < 4 || len(s) > 300 || strings.ContainsAny(s, "\x00\r\n") {
		return "", "the credential does not look valid"
	}
	sealed, err := sealTo(pub, []byte(s))
	if err != nil {
		return "", "could not protect the credential for that machine"
	}
	delete(in, "secret")
	delete(in, "publicKey")
	in["sealed"] = sealed
	out, _ := json.Marshal(in)
	return string(out), ""
}

// extActSafe refuses a tools request that still carries a plaintext credential, or an MCP
// address that is not https or that embeds a credential in the URL.
func extActSafe(content string) string {
	var in map[string]any
	if err := json.Unmarshal([]byte(content), &in); err != nil {
		return "invalid request"
	}
	for _, key := range []string{"secret", "apiKey", "publicKey", "token", "password"} {
		if _, ok := in[key]; ok {
			return "credential must be sealed"
		}
	}
	action, _ := in["action"].(string)
	kind, _ := in["kind"].(string)
	if (action == "install" || action == "add") && kind == "mcp" {
		url, _ := in["url"].(string)
		if url != "" && !mcpURLAllowed(url) {
			return "MCP address must be https and must not carry a credential"
		}
	}
	return ""
}

func mcpURLAllowed(raw string) bool {
	if len(raw) < 12 || len(raw) > 300 || strings.ContainsAny(raw, " \t\r\n\"'`$;&|<>\\") {
		return false
	}
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "https" || u.Host == "" || u.User != nil {
		return false
	}
	q := strings.ToLower(u.RawQuery)
	for _, key := range []string{"api_key=", "apikey=", "token=", "secret=", "password=", "access_token=", "authorization="} {
		if strings.Contains(q, key) {
			return false
		}
	}
	return true
}

var (
	modelProviderRe = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{0,63}$`)
	modelLabelRe    = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9 ._@+-]{0,63}$`)
)

// validLoginRequest accepts {"provider","label"} to start a login or {"loginId"} to poll one.
func validLoginRequest(content string) bool {
	var in map[string]any
	if json.Unmarshal([]byte(content), &in) != nil {
		return false
	}
	if id, ok := in["loginId"].(string); ok {
		if !loginIDRe.MatchString(id) {
			return false
		}
		if code, has := in["code"]; has {
			c, _ := code.(string)
			return len(in) == 2 && loginCodeOK(c)
		}
		return len(in) == 1
	}
	p, _ := in["provider"].(string)
	l, hasLabel := in["label"].(string)
	return modelProviderRe.MatchString(p) && (!hasLabel || l == "" || modelLabelRe.MatchString(l)) && len(in) <= 2
}

var (
	loginIDRe   = regexp.MustCompile(`^[a-f0-9]{8,32}$`)
	loginCodeRe = regexp.MustCompile(`^[A-Za-z0-9#_.~-]{4,300}$`)
)

// loginCodeOK accepts a short device code or the loopback callback the browser could not open.
func loginCodeOK(c string) bool {
	if len(c) < 4 || len(c) > 2000 || strings.ContainsAny(c, "\x00\r\n") {
		return false
	}
	if loginCodeRe.MatchString(c) {
		return true
	}
	if strings.Contains(c, "://") {
		u, err := url.Parse(c)
		if err != nil || u.Scheme != "http" || u.User != nil {
			return false
		}
		host := u.Hostname()
		if host != "127.0.0.1" && host != "localhost" && host != "::1" {
			return false
		}
		q := u.RawQuery
		return strings.Contains(q, "code=") || strings.Contains(q, "error=")
	}
	return strings.Contains(c, "code=") || strings.HasPrefix(c, "error=")
}

// validAgentDelete: a delete request must carry exactly {"confirm": <the agent's own id>}.
func validAgentDelete(content, agentID string) bool {
	var m map[string]any
	if json.Unmarshal([]byte(content), &m) != nil || len(m) < 1 || len(m) > 2 {
		return false
	}
	c, ok := m["confirm"].(string)
	if !ok {
		return false
	}
	// A Hermes profile is deleted by its own id: it is what must be typed.
	if p, has := m["profile"]; has {
		ps, isStr := p.(string)
		return len(m) == 2 && isStr && ps != "" && c == ps
	}
	return len(m) == 1 && c == agentID
}
