package v1

import (
	"regexp"
	"strings"
)

// Skill packages are addressed as "pkg:<id>" with an optional "#path=<folder>".
// The Hub and the dashboard both accept a command source in this form, so the
// rule lives here once.
const SkillPackageSourcePrefix = "pkg:"

var skillPackageIDRe = regexp.MustCompile(`^skp_[0-9A-HJKMNP-TV-Z]{26}$`)

// ValidSkillPackageID reports whether s has the shape of a package id.
func ValidSkillPackageID(s string) bool { return skillPackageIDRe.MatchString(s) }

// ValidPackageSource accepts "pkg:<id>" or "pkg:<id>#path=<folder>".
// An empty path is rejected.
func ValidPackageSource(s string) bool {
	rest, ok := strings.CutPrefix(s, SkillPackageSourcePrefix)
	if !ok {
		return false
	}
	id, frag, hasFrag := strings.Cut(rest, "#")
	if !ValidSkillPackageID(id) {
		return false
	}
	if !hasFrag {
		return true
	}
	const pathKey = "path="
	if !strings.HasPrefix(frag, pathKey) || len(frag) <= len(pathKey) || len(frag) > len(pathKey)+1024 {
		return false
	}
	for _, r := range frag {
		if r <= 0x20 || r == 0x7f {
			return false
		}
	}
	return true
}
