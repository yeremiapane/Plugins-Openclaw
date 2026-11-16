// Builds and runs the real Go Hub binary (`apps/hub/cmd/superlink-hub`) as a
// child process against a caller-supplied (ephemeral) Postgres DSN. Never
// touches the live `deploy-hub-1` deployment.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { findFreeTcpPort } from "./net.js";
import { runOk, waitUntil } from "./proc.js";
const __dirname = dirname(fileURLToPath(import.meta.url));
// dist/harness/hub-process.js -> repo root is four levels up.
export const REPO_ROOT = resolve(__dirname, "../../../../");
const READY_TIMEOUT_MS = 20_000;
let builtBinaryPromise = null;
async function buildHubBinary() {
    builtBinaryPromise ??= (async () => {
        const outDir = mkdtempSync(join(tmpdir(), "superlink-hub-bin-"));
        const ext = process.platform === "win32" ? ".exe" : "";
        const outPath = join(outDir, `superlink-hub${ext}`);
        await runOk("go", ["build", "-o", outPath, "./apps/hub/cmd/superlink-hub"], { cwd: REPO_ROOT });
        return outPath;
    })();
    return builtBinaryPromise;
}
// Restart scenarios (stop one Hub, immediately start another against the
// same Postgres) can race a just-killed process's draining connection
// against the new one's first connect, surfacing as a transient "unexpected
// EOF"/connection-refused on the brand-new process's very first attempt.
// Retried a bounded number of times with a fresh port each time; a Hub that
// fails for a real (config/logic) reason will fail identically on retry too,
// so this never masks a genuine bug, it just absorbs the restart race.
const START_ATTEMPTS = 3;
const START_RETRY_DELAY_MS = 500;
export async function startHub(cfg) {
    let lastErr;
    for (let attempt = 1; attempt <= START_ATTEMPTS; attempt++) {
        try {
            return await attemptStartHub(cfg);
        }
        catch (err) {
            lastErr = err;
            if (attempt < START_ATTEMPTS) {
                await new Promise((resolve) => setTimeout(resolve, START_RETRY_DELAY_MS));
            }
        }
    }
    throw lastErr;
}
async function attemptStartHub(cfg) {
    const bin = await buildHubBinary();
    const port = await findFreeTcpPort();
    const baseUrl = `http://127.0.0.1:${String(port)}`;
    const attachmentStorageDir = mkdtempSync(join(tmpdir(), "superlink-hub-attachments-"));
    const env = {
        ...process.env,
        ENV_FILE: "",
        HUB_BIND_ADDR: `127.0.0.1:${String(port)}`,
        HUB_PUBLIC_URL: baseUrl,
        DATABASE_URL: cfg.databaseUrl,
        HUB_LOG_LEVEL: "debug",
        HUB_LOG_FORMAT: "json",
        HUB_OWNER_ID: cfg.ownerId,
        HUB_OWNER_API_TOKEN_SHA256: cfg.ownerApiTokenSha256,
        HUB_OWNER_GRANT_SECRET: cfg.ownerGrantSecret,
        HUB_OWNER_PUBLIC_KEY: cfg.ownerPublicKeyBase64Url,
        HUB_ATTACHMENT_STORAGE_DIR: attachmentStorageDir,
        // Fast sweeps so idle/expiry-driven P0 cases do not need multi-minute waits.
        HUB_CONVERSATION_EXPIRE_INTERVAL: "500ms",
        HUB_ATTACHMENT_EXPIRE_INTERVAL: "500ms",
        HUB_METRICS_ENABLED: "true",
        ...(cfg.extraEnv ?? {}),
    };
    const exitPromiseHolder = { promise: Promise.resolve(null) };
    let exited = false;
    let exitCode = null;
    let stdoutBuf = "";
    let stderrBuf = "";
    const child = spawn(bin, [], { cwd: REPO_ROOT, env });
    child.stdout?.on("data", (d) => (stdoutBuf += d.toString("utf8")));
    child.stderr?.on("data", (d) => (stderrBuf += d.toString("utf8")));
    exitPromiseHolder.promise = new Promise((resolveExit) => {
        child.once("exit", (code) => {
            exited = true;
            exitCode = code;
            resolveExit(code);
        });
    });
    try {
        await waitUntil(async () => {
            if (exited) {
                throw new Error(`hub process exited early (code ${String(exitCode)}):\n--- hub stdout ---\n${stdoutBuf}\n--- hub stderr ---\n${stderrBuf}`);
            }
            try {
                const res = await fetch(`${baseUrl}/readyz`);
                return res.ok;
            }
            catch {
                return false;
            }
        }, { timeoutMs: READY_TIMEOUT_MS, intervalMs: 150, label: `hub /readyz on ${baseUrl}` });
    }
    catch (err) {
        try {
            child.kill();
        }
        catch {
            // best-effort cleanup
        }
        throw new Error(`${err instanceof Error ? err.message : String(err)}\n--- hub stderr ---\n${stderrBuf}`);
    }
    let stopped = false;
    return {
        baseUrl,
        port,
        attachmentStorageDir,
        stdout: () => stdoutBuf,
        stderr: () => stderrBuf,
        waitForExit: () => exitPromiseHolder.promise,
        hasExited: () => exited,
        async stop() {
            if (stopped)
                return;
            stopped = true;
            if (!exited) {
                try {
                    child.kill();
                }
                catch {
                    // already gone
                }
                await exitPromiseHolder.promise;
            }
            try {
                rmSync(attachmentStorageDir, { recursive: true, force: true });
            }
            catch {
                // best-effort cleanup
            }
        },
    };
}
//# sourceMappingURL=hub-process.js.map