package delivery

import (
	"testing"
	"time"

	"github.com/openclaw/superlink/hub/internal/config"
)

func TestAckWindowFollowsTheLiveSlot(t *testing.T) {
	s := &Service{ackTimeout: 5 * time.Second}
	if s.ackWindow() != 5*time.Second {
		t.Fatalf("fallback %s", s.ackWindow())
	}
	slot := config.NewSlot(config.Config{DeliveryAckTimeout: 8 * time.Second})
	s.UseLive(slot)
	if s.ackWindow() != 8*time.Second {
		t.Fatalf("first live value %s", s.ackWindow())
	}
	slot.Store(config.Config{DeliveryAckTimeout: 12 * time.Second})
	if s.ackWindow() != 12*time.Second {
		t.Fatalf("updated live value %s", s.ackWindow())
	}
}
