package api

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"github.com/openclaw/superlink/hub/internal/storage/inmem"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/openclaw/superlink/hub/internal/attachment"
	"github.com/openclaw/superlink/hub/internal/auth"
	"github.com/openclaw/superlink/hub/internal/blobstore"
	"github.com/openclaw/superlink/hub/internal/domain"
	"github.com/openclaw/superlink/hub/internal/enrollment"
	protocolv1 "github.com/openclaw/superlink/protocol/v1"
)

// --- mock services (the api layer is tested against interfaces; the real
// enrollment/conversation services have their own package tests) ---

type mockEnroller struct {
	mintToken  string
	mintInvite domain.Invite
	mintErr    error
	mintOwner  string

	redeemRes enrollment.RedeemResult
	redeemErr error

	approveLocalErr error

	approveOwnerRes    enrollment.ActivateResult
	approveOwnerErr    error
	approveOwnerToken  string
	approveOwnerCalled bool

	rejectErr    error
	rejectCalled bool
	revokeErr    error
	revokePeer   string

	describeRes         domain.Peer
	describeErr         error
	describePeerID      string
	describeDescription string
	describeCalled      bool
	nameCalled          bool
	nameValue           string
	tagsCalled          bool
	serviceState        string
	tagsValue           []string
}

func (m *mockEnroller) MintInvite(_ context.Context, ownerID, _ string) (string, domain.Invite, error) {
	m.mintOwner = ownerID
	return m.mintToken, m.mintInvite, m.mintErr
}
func (m *mockEnroller) RedeemInvite(_ context.Context, _ string, _, _ []byte) (enrollment.RedeemResult, error) {
	return m.redeemRes, m.redeemErr
}
func (m *mockEnroller) ApproveLocalB(_ context.Context, _, _ string, _ []byte) error {
	return m.approveLocalErr
}
func (m *mockEnroller) ApproveOwnerA(_ context.Context, _, _, token string, _ []byte) (enrollment.ActivateResult, error) {
	m.approveOwnerCalled = true
	m.approveOwnerToken = token
	return m.approveOwnerRes, m.approveOwnerErr
}
func (m *mockEnroller) RejectPairing(_ context.Context, _ string, _ domain.ActorSide, _ string) error {
	m.rejectCalled = true
	return m.rejectErr
}
func (m *mockEnroller) RevokePeer(_ context.Context, peerID string, _ domain.ActorSide, _ string) error {
	m.revokePeer = peerID
	return m.revokeErr
}
func (m *mockEnroller) RevokeInvite(context.Context, string, string, string) error { return nil }
func (m *mockEnroller) PurgePeer(context.Context, string, string, string) error    { return nil }
func (m *mockEnroller) UpdatePeerDescription(_ context.Context, peerID, description string) (domain.Peer, error) {
	m.describeCalled = true
	m.describePeerID = peerID
	m.describeDescription = description
	return m.describeRes, m.describeErr
}

func (m *mockEnroller) UpdatePeerDisplayName(_ context.Context, peerID, name string) (domain.Peer, error) {
	m.nameCalled = true
	m.nameValue = name
	return domain.Peer{ID: peerID, OwnerID: "owner_1", DisplayName: &name}, nil
}
func (m *mockEnroller) UpdatePeerTags(_ context.Context, peerID string, tags []string) (domain.Peer, error) {
	m.tagsCalled = true
	m.tagsValue = tags
	return domain.Peer{ID: peerID, OwnerID: "owner_1", Tags: tags}, nil
}

func (m *mockEnroller) SetPeerAutostart(_ context.Context, peerID string, on bool) (domain.Peer, error) {
	return domain.Peer{ID: peerID, OwnerID: "owner_1", AutostartOff: !on}, nil
}

func (m *mockEnroller) SetPeerServiceState(_ context.Context, _ string, state string) error {
	m.serviceState = state
	return nil
}

type mockConversationer struct {
	openConv        domain.Conversation
	openTurn        domain.Turn
	openErr         error
	openOwner       string
	openPeer        string
	openAttachments []protocolv1.AttachmentRef
	// the text the Hub sent as the first question and as the last follow-up.
	openQuestion, askQuestion string

	askTurn        domain.Turn
	askErr         error
	askAttachments []protocolv1.AttachmentRef

	answerMsg domain.Message
	answerErr error
	// recorded args of the last AnswerClarification call.
	clarifyOwner, clarifyConv, clarifyMsg, clarifyReq, clarifyAnswer string

	listMessagesMsgs   []domain.Message
	listMessagesConv   domain.Conversation
	listMessagesErr    error
	listMessagesOwner  string
	listMessagesConvID string

	links domain.LinkRepo
}

func (m *mockConversationer) OpenConversation(_ context.Context, ownerID, peerID, question string, attachments []protocolv1.AttachmentRef) (domain.Conversation, domain.Turn, error) {
	m.openOwner, m.openPeer, m.openQuestion = ownerID, peerID, question
	m.openAttachments = attachments
	return m.openConv, m.openTurn, m.openErr
}

func (m *mockConversationer) OpenLinkedConversation(ctx context.Context, ownerID, peerID, question string, attachments []protocolv1.AttachmentRef, stamp domain.LinkConversation) (domain.Conversation, domain.Turn, error) {
	conv, turn, err := m.OpenConversation(ctx, ownerID, peerID, question, attachments)
	if err != nil {
		return domain.Conversation{}, domain.Turn{}, err
	}
	if m.links == nil {
		return conv, turn, nil
	}
	stamp.ConversationID = conv.ID
	if stamp.CreatedAt.IsZero() {
		stamp.CreatedAt = time.Now().UTC()
	}
	if err := m.links.PutLinkConversation(ctx, ownerID, stamp); err != nil {
		return domain.Conversation{}, domain.Turn{}, err
	}
	return conv, turn, nil
}
func (m *mockConversationer) AskFollowUp(_ context.Context, _, _, question string, attachments []protocolv1.AttachmentRef) (domain.Turn, error) {
	m.askAttachments, m.askQuestion = attachments, question
	return m.askTurn, m.askErr
}
func (m *mockConversationer) AnswerClarification(_ context.Context, ownerID, convID, msgID, reqID, answer string) (domain.Message, error) {
	m.clarifyOwner, m.clarifyConv, m.clarifyMsg, m.clarifyReq, m.clarifyAnswer = ownerID, convID, msgID, reqID, answer
	return m.answerMsg, m.answerErr
}
func (m *mockConversationer) ListMessages(_ context.Context, ownerID, conversationID string) ([]domain.Message, domain.Conversation, error) {
	m.listMessagesOwner, m.listMessagesConvID = ownerID, conversationID
	return m.listMessagesMsgs, m.listMessagesConv, m.listMessagesErr
}

type mockPeerLister struct {
	peers []domain.Peer
	byID  map[string]domain.Peer
	err   error
	owner string
}

func (m *mockPeerLister) GetPeer(_ context.Context, id string) (domain.Peer, error) {
	if m.err != nil {
		return domain.Peer{}, m.err
	}
	p, ok := m.byID[id]
	if !ok {
		return domain.Peer{}, domain.ErrNotFound
	}
	return p, nil
}

func (m *mockPeerLister) ListPeersByOwner(_ context.Context, ownerID string, _ ...domain.PeerStatus) ([]domain.Peer, error) {
	m.owner = ownerID
	return m.peers, m.err
}

type mockPairingReader struct {
	byID     map[string]domain.Pairing
	list     []domain.Pairing
	listErr  error
	getErr   error
	listSeen string // owner id passed to ListPairingsByOwner
	listNT   bool   // nonTerminalOnly flag passed
}

func (m *mockPairingReader) GetPairing(_ context.Context, id string) (domain.Pairing, error) {
	if m.getErr != nil {
		return domain.Pairing{}, m.getErr
	}
	p, ok := m.byID[id]
	if !ok {
		return domain.Pairing{}, domain.ErrNotFound
	}
	return p, nil
}
func (m *mockPairingReader) ListPairingsByOwner(_ context.Context, ownerID string, nonTerminalOnly bool) ([]domain.Pairing, error) {
	m.listSeen, m.listNT = ownerID, nonTerminalOnly
	return m.list, m.listErr
}

type stubKeyring map[string][]byte

func (s stubKeyring) OwnerPublicKey(_ context.Context, id string) ([]byte, bool) {
	k, ok := s[id]
	return k, ok
}

// mockAttachmenter is a stateful fake of the attachment service (ADR-009): it
// actually stores uploaded bytes keyed by attachment id, so an upload-then-
// download round trip can be tested end to end, while still letting each
// call be forced to fail via the *Err fields (e.g. to simulate a quota
// denial from BeginUpload). The "no existence oracle" rule enforced by the
// real attachment.Service — a non-participant actor and a nonexistent id
// report identically — is mirrored in OpenDownload below.
type mockAttachmenter struct {
	byID  map[string]domain.Attachment
	blobs map[string][]byte
	seq   int

	beginErr    error
	completeErr error
	downloadErr error

	// opened lists the attachments whose blob was opened for download, in order.
	opened []string

	// recorded args of the last BeginUpload call, for assertions.
	beginOwnerID, beginPeerID, beginConvID string
	beginDirection                         domain.AttachmentDirection
}

func (m *mockAttachmenter) BeginUpload(_ context.Context, ownerID, peerID, conversationID string, direction domain.AttachmentDirection, mimeType, name string, declaredSize int64) (domain.Attachment, error) {
	m.beginOwnerID, m.beginPeerID, m.beginConvID, m.beginDirection = ownerID, peerID, conversationID, direction
	if m.beginErr != nil {
		return domain.Attachment{}, m.beginErr
	}
	m.seq++
	id := fmt.Sprintf("att_%d", m.seq)
	att := domain.Attachment{
		ID: id, OwnerID: ownerID, PeerID: peerID, ConversationID: conversationID,
		Direction: direction, MimeType: mimeType, Name: name, SizeBytes: declaredSize,
		Status: domain.AttachmentPendingUpload,
	}
	if m.byID == nil {
		m.byID = map[string]domain.Attachment{}
	}
	m.byID[id] = att
	return att, nil
}

func (m *mockAttachmenter) CompleteUpload(_ context.Context, _ string, attachmentID string, r io.Reader, _ []byte) (domain.Attachment, error) {
	if m.completeErr != nil {
		return domain.Attachment{}, m.completeErr
	}
	data, err := io.ReadAll(r)
	if err != nil {
		return domain.Attachment{}, err
	}
	att, ok := m.byID[attachmentID]
	if !ok {
		return domain.Attachment{}, domain.ErrNotFound
	}
	sum := sha256.Sum256(data)
	att.SHA256 = sum[:]
	att.SizeBytes = int64(len(data))
	att.Status = domain.AttachmentStored
	m.byID[attachmentID] = att
	if m.blobs == nil {
		m.blobs = map[string][]byte{}
	}
	m.blobs[attachmentID] = data
	return att, nil
}

func (m *mockAttachmenter) OpenDownload(_ context.Context, actorID, attachmentID string) (domain.Attachment, io.ReadCloser, error) {
	if m.downloadErr != nil {
		return domain.Attachment{}, nil, m.downloadErr
	}
	att, err := m.Stat(context.Background(), actorID, attachmentID)
	if err != nil {
		return domain.Attachment{}, nil, err
	}
	m.opened = append(m.opened, attachmentID)
	return att, io.NopCloser(bytes.NewReader(m.blobs[attachmentID])), nil
}

// Stat is the metadata read: same participant rule, but it never opens the blob.
func (m *mockAttachmenter) Stat(_ context.Context, actorID, attachmentID string) (domain.Attachment, error) {
	att, ok := m.byID[attachmentID]
	if !ok {
		return domain.Attachment{}, domain.ErrNotFound
	}
	// Mirrors the real service's "no existence oracle": a non-participant
	// actor gets the identical ErrUnauthorized a nonexistent attachment would.
	if actorID != att.OwnerID && actorID != att.PeerID {
		return domain.Attachment{}, domain.ErrUnauthorized
	}
	return att, nil
}

// mockPeerAuth stubs auth.PeerAuthenticator. The real signature verification
// has its own exhaustive tests (internal/auth/peerauth_test.go); the api
// package only needs to exercise routing/handler behavior given an
// authenticated-or-failed outcome.
type mockPeerAuth struct {
	peerID string
	err    error
}

func (m *mockPeerAuth) Authenticate(_ *http.Request) (string, error) { return m.peerID, m.err }

// mockConversationReader stubs the ConversationReader the owner-upload
// handler uses to resolve a conversation's peer id.
type mockConversationReader struct {
	byID map[string]domain.Conversation
	err  error
}

func (m *mockConversationReader) GetConversation(_ context.Context, id string) (domain.Conversation, error) {
	if m.err != nil {
		return domain.Conversation{}, m.err
	}
	c, ok := m.byID[id]
	if !ok {
		return domain.Conversation{}, domain.ErrNotFound
	}
	return c, nil
}

// --- harness ---

const (
	testOwnerID    = "own_api"
	testOwnerToken = "owner-bearer-secret-value"
)

type apiHarness struct {
	t             *testing.T
	clock         *domain.ManualClock
	ownerA        enrollment.Ed25519Signer
	enroll        *mockEnroller
	conv          *mockConversationer
	peers         *mockPeerLister
	pairings      *mockPairingReader
	attachments   *mockAttachmenter
	peerAuth      *mockPeerAuth
	conversations *mockConversationReader
	bindings      *inmem.Store
	waker         *recWaker
	mux           http.Handler
}

type recWaker struct {
	mu    sync.Mutex
	peers []string
}

func (w *recWaker) Wake(_ context.Context, peerID string) bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.peers = append(w.peers, peerID)
	return true
}

func tokenHashHex(tok string) string {
	sum := sha256.Sum256([]byte(tok))
	return hex.EncodeToString(sum[:])
}

// testBindingsStrict is flipped by strict-mode tests before building a harness.
var testBindingsStrict bool

func newAPIHarness(t *testing.T) *apiHarness {
	t.Helper()
	clock := domain.NewManualClock(time.Date(2026, 1, 1, 12, 0, 0, 0, time.UTC))
	_, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("gen owner key: %v", err)
	}
	ownerA := enrollment.NewEd25519Signer(priv)

	guard := auth.NewLiveGuard(stubKeyring{testOwnerID: ownerA.Public()}, enrollment.Ed25519Verifier{}, clock, 2*time.Minute)
	authr, err := auth.NewAuthenticator(testOwnerID, tokenHashHex(testOwnerToken), auth.AllOwnerScopes())
	if err != nil {
		t.Fatalf("new authenticator: %v", err)
	}

	enroll := &mockEnroller{
		mintToken:  "raw-invite-token-abc",
		mintInvite: domain.Invite{ID: "inv_1", Scope: "pair.readonly", Label: "laptop", ExpiresAt: clock.Now().Add(10 * time.Minute)},
		redeemRes: enrollment.RedeemResult{
			PairingID: "pair_1", PeerID: "peer_1",
			OwnerAFingerprint: "AAAA", PeerBFingerprint: "BBBB",
			VerificationNonce: []byte("0123456789abcdef0123456789abcdef"), SAS: "ABCD-EFGH",
			InviteID: "inv_1", PairingExpiresAt: clock.Now().Add(15 * time.Minute),
			VerificationNonceHash: []byte{0xde, 0xad, 0xbe, 0xef}, State: domain.PairingJoinRequested,
		},
		approveOwnerRes: enrollment.ActivateResult{
			Peer:       domain.Peer{ID: "peer_1", Status: domain.PeerActive},
			Credential: enrollment.PeerCredential{Scope: "peer.answer", AllowedKinds: []string{"ANSWER", "ACK"}},
		},
	}
	bindStore := inmem.New()
	conv := &mockConversationer{
		openConv:  domain.Conversation{ID: "conv_1", RemoteContextID: "ctx_abc", Status: domain.ConversationActive},
		openTurn:  domain.Turn{ID: "turn_1"},
		askTurn:   domain.Turn{ID: "turn_2"},
		answerMsg: domain.Message{ID: "msg_1"},
		links:     bindStore,
	}
	peers := &mockPeerLister{
		peers: []domain.Peer{{ID: "peer_1", OwnerID: testOwnerID, Label: "laptop", Status: domain.PeerActive, CreatedAt: clock.Now()}},
		byID: map[string]domain.Peer{
			"peer_1":     {ID: "peer_1", OwnerID: testOwnerID, Label: "laptop", Status: domain.PeerActive, CreatedAt: clock.Now()},
			"peer_other": {ID: "peer_other", OwnerID: "own_other", Status: domain.PeerActive, CreatedAt: clock.Now()},
		},
	}
	pairings := &mockPairingReader{
		byID: map[string]domain.Pairing{
			"pair_1": {
				ID: "pair_1", InviteID: "inv_1", OwnerID: testOwnerID, ProposedPeerID: "peer_1",
				State: domain.PairingPendingAApproval, OwnerAKeyFingerprint: "AAAA", PeerBKeyFingerprint: "BBBB",
				VerificationNonceHash: []byte{0xde, 0xad, 0xbe, 0xef},
				ExpiresAt:             clock.Now().Add(15 * time.Minute), CreatedAt: clock.Now(),
			},
			// Owned by a DIFFERENT owner: GET /v1/pairings/{id} must 404, not 403.
			"pair_other": {ID: "pair_other", OwnerID: "own_other", State: domain.PairingJoinRequested},
		},
		list: []domain.Pairing{
			{ID: "pair_1", InviteID: "inv_1", OwnerID: testOwnerID, ProposedPeerID: "peer_1",
				State: domain.PairingPendingAApproval, OwnerAKeyFingerprint: "AAAA", PeerBKeyFingerprint: "BBBB",
				VerificationNonceHash: []byte{0xde, 0xad, 0xbe, 0xef},
				ExpiresAt:             clock.Now().Add(15 * time.Minute), CreatedAt: clock.Now()},
		},
	}

	attachments := &mockAttachmenter{}
	peerAuth := &mockPeerAuth{peerID: "peer_1"}
	conversations := &mockConversationReader{
		byID: map[string]domain.Conversation{
			"conv_1": {ID: "conv_1", OwnerID: testOwnerID, PeerID: "peer_1"},
			// Owned by a DIFFERENT owner: upload must 404, not 403.
			"conv_other": {ID: "conv_other", OwnerID: "own_other", PeerID: "peer_other"},
		},
	}

	waker := &recWaker{}
	mux, err := NewRouter(Deps{
		Bindings:        bindStore,
		BindingsStrict:  testBindingsStrict,
		Agents:          bindStore,
		SkillCommands:   bindStore,
		SkillPackages:   bindStore,
		Health:          bindStore,
		Links:           bindStore,
		Governance:      bindStore,
		AuditLog:        bindStore,
		SkillBlobs:      blobstore.NewLocalDisk(t.TempDir()),
		Waker:           waker,
		Auth:            authr,
		Guard:           guard,
		Enrollment:      enroll,
		Conversation:    conv,
		Peers:           peers,
		Pairings:        pairings,
		Pinger:          nil, // degraded: /readyz => 503
		MaxRequestBytes: 2048,
		Attachments:     attachments,
		PeerAuth:        peerAuth,
		Conversations:   conversations,
	})
	if err != nil {
		t.Fatalf("new router: %v", err)
	}
	return &apiHarness{
		t: t, clock: clock, ownerA: ownerA, enroll: enroll, conv: conv, peers: peers, pairings: pairings,
		attachments: attachments, peerAuth: peerAuth, conversations: conversations, bindings: bindStore, waker: waker, mux: mux,
	}
}

func b64(b []byte) string { return base64.RawURLEncoding.EncodeToString(b) }

func ptrString(s string) *string { return &s }

// liveGuardProof builds a valid proof for the given action/resource signed by
// owner A at the current clock time.
func (h *apiHarness) liveGuardProof(action, resource string) auth.GuardProof {
	nonce := make([]byte, 32)
	if _, err := rand.Read(nonce); err != nil {
		h.t.Fatalf("nonce: %v", err)
	}
	issued := h.clock.Now().Unix()
	sig := h.ownerA.Sign(auth.GuardMessage(action, resource, nonce, issued))
	return auth.GuardProof{Nonce: b64(nonce), IssuedAt: issued, Signature: b64(sig)}
}

func (h *apiHarness) ownerSkillGuard(action, resource string) string {
	return auth.EncodeGuardToken(h.liveGuardProof(action, resource))
}

func (h *apiHarness) claimOwnerSkills(runtime string) *httptest.ResponseRecorder {
	h.t.Helper()
	return h.doRaw(http.MethodGet, "/v1/skill-commands/pending?runtime="+runtime, testOwnerToken, nil, map[string]string{
		headerLiveGuardProof: h.ownerSkillGuard("skill.exec", "claim:"+runtime),
	})
}

func (h *apiHarness) finishOwnerSkill(id string, body map[string]any) *httptest.ResponseRecorder {
	h.t.Helper()
	ok, _ := body["ok"].(bool)
	msg, _ := body["message"].(string)
	content, _ := body["content"].(string)
	body["liveGuard"] = h.liveGuardProof("skill.exec", SkillFinishResource(id, ok, msg, content))
	return h.do(http.MethodPost, "/v1/skill-commands/"+id+"/result", testOwnerToken, body)
}

// do issues a request. If bearer is non-empty it is sent as the owner token.
func (h *apiHarness) do(method, path, bearer string, body any) *httptest.ResponseRecorder {
	h.t.Helper()
	var r *http.Request
	if body != nil {
		buf, err := json.Marshal(body)
		if err != nil {
			h.t.Fatalf("marshal body: %v", err)
		}
		r = httptest.NewRequest(method, path, bytes.NewReader(buf))
		r.Header.Set("Content-Type", "application/json")
	} else {
		r = httptest.NewRequest(method, path, nil)
	}
	if bearer != "" {
		r.Header.Set("Authorization", "Bearer "+bearer)
	}
	w := httptest.NewRecorder()
	h.mux.ServeHTTP(w, r)
	return w
}

// doRaw issues a request with a raw (non-JSON) body and caller-supplied
// headers — the attachment routes' wire contract (metadata in headers, the
// attachment bytes as the body), which h.do's JSON-only marshaling cannot
// produce.
func (h *apiHarness) doRaw(method, path, bearer string, body []byte, headers map[string]string) *httptest.ResponseRecorder {
	h.t.Helper()
	var r *http.Request
	if body != nil {
		r = httptest.NewRequest(method, path, bytes.NewReader(body))
	} else {
		r = httptest.NewRequest(method, path, nil)
	}
	if bearer != "" {
		r.Header.Set("Authorization", "Bearer "+bearer)
	}
	for k, v := range headers {
		r.Header.Set(k, v)
	}
	w := httptest.NewRecorder()
	h.mux.ServeHTTP(w, r)
	return w
}

// attachmentHeaders builds the common metadata headers (ADR-009) for an
// attachment upload body, including the body's own sha256 digest.
func attachmentHeaders(conversationID, mimeType, name string, body []byte) map[string]string {
	sum := sha256.Sum256(body)
	return map[string]string{
		headerAttachmentConversationID: conversationID,
		headerAttachmentMimeType:       mimeType,
		headerAttachmentName:           name,
		headerAttachmentSHA256:         hex.EncodeToString(sum[:]),
	}
}

// assertNoSecret fails if the owner bearer token or its hash appears in body.
func assertNoSecret(t *testing.T, body string) {
	t.Helper()
	if strings.Contains(body, testOwnerToken) {
		t.Fatalf("response leaked the owner bearer token: %q", body)
	}
	if strings.Contains(body, tokenHashHex(testOwnerToken)) {
		t.Fatalf("response leaked the owner token hash: %q", body)
	}
}

// --- authentication / authorization gate ---

func TestAuthGate(t *testing.T) {
	h := newAPIHarness(t)
	guard := h.liveGuardProof(actionInvite, ContentResource("x"))

	tests := []struct {
		name   string
		bearer string
		want   int
	}{
		{"no bearer -> 401", "", http.StatusUnauthorized},
		{"wrong bearer -> 401", "nope", http.StatusUnauthorized},
		{"valid bearer -> 201", testOwnerToken, http.StatusCreated},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			w := h.do(http.MethodPost, "/v1/invites", tc.bearer, mintInviteRequest{Label: "x", LiveGuard: guard})
			if w.Code != tc.want {
				t.Fatalf("status = %d, want %d (body %s)", w.Code, tc.want, w.Body.String())
			}
			assertNoSecret(t, w.Body.String())
		})
	}
}

func TestScopeEnforced(t *testing.T) {
	// A token granting only peer.list must be forbidden from POST /v1/invites.
	clock := domain.NewManualClock(time.Now())
	_, priv, _ := ed25519.GenerateKey(rand.Reader)
	ownerA := enrollment.NewEd25519Signer(priv)
	guard := auth.NewLiveGuard(stubKeyring{testOwnerID: ownerA.Public()}, enrollment.Ed25519Verifier{}, clock, time.Minute)
	authr, err := auth.NewAuthenticator(testOwnerID, tokenHashHex(testOwnerToken), auth.NewScopeSet(auth.ScopePeerList))
	if err != nil {
		t.Fatalf("authenticator: %v", err)
	}
	mux, err := NewRouter(Deps{
		Auth: authr, Guard: guard,
		Enrollment: &mockEnroller{}, Conversation: &mockConversationer{}, Peers: &mockPeerLister{},
		Pairings: &mockPairingReader{},
	})
	if err != nil {
		t.Fatalf("router: %v", err)
	}
	r := httptest.NewRequest(http.MethodPost, "/v1/invites", strings.NewReader(`{"label":"x"}`))
	r.Header.Set("Authorization", "Bearer "+testOwnerToken)
	w := httptest.NewRecorder()
	mux.ServeHTTP(w, r)
	if w.Code != http.StatusForbidden {
		t.Fatalf("status = %d, want 403", w.Code)
	}
}

// --- live guard gating on sensitive ops ---

func TestSensitiveOpRequiresLiveGuard(t *testing.T) {
	h := newAPIHarness(t)

	t.Run("invite without guard proof -> 403", func(t *testing.T) {
		w := h.do(http.MethodPost, "/v1/invites", testOwnerToken, mintInviteRequest{Label: "x"})
		if w.Code != http.StatusForbidden {
			t.Fatalf("status = %d, want 403", w.Code)
		}
	})
	t.Run("invite with guard proof for wrong action -> 403", func(t *testing.T) {
		bad := h.liveGuardProof(actionInitiate, "") // signed for a different action
		w := h.do(http.MethodPost, "/v1/invites", testOwnerToken, mintInviteRequest{Label: "x", LiveGuard: bad})
		if w.Code != http.StatusForbidden {
			t.Fatalf("status = %d, want 403", w.Code)
		}
	})
	t.Run("initiate without guard proof -> 403", func(t *testing.T) {
		w := h.do(http.MethodPost, "/v1/conversations", testOwnerToken, initiateRequest{PeerID: "peer_1", Question: "hi"})
		if w.Code != http.StatusForbidden {
			t.Fatalf("status = %d, want 403", w.Code)
		}
	})
}

// --- happy paths ---

func TestHappyPaths(t *testing.T) {
	h := newAPIHarness(t)

	t.Run("mint invite", func(t *testing.T) {
		w := h.do(http.MethodPost, "/v1/invites", testOwnerToken, mintInviteRequest{
			Label: "laptop", LiveGuard: h.liveGuardProof(actionInvite, ContentResource("laptop")),
		})
		if w.Code != http.StatusCreated {
			t.Fatalf("status = %d: %s", w.Code, w.Body.String())
		}
		var resp mintInviteResponse
		mustJSON(t, w.Body.Bytes(), &resp)
		if resp.InviteID != "inv_1" || resp.Token != "raw-invite-token-abc" {
			t.Fatalf("unexpected response %+v", resp)
		}
		if h.enroll.mintOwner != testOwnerID {
			t.Fatalf("owner id must come from session, got %q", h.enroll.mintOwner)
		}
	})

	t.Run("redeem (no owner bearer)", func(t *testing.T) {
		w := h.do(http.MethodPost, "/v1/enroll/redeem", "", redeemRequest{
			Token: "raw", PeerPublicKey: b64(make([]byte, 32)), Proof: b64(make([]byte, 64)),
		})
		if w.Code != http.StatusCreated {
			t.Fatalf("status = %d: %s", w.Code, w.Body.String())
		}
		var resp redeemResponse
		mustJSON(t, w.Body.Bytes(), &resp)
		if resp.PairingID != "pair_1" || resp.SAS != "ABCD-EFGH" {
			t.Fatalf("unexpected redeem response %+v", resp)
		}
	})

	t.Run("approve-local (no owner bearer)", func(t *testing.T) {
		w := h.do(http.MethodPost, "/v1/pairings/pair_1/approve-local", "", approveLocalRequest{
			ExpectedAFingerprint: "AAAA", Signature: b64(make([]byte, 64)),
		})
		if w.Code != http.StatusOK {
			t.Fatalf("status = %d: %s", w.Code, w.Body.String())
		}
	})

	t.Run("approve-owner forwards guard token", func(t *testing.T) {
		w := h.do(http.MethodPost, "/v1/pairings/pair_1/approve-owner", testOwnerToken, approveOwnerRequest{
			ExpectedBFingerprint: "BBBB", Signature: b64(make([]byte, 64)),
			LiveGuard: h.liveGuardProof("pairing.approve", "pair_1"),
		})
		if w.Code != http.StatusOK {
			t.Fatalf("status = %d: %s", w.Code, w.Body.String())
		}
		if h.enroll.approveOwnerToken == "" {
			t.Fatal("handler must pass the guard token to the service")
		}
		var resp approveOwnerResponse
		mustJSON(t, w.Body.Bytes(), &resp)
		if resp.PeerID != "peer_1" || resp.Status != domain.PeerActive {
			t.Fatalf("unexpected approve-owner response %+v", resp)
		}
	})

	t.Run("approve-owner on a foreign-owner pairing 404s and never reaches the service", func(t *testing.T) {
		h.enroll.approveOwnerCalled = false // reset: an earlier subtest in this shared harness already called it
		w := h.do(http.MethodPost, "/v1/pairings/pair_other/approve-owner", testOwnerToken, approveOwnerRequest{
			ExpectedBFingerprint: "BBBB", Signature: b64(make([]byte, 64)),
			LiveGuard: h.liveGuardProof("pairing.approve", "pair_other"),
		})
		if w.Code != http.StatusNotFound {
			t.Fatalf("status = %d, want 404 (no existence oracle): %s", w.Code, w.Body.String())
		}
		if h.enroll.approveOwnerCalled {
			t.Fatal("ApproveOwnerA must not be called for a foreign-owner pairing")
		}
	})

	t.Run("reject", func(t *testing.T) {
		w := h.do(http.MethodPost, "/v1/pairings/pair_1/reject", testOwnerToken, reasonRequest{Reason: "changed mind", LiveGuard: h.liveGuardProof(actionPairingReject, "pair_1")})
		if w.Code != http.StatusOK {
			t.Fatalf("status = %d: %s", w.Code, w.Body.String())
		}
	})

	t.Run("reject on a foreign-owner pairing 404s and never reaches the service", func(t *testing.T) {
		h.enroll.rejectCalled = false // reset: an earlier subtest in this shared harness already called it
		w := h.do(http.MethodPost, "/v1/pairings/pair_other/reject", testOwnerToken, reasonRequest{Reason: "nope", LiveGuard: h.liveGuardProof(actionPairingReject, "pair_other")})
		if w.Code != http.StatusNotFound {
			t.Fatalf("status = %d, want 404 (no existence oracle): %s", w.Code, w.Body.String())
		}
		if h.enroll.rejectCalled {
			t.Fatal("RejectPairing must not be called for a foreign-owner pairing")
		}
	})

	t.Run("list peers", func(t *testing.T) {
		w := h.do(http.MethodGet, "/v1/peers", testOwnerToken, nil)
		if w.Code != http.StatusOK {
			t.Fatalf("status = %d: %s", w.Code, w.Body.String())
		}
		if h.peers.owner != testOwnerID {
			t.Fatalf("list must scope to session owner, got %q", h.peers.owner)
		}
		var resp listPeersResponse
		mustJSON(t, w.Body.Bytes(), &resp)
		if len(resp.Peers) != 1 || resp.Peers[0].ID != "peer_1" {
			t.Fatalf("unexpected peers %+v", resp)
		}
	})

	t.Run("revoke", func(t *testing.T) {
		w := h.do(http.MethodPost, "/v1/peers/peer_1/revoke", testOwnerToken, reasonRequest{Reason: "lost device", LiveGuard: h.liveGuardProof(actionPeerRevoke, "peer_1")})
		if w.Code != http.StatusOK {
			t.Fatalf("status = %d: %s", w.Code, w.Body.String())
		}
		if h.enroll.revokePeer != "peer_1" {
			t.Fatalf("revoke peer id from path, got %q", h.enroll.revokePeer)
		}
	})

	t.Run("autostart switch", func(t *testing.T) {
		off, on := false, true
		w := h.do(http.MethodPost, "/v1/peers/peer_1/autostart", testOwnerToken, autostartPeerRequest{
			Autostart: &off, LiveGuard: h.liveGuardProof(actionPeerAutostart, ContentResource("peer_1", "false")),
		})
		if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"autostart":false`) {
			t.Fatalf("off: %d %s", w.Code, w.Body.String())
		}
		w = h.do(http.MethodPost, "/v1/peers/peer_1/autostart", testOwnerToken, autostartPeerRequest{
			Autostart: &on, LiveGuard: h.liveGuardProof(actionPeerAutostart, ContentResource("peer_1", "true")),
		})
		if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"autostart":true`) {
			t.Fatalf("on: %d %s", w.Code, w.Body.String())
		}
		// a missing flag is a 400 (never silently "off"), and another action's proof is refused
		w = h.do(http.MethodPost, "/v1/peers/peer_1/autostart", testOwnerToken, autostartPeerRequest{
			LiveGuard: h.liveGuardProof(actionPeerAutostart, "peer_1"),
		})
		if w.Code != http.StatusBadRequest {
			t.Fatalf("missing flag = %d, want 400", w.Code)
		}
		w = h.do(http.MethodPost, "/v1/peers/peer_1/autostart", testOwnerToken, autostartPeerRequest{
			Autostart: &off, LiveGuard: h.liveGuardProof(actionPeerTag, "peer_1"),
		})
		if w.Code != http.StatusForbidden {
			t.Fatalf("wrong-action proof = %d, want 403", w.Code)
		}
	})

	t.Run("rename and tag", func(t *testing.T) {
		w := h.do(http.MethodPost, "/v1/peers/peer_1/display-name", testOwnerToken, renamePeerRequest{
			DisplayName: "Kantor Jakarta", LiveGuard: h.liveGuardProof(actionPeerRename, ContentResource("peer_1", "Kantor Jakarta")),
		})
		if w.Code != http.StatusOK || !h.enroll.nameCalled || h.enroll.nameValue != "Kantor Jakarta" {
			t.Fatalf("rename: %d %s", w.Code, w.Body.String())
		}
		w = h.do(http.MethodPost, "/v1/peers/peer_1/tags", testOwnerToken, tagPeerRequest{
			Tags: []string{"finance", "region:id"}, LiveGuard: h.liveGuardProof(actionPeerTag, ContentResource("peer_1", "finance", "region:id")),
		})
		if w.Code != http.StatusOK || len(h.enroll.tagsValue) != 2 {
			t.Fatalf("tags: %d %s", w.Code, w.Body.String())
		}
		// a proof for one action/peer must not authorise another
		h.enroll.tagsCalled = false
		w = h.do(http.MethodPost, "/v1/peers/peer_1/tags", testOwnerToken, tagPeerRequest{
			Tags: []string{"x"}, LiveGuard: h.liveGuardProof(actionPeerRename, "peer_1"),
		})
		if w.Code != http.StatusForbidden || h.enroll.tagsCalled {
			t.Fatalf("wrong-action proof: %d", w.Code)
		}
		for name, bad := range map[string][]string{
			"uppercase": {"Finance"}, "space": {"a b"}, "dup": {"a", "a"}, "empty": {""},
			"too long": {strings.Repeat("a", 33)}, "too many": {"a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k"},
		} {
			w = h.do(http.MethodPost, "/v1/peers/peer_1/tags", testOwnerToken, tagPeerRequest{
				Tags: bad, LiveGuard: h.liveGuardProof(actionPeerTag, "peer_1"),
			})
			if w.Code != http.StatusBadRequest {
				t.Fatalf("%s tags = %d, want 400", name, w.Code)
			}
		}
		w = h.do(http.MethodPost, "/v1/peers/peer_other/display-name", testOwnerToken, renamePeerRequest{
			DisplayName: "x", LiveGuard: h.liveGuardProof(actionPeerRename, "peer_other"),
		})
		if w.Code != http.StatusNotFound {
			t.Fatalf("foreign peer rename = %d, want 404", w.Code)
		}
	})

	t.Run("revoke foreign-owner peer 404s before mutation", func(t *testing.T) {
		h.enroll.revokePeer = ""
		w := h.do(http.MethodPost, "/v1/peers/peer_other/revoke", testOwnerToken, reasonRequest{
			Reason: "lost device", LiveGuard: h.liveGuardProof(actionPeerRevoke, "peer_other"),
		})
		if w.Code != http.StatusNotFound {
			t.Fatalf("status = %d, want 404: %s", w.Code, w.Body.String())
		}
		if h.enroll.revokePeer != "" {
			t.Fatal("foreign-owner peer must not reach RevokePeer")
		}
	})

	t.Run("describe", func(t *testing.T) {
		h.enroll.describeRes = domain.Peer{ID: "peer_1", Label: "laptop", Status: domain.PeerActive, Description: ptrString("ahli matematika")}
		w := h.do(http.MethodPost, "/v1/peers/peer_1/description", testOwnerToken, describePeerRequest{
			Description: "ahli matematika", LiveGuard: h.liveGuardProof(actionPeerDescribe, ContentResource("peer_1", "ahli matematika")),
		})
		if w.Code != http.StatusOK {
			t.Fatalf("status = %d: %s", w.Code, w.Body.String())
		}
		if h.enroll.describePeerID != "peer_1" || h.enroll.describeDescription != "ahli matematika" {
			t.Fatalf("unexpected call: peerID=%q description=%q", h.enroll.describePeerID, h.enroll.describeDescription)
		}
		var resp peerView
		mustJSON(t, w.Body.Bytes(), &resp)
		if resp.Description != "ahli matematika" {
			t.Fatalf("unexpected describe response %+v", resp)
		}
	})

	t.Run("describe without guard proof -> 403", func(t *testing.T) {
		w := h.do(http.MethodPost, "/v1/peers/peer_1/description", testOwnerToken, describePeerRequest{Description: "x"})
		if w.Code != http.StatusForbidden {
			t.Fatalf("status = %d, want 403", w.Code)
		}
	})

	t.Run("describe foreign-owner peer 404s before mutation", func(t *testing.T) {
		h.enroll.describeCalled = false
		w := h.do(http.MethodPost, "/v1/peers/peer_other/description", testOwnerToken, describePeerRequest{
			Description: "x", LiveGuard: h.liveGuardProof(actionPeerDescribe, "peer_other"),
		})
		if w.Code != http.StatusNotFound {
			t.Fatalf("status = %d, want 404: %s", w.Code, w.Body.String())
		}
		if h.enroll.describeCalled {
			t.Fatal("foreign-owner peer must not reach UpdatePeerDescription")
		}
	})

	t.Run("describe with empty string clears description", func(t *testing.T) {
		h.enroll.describeRes = domain.Peer{ID: "peer_1", Label: "laptop", Status: domain.PeerActive, Description: nil}
		w := h.do(http.MethodPost, "/v1/peers/peer_1/description", testOwnerToken, describePeerRequest{
			Description: "", LiveGuard: h.liveGuardProof(actionPeerDescribe, ContentResource("peer_1", "")),
		})
		if w.Code != http.StatusOK {
			t.Fatalf("status = %d: %s", w.Code, w.Body.String())
		}
		if h.enroll.describeDescription != "" {
			t.Fatalf("want empty description passed through, got %q", h.enroll.describeDescription)
		}
		var resp peerView
		mustJSON(t, w.Body.Bytes(), &resp)
		if resp.Description != "" {
			t.Fatalf("want cleared description in response, got %q", resp.Description)
		}
	})

	t.Run("initiate conversation", func(t *testing.T) {
		w := h.do(http.MethodPost, "/v1/conversations", testOwnerToken, initiateRequest{
			PeerID: "peer_1", Question: "status?", LiveGuard: h.liveGuardProof(actionInitiate, TurnResource("peer_1", "status?", "", nil)),
		})
		if w.Code != http.StatusCreated {
			t.Fatalf("status = %d: %s", w.Code, w.Body.String())
		}
		if h.conv.openOwner != testOwnerID || h.conv.openPeer != "peer_1" {
			t.Fatalf("owner from session, peer from body: got owner=%q peer=%q", h.conv.openOwner, h.conv.openPeer)
		}
		var resp initiateResponse
		mustJSON(t, w.Body.Bytes(), &resp)
		if resp.ConversationID != "conv_1" || resp.TurnID != "turn_1" {
			t.Fatalf("unexpected initiate response %+v", resp)
		}
	})

	t.Run("ask follow-up", func(t *testing.T) {
		w := h.do(http.MethodPost, "/v1/conversations/conv_1/turns", testOwnerToken, askRequest{Question: "and now?", LiveGuard: h.liveGuardProof(actionFollowUp, TurnResource("conv_1", "and now?", "", nil))})
		if w.Code != http.StatusCreated {
			t.Fatalf("status = %d: %s", w.Code, w.Body.String())
		}
		var resp askResponse
		mustJSON(t, w.Body.Bytes(), &resp)
		if resp.TurnID != "turn_2" || resp.ConversationID != "conv_1" {
			t.Fatalf("unexpected ask response %+v", resp)
		}
	})

	t.Run("answer clarification", func(t *testing.T) {
		w := h.do(http.MethodPost, "/v1/clarifications/msg_clar/answer", testOwnerToken, answerClarificationRequest{
			ConversationID: "conv_1", RequestID: "req_1", Answer: "yes", LiveGuard: h.liveGuardProof(actionClarifyAnswer, ContentResource("msg_clar", "conv_1", "req_1", "yes")),
		})
		if w.Code != http.StatusCreated {
			t.Fatalf("status = %d: %s", w.Code, w.Body.String())
		}
		var resp answerClarificationResponse
		mustJSON(t, w.Body.Bytes(), &resp)
		if resp.MessageID != "msg_1" {
			t.Fatalf("unexpected answer response %+v", resp)
		}
	})
}

// --- redeem response now carries the approval-contract fields ---

func TestRedeemResponseIncludesApprovalFields(t *testing.T) {
	h := newAPIHarness(t)
	w := h.do(http.MethodPost, "/v1/enroll/redeem", "", redeemRequest{
		Token: "raw", PeerPublicKey: b64(make([]byte, 32)), Proof: b64(make([]byte, 64)),
	})
	if w.Code != http.StatusCreated {
		t.Fatalf("status = %d: %s", w.Code, w.Body.String())
	}
	var resp redeemResponse
	mustJSON(t, w.Body.Bytes(), &resp)
	if resp.InviteID != "inv_1" {
		t.Fatalf("inviteId = %q, want inv_1", resp.InviteID)
	}
	if resp.State != string(domain.PairingJoinRequested) {
		t.Fatalf("state = %q, want %q", resp.State, domain.PairingJoinRequested)
	}
	// Lowercase hex of the raw nonce-hash bytes (0xdeadbeef).
	if resp.VerificationNonceHash != "deadbeef" {
		t.Fatalf("verificationNonceHash = %q, want deadbeef", resp.VerificationNonceHash)
	}
	if resp.PairingExpiresAt != h.enroll.redeemRes.PairingExpiresAt {
		t.Fatalf("pairingExpiresAt = %v, want %v", resp.PairingExpiresAt, h.enroll.redeemRes.PairingExpiresAt)
	}
	// Pre-existing fields are unchanged.
	if resp.PairingID != "pair_1" || resp.SAS != "ABCD-EFGH" {
		t.Fatalf("existing fields changed: %+v", resp)
	}
}

// --- GET /v1/pairings and GET /v1/pairings/{id} ---

func TestPairingReads(t *testing.T) {
	t.Run("list scopes to session owner, non-terminal", func(t *testing.T) {
		h := newAPIHarness(t)
		w := h.do(http.MethodGet, "/v1/pairings", testOwnerToken, nil)
		if w.Code != http.StatusOK {
			t.Fatalf("status = %d: %s", w.Code, w.Body.String())
		}
		if h.pairings.listSeen != testOwnerID || !h.pairings.listNT {
			t.Fatalf("list must scope to session owner and non-terminal: owner=%q nonTerminal=%v", h.pairings.listSeen, h.pairings.listNT)
		}
		var resp listPairingsResponse
		mustJSON(t, w.Body.Bytes(), &resp)
		if len(resp.Pairings) != 1 || resp.Pairings[0].PairingID != "pair_1" {
			t.Fatalf("unexpected pairings %+v", resp)
		}
		if resp.Pairings[0].PeerID != "peer_1" || resp.Pairings[0].PeerBFingerprint != "BBBB" {
			t.Fatalf("pairingView fields wrong: %+v", resp.Pairings[0])
		}
		if resp.Pairings[0].VerificationNonceHash != "deadbeef" {
			t.Fatalf("nonce hash = %q, want deadbeef", resp.Pairings[0].VerificationNonceHash)
		}
	})

	t.Run("get by id returns the view", func(t *testing.T) {
		h := newAPIHarness(t)
		w := h.do(http.MethodGet, "/v1/pairings/pair_1", testOwnerToken, nil)
		if w.Code != http.StatusOK {
			t.Fatalf("status = %d: %s", w.Code, w.Body.String())
		}
		var resp pairingView
		mustJSON(t, w.Body.Bytes(), &resp)
		if resp.PairingID != "pair_1" || resp.InviteID != "inv_1" || resp.State != string(domain.PairingPendingAApproval) {
			t.Fatalf("unexpected view %+v", resp)
		}
		// Must not leak a public key or SAS — assert the serialized body has no
		// such keys (pairingView omits them by construction).
		if strings.Contains(w.Body.String(), "publicKey") || strings.Contains(strings.ToLower(w.Body.String()), "\"sas\"") {
			t.Fatalf("pairing view leaked a key/sas: %s", w.Body.String())
		}
	})

	t.Run("get for another owner -> 404 (not 403)", func(t *testing.T) {
		h := newAPIHarness(t)
		w := h.do(http.MethodGet, "/v1/pairings/pair_other", testOwnerToken, nil)
		if w.Code != http.StatusNotFound {
			t.Fatalf("status = %d, want 404", w.Code)
		}
	})

	t.Run("get unknown id -> 404", func(t *testing.T) {
		h := newAPIHarness(t)
		w := h.do(http.MethodGet, "/v1/pairings/nope", testOwnerToken, nil)
		if w.Code != http.StatusNotFound {
			t.Fatalf("status = %d, want 404", w.Code)
		}
	})

	t.Run("no bearer -> 401", func(t *testing.T) {
		h := newAPIHarness(t)
		for _, path := range []string{"/v1/pairings", "/v1/pairings/pair_1"} {
			w := h.do(http.MethodGet, path, "", nil)
			if w.Code != http.StatusUnauthorized {
				t.Fatalf("%s status = %d, want 401", path, w.Code)
			}
		}
	})

	t.Run("token lacking pairing.read -> 403", func(t *testing.T) {
		// A token granting only peer.list must not read pairings.
		clock := domain.NewManualClock(time.Now())
		_, priv, _ := ed25519.GenerateKey(rand.Reader)
		ownerA := enrollment.NewEd25519Signer(priv)
		guard := auth.NewLiveGuard(stubKeyring{testOwnerID: ownerA.Public()}, enrollment.Ed25519Verifier{}, clock, time.Minute)
		authr, err := auth.NewAuthenticator(testOwnerID, tokenHashHex(testOwnerToken), auth.NewScopeSet(auth.ScopePeerList))
		if err != nil {
			t.Fatalf("authenticator: %v", err)
		}
		mux, err := NewRouter(Deps{
			Auth: authr, Guard: guard,
			Enrollment: &mockEnroller{}, Conversation: &mockConversationer{}, Peers: &mockPeerLister{},
			Pairings: &mockPairingReader{},
		})
		if err != nil {
			t.Fatalf("router: %v", err)
		}
		r := httptest.NewRequest(http.MethodGet, "/v1/pairings", nil)
		r.Header.Set("Authorization", "Bearer "+testOwnerToken)
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, r)
		if w.Code != http.StatusForbidden {
			t.Fatalf("status = %d, want 403", w.Code)
		}
	})
}

// --- domain-error -> HTTP-status mapping ---

func TestErrorMapping(t *testing.T) {
	tests := []struct {
		name string
		set  func(h *apiHarness)
		call func(h *apiHarness) *httptest.ResponseRecorder
		want int
	}{
		{
			name: "not found -> 404",
			set:  func(h *apiHarness) { h.conv.askErr = domain.ErrNotFound },
			call: func(h *apiHarness) *httptest.ResponseRecorder {
				return h.do(http.MethodPost, "/v1/conversations/conv_x/turns", testOwnerToken, askRequest{Question: "q", LiveGuard: h.liveGuardProof(actionFollowUp, TurnResource("conv_x", "q", "", nil))})
			},
			want: http.StatusNotFound,
		},
		{
			name: "validation -> 400",
			set:  func(h *apiHarness) { h.askReturnErr(domain.ErrValidation) },
			call: func(h *apiHarness) *httptest.ResponseRecorder {
				return h.do(http.MethodPost, "/v1/conversations/conv_1/turns", testOwnerToken, askRequest{Question: "q", LiveGuard: h.liveGuardProof(actionFollowUp, TurnResource("conv_1", "q", "", nil))})
			},
			want: http.StatusBadRequest,
		},
		{
			name: "unauthorized (service) -> 403",
			set:  func(h *apiHarness) { h.askReturnErr(domain.ErrUnauthorized) },
			call: func(h *apiHarness) *httptest.ResponseRecorder {
				return h.do(http.MethodPost, "/v1/conversations/conv_1/turns", testOwnerToken, askRequest{Question: "q", LiveGuard: h.liveGuardProof(actionFollowUp, TurnResource("conv_1", "q", "", nil))})
			},
			want: http.StatusForbidden,
		},
		{
			name: "invalid state -> 409",
			set:  func(h *apiHarness) { h.askReturnErr(domain.ErrInvalidState) },
			call: func(h *apiHarness) *httptest.ResponseRecorder {
				return h.do(http.MethodPost, "/v1/conversations/conv_1/turns", testOwnerToken, askRequest{Question: "q", LiveGuard: h.liveGuardProof(actionFollowUp, TurnResource("conv_1", "q", "", nil))})
			},
			want: http.StatusConflict,
		},
		{
			name: "conflict -> 409",
			set:  func(h *apiHarness) { h.askReturnErr(domain.ErrConflict) },
			call: func(h *apiHarness) *httptest.ResponseRecorder {
				return h.do(http.MethodPost, "/v1/conversations/conv_1/turns", testOwnerToken, askRequest{Question: "q", LiveGuard: h.liveGuardProof(actionFollowUp, TurnResource("conv_1", "q", "", nil))})
			},
			want: http.StatusConflict,
		},
		{
			name: "approve-owner live-guard fail (ErrUnauthorized) -> 403",
			set:  func(h *apiHarness) { h.enroll.approveOwnerErr = domain.ErrUnauthorized },
			call: func(h *apiHarness) *httptest.ResponseRecorder {
				return h.do(http.MethodPost, "/v1/pairings/pair_1/approve-owner", testOwnerToken, approveOwnerRequest{
					ExpectedBFingerprint: "BBBB", Signature: b64(make([]byte, 64)),
					LiveGuard: h.liveGuardProof("pairing.approve", "pair_1"),
				})
			},
			want: http.StatusForbidden,
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			h := newAPIHarness(t)
			tc.set(h)
			w := tc.call(h)
			if w.Code != tc.want {
				t.Fatalf("status = %d, want %d (body %s)", w.Code, tc.want, w.Body.String())
			}
			assertNoSecret(t, w.Body.String())
		})
	}
}

func (h *apiHarness) askReturnErr(err error) { h.conv.askErr = err }

// --- input validation ---

func TestOversizedBodyRejected(t *testing.T) {
	h := newAPIHarness(t) // MaxRequestBytes = 2048
	// A body larger than the ingress cap must be rejected with 400, not read.
	huge := strings.Repeat("x", 4096)
	w := h.do(http.MethodPost, "/v1/conversations/conv_1/turns", testOwnerToken, askRequest{Question: huge, LiveGuard: h.liveGuardProof(actionFollowUp, TurnResource("conv_1", "q", "", nil))})
	if w.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400", w.Code)
	}
}

func TestMalformedBodyRejected(t *testing.T) {
	h := newAPIHarness(t)
	r := httptest.NewRequest(http.MethodPost, "/v1/conversations/conv_1/turns", strings.NewReader(`{not json`))
	r.Header.Set("Authorization", "Bearer "+testOwnerToken)
	r.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	h.mux.ServeHTTP(w, r)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400 (body %s)", w.Code, w.Body.String())
	}
}

func TestTrailingJSONRejected(t *testing.T) {
	h := newAPIHarness(t)
	body, err := json.Marshal(askRequest{Question: "q", LiveGuard: h.liveGuardProof(actionFollowUp, TurnResource("conv_1", "q", "", nil))})
	if err != nil {
		t.Fatal(err)
	}
	body = append(body, []byte(` {}`)...)
	r := httptest.NewRequest(http.MethodPost, "/v1/conversations/conv_1/turns", bytes.NewReader(body))
	r.Header.Set("Authorization", "Bearer "+testOwnerToken)
	r.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	h.mux.ServeHTTP(w, r)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400", w.Code)
	}
}

func TestJSONContentTypeRequired(t *testing.T) {
	h := newAPIHarness(t)
	body, _ := json.Marshal(askRequest{Question: "q", LiveGuard: h.liveGuardProof(actionFollowUp, TurnResource("conv_1", "q", "", nil))})
	r := httptest.NewRequest(http.MethodPost, "/v1/conversations/conv_1/turns", bytes.NewReader(body))
	r.Header.Set("Authorization", "Bearer "+testOwnerToken)
	w := httptest.NewRecorder()
	h.mux.ServeHTTP(w, r)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400", w.Code)
	}
}

func TestSensitiveMutationsRequireLiveGuard(t *testing.T) {
	tests := []struct {
		name string
		path string
		body any
	}{
		{"reject", "/v1/pairings/pair_1/reject", reasonRequest{Reason: "no"}},
		{"revoke", "/v1/peers/peer_1/revoke", reasonRequest{Reason: "lost"}},
		{"follow-up", "/v1/conversations/conv_1/turns", askRequest{Question: "q"}},
		{"clarification", "/v1/clarifications/msg_clar/answer", answerClarificationRequest{ConversationID: "conv_1", RequestID: "req_1", Answer: "yes"}},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			h := newAPIHarness(t)
			w := h.do(http.MethodPost, tc.path, testOwnerToken, tc.body)
			if w.Code != http.StatusForbidden {
				t.Fatalf("status = %d, want 403: %s", w.Code, w.Body.String())
			}
		})
	}
}

func TestEmptyMessageTextRejected(t *testing.T) {
	h := newAPIHarness(t)
	w := h.do(http.MethodPost, "/v1/conversations/conv_1/turns", testOwnerToken, askRequest{
		Question: " \t\n", LiveGuard: h.liveGuardProof(actionFollowUp, TurnResource("conv_1", "q", "", nil)),
	})
	if w.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400", w.Code)
	}
}

func TestMissingConversationIDRejected(t *testing.T) {
	h := newAPIHarness(t)
	w := h.do(http.MethodPost, "/v1/clarifications/msg_clar/answer", testOwnerToken, answerClarificationRequest{Answer: "yes"})
	if w.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400", w.Code)
	}
}

// --- ADR-009: owner-initiated attachments threaded through POST /v1/conversations
// and POST /v1/conversations/{id}/turns into OpenConversation/AskFollowUp ---

// validRESTAttachmentRef is a structurally-valid, by-reference AttachmentRef
// as an owner REST client would send it.
func validRESTAttachmentRef() protocolv1.AttachmentRef {
	return protocolv1.AttachmentRef{
		ID:        "att_1",
		MimeType:  "image/png",
		Name:      "screenshot.png",
		SizeBytes: 2048,
		SHA256:    strings.Repeat("cd", 32), // 64 hex chars
	}
}

func TestInitiateWithValidAttachmentsPassedThrough(t *testing.T) {
	h := newAPIHarness(t)
	ref := validRESTAttachmentRef()
	w := h.do(http.MethodPost, "/v1/conversations", testOwnerToken, initiateRequest{
		PeerID: "peer_1", Question: "status?", Attachments: []protocolv1.AttachmentRef{ref},
		LiveGuard: h.liveGuardProof(actionInitiate, TurnResource("peer_1", "status?", "", []protocolv1.AttachmentRef{ref})),
	})
	if w.Code != http.StatusCreated {
		t.Fatalf("status = %d, want 201: %s", w.Code, w.Body.String())
	}
	if len(h.conv.openAttachments) != 1 || h.conv.openAttachments[0] != ref {
		t.Fatalf("OpenConversation attachments = %+v, want [%+v]", h.conv.openAttachments, ref)
	}
}

func TestInitiateWithInvalidAttachmentRejected(t *testing.T) {
	h := newAPIHarness(t)
	bad := protocolv1.AttachmentRef{ID: "att_bad", MimeType: "image/png", SizeBytes: 1, SHA256: "not-a-valid-sha256"}
	w := h.do(http.MethodPost, "/v1/conversations", testOwnerToken, initiateRequest{
		PeerID: "peer_1", Question: "status?", Attachments: []protocolv1.AttachmentRef{bad},
		LiveGuard: h.liveGuardProof(actionInitiate, "peer_1"),
	})
	if w.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400: %s", w.Code, w.Body.String())
	}
	if h.conv.openOwner != "" || h.conv.openPeer != "" {
		t.Fatalf("OpenConversation must never be called for a malformed attachment: owner=%q peer=%q", h.conv.openOwner, h.conv.openPeer)
	}
}

func TestAskFollowUpWithValidAttachmentsPassedThrough(t *testing.T) {
	h := newAPIHarness(t)
	ref := validRESTAttachmentRef()
	w := h.do(http.MethodPost, "/v1/conversations/conv_1/turns", testOwnerToken, askRequest{
		Question: "and now?", Attachments: []protocolv1.AttachmentRef{ref},
		LiveGuard: h.liveGuardProof(actionFollowUp, TurnResource("conv_1", "and now?", "", []protocolv1.AttachmentRef{ref})),
	})
	if w.Code != http.StatusCreated {
		t.Fatalf("status = %d, want 201: %s", w.Code, w.Body.String())
	}
	if len(h.conv.askAttachments) != 1 || h.conv.askAttachments[0] != ref {
		t.Fatalf("AskFollowUp attachments = %+v, want [%+v]", h.conv.askAttachments, ref)
	}
}

func TestAskFollowUpWithInvalidAttachmentRejected(t *testing.T) {
	h := newAPIHarness(t)
	bad := protocolv1.AttachmentRef{ID: "att_bad", MimeType: "image/png", SizeBytes: 1, SHA256: "not-a-valid-sha256"}
	w := h.do(http.MethodPost, "/v1/conversations/conv_1/turns", testOwnerToken, askRequest{
		Question: "and now?", Attachments: []protocolv1.AttachmentRef{bad},
		LiveGuard: h.liveGuardProof(actionFollowUp, "conv_1"),
	})
	if w.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400: %s", w.Code, w.Body.String())
	}
	if h.conv.askAttachments != nil {
		t.Fatalf("AskFollowUp must never be called for a malformed attachment, got %+v", h.conv.askAttachments)
	}
}

// --- health ---

func TestHealthEndpoints(t *testing.T) {
	h := newAPIHarness(t)

	w := h.do(http.MethodGet, "/healthz", "", nil)
	if w.Code != http.StatusOK {
		t.Fatalf("healthz = %d", w.Code)
	}
	// Pinger is nil in the harness => readiness reports 503.
	w = h.do(http.MethodGet, "/readyz", "", nil)
	if w.Code != http.StatusServiceUnavailable {
		t.Fatalf("readyz = %d, want 503", w.Code)
	}
}

// --- attachments (ADR-009 Phase 2: Hub REST + peer-REST-auth) ---

func TestAttachmentOwnerUploadDownloadRoundTrip(t *testing.T) {
	h := newAPIHarness(t)
	body := []byte("hello attachment bytes")
	headers := attachmentHeaders("conv_1", "text/plain", "note.txt", body)
	sum := sha256.Sum256(body)
	headers[headerLiveGuardProof] = auth.EncodeGuardToken(h.liveGuardProof(actionAttachmentUpload, UploadResource("conv_1", hex.EncodeToString(sum[:]), "note.txt", "text/plain")))

	w := h.doRaw(http.MethodPost, "/v1/attachments", testOwnerToken, body, headers)
	if w.Code != http.StatusCreated {
		t.Fatalf("upload status = %d, want 201: %s", w.Code, w.Body.String())
	}
	var up attachmentView
	mustJSON(t, w.Body.Bytes(), &up)
	if up.Status != domain.AttachmentStored || up.MimeType != "text/plain" || up.Name != "note.txt" || up.SizeBytes != int64(len(body)) {
		t.Fatalf("unexpected upload response %+v", up)
	}
	if h.attachments.beginOwnerID != testOwnerID || h.attachments.beginPeerID != "peer_1" || h.attachments.beginConvID != "conv_1" {
		t.Fatalf("BeginUpload args: owner=%q peer=%q conv=%q", h.attachments.beginOwnerID, h.attachments.beginPeerID, h.attachments.beginConvID)
	}
	if h.attachments.beginDirection != domain.AttachmentOwnerToPeer {
		t.Fatalf("direction = %q, want owner_to_peer", h.attachments.beginDirection)
	}
	assertNoSecret(t, w.Body.String())

	w = h.doRaw(http.MethodGet, "/v1/attachments/"+up.ID, testOwnerToken, nil, nil)
	if w.Code != http.StatusOK {
		t.Fatalf("download status = %d, want 200: %s", w.Code, w.Body.String())
	}
	if w.Body.String() != string(body) {
		t.Fatalf("downloaded bytes = %q, want %q", w.Body.String(), body)
	}
	if ct := w.Header().Get("Content-Type"); ct != "text/plain" {
		t.Fatalf("content-type = %q, want text/plain", ct)
	}
}

func TestAttachmentUploadOversizeRejected(t *testing.T) {
	// A fresh, small-cap router: the shared harness's 25 MiB default would make
	// an oversize test wastefully large.
	clock := domain.NewManualClock(time.Now())
	_, priv, _ := ed25519.GenerateKey(rand.Reader)
	ownerA := enrollment.NewEd25519Signer(priv)
	guard := auth.NewLiveGuard(stubKeyring{testOwnerID: ownerA.Public()}, enrollment.Ed25519Verifier{}, clock, time.Minute)
	authr, err := auth.NewAuthenticator(testOwnerID, tokenHashHex(testOwnerToken), auth.AllOwnerScopes())
	if err != nil {
		t.Fatalf("authenticator: %v", err)
	}
	conversations := &mockConversationReader{byID: map[string]domain.Conversation{
		"conv_1": {ID: "conv_1", OwnerID: testOwnerID, PeerID: "peer_1"},
	}}
	mux, err := NewRouter(Deps{
		Auth: authr, Guard: guard,
		Enrollment: &mockEnroller{}, Conversation: &mockConversationer{}, Peers: &mockPeerLister{},
		Pairings:           &mockPairingReader{},
		Attachments:        &mockAttachmenter{},
		PeerAuth:           &mockPeerAuth{},
		Conversations:      conversations,
		AttachmentMaxBytes: 8,
	})
	if err != nil {
		t.Fatalf("router: %v", err)
	}

	nonce := make([]byte, 32)
	if _, err := rand.Read(nonce); err != nil {
		t.Fatalf("nonce: %v", err)
	}
	issued := clock.Now().Unix()
	body := []byte("this body is way bigger than the 8 byte cap")
	sum := sha256.Sum256(body)
	sig := ownerA.Sign(auth.GuardMessage(actionAttachmentUpload, UploadResource("conv_1", hex.EncodeToString(sum[:]), "big.txt", "text/plain"), nonce, issued))
	proof := auth.GuardProof{Nonce: b64(nonce), IssuedAt: issued, Signature: b64(sig)}

	headers := attachmentHeaders("conv_1", "text/plain", "big.txt", body)
	headers[headerLiveGuardProof] = auth.EncodeGuardToken(proof)

	r := httptest.NewRequest(http.MethodPost, "/v1/attachments", bytes.NewReader(body))
	r.Header.Set("Authorization", "Bearer "+testOwnerToken)
	for k, v := range headers {
		r.Header.Set(k, v)
	}
	w := httptest.NewRecorder()
	mux.ServeHTTP(w, r)
	if w.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("status = %d, want 413: %s", w.Code, w.Body.String())
	}
}

func TestAttachmentPeerUploadThenOwnerDownload(t *testing.T) {
	h := newAPIHarness(t)
	h.peerAuth.peerID = "peer_1" // already the default; explicit for clarity

	body := []byte("peer uploaded bytes")
	headers := attachmentHeaders("conv_1", "application/octet-stream", "data.bin", body)
	w := h.doRaw(http.MethodPost, "/v1/peer-attachments", "", body, headers)
	if w.Code != http.StatusCreated {
		t.Fatalf("peer upload status = %d, want 201: %s", w.Code, w.Body.String())
	}
	var up attachmentView
	mustJSON(t, w.Body.Bytes(), &up)
	if h.attachments.beginOwnerID != testOwnerID || h.attachments.beginPeerID != "peer_1" {
		t.Fatalf("BeginUpload args: owner=%q peer=%q", h.attachments.beginOwnerID, h.attachments.beginPeerID)
	}
	if h.attachments.beginDirection != domain.AttachmentPeerToOwner {
		t.Fatalf("direction = %q, want peer_to_owner", h.attachments.beginDirection)
	}

	w = h.doRaw(http.MethodGet, "/v1/attachments/"+up.ID, testOwnerToken, nil, nil)
	if w.Code != http.StatusOK {
		t.Fatalf("owner download status = %d, want 200: %s", w.Code, w.Body.String())
	}
	if w.Body.String() != string(body) {
		t.Fatalf("downloaded bytes = %q, want %q", w.Body.String(), body)
	}
}

func TestAttachmentDownloadCrossIdentityReturns404(t *testing.T) {
	h := newAPIHarness(t)
	body := []byte("private bytes")
	headers := attachmentHeaders("conv_1", "text/plain", "secret.txt", body)
	// Uploaded peer_1 <-> testOwnerID.
	w := h.doRaw(http.MethodPost, "/v1/peer-attachments", "", body, headers)
	if w.Code != http.StatusCreated {
		t.Fatalf("setup upload status = %d: %s", w.Code, w.Body.String())
	}
	var up attachmentView
	mustJSON(t, w.Body.Bytes(), &up)

	// A different peer, not a participant in this attachment, must get the
	// same 404 a nonexistent id would -- never 403 (no existence oracle).
	h.peerAuth.peerID = "peer_other"
	w = h.doRaw(http.MethodGet, "/v1/attachments/"+up.ID, "", nil, nil)
	if w.Code != http.StatusNotFound {
		t.Fatalf("status = %d, want 404 (no existence oracle): %s", w.Code, w.Body.String())
	}
}

func TestAttachmentUploadMissingOrInvalidLiveGuardRejected(t *testing.T) {
	h := newAPIHarness(t)
	body := []byte("x")

	t.Run("missing live-guard header -> 403", func(t *testing.T) {
		headers := attachmentHeaders("conv_1", "text/plain", "a.txt", body)
		w := h.doRaw(http.MethodPost, "/v1/attachments", testOwnerToken, body, headers)
		if w.Code != http.StatusForbidden {
			t.Fatalf("status = %d, want 403: %s", w.Code, w.Body.String())
		}
	})

	t.Run("live-guard signed for the wrong action -> 403", func(t *testing.T) {
		headers := attachmentHeaders("conv_1", "text/plain", "a.txt", body)
		headers[headerLiveGuardProof] = auth.EncodeGuardToken(h.liveGuardProof(actionInitiate, "conv_1"))
		w := h.doRaw(http.MethodPost, "/v1/attachments", testOwnerToken, body, headers)
		if w.Code != http.StatusForbidden {
			t.Fatalf("status = %d, want 403: %s", w.Code, w.Body.String())
		}
	})
}

func TestAttachmentPeerUploadQuotaExceeded(t *testing.T) {
	h := newAPIHarness(t)
	h.attachments.beginErr = &attachment.QuotaError{Reason: attachment.ReasonDailyCap}

	body := []byte("x")
	headers := attachmentHeaders("conv_1", "text/plain", "a.txt", body)
	w := h.doRaw(http.MethodPost, "/v1/peer-attachments", "", body, headers)
	if w.Code != http.StatusTooManyRequests {
		t.Fatalf("status = %d, want 429: %s", w.Code, w.Body.String())
	}
	var resp problem
	mustJSON(t, w.Body.Bytes(), &resp)
	if resp.Reason != attachment.ReasonDailyCap {
		t.Fatalf("reason = %q, want %q", resp.Reason, attachment.ReasonDailyCap)
	}
}

// TestAttachmentRoutesUnconfiguredReport503 confirms the additive property:
// Attachments/PeerAuth/Conversations are optional Deps, so a Hub (or an
// existing test harness) built without them keeps working -- the three new
// routes fail closed with 503 instead of panicking on a nil dependency.
func TestAttachmentRoutesUnconfiguredReport503(t *testing.T) {
	clock := domain.NewManualClock(time.Now())
	_, priv, _ := ed25519.GenerateKey(rand.Reader)
	ownerA := enrollment.NewEd25519Signer(priv)
	guard := auth.NewLiveGuard(stubKeyring{testOwnerID: ownerA.Public()}, enrollment.Ed25519Verifier{}, clock, time.Minute)
	authr, err := auth.NewAuthenticator(testOwnerID, tokenHashHex(testOwnerToken), auth.AllOwnerScopes())
	if err != nil {
		t.Fatalf("authenticator: %v", err)
	}
	mux, err := NewRouter(Deps{
		Auth: authr, Guard: guard,
		Enrollment: &mockEnroller{}, Conversation: &mockConversationer{}, Peers: &mockPeerLister{},
		Pairings: &mockPairingReader{},
		// Attachments / PeerAuth / Conversations deliberately left nil.
	})
	if err != nil {
		t.Fatalf("router: %v", err)
	}

	for _, tc := range []struct{ method, path string }{
		{http.MethodPost, "/v1/attachments"},
		{http.MethodPost, "/v1/peer-attachments"},
		{http.MethodGet, "/v1/attachments/att_1"},
	} {
		r := httptest.NewRequest(tc.method, tc.path, nil)
		r.Header.Set("Authorization", "Bearer "+testOwnerToken)
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, r)
		if w.Code != http.StatusServiceUnavailable {
			t.Fatalf("%s %s status = %d, want 503: %s", tc.method, tc.path, w.Code, w.Body.String())
		}
	}
}

// --- GET /v1/conversations/{id}/messages (owner message.read, no live-guard) ---

func TestListMessages(t *testing.T) {
	t.Run("success decodes each kind and returns the conversation's peerId", func(t *testing.T) {
		h := newAPIHarness(t)
		h.conv.listMessagesConv = domain.Conversation{ID: "conv_1", PeerID: "peer_1"}
		h.conv.listMessagesMsgs = []domain.Message{
			{ID: "msg_1", Kind: "QUESTION", BodyJSON: []byte(`{"text":"status?"}`)},
			{ID: "msg_2", Kind: "ANSWER", BodyJSON: []byte(`{"text":"all good","attachments":[{"id":"att_1","mimeType":"text/plain","sizeBytes":3,"sha256":"deadbeef"}]}`)},
		}

		w := h.do(http.MethodGet, "/v1/conversations/conv_1/messages", testOwnerToken, nil)
		if w.Code != http.StatusOK {
			t.Fatalf("status = %d: %s", w.Code, w.Body.String())
		}
		if h.conv.listMessagesOwner != testOwnerID || h.conv.listMessagesConvID != "conv_1" {
			t.Fatalf("service called with owner=%q conv=%q, want session owner + path id", h.conv.listMessagesOwner, h.conv.listMessagesConvID)
		}
		var resp ListMessagesResponse
		mustJSON(t, w.Body.Bytes(), &resp)
		if resp.PeerID != "peer_1" {
			t.Fatalf("peerId = %q, want peer_1", resp.PeerID)
		}
		if len(resp.Messages) != 2 {
			t.Fatalf("len(messages) = %d, want 2", len(resp.Messages))
		}
		if resp.Messages[0].Kind != "QUESTION" || resp.Messages[0].Text != "status?" {
			t.Fatalf("message[0] = %+v", resp.Messages[0])
		}
		if resp.Messages[1].Kind != "ANSWER" || resp.Messages[1].Text != "all good" || len(resp.Messages[1].Attachments) != 1 {
			t.Fatalf("message[1] = %+v", resp.Messages[1])
		}
	})

	t.Run("conversation owned by another owner -> 403", func(t *testing.T) {
		h := newAPIHarness(t)
		h.conv.listMessagesErr = domain.ErrUnauthorized

		w := h.do(http.MethodGet, "/v1/conversations/conv_other/messages", testOwnerToken, nil)
		if w.Code != http.StatusForbidden {
			t.Fatalf("status = %d, want 403: %s", w.Code, w.Body.String())
		}
	})

	t.Run("unknown conversation -> 404", func(t *testing.T) {
		h := newAPIHarness(t)
		h.conv.listMessagesErr = domain.ErrNotFound

		w := h.do(http.MethodGet, "/v1/conversations/conv_nope/messages", testOwnerToken, nil)
		if w.Code != http.StatusNotFound {
			t.Fatalf("status = %d, want 404: %s", w.Code, w.Body.String())
		}
	})

	t.Run("no bearer -> 401", func(t *testing.T) {
		h := newAPIHarness(t)
		w := h.do(http.MethodGet, "/v1/conversations/conv_1/messages", "", nil)
		if w.Code != http.StatusUnauthorized {
			t.Fatalf("status = %d, want 401: %s", w.Code, w.Body.String())
		}
	})
}

func mustJSON(t *testing.T, data []byte, v any) {
	t.Helper()
	if err := json.Unmarshal(data, v); err != nil {
		t.Fatalf("unmarshal: %v (data %s)", err, data)
	}
}
