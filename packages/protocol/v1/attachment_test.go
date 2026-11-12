package v1

import (
	"encoding/base64"
	"errors"
	"strings"
	"testing"
)

const validSHA256 = "922ed3d92805c7433c71f5a286f25f9d2b8d92bf4b5105d09633759e012275bf"

func validRefByID() AttachmentRef {
	return AttachmentRef{ID: "att_1", MimeType: "image/png", SizeBytes: 10, SHA256: validSHA256}
}

func validRefByData() AttachmentRef {
	return AttachmentRef{
		MimeType:  "text/plain",
		SizeBytes: 5,
		SHA256:    validSHA256,
		Data:      base64.StdEncoding.EncodeToString([]byte("hello")),
	}
}

func TestValidateAttachmentRef(t *testing.T) {
	tests := []struct {
		name    string
		mutate  func(*AttachmentRef)
		wantErr error
	}{
		{"valid by-reference", func(*AttachmentRef) {}, nil},
		{"missing mimeType", func(a *AttachmentRef) { a.MimeType = "  " }, ErrAttachmentMissingMimeType},
		{"negative size", func(a *AttachmentRef) { a.SizeBytes = -1 }, ErrAttachmentNegativeSize},
		{"bad sha256 length", func(a *AttachmentRef) { a.SHA256 = "abc" }, ErrAttachmentBadSHA256},
		{"bad sha256 chars", func(a *AttachmentRef) { a.SHA256 = strings.Repeat("z", 64) }, ErrAttachmentBadSHA256},
		{"neither id nor data", func(a *AttachmentRef) { a.ID = "" }, ErrAttachmentRefAmbiguous},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			a := validRefByID()
			tc.mutate(&a)
			err := ValidateAttachmentRef(a)
			if tc.wantErr == nil {
				if err != nil {
					t.Fatalf("expected no error, got %v", err)
				}
				return
			}
			if !errors.Is(err, tc.wantErr) {
				t.Fatalf("expected %v, got %v", tc.wantErr, err)
			}
		})
	}
}

func TestValidateAttachmentRefInlineData(t *testing.T) {
	t.Run("valid inline", func(t *testing.T) {
		if err := ValidateAttachmentRef(validRefByData()); err != nil {
			t.Fatalf("expected no error, got %v", err)
		}
	})
	t.Run("both id and data set is ambiguous", func(t *testing.T) {
		a := validRefByData()
		a.ID = "att_1"
		if err := ValidateAttachmentRef(a); !errors.Is(err, ErrAttachmentRefAmbiguous) {
			t.Fatalf("expected ErrAttachmentRefAmbiguous, got %v", err)
		}
	})
	t.Run("not valid base64", func(t *testing.T) {
		a := validRefByData()
		a.Data = "not-base64!!"
		if err := ValidateAttachmentRef(a); !errors.Is(err, ErrAttachmentBadInlineData) {
			t.Fatalf("expected ErrAttachmentBadInlineData, got %v", err)
		}
	})
	t.Run("exceeds MaxInlineAttachmentBytes", func(t *testing.T) {
		a := validRefByData()
		a.Data = base64.StdEncoding.EncodeToString(make([]byte, MaxInlineAttachmentBytes+1))
		if err := ValidateAttachmentRef(a); !errors.Is(err, ErrAttachmentInlineTooLarge) {
			t.Fatalf("expected ErrAttachmentInlineTooLarge, got %v", err)
		}
	})
}

func TestValidateAttachmentRefs(t *testing.T) {
	if err := ValidateAttachmentRefs(nil); err != nil {
		t.Fatalf("nil slice must be valid (no attachments): %v", err)
	}
	if err := ValidateAttachmentRefs([]AttachmentRef{validRefByID(), validRefByData()}); err != nil {
		t.Fatalf("all-valid slice must be valid: %v", err)
	}
	bad := validRefByID()
	bad.SHA256 = "nope"
	if err := ValidateAttachmentRefs([]AttachmentRef{validRefByID(), bad}); err == nil {
		t.Fatal("a single malformed entry must reject the whole slice")
	}
}
