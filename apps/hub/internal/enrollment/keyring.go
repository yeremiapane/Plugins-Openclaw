package enrollment

import (
	"context"

	"github.com/openclaw/superlink/hub/internal/domain"
)

// StoreKeyring is the production, store-backed OwnerKeyring. It resolves an
// owner's registered Ed25519 public key from durable storage (the owner_keys
// table) rather than an in-memory map, so owner-signature verification works
// across restarts and reflects key rotation. It carries no security logic of
// its own: the enrollment Service still performs all signature/fingerprint
// checks; this type only supplies the key material behind the existing
// interface (open-closed: a new keyring can be injected without touching the
// Service).
type StoreKeyring struct {
	owners domain.OwnerRepo
}

// NewStoreKeyring builds a StoreKeyring over a Store's owner repository.
func NewStoreKeyring(store domain.Store) *StoreKeyring {
	return &StoreKeyring{owners: store.Owners()}
}

// OwnerPublicKey returns the owner's active Ed25519 public key. A missing owner,
// a missing active key, or any lookup error yields (nil, false) so the caller
// fails closed (no key => no owner-signature can verify).
func (k *StoreKeyring) OwnerPublicKey(ctx context.Context, ownerID string) ([]byte, bool) {
	key, err := k.owners.GetActiveOwnerKey(ctx, ownerID)
	if err != nil || len(key.PublicKey) == 0 {
		return nil, false
	}
	return key.PublicKey, true
}

var _ OwnerKeyring = (*StoreKeyring)(nil)
