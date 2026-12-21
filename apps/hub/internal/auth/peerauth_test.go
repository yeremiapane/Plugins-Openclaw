package auth

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/openclaw/superlink/hub/internal/domain"
	"github.com/openclaw/superlink/hub/internal/enrollment"
)

// fakePeerRepo is a minimal in-memory domain.PeerRepo; only GetPeer matters
// to PeerAuthenticator, the rest are unused no-ops.
type fakePeerRepo struct {
	peers map[string]domain.Peer
}

func newFakePeerRepo(peers ...domain.Peer) *fakePeerRepo {
	m := make(map[string]domain.Peer, len(peers))
	for _, p := range peers {
		m[p.ID] = p
	}
	return &fakePeerRepo{peers: m}
}

func (f *fakePeerRepo) CreatePeer(_ context.Context, p domain.Peer) (domain.Peer, error) {
	f.peers[p.ID] = p
	return p, nil
}
func (f *fakePeerRepo) GetPeer(_ context.Context, id string) (domain.Peer, error) {
	p, ok := f.peers[id]
	if !ok {
		return domain.Peer{}, domain.ErrNotFound
	}
	return p, nil
}
func (f *fakePeerRepo) ListPeersByOwner(_ context.Context, _ string, _ ...domain.PeerStatus) ([]domain.Peer, error) {
	return nil, nil
}
func (f *fakePeerRepo) UpdatePeerStatus(_ context.Context, id string, status domain.PeerStatus) error {
	p, ok := f.peers[id]
	if !ok {
		return domain.ErrNotFound
	}
	p.Status = status
	f.peers[id] = p
	return nil
}
func (f *fakePeerRepo) SetLastSeen(_ context.Context, _ string, _ time.Time) error { return nil }
func (f *fakePeerRepo) RevokePeer(_ context.Context, _ string, _ time.Time) error  { return nil }
func (f *fakePeerRepo) PurgeRevokedPeer(context.Context, string) error             { return nil }
func (f *fakePeerRepo) UpdatePeerDescription(_ context.Context, _ string, _ *string) error {
	return nil
}

func (f *fakePeerRepo) UpdatePeerDisplayName(context.Context, string, *string) error { return nil }
func (f *fakePeerRepo) UpdatePeerTags(context.Context, string, []string) error       { return nil }
func (f *fakePeerRepo) SetPeerAutostart(context.Context, string, bool) error         { return nil }
func (f *fakePeerRepo) SetPeerServiceState(context.Context, string, string) error    { return nil }

var _ domain.PeerRepo = (*fakePeerRepo)(nil)

type peerAuthFixture struct {
	peerID string
	signer enrollment.Ed25519Signer
	peers  *fakePeerRepo
	nonces *nonceStore
	clock  *domain.ManualClock
	auth   *PeerAuthenticator
}

func newPeerAuthFixture(t *testing.T, status domain.PeerStatus) peerAuthFixture {
	t.Helper()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("GenerateKey: %v", err)
	}
	peerID := "peer_1"
	peers := newFakePeerRepo(domain.Peer{ID: peerID, OwnerID: "own_1", PublicKey: pub, Status: status})
	nonces := &nonceStore{seen: map[string]time.Time{}}
	clock := domain.NewManualClock(time.Now())
	a := NewPeerAuthenticator(peers, nonces, enrollment.Ed25519Verifier{}, clock, 2*time.Minute, 1<<20)
	return peerAuthFixture{
		peerID: peerID,
		signer: enrollment.NewEd25519Signer(priv),
		peers:  peers,
		nonces: nonces,
		clock:  clock,
		auth:   a,
	}
}

func (f peerAuthFixture) signedRequest(t *testing.T, method, path string, body []byte, issuedAt time.Time) *http.Request {
	t.Helper()
	r := httptest.NewRequest(method, path, io.NopCloser(strings.NewReader(string(body))))
	sum := sha256.Sum256(body)
	msg := PeerAuthMessage(f.peerID, method, r.URL.Path, r.URL.RawQuery, sum[:], issuedAt.Unix())
	sig := f.signer.Sign(msg)
	r.Header.Set(HeaderPeerID, f.peerID)
	r.Header.Set(HeaderPeerTimestamp, strconv.FormatInt(issuedAt.Unix(), 10))
	r.Header.Set(HeaderPeerSignature, base64.StdEncoding.EncodeToString(sig))
	return r
}

func TestPeerAuthMessageIsDeterministicAndPositional(t *testing.T) {
	body := sha256.Sum256([]byte("body"))
	m1 := PeerAuthMessage("peer_1", "POST", "/v1/peer-attachments", "", body[:], 1000)
	m2 := PeerAuthMessage("peer_1", "POST", "/v1/peer-attachments", "", body[:], 1000)
	if string(m1) != string(m2) {
		t.Fatalf("PeerAuthMessage must be deterministic for identical inputs")
	}
	m3 := PeerAuthMessage("peer_2", "POST", "/v1/peer-attachments", "", body[:], 1000)
	if string(m1) == string(m3) {
		t.Fatalf("PeerAuthMessage must depend on peerID")
	}
	m4 := PeerAuthMessage("peer_1", "GET", "/v1/peer/skill-commands/pending", "runtime=hermes", body[:], 1000)
	m5 := PeerAuthMessage("peer_1", "GET", "/v1/peer/skill-commands/pending", "runtime=openclaw", body[:], 1000)
	if string(m4) == string(m5) {
		t.Fatalf("PeerAuthMessage must depend on the query string")
	}
}

func TestPeerAuthenticatorRejectsARewrittenRuntimeQuery(t *testing.T) {
	f := newPeerAuthFixture(t, domain.PeerActive)
	signed := f.signedRequest(t, http.MethodGet, "/v1/peer/skill-commands/pending?runtime=openclaw", nil, f.clock.Now())
	swapped := f.signedRequest(t, http.MethodGet, "/v1/peer/skill-commands/pending?runtime=openclaw", nil, f.clock.Now().Add(-time.Second))
	swapped.URL.RawQuery = "runtime=hermes"
	if _, err := f.auth.Authenticate(swapped); err == nil {
		t.Fatal("a rewritten runtime query must not authenticate")
	}
	if _, err := f.auth.Authenticate(signed); err != nil {
		t.Fatalf("matching query: %v", err)
	}
}

type readFlag struct{ read bool }

func (r *readFlag) Read([]byte) (int, error) {
	r.read = true
	return 0, io.EOF
}

func TestPeerAuthenticatorDoesNotReadTheBodyForAnUnknownPeer(t *testing.T) {
	f := newPeerAuthFixture(t, domain.PeerActive)
	r := f.signedRequest(t, http.MethodPost, "/v1/peer/agents", []byte(`{"agents":[]}`), f.clock.Now())
	r.Header.Set(HeaderPeerID, "peer_missing")
	body := &readFlag{}
	r.Body = io.NopCloser(body)
	if _, err := f.auth.Authenticate(r); err != ErrPeerUnauthenticated {
		t.Fatalf("err = %v", err)
	}
	if body.read {
		t.Fatal("unknown peer caused the body to be read")
	}
}

func TestPeerAuthenticatorAcceptsAFreshValidRequestAndRestoresBody(t *testing.T) {
	f := newPeerAuthFixture(t, domain.PeerActive)
	body := []byte(`{"hello":"world"}`)
	r := f.signedRequest(t, http.MethodPost, "/v1/peer-attachments", body, f.clock.Now())

	gotPeerID, err := f.auth.Authenticate(r)
	if err != nil {
		t.Fatalf("Authenticate: %v", err)
	}
	if gotPeerID != f.peerID {
		t.Fatalf("peerID = %q, want %q", gotPeerID, f.peerID)
	}
	restored, err := io.ReadAll(r.Body)
	if err != nil {
		t.Fatalf("read restored body: %v", err)
	}
	if string(restored) != string(body) {
		t.Fatalf("restored body = %q, want %q", restored, body)
	}
}

func TestPeerAuthenticatorOfflinePeerIsAuthorized(t *testing.T) {
	f := newPeerAuthFixture(t, domain.PeerOffline)
	r := f.signedRequest(t, http.MethodPost, "/v1/peer-attachments", nil, f.clock.Now())
	if _, err := f.auth.Authenticate(r); err != nil {
		t.Fatalf("an offline-but-enrolled peer must still authenticate: %v", err)
	}
}

func TestPeerAuthenticatorRejections(t *testing.T) {
	t.Run("nil receiver fails closed", func(t *testing.T) {
		var a *PeerAuthenticator
		r := httptest.NewRequest(http.MethodGet, "/v1/x", nil)
		if _, err := a.Authenticate(r); err != ErrPeerUnauthenticated {
			t.Fatalf("err = %v, want ErrPeerUnauthenticated", err)
		}
	})

	t.Run("malformed peer id", func(t *testing.T) {
		f := newPeerAuthFixture(t, domain.PeerActive)
		r := f.signedRequest(t, http.MethodPost, "/v1/peer-attachments", nil, f.clock.Now())
		r.Header.Set(HeaderPeerID, "has a space")
		if _, err := f.auth.Authenticate(r); err != ErrPeerUnauthenticated {
			t.Fatalf("err = %v, want ErrPeerUnauthenticated", err)
		}
	})

	t.Run("missing timestamp", func(t *testing.T) {
		f := newPeerAuthFixture(t, domain.PeerActive)
		r := f.signedRequest(t, http.MethodPost, "/v1/peer-attachments", nil, f.clock.Now())
		r.Header.Del(HeaderPeerTimestamp)
		if _, err := f.auth.Authenticate(r); err != ErrPeerUnauthenticated {
			t.Fatalf("err = %v, want ErrPeerUnauthenticated", err)
		}
	})

	t.Run("malformed signature encoding", func(t *testing.T) {
		f := newPeerAuthFixture(t, domain.PeerActive)
		r := f.signedRequest(t, http.MethodPost, "/v1/peer-attachments", nil, f.clock.Now())
		r.Header.Set(HeaderPeerSignature, "not-valid-base64!!")
		if _, err := f.auth.Authenticate(r); err != ErrPeerUnauthenticated {
			t.Fatalf("err = %v, want ErrPeerUnauthenticated", err)
		}
	})

	t.Run("future timestamp beyond skew", func(t *testing.T) {
		f := newPeerAuthFixture(t, domain.PeerActive)
		r := f.signedRequest(t, http.MethodPost, "/v1/peer-attachments", nil, f.clock.Now().Add(time.Minute))
		if _, err := f.auth.Authenticate(r); err != ErrPeerUnauthenticated {
			t.Fatalf("err = %v, want ErrPeerUnauthenticated", err)
		}
	})

	t.Run("stale beyond ttl", func(t *testing.T) {
		f := newPeerAuthFixture(t, domain.PeerActive)
		r := f.signedRequest(t, http.MethodPost, "/v1/peer-attachments", nil, f.clock.Now())
		f.clock.Advance(3 * time.Minute)
		if _, err := f.auth.Authenticate(r); err != ErrPeerUnauthenticated {
			t.Fatalf("err = %v, want ErrPeerUnauthenticated", err)
		}
	})

	t.Run("body exceeds max body bytes", func(t *testing.T) {
		pub, priv, err := ed25519.GenerateKey(rand.Reader)
		if err != nil {
			t.Fatalf("GenerateKey: %v", err)
		}
		peerID := "peer_1"
		peers := newFakePeerRepo(domain.Peer{ID: peerID, OwnerID: "own_1", PublicKey: pub, Status: domain.PeerActive})
		nonces := &nonceStore{seen: map[string]time.Time{}}
		clock := domain.NewManualClock(time.Now())
		a := NewPeerAuthenticator(peers, nonces, enrollment.Ed25519Verifier{}, clock, 2*time.Minute, 4)
		signer := enrollment.NewEd25519Signer(priv)
		body := []byte("this body is longer than 4 bytes")
		sum := sha256.Sum256(body)
		msg := PeerAuthMessage(peerID, http.MethodPost, "/v1/peer-attachments", "", sum[:], clock.Now().Unix())
		sig := signer.Sign(msg)
		r := httptest.NewRequest(http.MethodPost, "/v1/peer-attachments", io.NopCloser(strings.NewReader(string(body))))
		r.Header.Set(HeaderPeerID, peerID)
		r.Header.Set(HeaderPeerTimestamp, strconv.FormatInt(clock.Now().Unix(), 10))
		r.Header.Set(HeaderPeerSignature, base64.StdEncoding.EncodeToString(sig))
		if _, err := a.Authenticate(r); err != ErrPeerUnauthenticated {
			t.Fatalf("err = %v, want ErrPeerUnauthenticated", err)
		}
	})

	t.Run("unknown peer", func(t *testing.T) {
		f := newPeerAuthFixture(t, domain.PeerActive)
		r := f.signedRequest(t, http.MethodPost, "/v1/peer-attachments", nil, f.clock.Now())
		r.Header.Set(HeaderPeerID, "peer_does_not_exist")
		if _, err := f.auth.Authenticate(r); err != ErrPeerUnauthenticated {
			t.Fatalf("err = %v, want ErrPeerUnauthenticated", err)
		}
	})

	for _, status := range []domain.PeerStatus{domain.PeerPendingB, domain.PeerPendingA, domain.PeerMutuallyVerified, domain.PeerRevoked, domain.PeerRejected} {
		t.Run("unauthorized status "+string(status), func(t *testing.T) {
			f := newPeerAuthFixture(t, status)
			r := f.signedRequest(t, http.MethodPost, "/v1/peer-attachments", nil, f.clock.Now())
			if _, err := f.auth.Authenticate(r); err != ErrPeerUnauthenticated {
				t.Fatalf("status %s: err = %v, want ErrPeerUnauthenticated", status, err)
			}
		})
	}

	t.Run("bad signature", func(t *testing.T) {
		f := newPeerAuthFixture(t, domain.PeerActive)
		r := f.signedRequest(t, http.MethodPost, "/v1/peer-attachments", []byte("original"), f.clock.Now())
		// Tamper with the body after signing so the body-bound signature no longer matches.
		r.Body = io.NopCloser(strings.NewReader("tampered"))
		if _, err := f.auth.Authenticate(r); err != ErrPeerUnauthenticated {
			t.Fatalf("err = %v, want ErrPeerUnauthenticated", err)
		}
	})

	t.Run("replayed signature is rejected", func(t *testing.T) {
		f := newPeerAuthFixture(t, domain.PeerActive)
		issuedAt := f.clock.Now()
		body := []byte("same body")
		r1 := f.signedRequest(t, http.MethodPost, "/v1/peer-attachments", body, issuedAt)
		if _, err := f.auth.Authenticate(r1); err != nil {
			t.Fatalf("first use: %v", err)
		}
		r2 := f.signedRequest(t, http.MethodPost, "/v1/peer-attachments", body, issuedAt)
		if _, err := f.auth.Authenticate(r2); err != ErrPeerUnauthenticated {
			t.Fatalf("replay err = %v, want ErrPeerUnauthenticated", err)
		}
	})
}
