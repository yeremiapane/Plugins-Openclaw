package main

import (
	"crypto/ecdh"
	"crypto/rand"
	"encoding/base64"
	"strings"
	"testing"
)

func TestSealModelInstall(t *testing.T) {
	k, _ := ecdh.X25519().GenerateKey(rand.Reader)
	pub := base64.StdEncoding.EncodeToString(k.PublicKey().Bytes())
	const secret = "sk-test-0123456789"
	out, msg := sealModelInstall(`{"provider":"xai","label":"main","apiKey":"` + secret + `","publicKey":"` + pub + `"}`)
	if msg != "" || strings.Contains(out, secret) || !strings.Contains(out, `"sealed"`) {
		t.Fatalf("msg=%q out=%q", msg, out)
	}
	for name, body := range map[string]string{
		"short key":    `{"provider":"xai","apiKey":"abc","publicKey":"` + pub + `"}`,
		"space in key": `{"provider":"xai","apiKey":"sk test 123456","publicKey":"` + pub + `"}`,
		"bad provider": `{"provider":"X Y","apiKey":"` + secret + `","publicKey":"` + pub + `"}`,
		"bad pubkey":   `{"provider":"xai","apiKey":"` + secret + `","publicKey":"AAAA"}`,
		"not json":     `nope`,
	} {
		if _, m := sealModelInstall(body); m == "" {
			t.Errorf("%s accepted", name)
		}
	}
	a, _ := sealTo(pub, []byte(secret))
	b, _ := sealTo(pub, []byte(secret))
	if a == b {
		t.Error("sealing must be randomized")
	}
}

func TestValidLoginRequest(t *testing.T) {
	for body, want := range map[string]bool{
		`{"provider":"xai-oauth"}`:                             true,
		`{"provider":"nous","label":"me"}`:                     true,
		`{"loginId":"0123456789abcdef"}`:                       true,
		`{"loginId":"0123456789abcdef","code":"abcd#efgh-12"}`: true,
		`{"loginId":"0123456789abcdef","code":"a b"}`:          false,
		`{"loginId":"../x"}`:                                   false,
		`{"provider":"Bad Name"}`:                              false,
		`{"provider":"nous","loginId":"01234567"}`:             false,
		`{"provider":"nous","label":"a;b"}`:                    false,
		`{}`:                                                   false,
	} {
		if got := validLoginRequest(body); got != want {
			t.Errorf("%s: got %v", body, got)
		}
	}
}

func TestValidAgentDelete(t *testing.T) {
	if !validAgentDelete(`{"confirm":"sales"}`, "sales") {
		t.Fatal("matching confirmation must pass")
	}
	if !validAgentDelete(`{"confirm":"zz","profile":"zz"}`, "peer-agent") {
		t.Fatal("a profile is confirmed by its own id")
	}
	for _, c := range []string{`{"confirm":"peer-agent","profile":"zz"}`, `{"confirm":"zz","profile":""}`, `{"profile":"zz"}`, `{"confirm":"zz","profile":"zz","x":1}`} {
		if validAgentDelete(c, "peer-agent") {
			t.Errorf("must be refused: %s", c)
		}
	}
	for _, c := range []string{`{"confirm":"other"}`, `{"confirm":"sales","x":1}`, `{}`, `{"confirm":1}`, `nope`} {
		if validAgentDelete(c, "sales") {
			t.Errorf("must be refused: %s", c)
		}
	}
}
