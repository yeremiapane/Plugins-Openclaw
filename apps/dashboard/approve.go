package main

import (
	"bytes"
	"crypto/ed25519"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"strconv"
	"strings"
)

const tagApproval = "openclaw-superlink:approval:v1"

// approvalMessage mirrors the Hub's enrollment.approvalMessage byte for byte
// (golden-tested against tests/contract/vectors/enrollment.json). The signed
// consent binds pairing, invite, both key fingerprints, the committed nonce
// hash, the expiry and the signing side.
func approvalMessage(pairingID, inviteID, ownerAFP, peerBFP, nonceHashHex string, expiresUnix int64, side string) []byte {
	return []byte(strings.Join([]string{
		tagApproval, pairingID, inviteID, ownerAFP, peerBFP, nonceHashHex,
		strconv.FormatInt(expiresUnix, 10), side,
	}, "\n"))
}

// hubPairing is the subset of the Hub's pairingView the approval needs.
type hubPairing struct {
	PairingID             string `json:"pairingId"`
	InviteID              string `json:"inviteId"`
	State                 string `json:"state"`
	OwnerAFingerprint     string `json:"ownerAFingerprint"`
	PeerBFingerprint      string `json:"peerBFingerprint"`
	VerificationNonceHash string `json:"verificationNonceHash"`
	ExpiresAt             string `json:"expiresAt"`
}

// hubCall performs one bounded Hub request with the owner bearer.
func (s *server) hubCall(r *http.Request, method, path string, body []byte) (int, []byte, error) {
	u := *s.hubBase
	u.Path = path
	var rd io.Reader
	if body != nil {
		rd = bytes.NewReader(body)
	}
	req, err := http.NewRequestWithContext(r.Context(), method, u.String(), rd)
	if err != nil {
		return 0, nil, err
	}
	req.Header.Set("Authorization", "Bearer "+s.cfg.HubToken)
	req.Header.Set("Accept", "application/json")
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := s.hub.Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(io.LimitReader(resp.Body, maxHubBody+1))
	if err != nil || len(data) > maxHubBody {
		return 0, nil, io.ErrUnexpectedEOF
	}
	return resp.StatusCode, data, nil
}

func (s *server) mountApprove(mux *http.ServeMux) {
	if s.signer == nil {
		return
	}
	mux.HandleFunc("POST /api/hub/pairings/{id}/approve",
		s.requireSession(s.requireRole(roleAdmin, s.handleApprove)))
}

// handleApprove activates a pairing from the dashboard. It is the most
// sensitive action the dashboard has, so on top of session + CSRF + role it
// requires: the admin's password again (step-up), the peer's key fingerprint
// typed by the admin (matched against the Hub's record, so a tampered or
// swapped pairing cannot be approved blindly), and the pairing being in the
// exact state the Hub requires.
func (s *server) handleApprove(w http.ResponseWriter, r *http.Request) {
	if !s.writes.allow() {
		w.Header().Set("Retry-After", "60")
		problem(w, http.StatusTooManyRequests, "too many write actions, slow down")
		return
	}
	if !sameOrigin(r) {
		problem(w, http.StatusForbidden, "cross-origin request refused")
		return
	}
	id := r.PathValue("id")
	if !idRe.MatchString(id) {
		problem(w, http.StatusBadRequest, "invalid id")
		return
	}
	var body struct {
		Fingerprint string `json:"fingerprint"`
		Password    string `json:"password"`
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxWriteBody)
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	if err := dec.Decode(&body); err != nil || dec.More() {
		problem(w, http.StatusBadRequest, "invalid request body")
		return
	}
	body.Fingerprint = strings.TrimSpace(body.Fingerprint)
	if !cleanText(body.Fingerprint, 128, false) || body.Password == "" || len(body.Password) > maxPasswordLen {
		problem(w, http.StatusBadRequest, "fingerprint and password are required")
		return
	}
	me := currentUser(r)
	if !s.stepUp(w, me.Name, body.Password) {
		return
	}

	status, data, err := s.hubCall(r, http.MethodGet, "/v1/pairings/"+url.PathEscape(id), nil)
	if err != nil {
		problem(w, http.StatusBadGateway, "hub unreachable")
		return
	}
	if status != http.StatusOK {
		s.relayHub(w, status, data)
		return
	}
	var p hubPairing
	if err := json.Unmarshal(data, &p); err != nil || p.PairingID != id {
		problem(w, http.StatusBadGateway, "hub response unusable")
		return
	}
	if p.State != "pending_a_approval" {
		problem(w, http.StatusConflict, "pairing is not waiting for owner approval (state="+p.State+")")
		return
	}
	if subtle.ConstantTimeCompare([]byte(body.Fingerprint), []byte(p.PeerBFingerprint)) != 1 {
		slog.Warn("dashboard approve: fingerprint mismatch", "user", me.Name, "pairing", id)
		problem(w, http.StatusConflict, "fingerprint does not match the peer's key; do not approve")
		return
	}
	exp, err := parseUnix(p.ExpiresAt)
	if err != nil {
		problem(w, http.StatusBadGateway, "hub response unusable")
		return
	}
	msg := approvalMessage(p.PairingID, p.InviteID, p.OwnerAFingerprint, p.PeerBFingerprint, p.VerificationNonceHash, exp, "OWNER_A")
	sig := ed25519.Sign(s.signer.priv, msg)
	proof, err := s.signer.prove("pairing.approve", id)
	if err != nil {
		problem(w, http.StatusInternalServerError, "signing failed")
		return
	}
	out, _ := json.Marshal(map[string]any{
		"expectedBFingerprint": p.PeerBFingerprint,
		"signature":            base64.RawURLEncoding.EncodeToString(sig),
		"liveGuard":            proof,
	})
	status, data, err = s.hubCall(r, http.MethodPost, "/v1/pairings/"+url.PathEscape(id)+"/approve-owner", out)
	if err != nil {
		slog.Warn("dashboard approve failed", "user", me.Name, "pairing", id, "error", "hub unreachable")
		problem(w, http.StatusBadGateway, "hub unreachable")
		return
	}
	slog.Info("dashboard write", "user", me.Name, "action", "pairing.approve", "target", id, "status", status)
	s.relayHub(w, status, data)
}

// relayHub passes through the Hub statuses a user can act on; credential or
// proof problems are operator issues and surface as 502.
func (s *server) relayHub(w http.ResponseWriter, status int, data []byte) {
	switch status {
	case http.StatusOK, http.StatusCreated, http.StatusBadRequest, http.StatusNotFound, http.StatusConflict:
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(status)
		_, _ = w.Write(data)
	case http.StatusUnauthorized, http.StatusForbidden:
		problem(w, http.StatusBadGateway, "hub rejected the signed proof (is HUB_DASHBOARD_PUBLIC_KEY this dashboard's key?)")
	default:
		problem(w, http.StatusBadGateway, "hub error")
	}
}
