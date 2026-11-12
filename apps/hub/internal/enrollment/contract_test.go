package enrollment

// Shared TS<->Go contract test. Vectors are frozen JSON fixtures committed at
// tests/contract/vectors/, generated once from this very package (see
// contractgen_test.go, gated behind the `contractgen` build tag so it never
// runs as part of the normal suite). This file is the Go-side consumer: it
// recomputes every value from the live enrollment functions and asserts it
// still matches the frozen vector, so a future change to popMessage /
// approvalMessage / peerAuthMessage / Fingerprint / DeriveSAS / hashToken that
// silently alters wire bytes is caught here instead of only in TypeScript (or
// not at all).

import (
	"crypto/ed25519"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/openclaw/superlink/hub/internal/domain"
)

// unixUTC reconstructs the UTC time.Time a unix-second vector field encodes,
// matching approvalMessage's p.ExpiresAt.UTC().Unix() round trip.
func unixUTC(sec int64) time.Time {
	return time.Unix(sec, 0).UTC()
}

// enrollmentVectors mirrors tests/contract/vectors/enrollment.json. Field
// names/order are part of the shared contract with the TypeScript consumer
// (src/crypto/contract.test.ts) — do not rename without updating both sides
// and regenerating.
type enrollmentVectors struct {
	PoP struct {
		Token            string `json:"token"`
		TokenHashHex     string `json:"tokenHashHex"`
		PeerSeedHex      string `json:"peerSeedHex"`
		PeerPublicKeyHex string `json:"peerPublicKeyHex"`
		MessageHex       string `json:"messageHex"`
		SignatureHex     string `json:"signatureHex"`
	} `json:"pop"`
	Approval struct {
		PairingID                string `json:"pairingId"`
		InviteID                 string `json:"inviteId"`
		OwnerASeedHex            string `json:"ownerASeedHex"`
		OwnerAPublicKeyHex       string `json:"ownerAPublicKeyHex"`
		OwnerAFingerprint        string `json:"ownerAFingerprint"`
		PeerBSeedHex             string `json:"peerBSeedHex"`
		PeerBPublicKeyHex        string `json:"peerBPublicKeyHex"`
		PeerBFingerprint         string `json:"peerBFingerprint"`
		VerificationNonceHashHex string `json:"verificationNonceHashHex"`
		ExpiresAtUnix            int64  `json:"expiresAtUnix"`
		OwnerA                   struct {
			Side         string `json:"side"`
			MessageHex   string `json:"messageHex"`
			SignatureHex string `json:"signatureHex"`
		} `json:"ownerA"`
		OwnerB struct {
			Side         string `json:"side"`
			MessageHex   string `json:"messageHex"`
			SignatureHex string `json:"signatureHex"`
		} `json:"ownerB"`
	} `json:"approval"`
	PeerAuth struct {
		PeerID           string `json:"peerId"`
		NonceHex         string `json:"nonceHex"`
		PeerSeedHex      string `json:"peerSeedHex"`
		PeerPublicKeyHex string `json:"peerPublicKeyHex"`
		MessageHex       string `json:"messageHex"`
		SignatureHex     string `json:"signatureHex"`
	} `json:"peerAuth"`
	Fingerprint struct {
		PublicKeyHex string `json:"publicKeyHex"`
		Fingerprint  string `json:"fingerprint"`
	} `json:"fingerprint"`
	SAS struct {
		PubAHex  string `json:"pubAHex"`
		PubBHex  string `json:"pubBHex"`
		NonceHex string `json:"nonceHex"`
		SAS      string `json:"sas"`
	} `json:"sas"`
}

// contractRepoRoot walks up from the current working directory (the package
// dir under `go test`) until it finds go.work, the monorepo root marker.
func contractRepoRoot(t *testing.T) string {
	t.Helper()
	dir, err := os.Getwd()
	if err != nil {
		t.Fatalf("getwd: %v", err)
	}
	for {
		if _, err := os.Stat(filepath.Join(dir, "go.work")); err == nil {
			return dir
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			t.Fatalf("go.work not found walking up from %s", dir)
		}
		dir = parent
	}
}

func contractVectorsDir(t *testing.T) string {
	t.Helper()
	return filepath.Join(contractRepoRoot(t), "tests", "contract", "vectors")
}

func loadEnrollmentVectors(t *testing.T) enrollmentVectors {
	t.Helper()
	path := filepath.Join(contractVectorsDir(t), "enrollment.json")
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v (run `go test -tags contractgen -run TestGenerateContractVectors ./internal/enrollment` to regenerate)", path, err)
	}
	var v enrollmentVectors
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatalf("unmarshal %s: %v", path, err)
	}
	return v
}

func writeContractVectorFile(t *testing.T, path string, v any) {
	t.Helper()
	b, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	if err := os.WriteFile(path, append(b, '\n'), 0o644); err != nil {
		t.Fatalf("write %s: %v", path, err)
	}
}

// TestEnrollmentContractVectors recomputes every frozen vector from the live
// package functions, including an Ed25519 signature verification against the
// vector's own signature, so this test fails if either the message bytes or
// the signing inputs ever drift.
func TestEnrollmentContractVectors(t *testing.T) {
	v := loadEnrollmentVectors(t)

	// PoP.
	peerSeed := mustHex(t, v.PoP.PeerSeedHex)
	peerPriv := ed25519.NewKeyFromSeed(peerSeed)
	peerPub := peerPriv.Public().(ed25519.PublicKey)
	if hex.EncodeToString(peerPub) != v.PoP.PeerPublicKeyHex {
		t.Fatalf("pop: peer pubkey mismatch")
	}
	tokenHash := hashToken([]byte(v.PoP.Token))
	if hex.EncodeToString(tokenHash) != v.PoP.TokenHashHex {
		t.Fatalf("pop: tokenHash mismatch")
	}
	popMsg := popMessage(tokenHash, peerPub)
	if hex.EncodeToString(popMsg) != v.PoP.MessageHex {
		t.Fatalf("pop: message mismatch")
	}
	popSig := ed25519.Sign(peerPriv, popMsg)
	if hex.EncodeToString(popSig) != v.PoP.SignatureHex {
		t.Fatalf("pop: signature mismatch")
	}
	if !ed25519.Verify(peerPub, popMsg, mustHex(t, v.PoP.SignatureHex)) {
		t.Fatalf("pop: vector signature does not verify")
	}

	// Approval (both sides share the same pairing fields).
	a := v.Approval
	ownerASeed := mustHex(t, a.OwnerASeedHex)
	ownerAPriv := ed25519.NewKeyFromSeed(ownerASeed)
	ownerAPub := ownerAPriv.Public().(ed25519.PublicKey)
	if hex.EncodeToString(ownerAPub) != a.OwnerAPublicKeyHex {
		t.Fatalf("approval: ownerA pubkey mismatch")
	}
	if Fingerprint(ownerAPub) != a.OwnerAFingerprint {
		t.Fatalf("approval: ownerA fingerprint mismatch")
	}
	peerBSeed := mustHex(t, a.PeerBSeedHex)
	peerBPriv := ed25519.NewKeyFromSeed(peerBSeed)
	peerBPub := peerBPriv.Public().(ed25519.PublicKey)
	if hex.EncodeToString(peerBPub) != a.PeerBPublicKeyHex {
		t.Fatalf("approval: peerB pubkey mismatch")
	}
	if Fingerprint(peerBPub) != a.PeerBFingerprint {
		t.Fatalf("approval: peerB fingerprint mismatch")
	}
	pairing := domain.Pairing{
		ID:                    a.PairingID,
		InviteID:              a.InviteID,
		OwnerAKeyFingerprint:  a.OwnerAFingerprint,
		PeerBKeyFingerprint:   a.PeerBFingerprint,
		VerificationNonceHash: mustHex(t, a.VerificationNonceHashHex),
		ExpiresAt:             unixUTC(a.ExpiresAtUnix),
	}
	approvalAMsg := approvalMessage(pairing, domain.ActorOwnerA)
	if hex.EncodeToString(approvalAMsg) != a.OwnerA.MessageHex {
		t.Fatalf("approval(OWNER_A): message mismatch")
	}
	approvalASig := ed25519.Sign(ownerAPriv, approvalAMsg)
	if hex.EncodeToString(approvalASig) != a.OwnerA.SignatureHex {
		t.Fatalf("approval(OWNER_A): signature mismatch")
	}
	approvalBMsg := approvalMessage(pairing, domain.ActorOwnerB)
	if hex.EncodeToString(approvalBMsg) != a.OwnerB.MessageHex {
		t.Fatalf("approval(OWNER_B): message mismatch")
	}
	approvalBSig := ed25519.Sign(peerBPriv, approvalBMsg)
	if hex.EncodeToString(approvalBSig) != a.OwnerB.SignatureHex {
		t.Fatalf("approval(OWNER_B): signature mismatch")
	}

	// Peer-auth.
	pa := v.PeerAuth
	paSeed := mustHex(t, pa.PeerSeedHex)
	paPriv := ed25519.NewKeyFromSeed(paSeed)
	paPub := paPriv.Public().(ed25519.PublicKey)
	if hex.EncodeToString(paPub) != pa.PeerPublicKeyHex {
		t.Fatalf("peerAuth: pubkey mismatch")
	}
	paMsg := peerAuthMessage(pa.PeerID, mustHex(t, pa.NonceHex))
	if hex.EncodeToString(paMsg) != pa.MessageHex {
		t.Fatalf("peerAuth: message mismatch")
	}
	paSig := ed25519.Sign(paPriv, paMsg)
	if hex.EncodeToString(paSig) != pa.SignatureHex {
		t.Fatalf("peerAuth: signature mismatch")
	}

	// Fingerprint + SAS.
	if Fingerprint(mustHex(t, v.Fingerprint.PublicKeyHex)) != v.Fingerprint.Fingerprint {
		t.Fatalf("fingerprint mismatch")
	}
	gotSAS := DeriveSAS(mustHex(t, v.SAS.PubAHex), mustHex(t, v.SAS.PubBHex), mustHex(t, v.SAS.NonceHex))
	if gotSAS != v.SAS.SAS {
		t.Fatalf("sas mismatch: got %s want %s", gotSAS, v.SAS.SAS)
	}
	// SAS must also be order-independent (A/B transcript ordering).
	if got := DeriveSAS(mustHex(t, v.SAS.PubBHex), mustHex(t, v.SAS.PubAHex), mustHex(t, v.SAS.NonceHex)); got != v.SAS.SAS {
		t.Fatalf("sas not order-independent: got %s want %s", got, v.SAS.SAS)
	}
}

func mustHex(t *testing.T, s string) []byte {
	t.Helper()
	b, err := hex.DecodeString(s)
	if err != nil {
		t.Fatalf("decode hex %q: %v", s, err)
	}
	return b
}
