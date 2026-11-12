package auth

import (
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"errors"
	"net/http"
	"strings"
)

// ErrUnauthenticated is returned when no valid owner bearer is presented.
var ErrUnauthenticated = errors.New("auth: unauthenticated")

// Identity is the authoritative owner session derived from the bearer.
type Identity struct {
	OwnerID string
	Scopes  ScopeSet
}

type identityCtxKey struct{}

// WithIdentity returns a context carrying the authenticated identity.
func WithIdentity(ctx context.Context, id Identity) context.Context {
	return context.WithValue(ctx, identityCtxKey{}, id)
}

// IdentityFrom extracts the authenticated identity placed by the middleware.
func IdentityFrom(ctx context.Context) (Identity, bool) {
	id, ok := ctx.Value(identityCtxKey{}).(Identity)
	return id, ok
}

// Authenticator verifies a bearer hash in constant time.
type Authenticator struct {
	ownerID     string
	tokenSHA256 []byte // 32 bytes; a wrong length makes every compare fail closed
	scopes      ScopeSet
}

// NewAuthenticator rejects malformed owner IDs and token hashes.
func NewAuthenticator(ownerID, tokenSHA256Hex string, scopes ScopeSet) (*Authenticator, error) {
	h, err := hex.DecodeString(strings.TrimSpace(tokenSHA256Hex))
	if err != nil || len(h) != sha256.Size {
		return nil, errors.New("auth: owner token hash must be 64 hex chars (SHA-256)")
	}
	if strings.TrimSpace(ownerID) == "" {
		return nil, errors.New("auth: owner id must not be empty")
	}
	if scopes == nil {
		scopes = NewScopeSet()
	}
	return &Authenticator{ownerID: ownerID, tokenSHA256: h, scopes: scopes}, nil
}

// Authenticate hashes every presented token before constant-time comparison.
func (a *Authenticator) Authenticate(r *http.Request) (Identity, error) {
	token := bearerToken(r.Header.Get("Authorization"))
	sum := sha256.Sum256([]byte(token))
	if subtle.ConstantTimeCompare(sum[:], a.tokenSHA256) != 1 {
		return Identity{}, ErrUnauthenticated
	}
	return Identity{OwnerID: a.ownerID, Scopes: a.scopes}, nil
}

// bearerToken extracts the token from an "Authorization: Bearer <token>" header,
// returning "" when absent or malformed. The scheme match is case-insensitive.
func bearerToken(header string) string {
	const prefix = "bearer "
	if len(header) < len(prefix) || !strings.EqualFold(header[:len(prefix)], prefix) {
		return ""
	}
	return strings.TrimSpace(header[len(prefix):])
}
