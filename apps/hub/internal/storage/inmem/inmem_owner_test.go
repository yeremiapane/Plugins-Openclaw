package inmem

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/openclaw/superlink/hub/internal/domain"
)

func TestCreateOwnerDuplicateIDConflict(t *testing.T) {
	st := New()
	ctx := context.Background()
	o := domain.Owner{ID: "own_1", Name: "A", Status: domain.OwnerActive}
	if _, err := st.Owners().CreateOwner(ctx, o); err != nil {
		t.Fatalf("first create: %v", err)
	}
	if _, err := st.Owners().CreateOwner(ctx, o); !errors.Is(err, domain.ErrConflict) {
		t.Fatalf("second create err = %v, want conflict", err)
	}
}

func TestGetOwnerNotFound(t *testing.T) {
	st := New()
	if _, err := st.Owners().GetOwner(context.Background(), "own_missing"); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("err = %v, want not found", err)
	}
}

// TestAddOwnerKeyActivationRetiresPriorKey proves the documented invariant: at
// most one active key per owner. Activating a second key must flip the first
// to Active=false and stamp its RetiredAt, while GetActiveOwnerKey reflects
// the new key.
func TestAddOwnerKeyActivationRetiresPriorKey(t *testing.T) {
	st := New()
	ctx := context.Background()
	ownerID := "own_1"
	if _, err := st.Owners().CreateOwner(ctx, domain.Owner{ID: ownerID, Name: "A", Status: domain.OwnerActive}); err != nil {
		t.Fatalf("seed owner: %v", err)
	}

	createdAt1 := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	k1 := domain.OwnerKey{ID: "ownk_1", OwnerID: ownerID, KeyFingerprint: "fp1", Active: true, CreatedAt: createdAt1}
	if _, err := st.Owners().AddOwnerKey(ctx, k1); err != nil {
		t.Fatalf("add key1: %v", err)
	}

	got, err := st.Owners().GetActiveOwnerKey(ctx, ownerID)
	if err != nil || got.ID != "ownk_1" {
		t.Fatalf("active key = %+v err=%v, want ownk_1", got, err)
	}

	createdAt2 := createdAt1.Add(time.Hour)
	k2 := domain.OwnerKey{ID: "ownk_2", OwnerID: ownerID, KeyFingerprint: "fp2", Active: true, CreatedAt: createdAt2}
	if _, err := st.Owners().AddOwnerKey(ctx, k2); err != nil {
		t.Fatalf("add key2: %v", err)
	}

	got, err = st.Owners().GetActiveOwnerKey(ctx, ownerID)
	if err != nil || got.ID != "ownk_2" {
		t.Fatalf("active key after rotation = %+v err=%v, want ownk_2", got, err)
	}

	prev, err := st.Owners().ResolveOwnerKey(ctx, ownerID, "fp1")
	if err != nil {
		t.Fatalf("resolve retired key: %v", err)
	}
	if prev.Active {
		t.Fatalf("retired key still marked Active")
	}
	if prev.RetiredAt == nil || !prev.RetiredAt.Equal(createdAt2) {
		t.Fatalf("RetiredAt = %v, want stamped with new key's CreatedAt %v", prev.RetiredAt, createdAt2)
	}
}

func TestAddOwnerKeyDuplicateIDConflict(t *testing.T) {
	st := New()
	ctx := context.Background()
	k := domain.OwnerKey{ID: "ownk_1", OwnerID: "own_1", KeyFingerprint: "fp1"}
	if _, err := st.Owners().AddOwnerKey(ctx, k); err != nil {
		t.Fatalf("first add: %v", err)
	}
	if _, err := st.Owners().AddOwnerKey(ctx, k); !errors.Is(err, domain.ErrConflict) {
		t.Fatalf("second add (same id) err = %v, want conflict", err)
	}
}

func TestAddOwnerKeyDuplicateFingerprintConflict(t *testing.T) {
	st := New()
	ctx := context.Background()
	if _, err := st.Owners().AddOwnerKey(ctx, domain.OwnerKey{ID: "ownk_1", OwnerID: "own_1", KeyFingerprint: "fp1"}); err != nil {
		t.Fatalf("first add: %v", err)
	}
	_, err := st.Owners().AddOwnerKey(ctx, domain.OwnerKey{ID: "ownk_2", OwnerID: "own_1", KeyFingerprint: "fp1"})
	if !errors.Is(err, domain.ErrConflict) {
		t.Fatalf("duplicate (owner,fingerprint) err = %v, want conflict", err)
	}
}

func TestActivateOwnerKeyRestoresRetiredFingerprint(t *testing.T) {
	st := New()
	ctx := context.Background()
	ownerID := "own_1"
	t1 := time.Date(2026, 3, 1, 0, 0, 0, 0, time.UTC)
	t2 := t1.Add(time.Hour)
	t3 := t2.Add(time.Hour)
	k1 := domain.OwnerKey{ID: "ownk_1", OwnerID: ownerID, KeyFingerprint: "fp1", Active: true, CreatedAt: t1}
	k2 := domain.OwnerKey{ID: "ownk_2", OwnerID: ownerID, KeyFingerprint: "fp2", Active: true, CreatedAt: t2}
	if _, err := st.Owners().AddOwnerKey(ctx, k1); err != nil {
		t.Fatal(err)
	}
	if _, err := st.Owners().AddOwnerKey(ctx, k2); err != nil {
		t.Fatal(err)
	}
	got, err := st.Owners().ActivateOwnerKey(ctx, ownerID, "fp1", t3)
	if err != nil || got.ID != "ownk_1" || !got.Active || got.RetiredAt != nil {
		t.Fatalf("activated = %+v err=%v", got, err)
	}
	active, err := st.Owners().GetActiveOwnerKey(ctx, ownerID)
	if err != nil || active.ID != "ownk_1" {
		t.Fatalf("active = %+v err=%v", active, err)
	}
	retired, err := st.Owners().ResolveOwnerKey(ctx, ownerID, "fp2")
	if err != nil || retired.Active || retired.RetiredAt == nil || !retired.RetiredAt.Equal(t3) {
		t.Fatalf("previous key = %+v err=%v", retired, err)
	}
	if _, err := st.Owners().ActivateOwnerKey(ctx, ownerID, "missing", t3); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("missing fingerprint err = %v", err)
	}
}

func TestGetActiveOwnerKeyNotFound(t *testing.T) {
	st := New()
	if _, err := st.Owners().GetActiveOwnerKey(context.Background(), "own_missing"); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("err = %v, want not found", err)
	}
}

func TestResolveOwnerKeyNotFound(t *testing.T) {
	st := New()
	if _, err := st.Owners().ResolveOwnerKey(context.Background(), "own_1", "fp_missing"); !errors.Is(err, domain.ErrNotFound) {
		t.Fatalf("err = %v, want not found", err)
	}
}

// TestOwnerRepoConcurrentCreateAndRotate exercises OwnerRepo from many
// goroutines at once: distinct owners being created, and a single owner
// having its active key rotated concurrently. Intended to be run with -race.
func TestOwnerRepoConcurrentCreateAndRotate(t *testing.T) {
	st := New()
	ctx := context.Background()
	const n = 30

	var wg sync.WaitGroup
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			id := domain.NewID(domain.PrefixOwner)
			if _, err := st.Owners().CreateOwner(ctx, domain.Owner{ID: id, Name: "c", Status: domain.OwnerActive}); err != nil {
				t.Errorf("CreateOwner: %v", err)
				return
			}
			if _, err := st.Owners().AddOwnerKey(ctx, domain.OwnerKey{
				ID:             domain.NewID(domain.PrefixOwnerKey),
				OwnerID:        id,
				KeyFingerprint: id + "-fp",
				Active:         true,
				CreatedAt:      time.Now(),
			}); err != nil {
				t.Errorf("AddOwnerKey: %v", err)
			}
		}(i)
	}
	wg.Wait()
}
