package main

import (
	"context"
	"encoding/json"
	"log/slog"
	"strconv"
	"time"

	"github.com/openclaw/superlink/hub/internal/api"
	"github.com/openclaw/superlink/hub/internal/domain"
)

// retentionInterval is how often the retention policy is applied. A run with
// nothing to do costs two cheap statements.
const retentionInterval = time.Hour

// runRetentionSweep applies the owner's retention settings once at start, so a
// restart never waits an hour on a policy that is already due, and then on every
// interval until cancellation.
func runRetentionSweep(ctx context.Context, repo domain.GovernanceRepo, health domain.HealthRepo, audit api.AuditWriter, skills domain.SkillCommandRepo, ownerID string, interval time.Duration, log *slog.Logger) {
	ApplyRetention(ctx, repo, health, audit, ownerID, time.Now().UTC(), log)
	expireSkillCommands(ctx, skills, time.Now().UTC(), log)
	t := time.NewTicker(interval)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			ApplyRetention(ctx, repo, health, audit, ownerID, time.Now().UTC(), log)
			expireSkillCommands(ctx, skills, time.Now().UTC(), log)
		}
	}
}

// ApplyRetention deletes audit events and redacts message text that fell out of
// the owner's retention window. It never removes a conversation. Each change
// that did something leaves one audit line, so the purge itself stays visible.
func ApplyRetention(ctx context.Context, repo domain.GovernanceRepo, health domain.HealthRepo, audit api.AuditWriter, ownerID string, now time.Time, log *slog.Logger) {
	g, err := repo.GetGovernance(ctx, ownerID)
	if err != nil {
		log.Warn("retention sweep could not read the governance policy", "error", err)
		return
	}
	record := func(action string, n int, days int) {
		if audit == nil || n == 0 {
			return
		}
		target := "governance"
		meta, _ := json.Marshal(map[string]string{"count": strconv.Itoa(n), "days": strconv.Itoa(days)})
		_ = audit.Append(ctx, domain.AuditEvent{
			ID: domain.NewID(domain.PrefixAudit), ActorID: ownerID, Action: action,
			TargetID: &target, Decision: "allow", Metadata: meta, HappenedAt: now,
		})
	}
	if g.MessageRetentionDays > 0 {
		n, err := repo.RedactMessagesBefore(ctx, ownerID, now.AddDate(0, 0, -g.MessageRetentionDays))
		if err != nil {
			log.Warn("retention sweep could not redact messages", "error", err)
		} else {
			if n > 0 {
				log.Info("retention sweep removed old message text", "count", n)
			}
			record("retention.messages", n, g.MessageRetentionDays)
		}
	}
	if g.AuditRetentionDays > 0 {
		n, err := repo.PurgeAuditBefore(ctx, now.AddDate(0, 0, -g.AuditRetentionDays))
		if err != nil {
			log.Warn("retention sweep could not purge audit events", "error", err)
		} else {
			if n > 0 {
				log.Info("retention sweep deleted old audit events", "count", n)
			}
			// Written after the purge, so the line itself is never purged by this run.
			record("retention.audit", n, g.AuditRetentionDays)
		}
	}
	if health != nil {
		if err := health.PruneHealth(ctx, ownerID, now.Add(-domain.HealthRetention)); err != nil {
			log.Warn("retention sweep could not prune resolved health issues", "error", err)
		}
	}
}

// expireSkillCommands blanks queued skill and config commands that outlived
// their TTL because the target peer never polled.
func expireSkillCommands(ctx context.Context, skills domain.SkillCommandRepo, now time.Time, log *slog.Logger) {
	if skills == nil {
		return
	}
	n, err := skills.ExpireSkillCommands(ctx, now)
	if err != nil {
		log.Warn("retention sweep could not expire skill commands", "error", err)
		return
	}
	if n > 0 {
		log.Info("retention sweep expired skill commands", "count", n)
	}
}
