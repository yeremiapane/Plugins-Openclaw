//go:build contractgen

package auth

// Regenerates tests/contract/vectors/liveguard.json, the frozen live-guard
// vectors the TypeScript plugin replays byte-for-byte. Gated behind the
// `contractgen` build tag so normal `go test ./...` never rewrites them. Run:
//
//	go test -tags contractgen -run TestGenerateLiveGuardVectors ./internal/auth
//
// The seed is a fixed test fixture, NOT real key material.

import (
	"crypto/ed25519"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

type liveGuardVectorCase struct {
	Action            string     `json:"action"`
	ResourceID        string     `json:"resourceId"`
	NonceHex          string     `json:"nonceHex"`
	IssuedAtUnix      int64      `json:"issuedAtUnix"`
	OwnerSeedHex      string     `json:"ownerSeedHex"`
	OwnerPublicKeyHex string     `json:"ownerPublicKeyHex"`
	MessageHex        string     `json:"messageHex"`
	SignatureHex      string     `json:"signatureHex"`
	GuardProof        GuardProof `json:"guardProof"`
	GuardToken        string     `json:"guardToken"`
}

func TestGenerateLiveGuardVectors(t *testing.T) {
	seed := make([]byte, 32)
	for i := range seed {
		b := 5*32 + i
		seed[i] = byte(b)
	}
	priv := ed25519.NewKeyFromSeed(seed)
	pub := priv.Public().(ed25519.PublicKey)

	actions := []string{
		"peer.invite", "pairing.approve", "pairing.reject", "peer.revoke",
		"conversation.initiate", "conversation.ask", "clarification.answer",
		"attachment.upload", "peer.describe", "skill.exec",
	}
	const issuedAt = int64(1760000000)

	var out struct {
		Cases []liveGuardVectorCase `json:"cases"`
	}
	for i, action := range actions {
		nonce := make([]byte, 16)
		for j := range nonce {
			nonce[j] = byte(i*16 + j + 1)
		}
		resource := "res-" + action
		msg := GuardMessage(action, resource, nonce, issuedAt)
		sig := ed25519.Sign(priv, msg)
		proof := GuardProof{
			Nonce:     base64.RawURLEncoding.EncodeToString(nonce),
			IssuedAt:  issuedAt,
			Signature: base64.RawURLEncoding.EncodeToString(sig),
		}
		out.Cases = append(out.Cases, liveGuardVectorCase{
			Action: action, ResourceID: resource,
			NonceHex: hex.EncodeToString(nonce), IssuedAtUnix: issuedAt,
			OwnerSeedHex: hex.EncodeToString(seed), OwnerPublicKeyHex: hex.EncodeToString(pub),
			MessageHex: hex.EncodeToString(msg), SignatureHex: hex.EncodeToString(sig),
			GuardProof: proof, GuardToken: EncodeGuardToken(proof),
		})
	}

	_, file, _, _ := runtime.Caller(0)
	root := filepath.Join(filepath.Dir(file), "..", "..", "..", "..")
	path := filepath.Join(root, "tests", "contract", "vectors", "liveguard.json")
	b, err := json.MarshalIndent(out, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, append(b, '\n'), 0o644); err != nil {
		t.Fatal(err)
	}
}
