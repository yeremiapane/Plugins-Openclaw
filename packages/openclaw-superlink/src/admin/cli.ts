#!/usr/bin/env node
// superlink-admin setup [--pg-url <postgres://…>] [--bin-dir <dir> | --release-tag vX.Y.Z | --ref <tag|commit> [--source-sha256 H] | --source-dir <checkout>] [--dir <dir>] [--public-url https://…] [--no-service]
// With no source flag the release matching this package's version is downloaded and verified.

import { homedir } from "node:os";
import { join } from "node:path";
import { acquireRelease, acquireSource } from "./acquire.js";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { createPrivatePostgres, pgArgs, stopPrivatePostgres, type PrivatePg } from "./postgres.js";
import { SetupError, registerServices, setupAdmin } from "./setup.js";
import { ENV_ADMIN_DIR, defaultAdminDir } from "./link.js";
import { isMainModule } from "../shared/main-module.js";
import { defaultReleaseTag } from "../shared/version.js";

function arg(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

async function readPassword(): Promise<string> {
  const fromEnv = process.env["SUPERLINK_DASHBOARD_PASSWORD"];
  if (fromEnv) return fromEnv;
  const stdin = process.stdin;
  if (!stdin.isTTY) {
    const chunks: Buffer[] = [];
    for await (const c of stdin) chunks.push(c as Buffer);
    return Buffer.concat(chunks).toString("utf8").split(/\r?\n/)[0] ?? "";
  }
  process.stderr.write("Dashboard admin password (min 12 chars, hidden): ");
  stdin.setRawMode(true);
  stdin.resume();
  let pw = "";
  return new Promise((resolve) => {
    stdin.on("data", function onData(buf: Buffer) {
      for (const ch of buf.toString("utf8")) {
        if (ch === "\r" || ch === "\n") {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off("data", onData);
          process.stderr.write("\n");
          return resolve(pw);
        }
        if (ch === "\u0003") process.exit(130);
        if (ch === "\u007f" || ch === "\b") pw = pw.slice(0, -1);
        else pw += ch;
      }
    });
  });
}

export async function main(argv: string[]): Promise<number> {
  if (argv[0] !== "setup") {
    process.stderr.write("usage: superlink-admin setup [--pg-url <postgres://…>] [--bin-dir <dir> | --release-tag vX.Y.Z | --ref <tag|commit> [--source-sha256 H] | --source-dir <checkout>] [--dir <dir>] [--public-url https://…] [--no-service]\n");
    return 2;
  }
  const rest = argv.slice(1);
  const pg = arg(rest, "--pg-url") ?? process.env["SUPERLINK_PG_URL"];
  const sourceDir = arg(rest, "--source-dir");
  const ref = arg(rest, "--ref");
  let tag = arg(rest, "--release-tag");
  const repo = arg(rest, "--repo");
  // No source given: use the release that matches this package, so the Hub and dashboard are never a
  // different version from the plugin. The download is checked against SHA256SUMS.
  const defaulted = ![arg(rest, "--bin-dir"), sourceDir, ref, tag].some((v) => v !== undefined);
  if (defaulted) tag = defaultReleaseTag();
  let priv: PrivatePg | undefined;
  let finished = false;
  try {
    const dir = arg(rest, "--dir") ?? join(homedir(), ".superlink-admin");
    const publicUrl = arg(rest, "--public-url");
    const port = (flag: string): { [k: string]: number } | Record<string, never> => {
      const v = arg(rest, flag);
      return v === undefined ? {} : { [flag.slice(2).replace(/-(\w)/g, (_, c: string) => c.toUpperCase())]: Number(v) };
    };
    let binDir = arg(rest, "--bin-dir");
    if (binDir === undefined && tag !== undefined) {
      try {
        binDir = await acquireRelease({ tag, ...(repo ? { repo } : {}) });
      } catch (e) {
        if (!defaulted) throw e;
        throw new Error(`${e instanceof Error ? e.message : "download failed"}\nno usable release ${tag} for this machine; pass --bin-dir <folder> or --source-dir <checkout> instead`);
      }
    }
    if (binDir === undefined) {
      const sha = arg(rest, "--source-sha256");
      binDir = await acquireSource({
        outDir: mkdtempSync(join(tmpdir(), "superlink-bin-")),
        ...(sourceDir ? { sourceDir } : {}),
        ...(ref ? { ref } : {}),
        ...(repo ? { repo } : {}),
        ...(sha ? { tarballSha256: sha } : {}),
      });
    }
    // No --pg-url: create a private PostgreSQL (loopback, random password) inside the config dir.
    priv = pg ? undefined : await createPrivatePostgres(dir, Number(arg(rest, "--pg-port") ?? 55432));
    const res = setupAdmin({ dir, binDir, databaseUrl: pg ?? priv!.url, password: await readPassword(), ...(publicUrl ? { hubPublicUrl: publicUrl } : {}), ...port("--hub-port"), ...port("--admin-port"), ...port("--dash-port") });
    const notes = rest.includes("--no-service") ? [] : registerServices(dir, homedir(), process.platform, true, priv ? { binary: priv.tools.postgres, args: pgArgs(priv.dataDir, priv.port) } : undefined);
    const linkNote = res.dir === defaultAdminDir()
      ? "OpenClaw on this machine becomes the owner automatically when the plugin loads (restart its gateway)."
      : `To make OpenClaw on this machine the owner, start it with ${ENV_ADMIN_DIR}=${res.dir}.`;
    process.stdout.write(`${[...notes, `Dashboard: ${res.dashboardUrl}`, `Owner fingerprint: ${res.ownerFingerprint}`, `Config dir: ${res.dir} (secrets stay in files there; none were printed)`, linkNote].join("\n")}\n`);
    finished = true;
    return 0;
  } catch (e) {
    if (priv && !finished) {
      stopPrivatePostgres(priv); // do not leave an orphaned database running after a failed setup
      process.stderr.write(`the private database in ${priv.dataDir} was stopped; remove it before retrying\n`);
    }
    process.stderr.write(`${e instanceof SetupError || e instanceof Error ? e.message : "setup failed"}\n`);
    return 1;
  }
}

if (isMainModule(import.meta.url, process.argv[1])) {
  main(process.argv.slice(2)).then((c) => process.exit(c));
}
