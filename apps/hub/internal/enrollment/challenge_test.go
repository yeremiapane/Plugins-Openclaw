package enrollment

import (
	"crypto/ed25519"
	"crypto/rand"
	"errors"
	"testing"
	"time"

	"github.com/openclaw/superlink/hub/internal/domain"
)

// --- challengeStore.issue ---

func TestChallengeStoreIssue(t *testing.T) {
	clock := domain.NewManualClock(time.Now())
	cs := newChallengeStore(time.Minute)

	ch, err := cs.issue("peer_1", clock.Now())
	if err != nil {
		t.Fatalf("issue: %v", err)
	}
	if ch.PeerID != "peer_1" {
		t.Fatalf("PeerID = %q, want peer_1", ch.PeerID)
	}
	if len(ch.Nonce) != 32 {
		t.Fatalf("len(Nonce) = %d, want 32", len(ch.Nonce))
	}
	if !ch.ExpiresAt.Equal(clock.Now().Add(time.Minute)) {
		t.Fatalf("ExpiresAt = %v, want %v", ch.ExpiresAt, clock.Now().Add(time.Minute))
	}

	// Two issues for the same peer must not collide on the same nonce.
	ch2, err := cs.issue("peer_1", clock.Now())
	if err != nil {
		t.Fatalf("second issue: %v", err)
	}
	if string(ch.Nonce) == string(ch2.Nonce) {
		t.Fatalf("two issued nonces collided")
	}
}

// --- challengeStore.consume ---

func TestChallengeStoreConsume(t *testing.T) {
	t.Run("happy path is single use", func(t *testing.T) {
		clock := domain.NewManualClock(time.Now())
		cs := newChallengeStore(time.Minute)
		ch, err := cs.issue("peer_1", clock.Now())
		if err != nil {
			t.Fatalf("issue: %v", err)
		}
		found, err := cs.consume("peer_1", ch.Nonce, clock.Now())
		if !found || err != nil {
			t.Fatalf("consume = (%v,%v), want (true,nil)", found, err)
		}
		// Replaying the same nonce must fail: it was already removed.
		found, err = cs.consume("peer_1", ch.Nonce, clock.Now())
		if found || err != nil {
			t.Fatalf("replayed consume = (%v,%v), want (false,nil)", found, err)
		}
	})

	t.Run("unknown nonce", func(t *testing.T) {
		clock := domain.NewManualClock(time.Now())
		cs := newChallengeStore(time.Minute)
		found, err := cs.consume("peer_1", make([]byte, 32), clock.Now())
		if found || err != nil {
			t.Fatalf("consume = (%v,%v), want (false,nil)", found, err)
		}
	})

	t.Run("expired nonce is removed and fails closed", func(t *testing.T) {
		clock := domain.NewManualClock(time.Now())
		cs := newChallengeStore(time.Minute)
		ch, err := cs.issue("peer_1", clock.Now())
		if err != nil {
			t.Fatalf("issue: %v", err)
		}
		clock.Advance(2 * time.Minute) // past the 1m TTL
		found, err := cs.consume("peer_1", ch.Nonce, clock.Now())
		if !found || !errors.Is(err, domain.ErrExpired) {
			t.Fatalf("consume = (%v,%v), want (true, ErrExpired)", found, err)
		}
		// Single-use even on an expired outcome: no second bite at the nonce.
		found, _ = cs.consume("peer_1", ch.Nonce, clock.Now())
		if found {
			t.Fatalf("expired nonce was still consumable a second time")
		}
	})

	t.Run("wrong peer is rejected and still consumes the nonce", func(t *testing.T) {
		clock := domain.NewManualClock(time.Now())
		cs := newChallengeStore(time.Minute)
		ch, err := cs.issue("peer_1", clock.Now())
		if err != nil {
			t.Fatalf("issue: %v", err)
		}
		found, err := cs.consume("peer_2", ch.Nonce, clock.Now())
		if !found || !errors.Is(err, domain.ErrUnauthorized) {
			t.Fatalf("consume = (%v,%v), want (true, ErrUnauthorized)", found, err)
		}
		// Anti-replay: even the correct peer cannot now consume it, since the
		// mismatched attempt already removed it.
		found, _ = cs.consume("peer_1", ch.Nonce, clock.Now())
		if found {
			t.Fatalf("nonce still consumable after a wrong-peer attempt")
		}
	})
}

// --- challengeStore.revokePeer ---

func TestChallengeStoreRevokePeer(t *testing.T) {
	clock := domain.NewManualClock(time.Now())
	cs := newChallengeStore(time.Minute)

	chA1, err := cs.issue("peer_a", clock.Now())
	if err != nil {
		t.Fatalf("issue a1: %v", err)
	}
	chA2, err := cs.issue("peer_a", clock.Now())
	if err != nil {
		t.Fatalf("issue a2: %v", err)
	}
	chB, err := cs.issue("peer_b", clock.Now())
	if err != nil {
		t.Fatalf("issue b: %v", err)
	}

	cs.revokePeer("peer_a")

	for _, ch := range []Challenge{chA1, chA2} {
		if found, _ := cs.consume("peer_a", ch.Nonce, clock.Now()); found {
			t.Fatalf("revoked peer's nonce is still consumable")
		}
	}
	// An unrelated peer's outstanding nonce must be unaffected.
	if found, err := cs.consume("peer_b", chB.Nonce, clock.Now()); !found || err != nil {
		t.Fatalf("unrelated peer's nonce was broken by revokePeer: found=%v err=%v", found, err)
	}
}

// --- challengeStore.sweepExpired (opportunistic GC on issue) ---

func TestChallengeStoreSweepExpiredOnIssue(t *testing.T) {
	clock := domain.NewManualClock(time.Now())
	cs := newChallengeStore(time.Minute)

	if _, err := cs.issue("peer_1", clock.Now()); err != nil {
		t.Fatalf("issue 1: %v", err)
	}
	clock.Advance(2 * time.Minute) // first nonce is now expired
	if _, err := cs.issue("peer_2", clock.Now()); err != nil {
		t.Fatalf("issue 2: %v", err)
	}

	cs.mu.Lock()
	n := len(cs.outstanding)
	cs.mu.Unlock()
	if n != 1 {
		t.Fatalf("outstanding nonces after sweep = %d, want 1 (abandoned entry reclaimed)", n)
	}
}

// --- full round trip: challengeStore + peerAuthMessage + Ed25519Verifier ---
//
// This proves the challenge/response primitives challenge.go actually hands
// to the enrollment Service compose correctly: a nonce issued for one peer,
// signed over peerAuthMessage with that peer's real key, verifies; a
// different key or a malformed signature does not (fail closed).

func TestChallengeRoundTripWithRealSignatures(t *testing.T) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("GenerateKey: %v", err)
	}
	_, otherPriv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("GenerateKey (other): %v", err)
	}
	verifier := Ed25519Verifier{}
	const peerID = "peer_1"

	t.Run("correct key verifies", func(t *testing.T) {
		clock := domain.NewManualClock(time.Now())
		cs := newChallengeStore(time.Minute)
		ch, err := cs.issue(peerID, clock.Now())
		if err != nil {
			t.Fatalf("issue: %v", err)
		}
		found, err := cs.consume(peerID, ch.Nonce, clock.Now())
		if !found || err != nil {
			t.Fatalf("consume = (%v,%v), want (true,nil)", found, err)
		}
		sig := ed25519.Sign(priv, peerAuthMessage(peerID, ch.Nonce))
		if !verifier.Verify(pub, peerAuthMessage(peerID, ch.Nonce), sig) {
			t.Fatalf("expected a correctly signed challenge response to verify")
		}
	})

	t.Run("wrong key is rejected", func(t *testing.T) {
		clock := domain.NewManualClock(time.Now())
		cs := newChallengeStore(time.Minute)
		ch, err := cs.issue(peerID, clock.Now())
		if err != nil {
			t.Fatalf("issue: %v", err)
		}
		if _, err := cs.consume(peerID, ch.Nonce, clock.Now()); err != nil {
			t.Fatalf("consume: %v", err)
		}
		sig := ed25519.Sign(otherPriv, peerAuthMessage(peerID, ch.Nonce))
		if verifier.Verify(pub, peerAuthMessage(peerID, ch.Nonce), sig) {
			t.Fatalf("a signature from a different key must not verify")
		}
	})

	t.Run("malformed signature fails closed", func(t *testing.T) {
		clock := domain.NewManualClock(time.Now())
		cs := newChallengeStore(time.Minute)
		ch, err := cs.issue(peerID, clock.Now())
		if err != nil {
			t.Fatalf("issue: %v", err)
		}
		if _, err := cs.consume(peerID, ch.Nonce, clock.Now()); err != nil {
			t.Fatalf("consume: %v", err)
		}
		if verifier.Verify(pub, peerAuthMessage(peerID, ch.Nonce), []byte("too-short")) {
			t.Fatalf("a malformed (wrong-length) signature must not verify")
		}
	})
}
