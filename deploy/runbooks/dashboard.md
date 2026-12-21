# Admin dashboard (BFF + UI)

`apps/dashboard` is a small Go service (stdlib only) that serves a static UI
and relays a **fixed set of requests** to the Hub's private admin
listener (see `admin-listener.md`). Reads: peers, pairings, invites,
conversations, deliveries, audit events, the Hub config view and agent
inventories. Writes are opt-in and need a signing key (see "Write actions"),
role checks and, for risky ones, the acting user's password again.

```
browser --(session cookie)--> dashboard BFF --(mTLS 1.3 + owner bearer)--> hub:9443
```

The owner bearer token and the mTLS client key live **only** in the BFF. The
browser only holds an `HttpOnly; SameSite=Strict` session cookie issued after
the dashboard password.

## Defence layers

1. Binds to host loopback only (`127.0.0.1:8088`); it is not added to ngrok. Remote access: SSH tunnel (`ssh -L 8088:127.0.0.1:8088 host-b`).
2. Config is fail-closed: non-loopback bind needs TLS and `DASH_ALLOWED_HOSTS`; the Hub URL must be https (http only for loopback dev); owner token and password hash are mandatory.
3. Host allowlist (DNS-rebinding defence), same-origin check on login, CSRF token on every non-GET, lockout after 5 failed logins per source for 15 min.
4. Sessions: 256-bit random, stored hashed, 8 h absolute and 30 min idle expiry.
5. Proxy table: reads are `GET` to a fixed list of Hub resources (`peers`, `peers/{id}`, `pairings`, `invites`, `conversations`, `deliveries`, `audit-events`, `config`, ...); writes are a fixed route table, each with its own minimum role; only allow-listed query keys; client headers are never relayed; Hub 401/403 becomes 502 (not a dashboard logout).
6. UI uses `textContent` only (no `innerHTML`); CSP is `default-src 'none'; script-src 'self'` with no inline script.

## Enable

```sh
cd deploy
# 1. Hub admin listener with mTLS must already be running (admin-listener.md).
# 2. TLS cert for the dashboard itself (reuse gen-certs.sh output or your own):
mkdir -p dashboard-tls && cp admin-tls/hub/server.pem admin-tls/hub/server.key dashboard-tls/
#    (SANs must match the host you browse to, e.g. localhost)
# 3. Dashboard password hash (>= 12 chars):
docker compose --profile dashboard run --rm -T dashboard hashpw
# 4. .env  (double every '$' in the hash as '$$')
DASH_HUB_TOKEN=<owner bearer token>
DASH_PASSWORD_HASH=pbkdf2$$600000$$...
# 5. Start
docker compose --profile dashboard up -d --build dashboard
```

Open `https://localhost:8088` through the SSH tunnel. `docker compose up`
without `--profile dashboard` is unchanged.

## Local development (no docker)

```sh
cd apps/dashboard
echo 'a-long-password' | go run . hashpw
DASH_HUB_URL=http://127.0.0.1:9443 DASH_HUB_TOKEN=... DASH_PASSWORD_HASH='pbkdf2$...' go run .
# http://127.0.0.1:8088 (plain HTTP is accepted only on a loopback bind)
```

## Operations

- Sessions are in memory: restarting the BFF logs everyone out (intended).
- Rotate the owner token: update `DASH_HUB_TOKEN` and restart the BFF.
- Change the password: generate a new hash, update `DASH_PASSWORD_HASH`, restart.
- Login attempts are reserved atomically before the password check (parallel guesses cannot bypass the lockout) and at most 2 password verifications run at once.
- The dashboard service mounts only `admin-tls/dashboard/` (`ca.pem`, `client.pem`, `client.key`) and the Hub only `admin-tls/hub/` (`ca.pem`, `server.pem`, `server.key`); `ca.key` is never mounted. On Linux the BFF runs as uid 10001, so `sudo chown 10001 admin-tls/dashboard/client.key && chmod 400 admin-tls/dashboard/client.key` before starting it. `server.key` stays mode 0644 because the Hub's non-root user must read it from the bind mount: keep the host directory private.
- If you generated certs with the older script (everything directly in `admin-tls/`), re-run `gen-certs.sh`; this replaces the CA, so the Hub and BFF must both be restarted.
- Prefer typing the password at the `hashpw` prompt over `echo 'pw' |` (shell history).
- Lockout is keyed on the TCP source address. Behind docker's port publishing every client appears as the bridge gateway, so a failed-login spray locks out all users for 15 min. Acceptable for a single admin; it fails closed.

## Write actions (step 4, opt-in)

Without a signing key the dashboard is strictly read-only: no write route is
even mounted. To enable writes the dashboard gets **its own** Ed25519 key,
separate from the owner's plugin key:

```sh
cd deploy && mkdir -p dashboard-keys
docker compose --profile dashboard run --rm --no-deps -v "$PWD/dashboard-keys:/keys" dashboard genkey /keys/sign.key
#   prints  HUB_DASHBOARD_PUBLIC_KEY=<public key>   (the private key is never printed)
sudo chown 10001 dashboard-keys/sign.key && chmod 400 dashboard-keys/sign.key
# .env:
HUB_DASHBOARD_PUBLIC_KEY=<public key>
DASH_SIGN_KEY_FILE=/run/dash-key/sign.key
docker compose --profile dashboard up -d hub dashboard
```

- On the **admin listener** the Hub then verifies live-guard proofs against the dashboard key *instead of* the owner key. The owner key stops working there; the public listener and the plugin are unchanged.
- Revoke the dashboard's write power: empty `HUB_DASHBOARD_PUBLIC_KEY` and restart the Hub (or delete the key file and restart the BFF). Nothing to rotate on the plugin side.
- Actions: mint invite, revoke peer, edit peer display name / tags / description, reject pairing. Each is a fixed route; the browser sends one text field, the BFF adds a fresh single-use signed proof bound to the action and target (2 min TTL, durable nonce store).
- Limits mirror the Hub: label 128, reason 64 (required for revoke/reject), display name 64, description 512 (empty clears display name, tags and description); tags: up to 10, each 1-32 chars of `a-z 0-9 . _ : -` (the UI takes a comma-separated list and lowercases/dedupes it); no control or invisible characters, no newlines. The dashboard allows at most 20 write actions per minute in total.
- The Hub accepts only these actions from the dashboard key (`peer.invite`, `peer.revoke`, `peer.describe`, `peer.rename`, `peer.tag`, `pairing.reject`, `pairing.approve`); messaging, uploads and the like stay owner-only even if the dashboard key leaks.
- The Pairings tab lists pending pairings; operators can decline, admins can approve (see "Users, roles, approve" below).
- Revoke needs two clicks. Every write is logged by the BFF (`dashboard write`, action, target, status) and audited by the Hub.
- A minted invite token is shown once in the side panel; the Hub never returns it again.
- The BFF process now holds a key that can authorise these actions: treat its host and `dashboard-keys/` like the owner token. Anyone who can log in to the dashboard can use it.

## Not yet done

Editable peer config beyond what the sections below list. A scoped Hub token for
the BFF instead of the full owner token. A password prompt for the risky skill
operations (they are admin-only, but do not ask for the password again).

## Peer profile (step 5)

Display name and tags are owner-authored (the peer's own `label` is
self-asserted and never overwritten). Hub migration `0008_peer_profile.sql`
adds `peers.display_name` and `peers.tags`; it is applied on Hub start.
Hub routes: `POST /v1/peers/{id}/display-name` (action `peer.rename`) and
`POST /v1/peers/{id}/tags` (action `peer.tag`), both guarded like description
and covered by the dashboard-key allowlist. Audit events:
`peer_display_name_updated`, `peer_tags_updated`.

## Users, roles, approve, per-peer logs (step 6)

**Users.** `DASH_USERS_FILE` (compose: `/data/users.json` on the `dashboard-data`
volume, mode 0600, atomic writes) turns on multi-user logins. On first start the
file is seeded with one admin named `DASH_ADMIN_USER` using `DASH_PASSWORD_HASH`;
after that the file is authoritative and the env hash is ignored. Without
`DASH_USERS_FILE` the dashboard runs in the old single-admin mode and the Users
tab says user management is off. Login takes `{username, password}`; an empty
username means the bootstrap admin, so old clients keep working.

| role | can do |
|------|--------|
| viewer | read everything, including per-peer logs |
| operator | viewer + mint invite, revoke, edit name/tags/description, decline pairing |
| admin | operator + approve pairing + manage users |

- The Users tab (admin) adds users (username `a-z 0-9 . _ -`, 3-32 chars; password 12-256 chars), changes roles, resets passwords, disables, enables and deletes. Roles are read from the user file on every request, so a demotion, disable or delete takes effect on the live session at once; disable, delete and password reset also end that user's sessions.
- Adding a user, resetting a password and changing a role ask for the acting admin's own password again (step-up, with its own 5-failure lockout), so a stolen session alone cannot mint or take over an admin. Disabling and deleting a user also ask for it, so a stolen session cannot lock the real admins out.
- Login lockout is keyed on account **and** source address: a successful login as one user does not reset guesses against another, and a stranger at another address cannot lock the real admin out (they only lock their own address for that account).
- Restoring `users.json` from an old backup resurrects deleted/disabled users and old password hashes; keep backups encrypted.
- You cannot change your own role, disable or delete yourself, and the last enabled admin can never be removed (the change is refused and rolled back). Everyone can change their own password (`Ubah password`, current password required; their other sessions end).
- Unknown and disabled users cost the same PBKDF2 time as a wrong password, and the login error is identical.
- Back up `dashboard-data` (it holds the password hashes). Lost file = re-seed from `DASH_PASSWORD_HASH`.

**Approve / decline.** Pairings tab -> row -> side panel.
- *Decline* (operator+) needs a reason and calls the Hub's reject.
- *Approve* (admin only) requires: your password again, and the peer's key fingerprint **typed in by you** (compare it with what the peer's own device shows, out of band). The BFF re-reads the pairing from the Hub, refuses unless it is `pending_a_approval` and the fingerprint equals the Hub's record, then signs the canonical approval message with the dashboard key plus a live-guard proof bound to `pairing.approve` and the pairing id. Wrong fingerprint or password: nothing is sent to the Hub.
- Hub side: the admin listener gets its own enrollment service whose guard **and** approval-signature keyring are the dashboard key (the owner key no longer approves on the admin listener; the public listener and plugin are unchanged). The approval message is golden-tested against `tests/contract/vectors/enrollment.json` on both sides.
- **Trade-off:** the dashboard key can now activate peers. Anyone with an admin login (or the BFF host) can approve a pairing that is pending and whose fingerprint they know. Keep admin accounts few and rotate the dashboard key if the BFF host is suspect.

**Per-peer logs.** The peer side panel shows audit events (peer as actor or target), conversations and deliveries for that peer, newest 20 each. Hub migration `0009_audit_target_index.sql` adds the audit indexes; `GET /v1/audit-events?peer_id=` is the new filter. The Hub's audit rows do **not** carry the dashboard user or a dashboard identity: mint and profile edits are recorded under the owner id, revoke/reject as `OWNER_A`, approve under the pairing's owner id, and the approval's stored key fingerprint is still the owner key's, not the dashboard key that signed it. The dashboard username exists only in the BFF log line (`dashboard write ... user=`), so keep those logs.

## Skills, agents, policy and settings

Added after step 6. All routes need a session, CSRF and the role shown.

| Area | Route | Minimum role |
|------|-------|--------------|
| Skill and agent commands (queue, per-command events) | `GET /api/hub/skill-commands`, `GET /api/hub/skills/{id}/events`, `POST /api/hub/skills` | operator |
| Risky skill ops: `install`, `config-raw-put`, `agent-delete`, `ext-act` | `POST /api/hub/skills` | **admin** (others get 403) |
| Hub policy and public edge | `POST /api/hub/policy`, `POST /api/hub/edge` | admin |
| Dashboard settings, hide agents | `/api/settings/dashboard`, `/api/settings/agents` | admin (hiding), read for everyone |
| Conversation content | `GET /api/hub/conversations/{id}/content` | admin |
| Own layout | `/api/me/layout` | any user |

- A skill `install` source must be an `https://` link or `npm:<package>`. Plain `http://` is refused by the BFF and the Hub.
- **Upload** (`POST /api/hub/skill-packages`, admin only, raw body): a `.zip`, `.tgz`, `.tar` or a folder the UI packs into a tar. The BFF rejects absolute, drive-letter and `..` paths, drops links and device files (counted in `skippedLinks`), leaves out `.git`, `node_modules` and OS junk, refuses password-protected zips and bombs (limits: 64 MB upload, 64 MB unpacked, 32 MB per file, 4000 files, depth 16) and re-emits a deterministic `.tgz` to the Hub, which keeps it for 30 minutes (`skill_packages`, blob in the local blobstore; a periodic sweep deletes expired ones). The command then carries `pkg:<id>[#path=<folder>]`; the target machine downloads it with its own signature and verifies the SHA-256. `.rar` and `.7z` are refused.
- **Notifications** (`GET /api/hub/health`, any role; `POST /api/hub/health/{id}/ack`, operator, signed write `health.ack` with `{"reason": "..."}`). Plugins report failures every 3 minutes (heartbeat 10 minutes) to the Hub, which keeps one row per machine and problem (`health_issues`). Rows missing from a machine's next snapshot become resolved; resolved rows are listed for 24 hours and deleted after 7 days. `peerId` empty means the admin's own machine. A warning that gets worse (warn to error) clears an earlier "seen". A model login shown as expired or expiring is the access-token status; OpenClaw may refresh it by itself, so a warning does not always mean a manual login is needed. The BFF only reads and marks as seen; fixing a channel or a login happens on the machine.
- **Peer links** (Operations > Links; `GET /api/hub/links`, any role; `POST /api/hub/links` and `POST /api/hub/links/{id}/remove`, operator, signed writes `link.set` and `link.remove`). A link joins two active peers of this owner with a direction (`a_to_b`, `b_to_a` or `both`); the pair is stored in a fixed order, so setting the same pair again, in either order, updates it. The Hub checks the direction on every ask, follow-up and read, so removing or downgrading a link takes effect at once, also for older conversations. Peers use `superlink links`, `superlink ask <peerId> "question"` and `superlink answer <conversationId>` (any runtime, Hermes included). The receiving agent sees the question as `[From peer NAME] ...`. A link can also be limited to agent pairs (Agents and limits on the link, or the map): then a peer asks with `superlink ask <peerId> "question" --as <its agent> --agent <their agent>`, the Hub allows only the listed pairs on every message of the conversation, and the question reads `[From peer NAME, agent A, for agent B] ...`. The asking agent's name is reported by the peer machine itself, so it is a rule for honest peers, not a defence against a compromised one. The receiving peer answers with the named agent or refuses: a Hermes profile only when the gateway serves it (`platforms.a2a.extra.agents.<profile>.profile: <profile>` in its config.yaml), OpenClaw only its default agent (`main`), Claude Code and Codex only their own card agent. Links also carry files (`--attach`; the first message holds files up to 64 KiB inline, larger ones go up to the conversation and are sent with a follow-up) and clarification replies (`superlink clarify`); they do not grant any write or update on the other peer. Denied attempts are audited as `link.ask` with decision `deny` (Audit tab).
- Secrets typed into the dashboard (for example an ngrok token or API key) are sealed in the BFF with X25519 + AES-GCM before they reach the Hub, and are never returned to the browser.
- Peers execute queued skill commands themselves; the plugin must be a build that supports them (see `docs/installation.md`, plugin section).

## Governance (1.28)

Admin only for writes; every write is signed and audited. Open **System > Governance**:

- **Approved skills and models**: one name per line. An empty list means that kind is not checked. Agents outside a list are shown under *Drift*; nothing is blocked. Models are known only for agents whose plugin reports them (plugin 1.28 and later); skills for every runtime.
- **Retention**: 0 keeps forever, otherwise 7 to 3650 days. After the limit, audit records are deleted and the text of *finished* (closed or expired) conversations becomes `[removed by the retention policy]`. The conversations stay. The Hub applies it when it starts and then every hour, and writes `retention.audit` / `retention.messages` lines. Deletion cannot be undone: take a backup first if you need the old records.
- **Masking**: emails, phone numbers and long tokens are hidden in the audit log and its exports. The data in the database is not changed.

Per-link limits: **Operations > Links > Limits** on a link (messages per hour, question size, file size, file types, opening hours). They only narrow what a link allows. A refusal is audited with the reason, and the peer's CLI shows it. The hourly count is in memory: a Hub restart gives the link a fresh hour.

Audit search and export: **Activity > Audit** filters by action, actor, target, decision and time; *Export CSV/JSON* downloads the filtered records (the newest 5000 at most) exactly as shown, so masking applies.

## 1.28 update (planned)

- The owner bearer for the BFF can be provided through `DASH_HUB_TOKEN_FILE` (a 0600 file) instead of `DASH_HUB_TOKEN` in the environment.
- An https `DASH_HUB_URL` now **requires** a client certificate (`DASH_HUB_CLIENT_CERT_FILE`/`KEY_FILE`); PKI generator: `dashboard pki <folder>`.
- Native installation without Docker: `superlink-admin setup` ([installation 1.6](../../docs/installation.md)).
- Full variable list: [configuration](../../docs/configuration.md).
