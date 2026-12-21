package conversation

import (
	"context"
	"encoding/json"
	"errors"
	"testing"
	"time"

	"github.com/openclaw/superlink/hub/internal/domain"
	"github.com/openclaw/superlink/hub/internal/storage/inmem"
)

// failStampStore records conversations through the in-memory store, then
// refuses the link stamp. WithTx hands this wrapper back so the refusal runs
// inside the transaction and the conversation rolls back with it.
type failStampStore struct {
	*inmem.Store
}

func (f *failStampStore) PutLinkConversation(context.Context, string, domain.LinkConversation) error {
	return errors.New("stamp failed")
}

func (f *failStampStore) WithTx(ctx context.Context, fn func(context.Context, domain.Store) error) error {
	return f.Store.WithTx(ctx, func(ctx context.Context, _ domain.Store) error {
		return fn(ctx, f)
	})
}

func TestOpenLinkedConversationRollsBackWhenTheStampFails(t *testing.T) {
	st := inmem.New()
	clk := domain.NewManualClock(time.Date(2026, 6, 1, 12, 0, 0, 0, time.UTC))
	if _, err := st.Peers().CreatePeer(context.Background(), domain.Peer{
		ID: "peerB", OwnerID: ownerID, Label: "B", Status: domain.PeerActive,
	}); err != nil {
		t.Fatal(err)
	}
	rec := &recordingEnqueuer{}
	svc, err := NewService(&failStampStore{st}, clk, baseConfig(), WithDelivery(rec))
	if err != nil {
		t.Fatal(err)
	}
	_, _, err = svc.OpenLinkedConversation(context.Background(), ownerID, "peerB", "hello", nil, domain.LinkConversation{
		LinkID: "lnk_test", FromPeerID: "peerA", ToPeerID: "peerB",
	})
	if err == nil {
		t.Fatal("stamp failure must fail the open")
	}
	convs, err := st.Conversations().ListConversationsByOwner(context.Background(), ownerID, domain.ConversationFilter{Page: domain.Page{Limit: 10}})
	if err != nil {
		t.Fatal(err)
	}
	if len(convs) != 0 {
		t.Fatalf("failed stamp left %d conversations", len(convs))
	}
	if rec.callCount() != 0 {
		t.Fatal("a question was queued even though the stamp failed")
	}
}

func TestOpenLinkedConversationStoresTheStampBeforeDelivery(t *testing.T) {
	svc, st, _ := newFixture(t, baseConfig())
	rec := &recordingEnqueuer{}
	svc.delivery = rec
	conv, _, err := svc.OpenLinkedConversation(context.Background(), ownerID, "peerB", "hello", nil, domain.LinkConversation{
		LinkID: "lnk_test", FromPeerID: "peerA", ToPeerID: "peerB",
	})
	if err != nil {
		t.Fatal(err)
	}
	got, err := st.GetLinkConversation(context.Background(), ownerID, conv.ID)
	if err != nil {
		t.Fatal(err)
	}
	if got.LinkID != "lnk_test" || got.FromPeerID != "peerA" || got.ToPeerID != "peerB" {
		t.Fatalf("stamp: %+v", got)
	}
	if rec.callCount() != 1 {
		t.Fatalf("queued %d deliveries, want 1", rec.callCount())
	}
}

// A conversation on a link that names an agent tells the receiving peer which
// agent should answer, on every owner message: the first question, follow-ups
// and clarification answers. An ordinary conversation names none.
func TestLinkedConversationNamesTheTargetAgentOnEveryMessage(t *testing.T) {
	svc, _, _ := newFixture(t, baseConfig())
	rec := &recordingEnqueuer{}
	svc.delivery = rec
	ctx := context.Background()
	agentOf := func() string {
		var body struct {
			ToAgent string `json:"toAgent"`
		}
		if err := json.Unmarshal(rec.last().msg.BodyJSON, &body); err != nil {
			t.Fatal(err)
		}
		return body.ToAgent
	}

	conv, turn, err := svc.OpenLinkedConversation(ctx, ownerID, "peerB", "hello", nil, domain.LinkConversation{
		LinkID: "lnk_test", FromPeerID: "peerA", ToPeerID: "peerB", FromAgent: "main", ToAgent: "reader",
	})
	if err != nil {
		t.Fatal(err)
	}
	if got := agentOf(); got != "reader" {
		t.Fatalf("first question names %q, want reader", got)
	}
	clar, err := svc.RequestClarification(ctx, "peerB", conv.ID, turn.ID, "req1", "which one?")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.AnswerClarification(ctx, ownerID, conv.ID, clar.ID, "resp1", "that one"); err != nil {
		t.Fatal(err)
	}
	if got := agentOf(); got != "reader" {
		t.Fatalf("clarification answer names %q, want reader", got)
	}
	if _, err := svc.RecordPeerAnswer(ctx, "peerB", conv.ID, turn.ID, "done", nil); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.AskFollowUp(ctx, ownerID, conv.ID, "and then?", nil); err != nil {
		t.Fatal(err)
	}
	if got := agentOf(); got != "reader" {
		t.Fatalf("follow-up names %q, want reader", got)
	}

	plain, _, err := svc.OpenConversation(ctx, ownerID, "peerB", "hi", nil)
	if err != nil {
		t.Fatal(err)
	}
	if got := agentOf(); got != "" {
		t.Fatalf("an ordinary conversation %s names %q, want none", plain.ID, got)
	}
}
