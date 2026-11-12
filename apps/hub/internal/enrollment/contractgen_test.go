//go:build contractgen

package enrollment

// Regenerates tests/contract/vectors/enrollment.json from the live enrollment
// package. Gated behind the `contractgen` build tag so it is NEVER part of
// the normal `go test ./...` suite (regenerating the frozen vectors is a
// deliberate, reviewed action, not something that should silently happen on
// every test run). Run with:
//
//	go test -tags contractgen -run TestGenerateContractVectors ./internal/enrollment
//
// Seeds below are fixed/deterministic test fixtures (NOT real key material)
// so both languages rebuild byte-identical keypairs; do not reuse this
// pattern for anything that touches real secrets.

import (
	"crypto/ed25519"
	"encoding/hex"
	"path/filepath"
	"testing"
	"time"

	"github.com/openclaw/superlink/hub/internal/domain"
)

// seedBytes returns a deterministic, distinct 32-byte Ed25519 seed for test
// fixture n. It is a fixed pattern, not crypto-random, so every regeneration
// reproduces the same keys.
func seedBytes(n byte) []byte {
	b := make([]byte, 32)
	for i := range b {
		b[i] = byte(int(n)*32 + i)
	}
	return b
}

func TestGenerateContractVectors(t *testing.T) {
	peerSeed := seedBytes(1)
	peerPriv := ed25519.NewKeyFromSeed(peerSeed)
	peerPub := peerPriv.Public().(ed25519.PublicKey)

	ownerASeed := seedBytes(2)
	ownerAPriv := ed25519.NewKeyFromSeed(ownerASeed)
	ownerAPub := ownerAPriv.Public().(ed25519.PublicKey)

	peerBSeed := seedBytes(3)
	peerBPriv := ed25519.NewKeyFromSeed(peerBSeed)
	peerBPub := peerBPriv.Public().(ed25519.PublicKey)

	var v enrollmentVectors

	// PoP.
	token := "contract-test-invite-token-v1"
	tokenHash := hashToken([]byte(token))
	popMsg := popMessage(tokenHash, peerPub)
	popSig := ed25519.Sign(peerPriv, popMsg)
	v.PoP.Token = token
	v.PoP.TokenHashHex = hex.EncodeToString(tokenHash)
	v.PoP.PeerSeedHex = hex.EncodeToString(peerSeed)
	v.PoP.PeerPublicKeyHex = hex.EncodeToString(peerPub)
	v.PoP.MessageHex = hex.EncodeToString(popMsg)
	v.PoP.SignatureHex = hex.EncodeToString(popSig)

	// Approval (both sides, same pairing).
	expiresAt := time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)
	pairing := domain.Pairing{
		ID:                    "pair-contract-1",
		InviteID:              "inv-contract-1",
		OwnerAKeyFingerprint:  Fingerprint(ownerAPub),
		PeerBKeyFingerprint:   Fingerprint(peerBPub),
		VerificationNonceHash: tokenHash,
		ExpiresAt:             expiresAt,
	}
	approvalAMsg := approvalMessage(pairing, domain.ActorOwnerA)
	approvalASig := ed25519.Sign(ownerAPriv, approvalAMsg)
	approvalBMsg := approvalMessage(pairing, domain.ActorOwnerB)
	approvalBSig := ed25519.Sign(peerBPriv, approvalBMsg)

	v.Approval.PairingID = pairing.ID
	v.Approval.InviteID = pairing.InviteID
	v.Approval.OwnerASeedHex = hex.EncodeToString(ownerASeed)
	v.Approval.OwnerAPublicKeyHex = hex.EncodeToString(ownerAPub)
	v.Approval.OwnerAFingerprint = pairing.OwnerAKeyFingerprint
	v.Approval.PeerBSeedHex = hex.EncodeToString(peerBSeed)
	v.Approval.PeerBPublicKeyHex = hex.EncodeToString(peerBPub)
	v.Approval.PeerBFingerprint = pairing.PeerBKeyFingerprint
	v.Approval.VerificationNonceHashHex = hex.EncodeToString(pairing.VerificationNonceHash)
	v.Approval.ExpiresAtUnix = pairing.ExpiresAt.UTC().Unix()
	v.Approval.OwnerA.Side = string(domain.ActorOwnerA)
	v.Approval.OwnerA.MessageHex = hex.EncodeToString(approvalAMsg)
	v.Approval.OwnerA.SignatureHex = hex.EncodeToString(approvalASig)
	v.Approval.OwnerB.Side = string(domain.ActorOwnerB)
	v.Approval.OwnerB.MessageHex = hex.EncodeToString(approvalBMsg)
	v.Approval.OwnerB.SignatureHex = hex.EncodeToString(approvalBSig)

	// Peer-auth: reuses the PoP peer identity, a fresh nonce.
	peerAuthNonce := seedBytes(4)
	peerAuthMsg := peerAuthMessage("peer-contract-1", peerAuthNonce)
	peerAuthSig := ed25519.Sign(peerPriv, peerAuthMsg)
	v.PeerAuth.PeerID = "peer-contract-1"
	v.PeerAuth.NonceHex = hex.EncodeToString(peerAuthNonce)
	v.PeerAuth.PeerSeedHex = hex.EncodeToString(peerSeed)
	v.PeerAuth.PeerPublicKeyHex = hex.EncodeToString(peerPub)
	v.PeerAuth.MessageHex = hex.EncodeToString(peerAuthMsg)
	v.PeerAuth.SignatureHex = hex.EncodeToString(peerAuthSig)

	// Fingerprint (reuses ownerA's key) + SAS (ownerA + peerB, a dedicated nonce).
	v.Fingerprint.PublicKeyHex = hex.EncodeToString(ownerAPub)
	v.Fingerprint.Fingerprint = Fingerprint(ownerAPub)

	sasNonce := seedBytes(5)[:16]
	v.SAS.PubAHex = hex.EncodeToString(ownerAPub)
	v.SAS.PubBHex = hex.EncodeToString(peerBPub)
	v.SAS.NonceHex = hex.EncodeToString(sasNonce)
	v.SAS.SAS = DeriveSAS(ownerAPub, peerBPub, sasNonce)

	writeContractVectorFile(t, filepath.Join(contractVectorsDir(t), "enrollment.json"), v)
}
