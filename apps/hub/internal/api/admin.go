package api

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/openclaw/superlink/hub/internal/admincfg"
	"github.com/openclaw/superlink/hub/internal/auth"
	"github.com/openclaw/superlink/hub/internal/domain"
	"github.com/openclaw/superlink/hub/internal/httpx"
)

// Read-only admin surface. These routes are mounted ONLY by NewAdminRouter on
// the private admin listener; they never exist on the public (tunnelled) mux.

// InviteLister reads an owner's invites.
type InviteLister interface {
	ListInvitesByOwner(ctx context.Context, ownerID string, page domain.Page) ([]domain.Invite, error)
}

// ConversationLister reads an owner's conversations and per-peer tallies.
type ConversationLister interface {
	ListConversationsByOwner(ctx context.Context, ownerID string, f domain.ConversationFilter) ([]domain.Conversation, error)
	CountConversationsByPeer(ctx context.Context, ownerID, peerID string) (domain.ConversationCounts, error)
}

// DeliveryLister reads an owner's outbox.
type DeliveryLister interface {
	ListDeliveriesByOwner(ctx context.Context, ownerID string, f domain.DeliveryFilter) ([]domain.Delivery, error)
}

// AuditLister reads the audit trail.
type AuditLister interface {
	List(ctx context.Context, f domain.AuditFilter) ([]domain.AuditEvent, error)
}

// AuditWriter appends an authorization decision. Settings denials use it.
type AuditWriter interface {
	Append(ctx context.Context, e domain.AuditEvent) error
}

// AdminDeps are the extra dependencies of the admin read routes.
type AdminDeps struct {
	Invites       InviteLister
	Conversations ConversationLister
	Deliveries    DeliveryLister
	Audit         AuditLister
	// Detail backs GET /v1/conversations/{id}. Nil leaves that route unmounted.
	Detail DetailSource
	// AuditWrite records denied policy and edge attempts. Nil skips that record.
	AuditWrite AuditWriter
	// ConfigView returns the non-secret runtime config (config.Config.AdminView).
	ConfigView func() map[string]any
	// Settings is the panel controller. Nil keeps the config endpoint read-only.
	Settings *admincfg.Controller
}

var errAdminDeps = errors.New("api: every AdminDeps field is required")

// NewAdminRouter builds the private-listener mux: health, every owner route,
// attachment download and the read-only admin routes.
func NewAdminRouter(d Deps, a AdminDeps) (*http.ServeMux, error) {
	if a.Invites == nil || a.Conversations == nil || a.Deliveries == nil || a.Audit == nil || a.ConfigView == nil {
		return nil, errAdminDeps
	}
	rt, err := newRouter(d)
	if err != nil {
		return nil, err
	}
	mux := http.NewServeMux()
	mux.Handle("GET /healthz", httpx.Healthz())
	mux.Handle("GET /readyz", httpx.Readyz(d.Pinger, rt.readyzTimeout))
	mux.HandleFunc("GET /v1/attachments/{id}", rt.handleDownloadAttachment)
	rt.registerOwner(mux)

	ar := &adminRouter{Router: rt, deps: a}
	mux.HandleFunc("GET /v1/invites", rt.requireScope(auth.ScopeInviteRead, strictQuery(ar.handleListInvites)))
	mux.HandleFunc("GET /v1/peers/{peer_id}", rt.requireScope(auth.ScopePeerList, ar.handleGetPeer))
	mux.HandleFunc("GET /v1/conversations", rt.requireScope(auth.ScopeConversationRead, strictQuery(ar.handleListConversations)))
	if a.Detail != nil {
		mux.HandleFunc("GET /v1/conversations/{id}", rt.requireScope(auth.ScopeConversationRead, strictQuery(ar.handleConversationDetail)))
	}
	mux.HandleFunc("GET /v1/deliveries", rt.requireScope(auth.ScopeDeliveryRead, strictQuery(ar.handleListDeliveries)))
	mux.HandleFunc("GET /v1/audit-events", rt.requireScope(auth.ScopeAuditRead, strictQuery(ar.handleListAudit)))
	mux.HandleFunc("GET /v1/admin/config", rt.requireScope(auth.ScopeConfigRead, ar.handleConfig))
	if a.Settings != nil {
		mux.HandleFunc("PUT /v1/admin/policy", rt.requireScope(auth.ScopeConfigRead, ar.handlePutPolicy))
		mux.HandleFunc("PUT /v1/admin/edge", rt.requireScope(auth.ScopeConfigRead, ar.handlePutEdge))
	}
	return mux, nil
}

// strictQuery rejects a malformed query string instead of letting net/http
// silently drop the bad pairs (which would turn a broken cursor into page one).
func strictQuery(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if _, err := url.ParseQuery(r.URL.RawQuery); err != nil {
			writeProblem(w, http.StatusBadRequest)
			return
		}
		next(w, r)
	}
}

type adminRouter struct {
	*Router
	deps AdminDeps
}

// parsePage reads limit and cursor. Anything malformed is a 400, never a
// silent default, so a client bug cannot masquerade as an empty result.
func parsePage(r *http.Request) (domain.Page, error) {
	q := r.URL.Query()
	var p domain.Page
	if v := q.Get("limit"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n < 1 || n > domain.MaxListLimit {
			return p, domain.ErrValidation
		}
		p.Limit = n
	}
	if v := q.Get("cursor"); v != "" {
		c, err := domain.DecodeCursor(v)
		if err != nil {
			return p, err
		}
		p.Before = &c
	}
	return p, nil
}

func parseTime(v string) (*time.Time, error) {
	if v == "" {
		return nil, nil
	}
	t, err := time.Parse(time.RFC3339, v)
	if err != nil {
		return nil, domain.ErrValidation
	}
	return &t, nil
}

// nextCursor returns the cursor for the next page, or "" when this page was
// not full (and therefore is the last one).
func nextCursor(n, limit int, at time.Time, id string) string {
	if n == 0 || n < limit {
		return ""
	}
	return domain.Cursor{At: at, ID: id}.Encode()
}

type inviteListView struct {
	ID         string             `json:"id"`
	Label      string             `json:"label"`
	Scope      string             `json:"scope"`
	State      domain.InviteState `json:"state"`
	ExpiresAt  time.Time          `json:"expiresAt"`
	RedeemedAt *time.Time         `json:"redeemedAt,omitempty"`
	RevokedAt  *time.Time         `json:"revokedAt,omitempty"`
	CreatedAt  time.Time          `json:"createdAt"`
}

type invitesResponse struct {
	Invites    []inviteListView `json:"invites"`
	NextCursor string           `json:"nextCursor,omitempty"`
}

func (ar *adminRouter) handleListInvites(w http.ResponseWriter, r *http.Request) {
	page, err := parsePage(r)
	if err != nil {
		writeError(w, err)
		return
	}
	rows, err := ar.deps.Invites.ListInvitesByOwner(r.Context(), sessionOwner(r), page)
	if err != nil {
		writeError(w, err)
		return
	}
	now := time.Now()
	out := make([]inviteListView, 0, len(rows))
	for _, i := range rows {
		out = append(out, inviteListView{
			ID: i.ID, Label: i.Label, Scope: i.Scope, State: i.State(now),
			ExpiresAt: i.ExpiresAt, RedeemedAt: i.RedeemedAt, RevokedAt: i.RevokedAt, CreatedAt: i.CreatedAt,
		})
	}
	resp := invitesResponse{Invites: out}
	if n := len(rows); n > 0 {
		resp.NextCursor = nextCursor(n, page.EffectiveLimit(), rows[n-1].CreatedAt, rows[n-1].ID)
	}
	writeJSON(w, http.StatusOK, resp)
}

type conversationTally struct {
	Total          int            `json:"total"`
	ByStatus       map[string]int `json:"byStatus"`
	LastActivityAt *time.Time     `json:"lastActivityAt,omitempty"`
}

type peerDetailView struct {
	peerView
	Conversations conversationTally `json:"conversations"`
}

func (ar *adminRouter) handleGetPeer(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("peer_id")
	if !validID(id) {
		writeProblem(w, http.StatusBadRequest)
		return
	}
	owner := sessionOwner(r)
	p, err := ar.peers.GetPeer(r.Context(), id)
	switch {
	case err == nil && p.OwnerID != owner:
		// Someone else's peer is indistinguishable from a missing one.
		writeProblem(w, http.StatusNotFound)
		return
	case err != nil:
		writeError(w, err)
		return
	}
	counts, err := ar.deps.Conversations.CountConversationsByPeer(r.Context(), owner, id)
	if err != nil {
		writeError(w, err)
		return
	}
	v := peerDetailView{peerView: ar.peerViewOf(p)}
	v.Conversations.Total = counts.Total
	v.Conversations.LastActivityAt = counts.LastActivityAt
	v.Conversations.ByStatus = make(map[string]int, len(counts.ByStatus))
	for k, n := range counts.ByStatus {
		v.Conversations.ByStatus[string(k)] = n
	}
	writeJSON(w, http.StatusOK, v)
}

type conversationsResponse struct {
	Conversations []domain.Conversation `json:"conversations"`
	NextCursor    string                `json:"nextCursor,omitempty"`
}

func (ar *adminRouter) handleListConversations(w http.ResponseWriter, r *http.Request) {
	page, err := parsePage(r)
	if err != nil {
		writeError(w, err)
		return
	}
	q := r.URL.Query()
	f := domain.ConversationFilter{Page: page}
	if v := q.Get("peer_id"); v != "" {
		if !validID(v) {
			writeProblem(w, http.StatusBadRequest)
			return
		}
		f.PeerID = v
	}
	if v := q.Get("status"); v != "" {
		f.Status = domain.ConversationStatus(v)
		if !f.Status.Valid() {
			writeProblem(w, http.StatusBadRequest)
			return
		}
	}
	if f.Since, err = parseTime(q.Get("since")); err != nil {
		writeError(w, err)
		return
	}
	if f.Until, err = parseTime(q.Get("until")); err != nil {
		writeError(w, err)
		return
	}
	rows, err := ar.deps.Conversations.ListConversationsByOwner(r.Context(), sessionOwner(r), f)
	if err != nil {
		writeError(w, err)
		return
	}
	if rows == nil {
		rows = []domain.Conversation{}
	}
	resp := conversationsResponse{Conversations: rows}
	if n := len(rows); n > 0 {
		resp.NextCursor = nextCursor(n, page.EffectiveLimit(), rows[n-1].CreatedAt, rows[n-1].ID)
	}
	writeJSON(w, http.StatusOK, resp)
}

type deliveriesResponse struct {
	Deliveries []domain.Delivery `json:"deliveries"`
	NextCursor string            `json:"nextCursor,omitempty"`
}

func (ar *adminRouter) handleListDeliveries(w http.ResponseWriter, r *http.Request) {
	page, err := parsePage(r)
	if err != nil {
		writeError(w, err)
		return
	}
	q := r.URL.Query()
	f := domain.DeliveryFilter{Page: page}
	if v := q.Get("peer_id"); v != "" {
		if !validID(v) {
			writeProblem(w, http.StatusBadRequest)
			return
		}
		f.PeerID = v
	}
	if v := q.Get("state"); v != "" {
		f.State = domain.DeliveryState(v)
		if !f.State.Valid() {
			writeProblem(w, http.StatusBadRequest)
			return
		}
	}
	if v := q.Get("quarantined"); v != "" {
		b, err := strconv.ParseBool(v)
		if err != nil {
			writeProblem(w, http.StatusBadRequest)
			return
		}
		f.QuarantinedOnly = b
	}
	if f.Since, err = parseTime(q.Get("since")); err != nil {
		writeError(w, err)
		return
	}
	if f.Until, err = parseTime(q.Get("until")); err != nil {
		writeError(w, err)
		return
	}
	rows, err := ar.deps.Deliveries.ListDeliveriesByOwner(r.Context(), sessionOwner(r), f)
	if err != nil {
		writeError(w, err)
		return
	}
	if rows == nil {
		rows = []domain.Delivery{}
	}
	resp := deliveriesResponse{Deliveries: rows}
	if n := len(rows); n > 0 {
		resp.NextCursor = nextCursor(n, page.EffectiveLimit(), rows[n-1].CreatedAt, rows[n-1].ID)
	}
	writeJSON(w, http.StatusOK, resp)
}

type auditResponse struct {
	Events     []domain.AuditEvent `json:"events"`
	NextCursor string              `json:"nextCursor,omitempty"`
}

func (ar *adminRouter) handleListAudit(w http.ResponseWriter, r *http.Request) {
	page, err := parsePage(r)
	if err != nil {
		writeError(w, err)
		return
	}
	q := r.URL.Query()
	f := domain.AuditFilter{Page: page}
	if v := q.Get("actor_id"); v != "" {
		if !validOperatorField(v, maxIDLen, false) {
			writeProblem(w, http.StatusBadRequest)
			return
		}
		f.ActorID = v
	}
	if v := q.Get("peer_id"); v != "" {
		if !validID(v) {
			writeProblem(w, http.StatusBadRequest)
			return
		}
		f.PeerID = v
	}
	if v := q.Get("action"); v != "" {
		if !validOperatorField(v, 128, false) || strings.ContainsAny(v, " \t") {
			writeProblem(w, http.StatusBadRequest)
			return
		}
		f.Action = v
	}
	if v := q.Get("decision"); v != "" {
		if v != "allow" && v != "deny" {
			writeProblem(w, http.StatusBadRequest)
			return
		}
		f.Decision = v
	}
	if v := q.Get("target"); v != "" {
		if !validOperatorField(v, 128, false) || strings.ContainsAny(v, " \t") {
			writeProblem(w, http.StatusBadRequest)
			return
		}
		f.Target = v
	}
	if f.Since, err = parseTime(q.Get("since")); err != nil {
		writeError(w, err)
		return
	}
	if f.Until, err = parseTime(q.Get("until")); err != nil {
		writeError(w, err)
		return
	}
	rows, err := ar.deps.Audit.List(r.Context(), f)
	if err != nil {
		writeError(w, err)
		return
	}
	if rows == nil {
		rows = []domain.AuditEvent{}
	}
	if ar.governance != nil {
		if g, gerr := ar.governance.GetGovernance(r.Context(), sessionOwner(r)); gerr == nil && g.MaskExports {
			maskAudit(rows)
		}
	}
	resp := auditResponse{Events: rows}
	if n := len(rows); n > 0 {
		resp.NextCursor = nextCursor(n, page.EffectiveLimit(), rows[n-1].HappenedAt, rows[n-1].ID)
	}
	writeJSON(w, http.StatusOK, resp)
}

func (ar *adminRouter) handleConfig(w http.ResponseWriter, _ *http.Request) {
	view := ar.deps.ConfigView()
	if ar.deps.Settings != nil {
		view["edge"] = ar.deps.Settings.View()
	}
	writeJSON(w, http.StatusOK, view)
}
