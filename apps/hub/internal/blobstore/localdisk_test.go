package blobstore

import (
	"bytes"
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"testing"
)

func TestLocalDiskPutGetRoundTrips(t *testing.T) {
	ld := NewLocalDisk(t.TempDir())
	ctx := context.Background()
	want := []byte("the quick brown fox jumps over the lazy dog")

	if err := ld.Put(ctx, "blob_abc123", bytes.NewReader(want)); err != nil {
		t.Fatalf("Put() error = %v", err)
	}

	rc, err := ld.Get(ctx, "blob_abc123")
	if err != nil {
		t.Fatalf("Get() error = %v", err)
	}
	defer rc.Close()

	got, err := io.ReadAll(rc)
	if err != nil {
		t.Fatalf("ReadAll() error = %v", err)
	}
	if !bytes.Equal(got, want) {
		t.Fatalf("round-tripped bytes = %q, want %q", got, want)
	}
}

func TestLocalDiskGetMissingKeyReturnsErrNotFound(t *testing.T) {
	ld := NewLocalDisk(t.TempDir())
	ctx := context.Background()

	_, err := ld.Get(ctx, "blob_missing")
	if err == nil {
		t.Fatalf("Get() on missing key: expected error, got nil")
	}
	if !errors.Is(err, ErrNotFound) {
		t.Fatalf("Get() on missing key: error = %v, want wrapping ErrNotFound", err)
	}
}

func TestLocalDiskDeleteThenGetBehavesAsMissing(t *testing.T) {
	ld := NewLocalDisk(t.TempDir())
	ctx := context.Background()

	if err := ld.Put(ctx, "blob_todelete", bytes.NewReader([]byte("bytes"))); err != nil {
		t.Fatalf("Put() error = %v", err)
	}
	if err := ld.Delete(ctx, "blob_todelete"); err != nil {
		t.Fatalf("Delete() error = %v", err)
	}

	_, err := ld.Get(ctx, "blob_todelete")
	if !errors.Is(err, ErrNotFound) {
		t.Fatalf("Get() after Delete(): error = %v, want wrapping ErrNotFound", err)
	}
}

func TestLocalDiskDeleteOnMissingKeyIsIdempotent(t *testing.T) {
	ld := NewLocalDisk(t.TempDir())
	ctx := context.Background()

	if err := ld.Delete(ctx, "blob_never_existed"); err != nil {
		t.Fatalf("Delete() on missing key: expected nil error (idempotent), got %v", err)
	}
}

func TestLocalDiskRejectsInvalidKeys(t *testing.T) {
	cases := []struct {
		name string
		key  string
	}{
		{"path traversal", "../../etc/passwd"},
		{"contains slash", "a/b"},
		{"contains backslash", `a\b`},
		{"empty key", ""},
		{"contains dot", "a.b"},
		{"contains space", "a b"},
		{"contains null byte", "a\x00b"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			ld := NewLocalDisk(t.TempDir())
			ctx := context.Background()

			if err := ld.Put(ctx, tc.key, bytes.NewReader([]byte("payload"))); err == nil {
				t.Errorf("Put() with invalid key %q: expected error, got nil", tc.key)
			}
			if _, err := ld.Get(ctx, tc.key); err == nil {
				t.Errorf("Get() with invalid key %q: expected error, got nil", tc.key)
			}
			if err := ld.Delete(ctx, tc.key); err == nil {
				t.Errorf("Delete() with invalid key %q: expected error, got nil", tc.key)
			}
		})
	}
}

func TestLocalDiskInvalidKeyNeverTouchesFilesystem(t *testing.T) {
	root := t.TempDir()
	ld := NewLocalDisk(root)
	ctx := context.Background()

	if err := ld.Put(ctx, "../escape", bytes.NewReader([]byte("payload"))); err == nil {
		t.Fatalf("Put() with path-traversal key: expected error, got nil")
	}

	entries, err := os.ReadDir(root)
	if err != nil {
		t.Fatalf("ReadDir(root) error = %v", err)
	}
	if len(entries) != 0 {
		t.Fatalf("rootDir has %d entries after rejected Put(), want 0 (filesystem must not be touched)", len(entries))
	}
}

func TestLocalDiskShardsByKeyPrefix(t *testing.T) {
	root := t.TempDir()
	ld := NewLocalDisk(root)
	ctx := context.Background()

	key := "blob_abc123"
	if err := ld.Put(ctx, key, bytes.NewReader([]byte("payload"))); err != nil {
		t.Fatalf("Put() error = %v", err)
	}

	wantPath := filepath.Join(root, key[:2], key)
	if _, err := os.Stat(wantPath); err != nil {
		t.Fatalf("expected blob at sharded path %s, stat error = %v", wantPath, err)
	}
}

func TestLocalDiskPutOverwritesExistingBlob(t *testing.T) {
	ld := NewLocalDisk(t.TempDir())
	ctx := context.Background()

	if err := ld.Put(ctx, "blob_overwrite", bytes.NewReader([]byte("first"))); err != nil {
		t.Fatalf("Put() first error = %v", err)
	}
	if err := ld.Put(ctx, "blob_overwrite", bytes.NewReader([]byte("second value"))); err != nil {
		t.Fatalf("Put() second error = %v", err)
	}

	rc, err := ld.Get(ctx, "blob_overwrite")
	if err != nil {
		t.Fatalf("Get() error = %v", err)
	}
	defer rc.Close()

	got, err := io.ReadAll(rc)
	if err != nil {
		t.Fatalf("ReadAll() error = %v", err)
	}
	if string(got) != "second value" {
		t.Fatalf("Get() after overwrite = %q, want %q", got, "second value")
	}
}
