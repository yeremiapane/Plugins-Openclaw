# Security Policy

## Reporting a vulnerability

Do **not** open a public Issue for a vulnerability. Use one of:

1. **GitHub Private Vulnerability Reporting:** the *Security* tab of the repository, then *Report a vulnerability*.
2. Contact the repository owner privately through your organization's official channel.

Include: the version (`VERSION`), the component (Hub/dashboard/plugin/peer console), reproduction steps, and the impact.
Do not include real production secrets (tokens, keys, conversation content); use test values.

## Response targets

| Stage | Target |
|---|---|
| Acknowledge receipt | 3 business days |
| Initial assessment and severity | 7 business days |
| Fix for Critical/High severity | 30 days (PATCH release) |
| Public disclosure | after a fix is available; the reporter is credited if they agree |

These targets are made in good faith, not a contractual guarantee.

## Versions that receive security fixes

| Version | Status |
|---|---|
| Latest MINOR release (currently `1.x`) | fully supported |
| One previous MINOR release | Critical/High security fixes only |
| Older | unsupported; upgrade |

## Short threat model

- Only the owner can start a conversation; a peer can only answer/ask for clarification within an active turn.
- Pairing requires two-party approval with a verified fingerprint; all authorization is fail-closed.
- The Hub admin listener is loopback/private network only and **requires mTLS**.
- Dangerous capabilities on a peer (`SKILL_WRITE`, `AGENT_ADMIN`) can only be enabled from that peer's own machine.
- Binary releases are verified with `SHA256SUMS` (not yet signed; see [docs/policies/RELEASE_POLICY.md](docs/policies/RELEASE_POLICY.md)).

## Security update policy

Security fixes ship as PATCH releases with an entry in the **Security** section of [CHANGELOG.md](CHANGELOG.md).
When a fix tightens a previously insecure configuration, it is explained in
[docs/upgrading.md](docs/upgrading.md).
