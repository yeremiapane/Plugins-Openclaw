package router

import (
	"testing"
	"time"

	"github.com/openclaw/superlink/hub/internal/config"
)

func TestCurrentFollowsTheLiveSlot(t *testing.T) {
	slot := config.NewSlot(config.Config{
		WSSReadTimeout: time.Minute, WSSWriteTimeout: 10 * time.Second, WSSPingInterval: 20 * time.Second,
	})
	d := Dependencies{Live: slot, Config: config.Config{WSSReadTimeout: time.Second}}
	if d.current().WSSReadTimeout != time.Minute {
		t.Fatal("startup slot was ignored")
	}
	slot.Store(config.Config{
		WSSReadTimeout: 2 * time.Minute, WSSWriteTimeout: 5 * time.Second, WSSPingInterval: 15 * time.Second,
	})
	got := d.current()
	if got.WSSReadTimeout != 2*time.Minute || got.WSSWriteTimeout != 5*time.Second || got.WSSPingInterval != 15*time.Second {
		t.Fatalf("read %s write %s ping %s", got.WSSReadTimeout, got.WSSWriteTimeout, got.WSSPingInterval)
	}
}
