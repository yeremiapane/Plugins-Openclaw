package main

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/hkdf"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"errors"
)

// sealInfo must match SEAL_INFO in the plugin (inventory/secrets.ts).
const sealInfo = "superlink-model-key-v1"

// sealTo encrypts a credential to a machine's X25519 public key (base64, 32 bytes):
// ephemeral key | nonce | AES-256-GCM(ciphertext+tag), all base64. The Hub only ever
// carries the result.
func sealTo(publicKeyB64 string, secret []byte) (string, error) {
	raw, err := base64.StdEncoding.DecodeString(publicKeyB64)
	if err != nil || len(raw) != 32 {
		return "", errors.New("invalid machine public key")
	}
	curve := ecdh.X25519()
	recipient, err := curve.NewPublicKey(raw)
	if err != nil {
		return "", errors.New("invalid machine public key")
	}
	eph, err := curve.GenerateKey(rand.Reader)
	if err != nil {
		return "", err
	}
	shared, err := eph.ECDH(recipient)
	if err != nil {
		return "", err
	}
	ephPub := eph.PublicKey().Bytes()
	salt := append(append([]byte{}, ephPub...), raw...)
	key, err := hkdf.Key(sha256.New, shared, salt, sealInfo, 32)
	if err != nil {
		return "", err
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return "", err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return "", err
	}
	nonce := make([]byte, gcm.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return "", err
	}
	out := append(append(append([]byte{}, ephPub...), nonce...), gcm.Seal(nil, nonce, secret, nil)...)
	return base64.StdEncoding.EncodeToString(out), nil
}
