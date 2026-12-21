// Package migrations embeds the ordered SQL migration files and exposes them to
// the migration runner in internal/storage/postgres.
package migrations

import "embed"

//go:embed *.sql
var FS embed.FS

// Files lists migrations in the exact order they must be applied. Append new
// migrations here (never reorder existing entries).
var Files = []string{
	"0001_init.sql",
	"0002_owner_keys.sql",
	"0003_delivery_reliability.sql",
	"0004_guard_nonces.sql",
	"0005_attachments.sql",
	"0006_peer_description.sql",
	"0007_admin_read_indexes.sql",
	"0008_peer_profile.sql",
	"0009_audit_target_index.sql",
	"0010_admin_settings.sql",
	"0011_backfill_topic.sql",
	"0012_agent_bindings.sql",
	"0013_agent_directory.sql",
	"0014_agent_runtime_skills.sql",
	"0015_skill_commands.sql",
	"0016_skill_get.sql",
	"0017_skill_install.sql",
	"0018_skill_inspect.sql",
	"0019_agent_config.sql",
	"0020_agent_config_raw.sql",
	"0021_model_install.sql",
	"0022_model_login.sql",
	"0023_agent_admin.sql",
	"0024_ext.sql",
	"0025_peer_autostart.sql",
	"0026_skill_packages.sql",
	"0027_health_issues.sql",
	"0028_peer_links.sql",
	"0029_governance.sql",
	"0030_link_agents.sql",
}
