package blobstore

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
)

// ErrNotFound is returned when no blob exists at the requested key.
// blobstore is a generic byte-storage primitive and intentionally does not
// depend on the domain package's sentinel errors.
var ErrNotFound = errors.New("blobstore: not found")

// keyPattern is the defense-in-depth validation applied to every key before
// it is used to build a filesystem path. Keys are always minted server-side
// (e.g. via domain.NewID: a ULID-based prefix + "_" + ULID) and are never
// derived from raw user input, but this check is enforced regardless so a
// bug elsewhere in the call chain can never be escalated into path
// traversal or other filesystem-path injection.
var keyPattern = regexp.MustCompile(`^[A-Za-z0-9_-]+$`)

// LocalDisk is a Blobstore backed by the local filesystem. Blobs are stored
// under rootDir, sharded into subdirectories keyed by the first 2 characters
// of the key, so a large number of blobs never lands in one flat directory.
type LocalDisk struct {
	rootDir string
}

// NewLocalDisk returns a LocalDisk rooted at rootDir. rootDir (and any shard
// subdirectory) is created lazily on first Put, so constructing a LocalDisk
// never itself fails or touches the filesystem.
func NewLocalDisk(rootDir string) *LocalDisk {
	return &LocalDisk{rootDir: rootDir}
}

var _ Blobstore = (*LocalDisk)(nil)

// path validates key and returns its sharded on-disk location. It is the
// single choke point every exported method funnels through before touching
// the filesystem.
func (l *LocalDisk) path(key string) (string, error) {
	if !keyPattern.MatchString(key) {
		return "", fmt.Errorf("blobstore: invalid key %q", key)
	}
	shard := key
	if len(shard) > 2 {
		shard = shard[:2]
	}
	return filepath.Join(l.rootDir, shard, key), nil
}

// Put stores r's bytes at key via write-to-temp-then-rename in the same
// shard directory, so a crash or error mid-write never leaves a partially
// written blob visible at the final path (os.Rename is atomic within a
// single filesystem/directory).
func (l *LocalDisk) Put(_ context.Context, key string, r io.Reader) error {
	p, err := l.path(key)
	if err != nil {
		return err
	}
	dir := filepath.Dir(p)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return fmt.Errorf("blobstore: mkdir %s: %w", dir, err)
	}

	tmp, err := os.CreateTemp(dir, ".tmp-*")
	if err != nil {
		return fmt.Errorf("blobstore: create temp: %w", err)
	}
	tmpPath := tmp.Name()
	committed := false
	defer func() {
		if !committed {
			_ = os.Remove(tmpPath)
		}
	}()

	if _, err := io.Copy(tmp, r); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("blobstore: write %s: %w", key, err)
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("blobstore: sync %s: %w", key, err)
	}
	if err := tmp.Close(); err != nil {
		return fmt.Errorf("blobstore: close %s: %w", key, err)
	}
	if err := os.Rename(tmpPath, p); err != nil {
		return fmt.Errorf("blobstore: rename %s: %w", key, err)
	}
	committed = true
	return nil
}

// Get opens the blob stored at key. Callers must Close the returned
// ReadCloser. Returns an error wrapping ErrNotFound if no blob exists at key.
func (l *LocalDisk) Get(_ context.Context, key string) (io.ReadCloser, error) {
	p, err := l.path(key)
	if err != nil {
		return nil, err
	}
	f, err := os.Open(p)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, fmt.Errorf("blobstore: get %s: %w", key, ErrNotFound)
		}
		return nil, fmt.Errorf("blobstore: get %s: %w", key, err)
	}
	return f, nil
}

// Delete removes the blob stored at key. Deleting a key that does not exist
// is not an error (idempotent).
func (l *LocalDisk) Delete(_ context.Context, key string) error {
	p, err := l.path(key)
	if err != nil {
		return err
	}
	if err := os.Remove(p); err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return fmt.Errorf("blobstore: delete %s: %w", key, err)
	}
	return nil
}
