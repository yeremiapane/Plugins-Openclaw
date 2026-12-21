// Package metrics is the Hub's Prometheus exposition surface: a dedicated
// registry (never the global default, so test/package init order cannot
// double-register) plus the counters/gauges/histograms wired in from the WSS
// admission guard, the router, the delivery engine, the live-owner guard and
// the owner HTTP API.
//
// Security posture: every metric and label here is drawn from values already
// treated as non-sensitive elsewhere in this codebase (e.g. peerID/ownerID are
// already logged and audited in plaintext — see internal/router and
// internal/delivery). No label ever carries a token, secret, nonce, signature
// or request/response body. Label sets are deliberately bounded to small,
// closed vocabularies (reason codes, HTTP method+route+status) — never a raw
// peer/owner/message/delivery id — so cardinality stays flat regardless of
// fleet size.
package metrics

import (
	"bufio"
	"crypto/sha256"
	"crypto/subtle"
	"fmt"
	"net"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/collectors"
	"github.com/prometheus/client_golang/prometheus/promauto"
	"github.com/prometheus/client_golang/prometheus/promhttp"
)

// Registry is the Hub's own Prometheus registry (not prometheus.DefaultRegisterer).
// Keeping it package-local avoids cross-package double-registration panics and
// keeps exposition limited to metrics this package explicitly defines.
var Registry = prometheus.NewRegistry()

func init() {
	// Standard process/runtime metrics (process_*, go_*): cheap, operationally
	// useful (e.g. process uptime/memory for the "hub down" alert's companion
	// dashboards) and carry no application data.
	Registry.MustRegister(
		collectors.NewProcessCollector(collectors.ProcessCollectorOpts{}),
		collectors.NewGoCollector(),
	)
}

// factory registers every metric below against Registry (not the global
// default registerer).
var factory = promauto.With(Registry)

// --- WSS admission (internal/wsslimit, internal/router) ---

// WSSConnectionsActive is the number of currently registered (post-handshake)
// peer connections. Mirrors registry.Registry.Count(); kept as its own gauge
// so /metrics does not need a reference to the registry.
var WSSConnectionsActive = factory.NewGauge(prometheus.GaugeOpts{
	Name: "hub_wss_connections_active",
	Help: "Number of currently registered (post-handshake) peer WSS connections.",
})

// WSSConnectionsAcceptedTotal counts successful post-handshake registrations.
var WSSConnectionsAcceptedTotal = factory.NewCounter(prometheus.CounterOpts{
	Name: "hub_wss_connections_accepted_total",
	Help: "Total peer WSS connections successfully handshaked and registered.",
})

// Reason labels for WSSConnectionsRejectedTotal. These are the distinct
// rejection code paths already present pre-handshake (internal/wsslimit) and
// at registration (internal/router): a closed, small vocabulary, never a
// free-form error string.
const (
	ReasonAcceptRateLimited = "accept_rate_limited" // wsslimit: per-IP accept-rate bucket exhausted
	ReasonPerIPCapacity     = "per_ip_capacity"     // wsslimit: per-IP concurrent pre-handshake socket cap
	ReasonHandshakeFailed   = "handshake_failed"    // router: challenge/PoP handshake rejected
	ReasonRegistryCapacity  = "registry_capacity"   // router: HUB_WSS_MAX_CONNECTIONS cap reached
)

// WSSConnectionsRejectedTotal counts rejected connection attempts by reason.
var WSSConnectionsRejectedTotal = factory.NewCounterVec(prometheus.CounterOpts{
	Name: "hub_wss_connections_rejected_total",
	Help: "Total rejected WSS connection attempts, by reason.",
}, []string{"reason"})

// Reason labels for WSSFramesRejectedTotal: the distinct inbound-frame
// rejection paths in internal/router's read loop.
const (
	ReasonFrameRateExceeded = "rate_exceeded"    // per-peer inbound frame budget exceeded
	ReasonFrameMalformed    = "malformed"        // JSON decode failure
	ReasonFrameInvalid      = "invalid_envelope" // protocol.Validate rejected the envelope
)

// WSSFramesRejectedTotal counts inbound WSS frames rejected before dispatch,
// by reason. The frame content is never included; only the reason code.
var WSSFramesRejectedTotal = factory.NewCounterVec(prometheus.CounterOpts{
	Name: "hub_wss_frames_rejected_total",
	Help: "Total inbound WSS frames rejected before dispatch, by reason.",
}, []string{"reason"})

// --- Delivery engine (internal/delivery) ---

// DeliveryAttemptsTotal counts every dispatch attempt handed to the transport
// (SendToPeer), regardless of outcome.
var DeliveryAttemptsTotal = factory.NewCounter(prometheus.CounterOpts{
	Name: "hub_delivery_attempts_total",
	Help: "Total delivery dispatch attempts handed to the peer transport.",
})

// DeliveryAckedTotal counts deliveries that reached terminal (first-time, not
// idempotent-duplicate) ack.
var DeliveryAckedTotal = factory.NewCounter(prometheus.CounterOpts{
	Name: "hub_delivery_acked_total",
	Help: "Total deliveries that reached terminal peer-acked state.",
})

// DeliveryRetriesTotal counts deliveries rescheduled with backoff (transport
// failure or transient load error), short of dead-lettering.
var DeliveryRetriesTotal = factory.NewCounter(prometheus.CounterOpts{
	Name: "hub_delivery_retries_total",
	Help: "Total deliveries rescheduled for retry with backoff.",
})

// DeliveryDeadLettersTotal counts dead-lettered deliveries by reason code
// (delivery.Reason* constants: transport_error exhaustion, payload_too_large,
// invalid_envelope, max_attempts_exhausted, message_not_found, ...).
var DeliveryDeadLettersTotal = factory.NewCounterVec(prometheus.CounterOpts{
	Name: "hub_delivery_dead_letters_total",
	Help: "Total deliveries dead-lettered, by reason code.",
}, []string{"reason"})

// DeliveryQuarantinedTotal counts deliveries marked UNKNOWN pending manual
// reconciliation (ReconcileUnknown), which blocks auto-rerun.
var DeliveryQuarantinedTotal = factory.NewCounter(prometheus.CounterOpts{
	Name: "hub_delivery_quarantined_total",
	Help: "Total deliveries quarantined (execution outcome UNKNOWN) pending reconciliation.",
})

// --- Live-owner guard (internal/auth) ---

// Reason labels for AuthLiveGuardFailuresTotal: the distinct hard-deny paths
// inside LiveGuard.VerifyLiveGuard. Never includes the owner id, action or any
// proof material — only why the proof was rejected.
const (
	ReasonGuardMalformedToken  = "malformed_token"
	ReasonGuardMalformedNonce  = "malformed_nonce"
	ReasonGuardMalformedSig    = "malformed_signature"
	ReasonGuardFutureTimestamp = "future_timestamp"
	ReasonGuardStale           = "stale"
	ReasonGuardUnknownOwnerKey = "unknown_owner_key"
	ReasonGuardBadSignature    = "bad_signature"
	ReasonGuardReplayedNonce   = "replayed_nonce"
)

// AuthLiveGuardFailuresTotal counts live-owner-guard proof verification
// failures by reason. Labeled only by reason (not owner id) to keep
// cardinality flat; the owner id is already a single-tenant, per-deployment
// constant so it would add no diagnostic value as a label.
var AuthLiveGuardFailuresTotal = factory.NewCounterVec(prometheus.CounterOpts{
	Name: "hub_auth_liveguard_failures_total",
	Help: "Total live-owner-guard proof verification failures, by reason.",
}, []string{"reason"})

// --- Owner HTTP API (internal/api, cmd/superlink-hub) ---

// HTTPRequestsTotal counts owner-API HTTP requests by method, route pattern
// (the net/http 1.22 ServeMux pattern, e.g. "POST /v1/pairings/{id}/approve-owner"
// — never the concrete path with a live id substituted in) and response status.
var HTTPRequestsTotal = factory.NewCounterVec(prometheus.CounterOpts{
	Name: "hub_http_requests_total",
	Help: "Total owner-API HTTP requests, by method, route pattern and status.",
}, []string{"method", "route", "status"})

// HTTPRequestDurationSeconds observes owner-API request latency by method and
// route pattern. A duration is a distribution, not a point-in-time value, so
// it is a Histogram (not a Gauge).
var HTTPRequestDurationSeconds = factory.NewHistogramVec(prometheus.HistogramOpts{
	Name:    "hub_http_request_duration_seconds",
	Help:    "Owner-API HTTP request duration in seconds, by method and route pattern.",
	Buckets: prometheus.DefBuckets,
}, []string{"method", "route"})

// Handler returns the /metrics HTTP handler serving Registry in the
// Prometheus text exposition format. When token is non-empty, the handler
// gates access behind "Authorization: Bearer <token>", requiring an exact
// match verified with a SHA-256 + constant-time compare — the same pattern
// internal/auth.Authenticator uses for the owner API bearer (hash both sides,
// compare with crypto/subtle, never a short-circuiting == on raw bytes) — so
// this is never a separate, weaker comparison. When token is empty (the
// default), the handler is left exactly as before: unauthenticated, matching
// the existing /healthz and /readyz convention.
func Handler(token string) http.Handler {
	base := promhttp.HandlerFor(Registry, promhttp.HandlerOpts{Registry: Registry})

	token = strings.TrimSpace(token)
	if token == "" {
		return base
	}
	wantSum := sha256.Sum256([]byte(token))
	want := wantSum[:]

	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		presentedSum := sha256.Sum256([]byte(bearerToken(r.Header.Get("Authorization"))))
		// ConstantTimeCompare returns 0 on a length mismatch too, so a missing or
		// malformed Authorization header and a wrong token both fail closed via
		// the same path (no early-out timing oracle).
		if subtle.ConstantTimeCompare(presentedSum[:], want) != 1 {
			w.Header().Set("WWW-Authenticate", `Bearer realm="metrics"`)
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		base.ServeHTTP(w, r)
	})
}

// bearerToken extracts the token from an "Authorization: Bearer <token>"
// header, returning "" when absent or malformed. Duplicated from (rather than
// importing) internal/auth's identical helper: this package deliberately has
// no dependency on any business/auth package (see the package doc).
func bearerToken(header string) string {
	const prefix = "bearer "
	if len(header) < len(prefix) || !strings.EqualFold(header[:len(prefix)], prefix) {
		return ""
	}
	return strings.TrimSpace(header[len(prefix):])
}

// knownHTTPMethods is the small, closed set of HTTP methods the owner API
// actually registers (see internal/api's route table: only GET and POST).
// net/http does NOT restrict Request.Method server-side — any syntactically
// valid HTTP token is accepted as-is — and this mux is reachable
// unauthenticated on the Hub's public port, so without this allowlist a
// remote client sending many distinct/garbage method strings would create
// unbounded, permanent Prometheus time series (unbounded label cardinality),
// eventually exhausting memory in the single Hub process.
var knownHTTPMethods = map[string]bool{
	http.MethodGet:  true,
	http.MethodPost: true,
}

// normalizeMethod maps an arbitrary request method to the small closed label
// vocabulary in knownHTTPMethods, collapsing everything else (HEAD, PUT,
// DELETE, OPTIONS, TRACE, CONNECT, PATCH, and any garbage token a client may
// send — net/http accepts any syntactically valid token) to "other" so label
// cardinality stays flat regardless of what a remote, unauthenticated client
// sends.
func normalizeMethod(method string) string {
	if knownHTTPMethods[method] {
		return method
	}
	return "other"
}

// InstrumentMux wraps mux so every request it serves is counted and timed by
// method + matched route PATTERN (e.g. "POST /v1/pairings/{id}/approve-owner")
// and response status. The pattern — not the concrete request path — is used
// as the label, so a path parameter (pairing id, peer id, ...) never becomes
// label cardinality or leaks into exposition. Unmatched requests (404s that
// never resolved to a registered pattern) are labeled "unmatched". The
// request method is normalized to a small closed set (see normalizeMethod)
// before use as a label: net/http does not restrict Request.Method
// server-side, and this mux is reachable unauthenticated on the Hub's public
// port, so the raw method could otherwise be used to create unbounded label
// cardinality.
//
// mux.Handler is read-only (it does not invoke the handler), so calling it
// before mux.ServeHTTP is safe and does not change net/http's own routing
// behaviour (including how it later serves the same request).
func InstrumentMux(mux *http.ServeMux) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, pattern := mux.Handler(r)
		if pattern == "" {
			pattern = "unmatched"
		}
		method := normalizeMethod(r.Method)
		sw := &statusWriter{ResponseWriter: w, status: http.StatusOK}
		start := time.Now()
		mux.ServeHTTP(sw, r)
		HTTPRequestsTotal.WithLabelValues(method, pattern, strconv.Itoa(sw.status)).Inc()
		HTTPRequestDurationSeconds.WithLabelValues(method, pattern).Observe(time.Since(start).Seconds())
	})
}

// statusWriter captures the status code written by the wrapped handler so it
// can be recorded as a metric label after the handler returns.
type statusWriter struct {
	http.ResponseWriter
	status      int
	wroteHeader bool
}

func (w *statusWriter) WriteHeader(code int) {
	if !w.wroteHeader {
		w.status = code
		w.wroteHeader = true
	}
	w.ResponseWriter.WriteHeader(code)
}

func (w *statusWriter) Write(b []byte) (int, error) {
	// A handler that calls Write without WriteHeader implicitly sends 200, same
	// as the standard library.
	if !w.wroteHeader {
		w.WriteHeader(http.StatusOK)
	}
	return w.ResponseWriter.Write(b)
}

// Flush lets streaming handlers (server-sent events) push data through the wrapper.
func (w *statusWriter) Flush() {
	if f, ok := w.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}

// Hijack forwards to the wrapped ResponseWriter's http.Hijacker. Embedding
// http.ResponseWriter only promotes methods declared on that interface, so
// without this, wrapping breaks WebSocket upgrades (which hijack the
// connection): the upgrade library's hijack type-assertion fails and it
// responds 501 Not Implemented, even though the real underlying
// ResponseWriter supports hijacking.
// Unwrap lets http.NewResponseController reach the real writer, so a read
// deadline set on the controller applies to the connection under this wrapper.
func (w *statusWriter) Unwrap() http.ResponseWriter { return w.ResponseWriter }

func (w *statusWriter) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	hj, ok := w.ResponseWriter.(http.Hijacker)
	if !ok {
		return nil, nil, fmt.Errorf("underlying ResponseWriter does not implement http.Hijacker")
	}
	return hj.Hijack()
}
