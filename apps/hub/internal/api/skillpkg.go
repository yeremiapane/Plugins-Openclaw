package api

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/openclaw/superlink/hub/internal/blobstore"
	"github.com/openclaw/superlink/hub/internal/domain"
)

// skillPackageBlobKey is the blob-store key of a package. The id is server-generated.
func skillPackageBlobKey(id string) string { return id }

// handleUploadSkillPackage stores one normalised skill archive (a gzip) for a short while.
// It only stores bytes: nothing is unpacked or run here, and installing from it still
// needs a signed skill command, which is what carries the live-guard proof.
func (rt *Router) handleUploadSkillPackage(w http.ResponseWriter, r *http.Request) {
	owner := sessionOwner(r)
	rt.sweepSkillPackages(r.Context())
	if rt.skillPkgs != nil {
		count, total, err := rt.skillPkgs.LiveSkillPackageUsage(r.Context(), owner, time.Now().UTC())
		if err != nil {
			writeError(w, err)
			return
		}
		if count >= domain.MaxLiveSkillPackages || total >= domain.MaxLiveSkillPackageBytes {
			writeProblem(w, http.StatusTooManyRequests)
			return
		}
	}
	body := http.MaxBytesReader(w, r.Body, domain.MaxSkillPackageBytes)
	br := bufio.NewReader(body)
	magic, err := br.Peek(2)
	if err != nil || magic[0] != 0x1f || magic[1] != 0x8b {
		writeProblem(w, http.StatusBadRequest)
		return
	}
	id := domain.NewID(domain.PrefixSkillPackage)
	h := sha256.New()
	counter := &countWriter{}
	if err := rt.skillBlobs.Put(r.Context(), skillPackageBlobKey(id), io.TeeReader(br, io.MultiWriter(h, counter))); err != nil {
		_ = rt.skillBlobs.Delete(context.WithoutCancel(r.Context()), skillPackageBlobKey(id))
		writeProblem(w, http.StatusRequestEntityTooLarge)
		return
	}
	if counter.n == 0 {
		_ = rt.skillBlobs.Delete(r.Context(), skillPackageBlobKey(id))
		writeProblem(w, http.StatusBadRequest)
		return
	}
	if rt.skillPkgs != nil {
		_, total, err := rt.skillPkgs.LiveSkillPackageUsage(r.Context(), owner, time.Now().UTC())
		if err != nil || total+counter.n > domain.MaxLiveSkillPackageBytes {
			_ = rt.skillBlobs.Delete(context.WithoutCancel(r.Context()), skillPackageBlobKey(id))
			if err != nil {
				writeError(w, err)
				return
			}
			writeProblem(w, http.StatusTooManyRequests)
			return
		}
	}
	now := time.Now().UTC()
	p := domain.SkillPackage{ID: id, OwnerID: owner, SHA256: hex.EncodeToString(h.Sum(nil)), Size: counter.n, CreatedAt: now, ExpiresAt: now.Add(domain.SkillPackageTTL)}
	if err := rt.skillPkgs.CreateSkillPackage(r.Context(), p); err != nil {
		_ = rt.skillBlobs.Delete(context.WithoutCancel(r.Context()), skillPackageBlobKey(id))
		writeError(w, err)
		return
	}
	rt.auditSkill(r, "skill.package.upload", "", id, "package", "allow")
	writeJSON(w, http.StatusOK, map[string]any{"id": id, "sha256": p.SHA256, "size": p.Size, "expiresAt": p.ExpiresAt})
}

// handleOwnerDownloadSkillPackage serves a package to the owner's own executor.
func (rt *Router) handleOwnerDownloadSkillPackage(w http.ResponseWriter, r *http.Request) {
	rt.serveSkillPackage(w, r, sessionOwner(r))
}

// handlePeerDownloadSkillPackage serves a package to a peer of the owner that uploaded it.
func (rt *Router) handlePeerDownloadSkillPackage(w http.ResponseWriter, r *http.Request) {
	if _, owner, ok := rt.peerOwner(w, r); ok {
		rt.serveSkillPackage(w, r, owner)
	}
}

func (rt *Router) serveSkillPackage(w http.ResponseWriter, r *http.Request, owner string) {
	id := r.PathValue("id")
	if !domain.ValidSkillPackageID(id) {
		writeProblem(w, http.StatusNotFound)
		return
	}
	p, err := rt.skillPkgs.GetSkillPackage(r.Context(), id)
	// Missing, expired and someone else's all look the same.
	if err != nil || p.OwnerID != owner || !p.ExpiresAt.After(time.Now()) {
		writeProblem(w, http.StatusNotFound)
		return
	}
	rc, err := rt.skillBlobs.Get(r.Context(), skillPackageBlobKey(id))
	if err != nil {
		writeProblem(w, http.StatusNotFound)
		return
	}
	defer rc.Close()
	w.Header().Set("Content-Type", "application/gzip")
	w.Header().Set("X-Content-SHA256", p.SHA256)
	w.Header().Set("Cache-Control", "no-store")
	_, _ = io.Copy(w, rc)
}

// sweepSkillPackages drops expired rows and their blobs.
func (rt *Router) sweepSkillPackages(ctx context.Context) {
	SweepSkillPackages(ctx, rt.skillPkgs, rt.skillBlobs)
}

// SweepSkillPackages deletes expired packages (rows first, then bytes) and reports how many.
func SweepSkillPackages(ctx context.Context, repo domain.SkillPackageRepo, blobs blobstore.Blobstore) int {
	if repo == nil || blobs == nil {
		return 0
	}
	ids, err := repo.DeleteExpiredSkillPackages(ctx, time.Now().UTC())
	if err != nil {
		return 0
	}
	for _, id := range ids {
		_ = blobs.Delete(ctx, skillPackageBlobKey(id))
	}
	return len(ids)
}

type countWriter struct{ n int64 }

func (c *countWriter) Write(p []byte) (int, error) { c.n += int64(len(p)); return len(p), nil }

// ownsSkillPackage reports whether source ("pkg:<id>[#path=...]") names a live package of owner.
func (rt *Router) ownsSkillPackage(ctx context.Context, owner, source string) bool {
	id, _, _ := strings.Cut(strings.TrimPrefix(source, domain.SkillSourcePackagePrefix), "#")
	p, err := rt.skillPkgs.GetSkillPackage(ctx, id)
	return err == nil && p.OwnerID == owner && p.ExpiresAt.After(time.Now())
}
