package registry

import (
	"context"
	"sync"
	"testing"

	protocol "github.com/openclaw/superlink/protocol/v1"
)

// fakeConn is a minimal, concurrency-safe registry.Conn for registry tests.
// It records Close/CloseNow so tests can assert the registry's eviction
// contract (callers must close an evicted connection outside the lock).
type fakeConn struct {
	peerID string

	mu        sync.Mutex
	closed    bool
	closeArg  string
	closedNow bool
}

func newFakeConn(peerID string) *fakeConn {
	return &fakeConn{peerID: peerID}
}

func (c *fakeConn) PeerID() string { return c.peerID }

func (c *fakeConn) Send(context.Context, protocol.Envelope) error { return nil }

func (c *fakeConn) Close(reason string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.closed = true
	c.closeArg = reason
}

func (c *fakeConn) CloseNow() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.closedNow = true
}

func (c *fakeConn) wasClosed() (closed bool, reason string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.closed, c.closeArg
}

func (c *fakeConn) wasClosedNow() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.closedNow
}

var _ Conn = (*fakeConn)(nil)

func TestRegisterNewPeerSucceedsWithNoEviction(t *testing.T) {
	r := New(0)
	c := newFakeConn("peer_1")

	evicted, ok := r.Register(c)
	if !ok {
		t.Fatalf("Register() ok = false, want true for a brand-new peer")
	}
	if evicted != nil {
		t.Fatalf("Register() evicted = %v, want nil for a brand-new peer", evicted)
	}
	got, found := r.Lookup("peer_1")
	if !found || got != c {
		t.Fatalf("Lookup() = (%v, %v), want (%v, true)", got, found, c)
	}
}

func TestRegisterSamePeerIDEvictsThePreviousConnection(t *testing.T) {
	r := New(0)
	first := newFakeConn("peer_1")
	second := newFakeConn("peer_1")

	if _, ok := r.Register(first); !ok {
		t.Fatalf("first Register() ok = false, want true")
	}

	evicted, ok := r.Register(second)
	if !ok {
		t.Fatalf("second Register() ok = false, want true")
	}
	if evicted != first {
		t.Fatalf("evicted = %v, want the first connection %v", evicted, first)
	}

	got, found := r.Lookup("peer_1")
	if !found || got != second {
		t.Fatalf("Lookup() after replace = (%v, %v), want (%v, true)", got, found, second)
	}

	// The registry itself never closes an evicted connection; that is the
	// caller's job, outside the lock.
	if closed, _ := first.wasClosed(); closed {
		t.Fatalf("Register() must not close the evicted connection itself")
	}
}

func TestLookupMissingPeerReportsNotFound(t *testing.T) {
	r := New(0)
	if c, found := r.Lookup("nobody"); found || c != nil {
		t.Fatalf("Lookup(missing) = (%v, %v), want (nil, false)", c, found)
	}
}

func TestRemoveDeletesOnlyWhenConnIdentityMatches(t *testing.T) {
	r := New(0)
	c := newFakeConn("peer_1")
	if _, ok := r.Register(c); !ok {
		t.Fatalf("Register() ok = false, want true")
	}

	stale := newFakeConn("peer_1")
	if r.Remove("peer_1", stale) {
		t.Fatalf("Remove() with a stale/foreign connection pointer = true, want false (identity check must reject it)")
	}
	if _, found := r.Lookup("peer_1"); !found {
		t.Fatalf("Lookup() after a rejected Remove = not found, want the original connection still registered")
	}

	if !r.Remove("peer_1", c) {
		t.Fatalf("Remove() with the currently-registered connection = false, want true")
	}
	if _, found := r.Lookup("peer_1"); found {
		t.Fatalf("Lookup() after a successful Remove = found, want not found")
	}

	// Removing again (already gone) must be a safe no-op.
	if r.Remove("peer_1", c) {
		t.Fatalf("Remove() on an already-removed peer = true, want false")
	}
}

func TestRemoveAfterReplaceDoesNotEvictTheNewerConnection(t *testing.T) {
	// A late teardown of a REPLACED connection must not evict the connection
	// that supplanted it (see registry.go's Remove doc).
	r := New(0)
	old := newFakeConn("peer_1")
	newer := newFakeConn("peer_1")

	if _, ok := r.Register(old); !ok {
		t.Fatalf("Register(old) ok = false, want true")
	}
	if _, ok := r.Register(newer); !ok {
		t.Fatalf("Register(newer) ok = false, want true")
	}

	if r.Remove("peer_1", old) {
		t.Fatalf("Remove() with the stale pre-replace connection = true, want false")
	}
	got, found := r.Lookup("peer_1")
	if !found || got != newer {
		t.Fatalf("Lookup() after a stale Remove = (%v, %v), want (%v, true)", got, found, newer)
	}
}

func TestRegisterRejectsNewPeersAtCapacity(t *testing.T) {
	r := New(2)
	a := newFakeConn("peer_a")
	b := newFakeConn("peer_b")
	c := newFakeConn("peer_c")

	if _, ok := r.Register(a); !ok {
		t.Fatalf("Register(a) ok = false, want true")
	}
	if _, ok := r.Register(b); !ok {
		t.Fatalf("Register(b) ok = false, want true")
	}

	evicted, ok := r.Register(c)
	if ok {
		t.Fatalf("Register() for a new peer at capacity ok = true, want false")
	}
	if evicted != nil {
		t.Fatalf("Register() rejection must not report an eviction, got %v", evicted)
	}
	if r.Count() != 2 {
		t.Fatalf("Count() after a rejected registration = %d, want 2 (no state change)", r.Count())
	}
	if _, found := r.Lookup("peer_c"); found {
		t.Fatalf("Lookup(peer_c) after a rejected registration = found, want not found")
	}
}

func TestRegisterReconnectNeverCountsAgainstCapacity(t *testing.T) {
	r := New(1)
	a1 := newFakeConn("peer_a")
	if _, ok := r.Register(a1); !ok {
		t.Fatalf("Register(a1) ok = false, want true")
	}

	// Re-registering the SAME peer ID while already at capacity must still
	// succeed (reconnect), per New()'s doc.
	a2 := newFakeConn("peer_a")
	evicted, ok := r.Register(a2)
	if !ok {
		t.Fatalf("reconnect Register() ok = false, want true (reconnects never count against the cap)")
	}
	if evicted != a1 {
		t.Fatalf("reconnect evicted = %v, want the prior connection %v", evicted, a1)
	}
	if r.Count() != 1 {
		t.Fatalf("Count() after a reconnect = %d, want 1", r.Count())
	}
}

func TestNewMaxConnsNonPositiveIsUnlimited(t *testing.T) {
	for _, max := range []int{0, -1} {
		r := New(max)
		for i := 0; i < 50; i++ {
			id := "peer_" + string(rune('a'+i%26)) + string(rune('0'+i/26))
			if _, ok := r.Register(newFakeConn(id)); !ok {
				t.Fatalf("maxConns=%d: Register(%s) ok = false, want true (unlimited)", max, id)
			}
		}
		if r.Count() != 50 {
			t.Fatalf("maxConns=%d: Count() = %d, want 50", max, r.Count())
		}
	}
}

func TestCountAndSnapshotReflectRegisteredConnections(t *testing.T) {
	r := New(0)
	if r.Count() != 0 {
		t.Fatalf("Count() on empty registry = %d, want 0", r.Count())
	}
	a := newFakeConn("peer_a")
	b := newFakeConn("peer_b")
	r.Register(a)
	r.Register(b)

	if got := r.Count(); got != 2 {
		t.Fatalf("Count() = %d, want 2", got)
	}
	snap := r.Snapshot()
	if len(snap) != 2 {
		t.Fatalf("Snapshot() len = %d, want 2", len(snap))
	}
	seen := map[Conn]bool{}
	for _, c := range snap {
		seen[c] = true
	}
	if !seen[a] || !seen[b] {
		t.Fatalf("Snapshot() = %v, want to contain both registered connections", snap)
	}
}

func TestCloseAllClosesEverySnapshottedConnectionWithReason(t *testing.T) {
	r := New(0)
	a := newFakeConn("peer_a")
	b := newFakeConn("peer_b")
	r.Register(a)
	r.Register(b)

	r.CloseAll("shutting down")

	for _, c := range []*fakeConn{a, b} {
		closed, reason := c.wasClosed()
		if !closed {
			t.Fatalf("CloseAll() did not close %s", c.PeerID())
		}
		if reason != "shutting down" {
			t.Fatalf("CloseAll() reason for %s = %q, want %q", c.PeerID(), reason, "shutting down")
		}
	}
}

func TestCloseByPeerIDUsesCloseNowAndReportsWhetherFound(t *testing.T) {
	r := New(0)
	a := newFakeConn("peer_a")
	r.Register(a)

	if !r.CloseByPeerID("peer_a", "revoked") {
		t.Fatalf("CloseByPeerID(existing) = false, want true")
	}
	if !a.wasClosedNow() {
		t.Fatalf("CloseByPeerID() must use CloseNow (non-blocking), but CloseNow was never called")
	}
	if closed, _ := a.wasClosed(); closed {
		t.Fatalf("CloseByPeerID() must not use the blocking Close() close-handshake path")
	}

	if r.CloseByPeerID("nobody", "revoked") {
		t.Fatalf("CloseByPeerID(missing) = true, want false")
	}
}

// TestConcurrentRegisterOfDistinctPeersIsRaceSafe hammers Register for many
// distinct peer IDs from multiple goroutines and verifies the final state is
// fully consistent. Run with -race.
func TestConcurrentRegisterOfDistinctPeersIsRaceSafe(t *testing.T) {
	const n = 200
	r := New(0)

	var wg sync.WaitGroup
	conns := make([]*fakeConn, n)
	for i := 0; i < n; i++ {
		id := "peer_" + string(rune('A'+i%26)) + string(rune('0'+(i/26)%10)) + string(rune('0'+(i/260)%10))
		conns[i] = newFakeConn(id)
	}

	for i := 0; i < n; i++ {
		wg.Add(1)
		c := conns[i]
		go func() {
			defer wg.Done()
			if _, ok := r.Register(c); !ok {
				t.Errorf("Register(%s) ok = false, want true (unlimited capacity)", c.PeerID())
			}
		}()
	}
	wg.Wait()

	if got := r.Count(); got != n {
		t.Fatalf("Count() after concurrent distinct registrations = %d, want %d", got, n)
	}
	for _, c := range conns {
		got, found := r.Lookup(c.PeerID())
		if !found || got != c {
			t.Fatalf("Lookup(%s) = (%v, %v), want (%v, true)", c.PeerID(), got, found, c)
		}
	}
}

// TestConcurrentRegisterAndRemoveOnSamePeerIDIsRaceSafe hammers the SAME
// peer ID with concurrent Register and Remove calls from multiple
// goroutines. This stresses the mutex and the identity-checked Remove path;
// the registry must never panic or corrupt state (checked under -race), even
// though which specific writer "wins" is inherently racy and not asserted.
func TestConcurrentRegisterAndRemoveOnSamePeerIDIsRaceSafe(t *testing.T) {
	const peerID = "peer_contested"
	r := New(0)
	const workers = 50

	var wg sync.WaitGroup
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			c := newFakeConn(peerID)
			if evicted, ok := r.Register(c); ok && evicted != nil {
				// Mirror the real router: close an evicted connection outside
				// the registry lock.
				evicted.Close("replaced by new connection")
			}
			r.Remove(peerID, c)
		}()
	}
	wg.Wait()

	// The final state must be consistent: either the peer was removed by the
	// last writer, or exactly one connection remains registered.
	if c, found := r.Lookup(peerID); found && c == nil {
		t.Fatalf("Lookup() reported found=true with a nil connection")
	}
}

func TestSetMaxConnsAppliesToTheNextRegistration(t *testing.T) {
	r := New(0)
	if _, ok := r.Register(newFakeConn("peer_a")); !ok {
		t.Fatal("unlimited registry refused a peer")
	}
	r.SetMaxConns(1)
	if _, ok := r.Register(newFakeConn("peer_b")); ok {
		t.Fatal("a second peer was accepted after the cap dropped to 1")
	}
	if _, ok := r.Register(newFakeConn("peer_a")); !ok {
		t.Fatal("a reconnect of an existing peer must not count against the cap")
	}
	r.SetMaxConns(2)
	if _, ok := r.Register(newFakeConn("peer_b")); !ok {
		t.Fatal("raising the cap did not take effect")
	}
}

type wakeConn struct {
	*fakeConn
	woken int
}

func (w *wakeConn) Wake(context.Context) error { w.woken++; return nil }

func TestWakeNudgesOnlyConnectionsThatSupportIt(t *testing.T) {
	r := New(0)
	plain := newFakeConn("plain")
	wc := &wakeConn{fakeConn: newFakeConn("waker")}
	r.Register(plain)
	r.Register(wc)
	if r.Wake(context.Background(), "ghost") || r.Wake(context.Background(), "plain") {
		t.Fatal("no nudge for an unknown peer or one without Wake")
	}
	if !r.Wake(context.Background(), "waker") || wc.woken != 1 {
		t.Fatalf("woken=%d", wc.woken)
	}
}
