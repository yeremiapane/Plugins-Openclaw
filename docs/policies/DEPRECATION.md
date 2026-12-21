# Deprecation Policy

## Procedure

1. **Announce** in a MINOR release: mark it in the documentation, list it in the CHANGELOG *Deprecated* section, and where
   possible emit a one-time log warning (without leaking values).
2. **Grace period:** at least **two MINOR releases** *and* **90 days**, whichever is longer.
3. **Remove** only in the next MAJOR release, recorded under *Removed* and in [upgrading](../upgrading.md).
4. A deprecation required for security may be accelerated; the reason is recorded under *Security*.

## Current list

| Feature | Replacement | Status |
|---|---|---|
| `OPENCLAW_SUPERLINK_*` variables | `SUPERLINK_*` (peer: `SUPERLINK_PEER_CONFIG_DIR`, `SUPERLINK_PEER_HUB_URL`) | *Deprecated* since 1.27.0, still read; removed in 2.0.0 at the earliest |
| `superlink-peer join --token <T> --hub <URL>` | `superlink-peer join <sl1 CODE>` from the dashboard | still supported; no removal scheduled |
