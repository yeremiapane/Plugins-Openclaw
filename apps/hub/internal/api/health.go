package api

import (
	"encoding/json"
	"net/http"
	"time"

	"github.com/openclaw/superlink/hub/internal/auth"
	"github.com/openclaw/superlink/hub/internal/domain"
	"github.com/openclaw/superlink/hub/internal/enrollment"
)

const (
	actionHealthAck = "health.ack"
	// A resolved issue stays listed this long so the admin can see it cleared.
	healthResolvedKeep = 24 * time.Hour
)

type reportHealthRequest struct {
	Issues []domain.HealthIssue `json:"issues"`
}

func (rt *Router) storeHealth(w http.ResponseWriter, r *http.Request, ownerID, peerID string, issues []domain.HealthIssue) {
	list, ok := domain.NormalizeHealth(issues)
	if !ok {
		writeProblem(w, http.StatusBadRequest)
		return
	}
	now := time.Now().UTC()
	if err := rt.health.ReplaceHealth(r.Context(), ownerID, peerID, list, now); err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"status": "ok", "count": len(list)})
}

// handlePeerReportHealth stores the calling peer's full health snapshot. The
// body-bound peer signature means a peer can only ever describe itself.
func (rt *Router) handlePeerReportHealth(w http.ResponseWriter, r *http.Request) {
	peerID, err := rt.authenticatePeer(w, r)
	if err != nil {
		writeProblem(w, http.StatusUnauthorized)
		return
	}
	var req reportHealthRequest
	if err := rt.decodeJSON(w, r, &req); err != nil {
		writeError(w, err)
		return
	}
	peer, err := rt.peers.GetPeer(r.Context(), peerID)
	if err != nil {
		writeError(w, err)
		return
	}
	rt.storeHealth(w, r, peer.OwnerID, peerID, req.Issues)
}

// handleOwnerReportHealth stores the health snapshot of the owner's own machine.
func (rt *Router) handleOwnerReportHealth(w http.ResponseWriter, r *http.Request) {
	var req reportHealthRequest
	if err := rt.decodeJSON(w, r, &req); err != nil {
		writeError(w, err)
		return
	}
	rt.storeHealth(w, r, sessionOwner(r), "", req.Issues)
}

func (rt *Router) handleListHealth(w http.ResponseWriter, r *http.Request) {
	list, err := rt.health.ListHealth(r.Context(), sessionOwner(r), time.Now().UTC().Add(-healthResolvedKeep))
	if err != nil {
		writeError(w, err)
		return
	}
	open, unacked := 0, 0
	for _, h := range list {
		if h.ResolvedAt == nil {
			open++
			if h.AckedAt == nil {
				unacked++
			}
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{"issues": list, "open": open, "unacked": unacked})
}

// handleAckHealth marks an open issue as seen. It is a state change by the
// admin, so it needs the same fresh live-guard proof as other admin writes.
func (rt *Router) handleAckHealth(w http.ResponseWriter, r *http.Request) {
	var req reasonRequest // the dashboard sends {reason, liveGuard} for every signed write
	if err := rt.decodeJSON(w, r, &req); err != nil {
		writeError(w, err)
		return
	}
	id := r.PathValue("id")
	if !domain.ValidHealthID(id) {
		writeProblem(w, http.StatusBadRequest)
		return
	}
	owner := sessionOwner(r)
	token := auth.EncodeGuardToken(req.LiveGuard)
	if !rt.guard.VerifyLiveGuard(r.Context(), owner, token, enrollment.GuardBinding{Action: actionHealthAck, PairingID: id}) {
		writeProblem(w, http.StatusForbidden)
		return
	}
	h, err := rt.health.AckHealth(r.Context(), owner, id, time.Now().UTC())
	if err != nil {
		writeError(w, err)
		return
	}
	if rt.auditLog != nil {
		meta, _ := json.Marshal(map[string]string{"peerId": h.PeerID, "key": h.Key, "kind": h.Kind})
		target := id
		_ = rt.auditLog.Append(r.Context(), domain.AuditEvent{
			ID: domain.NewID(domain.PrefixAudit), ActorID: owner, Action: "health.ack",
			TargetID: &target, Decision: "allow", Metadata: meta, HappenedAt: time.Now().UTC(),
		})
	}
	writeJSON(w, http.StatusOK, h)
}
