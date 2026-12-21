# Ops — Management Report (SuperLink)
- `cron/management-report-cron-message.txt` — the host-a cron prompt (id abcccdf3-…, Friday 05:00 WIB, superuser agent, Enterprise).
- `cron/send_extra.sh` — job command 3316f845-… (Friday 05:10) sends the latest PDF to an extra recipient (change the number in `--target`).
- `cron/apply.sh` — re-applies both to the container. ALWAYS run `openclaw` in the container as `-u openclaw`.
- `host-b-skill/` — a copy of the `management-report-team` skill from host-b (`/home/support/.openclaw/workspace/skills`), without the reports folder, + `management_report_history.json` (2-month trend history; the latest snapshot comes from a real run).
- Cron state lives in the Docker volume `openclaw_state` (sqlite); do not run `docker compose down -v`.
- `install/install-hub.*` and `install/install-peer.*`: native installers (Hub; peer + plugin). See [docs/installation.md](../docs/installation.md).
- `peer/`: the systemd unit and a peer env example (`superlink-peer.env.example`).
- `admin/AGENTS.md`: instructions for the admin agent.
