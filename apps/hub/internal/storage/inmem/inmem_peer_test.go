package inmem

import (
	"context"
	"errors"
	"sort"
	"sync"
	"testing"
	"time"

	"github.com/openclaw/superlink/hub/internal/domain"
)

func TestCreatePeerDuplicateConflict(t *testing.T) {
	st := New()
	ctx := context.Background()
	p := domain.Peer{ID: "peer_1", OwnerID: "own_1", Status: domain.PeerActive}
	if _, err := st.Peers().CreatePeer(ctx, p); err != nil {
		t.Fatalf("first create: %v", err)
	}
	if _, err := st.Peers().CreatePeer(ctx, p); !errors.Is(err, domain.ErrConflict) {
		t.Fatalf("second create err = %v, want conflict", err)
	}
}

func TestGetPeerNotFound(t *testing.T) {
	st := New()
	if _, err := st.Peers().GetPeer(context.Background(), "peer_missing"); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("err = %v, want not found", err)
	}
}

// TestListPeersByOwnerFiltersByOwnerAndStatus proves ListPeersByOwner (a)
// never leaks another owner's peers and (b) with no statuses given returns
// every status, but with statuses given returns only those.
func TestListPeersByOwnerFiltersByOwnerAndStatus(t *testing.T) {
	st := New()
	ctx := context.Background()
	seed := []domain.Peer{
		{ID: "peer_a1", OwnerID: "own_a", Status: domain.PeerActive},
		{ID: "peer_a2", OwnerID: "own_a", Status: domain.PeerOffline},
		{ID: "peer_a3", OwnerID: "own_a", Status: domain.PeerRevoked},
		{ID: "peer_b1", OwnerID: "own_b", Status: domain.PeerActive},
	}
	for _, p := range seed {
		if _, err := st.Peers().CreatePeer(ctx, p); err != nil {
			t.Fatalf("seed %s: %v", p.ID, err)
		}
	}

	all, err := st.Peers().ListPeersByOwner(ctx, "own_a")
	if err != nil {
		t.Fatalf("list all: %v", err)
	}
	if len(all) != 3 {
		t.Fatalf("len(all) = %d, want 3", len(all))
	}

	active, err := st.Peers().ListPeersByOwner(ctx, "own_a", domain.PeerActive)
	if err != nil {
		t.Fatalf("list active: %v", err)
	}
	if len(active) != 1 || active[0].ID != "peer_a1" {
		t.Fatalf("active = %+v, want [peer_a1]", active)
	}

	multi, err := st.Peers().ListPeersByOwner(ctx, "own_a", domain.PeerOffline, domain.PeerRevoked)
	if err != nil {
		t.Fatalf("list multi: %v", err)
	}
	ids := []string{multi[0].ID, multi[1].ID}
	sort.Strings(ids)
	if len(multi) != 2 || ids[0] != "peer_a2" || ids[1] != "peer_a3" {
		t.Fatalf("multi = %+v, want [peer_a2 peer_a3]", multi)
	}

	none, err := st.Peers().ListPeersByOwner(ctx, "own_nonexistent")
	if err != nil {
		t.Fatalf("list nonexistent owner: %v", err)
	}
	if len(none) != 0 {
		t.Fatalf("len(none) = %d, want 0", len(none))
	}
}

func TestUpdatePeerStatus(t *testing.T) {
	st := New()
	ctx := context.Background()
	if err := st.Peers().UpdatePeerStatus(ctx, "peer_missing", domain.PeerActive); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("not found err = %v, want not found", err)
	}

	if _, err := st.Peers().CreatePeer(ctx, domain.Peer{ID: "peer_1", OwnerID: "own_1", Status: domain.PeerPendingB}); err != nil {
		t.Fatalf("seed: %v", err)
	}
	if err := st.Peers().UpdatePeerStatus(ctx, "peer_1", domain.PeerActive); err != nil {
		t.Fatalf("update: %v", err)
	}
	got, err := st.Peers().GetPeer(ctx, "peer_1")
	if err != nil || got.Status != domain.PeerActive {
		t.Fatalf("status = %v err=%v, want active", got.Status, err)
	}
}

func TestSetLastSeen(t *testing.T) {
	st := New()
	ctx := context.Background()
	now := time.Now()
	if err := st.Peers().SetLastSeen(ctx, "peer_missing", now); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("not found err = %v, want not found", err)
	}

	if _, err := st.Peers().CreatePeer(ctx, domain.Peer{ID: "peer_1", OwnerID: "own_1", Status: domain.PeerActive}); err != nil {
		t.Fatalf("seed: %v", err)
	}
	if err := st.Peers().SetLastSeen(ctx, "peer_1", now); err != nil {
		t.Fatalf("SetLastSeen: %v", err)
	}
	got, err := st.Peers().GetPeer(ctx, "peer_1")
	if err != nil {
		t.Fatalf("get: %v", err)
	}
	if got.LastSeenAt == nil || !got.LastSeenAt.Equal(now) {
		t.Fatalf("LastSeenAt = %v, want %v", got.LastSeenAt, now)
	}
}

func TestRevokePeer(t *testing.T) {
	st := New()
	ctx := context.Background()
	now := time.Now()
	if err := st.Peers().RevokePeer(ctx, "peer_missing", now); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("not found err = %v, want not found", err)
	}

	if _, err := st.Peers().CreatePeer(ctx, domain.Peer{ID: "peer_1", OwnerID: "own_1", Status: domain.PeerActive}); err != nil {
		t.Fatalf("seed: %v", err)
	}
	if err := st.Peers().RevokePeer(ctx, "peer_1", now); err != nil {
		t.Fatalf("revoke: %v", err)
	}
	got, err := st.Peers().GetPeer(ctx, "peer_1")
	if err != nil {
		t.Fatalf("get: %v", err)
	}
	if got.Status != domain.PeerRevoked {
		t.Fatalf("status = %s, want revoked", got.Status)
	}
	if got.RevokedAt == nil || !got.RevokedAt.Equal(now) {
		t.Fatalf("RevokedAt = %v, want %v", got.RevokedAt, now)
	}
	if err := st.Peers().UpdatePeerStatus(ctx, "peer_1", domain.PeerPendingA); !errors.Is(err, domain.ErrInvalidState) {
		t.Fatalf("update after revoke = %v, want invalid state", err)
	}
}

func TestRevokePeerClosesAccess(t *testing.T) {
	st := New()
	ctx := context.Background()
	now := time.Now().UTC()
	key := []byte{9, 8, 7, 6}
	if _, err := st.Peers().CreatePeer(ctx, domain.Peer{
		ID: "peer_1", OwnerID: "own_1", PublicKey: key, Status: domain.PeerActive,
	}); err != nil {
		t.Fatalf("seed peer: %v", err)
	}
	if _, err := st.Conversations().CreateConversation(ctx, domain.Conversation{
		ID: "conv_1", OwnerID: "own_1", PeerID: "peer_1", RemoteContextID: "ctx",
		Status: domain.ConversationActive, ExpiresAt: now, LastActivityAt: now, CreatedAt: now,
	}); err != nil {
		t.Fatalf("seed conversation: %v", err)
	}
	if _, err := st.Turns().CreateTurn(ctx, domain.Turn{
		ID: "turn_1", ConversationID: "conv_1", Status: domain.TurnActive, CreatedAt: now,
	}); err != nil {
		t.Fatalf("seed turn: %v", err)
	}
	if _, err := st.Deliveries().Enqueue(ctx, domain.Delivery{
		ID: "del_1", MessageID: "msg_1", TargetPeerID: "peer_1", State: domain.DeliveryPending, CreatedAt: now,
	}); err != nil {
		t.Fatalf("seed delivery: %v", err)
	}
	if err := st.CreateSkillCommand(ctx, domain.SkillCommand{
		ID: "skc_p", OwnerID: "own_1", PeerID: "peer_1", Runtime: "hermes", Op: "config-raw-put", Skill: "s",
		Content: "api_key=secret", Status: domain.SkillPending, CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("seed command: %v", err)
	}

	if err := st.Peers().RevokePeer(ctx, "peer_1", now); err != nil {
		t.Fatalf("revoke: %v", err)
	}
	peer, err := st.Peers().GetPeer(ctx, "peer_1")
	if err != nil {
		t.Fatalf("get peer: %v", err)
	}
	if peer.Status != domain.PeerRevoked || len(peer.PublicKey) != 32 {
		t.Fatalf("peer key still present: %+v", peer.PublicKey)
	}
	for _, b := range peer.PublicKey {
		if b != 0 {
			t.Fatal("key was not wiped")
		}
	}
	conv, err := st.Conversations().GetConversation(ctx, "conv_1")
	if err != nil || conv.Status != domain.ConversationClosed {
		t.Fatalf("conversation = %+v err=%v, want closed", conv, err)
	}
	turn, err := st.Turns().GetTurn(ctx, "turn_1")
	if err != nil || turn.Status != domain.TurnExpired {
		t.Fatalf("turn = %+v err=%v, want expired", turn, err)
	}
	delivery, err := st.Deliveries().GetDelivery(ctx, "del_1")
	if err != nil || delivery.State != domain.DeliveryDeadLetter {
		t.Fatalf("delivery = %+v err=%v, want dead letter", delivery, err)
	}
	if st.skillCmds["skc_p"].Content != "" || st.skillCmds["skc_p"].Status != domain.SkillExpired {
		t.Fatalf("queued command after revoke: %+v", st.skillCmds["skc_p"])
	}

	if err := st.Peers().PurgeRevokedPeer(ctx, "peer_1"); err != nil {
		t.Fatalf("purge: %v", err)
	}
	if _, err := st.Conversations().GetConversation(ctx, "conv_1"); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("conversation after purge = %v, want not found", err)
	}
	if _, err := st.Peers().GetPeer(ctx, "peer_1"); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("peer after purge = %v, want not found", err)
	}
	if _, err := st.Deliveries().GetDelivery(ctx, "del_1"); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("delivery after purge = %v, want not found", err)
	}
	if _, ok := st.skillCmds["skc_p"]; ok {
		t.Fatal("purged peer command still stored")
	}
}

func TestUpdatePeerDescription(t *testing.T) {
	st := New()
	ctx := context.Background()
	desc := "paham database"
	if err := st.Peers().UpdatePeerDescription(ctx, "peer_missing", &desc); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("not found err = %v, want not found", err)
	}

	if _, err := st.Peers().CreatePeer(ctx, domain.Peer{ID: "peer_1", OwnerID: "own_1", Status: domain.PeerActive}); err != nil {
		t.Fatalf("seed: %v", err)
	}
	if err := st.Peers().UpdatePeerDescription(ctx, "peer_1", &desc); err != nil {
		t.Fatalf("set description: %v", err)
	}
	got, err := st.Peers().GetPeer(ctx, "peer_1")
	if err != nil {
		t.Fatalf("get: %v", err)
	}
	if got.Description == nil || *got.Description != desc {
		t.Fatalf("Description = %v, want %q", got.Description, desc)
	}

	// nil clears it.
	if err := st.Peers().UpdatePeerDescription(ctx, "peer_1", nil); err != nil {
		t.Fatalf("clear description: %v", err)
	}
	got, err = st.Peers().GetPeer(ctx, "peer_1")
	if err != nil {
		t.Fatalf("get after clear: %v", err)
	}
	if got.Description != nil {
		t.Fatalf("Description = %v, want nil after clear", got.Description)
	}
}

// TestPeerRepoConcurrentStatusAndPresenceUpdates hits the same peer row from
// many goroutines doing UpdatePeerStatus/SetLastSeen/UpdatePeerDescription
// concurrently. There is no ordering guarantee across goroutines, so this
// asserts only the absence of errors/panics/data races (run with -race); the
// per-field CAS-free writes are each wrapped by the single store mutex.
func TestPeerRepoConcurrentStatusAndPresenceUpdates(t *testing.T) {
	st := New()
	ctx := context.Background()
	if _, err := st.Peers().CreatePeer(ctx, domain.Peer{ID: "peer_1", OwnerID: "own_1", Status: domain.PeerActive}); err != nil {
		t.Fatalf("seed: %v", err)
	}

	const n = 50
	var wg sync.WaitGroup
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			if err := st.Peers().SetLastSeen(ctx, "peer_1", time.Now()); err != nil {
				t.Errorf("SetLastSeen: %v", err)
			}
			status := domain.PeerActive
			if i%2 == 0 {
				status = domain.PeerOffline
			}
			if err := st.Peers().UpdatePeerStatus(ctx, "peer_1", status); err != nil {
				t.Errorf("UpdatePeerStatus: %v", err)
			}
			desc := "d"
			if err := st.Peers().UpdatePeerDescription(ctx, "peer_1", &desc); err != nil {
				t.Errorf("UpdatePeerDescription: %v", err)
			}
		}(i)
	}
	wg.Wait()

	if _, err := st.Peers().GetPeer(ctx, "peer_1"); err != nil {
		t.Fatalf("final GetPeer: %v", err)
	}
}
