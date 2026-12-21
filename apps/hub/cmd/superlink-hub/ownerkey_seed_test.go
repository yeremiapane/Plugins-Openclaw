package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"io"
	"log/slog"
	"testing"
	"time"

	"github.com/openclaw/superlink/hub/internal/config"
	"github.com/openclaw/superlink/hub/internal/domain"
	"github.com/openclaw/superlink/hub/internal/enrollment"
	"github.com/openclaw/superlink/hub/internal/storage/inmem"
)

func TestSeedOwnerKeyRestoresARetiredFingerprint(t *testing.T) {
	ctx := context.Background()
	st := inmem.New()
	clk := domain.NewManualClock(time.Date(2026, 6, 1, 0, 0, 0, 0, time.UTC))
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	keyA := bytes.Repeat([]byte{1}, 32)
	keyB := bytes.Repeat([]byte{2}, 32)
	cfg := func(pub []byte) config.Config {
		return config.Config{OwnerID: "own_test", OwnerPublicKey: base64.RawURLEncoding.EncodeToString(pub)}
	}
	if err := seedOwnerKey(ctx, st, cfg(keyA), clk, log); err != nil {
		t.Fatal(err)
	}
	if err := seedOwnerKey(ctx, st, cfg(keyB), clk, log); err != nil {
		t.Fatal(err)
	}
	active, err := st.Owners().GetActiveOwnerKey(ctx, "own_test")
	if err != nil || active.KeyFingerprint != enrollment.Fingerprint(keyB) {
		t.Fatalf("after rotation active=%+v err=%v", active, err)
	}
	if err := seedOwnerKey(ctx, st, cfg(keyA), clk, log); err != nil {
		t.Fatalf("restore: %v", err)
	}
	active, err = st.Owners().GetActiveOwnerKey(ctx, "own_test")
	if err != nil || active.KeyFingerprint != enrollment.Fingerprint(keyA) || !active.Active {
		t.Fatalf("restored active=%+v err=%v", active, err)
	}
	retired, err := st.Owners().ResolveOwnerKey(ctx, "own_test", enrollment.Fingerprint(keyB))
	if err != nil || retired.Active {
		t.Fatalf("newer key still active: %+v err=%v", retired, err)
	}
}
