package enrollment

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"testing"
	"time"

	"github.com/openclaw/superlink/hub/internal/domain"
	"github.com/openclaw/superlink/hub/internal/storage/inmem"
)

func TestStoreKeyringOwnerPublicKey(t *testing.T) {
	t.Run("unknown owner", func(t *testing.T) {
		st := inmem.New()
		k := NewStoreKeyring(st)
		if _, ok := k.OwnerPublicKey(context.Background(), "own_missing"); ok {
			t.Fatalf("ok = true, want false for an unknown owner")
		}
	})

	t.Run("owner with no active key", func(t *testing.T) {
		st := inmem.New()
		ctx := context.Background()
		if _, err := st.Owners().CreateOwner(ctx, domain.Owner{ID: "own_1", Status: domain.OwnerActive, CreatedAt: time.Now()}); err != nil {
			t.Fatalf("create owner: %v", err)
		}
		k := NewStoreKeyring(st)
		if _, ok := k.OwnerPublicKey(ctx, "own_1"); ok {
			t.Fatalf("ok = true, want false when no key is registered")
		}
	})

	t.Run("owner with an active key", func(t *testing.T) {
		st := inmem.New()
		ctx := context.Background()
		if _, err := st.Owners().CreateOwner(ctx, domain.Owner{ID: "own_1", Status: domain.OwnerActive, CreatedAt: time.Now()}); err != nil {
			t.Fatalf("create owner: %v", err)
		}
		pub, _, err := ed25519.GenerateKey(rand.Reader)
		if err != nil {
			t.Fatalf("generate key: %v", err)
		}
		if _, err := st.Owners().AddOwnerKey(ctx, domain.OwnerKey{
			ID:             domain.NewID(domain.PrefixOwnerKey),
			OwnerID:        "own_1",
			PublicKey:      pub,
			KeyFingerprint: Fingerprint(pub),
			Active:         true,
			CreatedAt:      time.Now(),
		}); err != nil {
			t.Fatalf("add owner key: %v", err)
		}
		k := NewStoreKeyring(st)
		got, ok := k.OwnerPublicKey(ctx, "own_1")
		if !ok {
			t.Fatalf("ok = false, want true")
		}
		if string(got) != string(pub) {
			t.Fatalf("public key mismatch: got %x, want %x", got, pub)
		}
	})

	t.Run("active key with empty bytes fails closed", func(t *testing.T) {
		st := inmem.New()
		ctx := context.Background()
		if _, err := st.Owners().CreateOwner(ctx, domain.Owner{ID: "own_1", Status: domain.OwnerActive, CreatedAt: time.Now()}); err != nil {
			t.Fatalf("create owner: %v", err)
		}
		if _, err := st.Owners().AddOwnerKey(ctx, domain.OwnerKey{
			ID:             domain.NewID(domain.PrefixOwnerKey),
			OwnerID:        "own_1",
			PublicKey:      []byte{},
			KeyFingerprint: "fp",
			Active:         true,
			CreatedAt:      time.Now(),
		}); err != nil {
			t.Fatalf("add owner key: %v", err)
		}
		k := NewStoreKeyring(st)
		if _, ok := k.OwnerPublicKey(ctx, "own_1"); ok {
			t.Fatalf("ok = true, want false for an empty public key")
		}
	})

	t.Run("key rotation returns the newly active key", func(t *testing.T) {
		st := inmem.New()
		ctx := context.Background()
		if _, err := st.Owners().CreateOwner(ctx, domain.Owner{ID: "own_1", Status: domain.OwnerActive, CreatedAt: time.Now()}); err != nil {
			t.Fatalf("create owner: %v", err)
		}
		pub1, _, err := ed25519.GenerateKey(rand.Reader)
		if err != nil {
			t.Fatalf("generate key 1: %v", err)
		}
		pub2, _, err := ed25519.GenerateKey(rand.Reader)
		if err != nil {
			t.Fatalf("generate key 2: %v", err)
		}
		if _, err := st.Owners().AddOwnerKey(ctx, domain.OwnerKey{
			ID: domain.NewID(domain.PrefixOwnerKey), OwnerID: "own_1", PublicKey: pub1,
			KeyFingerprint: Fingerprint(pub1), Active: true, CreatedAt: time.Now(),
		}); err != nil {
			t.Fatalf("add first key: %v", err)
		}
		if _, err := st.Owners().AddOwnerKey(ctx, domain.OwnerKey{
			ID: domain.NewID(domain.PrefixOwnerKey), OwnerID: "own_1", PublicKey: pub2,
			KeyFingerprint: Fingerprint(pub2), Active: true, CreatedAt: time.Now(),
		}); err != nil {
			t.Fatalf("add second key: %v", err)
		}
		k := NewStoreKeyring(st)
		got, ok := k.OwnerPublicKey(ctx, "own_1")
		if !ok {
			t.Fatalf("ok = false, want true")
		}
		if string(got) != string(pub2) {
			t.Fatalf("expected the rotated-in key to be active, got key matches pub1=%v pub2=%v", string(got) == string(pub1), string(got) == string(pub2))
		}
	})
}
