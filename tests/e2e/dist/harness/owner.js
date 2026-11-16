// Generates a fresh owner identity + bearer token + grant secret for one
// test's Hub instance, and the Hub env-var bundle that config.go expects.
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOwnerIdentity, ownerKeyPath, } from "@openclaw/superlink";
export function createOwnerFixture() {
    const ownerId = `owner-${randomBytes(8).toString("hex")}`;
    const configDir = mkdtempSync(join(tmpdir(), "superlink-e2e-owner-"));
    const identity = createOwnerIdentity(ownerKeyPath(configDir));
    const bearerToken = randomBytes(32).toString("base64url");
    const bearerTokenSha256 = createHash("sha256").update(bearerToken, "utf8").digest("hex");
    // >= minGrantSecretLen (32 bytes); hex-encoded so it is safe in an env var.
    const grantSecret = randomBytes(32).toString("hex");
    return {
        ownerId,
        identity,
        bearerToken,
        grantSecret,
        hubEnv: {
            HUB_OWNER_ID: ownerId,
            HUB_OWNER_API_TOKEN_SHA256: bearerTokenSha256,
            HUB_OWNER_GRANT_SECRET: grantSecret,
            HUB_OWNER_PUBLIC_KEY: identity.publicKeyBase64Url(),
        },
    };
}
//# sourceMappingURL=owner.js.map