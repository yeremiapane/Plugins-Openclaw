package enrollment

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/openclaw/superlink/hub/internal/domain"
	"github.com/openclaw/superlink/hub/internal/storage/inmem"
)

const testOwnerID = "own_test"

// fakeGuard is a controllable OwnerGuard: allow toggles the verdict and every
// call is recorded so tests can assert the binding the Service passed.
type fakeGuard struct {
	mu    sync.Mutex
	allow bool
	calls []fakeGuardCall
}

type fakeGuardCall struct {
	ownerID string
	token   string
	binding GuardBinding
}

func (g *fakeGuard) VerifyLiveGuard(_ context.Context, ownerID, token string, binding GuardBinding) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.calls = append(g.calls, fakeGuardCall{ownerID: ownerID, token: token, binding: binding})
	return g.allow
}

var _ OwnerGuard = (*fakeGuard)(nil)

// recordingConnectionCloser records every CloseByPeerID call so RevokePeer's
// optional live-socket revocation can be asserted without a real transport.
type recordingConnectionCloser struct {
	mu     sync.Mutex
	result bool
	calls  []recordedClose
}

type recordedClose struct {
	peerID string
	reason string
}

func (r *recordingConnectionCloser) CloseByPeerID(peerID, reason string) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.calls = append(r.calls, recordedClose{peerID: peerID, reason: reason})
	return r.result
}

func (r *recordingConnectionCloser) callCount() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return len(r.calls)
}

var _ ConnectionCloser = (*recordingConnectionCloser)(nil)

// serviceFixture wires a real in-memory store, a manual clock and a Service
// with a seeded owner (active Ed25519 key) ready to mint invites from.
type serviceFixture struct {
	store     *inmem.Store
	clock     *domain.ManualClock
	guard     *fakeGuard
	svc       *Service
	ownerPub  ed25519.PublicKey
	ownerPriv ed25519.PrivateKey
}

func testConfig() Config {
	return Config{
		InviteTTL:       time.Hour,
		PairingTTL:      time.Hour,
		ChallengeTTL:    time.Minute,
		GrantTTL:        time.Minute,
		GrantMaxActions: 1,
	}
}

func randomGrantSecret(t *testing.T) []byte {
	t.Helper()
	secret := make([]byte, MinGrantSecretLen)
	if _, err := rand.Read(secret); err != nil {
		t.Fatalf("rand.Read: %v", err)
	}
	return secret
}

// seedOwnerWithKey creates owner ownerID (active) with a fresh active
// Ed25519 key and returns the keypair.
func seedOwnerWithKey(t *testing.T, st *inmem.Store, ownerID string) (ed25519.PublicKey, ed25519.PrivateKey) {
	t.Helper()
	ctx := context.Background()
	if _, err := st.Owners().CreateOwner(ctx, domain.Owner{
		ID: ownerID, Name: ownerID, Status: domain.OwnerActive, CreatedAt: time.Now(),
	}); err != nil {
		t.Fatalf("create owner %s: %v", ownerID, err)
	}
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generate owner key: %v", err)
	}
	if _, err := st.Owners().AddOwnerKey(ctx, domain.OwnerKey{
		ID:             domain.NewID(domain.PrefixOwnerKey),
		OwnerID:        ownerID,
		PublicKey:      pub,
		KeyFingerprint: Fingerprint(pub),
		Active:         true,
		CreatedAt:      time.Now(),
	}); err != nil {
		t.Fatalf("add owner key %s: %v", ownerID, err)
	}
	return pub, priv
}

func newServiceFixture(t *testing.T, cfg Config) *serviceFixture {
	t.Helper()
	st := inmem.New()
	pub, priv := seedOwnerWithKey(t, st, testOwnerID)
	clock := domain.NewManualClock(time.Now())
	guard := &fakeGuard{allow: true}
	svc, err := NewService(st, clock, Ed25519Verifier{}, guard, NewStoreKeyring(st), randomGrantSecret(t), cfg)
	if err != nil {
		t.Fatalf("new service: %v", err)
	}
	return &serviceFixture{store: st, clock: clock, guard: guard, svc: svc, ownerPub: pub, ownerPriv: priv}
}

// mintAndRedeem mints an invite for testOwnerID and redeems it with a fresh
// peer keypair, returning the keypair and the redeem result.
func mintAndRedeem(t *testing.T, f *serviceFixture, label string) (ed25519.PublicKey, ed25519.PrivateKey, RedeemResult) {
	t.Helper()
	ctx := context.Background()
	rawToken, _, err := f.svc.MintInvite(ctx, testOwnerID, label)
	if err != nil {
		t.Fatalf("mint invite: %v", err)
	}
	peerPub, peerPriv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generate peer key: %v", err)
	}
	pop := ed25519.Sign(peerPriv, popMessage(hashToken([]byte(rawToken)), peerPub))
	res, err := f.svc.RedeemInvite(ctx, rawToken, peerPub, pop)
	if err != nil {
		t.Fatalf("redeem invite: %v", err)
	}
	return peerPub, peerPriv, res
}

// approveBoth drives a redeemed pairing through both signed approvals (B then
// A, with the fixture's live guard allowing) and returns the activated peer.
func approveBoth(t *testing.T, f *serviceFixture, peerPriv ed25519.PrivateKey, res RedeemResult) ActivateResult {
	t.Helper()
	ctx := context.Background()
	p, err := f.store.Pairings().GetPairing(ctx, res.PairingID)
	if err != nil {
		t.Fatalf("get pairing: %v", err)
	}
	bSig := ed25519.Sign(peerPriv, approvalMessage(p, domain.ActorOwnerB))
	if err := f.svc.ApproveLocalB(ctx, res.PairingID, res.OwnerAFingerprint, bSig); err != nil {
		t.Fatalf("approve-local B: %v", err)
	}
	p2, err := f.store.Pairings().GetPairing(ctx, res.PairingID)
	if err != nil {
		t.Fatalf("get pairing after B: %v", err)
	}
	aSig := ed25519.Sign(f.ownerPriv, approvalMessage(p2, domain.ActorOwnerA))
	act, err := f.svc.ApproveOwnerA(ctx, res.PairingID, res.PeerBFingerprint, "guard-token", aSig)
	if err != nil {
		t.Fatalf("approve-owner A: %v", err)
	}
	return act
}

// activePeer runs mintAndRedeem + approveBoth end to end and returns the
// active peer plus the peer's signing key (needed for challenge/response).
func activePeer(t *testing.T, f *serviceFixture, label string) (domain.Peer, ed25519.PrivateKey) {
	t.Helper()
	_, peerPriv, res := mintAndRedeem(t, f, label)
	act := approveBoth(t, f, peerPriv, res)
	return act.Peer, peerPriv
}

// --- NewService ---

func TestNewServiceRejectsShortGrantSecret(t *testing.T) {
	st := inmem.New()
	clock := domain.NewManualClock(time.Now())
	_, err := NewService(st, clock, Ed25519Verifier{}, &fakeGuard{allow: true}, NewStoreKeyring(st), make([]byte, MinGrantSecretLen-1), testConfig())
	if !errors.Is(err, domain.ErrValidation) {
		t.Fatalf("err = %v, want ErrValidation", err)
	}
}

// --- MintInvite ---

func TestMintInvite(t *testing.T) {
	t.Run("happy path", func(t *testing.T) {
		f := newServiceFixture(t, testConfig())
		before := f.store.AuditLen()
		raw, inv, err := f.svc.MintInvite(context.Background(), testOwnerID, "my-label")
		if err != nil {
			t.Fatalf("MintInvite: %v", err)
		}
		if raw == "" {
			t.Fatalf("raw token is empty")
		}
		if inv.OwnerID != testOwnerID {
			t.Fatalf("invite owner = %q, want %q", inv.OwnerID, testOwnerID)
		}
		if len(inv.TokenHash) == 0 {
			t.Fatalf("invite token hash not set")
		}
		if f.store.AuditLen() != before+1 {
			t.Fatalf("audit len = %d, want %d", f.store.AuditLen(), before+1)
		}
	})

	t.Run("unknown owner is denied", func(t *testing.T) {
		f := newServiceFixture(t, testConfig())
		before := f.store.AuditLen()
		if _, _, err := f.svc.MintInvite(context.Background(), "own_does_not_exist", "l"); !errors.Is(err, domain.ErrUnauthorized) {
			t.Fatalf("err = %v, want unauthorized", err)
		}
		if f.store.AuditLen() != before+1 {
			t.Fatalf("expected a deny audit event")
		}
	})

	t.Run("disabled owner is denied", func(t *testing.T) {
		f := newServiceFixture(t, testConfig())
		ctx := context.Background()
		if _, err := f.store.Owners().CreateOwner(ctx, domain.Owner{ID: "own_disabled", Status: domain.OwnerDisabled, CreatedAt: time.Now()}); err != nil {
			t.Fatalf("create disabled owner: %v", err)
		}
		if _, _, err := f.svc.MintInvite(ctx, "own_disabled", "l"); !errors.Is(err, domain.ErrUnauthorized) {
			t.Fatalf("err = %v, want unauthorized", err)
		}
	})
}

// --- RedeemInvite ---

func TestRedeemInvite(t *testing.T) {
	t.Run("happy path", func(t *testing.T) {
		f := newServiceFixture(t, testConfig())
		peerPub, _, res := mintAndRedeem(t, f, "peer-a")
		if res.PairingID == "" || res.PeerID == "" {
			t.Fatalf("result = %+v", res)
		}
		if res.SAS == "" {
			t.Fatalf("SAS was not derived")
		}
		peer, err := f.store.Peers().GetPeer(context.Background(), res.PeerID)
		if err != nil {
			t.Fatalf("get peer: %v", err)
		}
		if peer.Status != domain.PeerPendingB || string(peer.PublicKey) != string(peerPub) {
			t.Fatalf("peer = %+v", peer)
		}
		p, err := f.store.Pairings().GetPairing(context.Background(), res.PairingID)
		if err != nil {
			t.Fatalf("get pairing: %v", err)
		}
		if p.State != domain.PairingJoinRequested {
			t.Fatalf("pairing state = %s, want join_requested", p.State)
		}
	})

	t.Run("bad public key size rejected", func(t *testing.T) {
		f := newServiceFixture(t, testConfig())
		rawToken, _, err := f.svc.MintInvite(context.Background(), testOwnerID, "l")
		if err != nil {
			t.Fatalf("mint: %v", err)
		}
		if _, err := f.svc.RedeemInvite(context.Background(), rawToken, []byte("too-short"), []byte("sig")); !errors.Is(err, domain.ErrValidation) {
			t.Fatalf("err = %v, want validation", err)
		}
	})

	t.Run("bad proof of possession leaves the invite redeemable", func(t *testing.T) {
		f := newServiceFixture(t, testConfig())
		ctx := context.Background()
		rawToken, _, err := f.svc.MintInvite(ctx, testOwnerID, "l")
		if err != nil {
			t.Fatalf("mint: %v", err)
		}
		peerPub, peerPriv, err := ed25519.GenerateKey(rand.Reader)
		if err != nil {
			t.Fatalf("gen key: %v", err)
		}
		badPoP := ed25519.Sign(peerPriv, []byte("not the real pop message"))
		if _, err := f.svc.RedeemInvite(ctx, rawToken, peerPub, badPoP); !errors.Is(err, domain.ErrUnauthorized) {
			t.Fatalf("err = %v, want unauthorized", err)
		}
		// Proof-of-possession is verified before the single-use token is
		// consumed, so a correctly signed retry still succeeds.
		goodPoP := ed25519.Sign(peerPriv, popMessage(hashToken([]byte(rawToken)), peerPub))
		if _, err := f.svc.RedeemInvite(ctx, rawToken, peerPub, goodPoP); err != nil {
			t.Fatalf("retry after bad PoP: %v", err)
		}
	})

	t.Run("expired invite rejected", func(t *testing.T) {
		f := newServiceFixture(t, testConfig())
		ctx := context.Background()
		rawToken, _, err := f.svc.MintInvite(ctx, testOwnerID, "l")
		if err != nil {
			t.Fatalf("mint: %v", err)
		}
		peerPub, peerPriv, err := ed25519.GenerateKey(rand.Reader)
		if err != nil {
			t.Fatalf("gen key: %v", err)
		}
		pop := ed25519.Sign(peerPriv, popMessage(hashToken([]byte(rawToken)), peerPub))
		f.clock.Advance(2 * time.Hour) // past the 1h InviteTTL
		if _, err := f.svc.RedeemInvite(ctx, rawToken, peerPub, pop); !errors.Is(err, domain.ErrExpired) {
			t.Fatalf("err = %v, want expired", err)
		}
	})

	t.Run("double redemption rejected", func(t *testing.T) {
		f := newServiceFixture(t, testConfig())
		ctx := context.Background()
		rawToken, _, err := f.svc.MintInvite(ctx, testOwnerID, "l")
		if err != nil {
			t.Fatalf("mint: %v", err)
		}
		peerPub, peerPriv, err := ed25519.GenerateKey(rand.Reader)
		if err != nil {
			t.Fatalf("gen key: %v", err)
		}
		pop := ed25519.Sign(peerPriv, popMessage(hashToken([]byte(rawToken)), peerPub))
		if _, err := f.svc.RedeemInvite(ctx, rawToken, peerPub, pop); err != nil {
			t.Fatalf("first redeem: %v", err)
		}
		pop2 := ed25519.Sign(peerPriv, popMessage(hashToken([]byte(rawToken)), peerPub))
		if _, err := f.svc.RedeemInvite(ctx, rawToken, peerPub, pop2); !errors.Is(err, domain.ErrConflict) {
			t.Fatalf("second redeem err = %v, want conflict", err)
		}
	})

	t.Run("owner with no active key still burns the invite", func(t *testing.T) {
		// Documents existing fail-closed-but-single-use behaviour: the invite
		// is atomically marked redeemed before the owner-key lookup runs, so a
		// missing owner key still denies the request but does not give the
		// invite back.
		f := newServiceFixture(t, testConfig())
		ctx := context.Background()
		if _, err := f.store.Owners().CreateOwner(ctx, domain.Owner{ID: "own_nokey", Status: domain.OwnerActive, CreatedAt: time.Now()}); err != nil {
			t.Fatalf("create owner: %v", err)
		}
		rawToken, _, err := f.svc.MintInvite(ctx, "own_nokey", "l")
		if err != nil {
			t.Fatalf("mint: %v", err)
		}
		peerPub, peerPriv, err := ed25519.GenerateKey(rand.Reader)
		if err != nil {
			t.Fatalf("gen key: %v", err)
		}
		pop := ed25519.Sign(peerPriv, popMessage(hashToken([]byte(rawToken)), peerPub))
		if _, err := f.svc.RedeemInvite(ctx, rawToken, peerPub, pop); !errors.Is(err, domain.ErrUnauthorized) {
			t.Fatalf("err = %v, want unauthorized (owner has no active key)", err)
		}
		pop2 := ed25519.Sign(peerPriv, popMessage(hashToken([]byte(rawToken)), peerPub))
		if _, err := f.svc.RedeemInvite(ctx, rawToken, peerPub, pop2); !errors.Is(err, domain.ErrConflict) {
			t.Fatalf("retry err = %v, want conflict (invite already burned)", err)
		}
	})
}

// --- ApproveLocalB ---

func TestApproveLocalB(t *testing.T) {
	t.Run("happy path", func(t *testing.T) {
		f := newServiceFixture(t, testConfig())
		_, peerPriv, res := mintAndRedeem(t, f, "peer-a")
		p, err := f.store.Pairings().GetPairing(context.Background(), res.PairingID)
		if err != nil {
			t.Fatalf("get pairing: %v", err)
		}
		sig := ed25519.Sign(peerPriv, approvalMessage(p, domain.ActorOwnerB))
		if err := f.svc.ApproveLocalB(context.Background(), res.PairingID, res.OwnerAFingerprint, sig); err != nil {
			t.Fatalf("ApproveLocalB: %v", err)
		}
		peer, err := f.store.Peers().GetPeer(context.Background(), res.PeerID)
		if err != nil {
			t.Fatalf("get peer: %v", err)
		}
		if peer.Status != domain.PeerPendingA {
			t.Fatalf("peer status = %s, want pending_a", peer.Status)
		}
	})

	t.Run("fingerprint mismatch rejected", func(t *testing.T) {
		f := newServiceFixture(t, testConfig())
		_, peerPriv, res := mintAndRedeem(t, f, "peer-a")
		p, err := f.store.Pairings().GetPairing(context.Background(), res.PairingID)
		if err != nil {
			t.Fatalf("get pairing: %v", err)
		}
		sig := ed25519.Sign(peerPriv, approvalMessage(p, domain.ActorOwnerB))
		if err := f.svc.ApproveLocalB(context.Background(), res.PairingID, "wrong-fingerprint", sig); !errors.Is(err, domain.ErrUnauthorized) {
			t.Fatalf("err = %v, want unauthorized", err)
		}
	})

	t.Run("bad signature rejected", func(t *testing.T) {
		f := newServiceFixture(t, testConfig())
		_, _, res := mintAndRedeem(t, f, "peer-a")
		_, otherPriv, err := ed25519.GenerateKey(rand.Reader)
		if err != nil {
			t.Fatalf("gen key: %v", err)
		}
		p, err := f.store.Pairings().GetPairing(context.Background(), res.PairingID)
		if err != nil {
			t.Fatalf("get pairing: %v", err)
		}
		sig := ed25519.Sign(otherPriv, approvalMessage(p, domain.ActorOwnerB)) // wrong key
		if err := f.svc.ApproveLocalB(context.Background(), res.PairingID, res.OwnerAFingerprint, sig); !errors.Is(err, domain.ErrUnauthorized) {
			t.Fatalf("err = %v, want unauthorized", err)
		}
	})

	t.Run("duplicate approval rejected", func(t *testing.T) {
		f := newServiceFixture(t, testConfig())
		_, peerPriv, res := mintAndRedeem(t, f, "peer-a")
		p, err := f.store.Pairings().GetPairing(context.Background(), res.PairingID)
		if err != nil {
			t.Fatalf("get pairing: %v", err)
		}
		sig := ed25519.Sign(peerPriv, approvalMessage(p, domain.ActorOwnerB))
		if err := f.svc.ApproveLocalB(context.Background(), res.PairingID, res.OwnerAFingerprint, sig); err != nil {
			t.Fatalf("first approval: %v", err)
		}
		if err := f.svc.ApproveLocalB(context.Background(), res.PairingID, res.OwnerAFingerprint, sig); err == nil {
			t.Fatalf("second approval unexpectedly succeeded")
		}
	})

	t.Run("expired pairing rejected", func(t *testing.T) {
		f := newServiceFixture(t, testConfig())
		_, peerPriv, res := mintAndRedeem(t, f, "peer-a")
		p, err := f.store.Pairings().GetPairing(context.Background(), res.PairingID)
		if err != nil {
			t.Fatalf("get pairing: %v", err)
		}
		sig := ed25519.Sign(peerPriv, approvalMessage(p, domain.ActorOwnerB))
		f.clock.Advance(2 * time.Hour) // past the 1h PairingTTL
		if err := f.svc.ApproveLocalB(context.Background(), res.PairingID, res.OwnerAFingerprint, sig); !errors.Is(err, domain.ErrExpired) {
			t.Fatalf("err = %v, want expired", err)
		}
	})

	t.Run("unknown pairing", func(t *testing.T) {
		f := newServiceFixture(t, testConfig())
		if err := f.svc.ApproveLocalB(context.Background(), "pair_does_not_exist", "fp", []byte("sig")); !errors.Is(err, domain.ErrNotFound) {
			t.Fatalf("err = %v, want not found", err)
		}
	})
}

// --- ApproveOwnerA ---

func TestApproveOwnerA(t *testing.T) {
	t.Run("happy path activates the pairing and the peer", func(t *testing.T) {
		f := newServiceFixture(t, testConfig())
		_, peerPriv, res := mintAndRedeem(t, f, "peer-a")
		act := approveBoth(t, f, peerPriv, res)
		if act.Peer.Status != domain.PeerActive {
			t.Fatalf("peer status = %s, want active", act.Peer.Status)
		}
		if act.Credential.Scope != "peer.answer" || len(act.Credential.AllowedKinds) != 4 {
			t.Fatalf("credential = %+v", act.Credential)
		}
	})

	t.Run("owner A before peer B rejected", func(t *testing.T) {
		f := newServiceFixture(t, testConfig())
		_, _, res := mintAndRedeem(t, f, "peer-a")
		p, err := f.store.Pairings().GetPairing(context.Background(), res.PairingID)
		if err != nil {
			t.Fatalf("get pairing: %v", err)
		}
		sig := ed25519.Sign(f.ownerPriv, approvalMessage(p, domain.ActorOwnerA))
		if _, err := f.svc.ApproveOwnerA(context.Background(), res.PairingID, res.PeerBFingerprint, "guard-token", sig); !errors.Is(err, domain.ErrInvalidState) {
			t.Fatalf("err = %v, want invalid state", err)
		}
	})

	t.Run("fingerprint mismatch rejected", func(t *testing.T) {
		f := newServiceFixture(t, testConfig())
		_, peerPriv, res := mintAndRedeem(t, f, "peer-a")
		bp, err := f.store.Pairings().GetPairing(context.Background(), res.PairingID)
		if err != nil {
			t.Fatalf("get pairing: %v", err)
		}
		bSig := ed25519.Sign(peerPriv, approvalMessage(bp, domain.ActorOwnerB))
		if err := f.svc.ApproveLocalB(context.Background(), res.PairingID, res.OwnerAFingerprint, bSig); err != nil {
			t.Fatalf("approve-local B: %v", err)
		}
		p, err := f.store.Pairings().GetPairing(context.Background(), res.PairingID)
		if err != nil {
			t.Fatalf("get pairing: %v", err)
		}
		aSig := ed25519.Sign(f.ownerPriv, approvalMessage(p, domain.ActorOwnerA))
		if _, err := f.svc.ApproveOwnerA(context.Background(), res.PairingID, "wrong-fingerprint", "guard-token", aSig); !errors.Is(err, domain.ErrUnauthorized) {
			t.Fatalf("err = %v, want unauthorized", err)
		}
	})

	t.Run("live guard failure rejected", func(t *testing.T) {
		f := newServiceFixture(t, testConfig())
		_, peerPriv, res := mintAndRedeem(t, f, "peer-a")
		bp, err := f.store.Pairings().GetPairing(context.Background(), res.PairingID)
		if err != nil {
			t.Fatalf("get pairing: %v", err)
		}
		bSig := ed25519.Sign(peerPriv, approvalMessage(bp, domain.ActorOwnerB))
		if err := f.svc.ApproveLocalB(context.Background(), res.PairingID, res.OwnerAFingerprint, bSig); err != nil {
			t.Fatalf("approve-local B: %v", err)
		}
		f.guard.allow = false
		p, err := f.store.Pairings().GetPairing(context.Background(), res.PairingID)
		if err != nil {
			t.Fatalf("get pairing: %v", err)
		}
		aSig := ed25519.Sign(f.ownerPriv, approvalMessage(p, domain.ActorOwnerA))
		if _, err := f.svc.ApproveOwnerA(context.Background(), res.PairingID, res.PeerBFingerprint, "guard-token", aSig); !errors.Is(err, domain.ErrUnauthorized) {
			t.Fatalf("err = %v, want unauthorized", err)
		}
	})

	t.Run("nil guard fails closed", func(t *testing.T) {
		st := inmem.New()
		ownerPub, ownerPriv := seedOwnerWithKey(t, st, testOwnerID)
		clock := domain.NewManualClock(time.Now())
		svc, err := NewService(st, clock, Ed25519Verifier{}, nil, NewStoreKeyring(st), randomGrantSecret(t), testConfig())
		if err != nil {
			t.Fatalf("new service: %v", err)
		}
		f := &serviceFixture{store: st, clock: clock, svc: svc, ownerPub: ownerPub, ownerPriv: ownerPriv}
		_, peerPriv, res := mintAndRedeem(t, f, "peer-a")
		bp, err := f.store.Pairings().GetPairing(context.Background(), res.PairingID)
		if err != nil {
			t.Fatalf("get pairing: %v", err)
		}
		bSig := ed25519.Sign(peerPriv, approvalMessage(bp, domain.ActorOwnerB))
		if err := f.svc.ApproveLocalB(context.Background(), res.PairingID, res.OwnerAFingerprint, bSig); err != nil {
			t.Fatalf("approve-local B: %v", err)
		}
		p, err := f.store.Pairings().GetPairing(context.Background(), res.PairingID)
		if err != nil {
			t.Fatalf("get pairing: %v", err)
		}
		aSig := ed25519.Sign(f.ownerPriv, approvalMessage(p, domain.ActorOwnerA))
		if _, err := f.svc.ApproveOwnerA(context.Background(), res.PairingID, res.PeerBFingerprint, "guard-token", aSig); !errors.Is(err, domain.ErrUnauthorized) {
			t.Fatalf("err = %v, want unauthorized (nil guard must fail closed)", err)
		}
	})

	t.Run("bad signature rejected", func(t *testing.T) {
		f := newServiceFixture(t, testConfig())
		_, peerPriv, res := mintAndRedeem(t, f, "peer-a")
		bp, err := f.store.Pairings().GetPairing(context.Background(), res.PairingID)
		if err != nil {
			t.Fatalf("get pairing: %v", err)
		}
		bSig := ed25519.Sign(peerPriv, approvalMessage(bp, domain.ActorOwnerB))
		if err := f.svc.ApproveLocalB(context.Background(), res.PairingID, res.OwnerAFingerprint, bSig); err != nil {
			t.Fatalf("approve-local B: %v", err)
		}
		_, otherPriv, err := ed25519.GenerateKey(rand.Reader)
		if err != nil {
			t.Fatalf("gen key: %v", err)
		}
		p, err := f.store.Pairings().GetPairing(context.Background(), res.PairingID)
		if err != nil {
			t.Fatalf("get pairing: %v", err)
		}
		aSig := ed25519.Sign(otherPriv, approvalMessage(p, domain.ActorOwnerA)) // wrong key
		if _, err := f.svc.ApproveOwnerA(context.Background(), res.PairingID, res.PeerBFingerprint, "guard-token", aSig); !errors.Is(err, domain.ErrUnauthorized) {
			t.Fatalf("err = %v, want unauthorized", err)
		}
	})

	t.Run("duplicate approval rejected", func(t *testing.T) {
		f := newServiceFixture(t, testConfig())
		_, peerPriv, res := mintAndRedeem(t, f, "peer-a")
		approveBoth(t, f, peerPriv, res)
		p, err := f.store.Pairings().GetPairing(context.Background(), res.PairingID)
		if err != nil {
			t.Fatalf("get pairing: %v", err)
		}
		aSig := ed25519.Sign(f.ownerPriv, approvalMessage(p, domain.ActorOwnerA))
		if _, err := f.svc.ApproveOwnerA(context.Background(), res.PairingID, res.PeerBFingerprint, "guard-token", aSig); !errors.Is(err, domain.ErrInvalidState) {
			t.Fatalf("err = %v, want invalid state (pairing already active)", err)
		}
	})
}

// --- RejectPairing ---

func TestRejectPairing(t *testing.T) {
	t.Run("happy path", func(t *testing.T) {
		f := newServiceFixture(t, testConfig())
		_, _, res := mintAndRedeem(t, f, "peer-a")
		before := f.store.AuditLen()
		if err := f.svc.RejectPairing(context.Background(), res.PairingID, domain.ActorOwnerA, "not needed"); err != nil {
			t.Fatalf("RejectPairing: %v", err)
		}
		p, err := f.store.Pairings().GetPairing(context.Background(), res.PairingID)
		if err != nil {
			t.Fatalf("get pairing: %v", err)
		}
		if p.State != domain.PairingRejected {
			t.Fatalf("pairing state = %s, want rejected", p.State)
		}
		peer, err := f.store.Peers().GetPeer(context.Background(), res.PeerID)
		if err != nil {
			t.Fatalf("get peer: %v", err)
		}
		if peer.Status != domain.PeerRejected {
			t.Fatalf("peer status = %s, want rejected", peer.Status)
		}
		if f.store.AuditLen() != before+1 {
			t.Fatalf("expected an audit event for the rejection")
		}
	})

	t.Run("unknown pairing", func(t *testing.T) {
		f := newServiceFixture(t, testConfig())
		if err := f.svc.RejectPairing(context.Background(), "pair_does_not_exist", domain.ActorOwnerA, "r"); !errors.Is(err, domain.ErrNotFound) {
			t.Fatalf("err = %v, want not found", err)
		}
	})
}

// --- RevokePeer ---

func TestRevokePeer(t *testing.T) {
	t.Run("happy path revokes the peer, its challenges and the live connection", func(t *testing.T) {
		f := newServiceFixture(t, testConfig())
		peer, peerPriv := activePeer(t, f, "peer-a")
		closer := &recordingConnectionCloser{result: true}
		f.svc.SetConnectionCloser(closer)

		ch, err := f.svc.IssueChallenge(context.Background(), peer.ID)
		if err != nil {
			t.Fatalf("issue challenge: %v", err)
		}

		before := f.store.AuditLen()
		if err := f.svc.RevokePeer(context.Background(), peer.ID, domain.ActorOwnerA, "compromised"); err != nil {
			t.Fatalf("RevokePeer: %v", err)
		}
		if f.store.AuditLen() != before+1 {
			t.Fatalf("expected one audit event for the revoke")
		}
		got, err := f.store.Peers().GetPeer(context.Background(), peer.ID)
		if err != nil {
			t.Fatalf("get peer: %v", err)
		}
		if got.Status != domain.PeerRevoked || got.RevokedAt == nil {
			t.Fatalf("peer = %+v, want revoked with RevokedAt set", got)
		}
		if bytes.Equal(got.PublicKey, peer.PublicKey) || len(got.PublicKey) != ed25519.PublicKeySize {
			t.Fatalf("public key still usable after revoke")
		}
		for _, b := range got.PublicKey {
			if b != 0 {
				t.Fatal("revoked public key must be wiped")
			}
		}
		if closer.callCount() != 1 {
			t.Fatalf("connection closer calls = %d, want 1", closer.callCount())
		}
		// The outstanding challenge nonce must no longer be usable.
		sig := ed25519.Sign(peerPriv, peerAuthMessage(peer.ID, ch.Nonce))
		if err := f.svc.VerifyChallengeResponse(context.Background(), peer.ID, ch.Nonce, sig); !errors.Is(err, domain.ErrUnauthorized) {
			t.Fatalf("post-revoke challenge err = %v, want unauthorized", err)
		}
	})

	t.Run("unknown peer", func(t *testing.T) {
		f := newServiceFixture(t, testConfig())
		if err := f.svc.RevokePeer(context.Background(), "peer_does_not_exist", domain.ActorOwnerA, "r"); !errors.Is(err, domain.ErrNotFound) {
			t.Fatalf("err = %v, want not found", err)
		}
	})

	t.Run("works without a connection closer configured", func(t *testing.T) {
		f := newServiceFixture(t, testConfig())
		peer, _ := activePeer(t, f, "peer-a")
		if err := f.svc.RevokePeer(context.Background(), peer.ID, domain.ActorOwnerA, "r"); err != nil {
			t.Fatalf("RevokePeer without closer: %v", err)
		}
	})
}

// --- UpdatePeerDescription ---

func TestUpdatePeerDescription(t *testing.T) {
	t.Run("sets and clears the description", func(t *testing.T) {
		f := newServiceFixture(t, testConfig())
		peer, _ := activePeer(t, f, "peer-a")

		updated, err := f.svc.UpdatePeerDescription(context.Background(), peer.ID, "paham database")
		if err != nil {
			t.Fatalf("UpdatePeerDescription: %v", err)
		}
		if updated.Description == nil || *updated.Description != "paham database" {
			t.Fatalf("description = %v, want set", updated.Description)
		}
		got, err := f.store.Peers().GetPeer(context.Background(), peer.ID)
		if err != nil {
			t.Fatalf("get peer: %v", err)
		}
		if got.Description == nil || *got.Description != "paham database" {
			t.Fatalf("stored description = %v, want set", got.Description)
		}

		cleared, err := f.svc.UpdatePeerDescription(context.Background(), peer.ID, "   ")
		if err != nil {
			t.Fatalf("clear UpdatePeerDescription: %v", err)
		}
		if cleared.Description != nil {
			t.Fatalf("description = %v, want nil after clearing", cleared.Description)
		}
	})

	t.Run("unknown peer", func(t *testing.T) {
		f := newServiceFixture(t, testConfig())
		if _, err := f.svc.UpdatePeerDescription(context.Background(), "peer_does_not_exist", "x"); !errors.Is(err, domain.ErrNotFound) {
			t.Fatalf("err = %v, want not found", err)
		}
	})
}

func TestUpdatePeerProfile(t *testing.T) {
	f := newServiceFixture(t, testConfig())
	ctx := context.Background()
	peer, _ := activePeer(t, f, "peer-a")

	if _, err := f.svc.UpdatePeerDisplayName(ctx, peer.ID, "Kantor Jakarta"); err != nil {
		t.Fatalf("rename: %v", err)
	}
	if _, err := f.svc.UpdatePeerTags(ctx, peer.ID, []string{"finance", "id"}); err != nil {
		t.Fatalf("tags: %v", err)
	}
	got, _ := f.store.Peers().GetPeer(ctx, peer.ID)
	if got.DisplayName == nil || *got.DisplayName != "Kantor Jakarta" || len(got.Tags) != 2 {
		t.Fatalf("stored profile = %v %v", got.DisplayName, got.Tags)
	}
	cleared, err := f.svc.UpdatePeerDisplayName(ctx, peer.ID, "  ")
	if err != nil || cleared.DisplayName != nil {
		t.Fatalf("blank must clear: %v %v", err, cleared.DisplayName)
	}
	if _, err := f.svc.UpdatePeerTags(ctx, "peer_does_not_exist", nil); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("unknown peer tags err = %v", err)
	}
}

// --- IssueChallenge ---

func TestIssueChallenge(t *testing.T) {
	t.Run("unknown peer", func(t *testing.T) {
		f := newServiceFixture(t, testConfig())
		if _, err := f.svc.IssueChallenge(context.Background(), "peer_does_not_exist"); !errors.Is(err, domain.ErrNotFound) {
			t.Fatalf("err = %v, want not found", err)
		}
	})

	t.Run("revoked peer rejected", func(t *testing.T) {
		f := newServiceFixture(t, testConfig())
		peer, _ := activePeer(t, f, "peer-a")
		if err := f.svc.RevokePeer(context.Background(), peer.ID, domain.ActorOwnerA, "r"); err != nil {
			t.Fatalf("revoke: %v", err)
		}
		if _, err := f.svc.IssueChallenge(context.Background(), peer.ID); !errors.Is(err, domain.ErrRevoked) {
			t.Fatalf("err = %v, want revoked", err)
		}
	})

	t.Run("non-active status rejected", func(t *testing.T) {
		f := newServiceFixture(t, testConfig())
		_, _, res := mintAndRedeem(t, f, "peer-a") // peer is pending_b, not active/offline
		if _, err := f.svc.IssueChallenge(context.Background(), res.PeerID); !errors.Is(err, domain.ErrInvalidState) {
			t.Fatalf("err = %v, want invalid state", err)
		}
	})

	t.Run("offline peer is allowed", func(t *testing.T) {
		f := newServiceFixture(t, testConfig())
		peer, _ := activePeer(t, f, "peer-a")
		if err := f.store.Peers().UpdatePeerStatus(context.Background(), peer.ID, domain.PeerOffline); err != nil {
			t.Fatalf("set offline: %v", err)
		}
		if _, err := f.svc.IssueChallenge(context.Background(), peer.ID); err != nil {
			t.Fatalf("IssueChallenge for offline peer: %v", err)
		}
	})
}

// --- VerifyChallengeResponse ---

func TestVerifyChallengeResponse(t *testing.T) {
	t.Run("happy path updates last seen", func(t *testing.T) {
		f := newServiceFixture(t, testConfig())
		peer, peerPriv := activePeer(t, f, "peer-a")
		ch, err := f.svc.IssueChallenge(context.Background(), peer.ID)
		if err != nil {
			t.Fatalf("issue challenge: %v", err)
		}
		sig := ed25519.Sign(peerPriv, peerAuthMessage(peer.ID, ch.Nonce))
		if err := f.svc.VerifyChallengeResponse(context.Background(), peer.ID, ch.Nonce, sig); err != nil {
			t.Fatalf("VerifyChallengeResponse: %v", err)
		}
		got, err := f.store.Peers().GetPeer(context.Background(), peer.ID)
		if err != nil {
			t.Fatalf("get peer: %v", err)
		}
		if got.LastSeenAt == nil {
			t.Fatalf("LastSeenAt was not stamped")
		}
	})

	t.Run("unknown nonce rejected", func(t *testing.T) {
		f := newServiceFixture(t, testConfig())
		peer, peerPriv := activePeer(t, f, "peer-a")
		fakeNonce := make([]byte, 32)
		sig := ed25519.Sign(peerPriv, peerAuthMessage(peer.ID, fakeNonce))
		if err := f.svc.VerifyChallengeResponse(context.Background(), peer.ID, fakeNonce, sig); !errors.Is(err, domain.ErrUnauthorized) {
			t.Fatalf("err = %v, want unauthorized", err)
		}
	})

	t.Run("expired nonce rejected", func(t *testing.T) {
		f := newServiceFixture(t, testConfig())
		peer, peerPriv := activePeer(t, f, "peer-a")
		ch, err := f.svc.IssueChallenge(context.Background(), peer.ID)
		if err != nil {
			t.Fatalf("issue challenge: %v", err)
		}
		f.clock.Advance(2 * time.Minute) // past the 1m ChallengeTTL
		sig := ed25519.Sign(peerPriv, peerAuthMessage(peer.ID, ch.Nonce))
		if err := f.svc.VerifyChallengeResponse(context.Background(), peer.ID, ch.Nonce, sig); !errors.Is(err, domain.ErrExpired) {
			t.Fatalf("err = %v, want expired", err)
		}
	})

	t.Run("wrong signature rejected", func(t *testing.T) {
		f := newServiceFixture(t, testConfig())
		peer, _ := activePeer(t, f, "peer-a")
		ch, err := f.svc.IssueChallenge(context.Background(), peer.ID)
		if err != nil {
			t.Fatalf("issue challenge: %v", err)
		}
		_, otherPriv, err := ed25519.GenerateKey(rand.Reader)
		if err != nil {
			t.Fatalf("gen key: %v", err)
		}
		sig := ed25519.Sign(otherPriv, peerAuthMessage(peer.ID, ch.Nonce))
		if err := f.svc.VerifyChallengeResponse(context.Background(), peer.ID, ch.Nonce, sig); !errors.Is(err, domain.ErrUnauthorized) {
			t.Fatalf("err = %v, want unauthorized", err)
		}
	})

	t.Run("nonce is single use", func(t *testing.T) {
		f := newServiceFixture(t, testConfig())
		peer, peerPriv := activePeer(t, f, "peer-a")
		ch, err := f.svc.IssueChallenge(context.Background(), peer.ID)
		if err != nil {
			t.Fatalf("issue challenge: %v", err)
		}
		sig := ed25519.Sign(peerPriv, peerAuthMessage(peer.ID, ch.Nonce))
		if err := f.svc.VerifyChallengeResponse(context.Background(), peer.ID, ch.Nonce, sig); err != nil {
			t.Fatalf("first verify: %v", err)
		}
		if err := f.svc.VerifyChallengeResponse(context.Background(), peer.ID, ch.Nonce, sig); !errors.Is(err, domain.ErrUnauthorized) {
			t.Fatalf("replay err = %v, want unauthorized", err)
		}
	})

	t.Run("revoked peer's outstanding nonce is gone", func(t *testing.T) {
		f := newServiceFixture(t, testConfig())
		peer, peerPriv := activePeer(t, f, "peer-a")
		ch, err := f.svc.IssueChallenge(context.Background(), peer.ID)
		if err != nil {
			t.Fatalf("issue challenge: %v", err)
		}
		if err := f.svc.RevokePeer(context.Background(), peer.ID, domain.ActorOwnerA, "r"); err != nil {
			t.Fatalf("revoke: %v", err)
		}
		sig := ed25519.Sign(peerPriv, peerAuthMessage(peer.ID, ch.Nonce))
		if err := f.svc.VerifyChallengeResponse(context.Background(), peer.ID, ch.Nonce, sig); !errors.Is(err, domain.ErrUnauthorized) {
			t.Fatalf("err = %v, want unauthorized", err)
		}
	})
}

// --- IssueInitiationGrant / VerifyGrant / VerifyGrantForClarification ---

func TestInitiationGrant(t *testing.T) {
	t.Run("happy path mints and spends a single action", func(t *testing.T) {
		f := newServiceFixture(t, testConfig())
		g, err := f.svc.IssueInitiationGrant(context.Background(), "owner-origin-1", "peer_x", "conv_1", "req_1")
		if err != nil {
			t.Fatalf("IssueInitiationGrant: %v", err)
		}
		if g.Token == "" {
			t.Fatalf("grant token is empty")
		}
		if err := f.svc.VerifyGrant(context.Background(), g.Token, "peer_x", "conv_1", "req_1"); err != nil {
			t.Fatalf("first VerifyGrant: %v", err)
		}
		if err := f.svc.VerifyGrant(context.Background(), g.Token, "peer_x", "conv_1", "req_1"); !errors.Is(err, domain.ErrUnauthorized) {
			t.Fatalf("second VerifyGrant err = %v, want unauthorized (already spent)", err)
		}
	})

	t.Run("clarification check does not consume the grant", func(t *testing.T) {
		f := newServiceFixture(t, testConfig())
		g, err := f.svc.IssueInitiationGrant(context.Background(), "owner-origin-1", "peer_x", "conv_1", "req_1")
		if err != nil {
			t.Fatalf("IssueInitiationGrant: %v", err)
		}
		for i := 0; i < 3; i++ {
			if err := f.svc.VerifyGrantForClarification(context.Background(), g.Token, "peer_x", "conv_1", "req_1"); err != nil {
				t.Fatalf("VerifyGrantForClarification iteration %d: %v", i, err)
			}
		}
		if err := f.svc.VerifyGrant(context.Background(), g.Token, "peer_x", "conv_1", "req_1"); err != nil {
			t.Fatalf("spending VerifyGrant: %v", err)
		}
		if err := f.svc.VerifyGrantForClarification(context.Background(), g.Token, "peer_x", "conv_1", "req_1"); !errors.Is(err, domain.ErrUnauthorized) {
			t.Fatalf("err after spend = %v, want unauthorized", err)
		}
	})

	t.Run("scope mismatch rejected", func(t *testing.T) {
		f := newServiceFixture(t, testConfig())
		g, err := f.svc.IssueInitiationGrant(context.Background(), "owner-origin-1", "peer_x", "conv_1", "req_1")
		if err != nil {
			t.Fatalf("IssueInitiationGrant: %v", err)
		}
		if err := f.svc.VerifyGrant(context.Background(), g.Token, "peer_y", "conv_1", "req_1"); !errors.Is(err, domain.ErrUnauthorized) {
			t.Fatalf("err = %v, want unauthorized", err)
		}
	})

	t.Run("expired grant rejected", func(t *testing.T) {
		f := newServiceFixture(t, testConfig())
		g, err := f.svc.IssueInitiationGrant(context.Background(), "owner-origin-1", "peer_x", "conv_1", "req_1")
		if err != nil {
			t.Fatalf("IssueInitiationGrant: %v", err)
		}
		f.clock.Advance(2 * time.Minute) // past the 1m GrantTTL
		if err := f.svc.VerifyGrant(context.Background(), g.Token, "peer_x", "conv_1", "req_1"); !errors.Is(err, domain.ErrExpired) {
			t.Fatalf("err = %v, want expired", err)
		}
	})

	t.Run("malformed token rejected", func(t *testing.T) {
		f := newServiceFixture(t, testConfig())
		if err := f.svc.VerifyGrant(context.Background(), "not-a-grant-token", "peer_x", "conv_1", "req_1"); !errors.Is(err, domain.ErrUnauthorized) {
			t.Fatalf("err = %v, want unauthorized", err)
		}
	})

	t.Run("issue rejects missing binding fields", func(t *testing.T) {
		f := newServiceFixture(t, testConfig())
		if _, err := f.svc.IssueInitiationGrant(context.Background(), "", "peer_x", "conv_1", "req_1"); !errors.Is(err, domain.ErrValidation) {
			t.Fatalf("err = %v, want validation", err)
		}
	})
}

// --- small pure-function helpers ---

func TestStateErr(t *testing.T) {
	if !errors.Is(stateErr(reasonPairingExpired), domain.ErrExpired) {
		t.Fatalf("stateErr(reasonPairingExpired) should be ErrExpired")
	}
	if !errors.Is(stateErr(reasonPairingState), domain.ErrInvalidState) {
		t.Fatalf("stateErr(reasonPairingState) should be ErrInvalidState")
	}
}

// A service derived with WithOwnerAuth must share challenge/grant state with
// its parent: a revoke through the derived (admin-listener) service has to
// invalidate a challenge the parent (peer WSS path) already issued.
func TestWithOwnerAuthSharesChallengeState(t *testing.T) {
	f := newServiceFixture(t, Config{})
	ctx := context.Background()
	peerPub, peerPriv, res := mintAndRedeem(t, f, "shared")
	act := approveBoth(t, f, peerPriv, res)
	_ = peerPub

	derived := f.svc.WithOwnerAuth(&fakeGuard{allow: true}, NewStoreKeyring(f.store))
	if derived.challenges != f.svc.challenges || derived.grants != f.svc.grants {
		t.Fatal("derived service does not share challenge/grant stores")
	}
	ch, err := f.svc.IssueChallenge(ctx, act.Peer.ID)
	if err != nil {
		t.Fatalf("issue challenge: %v", err)
	}
	if err := derived.RevokePeer(ctx, act.Peer.ID, domain.ActorOwnerA, "test"); err != nil {
		t.Fatalf("revoke: %v", err)
	}
	sig := ed25519.Sign(peerPriv, peerAuthMessage(act.Peer.ID, ch.Nonce))
	if err := f.svc.VerifyChallengeResponse(ctx, act.Peer.ID, ch.Nonce, sig); err == nil {
		t.Fatal("challenge issued before the revoke still verifies")
	}
}

type recCleaner struct{ keys []string }

func (r *recCleaner) Delete(_ context.Context, key string) error {
	r.keys = append(r.keys, key)
	return nil
}

func TestPurgePeerDeletesBlobsAfterTheRows(t *testing.T) {
	f := newServiceFixture(t, Config{})
	ctx := context.Background()
	now := time.Now().UTC()
	peer, err := f.store.Peers().CreatePeer(ctx, domain.Peer{
		ID: "peer_blob", OwnerID: testOwnerID, PublicKey: []byte{1}, Status: domain.PeerActive, CreatedAt: now,
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.store.Attachments().CreateAttachment(ctx, domain.Attachment{
		ID: "att_blob", OwnerID: testOwnerID, PeerID: peer.ID, BlobKey: "blob-key",
		Status: domain.AttachmentStored, CreatedAt: now, ExpiresAt: now.Add(time.Hour),
	}); err != nil {
		t.Fatal(err)
	}
	cleaner := &recCleaner{}
	f.svc.SetBlobCleaner(cleaner)
	if err := f.store.Peers().RevokePeer(ctx, peer.ID, now); err != nil {
		t.Fatal(err)
	}
	if err := f.svc.PurgePeer(ctx, testOwnerID, peer.ID, "done"); err != nil {
		t.Fatal(err)
	}
	if len(cleaner.keys) != 1 || cleaner.keys[0] != "blob-key" {
		t.Fatalf("deleted blobs %v", cleaner.keys)
	}
}
