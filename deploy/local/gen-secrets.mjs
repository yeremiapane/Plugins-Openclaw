// Writes local-trial keys into ./secrets. Refuses to replace an existing hub.env.
import { createHash, generateKeyPairSync, pbkdf2Sync, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));
const secrets = join(root, "secrets");
const hubEnv = join(secrets, "hub.env");
if (existsSync(hubEnv)) {
  console.error("secrets/hub.env already exists; delete deploy/local/secrets to regenerate");
  process.exit(1);
}

const password = "superlink-local";
const bearer = randomBytes(32).toString("hex");
const grant = randomBytes(32).toString("hex");

function rawStd(buf) {
  return Buffer.from(buf).toString("base64").replace(/=+$/, "");
}

function ed25519() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const der = privateKey.export({ type: "pkcs8", format: "der" });
  const spki = publicKey.export({ type: "spki", format: "der" });
  if (spki.length < 32) throw new Error("unexpected ed25519 public key");
  const rawPub = spki.subarray(spki.length - 32);
  const seed = der.subarray(der.length - 32);
  return { der, rawPub, seed };
}

const owner = ed25519();
const dash = ed25519();
if (owner.rawPub.equals(dash.rawPub)) throw new Error("owner and dashboard keys collided");

const salt = randomBytes(16);
const dk = pbkdf2Sync(password, salt, 600_000, 32, "sha256");
const passwordHash = `pbkdf2$600000$${rawStd(salt)}$${rawStd(dk)}`;
const tokenHash = createHash("sha256").update(bearer).digest("hex");

function write(path, data, mode) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, data, { mode });
  chmodSync(path, mode);
}

write(join(secrets, "owner.key"), owner.der, 0o600);
write(join(secrets, "dash-key", "sign.key"), dash.seed.toString("base64url") + "\n", 0o644);
chmodSync(join(secrets, "dash-key"), 0o755);
write(
  hubEnv,
  [
    "HUB_OWNER_ID=local-owner",
    `HUB_OWNER_API_TOKEN_SHA256=${tokenHash}`,
    `HUB_OWNER_GRANT_SECRET=${grant}`,
    `HUB_OWNER_PUBLIC_KEY=${owner.rawPub.toString("base64url")}`,
    `HUB_DASHBOARD_PUBLIC_KEY=${dash.rawPub.toString("base64url")}`,
    "",
  ].join("\n"),
  0o600,
);
// The hash contains "$". Compose interpolates env_file values, so it is mounted
// as a file and read by the container entrypoint instead of being an env var.
write(join(secrets, "password.hash"), passwordHash + "\n", 0o644);
write(join(secrets, "dashboard.env"), [`DASH_HUB_TOKEN=${bearer}`, ""].join("\n"), 0o600);
write(join(secrets, "agent.env"), [`SUPERLINK_OWNER_BEARER=${bearer}`, ""].join("\n"), 0o600);
write(
  join(secrets, "login.txt"),
  [
    "url=https://127.0.0.1:18088",
    "also=https://localhost:18088",
    "user=admin",
    `password=${password}`,
    "",
  ].join("\n"),
  0o600,
);
console.log("wrote deploy/local/secrets");
