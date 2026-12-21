package main

import (
	"bytes"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"strings"
)

const linkSetAction = "link.set"

// linkPairBinding must equal the Hub's api.LinkPairBinding: the signed proof
// is bound to the two peers, in canonical order.
func linkPairBinding(x, y string) string {
	if x > y {
		x, y = y, x
	}
	return x + ":" + y
}

type linkSetRequest struct {
	PeerA     string `json:"peerA"`
	PeerB     string `json:"peerB"`
	Direction string `json:"direction"`
}

// mountLinks registers the peer-link write that does not fit the one-field
// writeRoutes table (removal does, and lives there).
func (s *server) mountLinks(mux *http.ServeMux) {
	mux.HandleFunc("POST /api/hub/links", s.requireSession(s.handleLinkSet))
	mux.HandleFunc("POST /api/hub/links/{id}/policy", s.requireSession(s.handleLinkPolicy))
	mux.HandleFunc("POST /api/hub/governance", s.requireSession(s.handleGovernanceSet))
}

func (s *server) handleLinkSet(w http.ResponseWriter, r *http.Request) {
	hold := s.openWrite(w, r)
	if hold == nil {
		return
	}
	defer hold.refund()
	var req linkSetRequest
	if !decodeWriteBody(w, r, &req) {
		return
	}
	if !idRe.MatchString(req.PeerA) || !idRe.MatchString(req.PeerB) || req.PeerA == req.PeerB {
		problem(w, http.StatusBadRequest, "pick two different peers")
		return
	}
	if req.Direction != "a_to_b" && req.Direction != "b_to_a" && req.Direction != "both" {
		problem(w, http.StatusBadRequest, "direction must be a_to_b, b_to_a or both")
		return
	}
	hold.keep()
	s.relaySigned(w, r, linkSetAction, linkPairBinding(req.PeerA, req.PeerB), "/v1/links", map[string]any{
		"peerA": req.PeerA, "peerB": req.PeerB, "direction": req.Direction,
	}, strings.Join([]string{req.PeerA, req.PeerB}, ","))
}

// writeGate applies the checks every dashboard write shares: the per-minute
// budget and the same-origin rule. It answers the request itself on refusal.
func (s *server) openWrite(w http.ResponseWriter, r *http.Request) *writeHold {
	if s.writes != nil && !s.writes.allow() {
		w.Header().Set("Retry-After", "60")
		problem(w, http.StatusTooManyRequests, "too many write actions, slow down")
		return nil
	}
	if !sameOrigin(r) {
		if s.writes != nil {
			s.writes.refund()
		}
		problem(w, http.StatusForbidden, "cross-origin request refused")
		return nil
	}
	if s.writes == nil {
		return &writeHold{}
	}
	return &writeHold{lim: s.writes}
}

func (s *server) writeGate(w http.ResponseWriter, r *http.Request) bool {
	return s.openWrite(w, r) != nil
}

// decodeWriteBody reads one strict JSON object; unknown fields are refused.
func decodeWriteBody(w http.ResponseWriter, r *http.Request, v any) bool {
	r.Body = http.MaxBytesReader(w, r.Body, maxWriteBody)
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	if err := dec.Decode(v); err != nil || dec.More() {
		problem(w, http.StatusBadRequest, "invalid request body")
		return false
	}
	return true
}

// relaySigned signs a live-guard proof for action on binding, posts payload
// (plus reason and proof) to the Hub path and relays the answer.
func (s *server) relaySigned(w http.ResponseWriter, r *http.Request, action, binding, hubPath string, payload map[string]any, logTarget string) {
	proof, err := s.signer.prove(action, binding)
	if err != nil {
		problem(w, http.StatusInternalServerError, "signing failed")
		return
	}
	payload["reason"] = "dashboard"
	payload["liveGuard"] = proof
	out, _ := json.Marshal(payload)
	u := *s.hubBase
	u.Path = hubPath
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
		slog.Warn("dashboard write failed", "user", currentUser(r).Name, "action", action, "error", "hub unreachable")
		problem(w, http.StatusBadGateway, "hub unreachable")
		return
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(io.LimitReader(resp.Body, maxHubBody+1))
	if err != nil || len(data) > maxHubBody {
		problem(w, http.StatusBadGateway, "hub response unusable")
		return
	}
	slog.Info("dashboard write", "user", currentUser(r).Name, "action", action, "target", logTarget, "status", resp.StatusCode)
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
