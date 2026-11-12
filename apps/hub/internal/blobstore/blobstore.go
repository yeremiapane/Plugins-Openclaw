// Package blobstore stores and retrieves attachment blob bytes, separately
// from the metadata rows tracked by domain.AttachmentRepo. Keys are always
// server-generated domain IDs (see domain.NewID), never raw user input; the
// concrete implementations still validate keys defensively before touching
// the filesystem (or any future backend) so a bug elsewhere in the call chain
// can never be escalated into path traversal or similar.
package blobstore

import (
	"context"
	"io"
)

// Blobstore persists opaque content addressed by a server-generated key.
type Blobstore interface {
	// Put stores the bytes read from r under key, replacing any existing blob
	// at that key. Implementations should write atomically (e.g. temp file +
	// rename) so a crash mid-write never leaves a partially written blob
	// visible at key.
	Put(ctx context.Context, key string, r io.Reader) error
	// Get opens the blob stored at key for reading. The caller must Close the
	// returned ReadCloser. Returns an error if no blob exists at key.
	Get(ctx context.Context, key string) (io.ReadCloser, error)
	// Delete removes the blob stored at key. Deleting a key that does not
	// exist is not an error (idempotent).
	Delete(ctx context.Context, key string) error
}
