// Package api exposes the owner REST control plane with scoped bearer auth and
// live-owner proofs for sensitive mutations.
package api

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"time"

	"github.com/openclaw/superlink/hub/internal/auth"
	"github.com/openclaw/superlink/hub/internal/blobstore"
	"github.com/openclaw/superlink/hub/internal/config"
	"github.com/openclaw/superlink/hub/internal/domain"
	"github.com/openclaw/superlink/hub/internal/enrollment"
	"github.com/openclaw/superlink/hub/internal/httpx"
	protocolv1 "github.com/openclaw/superlink/protocol/v1"
)

// Enroller is the enrollment service surface the API depends on.
type Enroller interface {
	MintInvite(ctx context.Context, ownerID, label string) (string, domain.Invite, error)
	RedeemInvite(ctx context.Context, rawToken string, peerPublicKey, proofOfPossession []byte) (enrollment.RedeemResult, error)
	ApproveLocalB(ctx context.Context, pairingID, expectedAFingerprint string, bSignature []byte) error
	ApproveOwnerA(ctx context.Context, pairingID, expectedBFingerprint, ownerLiveGuardToken string, aSignature []byte) (enrollment.ActivateResult, error)
	RejectPairing(ctx context.Context, pairingID string, actor domain.ActorSide, reason string) error
	RevokePeer(ctx context.Context, peerID string, actor domain.ActorSide, reason string) error
	RevokeInvite(ctx context.Context, ownerID, inviteID, reason string) error
	PurgePeer(ctx context.Context, ownerID, peerID, reason string) error
	UpdatePeerDescription(ctx context.Context, peerID, description string) (domain.Peer, error)
	UpdatePeerDisplayName(ctx context.Context, peerID, name string) (domain.Peer, error)
	UpdatePeerTags(ctx context.Context, peerID string, tags []string) (domain.Peer, error)
	SetPeerAutostart(ctx context.Context, peerID string, on bool) (domain.Peer, error)
	SetPeerServiceState(ctx context.Context, peerID, state string) error
}

// Conversationer is the conversation surface required by the API.
type Conversationer interface {
	OpenConversation(ctx context.Context, ownerID, peerID, firstQuestion string, attachments []protocolv1.AttachmentRef) (domain.Conversation, domain.Turn, error)
	// OpenLinkedConversation stores the conversation and the peer-link stamp
	// as one unit, and does not deliver the question if the stamp is not stored.
	OpenLinkedConversation(ctx context.Context, ownerID, peerID, firstQuestion string, attachments []protocolv1.AttachmentRef, stamp domain.LinkConversation) (domain.Conversation, domain.Turn, error)
	AskFollowUp(ctx context.Context, ownerID, conversationID, question string, attachments []protocolv1.AttachmentRef) (domain.Turn, error)
	AnswerClarification(ctx context.Context, ownerID, conversationID, clarificationMessageID, requestID, answer string) (domain.Message, error)
	// ListMessages returns messages and their ownership context.
	ListMessages(ctx context.Context, ownerID, conversationID string) ([]domain.Message, domain.Conversation, error)
}

// PeerLister reads an owner's peers (GET /v1/peers). domain.PeerRepo satisfies it.
type PeerLister interface {
	GetPeer(ctx context.Context, id string) (domain.Peer, error)
	ListPeersByOwner(ctx context.Context, ownerID string, statuses ...domain.PeerStatus) ([]domain.Peer, error)
}

// PairingReader supports read-only owner pairing discovery.
type PairingReader interface {
	GetPairing(ctx context.Context, id string) (domain.Pairing, error)
	ListPairingsByOwner(ctx context.Context, ownerID string, nonTerminalOnly bool) ([]domain.Pairing, error)
}

// LiveGuard proves fresh owner intent for a bound action.
type LiveGuard interface {
	VerifyLiveGuard(ctx context.Context, ownerID, guardToken string, binding enrollment.GuardBinding) bool
}

// Attachmenter is the attachment surface required by the API.
type Attachmenter interface {
	BeginUpload(ctx context.Context, ownerID, peerID, conversationID string, direction domain.AttachmentDirection, mimeType, name string, declaredSize int64) (domain.Attachment, error)
	CompleteUpload(ctx context.Context, actorID, attachmentID string, r io.Reader, expectedSHA256 []byte) (domain.Attachment, error)
	OpenDownload(ctx context.Context, actorID, attachmentID string) (domain.Attachment, io.ReadCloser, error)
	// Stat returns metadata for a participant. It does not open the blob and
	// does not record a download.
	Stat(ctx context.Context, actorID, attachmentID string) (domain.Attachment, error)
}

// PeerAuthenticator verifies signed peer REST requests.
type PeerAuthenticator interface {
	Authenticate(r *http.Request) (string, error)
}

// ConversationReader derives attachment routing from stored conversation state.
type ConversationReader interface {
	GetConversation(ctx context.Context, id string) (domain.Conversation, error)
}

// Used only when Deps omits the attachment cap.
const defaultAttachmentMaxBytes = 25 * 1024 * 1024

// Deps inject required control-plane services and optional health/attachment services.
type Deps struct {
	Auth         *auth.Authenticator
	Guard        LiveGuard
	Enrollment   Enroller
	Conversation Conversationer
	Peers        PeerLister
	Pairings     PairingReader
	// Presence reports whether a peer holds a live connection; nil leaves "online" out of peer views.
	Presence func(peerID string) bool

	// Pinger backs /readyz; nil => readiness reports 503 (no datastore).
	Pinger httpx.Pinger
	// ReadyzTimeout bounds the readiness ping; defaults to 2s when unset.
	ReadyzTimeout time.Duration
	// MaxRequestBytes caps decoded JSON bodies.
	MaxRequestBytes int
	// Live, when set, supplies the panel's current max message size.
	Live *config.Slot
	// BodyReadTimeout bounds slow request bodies after headers have arrived.
	BodyReadTimeout time.Duration

	// Attachments backs the attachment upload/download routes.
	Attachments Attachmenter
	// PeerAuth verifies peer attachment requests.
	PeerAuth PeerAuthenticator
	// Conversations derives the peer for owner uploads.
	Conversations ConversationReader
	// AttachmentMaxBytes caps raw upload bodies.
	AttachmentMaxBytes int

	// DisableOwnerRoutes omits every owner-scoped route from the mux (used for
	// the public, tunnelled listener once the owner has moved to the private
	// admin listener). The zero value keeps the historical behaviour.
	DisableOwnerRoutes bool

	// Bindings backs the agent->peer wiring routes and the optional agentId
	// check on conversation routes. Nil leaves both off.
	Bindings domain.BindingRepo
	// BindingsStrict makes a missing binding mean "denied": with it, no binding
	// at all blocks every agent, and a request without an agentId is refused.
	BindingsStrict bool
	// Agents stores plugin-reported agent names; nil disables the agent routes.
	Agents domain.AgentDirRepo
	// SkillCommands enables remote skill management; nil leaves it off.
	SkillCommands domain.SkillCommandRepo
	// Health stores plugin-reported failures; nil disables the health routes.
	Health domain.HealthRepo
	// Links stores admin-authored peer-to-peer links; nil disables the link routes.
	Links domain.LinkRepo
	// Governance stores the owner-wide governance policy; nil disables its routes.
	Governance domain.GovernanceRepo

	// SkillPackages and SkillBlobs enable uploaded skill archives; both nil leaves them off.
	SkillPackages domain.SkillPackageRepo
	SkillBlobs    blobstore.Blobstore
	// Waker nudges a connected peer so it polls for skill commands now. Optional.
	Waker PeerWaker
	// AuditLog records binding changes and denials. Nil skips the record.
	AuditLog AuditWriter
}

// Router is the owner API HTTP handler.
type Router struct {
	auth            *auth.Authenticator
	guard           LiveGuard
	enroll          Enroller
	conv            Conversationer
	peers           PeerLister
	pairings        PairingReader
	presence        func(peerID string) bool
	maxRequestBytes int
	live            *config.Slot
	skillBus        skillBus
	bodyReadTimeout time.Duration

	attachments        Attachmenter
	peerAuth           PeerAuthenticator
	conversations      ConversationReader
	attachmentMaxBytes int
	readyzTimeout      time.Duration
	bindings           domain.BindingRepo
	bindingsStrict     bool
	agents             domain.AgentDirRepo
	skillCmds          domain.SkillCommandRepo
	skillPkgs          domain.SkillPackageRepo
	health             domain.HealthRepo
	links              domain.LinkRepo
	linkRate           *linkRate
	governance         domain.GovernanceRepo
	skillBlobs         blobstore.Blobstore
	waker              PeerWaker
	auditLog           AuditWriter
}

// NewRouter builds the public mux: health, peer-facing routes and (unless
// Deps.DisableOwnerRoutes) the owner routes. It fails closed when a required
// dependency is missing.
func NewRouter(d Deps) (*http.ServeMux, error) {
	rt, err := newRouter(d)
	if err != nil {
		return nil, err
	}
	mux := http.NewServeMux()
	rt.registerPublic(mux, d)
	if !d.DisableOwnerRoutes {
		rt.registerOwner(mux)
	}
	return mux, nil
}

func newRouter(d Deps) (*Router, error) {
	switch {
	case d.Auth == nil:
		return nil, errors.New("api: Auth is required")
	case d.Guard == nil:
		return nil, errors.New("api: Guard is required")
	case d.Enrollment == nil:
		return nil, errors.New("api: Enrollment is required")
	case d.Conversation == nil:
		return nil, errors.New("api: Conversation is required")
	case d.Peers == nil:
		return nil, errors.New("api: Peers is required")
	case d.Pairings == nil:
		return nil, errors.New("api: Pairings is required")
	}
	maxBytes := d.MaxRequestBytes
	if maxBytes <= 0 {
		maxBytes = 65536
	}
	readyzTimeout := d.ReadyzTimeout
	if readyzTimeout <= 0 {
		readyzTimeout = 2 * time.Second
	}
	attachMaxBytes := d.AttachmentMaxBytes
	if attachMaxBytes <= 0 {
		attachMaxBytes = defaultAttachmentMaxBytes
	}

	rt := &Router{
		auth:            d.Auth,
		guard:           d.Guard,
		enroll:          d.Enrollment,
		conv:            d.Conversation,
		peers:           d.Peers,
		pairings:        d.Pairings,
		maxRequestBytes: maxBytes,
		live:            d.Live,
		bodyReadTimeout: d.BodyReadTimeout,

		attachments:        d.Attachments,
		peerAuth:           d.PeerAuth,
		conversations:      d.Conversations,
		attachmentMaxBytes: attachMaxBytes,
		bindings:           d.Bindings,
		bindingsStrict:     d.BindingsStrict,
		agents:             d.Agents,
		presence:           d.Presence,
		skillCmds:          d.SkillCommands,
		skillPkgs:          d.SkillPackages,
		health:             d.Health,
		links:              d.Links,
		linkRate:           newLinkRate(),
		governance:         d.Governance,
		skillBlobs:         d.SkillBlobs,
		waker:              d.Waker,
		auditLog:           d.AuditLog,
	}

	rt.readyzTimeout = readyzTimeout
	return rt, nil
}

// registerPublic mounts health and the peer-authenticated routes.
func (rt *Router) registerPublic(mux *http.ServeMux, d Deps) {
	mux.Handle("GET /healthz", httpx.Healthz())
	mux.Handle("GET /readyz", httpx.Readyz(d.Pinger, rt.readyzTimeout))

	// Joining peers authenticate with invite-bound cryptographic proof.
	mux.HandleFunc("POST /v1/enroll/redeem", rt.handleRedeem)
	mux.HandleFunc("POST /v1/pairings/{id}/approve-local", rt.handleApproveLocal)

	// Raw peer upload and owner-or-peer download authenticate themselves.
	mux.HandleFunc("POST /v1/peer-attachments", rt.handleUploadPeerAttachment)
	if rt.agents != nil {
		mux.HandleFunc("POST /v1/peer/agents", rt.handlePeerReportAgents)
		mux.HandleFunc("POST /v1/peer/service-state", rt.handlePeerServiceState)
	}
	if rt.health != nil {
		mux.HandleFunc("POST /v1/peer/health", rt.handlePeerReportHealth)
	}
	if rt.links != nil {
		mux.HandleFunc("GET /v1/peer/links", rt.handlePeerListLinks)
		mux.HandleFunc("POST /v1/peer/links/ask", rt.handlePeerLinkAsk)
		mux.HandleFunc("GET /v1/peer/links/conversations", rt.handlePeerListLinkConversations)
		mux.HandleFunc("POST /v1/peer/links/conversations/{id}/ask", rt.handlePeerLinkFollowUp)
		mux.HandleFunc("GET /v1/peer/links/conversations/{id}", rt.handlePeerLinkMessages)
		mux.HandleFunc("POST /v1/peer/links/conversations/{id}/clarify", rt.handlePeerLinkClarify)
		mux.HandleFunc("POST /v1/peer/links/conversations/{id}/attachments", rt.handlePeerLinkUploadAttachment)
		mux.HandleFunc("GET /v1/peer/links/conversations/{id}/attachments/{attId}", rt.handlePeerLinkDownloadAttachment)
	}
	if rt.skillCmds != nil {
		mux.HandleFunc("GET /v1/peer/skill-commands/pending", rt.handlePeerClaimSkillCommands)
		mux.HandleFunc("POST /v1/peer/skill-commands/{id}/result", rt.handlePeerSkillResult)
	}
	if rt.skillPackagesReady() {
		mux.HandleFunc("GET /v1/peer/skill-packages/{id}", rt.handlePeerDownloadSkillPackage)
	}
	mux.HandleFunc("GET /v1/attachments/{id}", rt.handleDownloadAttachment)
}

// registerOwner mounts every owner-scoped route.
func (rt *Router) registerOwner(mux *http.ServeMux) {
	// Sensitive owner mutations also verify a live-owner proof.
	mux.HandleFunc("POST /v1/invites", rt.requireScope(auth.ScopePeerInvite, rt.handleMintInvite))
	mux.HandleFunc("POST /v1/invites/{id}/revoke", rt.requireScope(auth.ScopePeerInvite, rt.handleRevokeInvite))
	mux.HandleFunc("POST /v1/pairings/{id}/approve-owner", rt.requireScope(auth.ScopePairingApprove, rt.handleApproveOwner))
	mux.HandleFunc("POST /v1/pairings/{id}/reject", rt.requireScope(auth.ScopePairingReject, rt.handleReject))
	// Read-only pairing routes require scope but no live proof.
	mux.HandleFunc("GET /v1/pairings", rt.requireScope(auth.ScopePairingRead, rt.handleListPairings))
	mux.HandleFunc("GET /v1/pairings/{id}", rt.requireScope(auth.ScopePairingRead, rt.handleGetPairing))
	mux.HandleFunc("GET /v1/peers", rt.requireScope(auth.ScopePeerList, rt.handleListPeers))
	mux.HandleFunc("POST /v1/peers/{peer_id}/revoke", rt.requireScope(auth.ScopePeerRevoke, rt.handleRevoke))
	mux.HandleFunc("POST /v1/peers/{peer_id}/purge", rt.requireScope(auth.ScopePeerRevoke, rt.handlePurgePeer))
	mux.HandleFunc("POST /v1/peers/{peer_id}/description", rt.requireScope(auth.ScopePeerDescribe, rt.handleUpdatePeerDescription))
	mux.HandleFunc("POST /v1/peers/{peer_id}/display-name", rt.requireScope(auth.ScopePeerDescribe, rt.handleUpdatePeerDisplayName))
	mux.HandleFunc("POST /v1/peers/{peer_id}/tags", rt.requireScope(auth.ScopePeerDescribe, rt.handleUpdatePeerTags))
	mux.HandleFunc("POST /v1/peers/{peer_id}/autostart", rt.requireScope(auth.ScopePeerDescribe, rt.handleSetPeerAutostart))
	mux.HandleFunc("POST /v1/conversations", rt.requireScope(auth.ScopeConversationInit, rt.handleInitiate))
	mux.HandleFunc("POST /v1/conversations/{id}/turns", rt.requireScope(auth.ScopeConversationAsk, rt.handleAsk))
	mux.HandleFunc("POST /v1/clarifications/{id}/answer", rt.requireScope(auth.ScopeClarificationAnswer, rt.handleAnswerClarification))
	// Read-only message access requires scope but no live proof.
	mux.HandleFunc("GET /v1/conversations/{id}/messages", rt.requireScope(auth.ScopeMessageRead, rt.handleListMessages))

	if rt.agents != nil {
		mux.HandleFunc("GET /v1/agents", rt.requireScope(auth.ScopeAgentRead, rt.handleListAgents))
		mux.HandleFunc("POST /v1/agents", rt.requireScope(auth.ScopeAgentWrite, rt.handleOwnerReportAgents))
	}
	if rt.health != nil {
		mux.HandleFunc("GET /v1/health", rt.requireScope(auth.ScopeHealthRead, rt.handleListHealth))
		mux.HandleFunc("POST /v1/health", rt.requireScope(auth.ScopeHealthWrite, rt.handleOwnerReportHealth))
		mux.HandleFunc("POST /v1/health/{id}/ack", rt.requireScope(auth.ScopeHealthWrite, rt.handleAckHealth))
	}
	if rt.links != nil {
		mux.HandleFunc("GET /v1/links", rt.requireScope(auth.ScopeLinkRead, rt.handleListLinks))
		mux.HandleFunc("POST /v1/links", rt.requireScope(auth.ScopeLinkWrite, rt.handleSetLink))
		mux.HandleFunc("POST /v1/links/{id}/remove", rt.requireScope(auth.ScopeLinkWrite, rt.handleRemoveLink))
		mux.HandleFunc("POST /v1/links/{id}/policy", rt.requireScope(auth.ScopeLinkWrite, rt.handleSetLinkPolicy))
	}
	if rt.governance != nil {
		mux.HandleFunc("GET /v1/governance", rt.requireScope(auth.ScopeGovernanceRead, rt.handleGetGovernance))
		mux.HandleFunc("POST /v1/governance", rt.requireScope(auth.ScopeGovernanceWrite, rt.handleSetGovernance))
		mux.HandleFunc("GET /v1/governance/drift", rt.requireScope(auth.ScopeGovernanceRead, rt.handleGovernanceDrift))
	}
	if rt.skillCmds != nil {
		mux.HandleFunc("GET /v1/skill-commands", rt.requireScope(auth.ScopeSkillRead, rt.handleListSkillCommands))
		mux.HandleFunc("POST /v1/skill-commands", rt.requireScope(auth.ScopeSkillWrite, rt.handleCreateSkillCommand))
		mux.HandleFunc("GET /v1/skill-commands/{id}/events", rt.requireScope(auth.ScopeSkillRead, rt.handleSkillCommandEvents))
		mux.HandleFunc("GET /v1/skill-commands/wake", rt.requireScope(auth.ScopeSkillExec, rt.handleSkillWake))
		mux.HandleFunc("GET /v1/skill-commands/pending", rt.requireScope(auth.ScopeSkillExec, rt.handleOwnerClaimSkillCommands))
		mux.HandleFunc("POST /v1/skill-commands/{id}/result", rt.requireScope(auth.ScopeSkillExec, rt.handleOwnerSkillResult))
	}
	if rt.skillPackagesReady() {
		mux.HandleFunc("POST /v1/skill-packages", rt.requireScope(auth.ScopeSkillWrite, rt.handleUploadSkillPackage))
		mux.HandleFunc("GET /v1/skill-packages/{id}", rt.requireScope(auth.ScopeSkillExec, rt.handleOwnerDownloadSkillPackage))
	}
	if rt.bindings != nil {
		mux.HandleFunc("GET /v1/bindings", rt.requireScope(auth.ScopeBindingRead, rt.handleListBindings))
		mux.HandleFunc("POST /v1/peers/{peer_id}/bindings", rt.requireScope(auth.ScopeBindingWrite, rt.handleSetBinding))
		mux.HandleFunc("POST /v1/peers/{peer_id}/bindings/remove", rt.requireScope(auth.ScopeBindingWrite, rt.handleRemoveBinding))
	}

	// Raw attachment bodies use header metadata and owner authentication.
	mux.HandleFunc("POST /v1/attachments", rt.requireScope(auth.ScopeAttachmentUpload, rt.handleUploadAttachment))
}

// NewServer applies configured limits; the caller owns graceful shutdown.
func NewServer(cfg config.Config, handler http.Handler) *http.Server {
	return &http.Server{
		Addr:              cfg.BindAddr,
		Handler:           handler,
		ReadHeaderTimeout: cfg.HTTPReadHeaderTimeout,
		IdleTimeout:       cfg.HTTPIdleTimeout,
		MaxHeaderBytes:    cfg.HTTPMaxHeaderBytes,
	}
}

// requireScope authenticates, authorizes, and injects the configured owner identity.
func (rt *Router) requireScope(scope auth.Scope, next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		id, err := rt.auth.Authenticate(r)
		if err != nil {
			writeProblem(w, http.StatusUnauthorized)
			return
		}
		if !id.Scopes.Has(scope) {
			writeProblem(w, http.StatusForbidden)
			return
		}
		next(w, r.WithContext(auth.WithIdentity(r.Context(), id)))
	}
}

// adminBodyFloor keeps the private admin listener able to accept a policy
// document after an operator sets a tiny public message cap.
const adminBodyFloor int64 = 64 << 10

// decodeJSON accepts exactly one bounded object with no unknown fields.
func (rt *Router) decodeJSON(w http.ResponseWriter, r *http.Request, dst any) error {
	return rt.decodeJSONLimited(w, r, dst, rt.requestLimit())
}

// decodeJSON on the admin router never goes below adminBodyFloor, so a
// lockout value cannot block the request that repairs it.
func (ar *adminRouter) decodeJSON(w http.ResponseWriter, r *http.Request, dst any) error {
	limit := ar.requestLimit()
	if limit < adminBodyFloor {
		limit = adminBodyFloor
	}
	return ar.Router.decodeJSONLimited(w, r, dst, limit)
}

func (rt *Router) decodeJSONLimited(w http.ResponseWriter, r *http.Request, dst any, limit int64) error {
	mediaType, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || mediaType != "application/json" {
		return fmt.Errorf("api: content type: %w", domain.ErrValidation)
	}
	if rt.bodyReadTimeout > 0 {
		controller := http.NewResponseController(w)
		if err := controller.SetReadDeadline(time.Now().Add(rt.bodyReadTimeout)); err != nil {
			return fmt.Errorf("api: read deadline: %w", domain.ErrValidation)
		}
		defer func() { _ = controller.SetReadDeadline(time.Time{}) }()
	}
	if limit <= 0 {
		limit = 65536
	}
	r.Body = http.MaxBytesReader(w, r.Body, limit)
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		return fmt.Errorf("api: decode body: %w", domain.ErrValidation)
	}
	// Reject trailing values to avoid parser ambiguity across layers.
	if err := dec.Decode(&struct{}{}); !errors.Is(err, io.EOF) {
		return fmt.Errorf("api: trailing body: %w", domain.ErrValidation)
	}
	return nil
}

// strictBindings reads the live admin setting, falling back to the value the
// router was built with when no live config is wired.
func (rt *Router) strictBindings() bool {
	if rt.live != nil {
		return rt.live.Get().BindingsStrict
	}
	return rt.bindingsStrict
}

func (rt *Router) skillReadMax() int {
	if rt.live != nil {
		if n := rt.live.Get().SkillMaxReadBytes; n > 0 {
			return n
		}
	}
	return 128 << 10
}

// skillWriteEnabled is the admin switch for changing skills; executors also honour a local veto.
func (rt *Router) skillWriteEnabled() bool {
	if rt.live != nil {
		return rt.live.Get().SkillWrite
	}
	return true
}

func (rt *Router) skillPollSeconds() int {
	if rt.live != nil {
		if d := rt.live.Get().SkillPollFallback; d > 0 {
			return int(d.Seconds())
		}
	}
	return 15
}

func (rt *Router) requestLimit() int64 {
	if rt != nil && rt.live != nil {
		if n := rt.live.Get().MaxMessageBytes; n > 0 {
			return int64(n)
		}
	}
	if rt == nil || rt.maxRequestBytes <= 0 {
		return 65536
	}
	return int64(rt.maxRequestBytes)
}

// skillPackagesReady reports whether uploaded skill archives are configured.
func (rt *Router) skillPackagesReady() bool {
	return rt.skillPkgs != nil && rt.skillBlobs != nil && rt.skillCmds != nil
}
