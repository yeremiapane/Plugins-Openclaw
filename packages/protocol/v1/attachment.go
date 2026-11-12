package v1

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"
)

// MaxInlineAttachmentBytes is the shared Go, Hub, and TypeScript inline limit.
// Contract tests guard against drift between implementations.
const MaxInlineAttachmentBytes = 65536

// AttachmentRef describes inline or Hub-stored content in a message payload.
// The Hub derives authorization from the authenticated identity, not this data.
// Exactly one of ID or Data must identify the content.
type AttachmentRef struct {
	// ID is the Hub-assigned ID for stored content.
	ID string `json:"id,omitempty"`
	// MimeType is the required declared content type.
	MimeType string `json:"mimeType"`
	// Name is display-only and must never be trusted as a filesystem path.
	Name      string `json:"name,omitempty"`
	SizeBytes int64  `json:"sizeBytes"`
	// SHA256 is the hex digest used for end-to-end integrity checks.
	SHA256 string `json:"sha256"`
	// Data is standard base64 and is exclusive with ID.
	Data string `json:"data,omitempty"`
}

var (
	ErrAttachmentMissingMimeType = errors.New("protocol: attachment mimeType is required")
	ErrAttachmentBadSHA256       = errors.New("protocol: attachment sha256 must be 64 hex characters (32 bytes)")
	ErrAttachmentNegativeSize    = errors.New("protocol: attachment sizeBytes must be >= 0")
	ErrAttachmentRefAmbiguous    = errors.New("protocol: attachment must set exactly one of id or data")
	ErrAttachmentBadInlineData   = errors.New("protocol: attachment data is not valid base64")
	ErrAttachmentInlineTooLarge  = errors.New("protocol: attachment inline data exceeds MaxInlineAttachmentBytes")
)

// ValidateAttachmentRef validates wire shape only. Content integrity and ACLs
// remain the attachment service and consumer's responsibility.
func ValidateAttachmentRef(a AttachmentRef) error {
	if strings.TrimSpace(a.MimeType) == "" {
		return ErrAttachmentMissingMimeType
	}
	if a.SizeBytes < 0 {
		return ErrAttachmentNegativeSize
	}
	if decoded, err := hex.DecodeString(a.SHA256); err != nil || len(decoded) != sha256.Size {
		return ErrAttachmentBadSHA256
	}
	hasID := a.ID != ""
	hasData := a.Data != ""
	if hasID == hasData {
		return ErrAttachmentRefAmbiguous
	}
	if hasData {
		raw, err := base64.StdEncoding.DecodeString(a.Data)
		if err != nil {
			return ErrAttachmentBadInlineData
		}
		if len(raw) > MaxInlineAttachmentBytes {
			return fmt.Errorf("%w: %d > %d", ErrAttachmentInlineTooLarge, len(raw), MaxInlineAttachmentBytes)
		}
	}
	return nil
}

// ValidateAttachmentRefs rejects the full slice at the first malformed entry.
func ValidateAttachmentRefs(refs []AttachmentRef) error {
	for i, a := range refs {
		if err := ValidateAttachmentRef(a); err != nil {
			return fmt.Errorf("attachment[%d]: %w", i, err)
		}
	}
	return nil
}
