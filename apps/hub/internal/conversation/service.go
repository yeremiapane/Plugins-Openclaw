// Package conversation implements owner-initiated turns, clarification
// correlation, quotas, and the ACTIVE ↔ WAITING_CLARIFICATION → terminal FSM.
package conversation

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/openclaw/superlink/hub/internal/config"
	"github.com/openclaw/superlink/hub/internal/domain"
	protocolv1 "github.com/openclaw/superlink/protocol/v1"
)

// Audit decisions are allow or deny.
const (
	actionOpen               = "conversation.open"
	actionFollowUp           = "conversation.follow_up"
	actionPeerAnswer         = "conversation.peer_answer"
	actionClarifyReq         = "conversation.clarification_request"
	actionClarifyResp        = "conversation.clarification_response"
	actionClose              = "conversation.close"
	actionExpire             = "conversation.expire"
	actionPeerKindDeny       = "conversation.peer_kind_denied"
	actionMessagesListed     = "conversation.messages_listed"
	actionTurnTimeout        = "conversation.turn_timeout"
	decisionAllow            = "allow"
	decisionDeny             = "deny"
	reasonTurnTimedOut       = "turn_timeout"
	reasonPeerNotActive      = "peer_not_active"
	reasonWrongOwner         = "wrong_owner"
	reasonWrongPeer          = "wrong_peer"
	reasonNotActive          = "conversation_not_active"
	reasonClosed             = "conversation_closed"
	reasonExpired            = "conversation_expired"
	reasonNoActiveTurn       = "no_active_turn"
	reasonNotWaiting         = "not_waiting_clarification"
	reasonBadReplyTo         = "clarification_reply_to_mismatch"
	reasonForbiddenKind      = "forbidden_peer_kind"
	reasonTurnInFlight       = "owner_turn_in_flight"
	reasonBodyTooLarge       = "message_body_too_large"
	reasonStaleClarify       = "clarification_turn_not_waiting"
	reasonIdempotent         = "idempotent_replay"
	reasonInvalidAttachments = "invalid_attachments"
)

// Enqueuer durably dispatches owner-originated messages.
type Enqueuer interface {
	Enqueue(ctx context.Context, msg domain.Message, targetPeerID string) (domain.Delivery, error)
}

// ConversationNotifier wakes owner-side subscribers when a conversation state
// changes (answer received, clarification requested, turn failed). The
// notification.Waiter concrete type satisfies this interface.
type ConversationNotifier interface {
	Notify(conversationID string)
}

// Service enforces the conversation FSM and is safe for concurrent use.
type Service struct {
	store    domain.Store
	clock    domain.Clock
	limiter  Limiter
	delivery Enqueuer
	notifier ConversationNotifier

	idleTTL              time.Duration
	clarificationTimeout time.Duration
	turnTimeout          time.Duration
	maxBodyBytes         int // cap on stored message text; <=0 disables

	// mu guards the single in-flight owner turn per conversation.
	mu          sync.Mutex
	activeTurns map[string]string // conversationID -> in-flight turnID
	quotaKeys   map[string]string // conversationID -> limiter key, when it is not the peer id

	// polMu guards the admin-replaceable lifetimes and body cap.
	polMu sync.RWMutex
}

// Option customises Service construction.
type Option func(*Service)

// WithLimiter overrides the default quota Limiter.
func WithLimiter(l Limiter) Option { return func(s *Service) { s.limiter = l } }

// WithDelivery wires durable outbound delivery.
func WithDelivery(d Enqueuer) Option { return func(s *Service) { s.delivery = d } }

// WithNotifier wires push notifications to owner-side WSS subscribers.
func WithNotifier(n ConversationNotifier) Option { return func(s *Service) { s.notifier = n } }

// NewService builds a quota-enforced Service; durable delivery is mandatory.
func NewService(store domain.Store, clock domain.Clock, cfg config.Config, opts ...Option) (*Service, error) {
	s := &Service{
		store:                store,
		clock:                clock,
		idleTTL:              cfg.ConversationIdleTTL,
		clarificationTimeout: cfg.ClarificationTimeout,
		turnTimeout:          cfg.TurnTimeout,
		maxBodyBytes:         cfg.MaxMessageBodyBytes,
		activeTurns:          map[string]string{},
	}
	s.limiter = NewQuotaLimiter(cfg.PeerQPS, cfg.PeerBurst, cfg.PeerMaxConcurrentTurns, cfg.PeerDailyRequestCap)
	for _, o := range opts {
		o(s)
	}
	if s.delivery == nil {
		return nil, errors.New("conversation: durable delivery is required")
	}
	return s, nil
}

// SetPolicy replaces the lifetimes and per-peer quota knobs. In-flight turns
// keep the reservation they already hold; the next acquire uses the new limits.
func (s *Service) SetPolicy(idle, clarification, turn time.Duration, maxBody int, qps float64, burst, maxConcurrent, dailyCap int) {
	s.polMu.Lock()
	s.idleTTL = idle
	s.clarificationTimeout = clarification
	s.turnTimeout = turn
	s.maxBodyBytes = maxBody
	s.polMu.Unlock()
	if q, ok := s.limiter.(*QuotaLimiter); ok {
		q.SetLimits(qps, burst, maxConcurrent, dailyCap)
	}
}

func (s *Service) idleWindow() time.Duration {
	s.polMu.RLock()
	defer s.polMu.RUnlock()
	return s.idleTTL
}

func (s *Service) clarificationWindow() time.Duration {
	s.polMu.RLock()
	defer s.polMu.RUnlock()
	return s.clarificationTimeout
}

func (s *Service) turnLimit() time.Duration {
	s.polMu.RLock()
	defer s.polMu.RUnlock()
	return s.turnTimeout
}

func (s *Service) maxBody() int {
	s.polMu.RLock()
	defer s.polMu.RUnlock()
	return s.maxBodyBytes
}

// notifyOwner wakes any owner-side WSS subscriber for the given conversation.
func (s *Service) notifyOwner(conversationID string) {
	if s.notifier != nil {
		s.notifier.Notify(conversationID)
	}
}

// enqueueOutbound submits a stored owner message for durable delivery.
func (s *Service) enqueueOutbound(ctx context.Context, msg domain.Message, targetPeerID string) error {
	if s.delivery == nil {
		return errors.New("durable delivery is unavailable")
	}
	if _, err := s.delivery.Enqueue(ctx, msg, targetPeerID); err != nil {
		return fmt.Errorf("enqueue delivery: %w", err)
	}
	return nil
}

// textBody is stored and relayed without interpreting peer reasoning.
type textBody struct {
	Text        string                     `json:"text"`
	Attachments []protocolv1.AttachmentRef `json:"attachments,omitempty"`
	// ToAgent names the agent on the receiving peer that should answer. It is
	// set only on peer-link conversations that name one; a peer that does not
	// know the field ignores it and answers with its default agent.
	ToAgent string `json:"toAgent,omitempty"`
}

func mustBody(text string) json.RawMessage {
	b, _ := json.Marshal(textBody{Text: text})
	return b
}

// mustBodyWithAttachments encodes owner QUESTION payloads; nil remains text-only.
func mustBodyWithAttachments(text string, attachments []protocolv1.AttachmentRef) json.RawMessage {
	return mustBodyForAgent(text, attachments, "")
}

// mustBodyForAgent is mustBodyWithAttachments that also names the agent that
// should answer ("" names none).
func mustBodyForAgent(text string, attachments []protocolv1.AttachmentRef, toAgent string) json.RawMessage {
	b, _ := json.Marshal(textBody{Text: text, Attachments: attachments, ToAgent: toAgent})
	return b
}

// linkTargetAgent is the agent a peer-link conversation addresses on the other
// peer, or "" for an ordinary conversation, a link without agents or a store
// without links.
func (s *Service) linkTargetAgent(ctx context.Context, ownerID, conversationID string) string {
	links, ok := s.store.(domain.LinkRepo)
	if !ok {
		return ""
	}
	lc, err := links.GetLinkConversation(ctx, ownerID, conversationID)
	if err != nil {
		return ""
	}
	return lc.ToAgent
}

// decodeTextBody rejects unknown/trailing JSON and invalid attachment refs.
func decodeTextBody(raw json.RawMessage) (textBody, error) {
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	var body textBody
	if err := dec.Decode(&body); err != nil {
		return textBody{}, err
	}
	if err := dec.Decode(new(struct{})); !errors.Is(err, io.EOF) {
		return textBody{}, errors.New("trailing JSON value")
	}
	if err := protocolv1.ValidateAttachmentRefs(body.Attachments); err != nil {
		return textBody{}, fmt.Errorf("invalid attachments: %w", err)
	}
	return body, nil
}

// checkBody validates text before persistence; a non-positive cap disables size checks.
func (s *Service) checkBody(text string) error {
	if !utf8.ValidString(text) || strings.TrimSpace(text) == "" {
		return fmt.Errorf("message body is empty or invalid: %w", domain.ErrValidation)
	}
	if s.maxBody() > 0 && len(text) > s.maxBody() {
		return fmt.Errorf("message body %d bytes exceeds max %d: %w", len(text), s.maxBody(), domain.ErrValidation)
	}
	return nil
}

// checkPeerOwnsAttachments validates server-side ownership of referenced blobs.
func (s *Service) checkPeerOwnsAttachments(ctx context.Context, peerID, conversationID string, attachments []protocolv1.AttachmentRef) error {
	for i, a := range attachments {
		if a.ID == "" {
			continue
		}
		att, err := s.store.Attachments().GetAttachment(ctx, a.ID)
		if err != nil {
			return fmt.Errorf("attachment[%d]: %w", i, domain.ErrValidation)
		}
		if att.PeerID != peerID || att.ConversationID != conversationID {
			return fmt.Errorf("attachment[%d]: not owned by this peer/conversation: %w", i, domain.ErrValidation)
		}
	}
	return nil
}

// OpenConversation creates an owner-only turn after ownership, state, and quota checks.
func (s *Service) OpenConversation(ctx context.Context, ownerID, peerID, firstQuestion string, attachments []protocolv1.AttachmentRef) (domain.Conversation, domain.Turn, error) {
	return s.openConversation(ctx, ownerID, peerID, firstQuestion, attachments, nil)
}

// OpenLinkedConversation is OpenConversation for a peer link. The conversation
// and the link stamp commit together, and nothing is queued for delivery unless
// both are stored. A failed stamp leaves no conversation behind.
func (s *Service) OpenLinkedConversation(ctx context.Context, ownerID, peerID, firstQuestion string, attachments []protocolv1.AttachmentRef, stamp domain.LinkConversation) (domain.Conversation, domain.Turn, error) {
	if stamp.LinkID == "" || stamp.FromPeerID == "" || stamp.ToPeerID == "" {
		return domain.Conversation{}, domain.Turn{}, fmt.Errorf("open conversation: link stamp: %w", domain.ErrValidation)
	}
	return s.openConversation(ctx, ownerID, peerID, firstQuestion, attachments, &stamp)
}

func (s *Service) openConversation(ctx context.Context, ownerID, peerID, firstQuestion string, attachments []protocolv1.AttachmentRef, stamp *domain.LinkConversation) (domain.Conversation, domain.Turn, error) {
	peer, err := s.store.Peers().GetPeer(ctx, peerID)
	if err != nil {
		return domain.Conversation{}, domain.Turn{}, fmt.Errorf("open conversation: %w", err)
	}
	if peer.OwnerID != ownerID {
		s.audit(ctx, ownerID, actionOpen, &peerID, decisionDeny, reasonWrongOwner, nil)
		return domain.Conversation{}, domain.Turn{}, fmt.Errorf("open conversation: peer not owned: %w", domain.ErrUnauthorized)
	}
	if peer.Status != domain.PeerActive {
		s.audit(ctx, ownerID, actionOpen, &peerID, decisionDeny, reasonPeerNotActive, map[string]any{"peerStatus": string(peer.Status)})
		return domain.Conversation{}, domain.Turn{}, fmt.Errorf("open conversation: peer status %s: %w", peer.Status, domain.ErrInvalidState)
	}

	if err := s.checkBody(firstQuestion); err != nil {
		s.audit(ctx, ownerID, actionOpen, &peerID, decisionDeny, reasonBodyTooLarge, nil)
		return domain.Conversation{}, domain.Turn{}, fmt.Errorf("open conversation: %w", err)
	}
	// Validate before quota reservation regardless of caller checks.
	if err := protocolv1.ValidateAttachmentRefs(attachments); err != nil {
		s.audit(ctx, ownerID, actionOpen, &peerID, decisionDeny, reasonInvalidAttachments, nil)
		return domain.Conversation{}, domain.Turn{}, fmt.Errorf("open conversation: invalid attachments: %w", domain.ErrValidation)
	}

	now := s.clock.Now()
	quotaID := peerID
	if stamp != nil {
		quotaID = "link:" + stamp.FromPeerID + ":" + stamp.ToPeerID
	}

	// Deny quota before persistence or downstream work. A link uses its own key
	// so one peer cannot spend the other peer's owner turn allowance.
	if err := s.limiter.Acquire(quotaID, now); err != nil {
		var qe *QuotaError
		reason := ReasonRateLimited
		if errors.As(err, &qe) {
			reason = qe.Reason
		}
		s.audit(ctx, ownerID, actionOpen, &peerID, decisionDeny, reason, nil)
		return domain.Conversation{}, domain.Turn{}, fmt.Errorf("open conversation: %w", err)
	}

	var conv domain.Conversation
	var turn domain.Turn
	var stored domain.Message
	persist := func(ctx context.Context, st domain.Store) error {
		var err error
		toAgent := ""
		if stamp != nil {
			toAgent = stamp.ToAgent
		}
		conv, turn, stored, err = s.insertOpen(ctx, st, ownerID, peerID, firstQuestion, attachments, toAgent, now)
		if err != nil || stamp == nil {
			return err
		}
		links, ok := st.(domain.LinkRepo)
		if !ok {
			return fmt.Errorf("open conversation: link store: %w", domain.ErrInvalidState)
		}
		row := *stamp
		row.ConversationID = conv.ID
		row.CreatedAt = now
		return links.PutLinkConversation(ctx, ownerID, row)
	}
	if stamp != nil {
		err = s.store.WithTx(ctx, func(ctx context.Context, tx domain.Store) error {
			return persist(ctx, tx)
		})
	} else {
		err = persist(ctx, s.store)
	}
	if err != nil {
		s.limiter.Release(quotaID, now)
		return domain.Conversation{}, domain.Turn{}, err
	}
	// Queue only after the conversation (and the link stamp, when there is one)
	// has committed, so a failed stamp never delivers a question.
	if err := s.enqueueOutbound(ctx, stored, peerID); err != nil {
		_ = s.store.Turns().UpdateTurnStatus(ctx, turn.ID, domain.TurnExpired)
		_ = s.store.Conversations().UpdateStatus(ctx, conv.ID, domain.ConversationExpired)
		s.limiter.Release(quotaID, now)
		return domain.Conversation{}, domain.Turn{}, fmt.Errorf("open conversation: %w", err)
	}

	s.setActiveTurn(conv.ID, turn.ID)
	s.bindQuota(conv.ID, quotaID)
	s.audit(ctx, ownerID, actionOpen, &conv.ID, decisionAllow, "", map[string]any{"peerId": peerID, "turnId": turn.ID})
	return conv, turn, nil
}

func (s *Service) insertOpen(ctx context.Context, st domain.Store, ownerID, peerID, firstQuestion string, attachments []protocolv1.AttachmentRef, toAgent string, now time.Time) (domain.Conversation, domain.Turn, domain.Message, error) {
	convID := domain.NewID(domain.PrefixConversation)
	conv := domain.Conversation{
		ID:              convID,
		TopicKey:        deriveTopic(firstQuestion),
		OwnerID:         ownerID,
		PeerID:          peerID,
		RemoteContextID: remoteContextID(peerID, convID),
		Status:          domain.ConversationActive,
		ExpiresAt:       now.Add(s.idleWindow()),
		LastActivityAt:  now,
		CreatedAt:       now,
	}
	conv, err := st.Conversations().CreateConversation(ctx, conv)
	if err != nil {
		return domain.Conversation{}, domain.Turn{}, domain.Message{}, fmt.Errorf("open conversation: %w", err)
	}
	turn, err := st.Turns().CreateTurn(ctx, domain.Turn{
		ID:               domain.NewID(domain.PrefixTurn),
		ConversationID:   conv.ID,
		InitiatedByOwner: true,
		Status:           domain.TurnActive,
		CreatedAt:        now,
	})
	if err != nil {
		return domain.Conversation{}, domain.Turn{}, domain.Message{}, fmt.Errorf("open conversation: %w", err)
	}
	stored, _, err := st.Messages().InsertMessageIdempotent(ctx, domain.Message{
		ID:             domain.NewID(domain.PrefixMessage),
		ConversationID: conv.ID,
		TurnID:         turn.ID,
		Kind:           string(protocolv1.KindQuestion),
		BodyJSON:       mustBodyForAgent(firstQuestion, attachments, toAgent),
		IdempotencyKey: "q:" + turn.ID,
		CreatedAt:      now,
	})
	if err != nil {
		return domain.Conversation{}, domain.Turn{}, domain.Message{}, fmt.Errorf("open conversation: %w", err)
	}
	return conv, turn, stored, nil
}

// AskFollowUp creates a quota-checked owner turn in an active conversation.
func (s *Service) AskFollowUp(ctx context.Context, ownerID, conversationID, question string, attachments []protocolv1.AttachmentRef) (domain.Turn, error) {
	conv, err := s.ownerConversation(ctx, ownerID, conversationID, actionFollowUp)
	if err != nil {
		return domain.Turn{}, err
	}
	if err := s.requireUsablePeer(ctx, conv.PeerID, ownerID, actionFollowUp, conversationID); err != nil {
		return domain.Turn{}, err
	}
	if conv.Status != domain.ConversationActive {
		s.audit(ctx, ownerID, actionFollowUp, &conversationID, decisionDeny, statusReason(conv.Status), nil)
		return domain.Turn{}, fmt.Errorf("follow-up: conversation %s: %w", conv.Status, domain.ErrInvalidState)
	}
	// Reserve the single in-flight slot atomically to keep correlation unambiguous.
	if !s.tryAcquireActiveTurn(conv.ID) {
		s.audit(ctx, ownerID, actionFollowUp, &conversationID, decisionDeny, reasonTurnInFlight, nil)
		return domain.Turn{}, fmt.Errorf("follow-up: an owner turn is already in flight: %w", domain.ErrInvalidState)
	}
	if err := s.checkBody(question); err != nil {
		s.releaseActiveTurnOnly(conv.ID)
		s.audit(ctx, ownerID, actionFollowUp, &conversationID, decisionDeny, reasonBodyTooLarge, nil)
		return domain.Turn{}, fmt.Errorf("follow-up: %w", err)
	}
	// Reject malformed refs before converting the turn reservation to quota.
	if err := protocolv1.ValidateAttachmentRefs(attachments); err != nil {
		s.releaseActiveTurnOnly(conv.ID)
		s.audit(ctx, ownerID, actionFollowUp, &conversationID, decisionDeny, reasonInvalidAttachments, nil)
		return domain.Turn{}, fmt.Errorf("follow-up: invalid attachments: %w", domain.ErrValidation)
	}

	now := s.clock.Now()
	quotaID := s.linkQuotaKey(ctx, ownerID, conversationID, conv.PeerID)
	if err := s.limiter.Acquire(quotaID, now); err != nil {
		s.releaseActiveTurnOnly(conv.ID)
		var qe *QuotaError
		reason := ReasonRateLimited
		if errors.As(err, &qe) {
			reason = qe.Reason
		}
		s.audit(ctx, ownerID, actionFollowUp, &conversationID, decisionDeny, reason, nil)
		return domain.Turn{}, fmt.Errorf("follow-up: %w", err)
	}

	turn, err := s.store.Turns().CreateTurn(ctx, domain.Turn{
		ID:               domain.NewID(domain.PrefixTurn),
		ConversationID:   conv.ID,
		InitiatedByOwner: true,
		Status:           domain.TurnActive,
		CreatedAt:        now,
	})
	if err != nil {
		s.limiter.Release(quotaID, now)
		s.releaseActiveTurnOnly(conv.ID)
		return domain.Turn{}, fmt.Errorf("follow-up: %w", err)
	}
	stored, _, err := s.store.Messages().InsertMessageIdempotent(ctx, domain.Message{
		ID:             domain.NewID(domain.PrefixMessage),
		ConversationID: conv.ID,
		TurnID:         turn.ID,
		Kind:           string(protocolv1.KindQuestion),
		BodyJSON:       mustBodyForAgent(question, attachments, s.linkTargetAgent(ctx, ownerID, conv.ID)),
		IdempotencyKey: "q:" + turn.ID,
		CreatedAt:      now,
	})
	if err != nil {
		s.limiter.Release(quotaID, now)
		s.releaseActiveTurnOnly(conv.ID)
		return domain.Turn{}, fmt.Errorf("follow-up: %w", err)
	}
	// Failed delivery releases both turn and peer quota reservations.
	if err := s.enqueueOutbound(ctx, stored, conv.PeerID); err != nil {
		_ = s.store.Turns().UpdateTurnStatus(ctx, turn.ID, domain.TurnExpired)
		s.limiter.Release(quotaID, now)
		s.releaseActiveTurnOnly(conv.ID)
		return domain.Turn{}, fmt.Errorf("follow-up: %w", err)
	}

	_ = s.store.Conversations().TouchActivity(ctx, conv.ID, now, now.Add(s.idleWindow()))
	s.setActiveTurn(conv.ID, turn.ID)
	s.bindQuota(conv.ID, quotaID)
	s.audit(ctx, ownerID, actionFollowUp, &conv.ID, decisionAllow, "", map[string]any{"turnId": turn.ID})
	return turn, nil
}

// RecordPeerAnswer stores an untrusted peer answer after turn and attachment ownership checks.
func (s *Service) RecordPeerAnswer(ctx context.Context, peerID, conversationID, turnID, answer string, attachments []protocolv1.AttachmentRef) (domain.Message, error) {
	conv, err := s.peerConversation(ctx, peerID, conversationID, actionPeerAnswer)
	if err != nil {
		return domain.Message{}, err
	}
	if conv.Status != domain.ConversationActive {
		s.audit(ctx, peerID, actionPeerAnswer, &conversationID, decisionDeny, statusReason(conv.Status), nil)
		return domain.Message{}, fmt.Errorf("answer: conversation %s: %w", conv.Status, domain.ErrInvalidState)
	}
	turn, err := s.activeTurnFor(ctx, conv.ID, turnID, peerID, actionPeerAnswer)
	if err != nil {
		return domain.Message{}, err
	}
	if err := s.checkBody(answer); err != nil {
		s.audit(ctx, peerID, actionPeerAnswer, &conversationID, decisionDeny, reasonBodyTooLarge, nil)
		return domain.Message{}, fmt.Errorf("answer: %w", err)
	}
	if err := s.checkPeerOwnsAttachments(ctx, peerID, conv.ID, attachments); err != nil {
		s.audit(ctx, peerID, actionPeerAnswer, &conversationID, decisionDeny, reasonInvalidAttachments, nil)
		return domain.Message{}, fmt.Errorf("answer: %w", err)
	}

	now := s.clock.Now()
	stored, inserted, err := s.store.Messages().InsertMessageIdempotent(ctx, domain.Message{
		ID:             domain.NewID(domain.PrefixMessage),
		ConversationID: conv.ID,
		TurnID:         turn.ID,
		Kind:           string(protocolv1.KindAnswer),
		BodyJSON:       mustBodyWithAttachments(answer, attachments),
		IdempotencyKey: "a:" + turn.ID,
		CreatedAt:      now,
	})
	if err != nil {
		return domain.Message{}, fmt.Errorf("answer: %w", err)
	}
	if !inserted {
		// Do not transition or release quota twice on retries.
		s.audit(ctx, peerID, actionPeerAnswer, &conv.ID, decisionAllow, reasonIdempotent, map[string]any{"turnId": turn.ID})
		return stored, nil
	}

	_ = s.store.Turns().UpdateTurnStatus(ctx, turn.ID, domain.TurnCompleted)
	_ = s.store.Conversations().TouchActivity(ctx, conv.ID, now, now.Add(s.idleWindow()))
	s.releaseTurn(conv.ID, conv.PeerID, now)
	s.notifyOwner(conv.ID)
	s.audit(ctx, peerID, actionPeerAnswer, &conv.ID, decisionAllow, "", map[string]any{"turnId": turn.ID})
	return stored, nil
}

// RequestClarification records a peer request and enters WAITING_CLARIFICATION.
// requestID deduplicates retries without merging distinct requests in one turn.
func (s *Service) RequestClarification(ctx context.Context, peerID, conversationID, turnID, requestID, question string) (domain.Message, error) {
	conv, err := s.peerConversation(ctx, peerID, conversationID, actionClarifyReq)
	if err != nil {
		return domain.Message{}, err
	}
	if conv.Status != domain.ConversationActive {
		s.audit(ctx, peerID, actionClarifyReq, &conversationID, decisionDeny, statusReason(conv.Status), nil)
		return domain.Message{}, fmt.Errorf("clarification: conversation %s: %w", conv.Status, domain.ErrInvalidState)
	}
	turn, err := s.activeTurnFor(ctx, conv.ID, turnID, peerID, actionClarifyReq)
	if err != nil {
		return domain.Message{}, err
	}
	if err := s.checkBody(question); err != nil {
		s.audit(ctx, peerID, actionClarifyReq, &conversationID, decisionDeny, reasonBodyTooLarge, nil)
		return domain.Message{}, fmt.Errorf("clarification: %w", err)
	}

	now := s.clock.Now()
	stored, inserted, err := s.store.Messages().InsertMessageIdempotent(ctx, domain.Message{
		ID:             domain.NewID(domain.PrefixMessage),
		ConversationID: conv.ID,
		TurnID:         turn.ID,
		Kind:           string(protocolv1.KindClarificationRequest),
		BodyJSON:       mustBody(question),
		IdempotencyKey: clarificationKey("clrq:", turn.ID, requestID),
		CreatedAt:      now,
	})
	if err != nil {
		return domain.Message{}, fmt.Errorf("clarification: %w", err)
	}
	if !inserted {
		// A retry must not repeat a possibly stale FSM transition.
		s.audit(ctx, peerID, actionClarifyReq, &conv.ID, decisionAllow, reasonIdempotent, map[string]any{"turnId": turn.ID, "clarificationId": stored.ID})
		return stored, nil
	}

	_ = s.store.Turns().UpdateTurnStatus(ctx, turn.ID, domain.TurnWaitingClarification)
	transitioned, err := s.store.Conversations().UpdateStatusAndActivity(ctx, conv.ID, domain.ConversationActive, domain.ConversationWaitingClarification, now, now.Add(s.clarificationWindow()))
	if err != nil {
		return domain.Message{}, fmt.Errorf("clarification: %w", err)
	}
	if !transitioned {
		return domain.Message{}, fmt.Errorf("clarification: conversation changed concurrently: %w", domain.ErrInvalidState)
	}
	s.notifyOwner(conv.ID)
	s.audit(ctx, peerID, actionClarifyReq, &conv.ID, decisionAllow, "", map[string]any{"turnId": turn.ID, "clarificationId": stored.ID})
	return stored, nil
}

// AnswerClarification binds an owner response to one pending clarification.
// requestID deduplicates retries without merging distinct responses.
func (s *Service) AnswerClarification(ctx context.Context, ownerID, conversationID, clarificationMessageID, requestID, answer string) (domain.Message, error) {
	conv, err := s.ownerConversation(ctx, ownerID, conversationID, actionClarifyResp)
	if err != nil {
		return domain.Message{}, err
	}
	if err := s.requireUsablePeer(ctx, conv.PeerID, ownerID, actionClarifyResp, conversationID); err != nil {
		return domain.Message{}, err
	}
	if conv.Status != domain.ConversationWaitingClarification {
		s.audit(ctx, ownerID, actionClarifyResp, &conversationID, decisionDeny, reasonNotWaiting, nil)
		return domain.Message{}, fmt.Errorf("clarification response: conversation %s: %w", conv.Status, domain.ErrInvalidState)
	}

	// Require the exact clarification to prevent cross-conversation mixing.
	clar, err := s.store.Messages().GetMessage(ctx, clarificationMessageID)
	if err != nil || clar.ConversationID != conv.ID || clar.Kind != string(protocolv1.KindClarificationRequest) {
		s.audit(ctx, ownerID, actionClarifyResp, &conversationID, decisionDeny, reasonBadReplyTo, map[string]any{"replyTo": clarificationMessageID})
		return domain.Message{}, fmt.Errorf("clarification response: reply-to %s: %w", clarificationMessageID, domain.ErrValidation)
	}
	// A stale clarification must not resume a different turn.
	clarTurn, err := s.store.Turns().GetTurn(ctx, clar.TurnID)
	if err != nil || clarTurn.Status != domain.TurnWaitingClarification {
		s.audit(ctx, ownerID, actionClarifyResp, &conversationID, decisionDeny, reasonStaleClarify, map[string]any{"replyTo": clarificationMessageID, "turnId": clar.TurnID})
		return domain.Message{}, fmt.Errorf("clarification response: clarification turn %s not awaiting: %w", clar.TurnID, domain.ErrValidation)
	}
	if err := s.checkBody(answer); err != nil {
		s.audit(ctx, ownerID, actionClarifyResp, &conversationID, decisionDeny, reasonBodyTooLarge, nil)
		return domain.Message{}, fmt.Errorf("clarification response: %w", err)
	}

	now := s.clock.Now()
	parent := clarificationMessageID
	stored, _, err := s.store.Messages().InsertMessageIdempotent(ctx, domain.Message{
		ID:              domain.NewID(domain.PrefixMessage),
		ConversationID:  conv.ID,
		TurnID:          clar.TurnID,
		ParentMessageID: &parent,
		Kind:            string(protocolv1.KindClarificationResponse),
		BodyJSON:        mustBodyForAgent(answer, nil, s.linkTargetAgent(ctx, ownerID, conv.ID)),
		IdempotencyKey:  clarificationKey("clrs:", clarificationMessageID, requestID),
		CreatedAt:       now,
	})
	if err != nil {
		return domain.Message{}, fmt.Errorf("clarification response: %w", err)
	}
	// Resume the FSM only after durable delivery accepts the response.
	if err := s.enqueueOutbound(ctx, stored, conv.PeerID); err != nil {
		return domain.Message{}, fmt.Errorf("clarification response: %w", err)
	}

	_ = s.store.Turns().UpdateTurnStatus(ctx, clar.TurnID, domain.TurnActive)
	transitioned, err := s.store.Conversations().UpdateStatusAndActivity(ctx, conv.ID, domain.ConversationWaitingClarification, domain.ConversationActive, now, now.Add(s.idleWindow()))
	if err != nil {
		return domain.Message{}, fmt.Errorf("clarification response: %w", err)
	}
	if !transitioned {
		return domain.Message{}, fmt.Errorf("clarification response: conversation changed concurrently: %w", domain.ErrInvalidState)
	}
	s.audit(ctx, ownerID, actionClarifyResp, &conv.ID, decisionAllow, "", map[string]any{"replyTo": clarificationMessageID, "turnId": clar.TurnID})
	return stored, nil
}

// CloseConversation idempotently closes an owner's conversation.
func (s *Service) CloseConversation(ctx context.Context, ownerID, conversationID string) error {
	conv, err := s.ownerConversation(ctx, ownerID, conversationID, actionClose)
	if err != nil {
		return err
	}
	if conv.Status == domain.ConversationClosed || conv.Status == domain.ConversationExpired {
		return nil
	}
	now := s.clock.Now()
	if err := s.store.Conversations().UpdateStatus(ctx, conv.ID, domain.ConversationClosed); err != nil {
		return fmt.Errorf("close: %w", err)
	}
	s.terminateActiveTurn(ctx, conv.ID, conv.PeerID, domain.TurnCompleted, now)
	s.audit(ctx, ownerID, actionClose, &conv.ID, decisionAllow, "", nil)
	return nil
}

// ExpireIdle expires elapsed idle/clarification deadlines and releases quotas.
func (s *Service) ExpireIdle(ctx context.Context) (int, error) {
	now := s.clock.Now()
	// expires_at keeps this bounded query ordered without stale rows pinning it.
	candidates, err := s.store.Conversations().ListExpired(ctx, now, 100)
	if err != nil {
		return 0, fmt.Errorf("expire sweep: %w", err)
	}
	expired := 0
	for _, c := range candidates {
		ttl := s.idleWindow()
		if c.Status == domain.ConversationWaitingClarification {
			ttl = s.clarificationWindow()
		}
		cutoff := now.Add(-ttl)
		didExpire, err := s.store.Conversations().ExpireIfIdle(ctx, c.ID, c.Status, cutoff)
		if err != nil {
			return expired, fmt.Errorf("expire sweep: %w", err)
		}
		if !didExpire {
			// Either a concurrent change won, or a longer policy window now
			// applies to a row stamped under a shorter one. Push its deadline
			// out so it stops heading the ordered candidate query.
			if derr := s.store.Conversations().DeferExpiry(ctx, c.ID, c.Status, c.LastActivityAt.Add(ttl)); derr != nil && !errors.Is(derr, domain.ErrNotFound) {
				return expired, fmt.Errorf("expire sweep: %w", derr)
			}
			continue
		}
		s.terminateActiveTurn(ctx, c.ID, c.PeerID, domain.TurnExpired, now)
		s.audit(ctx, c.OwnerID, actionExpire, &c.ID, decisionAllow, string(c.Status), map[string]any{"peerId": c.PeerID})
		expired++
	}
	failedTurns, err := s.failStaleTurns(ctx, now)
	if err != nil {
		return expired, fmt.Errorf("expire sweep: %w", err)
	}
	return expired + failedTurns, nil
}

// failStaleTurns fails owner turns that have sat ACTIVE longer than
// turnTimeout and inserts a synthetic ANSWER so the owner side has something
// concrete to show instead of permanent silence.
//
// This is deliberately much shorter than idleTTL/ConversationIdleTTL above: a
// peer that never replies (dead process, crashed mid-dispatch, a Hub restart
// that lost the in-memory reservation) must not keep occupying one of its
// own concurrent-turn quota slots for up to 24h, starving every other
// question to that same peer in the meantime.
func (s *Service) failStaleTurns(ctx context.Context, now time.Time) (int, error) {
	if s.turnLimit() <= 0 {
		return 0, nil
	}
	stale, err := s.store.Turns().ListStaleActive(ctx, now.Add(-s.turnLimit()), 100)
	if err != nil {
		return 0, fmt.Errorf("turn timeout sweep: %w", err)
	}
	failed := 0
	for _, t := range stale {
		conv, err := s.store.Conversations().GetConversation(ctx, t.ConversationID)
		if err != nil {
			continue // conversation gone or unreadable; nothing sane to do
		}
		_, inserted, err := s.store.Messages().InsertMessageIdempotent(ctx, domain.Message{
			ID:             domain.NewID(domain.PrefixMessage),
			ConversationID: conv.ID,
			TurnID:         t.ID,
			Kind:           string(protocolv1.KindAnswer),
			BodyJSON:       mustBody("No answer was received from the peer before the turn timed out."),
			IdempotencyKey: "a:" + t.ID,
			CreatedAt:      now,
		})
		if err != nil {
			continue
		}
		if !inserted {
			continue // a real answer (or a prior sweep pass) already claimed this slot
		}
		_ = s.store.Conversations().TouchActivity(ctx, conv.ID, now, now.Add(s.idleWindow()))
		s.terminateActiveTurn(ctx, conv.ID, conv.PeerID, domain.TurnFailed, now)
		s.notifyOwner(conv.ID)
		s.audit(ctx, conv.OwnerID, actionTurnTimeout, &conv.ID, decisionAllow, reasonTurnTimedOut, map[string]any{"turnId": t.ID, "peerId": conv.PeerID})
		failed++
	}
	return failed, nil
}

// AuthorizePeerMessage denies and audits peer-originated owner-only kinds.
func (s *Service) AuthorizePeerMessage(ctx context.Context, peerID string, kind protocolv1.MessageKind) error {
	if protocolv1.AllowedFromPeer(kind) {
		return nil
	}
	reason := reasonForbiddenKind
	_ = protocolv1.ExplicitlyRejectedFromPeer(kind) // recognised-forbidden vs unknown; both denied
	s.audit(ctx, peerID, actionPeerKindDeny, nil, decisionDeny, reason, map[string]any{"kind": string(kind)})
	return fmt.Errorf("peer %s may not send %s: %w", peerID, kind, domain.ErrUnauthorized)
}

// ownerConversation enforces ownership without leaking conversation data.
func (s *Service) ownerConversation(ctx context.Context, ownerID, conversationID, action string) (domain.Conversation, error) {
	conv, err := s.store.Conversations().GetConversation(ctx, conversationID)
	if err != nil {
		return domain.Conversation{}, fmt.Errorf("%s: %w", action, err)
	}
	if conv.OwnerID != ownerID {
		s.audit(ctx, ownerID, action, &conversationID, decisionDeny, reasonWrongOwner, nil)
		return domain.Conversation{}, fmt.Errorf("%s: %w", action, domain.ErrUnauthorized)
	}
	return conv, nil
}

// ListMessages returns an owner's conversation messages oldest first.
func (s *Service) ListMessages(ctx context.Context, ownerID, conversationID string) ([]domain.Message, domain.Conversation, error) {
	conv, err := s.ownerConversation(ctx, ownerID, conversationID, actionMessagesListed)
	if err != nil {
		return nil, domain.Conversation{}, err
	}
	msgs, err := s.store.Messages().ListByConversation(ctx, conversationID)
	if err != nil {
		return nil, domain.Conversation{}, fmt.Errorf("%s: %w", actionMessagesListed, err)
	}
	return msgs, conv, nil
}

// requireUsablePeer rejects a missing, revoked, or otherwise inactive peer.
// The stored public key is not a credential the caller can revive.
func (s *Service) requireUsablePeer(ctx context.Context, peerID, actor, action, conversationID string) error {
	peer, err := s.store.Peers().GetPeer(ctx, peerID)
	if err != nil || peer.Status != domain.PeerActive {
		status := ""
		if err == nil {
			status = string(peer.Status)
		}
		s.audit(ctx, actor, action, &conversationID, decisionDeny, reasonPeerNotActive, map[string]any{"peerStatus": status})
		return fmt.Errorf("%s: peer not usable: %w", action, domain.ErrUnauthorized)
	}
	return nil
}

// peerConversation enforces active-peer isolation without existence disclosure.
func (s *Service) peerConversation(ctx context.Context, peerID, conversationID, action string) (domain.Conversation, error) {
	conv, err := s.store.Conversations().GetConversation(ctx, conversationID)
	if err != nil || conv.PeerID != peerID {
		// Missing and foreign conversations remain indistinguishable.
		s.audit(ctx, peerID, action, &conversationID, decisionDeny, reasonWrongPeer, nil)
		return domain.Conversation{}, fmt.Errorf("%s: %w", action, domain.ErrUnauthorized)
	}
	peer, err := s.store.Peers().GetPeer(ctx, peerID)
	if err != nil {
		return domain.Conversation{}, fmt.Errorf("%s: %w", action, err)
	}
	if peer.Status != domain.PeerActive {
		s.audit(ctx, peerID, action, &conversationID, decisionDeny, reasonPeerNotActive, map[string]any{"peerStatus": string(peer.Status)})
		return domain.Conversation{}, fmt.Errorf("%s: peer status %s: %w", action, peer.Status, domain.ErrUnauthorized)
	}
	return conv, nil
}

// activeTurnFor accepts only an in-flight turn in the requested conversation.
func (s *Service) activeTurnFor(ctx context.Context, conversationID, turnID, actorID, action string) (domain.Turn, error) {
	turn, err := s.store.Turns().GetTurn(ctx, turnID)
	if err != nil || turn.ConversationID != conversationID {
		s.audit(ctx, actorID, action, &conversationID, decisionDeny, reasonNoActiveTurn, map[string]any{"turnId": turnID})
		return domain.Turn{}, fmt.Errorf("%s: turn %s: %w", action, turnID, domain.ErrInvalidState)
	}
	if turn.Status != domain.TurnActive {
		s.audit(ctx, actorID, action, &conversationID, decisionDeny, reasonNoActiveTurn, map[string]any{"turnId": turnID, "turnStatus": string(turn.Status)})
		return domain.Turn{}, fmt.Errorf("%s: turn %s status %s: %w", action, turnID, turn.Status, domain.ErrInvalidState)
	}
	return turn, nil
}

// remoteContextID is stable for follow-ups and unique to peer/conversation.
func remoteContextID(peerID, conversationID string) string {
	sum := sha256.Sum256([]byte(peerID + "|" + conversationID))
	return "ctx_" + hex.EncodeToString(sum[:16]) // 4 + 32 = 36 chars
}

func statusReason(st domain.ConversationStatus) string {
	switch st {
	case domain.ConversationClosed:
		return reasonClosed
	case domain.ConversationExpired:
		return reasonExpired
	case domain.ConversationWaitingClarification:
		return reasonNotActive
	default:
		return reasonNotActive
	}
}

func (s *Service) linkQuotaKey(ctx context.Context, ownerID, conversationID, peerID string) string {
	links, ok := s.store.(domain.LinkRepo)
	if !ok {
		return peerID
	}
	lc, err := links.GetLinkConversation(ctx, ownerID, conversationID)
	if err != nil || lc.FromPeerID == "" {
		return peerID
	}
	return "link:" + lc.FromPeerID + ":" + lc.ToPeerID
}

func (s *Service) bindQuota(conversationID, key string) {
	if key == "" {
		return
	}
	s.mu.Lock()
	if s.quotaKeys == nil {
		s.quotaKeys = map[string]string{}
	}
	s.quotaKeys[conversationID] = key
	s.mu.Unlock()
}

func (s *Service) takeQuota(conversationID, fallback string) string {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.quotaKeys == nil {
		return fallback
	}
	key, ok := s.quotaKeys[conversationID]
	if !ok || key == "" {
		return fallback
	}
	delete(s.quotaKeys, conversationID)
	return key
}

func (s *Service) setActiveTurn(conversationID, turnID string) {
	s.mu.Lock()
	s.activeTurns[conversationID] = turnID
	s.mu.Unlock()
}

// tryAcquireActiveTurn atomically reserves the conversation's in-flight slot.
func (s *Service) tryAcquireActiveTurn(conversationID string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.activeTurns[conversationID]; ok {
		return false
	}
	s.activeTurns[conversationID] = ""
	return true
}

// releaseActiveTurnOnly clears a turn reservation before peer quota acquisition.
func (s *Service) releaseActiveTurnOnly(conversationID string) {
	s.mu.Lock()
	delete(s.activeTurns, conversationID)
	s.mu.Unlock()
}

// clarificationKey binds retry identity to its turn or parent clarification.
func clarificationKey(prefix, correlator, requestID string) string {
	disc := requestID
	if disc == "" {
		disc = domain.NewID(domain.PrefixMessage)
	}
	return prefix + correlator + ":" + disc
}

// releaseTurn clears the in-flight turn and returns peer quota.
func (s *Service) releaseTurn(conversationID, peerID string, now time.Time) {
	s.mu.Lock()
	_, had := s.activeTurns[conversationID]
	delete(s.activeTurns, conversationID)
	s.mu.Unlock()
	if had {
		s.limiter.Release(s.takeQuota(conversationID, peerID), now)
	}
}

// terminateActiveTurn updates the turn and releases peer quota.
//
// The DB write happens unconditionally, even when the in-memory reservation
// is already gone (e.g. a Hub process restart clears activeTurns). Gating the
// write on "had" would leave the turn ACTIVE forever after any restart that
// raced an in-flight turn — permanently stuck with no answer possible, and
// silently re-consuming the peer's concurrent-turn quota slot in the new
// in-memory map on top of that. Only the quota release itself stays gated on
// "had": a restart already dropped that reservation, so there is nothing left
// to release in the fresh map.
func (s *Service) terminateActiveTurn(ctx context.Context, conversationID, peerID string, status domain.TurnStatus, now time.Time) {
	s.mu.Lock()
	_, had := s.activeTurns[conversationID]
	delete(s.activeTurns, conversationID)
	s.mu.Unlock()
	_ = s.store.Turns().UpdateActiveTurnStatusByConversation(ctx, conversationID, status)
	if had {
		s.limiter.Release(s.takeQuota(conversationID, peerID), now)
	}
}

// audit records only identifiers and reason codes, never message or secret data.
func (s *Service) audit(ctx context.Context, actorID, action string, target *string, decision, reason string, extra map[string]any) {
	meta := map[string]any{}
	if reason != "" {
		meta["reason"] = reason
	}
	for k, v := range extra {
		meta[k] = v
	}
	b, _ := json.Marshal(meta)
	_ = s.store.Audit().Append(ctx, domain.AuditEvent{
		ID:         domain.NewID(domain.PrefixAudit),
		ActorID:    actorID,
		Action:     action,
		TargetID:   target,
		Decision:   decision,
		Metadata:   b,
		HappenedAt: s.clock.Now(),
	})
}

// maxTopicRunes caps the topic derived from a first question.
const maxTopicRunes = 60

// deriveTopic builds a short single-line label from the first question so the
// conversation list has something readable. Control characters collapse to
// spaces; long text is cut on a rune boundary.
func deriveTopic(question string) string {
	var b strings.Builder
	space := true
	n := 0
	for _, r := range question {
		if unicode.IsControl(r) || unicode.IsSpace(r) {
			if !space {
				b.WriteByte(' ')
				space = true
				n++
			}
		} else if unicode.Is(unicode.Cf, r) {
			continue
		} else {
			b.WriteRune(r)
			space = false
			n++
		}
		if n >= maxTopicRunes {
			break
		}
	}
	out := strings.TrimSpace(b.String())
	if utf8.RuneCountInString(question) > maxTopicRunes && out != "" {
		out += "…"
	}
	return out
}
