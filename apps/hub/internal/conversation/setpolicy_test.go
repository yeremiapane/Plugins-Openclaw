package conversation

import (
	"testing"
	"time"
)

func TestSetPolicyReplacesWindows(t *testing.T) {
	s := &Service{}
	s.SetPolicy(time.Hour, 2*time.Hour, 30*time.Minute, 4096, 10, 20, 2, 100)
	if s.idleWindow() != time.Hour || s.clarificationWindow() != 2*time.Hour || s.turnLimit() != 30*time.Minute || s.maxBody() != 4096 {
		t.Fatalf("idle %s clarification %s turn %s body %d", s.idleWindow(), s.clarificationWindow(), s.turnLimit(), s.maxBody())
	}
}
