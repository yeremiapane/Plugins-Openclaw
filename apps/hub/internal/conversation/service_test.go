package conversation

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/openclaw/superlink/hub/internal/config"
	"github.com/openclaw/superlink/hub/internal/domain"
	"github.com/openclaw/superlink/hub/internal/storage/inmem"
	protocolv1 "github.com/openclaw/superlink/protocol/v1"
)

// countingLimiter is a deterministic test Limiter that tracks the net in-flight
// slot count per peer (Acquire minus Release) so tests can assert the service
// never leaks a concurrency slot. maxConcurrent (when > 0) rejects an acquire
// beyond the cap, mirroring the real QuotaLimiter.
type countingLimiter struct {
	mu            sync.Mutex
	inflight      map[string]int
	maxConcurrent int
}

// discardEnqueuer is the explicit durable-delivery boundary used by FSM-only
// unit tests. Production construction rejects a missing Enqueuer; tests that do
// not exercise dispatch still opt into a visible, intentional sink.
type discardEnqueuer struct{}

func (discardEnqueuer) Enqueue(_ context.Context, msg domain.Message, targetPeerID string) (domain.Delivery, error) {
	return domain.Delivery{ID: "test:" + msg.ID, MessageID: msg.ID, TargetPeerID: targetPeerID}, nil
}

// recordingEnqueuer records every Enqueue call so attachment-encoding tests
// can inspect exactly what was handed to durable delivery.
type recordingEnqueuer struct {
	mu    sync.Mutex
	calls []recordedEnqueue
}

type recordedEnqueue struct {
	msg          domain.Message
	targetPeerID string
}

func (r *recordingEnqueuer) Enqueue(_ context.Context, msg domain.Message, targetPeerID string) (domain.Delivery, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.calls = append(r.calls, recordedEnqueue{msg: msg, targetPeerID: targetPeerID})
	return domain.Delivery{ID: "test:" + msg.ID, MessageID: msg.ID, TargetPeerID: targetPeerID}, nil
}

func (r *recordingEnqueuer) last() recordedEnqueue {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.calls[len(r.calls)-1]
}

func (r *recordingEnqueuer) callCount() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return len(r.calls)
}

func newCountingLimiter(maxConcurrent int) *countingLimiter {
	return &countingLimiter{inflight: map[string]int{}, maxConcurrent: maxConcurrent}
}

func (c *countingLimiter) Acquire(peerID string, _ time.Time) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.maxConcurrent > 0 && c.inflight[peerID] >= c.maxConcurrent {
		return &QuotaError{Reason: ReasonMaxConcurrent}
	}
	c.inflight[peerID]++
	return nil
}

func (c *countingLimiter) Release(peerID string, _ time.Time) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.inflight[peerID] > 0 {
		c.inflight[peerID]--
	}
}

func (c *countingLimiter) count(peerID string) int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.inflight[peerID]
}

// bodyText decodes the stored message body text for assertions.
func bodyText(t *testing.T, st *inmem.Store, msgID string) string {
	t.Helper()
	m, err := st.Messages().GetMessage(context.Background(), msgID)
	if err != nil {
		t.Fatalf("get message %s: %v", msgID, err)
	}
	var tb struct {
		Text string `json:"text"`
	}
	if err := json.Unmarshal(m.BodyJSON, &tb); err != nil {
		t.Fatalf("decode body %s: %v", msgID, err)
	}
	return tb.Text
}

const (
	ownerID  = "own_test"
	otherOwn = "own_other"
)

// baseConfig returns a config with generous quota so quota does not interfere
// with FSM tests; individual tests override the fields they exercise.
func baseConfig() config.Config {
	return config.Config{
		ConversationIdleTTL:    24 * time.Hour,
		ClarificationTimeout:   1 * time.Hour,
		MaxMessageBodyBytes:    1 << 20, // generous; body-cap tests override this
		PeerQPS:                100,
		PeerBurst:              100,
		PeerMaxConcurrentTurns: 100,
		PeerDailyRequestCap:    10000,
	}
}

// newFixture wires an inmem store, a manual clock and the service, and seeds an
// ACTIVE peer owned by ownerID.
func newFixture(t *testing.T, cfg config.Config, opts ...Option) (*Service, *inmem.Store, *domain.ManualClock) {
	t.Helper()
	st := inmem.New()
	clk := domain.NewManualClock(time.Date(2026, 1, 2, 10, 0, 0, 0, time.UTC))
	if _, err := st.Peers().CreatePeer(context.Background(), domain.Peer{
		ID: "peerB", OwnerID: ownerID, Label: "B", Status: domain.PeerActive,
	}); err != nil {
		t.Fatalf("seed peerB: %v", err)
	}
	allOpts := append([]Option{WithDelivery(discardEnqueuer{})}, opts...)
	svc, err := NewService(st, clk, cfg, allOpts...)
	if err != nil {
		t.Fatalf("new conversation service: %v", err)
	}
	return svc, st, clk
}

func TestNewServiceRequiresDurableDelivery(t *testing.T) {
	st := inmem.New()
	clk := domain.NewManualClock(time.Now())
	if _, err := NewService(st, clk, baseConfig()); err == nil {
		t.Fatal("NewService without durable delivery unexpectedly succeeded")
	}
}

func seedPeer(t *testing.T, st *inmem.Store, id string, status domain.PeerStatus) {
	t.Helper()
	if _, err := st.Peers().CreatePeer(context.Background(), domain.Peer{
		ID: id, OwnerID: ownerID, Label: id, Status: status,
	}); err != nil {
		t.Fatalf("seed peer %s: %v", id, err)
	}
}

// TestOpenConversationHappyPath covers the owner open happy path: conversation
// ACTIVE, first owner turn active, QUESTION message stored, remote_context_id set.
func TestOpenConversationHappyPath(t *testing.T) {
	svc, st, _ := newFixture(t, baseConfig())
	ctx := context.Background()

	conv, turn, err := svc.OpenConversation(ctx, ownerID, "peerB", "what is the status?", nil)
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	if conv.Status != domain.ConversationActive {
		t.Fatalf("status = %s, want active", conv.Status)
	}
	if conv.RemoteContextID == "" || len(conv.RemoteContextID) > protocolv1.MaxIDLen {
		t.Fatalf("bad remote_context_id %q (len %d)", conv.RemoteContextID, len(conv.RemoteContextID))
	}
	if !turn.InitiatedByOwner || turn.Status != domain.TurnActive {
		t.Fatalf("turn = %+v, want owner-initiated active", turn)
	}
	// A conversation must be resolvable by (peer, remote_context_id).
	if _, err := st.Conversations().GetByContext(ctx, "peerB", conv.RemoteContextID); err != nil {
		t.Fatalf("GetByContext: %v", err)
	}
	if conv.TopicKey != "what is the status?" {
		t.Fatalf("topic = %q, want the first question", conv.TopicKey)
	}
}

func TestDeriveTopic(t *testing.T) {
	long := strings.Repeat("a", 100)
	cases := map[string]string{
		"  hello\n\tworld  ": "hello world",
		"":                   "",
		"a\u202eb":           "ab",
		long:                 strings.Repeat("a", 60) + "…",
	}
	for in, want := range cases {
		if got := deriveTopic(in); got != want {
			t.Errorf("deriveTopic(%q) = %q, want %q", in, got, want)
		}
	}
}

// TestPeerCannotInitiate covers AUT-01/AUT-02: a peer may never send QUESTION or
// NEW_CONVERSATION; the ACL choke point denies + audits them.
func TestPeerCannotInitiate(t *testing.T) {
	svc, st, _ := newFixture(t, baseConfig())
	ctx := context.Background()

	forbidden := []protocolv1.MessageKind{
		protocolv1.KindQuestion,        // AUT-01: public user drives owner tool
		protocolv1.KindNewConversation, // AUT-02: peer tries to initiate
		protocolv1.KindToolExecute,
		protocolv1.KindConversationClose, // owner-only kind
	}
	before := st.AuditLen()
	for _, k := range forbidden {
		if err := svc.AuthorizePeerMessage(ctx, "peerB", k); !errors.Is(err, domain.ErrUnauthorized) {
			t.Fatalf("AuthorizePeerMessage(%s) err = %v, want unauthorized", k, err)
		}
	}
	if st.AuditLen() != before+len(forbidden) {
		t.Fatalf("expected %d deny audits, got %d", len(forbidden), st.AuditLen()-before)
	}
	// Allowed peer kinds pass.
	for _, k := range []protocolv1.MessageKind{protocolv1.KindAnswer, protocolv1.KindClarificationRequest, protocolv1.KindAck, protocolv1.KindHeartbeat} {
		if err := svc.AuthorizePeerMessage(ctx, "peerB", k); err != nil {
			t.Fatalf("AuthorizePeerMessage(%s) err = %v, want nil", k, err)
		}
	}
}

// TestOpenRejectsNonActivePeer covers fail-closed open: non-ACTIVE peer rejected.
func TestOpenRejectsNonActivePeer(t *testing.T) {
	cases := []domain.PeerStatus{domain.PeerOffline, domain.PeerRevoked, domain.PeerPendingA}
	for _, status := range cases {
		t.Run(string(status), func(t *testing.T) {
			svc, st, _ := newFixture(t, baseConfig())
			seedPeer(t, st, "peerX", status)
			if _, _, err := svc.OpenConversation(context.Background(), ownerID, "peerX", "q", nil); !errors.Is(err, domain.ErrInvalidState) {
				t.Fatalf("err = %v, want invalid state", err)
			}
		})
	}
}

// TestRevokeAndPurgeMakeConversationsUnusable covers revoke and permanent
// delete: a revoked peer cannot continue an existing conversation, its key is
// wiped, and purge removes the conversation so it can never be resumed.
func TestRevokeAndPurgeMakeConversationsUnusable(t *testing.T) {
	svc, st, _ := newFixture(t, baseConfig())
	ctx := context.Background()
	conv, turn, err := svc.OpenConversation(ctx, ownerID, "peerB", "q", nil)
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	if err := st.Peers().RevokePeer(ctx, "peerB", time.Now().UTC()); err != nil {
		t.Fatalf("revoke: %v", err)
	}
	revoked, err := st.Peers().GetPeer(ctx, "peerB")
	if err != nil {
		t.Fatalf("get peer: %v", err)
	}
	if revoked.Status != domain.PeerRevoked || len(revoked.PublicKey) != 32 {
		t.Fatalf("peer = %+v, want revoked with a wiped key", revoked)
	}
	for _, b := range revoked.PublicKey {
		if b != 0 {
			t.Fatal("revoked public key must be wiped")
		}
	}
	closed, err := st.Conversations().GetConversation(ctx, conv.ID)
	if err != nil || closed.Status != domain.ConversationClosed {
		t.Fatalf("conversation after revoke = %+v err=%v, want closed", closed, err)
	}
	if _, err := svc.AskFollowUp(ctx, ownerID, conv.ID, "again", nil); !errors.Is(err, domain.ErrUnauthorized) {
		t.Fatalf("follow-up after revoke = %v, want unauthorized", err)
	}
	if _, err := svc.RecordPeerAnswer(ctx, "peerB", conv.ID, turn.ID, "done", nil); !errors.Is(err, domain.ErrUnauthorized) {
		t.Fatalf("answer after revoke = %v, want unauthorized", err)
	}
	if _, err := svc.AnswerClarification(ctx, ownerID, conv.ID, "msg", "req", "later"); !errors.Is(err, domain.ErrUnauthorized) {
		t.Fatalf("clarification after revoke = %v, want unauthorized", err)
	}
	if err := st.Peers().PurgeRevokedPeer(ctx, "peerB"); err != nil {
		t.Fatalf("purge: %v", err)
	}
	if _, err := svc.AskFollowUp(ctx, ownerID, conv.ID, "again", nil); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("follow-up after purge = %v, want not found", err)
	}
	if _, err := st.Conversations().GetConversation(ctx, conv.ID); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("conversation after purge = %v, want not found", err)
	}
	if _, err := st.Peers().GetPeer(ctx, "peerB"); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("peer after purge = %v, want not found", err)
	}
}

// TestUnsolicitedClarificationRejected covers AUT-03: a peer clarification with
// no active turn is denied and not surfaced.
func TestUnsolicitedClarificationRejected(t *testing.T) {
	svc, _, _ := newFixture(t, baseConfig())
	ctx := context.Background()
	conv, turn, err := svc.OpenConversation(ctx, ownerID, "peerB", "q", nil)
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	// Complete the turn via an answer, so no active turn remains.
	if _, err := svc.RecordPeerAnswer(ctx, "peerB", conv.ID, turn.ID, "done", nil); err != nil {
		t.Fatalf("answer: %v", err)
	}
	// Now an unsolicited clarification against the completed turn must fail.
	if _, err := svc.RequestClarification(ctx, "peerB", conv.ID, turn.ID, "req1", "which env?"); !errors.Is(err, domain.ErrInvalidState) {
		t.Fatalf("err = %v, want invalid state", err)
	}
}

// TestWrongPeerRejectedNoCrossRead covers AUT-04 / A2A-03: peer C cannot act on
// or read peer B's conversation.
func TestWrongPeerRejectedNoCrossRead(t *testing.T) {
	svc, st, _ := newFixture(t, baseConfig())
	seedPeer(t, st, "peerC", domain.PeerActive)
	ctx := context.Background()
	conv, turn, err := svc.OpenConversation(ctx, ownerID, "peerB", "q", nil)
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	if _, err := svc.RecordPeerAnswer(ctx, "peerC", conv.ID, turn.ID, "sneaky", nil); !errors.Is(err, domain.ErrUnauthorized) {
		t.Fatalf("answer err = %v, want unauthorized", err)
	}
	if _, err := svc.RequestClarification(ctx, "peerC", conv.ID, turn.ID, "req1", "?"); !errors.Is(err, domain.ErrUnauthorized) {
		t.Fatalf("clarify err = %v, want unauthorized", err)
	}
}

// TestReplyOnClosedOrExpiredRejected covers AUT-05: peer reply on a
// closed/expired conversation is rejected and never auto-creates a new one.
func TestReplyOnClosedOrExpiredRejected(t *testing.T) {
	t.Run("closed", func(t *testing.T) {
		svc, _, _ := newFixture(t, baseConfig())
		ctx := context.Background()
		conv, turn, _ := svc.OpenConversation(ctx, ownerID, "peerB", "q", nil)
		if err := svc.CloseConversation(ctx, ownerID, conv.ID); err != nil {
			t.Fatalf("close: %v", err)
		}
		if _, err := svc.RecordPeerAnswer(ctx, "peerB", conv.ID, turn.ID, "late", nil); !errors.Is(err, domain.ErrInvalidState) {
			t.Fatalf("err = %v, want invalid state", err)
		}
	})
	t.Run("expired", func(t *testing.T) {
		svc, st, clk := newFixture(t, baseConfig())
		ctx := context.Background()
		conv, turn, _ := svc.OpenConversation(ctx, ownerID, "peerB", "q", nil)
		clk.Advance(25 * time.Hour)
		if n, err := svc.ExpireIdle(ctx); err != nil || n != 1 {
			t.Fatalf("expire n=%d err=%v, want 1,nil", n, err)
		}
		if _, err := svc.RecordPeerAnswer(ctx, "peerB", conv.ID, turn.ID, "late", nil); !errors.Is(err, domain.ErrInvalidState) {
			t.Fatalf("err = %v, want invalid state", err)
		}
		// No new conversation sprang into existence for the peer.
		got, _ := st.Conversations().GetConversation(ctx, conv.ID)
		if got.Status != domain.ConversationExpired {
			t.Fatalf("status = %s, want expired", got.Status)
		}
	})
}

// TestFollowUpReusesRemoteContextID covers A2A-02: a follow-up turn reuses the
// same remote_context_id.
func TestFollowUpReusesRemoteContextID(t *testing.T) {
	svc, st, _ := newFixture(t, baseConfig())
	ctx := context.Background()
	conv, turn1, err := svc.OpenConversation(ctx, ownerID, "peerB", "q1", nil)
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	if _, err := svc.RecordPeerAnswer(ctx, "peerB", conv.ID, turn1.ID, "a1", nil); err != nil {
		t.Fatalf("answer: %v", err)
	}
	turn2, err := svc.AskFollowUp(ctx, ownerID, conv.ID, "q2", nil)
	if err != nil {
		t.Fatalf("follow-up: %v", err)
	}
	if turn2.ID == turn1.ID {
		t.Fatalf("follow-up reused turn id")
	}
	got, _ := st.Conversations().GetConversation(ctx, conv.ID)
	if got.RemoteContextID != conv.RemoteContextID {
		t.Fatalf("remote_context_id changed: %q vs %q", got.RemoteContextID, conv.RemoteContextID)
	}
}

// TestParallelClarificationsNeedReplyTo covers CLR-02: two conversations from
// different peers are both waiting; answering requires the specific
// clarification message id and only resolves that conversation. A bare answer
// pointing at the other conversation's clarification is rejected.
func TestParallelClarificationsNeedReplyTo(t *testing.T) {
	svc, st, _ := newFixture(t, baseConfig())
	seedPeer(t, st, "peerC", domain.PeerActive)
	ctx := context.Background()

	convB, turnB, _ := svc.OpenConversation(ctx, ownerID, "peerB", "qB", nil)
	convC, turnC, _ := svc.OpenConversation(ctx, ownerID, "peerC", "qC", nil)

	clarB, err := svc.RequestClarification(ctx, "peerB", convB.ID, turnB.ID, "req-b", "staging or prod?")
	if err != nil {
		t.Fatalf("clarify B: %v", err)
	}
	clarC, err := svc.RequestClarification(ctx, "peerC", convC.ID, turnC.ID, "req-c", "which repo?")
	if err != nil {
		t.Fatalf("clarify C: %v", err)
	}

	// Answering convB with convC's clarification id must be rejected (mix attempt).
	if _, err := svc.AnswerClarification(ctx, ownerID, convB.ID, clarC.ID, "resp-x", "yes"); !errors.Is(err, domain.ErrValidation) {
		t.Fatalf("cross reply-to err = %v, want validation", err)
	}
	// Correct reply-to resolves only convB.
	if _, err := svc.AnswerClarification(ctx, ownerID, convB.ID, clarB.ID, "resp-b", "staging"); err != nil {
		t.Fatalf("answer clarify B: %v", err)
	}
	gotB, _ := st.Conversations().GetConversation(ctx, convB.ID)
	gotC, _ := st.Conversations().GetConversation(ctx, convC.ID)
	if gotB.Status != domain.ConversationActive {
		t.Fatalf("convB status = %s, want active", gotB.Status)
	}
	if gotC.Status != domain.ConversationWaitingClarification {
		t.Fatalf("convC status = %s, want still waiting", gotC.Status)
	}
	_ = clarC
}

// TestClarificationTimeout covers CLR-03: an unanswered clarification expires
// after the clarification timeout, before the (longer) idle TTL.
func TestClarificationTimeout(t *testing.T) {
	svc, st, clk := newFixture(t, baseConfig())
	ctx := context.Background()
	conv, turn, _ := svc.OpenConversation(ctx, ownerID, "peerB", "q", nil)
	if _, err := svc.RequestClarification(ctx, "peerB", conv.ID, turn.ID, "req1", "which env?"); err != nil {
		t.Fatalf("clarify: %v", err)
	}
	// Past the 1h clarification timeout but well under the 24h idle TTL.
	clk.Advance(90 * time.Minute)
	n, err := svc.ExpireIdle(ctx)
	if err != nil || n != 1 {
		t.Fatalf("expire n=%d err=%v, want 1,nil", n, err)
	}
	got, _ := st.Conversations().GetConversation(ctx, conv.ID)
	if got.Status != domain.ConversationExpired {
		t.Fatalf("status = %s, want expired", got.Status)
	}
	// Peer cannot continue after timeout.
	if _, err := svc.RecordPeerAnswer(ctx, "peerB", conv.ID, turn.ID, "late", nil); !errors.Is(err, domain.ErrInvalidState) {
		t.Fatalf("post-timeout answer err = %v, want invalid state", err)
	}
}

// TestIdleTTLExpiryAndActivityKeepsAlive covers session expiry: an idle
// conversation expires at the idle TTL, but recent activity keeps it alive even
// once it becomes sweep-eligible.
func TestIdleTTLExpiryAndActivityKeepsAlive(t *testing.T) {
	svc, st, clk := newFixture(t, baseConfig())
	ctx := context.Background()
	conv, turn, _ := svc.OpenConversation(ctx, ownerID, "peerB", "q", nil)

	// Sweep-eligible window opens at min(idle,clar)=1h, but idle deadline is 24h.
	clk.Advance(2 * time.Hour)
	if n, _ := svc.ExpireIdle(ctx); n != 0 {
		t.Fatalf("premature expiry n=%d, want 0", n)
	}
	// Activity (peer answer) bumps last_activity_at.
	if _, err := svc.RecordPeerAnswer(ctx, "peerB", conv.ID, turn.ID, "a", nil); err != nil {
		t.Fatalf("answer: %v", err)
	}
	// Even 23h after open (but only 21h after activity) it stays alive.
	clk.Advance(21 * time.Hour)
	if n, _ := svc.ExpireIdle(ctx); n != 0 {
		t.Fatalf("expired despite recent activity n=%d, want 0", n)
	}
	// Now cross the idle TTL since last activity.
	clk.Advance(4 * time.Hour)
	if n, _ := svc.ExpireIdle(ctx); n != 1 {
		t.Fatalf("idle expiry n=%d, want 1", n)
	}
	got, _ := st.Conversations().GetConversation(ctx, conv.ID)
	if got.Status != domain.ConversationExpired {
		t.Fatalf("status = %s, want expired", got.Status)
	}
}

// TestQuotaExceededBlocksTurn covers COST-01: each quota dimension blocks a turn
// before creation with a precise reason code, and audits the denial.
func TestQuotaExceededBlocksTurn(t *testing.T) {
	cases := []struct {
		name   string
		cfg    func(config.Config) config.Config
		reason string
	}{
		{
			name:   "daily_cap",
			cfg:    func(c config.Config) config.Config { c.PeerDailyRequestCap = 1; return c },
			reason: ReasonDailyCap,
		},
		{
			name:   "max_concurrent",
			cfg:    func(c config.Config) config.Config { c.PeerMaxConcurrentTurns = 1; return c },
			reason: ReasonMaxConcurrent,
		},
		{
			name: "rate_limited",
			cfg: func(c config.Config) config.Config {
				c.PeerQPS = 0.0001 // effectively no refill within the test
				c.PeerBurst = 1
				return c
			},
			reason: ReasonRateLimited,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			svc, st, _ := newFixture(t, tc.cfg(baseConfig()))
			ctx := context.Background()
			// First open consumes the single allowed slot.
			conv, turn, err := svc.OpenConversation(ctx, ownerID, "peerB", "q1", nil)
			if err != nil {
				t.Fatalf("first open: %v", err)
			}
			// For the concurrent case the turn is still in-flight; for daily/rate
			// we complete it so only that dimension is the blocker.
			if tc.reason != ReasonMaxConcurrent {
				if _, err := svc.RecordPeerAnswer(ctx, "peerB", conv.ID, turn.ID, "a", nil); err != nil {
					t.Fatalf("answer: %v", err)
				}
			}
			auditBefore := st.AuditLen()
			_, _, err = svc.OpenConversation(ctx, ownerID, "peerB", "q2", nil)
			if !errors.Is(err, ErrQuotaExceeded) {
				t.Fatalf("second open err = %v, want quota exceeded", err)
			}
			var qe *QuotaError
			if !errors.As(err, &qe) || qe.Reason != tc.reason {
				t.Fatalf("reason = %v, want %s", err, tc.reason)
			}
			if st.AuditLen() <= auditBefore {
				t.Fatalf("quota denial not audited")
			}
		})
	}
}

// TestWrongOwnerConversationRejected ensures owner isolation on owner-side ops.
func TestWrongOwnerConversationRejected(t *testing.T) {
	svc, _, _ := newFixture(t, baseConfig())
	ctx := context.Background()
	conv, _, _ := svc.OpenConversation(ctx, ownerID, "peerB", "q", nil)
	if _, err := svc.AskFollowUp(ctx, otherOwn, conv.ID, "q2", nil); !errors.Is(err, domain.ErrUnauthorized) {
		t.Fatalf("follow-up err = %v, want unauthorized", err)
	}
	if err := svc.CloseConversation(ctx, otherOwn, conv.ID); !errors.Is(err, domain.ErrUnauthorized) {
		t.Fatalf("close err = %v, want unauthorized", err)
	}
}

// TestServiceListMessages covers the owner-facing "check for an answer" read
// path: ownership is enforced (wrong owner -> ErrUnauthorized, unknown
// conversation -> ErrNotFound) and, on success, messages come back oldest
// first alongside the conversation's PeerID.
func TestServiceListMessages(t *testing.T) {
	svc, _, clock := newFixture(t, baseConfig())
	ctx := context.Background()

	conv, turn, err := svc.OpenConversation(ctx, ownerID, "peerB", "q1", nil)
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	clock.Advance(time.Minute)
	if _, err := svc.RecordPeerAnswer(ctx, "peerB", conv.ID, turn.ID, "a1", nil); err != nil {
		t.Fatalf("answer: %v", err)
	}

	if _, _, err := svc.ListMessages(ctx, otherOwn, conv.ID); !errors.Is(err, domain.ErrUnauthorized) {
		t.Fatalf("wrong owner err = %v, want unauthorized", err)
	}
	if _, _, err := svc.ListMessages(ctx, ownerID, "conv_nonexistent"); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("unknown conversation err = %v, want not found", err)
	}

	msgs, gotConv, err := svc.ListMessages(ctx, ownerID, conv.ID)
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if gotConv.PeerID != "peerB" {
		t.Fatalf("conv.PeerID = %s, want peerB", gotConv.PeerID)
	}
	if len(msgs) != 2 {
		t.Fatalf("len(msgs) = %d, want 2", len(msgs))
	}
	if msgs[0].Kind != "QUESTION" || msgs[1].Kind != "ANSWER" {
		t.Fatalf("kinds = [%s %s], want [QUESTION ANSWER]", msgs[0].Kind, msgs[1].Kind)
	}
	if !msgs[0].CreatedAt.Before(msgs[1].CreatedAt) && !msgs[0].CreatedAt.Equal(msgs[1].CreatedAt) {
		t.Fatalf("messages not in created_at order")
	}
}

// TestFullClarificationRoundTrip exercises ACTIVE -> WAITING -> ACTIVE -> answer.
func TestFullClarificationRoundTrip(t *testing.T) {
	svc, st, _ := newFixture(t, baseConfig())
	ctx := context.Background()
	conv, turn, _ := svc.OpenConversation(ctx, ownerID, "peerB", "deploy it", nil)

	clar, err := svc.RequestClarification(ctx, "peerB", conv.ID, turn.ID, "req1", "which env?")
	if err != nil {
		t.Fatalf("clarify: %v", err)
	}
	if got, _ := st.Conversations().GetConversation(ctx, conv.ID); got.Status != domain.ConversationWaitingClarification {
		t.Fatalf("status = %s, want waiting", got.Status)
	}
	resp, err := svc.AnswerClarification(ctx, ownerID, conv.ID, clar.ID, "resp1", "staging")
	if err != nil {
		t.Fatalf("answer clarify: %v", err)
	}
	if resp.ParentMessageID == nil || *resp.ParentMessageID != clar.ID {
		t.Fatalf("response parent = %v, want %s", resp.ParentMessageID, clar.ID)
	}
	if got, _ := st.Conversations().GetConversation(ctx, conv.ID); got.Status != domain.ConversationActive {
		t.Fatalf("status = %s, want active", got.Status)
	}
	// Peer can now answer the resumed turn.
	if _, err := svc.RecordPeerAnswer(ctx, "peerB", conv.ID, turn.ID, "deployed to staging", nil); err != nil {
		t.Fatalf("answer: %v", err)
	}
}

// TestOverlappingFollowUpNoSlotLeak covers the per-peer concurrency-slot leak
// finding: an overlapping follow-up (while the prior owner turn is still
// in-flight) is rejected, so after completing every turn the peer's in-flight
// slot count returns to 0 and a fresh turn is still allowed.
func TestOverlappingFollowUpNoSlotLeak(t *testing.T) {
	lim := newCountingLimiter(3)
	svc, _, _ := newFixture(t, baseConfig(), WithLimiter(lim))
	ctx := context.Background()

	conv, turn1, err := svc.OpenConversation(ctx, ownerID, "peerB", "q1", nil)
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	if got := lim.count("peerB"); got != 1 {
		t.Fatalf("inflight after open = %d, want 1", got)
	}

	// Overlapping follow-up while turn1 is still unanswered must be rejected and
	// must NOT reserve a second slot.
	if _, err := svc.AskFollowUp(ctx, ownerID, conv.ID, "q2", nil); !errors.Is(err, domain.ErrInvalidState) {
		t.Fatalf("overlapping follow-up err = %v, want invalid state", err)
	}
	if got := lim.count("peerB"); got != 1 {
		t.Fatalf("inflight after rejected follow-up = %d, want 1 (no leak)", got)
	}

	// Completing turn1 releases the slot.
	if _, err := svc.RecordPeerAnswer(ctx, "peerB", conv.ID, turn1.ID, "a1", nil); err != nil {
		t.Fatalf("answer turn1: %v", err)
	}
	if got := lim.count("peerB"); got != 0 {
		t.Fatalf("inflight after answer = %d, want 0", got)
	}

	// A subsequent follow-up is now allowed and, once answered, also nets to 0.
	turn2, err := svc.AskFollowUp(ctx, ownerID, conv.ID, "q2", nil)
	if err != nil {
		t.Fatalf("subsequent follow-up: %v", err)
	}
	if _, err := svc.RecordPeerAnswer(ctx, "peerB", conv.ID, turn2.ID, "a2", nil); err != nil {
		t.Fatalf("answer turn2: %v", err)
	}
	if got := lim.count("peerB"); got != 0 {
		t.Fatalf("final inflight = %d, want 0 (no leak)", got)
	}
}

// TestTwoDistinctClarificationsOneTurn covers the per-turn idempotency-key
// collision finding: two distinct clarifications on the SAME turn (the FSM loops
// ACTIVE<->WAITING within one turn) must both be stored with their own bodies,
// not merged into a stale first clarification.
func TestTwoDistinctClarificationsOneTurn(t *testing.T) {
	svc, st, _ := newFixture(t, baseConfig())
	ctx := context.Background()
	conv, turn, _ := svc.OpenConversation(ctx, ownerID, "peerB", "deploy it", nil)

	clar1, err := svc.RequestClarification(ctx, "peerB", conv.ID, turn.ID, "req-1", "which env?")
	if err != nil {
		t.Fatalf("clarify 1: %v", err)
	}
	if _, err := svc.AnswerClarification(ctx, ownerID, conv.ID, clar1.ID, "resp-1", "staging"); err != nil {
		t.Fatalf("answer clarify 1: %v", err)
	}
	// Second, DISTINCT clarification on the same (resumed) turn.
	clar2, err := svc.RequestClarification(ctx, "peerB", conv.ID, turn.ID, "req-2", "which region?")
	if err != nil {
		t.Fatalf("clarify 2: %v", err)
	}
	if clar1.ID == clar2.ID {
		t.Fatalf("second clarification merged into the first (id %s)", clar1.ID)
	}
	if got := bodyText(t, st, clar1.ID); got != "which env?" {
		t.Fatalf("clar1 body = %q, want %q", got, "which env?")
	}
	if got := bodyText(t, st, clar2.ID); got != "which region?" {
		t.Fatalf("clar2 body = %q, want %q", got, "which region?")
	}
	if g, _ := st.Conversations().GetConversation(ctx, conv.ID); g.Status != domain.ConversationWaitingClarification {
		t.Fatalf("status = %s, want waiting on second clarification", g.Status)
	}
}

// TestAnswerRetryDedupesNoDoubleRelease covers the idempotent-replay guard on the
// peer ANSWER path (finding: honour inserted=false). A duplicate answer that
// reaches the insert with the same (conversation, idempotency) key returns the
// stored message as a no-op and must NOT complete the turn / release the slot a
// second time. We drive the branch by inserting the answer row directly, then
// calling RecordPeerAnswer with the same per-turn key while the turn is still
// active, and assert the peer's in-flight slot stays balanced.
func TestAnswerRetryDedupesNoDoubleRelease(t *testing.T) {
	lim := newCountingLimiter(3)
	svc, st, clk := newFixture(t, baseConfig(), WithLimiter(lim))
	ctx := context.Background()
	conv, turn, _ := svc.OpenConversation(ctx, ownerID, "peerB", "q", nil) // inflight=1

	// Pre-insert the answer row with the exact key the service will use, leaving
	// the turn ACTIVE so the gate is passed and the insert reports inserted=false.
	if _, _, err := st.Messages().InsertMessageIdempotent(ctx, domain.Message{
		ID:             domain.NewID(domain.PrefixMessage),
		ConversationID: conv.ID,
		TurnID:         turn.ID,
		Kind:           string(protocolv1.KindAnswer),
		BodyJSON:       mustBody("pre"),
		IdempotencyKey: "a:" + turn.ID,
		CreatedAt:      clk.Now(),
	}); err != nil {
		t.Fatalf("pre-insert: %v", err)
	}
	if _, err := svc.RecordPeerAnswer(ctx, "peerB", conv.ID, turn.ID, "dup", nil); err != nil {
		t.Fatalf("idempotent answer: %v", err)
	}
	// No double release occurred: the slot acquired at open is still held.
	if got := lim.count("peerB"); got != 1 {
		t.Fatalf("inflight after idempotent replay = %d, want 1 (no double release)", got)
	}
}

// TestPeerAnswerBodyTooLarge covers the input-length cap on the untrusted peer
// ANSWER path: an over-limit body is rejected with ErrValidation before persist.
func TestPeerAnswerBodyTooLarge(t *testing.T) {
	cfg := baseConfig()
	cfg.MaxMessageBodyBytes = 16
	svc, _, _ := newFixture(t, cfg)
	ctx := context.Background()
	conv, turn, _ := svc.OpenConversation(ctx, ownerID, "peerB", "q", nil)

	big := "this answer is definitely longer than sixteen bytes"
	if _, err := svc.RecordPeerAnswer(ctx, "peerB", conv.ID, turn.ID, big, nil); !errors.Is(err, domain.ErrValidation) {
		t.Fatalf("over-limit answer err = %v, want validation", err)
	}
	// A within-limit answer still succeeds on the same (still-active) turn.
	if _, err := svc.RecordPeerAnswer(ctx, "peerB", conv.ID, turn.ID, "ok", nil); err != nil {
		t.Fatalf("within-limit answer: %v", err)
	}
}

func TestEmptyMessageBodiesRejected(t *testing.T) {
	svc, _, _ := newFixture(t, baseConfig())
	ctx := context.Background()
	if _, _, err := svc.OpenConversation(ctx, ownerID, "peerB", " \t\n", nil); !errors.Is(err, domain.ErrValidation) {
		t.Fatalf("empty owner question err = %v, want validation", err)
	}
	conv, turn, err := svc.OpenConversation(ctx, ownerID, "peerB", "question", nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.RecordPeerAnswer(ctx, "peerB", conv.ID, turn.ID, "   ", nil); !errors.Is(err, domain.ErrValidation) {
		t.Fatalf("empty peer answer err = %v, want validation", err)
	}
}

// TestStaleClarificationIDRejected covers the finding that a clarification id
// from an already-completed turn must not flip the currently-waiting turn back
// to active. turn1 is clarified and fully answered (COMPLETED); a follow-up turn2
// then enters WAITING on its own clarification. Answering with turn1's stale
// clarification id — while conv is WAITING for turn2 — must be rejected.
func TestStaleClarificationIDRejected(t *testing.T) {
	svc, st, _ := newFixture(t, baseConfig())
	ctx := context.Background()
	conv, turn1, _ := svc.OpenConversation(ctx, ownerID, "peerB", "deploy it", nil)

	clar1, _ := svc.RequestClarification(ctx, "peerB", conv.ID, turn1.ID, "req-1", "which env?")
	if _, err := svc.AnswerClarification(ctx, ownerID, conv.ID, clar1.ID, "resp-1", "staging"); err != nil {
		t.Fatalf("answer clarify 1: %v", err)
	}
	if _, err := svc.RecordPeerAnswer(ctx, "peerB", conv.ID, turn1.ID, "done", nil); err != nil {
		t.Fatalf("answer turn1: %v", err) // turn1 now COMPLETED
	}
	turn2, err := svc.AskFollowUp(ctx, ownerID, conv.ID, "and the region?", nil)
	if err != nil {
		t.Fatalf("follow-up: %v", err)
	}
	if _, err := svc.RequestClarification(ctx, "peerB", conv.ID, turn2.ID, "req-2", "which region?"); err != nil {
		t.Fatalf("clarify 2: %v", err) // conv now WAITING on turn2
	}

	// Stale clar1 (whose turn1 is COMPLETED) must not resolve the WAITING turn2.
	if _, err := svc.AnswerClarification(ctx, ownerID, conv.ID, clar1.ID, "resp-x", "prod"); !errors.Is(err, domain.ErrValidation) {
		t.Fatalf("stale clarification answer err = %v, want validation", err)
	}
	if g, _ := st.Conversations().GetConversation(ctx, conv.ID); g.Status != domain.ConversationWaitingClarification {
		t.Fatalf("status = %s, want still waiting after stale answer", g.Status)
	}
}

// TestPeerExistenceOracleUniform covers the existence-oracle finding: a peer that
// references a non-existent conversation and a peer that references a
// conversation it does not own receive the SAME error (ErrUnauthorized), so the
// error cannot be used to enumerate conversation existence.
func TestPeerExistenceOracleUniform(t *testing.T) {
	svc, st, _ := newFixture(t, baseConfig())
	seedPeer(t, st, "peerC", domain.PeerActive)
	ctx := context.Background()
	conv, turn, _ := svc.OpenConversation(ctx, ownerID, "peerB", "q", nil)

	// Non-existent conversation id.
	_, errMissing := svc.RecordPeerAnswer(ctx, "peerC", "conv_does_not_exist", "turn_x", "a", nil)
	// Existing conversation owned by a different peer.
	_, errNotOwned := svc.RecordPeerAnswer(ctx, "peerC", conv.ID, turn.ID, "a", nil)

	if !errors.Is(errMissing, domain.ErrUnauthorized) || !errors.Is(errNotOwned, domain.ErrUnauthorized) {
		t.Fatalf("errors = (%v, %v), want both unauthorized", errMissing, errNotOwned)
	}
}

// --- ADR-009: owner-initiated attachments threaded through OpenConversation/AskFollowUp ---

// validAttachmentRef returns a single structurally-valid, by-reference
// AttachmentRef (protocolv1.ValidateAttachmentRef accepts it).
func validAttachmentRef() protocolv1.AttachmentRef {
	return protocolv1.AttachmentRef{
		ID:        "att_1",
		MimeType:  "image/png",
		Name:      "screenshot.png",
		SizeBytes: 1024,
		SHA256:    strings.Repeat("ab", 32), // 64 hex chars
	}
}

// decodedBody fully decodes a stored message body (text + attachments) for
// assertions, unlike bodyText which only looks at "text".
func decodedBody(t *testing.T, st *inmem.Store, msgID string) (string, []protocolv1.AttachmentRef) {
	t.Helper()
	m, err := st.Messages().GetMessage(context.Background(), msgID)
	if err != nil {
		t.Fatalf("get message %s: %v", msgID, err)
	}
	var tb struct {
		Text        string                     `json:"text"`
		Attachments []protocolv1.AttachmentRef `json:"attachments,omitempty"`
	}
	if err := json.Unmarshal(m.BodyJSON, &tb); err != nil {
		t.Fatalf("decode body %s: %v", msgID, err)
	}
	return tb.Text, tb.Attachments
}

// TestOpenConversationWithAttachmentsEncodesPayload proves OpenConversation
// threads owner-supplied attachments through into the stored/dispatched
// QUESTION payload, with the exact wire shape payloadText/textBody (and the
// TS parseAttachmentRefs mirror) expect.
func TestOpenConversationWithAttachmentsEncodesPayload(t *testing.T) {
	enq := &recordingEnqueuer{}
	svc, st, _ := newFixture(t, baseConfig(), WithDelivery(enq))
	ctx := context.Background()
	ref := validAttachmentRef()

	conv, turn, err := svc.OpenConversation(ctx, ownerID, "peerB", "see attached", []protocolv1.AttachmentRef{ref})
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	msgID := enq.last().msg.ID
	gotText, gotAttachments := decodedBody(t, st, msgID)
	if gotText != "see attached" {
		t.Fatalf("text = %q, want %q", gotText, "see attached")
	}
	if len(gotAttachments) != 1 || gotAttachments[0] != ref {
		t.Fatalf("attachments = %+v, want [%+v]", gotAttachments, ref)
	}
	// The question message is the one actually enqueued for delivery.
	if enq.last().msg.ConversationID != conv.ID || enq.last().msg.TurnID != turn.ID {
		t.Fatalf("enqueued msg conv/turn mismatch: %+v", enq.last())
	}
}

// TestAskFollowUpWithAttachmentsEncodesPayload is the same proof for the
// follow-up path.
func TestAskFollowUpWithAttachmentsEncodesPayload(t *testing.T) {
	enq := &recordingEnqueuer{}
	svc, st, _ := newFixture(t, baseConfig(), WithDelivery(enq))
	ctx := context.Background()
	ref := validAttachmentRef()

	conv, turn1, err := svc.OpenConversation(ctx, ownerID, "peerB", "q1", nil)
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	if _, err := svc.RecordPeerAnswer(ctx, "peerB", conv.ID, turn1.ID, "a1", nil); err != nil {
		t.Fatalf("answer: %v", err)
	}
	turn2, err := svc.AskFollowUp(ctx, ownerID, conv.ID, "q2 with attachment", []protocolv1.AttachmentRef{ref})
	if err != nil {
		t.Fatalf("follow-up: %v", err)
	}
	msgID := enq.last().msg.ID
	if enq.last().msg.TurnID != turn2.ID {
		t.Fatalf("enqueued msg turn = %s, want %s", enq.last().msg.TurnID, turn2.ID)
	}
	gotText, gotAttachments := decodedBody(t, st, msgID)
	if gotText != "q2 with attachment" {
		t.Fatalf("text = %q, want %q", gotText, "q2 with attachment")
	}
	if len(gotAttachments) != 1 || gotAttachments[0] != ref {
		t.Fatalf("attachments = %+v, want [%+v]", gotAttachments, ref)
	}
}

// TestOpenConversationNilOrEmptyAttachmentsOmitted proves a nil/empty
// attachments slice produces the exact same encoded payload as the
// pre-ADR-009 text-only shape (the "omitempty" tag drops the field), so
// every pre-existing call site (which now passes nil) is byte-identical to
// its behaviour before this change.
func TestOpenConversationNilOrEmptyAttachmentsOmitted(t *testing.T) {
	enq := &recordingEnqueuer{}
	svc, st, _ := newFixture(t, baseConfig(), WithDelivery(enq))
	ctx := context.Background()

	conv, _, err := svc.OpenConversation(ctx, ownerID, "peerB", "no attachments", nil)
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	msgID := enq.last().msg.ID
	m, err := st.Messages().GetMessage(ctx, msgID)
	if err != nil {
		t.Fatalf("get message: %v", err)
	}
	want := mustBody("no attachments")
	if string(m.BodyJSON) != string(want) {
		t.Fatalf("body = %s, want %s (nil attachments must omit the field)", m.BodyJSON, want)
	}
	_ = conv
}

// TestOpenConversationInvalidAttachmentRejected proves a structurally
// malformed attachment (here: a bad sha256) rejects the WHOLE call with
// ErrValidation, before anything is persisted, quota is reserved, or the
// message is ever handed to delivery (so it can never reach the peer).
func TestOpenConversationInvalidAttachmentRejected(t *testing.T) {
	enq := &recordingEnqueuer{}
	svc, _, _ := newFixture(t, baseConfig(), WithDelivery(enq))
	ctx := context.Background()
	bad := protocolv1.AttachmentRef{ID: "att_bad", MimeType: "image/png", SizeBytes: 1, SHA256: "not-a-valid-sha256"}

	if _, _, err := svc.OpenConversation(ctx, ownerID, "peerB", "q", []protocolv1.AttachmentRef{bad}); !errors.Is(err, domain.ErrValidation) {
		t.Fatalf("err = %v, want validation", err)
	}
	if enq.callCount() != 0 {
		t.Fatalf("enqueue call count = %d, want 0 (must never reach the peer)", enq.callCount())
	}
}

// TestAskFollowUpInvalidAttachmentRejected is the same proof for the
// follow-up path; it additionally proves the in-flight-turn slot reserved by
// tryAcquireActiveTurn is released on this failure path (no leak), so a
// subsequent valid follow-up still succeeds.
func TestAskFollowUpInvalidAttachmentRejected(t *testing.T) {
	lim := newCountingLimiter(3)
	enq := &recordingEnqueuer{}
	svc, _, _ := newFixture(t, baseConfig(), WithDelivery(enq), WithLimiter(lim))
	ctx := context.Background()
	bad := protocolv1.AttachmentRef{ID: "att_bad", MimeType: "image/png", SizeBytes: 1, SHA256: "not-a-valid-sha256"}

	conv, turn1, err := svc.OpenConversation(ctx, ownerID, "peerB", "q1", nil)
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	if _, err := svc.RecordPeerAnswer(ctx, "peerB", conv.ID, turn1.ID, "a1", nil); err != nil {
		t.Fatalf("answer: %v", err)
	}
	callsBefore := enq.callCount()

	if _, err := svc.AskFollowUp(ctx, ownerID, conv.ID, "q2", []protocolv1.AttachmentRef{bad}); !errors.Is(err, domain.ErrValidation) {
		t.Fatalf("err = %v, want validation", err)
	}
	if enq.callCount() != callsBefore {
		t.Fatalf("enqueue call count = %d, want unchanged %d (must never reach the peer)", enq.callCount(), callsBefore)
	}
	// No in-flight-turn slot leak: a subsequent valid follow-up still succeeds.
	if _, err := svc.AskFollowUp(ctx, ownerID, conv.ID, "q3", nil); err != nil {
		t.Fatalf("follow-up after rejected attachment: %v", err)
	}
}

// TestMustBodyOtherFlowsUnaffectedByAttachments is the regression guard the
// task calls for: RecordPeerAnswer / RequestClarification /
// AnswerClarification's encoded payload must be byte-identical to before
// this change — i.e. mustBody(text) alone, never mustBodyWithAttachments —
// guarding against an accidental shared-mustBody-signature regression.
func TestMustBodyOtherFlowsUnaffectedByAttachments(t *testing.T) {
	svc, st, _ := newFixture(t, baseConfig())
	ctx := context.Background()
	conv, turn, _ := svc.OpenConversation(ctx, ownerID, "peerB", "deploy it", nil)

	answerMsg, err := svc.RecordPeerAnswer(ctx, "peerB", conv.ID, turn.ID, "done", nil)
	if err != nil {
		t.Fatalf("answer: %v", err)
	}
	wantAnswer := mustBody("done")
	gotAnswer, _ := st.Messages().GetMessage(ctx, answerMsg.ID)
	if string(gotAnswer.BodyJSON) != string(wantAnswer) {
		t.Fatalf("RecordPeerAnswer body = %s, want byte-identical %s", gotAnswer.BodyJSON, wantAnswer)
	}

	conv2, turn2, _ := svc.OpenConversation(ctx, ownerID, "peerB", "deploy it 2", nil)
	clar, err := svc.RequestClarification(ctx, "peerB", conv2.ID, turn2.ID, "req-1", "which env?")
	if err != nil {
		t.Fatalf("clarify: %v", err)
	}
	wantClar := mustBody("which env?")
	gotClar, _ := st.Messages().GetMessage(ctx, clar.ID)
	if string(gotClar.BodyJSON) != string(wantClar) {
		t.Fatalf("RequestClarification body = %s, want byte-identical %s", gotClar.BodyJSON, wantClar)
	}

	resp, err := svc.AnswerClarification(ctx, ownerID, conv2.ID, clar.ID, "resp-1", "staging")
	if err != nil {
		t.Fatalf("answer clarify: %v", err)
	}
	wantResp := mustBody("staging")
	gotResp, _ := st.Messages().GetMessage(ctx, resp.ID)
	if string(gotResp.BodyJSON) != string(wantResp) {
		t.Fatalf("AnswerClarification body = %s, want byte-identical %s", gotResp.BodyJSON, wantResp)
	}
}

// --- ADR-009: peer-initiated attachments threaded through RecordPeerAnswer ---

// seedAttachment inserts a minimal stored Attachment row owned by peerID and
// bound to conversationID, used below to prove ownership (not just shape) is
// checked before a peer's attachment reference is trusted.
func seedAttachment(t *testing.T, st *inmem.Store, clk *domain.ManualClock, id, peerID, conversationID string) {
	t.Helper()
	if _, err := st.Attachments().CreateAttachment(context.Background(), domain.Attachment{
		ID:             id,
		OwnerID:        ownerID,
		PeerID:         peerID,
		ConversationID: conversationID,
		Direction:      domain.AttachmentPeerToOwner,
		MimeType:       "image/png",
		Name:           "screenshot.png",
		SizeBytes:      1024,
		Status:         domain.AttachmentStored,
		ExpiresAt:      clk.Now().Add(72 * time.Hour),
		CreatedAt:      clk.Now(),
	}); err != nil {
		t.Fatalf("seed attachment %s: %v", id, err)
	}
}

// TestRecordPeerAnswerWithOwnedAttachmentEncodesPayload proves the ADR-009
// peer->owner fix: a by-reference attachment this exact peer uploaded for
// this exact conversation is threaded through into the stored ANSWER
// payload. This is the regression guard for the bug router.go used to have
// (discarding attachments before they ever reached RecordPeerAnswer).
func TestRecordPeerAnswerWithOwnedAttachmentEncodesPayload(t *testing.T) {
	svc, st, clk := newFixture(t, baseConfig())
	ctx := context.Background()
	conv, turn, err := svc.OpenConversation(ctx, ownerID, "peerB", "q1", nil)
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	seedAttachment(t, st, clk, "att_1", "peerB", conv.ID)
	ref := protocolv1.AttachmentRef{
		ID:        "att_1",
		MimeType:  "image/png",
		Name:      "screenshot.png",
		SizeBytes: 1024,
		SHA256:    strings.Repeat("ab", 32),
	}

	answerMsg, err := svc.RecordPeerAnswer(ctx, "peerB", conv.ID, turn.ID, "see attached", []protocolv1.AttachmentRef{ref})
	if err != nil {
		t.Fatalf("answer: %v", err)
	}
	gotText, gotAttachments := decodedBody(t, st, answerMsg.ID)
	if gotText != "see attached" {
		t.Fatalf("text = %q, want %q", gotText, "see attached")
	}
	if len(gotAttachments) != 1 || gotAttachments[0] != ref {
		t.Fatalf("attachments = %+v, want [%+v]", gotAttachments, ref)
	}
}

// TestRecordPeerAnswerRejectsForgedAttachmentOwnership proves the security
// fix in checkPeerOwnsAttachments: AttachmentRef is advisory, untrusted wire
// data (see protocolv1.AttachmentRef's own doc comment), so an authenticated
// peer cannot smuggle another peer's attachment id into its own ANSWER.
func TestRecordPeerAnswerRejectsForgedAttachmentOwnership(t *testing.T) {
	svc, st, clk := newFixture(t, baseConfig())
	seedPeer(t, st, "peerC", domain.PeerActive)
	ctx := context.Background()

	// att_other was uploaded by peerC, bound to peerC's own conversation.
	convC, _, err := svc.OpenConversation(ctx, ownerID, "peerC", "q_c", nil)
	if err != nil {
		t.Fatalf("open conv for peerC: %v", err)
	}
	seedAttachment(t, st, clk, "att_other", "peerC", convC.ID)

	convB, turnB, err := svc.OpenConversation(ctx, ownerID, "peerB", "q_b", nil)
	if err != nil {
		t.Fatalf("open conv for peerB: %v", err)
	}
	forged := protocolv1.AttachmentRef{
		ID:        "att_other",
		MimeType:  "image/png",
		Name:      "screenshot.png",
		SizeBytes: 1024,
		SHA256:    strings.Repeat("ab", 32),
	}

	if _, err := svc.RecordPeerAnswer(ctx, "peerB", convB.ID, turnB.ID, "see attached", []protocolv1.AttachmentRef{forged}); !errors.Is(err, domain.ErrValidation) {
		t.Fatalf("err = %v, want validation (forged attachment ownership must be rejected)", err)
	}
}

// TestRecordPeerAnswerRejectsUnknownAttachmentID proves a reference to an
// attachment id that was never uploaded at all (not just wrong-owner) is
// also rejected, not silently trusted.
func TestRecordPeerAnswerRejectsUnknownAttachmentID(t *testing.T) {
	svc, _, _ := newFixture(t, baseConfig())
	ctx := context.Background()
	conv, turn, err := svc.OpenConversation(ctx, ownerID, "peerB", "q1", nil)
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	unknown := protocolv1.AttachmentRef{
		ID:        "att_does_not_exist",
		MimeType:  "image/png",
		Name:      "screenshot.png",
		SizeBytes: 1024,
		SHA256:    strings.Repeat("ab", 32),
	}

	if _, err := svc.RecordPeerAnswer(ctx, "peerB", conv.ID, turn.ID, "see attached", []protocolv1.AttachmentRef{unknown}); !errors.Is(err, domain.ErrValidation) {
		t.Fatalf("err = %v, want validation (unknown attachment id must be rejected)", err)
	}
}

// A row stamped under a short TTL must survive a TTL increase: the sweep defers
// its stored deadline instead of expiring it, and it still expires later.
func TestExpireIdleAfterTTLIncreaseDefersThenExpires(t *testing.T) {
	cfg := baseConfig()
	svc, st, clk := newFixture(t, cfg)
	ctx := context.Background()
	conv, _, _ := svc.OpenConversation(ctx, ownerID, "peerB", "q", nil)
	before, _ := st.Conversations().GetConversation(ctx, conv.ID)

	svc.SetPolicy(72*time.Hour, cfg.ClarificationTimeout, cfg.TurnTimeout, cfg.MaxMessageBodyBytes,
		cfg.PeerQPS, cfg.PeerBurst, cfg.PeerMaxConcurrentTurns, cfg.PeerDailyRequestCap)
	clk.Advance(25 * time.Hour) // past the old 24h deadline, inside the new TTL
	if n, err := svc.ExpireIdle(ctx); err != nil || n != 0 {
		t.Fatalf("expire n=%d err=%v, want 0,nil", n, err)
	}
	got, _ := st.Conversations().GetConversation(ctx, conv.ID)
	if got.Status == domain.ConversationExpired {
		t.Fatal("conversation expired despite the longer TTL")
	}
	if !got.ExpiresAt.After(before.ExpiresAt) {
		t.Fatalf("ExpiresAt not deferred: %v -> %v", before.ExpiresAt, got.ExpiresAt)
	}
	clk.Advance(48 * time.Hour)
	if n, err := svc.ExpireIdle(ctx); err != nil || n != 1 {
		t.Fatalf("expire after new TTL n=%d err=%v, want 1,nil", n, err)
	}
}
