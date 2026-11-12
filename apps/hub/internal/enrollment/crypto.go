package enrollment

import (
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base32"
	"encoding/hex"
	"sort"
	"strings"
)

// This file defines the small, injectable crypto seam used by the enrollment
// service plus the deterministic fingerprint / SAS derivations. The service
// itself never holds a private key: it only verifies signatures produced by
// operators (A/B) and peers. Signing is modelled by Signer so tests (and the
// host/CLI) can produce signatures without the service.

// Verifier checks an Ed25519 signature over message with publicKey. It MUST
// fail closed (return false) for malformed inputs rather than panic.
type Verifier interface {
	Verify(publicKey, message, signature []byte) bool
}

// Signer produces Ed25519 signatures for a single keypair. The enrollment
// service never depends on Signer; it exists so operators, peers and tests can
// create the signed proofs the service verifies.
type Signer interface {
	// Public returns the raw 32-byte Ed25519 public key.
	Public() []byte
	// Sign returns the detached Ed25519 signature over message.
	Sign(message []byte) []byte
}

// Ed25519Verifier is the stdlib-backed Verifier used in production.
type Ed25519Verifier struct{}

// Verify reports whether sig is a valid Ed25519 signature of message under
// publicKey. Wrong-sized keys/signatures are rejected (fail closed).
func (Ed25519Verifier) Verify(publicKey, message, signature []byte) bool {
	if len(publicKey) != ed25519.PublicKeySize || len(signature) != ed25519.SignatureSize {
		return false
	}
	return ed25519.Verify(ed25519.PublicKey(publicKey), message, signature)
}

// Ed25519Signer is a stdlib-backed Signer wrapping a private key. It is used by
// the host/CLI side and by tests, never by the service.
type Ed25519Signer struct {
	priv ed25519.PrivateKey
}

// NewEd25519Signer wraps priv.
func NewEd25519Signer(priv ed25519.PrivateKey) Ed25519Signer {
	return Ed25519Signer{priv: priv}
}

// Public returns the raw public key bytes.
func (s Ed25519Signer) Public() []byte {
	return append([]byte(nil), s.priv.Public().(ed25519.PublicKey)...)
}

// Sign returns the detached signature over message.
func (s Ed25519Signer) Sign(message []byte) []byte {
	return ed25519.Sign(s.priv, message)
}

var _ Verifier = Ed25519Verifier{}
var _ Signer = Ed25519Signer{}

// Fingerprint derives a stable, human-comparable fingerprint of an Ed25519
// public key: the SHA-256 digest rendered as colon-grouped uppercase hex. It is
// deterministic and collision-resistant, suitable for out-of-band comparison.
func Fingerprint(publicKey []byte) string {
	sum := sha256.Sum256(publicKey)
	h := strings.ToUpper(hex.EncodeToString(sum[:]))
	// Group into blocks of 4 for easier manual comparison.
	var b strings.Builder
	for i := 0; i < len(h); i += 4 {
		if i > 0 {
			b.WriteByte(':')
		}
		end := i + 4
		if end > len(h) {
			end = len(h)
		}
		b.WriteString(h[i:end])
	}
	return b.String()
}

// sasAlphabet avoids a short numeric OTP: SAS is a multi-group base32 string
// derived from a transcript of both public keys plus the pairing nonce.
var sasEncoding = base32.StdEncoding.WithPadding(base32.NoPadding)

// DeriveSAS derives the Short Authentication String for a pairing from a
// transcript of both public keys (order-independent) and the pairing nonce.
// Both operators compute the same SAS and compare it out-of-band. It is NOT a
// short numeric code: it is a grouped base32 digest (per ADR-007 step 4).
func DeriveSAS(pubA, pubB, nonce []byte) string {
	// Order-independent transcript so A and B derive the same value regardless
	// of which public key they label "first".
	keys := [][]byte{append([]byte(nil), pubA...), append([]byte(nil), pubB...)}
	sort.Slice(keys, func(i, j int) bool {
		return string(keys[i]) < string(keys[j])
	})
	h := sha256.New()
	h.Write([]byte("openclaw-superlink:sas:v1"))
	for _, k := range keys {
		h.Write(k)
	}
	h.Write(nonce)
	sum := h.Sum(nil)[:10] // 80 bits -> 16 base32 chars
	s := sasEncoding.EncodeToString(sum)
	var b strings.Builder
	for i := 0; i < len(s); i += 4 {
		if i > 0 {
			b.WriteByte('-')
		}
		end := i + 4
		if end > len(s) {
			end = len(s)
		}
		b.WriteString(s[i:end])
	}
	return b.String()
}

// hashToken returns SHA-256(rawToken); only the hash is ever stored/logged.
func hashToken(raw []byte) []byte {
	sum := sha256.Sum256(raw)
	return sum[:]
}
