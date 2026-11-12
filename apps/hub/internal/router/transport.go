package router

import (
	"context"
	"errors"

	"github.com/openclaw/superlink/hub/internal/delivery"
	"github.com/openclaw/superlink/hub/internal/registry"

	protocol "github.com/openclaw/superlink/protocol/v1"
)

// ErrPeerNotConnected is returned by Transport.SendToPeer when the target peer
// has no live WSS connection. The delivery worker treats any SendToPeer error
// as a transient transport failure, so the outbox row is left claimable for a
// later redelivery once the peer reconnects — the router NEVER mutates delivery
// state (the worker owns it).
var ErrPeerNotConnected = errors.New("router: peer not connected")

// Transport is the concrete delivery.Transport backed by the live connection
// registry. Outbound dispatch is an O(1) registry lookup followed by a
// write-timeout-bounded, serialised send on the peer's connection.
type Transport struct {
	reg *registry.Registry
}

// NewTransport builds a Transport over reg. The per-send write timeout is owned
// by each connection (set at accept time from WSSWriteTimeout), so Transport
// holds no timeout of its own.
func NewTransport(reg *registry.Registry) *Transport {
	return &Transport{reg: reg}
}

// SendToPeer looks up the peer's live connection (O(1)) and writes env to it. A
// missing connection yields ErrPeerNotConnected so the worker keeps the delivery
// in_flight for later reclaim rather than dead-lettering it.
func (t *Transport) SendToPeer(ctx context.Context, peerID string, env protocol.Envelope) error {
	c, ok := t.reg.Lookup(peerID)
	if !ok {
		return ErrPeerNotConnected
	}
	return c.Send(ctx, env)
}

// Compile-time guarantee that Transport satisfies the delivery contract.
var _ delivery.Transport = (*Transport)(nil)
