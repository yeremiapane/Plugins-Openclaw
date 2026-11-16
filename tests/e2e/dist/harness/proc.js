// Small spawn/exec helpers shared by the Postgres and Hub lifecycle modules.
import { spawn } from "node:child_process";
export function run(cmd, args, opts = {}) {
    return new Promise((resolve, reject) => {
        const child = spawn(cmd, args, { cwd: opts.cwd, shell: false });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
        child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
        child.once("error", reject);
        child.once("close", (code) => resolve({ code, stdout, stderr }));
    });
}
export async function runOk(cmd, args, opts = {}) {
    const r = await run(cmd, args, opts);
    if (r.code !== 0) {
        throw new Error(`${cmd} ${args.join(" ")} failed (exit ${String(r.code)}): ${r.stderr || r.stdout}`);
    }
    return r;
}
export async function sleep(ms) {
    await new Promise((resolve) => setTimeout(resolve, ms));
}
/** Polls `check` until it resolves truthy or `timeoutMs` elapses. */
export async function waitUntil(check, opts) {
    const interval = opts.intervalMs ?? 200;
    const deadline = Date.now() + opts.timeoutMs;
    for (;;) {
        if (await check())
            return;
        if (Date.now() >= deadline) {
            throw new Error(`waitUntil: timed out waiting for ${opts.label ?? "condition"}`);
        }
        await sleep(interval);
    }
}
//# sourceMappingURL=proc.js.map