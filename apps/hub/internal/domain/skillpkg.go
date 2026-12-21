package domain

import (
	"context"
	"time"

	protocolv1 "github.com/openclaw/superlink/protocol/v1"
)

const (
	PrefixSkillPackage = "skp"
	// SkillPackageTTL is how long an uploaded package stays downloadable. It outlives a command
	// (10 minutes) so an inspect followed by several installs can all fetch it.
	SkillPackageTTL = 30 * time.Minute
	// MaxSkillPackageBytes bounds one normalised package (a gzipped tar).
	MaxSkillPackageBytes = 25 << 20
	// MaxLiveSkillPackages is how many unexpired packages one owner may have at once.
	MaxLiveSkillPackages = 8
	// MaxLiveSkillPackageBytes is the total of those packages.
	MaxLiveSkillPackageBytes = 100 << 20
	// SkillSourcePackagePrefix marks a command source that is an uploaded package, not a link.
	SkillSourcePackagePrefix = "pkg:"
)

// ValidSkillPackageID reports whether s has the shape of a package id.
func ValidSkillPackageID(s string) bool { return protocolv1.ValidSkillPackageID(s) }

// SkillPackage is the metadata of one uploaded archive.
type SkillPackage struct {
	ID        string
	OwnerID   string
	SHA256    string
	Size      int64
	CreatedAt time.Time
	ExpiresAt time.Time
}

// SkillPackageRepo stores package metadata (the bytes are in the blob store).
type SkillPackageRepo interface {
	CreateSkillPackage(ctx context.Context, p SkillPackage) error
	GetSkillPackage(ctx context.Context, id string) (SkillPackage, error)
	// LiveSkillPackageUsage counts unexpired packages for one owner.
	LiveSkillPackageUsage(ctx context.Context, ownerID string, now time.Time) (count int, bytes int64, err error)
	// DeleteExpiredSkillPackages removes expired rows and returns their ids so the blobs can go too.
	DeleteExpiredSkillPackages(ctx context.Context, now time.Time) ([]string, error)
}
