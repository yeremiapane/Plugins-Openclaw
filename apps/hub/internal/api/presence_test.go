package api

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/openclaw/superlink/hub/internal/domain"
)

// A peer that went away stays "active" in the store, so the view must carry the live connection state
// for the dashboard map to show it as disconnected.
func TestPeerViewCarriesLivePresence(t *testing.T) {
	p := domain.Peer{ID: "peer_1", Status: domain.PeerActive}
	live := map[string]bool{"peer_1": false, "peer_2": true}
	rt := &Router{presence: func(id string) bool { return live[id] }}

	off := rt.peerViewOf(p)
	if off.Online == nil || *off.Online {
		t.Fatalf("a peer without a connection must read online=false, got %v", off.Online)
	}
	if off.Status != domain.PeerActive {
		t.Fatalf("the stored status is not rewritten: %v", off.Status)
	}
	on := rt.peerViewOf(domain.Peer{ID: "peer_2", Status: domain.PeerActive})
	if on.Online == nil || !*on.Online {
		t.Fatalf("a connected peer must read online=true, got %v", on.Online)
	}
	raw, _ := json.Marshal(off)
	if !strings.Contains(string(raw), `"online":false`) {
		t.Fatalf("false must be sent, not dropped: %s", raw)
	}
}

func TestPeerViewOmitsOnlineWhenUnknown(t *testing.T) {
	rt := &Router{}
	raw, _ := json.Marshal(rt.peerViewOf(domain.Peer{ID: "peer_1", Status: domain.PeerActive}))
	if strings.Contains(string(raw), "online") {
		t.Fatalf("without a presence source the field is absent: %s", raw)
	}
}
