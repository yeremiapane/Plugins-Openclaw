// Package delivery implements a durable, idempotent, at-least-once outbox with
// ACKs, bounded retries, dead-lettering, and explicit unknown-state quarantine.
package delivery

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math/rand"
	"sync"
	"time"

	"github.com/openclaw/superlink/hub/internal/config"
	"github.com/openclaw/superlink/hub/internal/domain"
	"github.com/openclaw/superlink/hub/internal/metrics"

	protocol "github.com/openclaw/superlink/protocol/v1"
)

// Transport dispatches a validated envelope to a connected peer.
type Transport interface {
	SendToPeer(ctx context.Context, peerID string, env protocol.Envelope) error
}

// ExecState tracks execution separately from the outbox lifecycle.
type ExecState string

const (
	// ExecReceived means queued but not observed running.
	ExecReceived ExecState = "RECEIVED"
	// ExecRunning means the envelope was handed to the peer and is in flight.
	ExecRunning ExecState = "RUNNING"
	// ExecCompleted means the peer acked durable completion of the turn.
	ExecCompleted ExecState = "COMPLETED"
	// ExecUnknown blocks automatic rerun until reconciliation.
	ExecUnknown ExecState = "UNKNOWN"
)

// Retry and reconciliation reasons contain no payload data.
const (
	ReasonTransportError        = "transport_error"
	ReasonPayloadTooLarge       = "payload_too_large"
	ReasonInvalidEnvelope       = "invalid_envelope"
	ReasonMaxAttempts           = "max_attempts_exhausted"
	ReasonMessageNotFound       = "message_not_found"
	ReasonMessageLoadError      = "message_load_error"       // transient backend error loading the message
	ReasonAckDeadlineStampError = "ack_deadline_stamp_error" // StampAckDeadline failed before send was attempted
	ReasonAckTimeout            = "ack_timeout"              // in_flight delivery reclaimed after ack deadline
	ReasonReconcileUnknown      = "reconcile_unknown"
	ReasonBodyTooLarge          = "body_too_large" // ingress body exceeded max_message_body_bytes
)

// Native execution audit actions.
const (
	actionSent       = "delivery.sent"
	actionAcked      = "delivery.acked"
	actionRetry      = "delivery.retry"
	actionDeadLetter = "delivery.dead_letter"
	actionReconcile  = "delivery.reconcile_unknown"
)

const (
	defaultClaimBatchLimit = 128
	defaultPollInterval    = time.Second
	defaultAckTimeout      = 30 * time.Second
)

// JitterFunc perturbs a backoff duration to avoid thundering-herd retries.
// It must return a non-negative duration.
type JitterFunc func(d time.Duration) time.Duration

// NoJitter returns d unchanged. Used by tests for deterministic backoff.
func NoJitter(d time.Duration) time.Duration { return d }

// EqualJitter returns thread-safe d/2 + rand[0,d/2) jitter.
func EqualJitter(r *rand.Rand) JitterFunc {
	var mu sync.Mutex
	return func(d time.Duration) time.Duration {
		if d <= 0 {
			return 0
		}
		half := d / 2
		if half <= 0 {
			return d
		}
		mu.Lock()
		extra := time.Duration(r.Int63n(int64(half)))
		mu.Unlock()
		return half + extra
	}
}

// Options configures a Service.
type Options struct {
	// Store is the durable backend (required).
	Store domain.Store
	// Transport dispatches envelopes to peers (required).
	Transport Transport
	// Clock drives all time; defaults to domain.RealClock.
	Clock domain.Clock
	// Config supplies retry/backoff/attempt limits and MaxMessageBytes.
	Config config.Config
	// Logger is the structured logger; defaults to slog.Default().
	Logger *slog.Logger
	// Jitter perturbs backoff; defaults to EqualJitter over a seeded source.
	Jitter JitterFunc
	// ClaimBatchLimit bounds claims per cycle.
	ClaimBatchLimit int
	// PollInterval is the Run() ticker cadence; defaults to defaultPollInterval.
	PollInterval time.Duration
}

// Service writes, dispatches, acknowledges, and reconciles the outbox.
type Service struct {
	store      domain.Store
	transport  Transport
	clock      domain.Clock
	cfg        config.Config
	live       *config.Slot
	log        *slog.Logger
	jitter     JitterFunc
	batch      int
	poll       time.Duration
	ackTimeout time.Duration

	mu      sync.Mutex
	exec    map[string]ExecState // deliveryID -> Hub-tracked execution state (fast-path mirror)
	blocked map[string]struct{}  // deliveryIDs quarantined pending reconciliation (fast-path mirror)
}

// New applies defaults and requires Store and Transport.
func New(opts Options) (*Service, error) {
	if opts.Store == nil {
		return nil, errors.New("delivery: Store is required")
	}
	if opts.Transport == nil {
		return nil, errors.New("delivery: Transport is required")
	}
	clock := opts.Clock
	if clock == nil {
		clock = domain.NewRealClock()
	}
	log := opts.Logger
	if log == nil {
		log = slog.Default()
	}
	jitter := opts.Jitter
	if jitter == nil {
		jitter = EqualJitter(rand.New(rand.NewSource(clock.Now().UnixNano())))
	}
	batch := opts.ClaimBatchLimit
	if batch <= 0 {
		batch = defaultClaimBatchLimit
	}
	poll := opts.PollInterval
	if poll <= 0 {
		poll = defaultPollInterval
	}
	ackTimeout := opts.Config.DeliveryAckTimeout
	if ackTimeout <= 0 {
		ackTimeout = defaultAckTimeout
	}
	return &Service{
		store:      opts.Store,
		transport:  opts.Transport,
		clock:      clock,
		cfg:        opts.Config,
		log:        log,
		jitter:     jitter,
		batch:      batch,
		poll:       poll,
		ackTimeout: ackTimeout,
		exec:       map[string]ExecState{},
		blocked:    map[string]struct{}{},
	}, nil
}

// DeliveryIDForMessage derives the stable outbox idempotency key.
func DeliveryIDForMessage(messageID string) string {
	sum := sha256.Sum256([]byte(messageID))
	return domain.PrefixDelivery + "_" + hex.EncodeToString(sum[:16])
}

// Enqueue idempotently persists the message and pending outbox row before dispatch.
func (s *Service) Enqueue(ctx context.Context, msg domain.Message, targetPeerID string) (domain.Delivery, error) {
	if msg.ID == "" {
		return domain.Delivery{}, fmt.Errorf("delivery: message id empty: %w", domain.ErrValidation)
	}
	if msg.IdempotencyKey == "" {
		return domain.Delivery{}, fmt.Errorf("delivery: idempotency key empty: %w", domain.ErrValidation)
	}
	if targetPeerID == "" {
		return domain.Delivery{}, fmt.Errorf("delivery: target peer id empty: %w", domain.ErrValidation)
	}
	// Reject rows that could only dead-letter at dispatch.
	if max := s.cfgNow().MaxMessageBodyBytes; max > 0 && len(msg.BodyJSON) > max {
		return domain.Delivery{}, fmt.Errorf("delivery: body %d bytes exceeds cap %d: %w",
			len(msg.BodyJSON), max, domain.ErrValidation)
	}

	// The canonical stored message anchors the deterministic delivery id.
	stored, _, err := s.store.Messages().InsertMessageIdempotent(ctx, msg)
	if err != nil {
		return domain.Delivery{}, fmt.Errorf("delivery: persist message: %w", err)
	}

	now := s.clock.Now()
	id := DeliveryIDForMessage(stored.ID)
	next := now
	d := domain.Delivery{
		ID:            id,
		MessageID:     stored.ID,
		TargetPeerID:  targetPeerID,
		State:         domain.DeliveryPending,
		AttemptCount:  0,
		NextAttemptAt: &next,
		CreatedAt:     now,
	}

	got, err := s.store.Deliveries().Enqueue(ctx, d)
	if err != nil {
		if errors.Is(err, domain.ErrConflict) {
			existing, gerr := s.store.Deliveries().GetDelivery(ctx, id)
			if gerr != nil {
				return domain.Delivery{}, fmt.Errorf("delivery: load existing: %w", gerr)
			}
			return existing, nil
		}
		return domain.Delivery{}, fmt.Errorf("delivery: enqueue: %w", err)
	}

	s.setExecIfAbsent(id, ExecReceived)
	return got, nil
}

// Ack idempotently completes only the authenticated peer's delivery.
func (s *Service) Ack(ctx context.Context, deliveryID, authPeerID string) (domain.Delivery, error) {
	d, err := s.store.Deliveries().GetDelivery(ctx, deliveryID)
	if err != nil {
		return domain.Delivery{}, fmt.Errorf("delivery: ack load: %w", err)
	}
	// Reject cross-peer ACKs before any state change.
	if authPeerID == "" || authPeerID != d.TargetPeerID {
		s.auditDelivery(ctx, actionAcked, "deny", d, "ack_peer_mismatch", d.AttemptCount)
		return domain.Delivery{}, fmt.Errorf("delivery: ack by peer %q for target %q: %w",
			authPeerID, d.TargetPeerID, domain.ErrUnauthorized)
	}
	switch d.State {
	case domain.DeliveryAcked:
		s.setExec(deliveryID, ExecCompleted)
		return d, nil
	case domain.DeliveryDeadLetter:
		return domain.Delivery{}, fmt.Errorf("delivery %s dead-lettered: %w", deliveryID, domain.ErrInvalidState)
	}

	now := s.clock.Now()
	if err := s.store.Deliveries().Ack(ctx, deliveryID, now); err != nil {
		return domain.Delivery{}, fmt.Errorf("delivery: ack: %w", err)
	}
	metrics.DeliveryAckedTotal.Inc()
	s.setExec(deliveryID, ExecCompleted)
	s.unblock(deliveryID)
	s.auditDelivery(ctx, actionAcked, "allow", d, "", 0)

	acked, err := s.store.Deliveries().GetDelivery(ctx, deliveryID)
	if err != nil {
		return domain.Delivery{}, fmt.Errorf("delivery: ack reload: %w", err)
	}
	return acked, nil
}

// AckByMessageID resolves the stable delivery id and delegates authorization to Ack.
func (s *Service) AckByMessageID(ctx context.Context, messageID, authPeerID string) (domain.Delivery, error) {
	return s.Ack(ctx, DeliveryIDForMessage(messageID), authPeerID)
}

// ReconcileUnknown durably quarantines an indeterminate in-flight execution.
func (s *Service) ReconcileUnknown(ctx context.Context, deliveryID, reason string) (domain.Delivery, error) {
	d, err := s.store.Deliveries().GetDelivery(ctx, deliveryID)
	if err != nil {
		return domain.Delivery{}, fmt.Errorf("delivery: reconcile load: %w", err)
	}
	// Only an in-flight execution can have an unknown outcome.
	if d.State != domain.DeliveryInFlight {
		return domain.Delivery{}, fmt.Errorf("delivery %s state %s not reconcilable: %w",
			deliveryID, d.State, domain.ErrInvalidState)
	}
	if reason == "" {
		reason = ReasonReconcileUnknown
	}
	// Durable quarantine is authoritative; memory is only a fast path.
	if qerr := s.store.Deliveries().Quarantine(ctx, deliveryID, reason); qerr != nil {
		return domain.Delivery{}, fmt.Errorf("delivery: quarantine: %w", qerr)
	}
	metrics.DeliveryQuarantinedTotal.Inc()
	s.setExec(deliveryID, ExecUnknown)
	s.block(deliveryID)
	s.auditDelivery(ctx, actionReconcile, "deny", d, reason, d.AttemptCount)
	s.log.Warn("delivery marked UNKNOWN; auto-rerun blocked pending reconciliation",
		"delivery_id", deliveryID, "peer_id", d.TargetPeerID, "reason_code", reason)
	d.Quarantined = true
	d.ExecState = string(ExecUnknown)
	return d, nil
}

// ExecState returns the tracked state, or empty when unknown locally.
func (s *Service) ExecState(deliveryID string) ExecState {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.exec[deliveryID]
}

// IsBlocked reports whether a delivery is quarantined pending reconciliation.
func (s *Service) IsBlocked(deliveryID string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	_, ok := s.blocked[deliveryID]
	return ok
}

// In-memory execution state mirrors durable quarantine as a fast path.

func (s *Service) setExec(id string, st ExecState) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.exec[id] = st
}

func (s *Service) setExecIfAbsent(id string, st ExecState) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.exec[id]; !ok {
		s.exec[id] = st
	}
}

func (s *Service) block(id string)   { s.mu.Lock(); s.blocked[id] = struct{}{}; s.mu.Unlock() }
func (s *Service) unblock(id string) { s.mu.Lock(); delete(s.blocked, id); s.mu.Unlock() }

// UseLive makes later reads of the operational limits follow the panel snapshot.
func (s *Service) UseLive(slot *config.Slot) {
	if s != nil {
		s.live = slot
	}
}

// ackWindow is the deadline used for the next send. A panel change applies
// to the following attempt; a deadline already stamped stays as it was.
func (s *Service) ackWindow() time.Duration {
	if d := s.cfgNow().DeliveryAckTimeout; d > 0 {
		return d
	}
	if s.ackTimeout > 0 {
		return s.ackTimeout
	}
	return defaultAckTimeout
}

func (s *Service) cfgNow() config.Config {
	if s.live != nil {
		return s.live.Get()
	}
	return s.cfg
}

// backoff computes capped exponential delay with jitter.
func (s *Service) backoff(attempt int) time.Duration {
	base := s.cfgNow().DeliveryRetryBaseBackoff
	max := s.cfgNow().DeliveryRetryMaxBackoff
	if base <= 0 {
		base = time.Second
	}
	if max < base {
		max = base
	}
	d := base
	for i := 1; i < attempt; i++ {
		if d >= max {
			d = max
			break
		}
		d *= 2
	}
	if d > max {
		d = max
	}
	j := s.jitter(d)
	if j < 0 {
		j = 0
	}
	return j
}

// auditDelivery records identifiers, attempts, and reason codes only.
func (s *Service) auditDelivery(ctx context.Context, action, decision string, d domain.Delivery, reason string, attempt int) {
	meta := map[string]any{
		"peerId":       d.TargetPeerID,
		"messageId":    d.MessageID,
		"attemptCount": attempt,
	}
	if reason != "" {
		meta["reasonCode"] = reason
	}
	raw, err := json.Marshal(meta)
	if err != nil {
		raw = []byte("{}")
	}
	tid := d.ID
	ev := domain.AuditEvent{
		ID:         domain.NewID(domain.PrefixAudit),
		ActorID:    "delivery",
		Action:     action,
		TargetID:   &tid,
		Decision:   decision,
		Metadata:   raw,
		HappenedAt: s.clock.Now(),
	}
	if err := s.store.Audit().Append(ctx, ev); err != nil {
		s.log.Warn("delivery audit append failed", "action", action, "delivery_id", d.ID, "error", err)
	}
}

// discardLogger returns a logger that writes nowhere (handy for callers/tests).
func discardLogger() *slog.Logger {
	return slog.New(slog.NewTextHandler(io.Discard, nil))
}
