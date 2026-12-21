package enrollment

import (
	"crypto/ed25519"
	"testing"
)

func TestEd25519VerifierRejectsSmallOrderKeys(t *testing.T) {
	sig := make([]byte, ed25519.SignatureSize)
	sig[0] = 1 // R is the identity point and S is zero, which verifies under the all-zero key.
	var v Ed25519Verifier
	for _, key := range smallOrderKeys {
		if v.Verify(key, []byte("revive"), sig) {
			t.Fatalf("small-order key %x verified", key)
		}
	}
}

func TestEd25519VerifierAcceptsRealKey(t *testing.T) {
	pub, priv, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatal(err)
	}
	msg := []byte("revive")
	sig := ed25519.Sign(priv, msg)
	if !(Ed25519Verifier{}).Verify(pub, msg, sig) {
		t.Fatal("real signature rejected")
	}
}

// These encodings are not on the exact-match list, yet Go's ed25519.Verify
// accepts a forged signature under each of them. Found by experiment.
func TestEd25519VerifierRejectsNonCanonicalSmallOrderKeys(t *testing.T) {
	sig := make([]byte, ed25519.SignatureSize)
	sig[0] = 1
	var v Ed25519Verifier
	for _, h := range []string{
		"0100000000000000000000000000000000000000000000000000000000000080",
		"ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
		"edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
		"edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
		"eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
		"eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
	} {
		if v.Verify(decodeKey(h), []byte("revive"), sig) {
			t.Fatalf("non-canonical small-order key %s verified", h)
		}
	}
}

func TestNonCanonicalKeyBoundary(t *testing.T) {
	below := decodeKey("ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f") // p-1
	if nonCanonicalKey(below) {
		t.Fatal("p-1 is canonical")
	}
	if !nonCanonicalKey(edwardsP) {
		t.Fatal("p is not canonical")
	}
}
