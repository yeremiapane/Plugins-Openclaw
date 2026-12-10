//go:build integration

package postgres

import (
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/openclaw/superlink/hub/internal/admincfg"
	"github.com/openclaw/superlink/hub/internal/config"
)

func TestAdminSettingsRoundTrip(t *testing.T) {
	store := openTestStore(t)
	ctx := context.Background()
	if _, err := store.Pool().Exec(ctx, `DELETE FROM admin_settings WHERE id = TRUE`); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_, _ = store.Pool().Exec(context.Background(), `DELETE FROM admin_settings WHERE id = TRUE`)
	})
	anchors := config.Config{
		LogLevel: "info", LogFormat: "json",
		InviteTTL: time.Minute, PairingTTL: time.Minute,
		EnrollChallengeTTL: time.Minute, EnrollGrantTTL: time.Minute,
		ConversationIdleTTL: time.Hour, ClarificationTimeout: time.Hour, TurnTimeout: time.Hour,
		MaxMessageBytes: 65536, MaxMessageBodyBytes: 16384,
		PeerQPS: 5, PeerBurst: 10, PeerMaxConcurrentTurns: 1, PeerDailyRequestCap: 1000,
		DeliveryRetryBaseBackoff: time.Second, DeliveryRetryMaxBackoff: time.Minute,
		DeliveryMaxAttempts: 10, DeliveryAckTimeout: 30 * time.Second,
		WSSReadTimeout: time.Minute, WSSWriteTimeout: 10 * time.Second,
		WSSPingInterval: 20 * time.Second, WSSHandshakeTimeout: 10 * time.Second,
		WSSMaxConnections: 1024, WSSMaxConnPerIP: 8, WSSAcceptQPS: 20, WSSAcceptBurst: 40,
		OwnerLiveGuardTTL: 2 * time.Minute,
		PublicURL:         "https://hub.example",
		OwnerID:           "own_integration",
	}
	c, _, err := admincfg.Open(ctx, admincfg.Options{
		Anchors: anchors, Slot: config.NewSlot(anchors), Repo: store,
		Probe: func(context.Context, string) bool { return false },
	})
	if err != nil {
		t.Fatal(err)
	}
	p := admincfg.PolicyFrom(anchors)
	p.LogLevel = "warn"
	if err := c.UpdatePolicy(ctx, "own_integration", "sari", p); err != nil {
		t.Fatal(err)
	}
	raw, ok, err := store.LoadAdminDocument(ctx)
	if err != nil || !ok || !docHasLogLevel(raw, "warn") {
		t.Fatalf("ok %v err %v doc %s", ok, err, raw)
	}
	if err := c.UpdateEdge(ctx, "own_integration", "sari", admincfg.EdgeInput{Mode: admincfg.ModeNgrok}); err == nil {
		t.Fatal("edge write without a directory succeeded")
	}
	raw2, _, err := store.LoadAdminDocument(ctx)
	if err != nil || string(raw2) != string(raw) {
		t.Fatal("failed edge write changed the stored document")
	}
}

// jsonb normalizes whitespace, so compare the field and not the bytes.
func docHasLogLevel(raw []byte, want string) bool {
	var doc struct {
		Policy struct {
			LogLevel string `json:"logLevel"`
		} `json:"policy"`
	}
	return json.Unmarshal(raw, &doc) == nil && doc.Policy.LogLevel == want
}
