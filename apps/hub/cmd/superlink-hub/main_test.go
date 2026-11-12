package main

import (
	"context"
	"io"
	"testing"
	"time"

	"github.com/openclaw/superlink/hub/internal/config"
	"github.com/openclaw/superlink/hub/internal/conversation"
	"github.com/openclaw/superlink/hub/internal/domain"
	"github.com/openclaw/superlink/hub/internal/logging"
	"github.com/openclaw/superlink/hub/internal/storage/inmem"
)

type discardConversationDelivery struct{}

func (discardConversationDelivery) Enqueue(_ context.Context, msg domain.Message, peerID string) (domain.Delivery, error) {
	return domain.Delivery{ID: "test:" + msg.ID, MessageID: msg.ID, TargetPeerID: peerID}, nil
}

// TestRunConversationExpirySweepReclaimsQuotaSlot covers production ticker wiring.
func TestRunConversationExpirySweepReclaimsQuotaSlot(t *testing.T) {
	st := inmem.New()
	clk := domain.NewManualClock(time.Date(2026, 1, 2, 10, 0, 0, 0, time.UTC))
	ctx := context.Background()

	const ownerID = "own_sweep"
	const peerID = "peer_sweep"
	if _, err := st.Peers().CreatePeer(ctx, domain.Peer{
		ID: peerID, OwnerID: ownerID, Label: "p", Status: domain.PeerActive,
	}); err != nil {
		t.Fatalf("seed peer: %v", err)
	}

	cfg := config.Config{
		ConversationIdleTTL:    time.Minute,
		ClarificationTimeout:   time.Hour,
		MaxMessageBodyBytes:    1 << 20,
		PeerQPS:                100,
		PeerBurst:              100,
		PeerMaxConcurrentTurns: 1, // exactly one concurrent-turn slot
		PeerDailyRequestCap:    10000,
	}
	conv, err := conversation.NewService(st, clk, cfg, conversation.WithDelivery(discardConversationDelivery{}))
	if err != nil {
		t.Fatalf("new conversation service: %v", err)
	}

	// Leave the only quota slot held until expiry.
	if _, _, err := conv.OpenConversation(ctx, ownerID, peerID, "q1", nil); err != nil {
		t.Fatalf("first open: %v", err)
	}

	if _, _, err := conv.OpenConversation(ctx, ownerID, peerID, "q2", nil); err == nil {
		t.Fatalf("second open unexpectedly succeeded before idle expiry")
	}

	// Advance time and run the production sweep on a short cadence.
	clk.Advance(2 * time.Minute)
	sweepCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	log := logging.New(io.Discard, logging.Options{Level: "info", Format: "text"})
	go runConversationExpirySweep(sweepCtx, conv, 5*time.Millisecond, log)

	deadline := time.Now().Add(2 * time.Second)
	for {
		if _, _, err := conv.OpenConversation(ctx, ownerID, peerID, "q3", nil); err == nil {
			return // slot reclaimed by the ticker-driven sweep: success
		}
		if time.Now().After(deadline) {
			t.Fatalf("quota slot never reclaimed by the expiry sweep within deadline")
		}
		time.Sleep(5 * time.Millisecond)
	}
}

// TestRunConversationExpirySweepStopsOnCancel guards shutdown behavior.
func TestRunConversationExpirySweepStopsOnCancel(t *testing.T) {
	st := inmem.New()
	clk := domain.NewManualClock(time.Now())
	conv, err := conversation.NewService(st, clk, config.Config{
		ConversationIdleTTL:    time.Hour,
		ClarificationTimeout:   time.Hour,
		MaxMessageBodyBytes:    1 << 20,
		PeerQPS:                100,
		PeerBurst:              100,
		PeerMaxConcurrentTurns: 100,
		PeerDailyRequestCap:    10000,
	}, conversation.WithDelivery(discardConversationDelivery{}))
	if err != nil {
		t.Fatalf("new conversation service: %v", err)
	}
	log := logging.New(io.Discard, logging.Options{Level: "info", Format: "text"})

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		runConversationExpirySweep(ctx, conv, 2*time.Millisecond, log)
		close(done)
	}()

	time.Sleep(20 * time.Millisecond) // let a few ticks fire
	cancel()

	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("runConversationExpirySweep did not return after context cancellation")
	}
}
