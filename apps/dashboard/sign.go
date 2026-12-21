package main

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"log/slog"
	"os"
	"runtime"
	"strconv"
	"strings"
	"time"
)

// guardTag domain-separates live-guard signatures; it must equal the Hub's
// auth.liveGuardTag. Changing either side breaks every write.
const guardTag = "openclaw-superlink:live-guard:v1"

// contentResource matches the Hub's api.ContentResource.
func contentResource(parts ...string) string {
	sum := sha256.Sum256([]byte(strings.Join(parts, "\n")))
	return hex.EncodeToString(sum[:])
}

// guardProof is the Hub's wire shape for a live-guard proof.
type guardProof struct {
	Nonce     string `json:"nonce"`
	IssuedAt  int64  `json:"issuedAt"`
	Signature string `json:"signature"`
}

// signer holds the dashboard's dedicated Ed25519 key. It is distinct from the
// owner's key, so revoking the dashboard never touches the plugin.
type signer struct {
	priv ed25519.PrivateKey
	now  func() time.Time
}

// loadSigner reads a base64url (raw) 32-byte seed from path.
func loadSigner(path string) (*signer, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	if fi, err := os.Stat(path); err == nil && runtime.GOOS != "windows" && fi.Mode().Perm()&0o077 != 0 {
		slog.Warn("signing key file is readable by group/other; use chmod 400", "mode", fi.Mode().Perm().String())
	}
	seed, err := base64.RawURLEncoding.DecodeString(strings.TrimSpace(string(raw)))
	if err != nil || len(seed) != ed25519.SeedSize {
		return nil, errors.New("signing key file must hold a base64url 32-byte Ed25519 seed (see 'dashboard genkey')")
	}
	return &signer{priv: ed25519.NewKeyFromSeed(seed), now: time.Now}, nil
}

// publicKey is the value for the Hub's HUB_DASHBOARD_PUBLIC_KEY.
func (s *signer) publicKey() string {
	return base64.RawURLEncoding.EncodeToString(s.priv.Public().(ed25519.PublicKey))
}

// guardMessage mirrors the Hub's auth.GuardMessage byte for byte.
func guardMessage(action, resource string, nonce []byte, issuedAt int64) []byte {
	var b strings.Builder
	b.WriteString(guardTag)
	b.WriteByte('\n')
	b.WriteString(action)
	b.WriteByte('\n')
	b.WriteString(resource)
	b.WriteByte('\n')
	b.WriteString(base64.RawURLEncoding.EncodeToString(nonce))
	b.WriteByte('\n')
	b.WriteString(strconv.FormatInt(issuedAt, 10))
	return []byte(b.String())
}

// prove signs one fresh, single-use proof bound to action and resource.
func (s *signer) prove(action, resource string) (guardProof, error) {
	nonce := make([]byte, 16)
	if _, err := rand.Read(nonce); err != nil {
		return guardProof{}, err
	}
	at := s.now().Unix()
	sig := ed25519.Sign(s.priv, guardMessage(action, resource, nonce, at))
	e := base64.RawURLEncoding
	return guardProof{Nonce: e.EncodeToString(nonce), IssuedAt: at, Signature: e.EncodeToString(sig)}, nil
}

// genKey writes a new seed to path (mode 0600, never overwriting) and returns
// the public key. The private key is never printed.
func genKey(path string) (string, error) {
	seed := make([]byte, ed25519.SeedSize)
	if _, err := rand.Read(seed); err != nil {
		return "", err
	}
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return "", err
	}
	if _, err := f.WriteString(base64.RawURLEncoding.EncodeToString(seed) + "\n"); err != nil {
		f.Close()
		return "", err
	}
	if err := f.Close(); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(ed25519.NewKeyFromSeed(seed).Public().(ed25519.PublicKey)), nil
}
