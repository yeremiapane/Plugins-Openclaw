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
}
