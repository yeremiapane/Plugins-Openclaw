// Package registry maintains the live peer-connection table for the WSS peer
// link: a map from the authenticated peerID to its single live connection.
//
// Concurrency / ownership model:
//   - All state is a single map guarded by one sync.RWMutex. Lookups (the hot
//     path for outbound delivery) take the read lock; mutations take the write
//     lock. This makes register/lookup/remove O(1) average and concurrency-safe.
//   - The registry owns no connection lifecycle: it never closes a Conn while
//     holding the lock. Register returns an evicted connection (if any) so the
//     caller closes it OUTSIDE the lock, avoiding a close that blocks on network
//     I/O under the registry mutex (and deadlock if Close re-enters the registry).
//   - Single active connection per peerID is enforced structurally: a second
//     Register for the same peerID evicts the first (last-writer-wins). A fresh
//     successful handshake is required to register, so an attacker cannot evict a
//     peer's connection without that peer's private key.
package registry

import (
	"context"
	"sync"

	protocol "github.com/openclaw/superlink/protocol/v1"
)

// Conn is the minimal live-connection contract the registry stores. The router
// implements it concretely; defining it here (rather than importing the router)
// keeps the dependency pointing router -> registry and lets registry tests use a
// lightweight fake. Send MUST be safe for concurrent callers (the outbound
// dispatcher and keepalive may both write); implementations serialise writes.
type Conn interface {
	// PeerID returns the handshake-authenticated peer identity this connection
	// belongs to. It is the ONLY source of peer identity for the connection.
	PeerID() string
	// Send writes a validated envelope to the peer, bounded by the connection's
	// write timeout.
	Send(ctx context.Context, env protocol.Envelope) error
	// Close tears the connection down with a non-secret reason, performing the
	// WebSocket close handshake (write close frame, then wait for the peer's).
	Close(reason string)
	// CloseNow severs the connection immediately, skipping the close
	// handshake Close performs. Use this where a caller cannot afford to
	// block on an unresponsive/adversarial peer (the handshake can take
	// several seconds) — e.g. forcing out a just-revoked peer's connection.
	CloseNow()
}

// Registry is the thread-safe peerID -> live connection table.
type Registry struct {
	mu       sync.RWMutex
	conns    map[string]Conn
	maxConns int // <=0 means unlimited; enforced at Register time
}

// New returns an empty Registry. maxConns caps the number of concurrently
// registered peers (0 or negative = unlimited); it is an injected policy knob so
// the limit is configurable without code changes. Re-registering an already
// present peer (reconnect) never counts against the cap.
//
// This is the SINGLE source of truth for the concurrent-peer cap: C3 wires
// HUB_WSS_MAX_CONNECTIONS into this call at the composition root (not into
// router.Options, which has no such field by design).
func New(maxConns int) *Registry {
	return &Registry{conns: make(map[string]Conn), maxConns: maxConns}
}

// SetMaxConns replaces the concurrent-peer cap. Connections already registered
// stay until they close; a lower cap refuses new peer ids.
func (r *Registry) SetMaxConns(n int) {
	if r == nil {
		return
	}
	r.mu.Lock()
	r.maxConns = n
	r.mu.Unlock()
}

// Register installs c for c.PeerID(), enforcing a single live connection per
// peer. It returns (evicted, ok):
//   - ok=false means the registry is at capacity for a NEW peer; the caller must
//     reject the connection (fail closed). No state changes.
//   - evicted!=nil is a prior connection for the same peerID that was replaced;
//     the caller MUST Close it (outside the lock) to avoid leaking it.
//
// O(1) average time, O(1) additional space.
func (r *Registry) Register(c Conn) (evicted Conn, ok bool) {
	id := c.PeerID()
	r.mu.Lock()
	defer r.mu.Unlock()
	prev, exists := r.conns[id]
	if !exists && r.maxConns > 0 && len(r.conns) >= r.maxConns {
		return nil, false
	}
	r.conns[id] = c
	return prev, true
}

// Lookup returns the live connection for peerID. It is the outbound hot path and
// takes only the read lock. O(1) average time.
func (r *Registry) Lookup(peerID string) (Conn, bool) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	c, ok := r.conns[peerID]
	return c, ok
}

// Remove deletes the mapping for peerID only if the currently registered
// connection is identically c. The identity check prevents a late teardown of a
// REPLACED connection from evicting the newer connection that supplanted it.
// Returns true if a removal happened. O(1) average time.
func (r *Registry) Remove(peerID string, c Conn) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	if cur, ok := r.conns[peerID]; ok && cur == c {
		delete(r.conns, peerID)
		return true
	}
	return false
}

// Count returns the number of live connections. O(1) time.
func (r *Registry) Count() int {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return len(r.conns)
}

// Snapshot returns a copy of the current connections. Used for fan-out /
// shutdown without holding the lock during I/O. O(n) time and space.
func (r *Registry) Snapshot() []Conn {
	r.mu.RLock()
	defer r.mu.RUnlock()
	out := make([]Conn, 0, len(r.conns))
	for _, c := range r.conns {
		out = append(out, c)
	}
	return out
}

// CloseAll closes every live connection with reason (used on graceful shutdown).
// It snapshots first so no connection Close runs under the registry lock. O(n).
func (r *Registry) CloseAll(reason string) {
	for _, c := range r.Snapshot() {
		c.Close(reason)
	}
}

// Wake nudges the live connection of peerID, if it supports it, and reports
// whether a nudge was sent. It never blocks the caller beyond the
// connection's write timeout and never touches the registry lock during I/O.
func (r *Registry) Wake(ctx context.Context, peerID string) bool {
	c, ok := r.Lookup(peerID)
	if !ok {
		return false
	}
	w, ok := c.(interface{ Wake(context.Context) error })
	return ok && w.Wake(ctx) == nil
}

// CloseByPeerID force-closes the live connection for peerID (if any). This is
// what makes revocation effective against an ALREADY-open socket immediately
// (see enrollment.ConnectionCloser), instead of waiting for a read timeout,
// failed keepalive ping, or Hub restart.
//
// It uses CloseNow, not Close: Close performs the WebSocket close handshake,
// which writes a close frame and then BLOCKS WAITING UP TO ~5s for the peer
// to send one back — a revoked (potentially adversarial, or simply
// unresponsive) peer may never do so, and the caller here (enrollment's
// RevokePeer, invoked synchronously from the owner API) must not be made to
// block on that. reason is accepted for interface-call-site symmetry with
// other close paths but is not carried on this path (CloseNow sends no close
// frame); it is not logged here because the registry has no logger — callers
// that need an audit trail log their own reason (enrollment already does).
//
// CloseNow runs outside the registry lock, same rationale as CloseAll:
// closing may still touch the network/OS socket and must never run while
// holding r.mu. The owning connection's own reader loop deregisters it
// (identity-checked) once the close unblocks its read, so no explicit Remove
// is needed here. Returns true if a live connection was found (and closed)
// for peerID.
func (r *Registry) CloseByPeerID(peerID, _ string) bool {
	c, ok := r.Lookup(peerID)
	if !ok {
		return false
	}
	c.CloseNow()
	return true
}
