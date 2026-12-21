# Support

| Need | Where |
|---|---|
| How to install/configure | [docs/installation.md](docs/installation.md), [docs/configuration.md](docs/configuration.md) |
| Something is not working | [docs/troubleshooting.md](docs/troubleshooting.md), then the runbooks in [deploy/runbooks/](deploy/runbooks/) |
| Upgrade/rollback | [docs/upgrading.md](docs/upgrading.md), [deploy/runbooks/rollback.md](deploy/runbooks/rollback.md) |
| Bug | GitHub Issues, *Bug report* template |
| Feature request | GitHub Issues, *Feature request* template |
| General questions | GitHub Discussions (if enabled) or Issues with the `question` label |
| Security vulnerability | **not** an Issue: see [SECURITY.md](SECURITY.md) |

## Before reporting a bug

Have ready: the version (the contents of `VERSION` in the checkout/release archive, or `npm ls -g openclaw-superlink` for the plugin), the operating system, the install path (Docker/native),
and logs that have been **scrubbed** of tokens, bearers, phone numbers, and conversation content.

## Scope of support

Supported: the latest release and one previous MINOR (see [SECURITY.md](SECURITY.md)). The agent and
operating-system matrix is in [COMPATIBILITY.md](docs/policies/COMPATIBILITY.md).
