package api

import (
	"encoding/json"
	"errors"
	"net/http"

	"github.com/openclaw/superlink/hub/internal/attachment"
	"github.com/openclaw/superlink/hub/internal/conversation"
	"github.com/openclaw/superlink/hub/internal/domain"
)

// problem is an RFC-7807-style error body. It carries only a status and a fixed,
// non-sensitive title: internal error strings, secrets and stack detail are
// NEVER serialized, so a response can leak nothing about the failure beyond its
// category.
type problem struct {
	Status int    `json:"status"`
	Title  string `json:"title"`
	Reason string `json:"reason,omitempty"`
}

// writeProblem writes a problem+json error with the given status and a canonical
// title for that status. The underlying error is intentionally not included.
func writeProblem(w http.ResponseWriter, status int) {
	w.Header().Set("Content-Type", "application/problem+json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(problem{Status: status, Title: http.StatusText(status)})
}

// writeError maps a domain error to an HTTP status (fail-closed: an unrecognized
// error becomes 500, never a success). A service ErrUnauthorized means the
// authenticated owner is forbidden from THIS specific resource/action, so it
// maps to 403 — distinct from the 401 the middleware returns for a missing or
// invalid bearer.
func writeError(w http.ResponseWriter, err error) {
	var quotaErr *conversation.QuotaError
	var attachQuotaErr *attachment.QuotaError
	switch {
	case errors.Is(err, domain.ErrValidation):
		writeProblem(w, http.StatusBadRequest)
	case errors.Is(err, domain.ErrUnauthorized):
		writeProblem(w, http.StatusForbidden)
	case errors.Is(err, domain.ErrNotFound):
		writeProblem(w, http.StatusNotFound)
	case errors.Is(err, domain.ErrConflict),
		errors.Is(err, domain.ErrInvalidState),
		errors.Is(err, domain.ErrExpired),
		errors.Is(err, domain.ErrRevoked),
		errors.Is(err, domain.ErrNotApproved):
		writeProblem(w, http.StatusConflict)
	case errors.As(err, &quotaErr):
		writeQuotaProblem(w, quotaErr.Reason)
	case errors.As(err, &attachQuotaErr):
		writeQuotaProblem(w, attachQuotaErr.Reason)
	default:
		writeProblem(w, http.StatusInternalServerError)
	}
}

// writeProblemBody writes the problem body for a status with a reason; the
// caller has already set the headers and status.
func writeProblemBody(w http.ResponseWriter, status int, reason string) {
	_ = json.NewEncoder(w).Encode(problem{Status: status, Title: http.StatusText(status), Reason: reason})
}

// writeQuotaProblem writes the shared 429 body for a quota denial (both
// conversation.QuotaError and attachment.QuotaError use the identical shape).
func writeQuotaProblem(w http.ResponseWriter, reason string) {
	w.Header().Set("Content-Type", "application/problem+json")
	w.WriteHeader(http.StatusTooManyRequests)
	_ = json.NewEncoder(w).Encode(problem{
		Status: http.StatusTooManyRequests,
		Title:  http.StatusText(http.StatusTooManyRequests),
		Reason: reason,
	})
}

// writeJSON writes a success JSON body with the given status.
func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}
