package router

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

// attachmentVectorFixture mirrors the shared Go<->TS contract fixture
// wrapper in packages/protocol/testdata/attachment-vectors/*.json.
type attachmentVectorFixture struct {
	Name                    string          `json:"name"`
	Description             string          `json:"description"`
	Kind                    string          `json:"kind"`
	Payload                 json.RawMessage `json:"payload"`
	ShouldDecode            bool            `json:"shouldDecode"`
	ExpectedAttachmentCount int             `json:"expectedAttachmentCount"`
}

// attachmentVectorsDir is the fixture directory shared with the TS plugin's
// attachment-vectors.test.ts. Both languages decode the exact same bytes
// through their REAL decode path, so a field-name/shape disagreement between
// the Go Hub and the TS plugin for the "attachments" field (the "bug #3"
// failure mode: a differently-named field silently dropped, not rejected)
// fails loudly in at least one language instead of being silently dropped.
const attachmentVectorsDir = "../../../../packages/protocol/testdata/attachment-vectors"

func loadAttachmentVectors(t *testing.T) []attachmentVectorFixture {
	t.Helper()
	entries, err := os.ReadDir(attachmentVectorsDir)
	if err != nil {
		t.Fatalf("read attachment-vectors dir: %v", err)
	}
	var fixtures []attachmentVectorFixture
	for _, e := range entries {
		if e.IsDir() || filepath.Ext(e.Name()) != ".json" {
			continue
		}
		data, err := os.ReadFile(filepath.Join(attachmentVectorsDir, e.Name()))
		if err != nil {
			t.Fatalf("read fixture %s: %v", e.Name(), err)
		}
		var fx attachmentVectorFixture
		if err := json.Unmarshal(data, &fx); err != nil {
			t.Fatalf("parse fixture %s: %v", e.Name(), err)
		}
		fixtures = append(fixtures, fx)
	}
	if len(fixtures) == 0 {
		t.Fatal("no attachment-vectors fixtures found")
	}
	return fixtures
}

// TestPayloadTextAttachmentVectors decodes every shared fixture through the
// REAL payloadText decode path — the actual gate an inbound peer ANSWER /
// CLARIFICATION_REQUEST payload passes through — and asserts the outcome the
// fixture declares (shouldDecode / expectedAttachmentCount). This is the
// regression guard against the attachments field silently disagreeing
// between the Go Hub and the TS plugin.
func TestPayloadTextAttachmentVectors(t *testing.T) {
	for _, fx := range loadAttachmentVectors(t) {
		t.Run(fx.Name, func(t *testing.T) {
			_, attachments, err := payloadText(fx.Payload)
			if fx.ShouldDecode {
				if err != nil {
					t.Fatalf("%s: expected successful decode, got error: %v", fx.Description, err)
				}
				if len(attachments) != fx.ExpectedAttachmentCount {
					t.Fatalf("%s: expected %d attachments, got %d", fx.Description, fx.ExpectedAttachmentCount, len(attachments))
				}
			} else if err == nil {
				t.Fatalf("%s: expected decode to be rejected, but it succeeded", fx.Description)
			}
		})
	}
}
