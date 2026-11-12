// Package wsstub retains baseline WSS options used by compatibility checks.
package wsstub

import (
	"github.com/coder/websocket"

	protocolv1 "github.com/openclaw/superlink/protocol/v1"
)

// ProtocolVersion is the supported WSS protocol version.
const ProtocolVersion = protocolv1.Version

// AcceptOptions returns baseline server-side WSS accept options without I/O.
func AcceptOptions() *websocket.AcceptOptions {
	return &websocket.AcceptOptions{
		// Production negotiation is configured by the router.
	}
}
