# Runbook: Revoke a peer

Use this when a peer device or key is lost, compromised, or no longer trusted.

## Security requirements

Revocation requires all of the following:

- a valid owner bearer with the `peer.revoke` scope;
- ownership of the target peer (foreign-owner peer IDs return 404);
- a fresh `peer.revoke` live guard bound to the target peer ID;
- a non-empty, bounded reason string.

Use the owner CLI so the live guard is signed locally:

```
superlink-owner revoke <peerId> "<reason, e.g. device lost>"
```

Raw HTTP callers must construct the same signed `liveGuard` object. Do not copy
private keys into shell scripts or hand-build signatures.

## Effects

The revoke path synchronously:

1. verifies the authenticated owner owns the peer;
2. verifies and durably consumes the resource-bound live-guard nonce;
3. sets `peers.status = 'revoked'` and stamps `revoked_at`;
4. drops outstanding connection challenges;
5. force-closes an already-open WSS connection through `CloseByPeerID`;
6. appends a non-secret audit event. Raw operator reason text is not copied into
   the immutable audit stream.

New conversations and future handshakes fail closed against the revoked status.

## Verification

1. Run `superlink-owner peers` and confirm `status=revoked` plus `revokedAt`.
2. Confirm the existing peer socket closes promptly.
3. Attempt a fresh handshake and confirm it is rejected before `connected`.
4. Confirm `audit_events` contains `peer_revoked`, followed by `peer_auth` deny
   with reason `peer_revoked` if the peer retries.

The router regression test verifies targeted disconnection, deregistration, and
reconnect denial; a Hub restart is not required.
