package api

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/openclaw/superlink/hub/internal/auth"
	"github.com/openclaw/superlink/hub/internal/domain"
	"github.com/openclaw/superlink/hub/internal/enrollment"
	protocolv1 "github.com/openclaw/superlink/protocol/v1"
)

// Action labels must exactly match the owner's signed live-guard binding.
const (
	actionInvite           = "peer.invite"
	actionInviteRevoke     = "invite.revoke"
	actionPairingReject    = "pairing.reject"
	actionPeerRevoke       = "peer.revoke"
	actionPeerPurge        = "peer.purge"
	actionInitiate         = "conversation.initiate"
	actionFollowUp         = "conversation.ask"
	actionClarifyAnswer    = "clarification.answer"
	actionAttachmentUpload = "attachment.upload"
	actionPeerDescribe     = "peer.describe"
	actionPeerRename       = "peer.rename"
	actionPeerTag          = "peer.tag"
	actionPeerAutostart    = "peer.autostart"
)

const (
	maxIDLen             = 128
	maxLabelLen          = 128
	maxReasonLen         = 64
	maxAttachmentMimeLen = 255
	maxAttachmentNameLen = 255
	maxDescriptionLen    = 512
	maxDisplayNameLen    = 64
	maxTags              = 10
	maxTagLen            = 32
)

// Raw attachment uploads carry metadata and proofs in headers.
const (
	headerAttachmentConversationID = "X-SuperLink-Attachment-Conversation-Id"
	headerAttachmentMimeType       = "X-SuperLink-Attachment-Mime-Type"
	headerAttachmentName           = "X-SuperLink-Attachment-Name"
	headerAttachmentSHA256         = "X-SuperLink-Attachment-Sha256" // lowercase hex
	headerLiveGuardProof           = "X-SuperLink-Live-Guard"        // opaque auth.EncodeGuardToken string
)

// tagPattern: lowercase, digits and . _ : - ; must start with a letter/digit.
var tagPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9._:-]*$`)

func validTags(tags []string) bool {
	if len(tags) > maxTags {
		return false
	}
	seen := make(map[string]bool, len(tags))
	for _, t := range tags {
		if len(t) == 0 || len(t) > maxTagLen || !tagPattern.MatchString(t) || seen[t] {
			return false
		}
		seen[t] = true
	}
	return true
}

var idPattern = regexp.MustCompile(`^[A-Za-z0-9_-]+$`)

func validID(s string) bool {
	return len(s) > 0 && len(s) <= maxIDLen && utf8.ValidString(s) && idPattern.MatchString(s)
}

func validText(s string) bool { return utf8.ValidString(s) && strings.TrimSpace(s) != "" }

func validOperatorField(s string, max int, allowEmpty bool) bool {
	if !utf8.ValidString(s) || len(s) > max || (!allowEmpty && strings.TrimSpace(s) == "") {
		return false
	}
	for _, r := range s {
		if unicode.IsControl(r) || unicode.Is(unicode.Cf, r) {
			return false
		}
	}
	return true
}

// decodeBinary accepts standard and URL-safe base64, padded or raw.
func decodeBinary(s string) ([]byte, error) {
	s = strings.TrimSpace(s)
	for _, enc := range []*base64.Encoding{
		base64.RawURLEncoding, base64.StdEncoding, base64.RawStdEncoding, base64.URLEncoding,
	} {
		if b, err := enc.DecodeString(s); err == nil {
			return b, nil
		}
	}
	return nil, domain.ErrValidation
}

func attachmentBind(refs []protocolv1.AttachmentRef) string {
	parts := make([]string, len(refs))
	for i, ref := range refs {
		parts[i] = ref.ID + ":" + ref.SHA256
	}
	return strings.Join(parts, ",")
}

// TurnResource binds a question to its peer or conversation, text, attachments, and agent.
func TurnResource(target, question, agent string, refs []protocolv1.AttachmentRef) string {
	return ContentResource(target, question, attachmentBind(refs), agent)
}

// UploadResource binds an upload proof to the conversation and the declared file.
func UploadResource(conversationID, sha256Hex, name, mimeType string) string {
	return ContentResource(conversationID, sha256Hex, name, mimeType)
}

// sessionOwner is the only authoritative owner identity.
func sessionOwner(r *http.Request) string {
	id, _ := auth.IdentityFrom(r.Context())
	return id.OwnerID
}

type mintInviteRequest struct {
	Label     string          `json:"label"`
	LiveGuard auth.GuardProof `json:"liveGuard"`
}

type mintInviteResponse struct {
	InviteID  string    `json:"inviteId"`
	Token     string    `json:"token"` // raw invite token, delivered to the owner exactly once
	Scope     string    `json:"scope"`
	Label     string    `json:"label"`
	ExpiresAt time.Time `json:"expiresAt"`
}

func (rt *Router) handleMintInvite(w http.ResponseWriter, r *http.Request) {
	var req mintInviteRequest
	if err := rt.decodeJSON(w, r, &req); err != nil {
		writeError(w, err)
		return
	}
	if !validOperatorField(req.Label, maxLabelLen, true) {
		writeProblem(w, http.StatusBadRequest)
		return
	}
	owner := sessionOwner(r)
	// Invite creation requires fresh owner intent.
	token := auth.EncodeGuardToken(req.LiveGuard)
	if !rt.guard.VerifyLiveGuard(r.Context(), owner, token, enrollment.GuardBinding{Action: actionInvite, PairingID: ContentResource(req.Label)}) {
		writeProblem(w, http.StatusForbidden)
		return
	}
	raw, inv, err := rt.enroll.MintInvite(r.Context(), owner, req.Label)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, mintInviteResponse{
		InviteID:  inv.ID,
		Token:     raw,
		Scope:     inv.Scope,
		Label:     inv.Label,
		ExpiresAt: inv.ExpiresAt,
	})
}

type redeemRequest struct {
	Token         string `json:"token"`
	PeerPublicKey string `json:"peerPublicKey"`
	Proof         string `json:"proof"`
}

type redeemResponse struct {
	PairingID         string `json:"pairingId"`
	PeerID            string `json:"peerId"`
	OwnerAFingerprint string `json:"ownerAFingerprint"`
	PeerBFingerprint  string `json:"peerBFingerprint"`
	VerificationNonce string `json:"verificationNonce"` // base64url, for SAS derivation
	SAS               string `json:"sas"`
	// Fields required to reconstruct B's canonical approval message.
	InviteID              string    `json:"inviteId"`
	PairingExpiresAt      time.Time `json:"pairingExpiresAt"`
	VerificationNonceHash string    `json:"verificationNonceHash"`
	State                 string    `json:"state"`
}

func (rt *Router) handleRevokeInvite(w http.ResponseWriter, r *http.Request) {
	var req reasonRequest
	if err := rt.decodeJSON(w, r, &req); err != nil {
		writeError(w, err)
		return
	}
	id := r.PathValue("id")
	if !validID(id) || !validOperatorField(req.Reason, maxReasonLen, false) {
		writeProblem(w, http.StatusBadRequest)
		return
	}
	owner := sessionOwner(r)
	token := auth.EncodeGuardToken(req.LiveGuard)
	if !rt.guard.VerifyLiveGuard(r.Context(), owner, token, enrollment.GuardBinding{Action: actionInviteRevoke, PairingID: id}) {
		writeProblem(w, http.StatusForbidden)
		return
	}
	if err := rt.enroll.RevokeInvite(r.Context(), owner, id, req.Reason); err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

func (rt *Router) handlePurgePeer(w http.ResponseWriter, r *http.Request) {
	var req reasonRequest
	if err := rt.decodeJSON(w, r, &req); err != nil {
		writeError(w, err)
		return
	}
	peerID := r.PathValue("peer_id")
	if !validID(peerID) || !validOperatorField(req.Reason, maxReasonLen, false) {
		writeProblem(w, http.StatusBadRequest)
		return
	}
	owner := sessionOwner(r)
	peer, err := rt.peers.GetPeer(r.Context(), peerID)
	if err != nil {
		writeError(w, err)
		return
	}
	if peer.OwnerID != owner {
		writeProblem(w, http.StatusNotFound)
		return
	}
	token := auth.EncodeGuardToken(req.LiveGuard)
	if !rt.guard.VerifyLiveGuard(r.Context(), owner, token, enrollment.GuardBinding{Action: actionPeerPurge, PairingID: peerID}) {
		writeProblem(w, http.StatusForbidden)
		return
	}
	if err := rt.enroll.PurgePeer(r.Context(), owner, peerID, req.Reason); err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

func (rt *Router) handleRedeem(w http.ResponseWriter, r *http.Request) {
	var req redeemRequest
	if err := rt.decodeJSON(w, r, &req); err != nil {
		writeError(w, err)
		return
	}
	if strings.TrimSpace(req.Token) == "" {
		writeProblem(w, http.StatusBadRequest)
		return
	}
	pub, err := decodeBinary(req.PeerPublicKey)
	if err != nil {
		writeError(w, err)
		return
	}
	proof, err := decodeBinary(req.Proof)
	if err != nil {
		writeError(w, err)
		return
	}
	res, err := rt.enroll.RedeemInvite(r.Context(), req.Token, pub, proof)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, redeemResponse{
		PairingID:             res.PairingID,
		PeerID:                res.PeerID,
		OwnerAFingerprint:     res.OwnerAFingerprint,
		PeerBFingerprint:      res.PeerBFingerprint,
		VerificationNonce:     base64.RawURLEncoding.EncodeToString(res.VerificationNonce),
		SAS:                   res.SAS,
		InviteID:              res.InviteID,
		PairingExpiresAt:      res.PairingExpiresAt,
		VerificationNonceHash: hex.EncodeToString(res.VerificationNonceHash),
		State:                 string(res.State),
	})
}

type approveLocalRequest struct {
	ExpectedAFingerprint string `json:"expectedAFingerprint"`
	Signature            string `json:"signature"`
}

func (rt *Router) handleApproveLocal(w http.ResponseWriter, r *http.Request) {
	var req approveLocalRequest
	if err := rt.decodeJSON(w, r, &req); err != nil {
		writeError(w, err)
		return
	}
	if !validID(r.PathValue("id")) {
		writeProblem(w, http.StatusBadRequest)
		return
	}
	sig, err := decodeBinary(req.Signature)
	if err != nil {
		writeError(w, err)
		return
	}
	if err := rt.enroll.ApproveLocalB(r.Context(), r.PathValue("id"), req.ExpectedAFingerprint, sig); err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

type approveOwnerRequest struct {
	ExpectedBFingerprint string          `json:"expectedBFingerprint"`
	Signature            string          `json:"signature"`
	LiveGuard            auth.GuardProof `json:"liveGuard"`
}

type approveOwnerResponse struct {
	PeerID       string            `json:"peerId"`
	Status       domain.PeerStatus `json:"status"`
	Scope        string            `json:"scope"`
	AllowedKinds []string          `json:"allowedKinds"`
}

func (rt *Router) handleApproveOwner(w http.ResponseWriter, r *http.Request) {
	var req approveOwnerRequest
	if err := rt.decodeJSON(w, r, &req); err != nil {
		writeError(w, err)
		return
	}
	sig, err := decodeBinary(req.Signature)
	if err != nil {
		writeError(w, err)
		return
	}
	id := r.PathValue("id")
	if !validID(id) {
		writeProblem(w, http.StatusBadRequest)
		return
	}
	// Hide foreign pairings and block cross-owner approval.
	p, err := rt.pairings.GetPairing(r.Context(), id)
	if err != nil {
		writeError(w, err)
		return
	}
	if p.OwnerID != sessionOwner(r) {
		writeProblem(w, http.StatusNotFound)
		return
	}
	// Enrollment binds and verifies this opaque proof to the pairing.
	token := auth.EncodeGuardToken(req.LiveGuard)
	res, err := rt.enroll.ApproveOwnerA(r.Context(), id, req.ExpectedBFingerprint, token, sig)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, approveOwnerResponse{
		PeerID:       res.Peer.ID,
		Status:       res.Peer.Status,
		Scope:        res.Credential.Scope,
		AllowedKinds: res.Credential.AllowedKinds,
	})
}

type reasonRequest struct {
	Reason    string          `json:"reason"`
	LiveGuard auth.GuardProof `json:"liveGuard"`
}

func (rt *Router) handleReject(w http.ResponseWriter, r *http.Request) {
	var req reasonRequest
	if err := rt.decodeJSON(w, r, &req); err != nil {
		writeError(w, err)
		return
	}
	id := r.PathValue("id")
	if !validID(id) || !validOperatorField(req.Reason, maxReasonLen, false) {
		writeProblem(w, http.StatusBadRequest)
		return
	}
	// Hide foreign pairings with the same response as missing ones.
	p, err := rt.pairings.GetPairing(r.Context(), id)
	if err != nil {
		writeError(w, err)
		return
	}
	if p.OwnerID != sessionOwner(r) {
		writeProblem(w, http.StatusNotFound)
		return
	}
	owner := sessionOwner(r)
	token := auth.EncodeGuardToken(req.LiveGuard)
	if !rt.guard.VerifyLiveGuard(r.Context(), owner, token, enrollment.GuardBinding{Action: actionPairingReject, PairingID: id}) {
		writeProblem(w, http.StatusForbidden)
		return
	}
	if err := rt.enroll.RejectPairing(r.Context(), id, domain.ActorOwnerA, req.Reason); err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

// pairingView omits raw nonce and key material.
type pairingView struct {
	PairingID             string    `json:"pairingId"`
	InviteID              string    `json:"inviteId"`
	PeerID                string    `json:"peerId"`
	State                 string    `json:"state"`
	OwnerAFingerprint     string    `json:"ownerAFingerprint"`
	PeerBFingerprint      string    `json:"peerBFingerprint"`
	VerificationNonceHash string    `json:"verificationNonceHash"` // lowercase hex
	ExpiresAt             time.Time `json:"expiresAt"`
	CreatedAt             time.Time `json:"createdAt"`
}

func toPairingView(p domain.Pairing) pairingView {
	return pairingView{
		PairingID:             p.ID,
		InviteID:              p.InviteID,
		PeerID:                p.ProposedPeerID,
		State:                 string(p.State),
		OwnerAFingerprint:     p.OwnerAKeyFingerprint,
		PeerBFingerprint:      p.PeerBKeyFingerprint,
		VerificationNonceHash: hex.EncodeToString(p.VerificationNonceHash),
		ExpiresAt:             p.ExpiresAt,
		CreatedAt:             p.CreatedAt,
	}
}

type listPairingsResponse struct {
	Pairings []pairingView `json:"pairings"`
}

func (rt *Router) handleListPairings(w http.ResponseWriter, r *http.Request) {
	// List only the authenticated owner's pending decisions.
	ps, err := rt.pairings.ListPairingsByOwner(r.Context(), sessionOwner(r), true)
	if err != nil {
		writeError(w, err)
		return
	}
	out := make([]pairingView, 0, len(ps))
	for _, p := range ps {
		out = append(out, toPairingView(p))
	}
	writeJSON(w, http.StatusOK, listPairingsResponse{Pairings: out})
}

func (rt *Router) handleGetPairing(w http.ResponseWriter, r *http.Request) {
	if !validID(r.PathValue("id")) {
		writeProblem(w, http.StatusBadRequest)
		return
	}
	p, err := rt.pairings.GetPairing(r.Context(), r.PathValue("id"))
	if err != nil {
		writeError(w, err)
		return
	}
	// Missing and foreign pairings remain indistinguishable.
	if p.OwnerID != sessionOwner(r) {
		writeProblem(w, http.StatusNotFound)
		return
	}
	writeJSON(w, http.StatusOK, toPairingView(p))
}

type peerView struct {
	ID           string            `json:"id"`
	Label        string            `json:"label"`
	Status       domain.PeerStatus `json:"status"`
	Description  string            `json:"description,omitempty"`
	DisplayName  string            `json:"displayName,omitempty"`
	Tags         []string          `json:"tags,omitempty"`
	Autostart    bool              `json:"autostart"`
	ServiceState string            `json:"serviceState,omitempty"`
	LastSeenAt   *time.Time        `json:"lastSeenAt,omitempty"`
	RevokedAt    *time.Time        `json:"revokedAt,omitempty"`
	CreatedAt    time.Time         `json:"createdAt"`
	// Online says whether the peer holds a live connection to this Hub right now.
	// Absent when the Hub cannot tell. The stored Status is not enough: a peer that
	// went away stays "active" until it is revoked.
	Online *bool `json:"online,omitempty"`
}

// peerViewOf is toPeerView plus the live connection state.
func (rt *Router) peerViewOf(p domain.Peer) peerView {
	v := toPeerView(p)
	if rt.presence != nil {
		on := rt.presence(p.ID)
		v.Online = &on
	}
	return v
}

func toPeerView(p domain.Peer) peerView {
	v := peerView{
		ID:         p.ID,
		Label:      p.Label,
		Status:     p.Status,
		LastSeenAt: p.LastSeenAt,
		RevokedAt:  p.RevokedAt,
		CreatedAt:  p.CreatedAt,
	}
	if p.Description != nil {
		v.Description = *p.Description
	}
	if p.DisplayName != nil {
		v.DisplayName = *p.DisplayName
	}
	v.Tags = p.Tags
	v.Autostart = !p.AutostartOff
	v.ServiceState = p.ServiceState
	return v
}

type listPeersResponse struct {
	Peers []peerView `json:"peers"`
}

func (rt *Router) handleListPeers(w http.ResponseWriter, r *http.Request) {
	peers, err := rt.peers.ListPeersByOwner(r.Context(), sessionOwner(r))
	if err != nil {
		writeError(w, err)
		return
	}
	out := make([]peerView, 0, len(peers))
	for _, p := range peers {
		out = append(out, rt.peerViewOf(p))
	}
	writeJSON(w, http.StatusOK, listPeersResponse{Peers: out})
}

func (rt *Router) handleRevoke(w http.ResponseWriter, r *http.Request) {
	var req reasonRequest
	if err := rt.decodeJSON(w, r, &req); err != nil {
		writeError(w, err)
		return
	}
	peerID := r.PathValue("peer_id")
	if !validID(peerID) || !validOperatorField(req.Reason, maxReasonLen, false) {
		writeProblem(w, http.StatusBadRequest)
		return
	}
	peer, err := rt.peers.GetPeer(r.Context(), peerID)
	if err != nil {
		writeError(w, err)
		return
	}
	owner := sessionOwner(r)
	if peer.OwnerID != owner {
		writeProblem(w, http.StatusNotFound)
		return
	}
	token := auth.EncodeGuardToken(req.LiveGuard)
	if !rt.guard.VerifyLiveGuard(r.Context(), owner, token, enrollment.GuardBinding{Action: actionPeerRevoke, PairingID: peerID}) {
		writeProblem(w, http.StatusForbidden)
		return
	}
	if err := rt.enroll.RevokePeer(r.Context(), peerID, domain.ActorOwnerA, req.Reason); err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

// An empty owner-authored description clears it.

type describePeerRequest struct {
	Description string          `json:"description"`
	LiveGuard   auth.GuardProof `json:"liveGuard"`
}

func (rt *Router) handleUpdatePeerDescription(w http.ResponseWriter, r *http.Request) {
	var req describePeerRequest
	if err := rt.decodeJSON(w, r, &req); err != nil {
		writeError(w, err)
		return
	}
	peerID := r.PathValue("peer_id")
	if !validID(peerID) || !validOperatorField(req.Description, maxDescriptionLen, true) {
		writeProblem(w, http.StatusBadRequest)
		return
	}
	peer, err := rt.peers.GetPeer(r.Context(), peerID)
	if err != nil {
		writeError(w, err)
		return
	}
	owner := sessionOwner(r)
	if peer.OwnerID != owner {
		writeProblem(w, http.StatusNotFound)
		return
	}
	token := auth.EncodeGuardToken(req.LiveGuard)
	if !rt.guard.VerifyLiveGuard(r.Context(), owner, token, enrollment.GuardBinding{Action: actionPeerDescribe, PairingID: ContentResource(peerID, req.Description)}) {
		writeProblem(w, http.StatusForbidden)
		return
	}
	updated, err := rt.enroll.UpdatePeerDescription(r.Context(), peerID, req.Description)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, rt.peerViewOf(updated))
}

type renamePeerRequest struct {
	DisplayName string          `json:"displayName"`
	LiveGuard   auth.GuardProof `json:"liveGuard"`
}

type serviceStateRequest struct {
	State string `json:"state"`
}

// authenticatePeer bounds the body read, then checks the peer's signature.
func (rt *Router) authenticatePeer(w http.ResponseWriter, r *http.Request) (string, error) {
	if rt.bodyReadTimeout > 0 {
		controller := http.NewResponseController(w)
		if err := controller.SetReadDeadline(time.Now().Add(rt.bodyReadTimeout)); err != nil {
			return "", err
		}
		defer func() { _ = controller.SetReadDeadline(time.Time{}) }()
	}
	return rt.peerAuth.Authenticate(r)
}

// handlePeerServiceState lets a peer report what its own OS service looks like. Only a fixed set of words is stored.
func (rt *Router) handlePeerServiceState(w http.ResponseWriter, r *http.Request) {
	peerID, err := rt.authenticatePeer(w, r)
	if err != nil {
		writeProblem(w, http.StatusUnauthorized)
		return
	}
	var req serviceStateRequest
	if err := rt.decodeJSON(w, r, &req); err != nil {
		writeError(w, err)
		return
	}
	switch req.State {
	case "installed", "removed", "unavailable", "error":
	default:
		writeProblem(w, http.StatusBadRequest)
		return
	}
	if err := rt.enroll.SetPeerServiceState(r.Context(), peerID, req.State); err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

type autostartPeerRequest struct {
	Autostart *bool           `json:"autostart"`
	LiveGuard auth.GuardProof `json:"liveGuard"`
}

type tagPeerRequest struct {
	Tags      []string        `json:"tags"`
	LiveGuard auth.GuardProof `json:"liveGuard"`
}

// ownedPeerGuarded loads the peer, enforces ownership (404 for foreign peers)
// and verifies the fresh live-guard proof bound to action+peer. It writes the
// error response itself and returns ok=false when the request must stop.
func (rt *Router) ownedPeerGuarded(w http.ResponseWriter, r *http.Request, peerID, action string, proof auth.GuardProof) bool {
	return rt.ownedPeerBound(w, r, peerID, action, peerID, proof)
}

func (rt *Router) ownedPeerBound(w http.ResponseWriter, r *http.Request, peerID, action, resource string, proof auth.GuardProof) bool {
	peer, err := rt.peers.GetPeer(r.Context(), peerID)
	if err != nil {
		writeError(w, err)
		return false
	}
	owner := sessionOwner(r)
	if peer.OwnerID != owner {
		writeProblem(w, http.StatusNotFound)
		return false
	}
	token := auth.EncodeGuardToken(proof)
	if !rt.guard.VerifyLiveGuard(r.Context(), owner, token, enrollment.GuardBinding{Action: action, PairingID: resource}) {
		writeProblem(w, http.StatusForbidden)
		return false
	}
	return true
}

// An empty display name clears it.
func (rt *Router) handleUpdatePeerDisplayName(w http.ResponseWriter, r *http.Request) {
	var req renamePeerRequest
	if err := rt.decodeJSON(w, r, &req); err != nil {
		writeError(w, err)
		return
	}
	peerID := r.PathValue("peer_id")
	if !validID(peerID) || !validOperatorField(req.DisplayName, maxDisplayNameLen, true) {
		writeProblem(w, http.StatusBadRequest)
		return
	}
	if !rt.ownedPeerBound(w, r, peerID, actionPeerRename, ContentResource(peerID, req.DisplayName), req.LiveGuard) {
		return
	}
	updated, err := rt.enroll.UpdatePeerDisplayName(r.Context(), peerID, req.DisplayName)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, rt.peerViewOf(updated))
}

// An empty tag list clears the tags.
func (rt *Router) handleUpdatePeerTags(w http.ResponseWriter, r *http.Request) {
	var req tagPeerRequest
	if err := rt.decodeJSON(w, r, &req); err != nil {
		writeError(w, err)
		return
	}
	peerID := r.PathValue("peer_id")
	if !validID(peerID) || !validTags(req.Tags) {
		writeProblem(w, http.StatusBadRequest)
		return
	}
	if !rt.ownedPeerBound(w, r, peerID, actionPeerTag, ContentResource(append([]string{peerID}, req.Tags...)...), req.LiveGuard) {
		return
	}
	updated, err := rt.enroll.UpdatePeerTags(r.Context(), peerID, req.Tags)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, rt.peerViewOf(updated))
}

// handleSetPeerAutostart switches the peer's OS-service autostart on or off.
func (rt *Router) handleSetPeerAutostart(w http.ResponseWriter, r *http.Request) {
	var req autostartPeerRequest
	if err := rt.decodeJSON(w, r, &req); err != nil {
		writeError(w, err)
		return
	}
	peerID := r.PathValue("peer_id")
	if !validID(peerID) || req.Autostart == nil {
		writeProblem(w, http.StatusBadRequest)
		return
	}
	flag := "false"
	if *req.Autostart {
		flag = "true"
	}
	if !rt.ownedPeerBound(w, r, peerID, actionPeerAutostart, ContentResource(peerID, flag), req.LiveGuard) {
		return
	}
	updated, err := rt.enroll.SetPeerAutostart(r.Context(), peerID, *req.Autostart)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, rt.peerViewOf(updated))
}

type initiateRequest struct {
	PeerID      string                     `json:"peerId"`
	Question    string                     `json:"question"`
	Attachments []protocolv1.AttachmentRef `json:"attachments,omitempty"`
	AgentID     string                     `json:"agentId,omitempty"`
	LiveGuard   auth.GuardProof            `json:"liveGuard"`
}

type initiateResponse struct {
	ConversationID  string                    `json:"conversationId"`
	TurnID          string                    `json:"turnId"`
	RemoteContextID string                    `json:"remoteContextId"`
	Status          domain.ConversationStatus `json:"status"`
}

func (rt *Router) handleInitiate(w http.ResponseWriter, r *http.Request) {
	var req initiateRequest
	if err := rt.decodeJSON(w, r, &req); err != nil {
		writeError(w, err)
		return
	}
	if !validID(req.PeerID) || !validText(req.Question) || protocolv1.ValidateAttachmentRefs(req.Attachments) != nil {
		writeProblem(w, http.StatusBadRequest)
		return
	}
	owner := sessionOwner(r)
	// Bind fresh owner intent to the selected peer.
	token := auth.EncodeGuardToken(req.LiveGuard)
	if !rt.guard.VerifyLiveGuard(r.Context(), owner, token, enrollment.GuardBinding{Action: actionInitiate, PairingID: TurnResource(req.PeerID, req.Question, req.AgentID, req.Attachments)}) {
		writeProblem(w, http.StatusForbidden)
		return
	}
	if req.AgentID != "" || (rt.strictBindings() && rt.bindings != nil) {
		if !domain.ValidAgentID(req.AgentID) {
			writeProblem(w, http.StatusBadRequest)
			return
		}
		if !rt.agentAllowed(w, r, req.AgentID, req.PeerID) {
			return
		}
	}
	conv, turn, err := rt.conv.OpenConversation(r.Context(), owner, req.PeerID, req.Question, req.Attachments)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, initiateResponse{
		ConversationID:  conv.ID,
		TurnID:          turn.ID,
		RemoteContextID: conv.RemoteContextID,
		Status:          conv.Status,
	})
}

type askRequest struct {
	Question    string                     `json:"question"`
	Attachments []protocolv1.AttachmentRef `json:"attachments,omitempty"`
	AgentID     string                     `json:"agentId,omitempty"`
	LiveGuard   auth.GuardProof            `json:"liveGuard"`
}

type askResponse struct {
	ConversationID string `json:"conversationId"`
	TurnID         string `json:"turnId"`
}

func (rt *Router) handleAsk(w http.ResponseWriter, r *http.Request) {
	var req askRequest
	if err := rt.decodeJSON(w, r, &req); err != nil {
		writeError(w, err)
		return
	}
	convID := r.PathValue("id")
	if !validID(convID) || !validText(req.Question) || protocolv1.ValidateAttachmentRefs(req.Attachments) != nil {
		writeProblem(w, http.StatusBadRequest)
		return
	}
	token := auth.EncodeGuardToken(req.LiveGuard)
	if !rt.guard.VerifyLiveGuard(r.Context(), sessionOwner(r), token, enrollment.GuardBinding{Action: actionFollowUp, PairingID: TurnResource(convID, req.Question, req.AgentID, req.Attachments)}) {
		writeProblem(w, http.StatusForbidden)
		return
	}
	if req.AgentID != "" || (rt.strictBindings() && rt.bindings != nil) {
		if rt.conversations == nil || !domain.ValidAgentID(req.AgentID) {
			writeProblem(w, http.StatusBadRequest)
			return
		}
		c, err := rt.conversations.GetConversation(r.Context(), convID)
		if err != nil {
			writeError(w, err)
			return
		}
		if !rt.agentAllowed(w, r, req.AgentID, c.PeerID) {
			return
		}
	}
	turn, err := rt.conv.AskFollowUp(r.Context(), sessionOwner(r), convID, req.Question, req.Attachments)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, askResponse{ConversationID: convID, TurnID: turn.ID})
}

// The path identifies the clarification; the body identifies its conversation.

type answerClarificationRequest struct {
	ConversationID string          `json:"conversationId"`
	RequestID      string          `json:"requestId"` // owner protocol-envelope message id (idempotency)
	Answer         string          `json:"answer"`
	LiveGuard      auth.GuardProof `json:"liveGuard"`
}

type answerClarificationResponse struct {
	MessageID string `json:"messageId"`
}

func (rt *Router) handleAnswerClarification(w http.ResponseWriter, r *http.Request) {
	var req answerClarificationRequest
	if err := rt.decodeJSON(w, r, &req); err != nil {
		writeError(w, err)
		return
	}
	clarificationID := r.PathValue("id")
	if !validID(clarificationID) || !validID(req.ConversationID) || !validID(req.RequestID) || !validText(req.Answer) {
		writeProblem(w, http.StatusBadRequest)
		return
	}
	token := auth.EncodeGuardToken(req.LiveGuard)
	if !rt.guard.VerifyLiveGuard(r.Context(), sessionOwner(r), token, enrollment.GuardBinding{Action: actionClarifyAnswer, PairingID: ContentResource(clarificationID, req.ConversationID, req.RequestID, req.Answer)}) {
		writeProblem(w, http.StatusForbidden)
		return
	}
	msg, err := rt.conv.AnswerClarification(r.Context(), sessionOwner(r), req.ConversationID, clarificationID, req.RequestID, req.Answer)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, answerClarificationResponse{MessageID: msg.ID})
}

// messageBodyView exposes validated text and attachment fields, not raw JSON.
type messageBodyView struct {
	Text        string                     `json:"text"`
	Attachments []protocolv1.AttachmentRef `json:"attachments,omitempty"`
}

type MessageView struct {
	ID          string                     `json:"id"`
	Kind        string                     `json:"kind"`
	CreatedAt   time.Time                  `json:"createdAt"`
	Text        string                     `json:"text,omitempty"`
	Attachments []protocolv1.AttachmentRef `json:"attachments,omitempty"`
}

type ListMessagesResponse struct {
	PeerID   string        `json:"peerId"`
	Messages []MessageView `json:"messages"`
}

func toMessageView(m domain.Message) (MessageView, error) {
	v := MessageView{ID: m.ID, Kind: m.Kind, CreatedAt: m.CreatedAt}
	switch m.Kind {
	case string(protocolv1.KindQuestion), string(protocolv1.KindAnswer),
		string(protocolv1.KindClarificationRequest), string(protocolv1.KindClarificationResponse):
		if len(m.BodyJSON) > 0 {
			var body messageBodyView
			if err := json.Unmarshal(m.BodyJSON, &body); err != nil {
				return MessageView{}, err
			}
			v.Text = body.Text
			v.Attachments = body.Attachments
		}
	}
	return v, nil
}

func (rt *Router) handleListMessages(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if !validID(id) {
		writeProblem(w, http.StatusBadRequest)
		return
	}
	msgs, conv, err := rt.conv.ListMessages(r.Context(), sessionOwner(r), id)
	if err != nil {
		writeError(w, err)
		return
	}
	views := make([]MessageView, 0, len(msgs))
	for _, m := range msgs {
		v, err := toMessageView(m)
		if err != nil {
			writeProblem(w, http.StatusInternalServerError)
			return
		}
		views = append(views, v)
	}
	writeJSON(w, http.StatusOK, ListMessagesResponse{PeerID: conv.PeerID, Messages: views})
}

// attachmentView omits the internal blob key.
type attachmentView struct {
	ID        string                  `json:"id"`
	MimeType  string                  `json:"mimeType"`
	Name      string                  `json:"name"`
	SizeBytes int64                   `json:"sizeBytes"`
	SHA256    string                  `json:"sha256,omitempty"` // lowercase hex
	Status    domain.AttachmentStatus `json:"status"`
}

func toAttachmentView(a domain.Attachment) attachmentView {
	v := attachmentView{
		ID:        a.ID,
		MimeType:  a.MimeType,
		Name:      a.Name,
		SizeBytes: a.SizeBytes,
		Status:    a.Status,
	}
	if len(a.SHA256) > 0 {
		v.SHA256 = hex.EncodeToString(a.SHA256)
	}
	return v
}

// attachmentMeta is shared validated upload-header state.
type attachmentMeta struct {
	conversationID string
	mimeType       string
	name           string
	sha256         []byte // claimed digest the service verifies against the actual bytes
}

// parseAttachmentHeaders returns a uniform 400 for malformed metadata.
func (rt *Router) parseAttachmentHeaders(w http.ResponseWriter, r *http.Request) (attachmentMeta, bool) {
	return rt.parseAttachmentFields(w, r, r.Header.Get(headerAttachmentConversationID))
}

// parseAttachmentFields validates the upload headers for a conversation the
// caller has already determined (the link routes take it from the path).
func (rt *Router) parseAttachmentFields(w http.ResponseWriter, r *http.Request, conversationID string) (attachmentMeta, bool) {
	mimeType := strings.TrimSpace(r.Header.Get(headerAttachmentMimeType))
	name := strings.TrimSpace(r.Header.Get(headerAttachmentName))
	sum, sumErr := hex.DecodeString(strings.TrimSpace(r.Header.Get(headerAttachmentSHA256)))
	if !validID(conversationID) ||
		!validOperatorField(mimeType, maxAttachmentMimeLen, false) ||
		!validOperatorField(name, maxAttachmentNameLen, false) ||
		sumErr != nil || len(sum) != sha256.Size {
		writeProblem(w, http.StatusBadRequest)
		return attachmentMeta{}, false
	}
	return attachmentMeta{conversationID: conversationID, mimeType: mimeType, name: name, sha256: sum}, true
}

// attachmentsReady reports optional subsystem absence as 503.
func (rt *Router) attachmentsReady(w http.ResponseWriter) bool {
	if rt.attachments == nil || rt.peerAuth == nil || rt.conversations == nil {
		writeProblem(w, http.StatusServiceUnavailable)
		return false
	}
	return true
}

// attachmentDeclaredSize bounds unknown-length requests by configuration.
func attachmentDeclaredSize(r *http.Request, maxBytes int) int64 {
	if r.ContentLength >= 0 {
		return r.ContentLength
	}
	return int64(maxBytes)
}

// completeAttachmentUpload caps and streams a previously registered upload.
func (rt *Router) completeAttachmentUpload(w http.ResponseWriter, r *http.Request, actorID string, created domain.Attachment, claimedSHA256 []byte) {
	if r.ContentLength > int64(rt.attachmentMaxBytes) {
		writeProblem(w, http.StatusRequestEntityTooLarge)
		return
	}
	body := http.MaxBytesReader(w, r.Body, int64(rt.attachmentMaxBytes))
	stored, err := rt.attachments.CompleteUpload(r.Context(), actorID, created.ID, body, claimedSHA256)
	if err != nil {
		var mbErr *http.MaxBytesError
		if errors.As(err, &mbErr) {
			writeProblem(w, http.StatusRequestEntityTooLarge)
			return
		}
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, toAttachmentView(stored))
}

func (rt *Router) handleUploadAttachment(w http.ResponseWriter, r *http.Request) {
	if !rt.attachmentsReady(w) {
		return
	}
	meta, ok := rt.parseAttachmentHeaders(w, r)
	if !ok {
		return
	}
	owner := sessionOwner(r)
	conv, err := rt.conversations.GetConversation(r.Context(), meta.conversationID)
	if err != nil {
		writeError(w, err)
		return
	}
	// Missing and foreign conversations remain indistinguishable.
	if conv.OwnerID != owner {
		writeProblem(w, http.StatusNotFound)
		return
	}
	// Raw uploads carry a conversation-bound live proof in a header.
	token := r.Header.Get(headerLiveGuardProof)
	if !rt.guard.VerifyLiveGuard(r.Context(), owner, token, enrollment.GuardBinding{Action: actionAttachmentUpload, PairingID: UploadResource(meta.conversationID, hex.EncodeToString(meta.sha256), meta.name, meta.mimeType)}) {
		writeProblem(w, http.StatusForbidden)
		return
	}
	declaredSize := attachmentDeclaredSize(r, rt.attachmentMaxBytes)
	created, err := rt.attachments.BeginUpload(r.Context(), owner, conv.PeerID, meta.conversationID, domain.AttachmentOwnerToPeer, meta.mimeType, meta.name, declaredSize)
	if err != nil {
		writeError(w, err)
		return
	}
	rt.completeAttachmentUpload(w, r, owner, created, meta.sha256)
}

func (rt *Router) handleUploadPeerAttachment(w http.ResponseWriter, r *http.Request) {
	if !rt.attachmentsReady(w) {
		return
	}
	// Verify the body-bound peer signature before consuming r.Body.
	peerID, err := rt.authenticatePeer(w, r)
	if err != nil {
		writeProblem(w, http.StatusUnauthorized)
		return
	}
	meta, ok := rt.parseAttachmentHeaders(w, r)
	if !ok {
		return
	}
	peer, err := rt.peers.GetPeer(r.Context(), peerID)
	if err != nil {
		writeError(w, err)
		return
	}
	declaredSize := attachmentDeclaredSize(r, rt.attachmentMaxBytes)
	created, err := rt.attachments.BeginUpload(r.Context(), peer.OwnerID, peerID, meta.conversationID, domain.AttachmentPeerToOwner, meta.mimeType, meta.name, declaredSize)
	if err != nil {
		writeError(w, err)
		return
	}
	rt.completeAttachmentUpload(w, r, peerID, created, meta.sha256)
}

func (rt *Router) handleDownloadAttachment(w http.ResponseWriter, r *http.Request) {
	if !rt.attachmentsReady(w) {
		return
	}
	id := r.PathValue("id")
	if !validID(id) {
		writeProblem(w, http.StatusBadRequest)
		return
	}
	actorID, ok := rt.authenticateAttachmentActor(w, r)
	if !ok {
		return
	}
	att, rc, err := rt.attachments.OpenDownload(r.Context(), actorID, id)
	if err != nil {
		writeAttachmentDownloadError(w, err)
		return
	}
	defer rc.Close()
	w.Header().Set("Content-Type", att.MimeType)
	w.Header().Set("Content-Length", strconv.FormatInt(att.SizeBytes, 10))
	w.WriteHeader(http.StatusOK)
	_, _ = io.Copy(w, rc)
}

// authenticateAttachmentActor accepts scoped owner bearer or peer signature.
func (rt *Router) authenticateAttachmentActor(w http.ResponseWriter, r *http.Request) (string, bool) {
	if r.Header.Get("Authorization") != "" {
		id, err := rt.auth.Authenticate(r)
		if err != nil {
			writeProblem(w, http.StatusUnauthorized)
			return "", false
		}
		if !id.Scopes.Has(auth.ScopeAttachmentRead) {
			writeProblem(w, http.StatusForbidden)
			return "", false
		}
		return id.OwnerID, true
	}
	peerID, err := rt.authenticatePeer(w, r)
	if err != nil {
		writeProblem(w, http.StatusUnauthorized)
		return "", false
	}
	return peerID, true
}

// writeAttachmentDownloadError preserves the no-existence-oracle 404 response.
func writeAttachmentDownloadError(w http.ResponseWriter, err error) {
	if errors.Is(err, domain.ErrUnauthorized) {
		writeProblem(w, http.StatusNotFound)
		return
	}
	writeError(w, err)
}
