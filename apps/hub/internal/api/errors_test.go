package api

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/openclaw/superlink/hub/internal/conversation"
)

func TestWriteErrorMapsQuotaTo429WithStableReason(t *testing.T) {
	rec := httptest.NewRecorder()
	writeError(rec, fmt.Errorf("open conversation: %w", &conversation.QuotaError{Reason: conversation.ReasonMaxConcurrent}))

	if rec.Code != http.StatusTooManyRequests {
		t.Fatalf("status = %d, want %d", rec.Code, http.StatusTooManyRequests)
	}
	if got := rec.Header().Get("Content-Type"); got != "application/problem+json" {
		t.Fatalf("content-type = %q", got)
	}
	var got problem
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if got.Status != http.StatusTooManyRequests || got.Title != "Too Many Requests" || got.Reason != conversation.ReasonMaxConcurrent {
		t.Fatalf("problem = %+v", got)
	}
}
