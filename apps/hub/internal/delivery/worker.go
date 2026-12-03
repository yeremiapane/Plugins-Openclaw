package delivery

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/openclaw/superlink/hub/internal/domain"
	"github.com/openclaw/superlink/hub/internal/metrics"

	protocol "github.com/openclaw/superlink/protocol/v1"
)

// Run retries dispatch cycles until cancellation.
func (s *Service) Run(ctx context.Context) error {
	t := time.NewTicker(s.poll)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-t.C:
			if _, err := s.RunOnce(ctx); err != nil {
				s.log.Warn("delivery dispatch cycle failed", "error", err)
			}
		}
	}
}

// RunOnce reclaims timed-out rows, claims one due batch, and dispatches it.
func (s *Service) RunOnce(ctx context.Context) (int, error) {
	if _, err := s.ReclaimStuck(ctx); err != nil {
		// Fresh dispatch may continue after a reclaim error.
		s.log.Warn("delivery reclaim cycle failed", "error", err)
	}
	now := s.clock.Now()
	claimed, err := s.store.Deliveries().ClaimDue(ctx, now, s.batch)
	if err != nil {
		return 0, err
	}
	for _, d := range claimed {
		s.dispatchOne(ctx, d)
	}
	return len(claimed), nil
}

// ReclaimStuck reschedules expired ACK waits or dead-letters exhausted rows.
func (s *Service) ReclaimStuck(ctx context.Context) (int, error) {
	now := s.clock.Now()
	reclaimed, err := s.store.Deliveries().ReclaimStuckInFlight(ctx, now, s.batch)
	if err != nil {
		return 0, err
	}
	for _, d := range reclaimed {
		// Reclaim already counted the elapsed ACK as an attempt.
		if d.AttemptCount >= s.cfgNow().DeliveryMaxAttempts {
			s.deadLetter(ctx, d, ReasonMaxAttempts)
			continue
		}
		s.setExec(d.ID, ExecReceived)
		s.auditDelivery(ctx, actionRetry, "deny", d, ReasonAckTimeout, d.AttemptCount)
		s.log.Info("delivery reclaimed after ack timeout",
			"delivery_id", d.ID, "peer_id", d.TargetPeerID, "attempt", d.AttemptCount)
	}
	return len(reclaimed), nil
}

// dispatchOne sends one claim, then awaits ACK or schedules bounded retry.
func (s *Service) dispatchOne(ctx context.Context, d domain.Delivery) {
	// Defend against quarantine racing with an already-claimed row.
	if d.Quarantined || s.IsBlocked(d.ID) {
		s.log.Warn("skipping delivery blocked pending reconciliation", "delivery_id", d.ID)
		return
	}

	msg, err := s.store.Messages().GetMessage(ctx, d.MessageID)
	if err != nil {
		if errors.Is(err, domain.ErrNotFound) {
			s.deadLetter(ctx, d, ReasonMessageNotFound)
			return
		}
		// Reschedule transient message lookup errors.
		s.scheduleRetryOrDeadLetter(ctx, d, ReasonMessageLoadError)
		return
	}

	env := buildEnvelope(msg, d, s.clock.Now())

	// Invalid envelopes are terminal and never dispatched.
	if verr := protocol.Validate(env, s.cfgNow().MaxMessageBytes); verr != nil {
		reason := ReasonInvalidEnvelope
		if errors.Is(verr, protocol.ErrNilPayloadTooLarge) {
			reason = ReasonPayloadTooLarge
		}
		s.log.Warn("delivery envelope rejected; dead-lettering",
			"delivery_id", d.ID, "peer_id", d.TargetPeerID, "reason_code", reason)
		s.deadLetter(ctx, d, reason)
		return
	}

	// Persist the ACK deadline before send so every successful send is reclaimable.
	ackDeadline := s.clock.Now().Add(s.ackWindow())
	if err := s.store.Deliveries().StampAckDeadline(ctx, d.ID, ackDeadline); err != nil {
		s.log.Error("delivery ack-deadline stamp failed; rescheduling without dispatch",
			"delivery_id", d.ID, "error", err)
		s.scheduleRetryOrDeadLetter(ctx, d, ReasonAckDeadlineStampError)
		return
	}

	metrics.DeliveryAttemptsTotal.Inc()
	if err := s.transport.SendToPeer(ctx, d.TargetPeerID, env); err != nil {
		s.scheduleRetryOrDeadLetter(ctx, d, ReasonTransportError)
		return
	}

	// MarkSent records RUNNING; the pre-stamped deadline still covers DB failure.
	if err := s.store.Deliveries().MarkSent(ctx, d.ID, ackDeadline); err != nil {
		s.log.Error("delivery mark-sent failed", "delivery_id", d.ID, "error", err)
	}
	s.setExec(d.ID, ExecRunning)
	s.auditDelivery(ctx, actionSent, "allow", d, "", d.AttemptCount+1)
}

// scheduleRetryOrDeadLetter applies bounded exponential retry.
func (s *Service) scheduleRetryOrDeadLetter(ctx context.Context, d domain.Delivery, reason string) {
	attempt := d.AttemptCount + 1 // the attempt that just failed
	if attempt >= s.cfgNow().DeliveryMaxAttempts {
		s.deadLetter(ctx, d, ReasonMaxAttempts)
		return
	}
	next := s.clock.Now().Add(s.backoff(attempt))
	if err := s.store.Deliveries().Retry(ctx, d.ID, next, reason); err != nil {
		s.log.Error("delivery retry schedule failed", "delivery_id", d.ID, "error", err)
		return
	}
	metrics.DeliveryRetriesTotal.Inc()
	s.auditDelivery(ctx, actionRetry, "deny", d, reason, attempt)
	s.log.Info("delivery rescheduled",
		"delivery_id", d.ID, "peer_id", d.TargetPeerID,
		"attempt", attempt, "reason_code", reason, "next_attempt_at", next)
}

func (s *Service) deadLetter(ctx context.Context, d domain.Delivery, reason string) {
	if err := s.store.Deliveries().DeadLetter(ctx, d.ID, reason); err != nil {
		s.log.Error("delivery dead-letter failed", "delivery_id", d.ID, "error", err)
		return
	}
	metrics.DeliveryDeadLettersTotal.WithLabelValues(reason).Inc()
	s.auditDelivery(ctx, actionDeadLetter, "deny", d, reason, d.AttemptCount+1)
	s.log.Warn("delivery dead-lettered",
		"delivery_id", d.ID, "peer_id", d.TargetPeerID, "reason_code", reason)
}

// buildEnvelope combines durable content with authoritative routing metadata.
func buildEnvelope(m domain.Message, d domain.Delivery, now time.Time) protocol.Envelope {
	env := protocol.Envelope{
		Version:        protocol.Version,
		MessageID:      m.ID,
		Type:           protocol.MessageKind(m.Kind),
		ConversationID: m.ConversationID,
		TurnID:         m.TurnID,
		TargetPeerID:   d.TargetPeerID,
		Timestamp:      now,
		Payload:        json.RawMessage(m.BodyJSON),
	}
	if m.ParentMessageID != nil {
		env.ReplyTo = *m.ParentMessageID
	}
	return env
}
