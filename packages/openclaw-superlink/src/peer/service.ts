// Reconciles persisted peer identity with one outbound WSS client.

import { randomUUID } from "node:crypto";
import { HubClient } from "../hub-client/client.js";
import type { BackgroundService } from "../sdk/adapter.js";
import type { ConfirmFn, DisplayFn } from "./join.js";
import {
  isSecureHubUrl,
  hubUrlPinned,
  ENV_ALLOW_INSECURE_HUB,
  ENV_HUB_URL,
  type PeerIdentityStore,
} from "./identity.js";
import { PeerConnection, type PeerConnectionConfig } from "./wss-client.js";
import { createNativeAdapterDispatcher } from "./dispatch.js";
import { createAgentRouter } from "./agent-route.js";
import {
  A2aNativeAdapter,
  resolveA2aBaseUrl,
  staticBearer,
  ENV_A2A_BASE_URL,
  type FetchLike as A2aFetchLike,
} from "./a2a-adapter.js";
import { FileA2aContextStore } from "./a2a-context-store.js";
import { FileAttachStore } from "./attach-store.js";
import { WorkspaceAttachmentSink } from "./attachment-sink.js";
import { HubAttachmentDownloader } from "./hub-downloader.js";
import {
  resolveA2aBearer,
  resolveA2aTimeoutMs,
  resolveHeartbeatIntervalMs,
  resolveBackoffConfig,
  resolveWorkspaceRoot,
  ENV_A2A_BEARER,
} from "./run-config.js";
import { runCli, stdinAsk, stdinConfirm, stdoutDisplay } from "./cli.js";
import { policySyncer } from "./local-policy.js";
import { startPeerSession, type PeerSession } from "./session.js";
import { agentSignature, syncAgentEnv } from "./local-agent.js";

export const PEER_SERVICE_NAME = "superlink-peer";
export const PEER_COMMAND_NAME = "superlink";

export const DEFAULT_IDENTITY_POLL_MS = 5_000;

export type PeerConnectionHandle = Pick<PeerConnection, "start" | "stop">;

export interface IntervalApi {
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

export interface PeerRuntimeDeps {
  store: PeerIdentityStore;
  env?: Record<string, string | undefined>;
  makeConnection?: (cfg: PeerConnectionConfig) => PeerConnectionHandle;
  a2aFetch?: A2aFetchLike;
  makeHub?: (baseUrl: string) => HubClient;
  /** Card fetch used when this runtime reports its agent. Tests pass this so nothing dials the network. */
  reportFetch?: typeof fetch;
  confirm?: ConfirmFn;
  /** Test seam: the consent question about remote management. */
  askYesNo?: (question: string) => Promise<boolean | undefined>;
  display?: DisplayFn;
  out?: (line: string) => void;
  err?: (line: string) => void;
  identityPollMs?: number;
  timers?: IntervalApi;
}

const defaultIntervals: IntervalApi = {
  setInterval: (fn, ms) => {
    const h = setInterval(fn, ms);
    (h as { unref?: () => void }).unref?.();
    return h;
  },
  clearInterval: (h) => clearInterval(h as ReturnType<typeof setInterval>),
};

const USAGE = `usage: openclaw ${PEER_COMMAND_NAME} join <KODE> | link | manage [on|off] | status | leave`;

export class PeerRuntime implements BackgroundService {
  readonly name = PEER_SERVICE_NAME;

  readonly #store: PeerIdentityStore;
  readonly #env: Record<string, string | undefined>;
  /** Variables this runtime took from the saved agent.env (so a later join can refresh them). */
  readonly #fromAgentEnv = new Set<string>();
  readonly #makeConnection: (cfg: PeerConnectionConfig) => PeerConnectionHandle;
  readonly #a2aFetch: A2aFetchLike | undefined;
  readonly #makeHub: (baseUrl: string) => HubClient;
  readonly #reportFetch: typeof fetch | undefined;
  readonly #confirm: ConfirmFn;
  readonly #askYesNo: (question: string) => Promise<boolean | undefined>;
  readonly #display: DisplayFn;
  readonly #out: (line: string) => void;
  readonly #err: (line: string) => void;
  readonly #pollMs: number;
  readonly #timers: IntervalApi;

  #started = false;
  #pollHandle: unknown = null;
  #conn: PeerConnectionHandle | null = null;
  #connKey: string | null = null;
  #session: PeerSession | null = null;
  #lastIdleReason: string | null = null;
  readonly #syncPolicy: () => unknown;

  constructor(deps: PeerRuntimeDeps) {
    this.#store = deps.store;
    this.#env = deps.env ?? process.env;
    this.#syncPolicy = policySyncer(this.#env, deps.store.configDir);
    this.#syncPolicy();
    this.#makeConnection = deps.makeConnection ?? ((cfg) => new PeerConnection(cfg));
    this.#a2aFetch = deps.a2aFetch;
    this.#makeHub = deps.makeHub ?? ((baseUrl) => new HubClient({ baseUrl }));
    this.#reportFetch = deps.reportFetch;
    this.#out = deps.out ?? ((line) => void process.stdout.write(`${line}\n`));
    this.#err = deps.err ?? ((line) => void process.stderr.write(`${line}\n`));
    this.#confirm = deps.confirm ?? stdinConfirm();
    this.#askYesNo = deps.askYesNo ?? stdinAsk();
    this.#display = deps.display ?? stdoutDisplay(this.#out);
    const poll = deps.identityPollMs ?? DEFAULT_IDENTITY_POLL_MS;
    this.#pollMs = Number.isFinite(poll) && poll > 0 ? poll : 0;
    this.#timers = deps.timers ?? defaultIntervals;
  }

  /** True while a live connection object exists (it may be reconnecting). */
  get connected(): boolean {
    return this.#conn !== null;
  }

  /** Host lifecycle: begin reconciling against persisted identity. Never throws. */
  async start(): Promise<void> {
    if (this.#started) return;
    this.#started = true;
    this.reconcile();
    if (this.#pollMs > 0) {
      this.#pollHandle = this.#timers.setInterval(() => this.reconcile(), this.#pollMs);
    }
  }

  /** Host lifecycle: idempotently stop polling and the live connection. */
  async stop(): Promise<void> {
    this.#started = false;
    if (this.#pollHandle !== null) {
      this.#timers.clearInterval(this.#pollHandle);
      this.#pollHandle = null;
    }
    this.#teardown();
    this.#lastIdleReason = null;
  }

  /** Reconcile the live connection with persisted identity. Never throws. */
  reconcile(): void {
    if (!this.#started) return;
    try {
      this.#reconcile();
    } catch {
      // Fixed message: never surface key-loading internals.
      this.#teardown();
      this.#idle("identity-error", () => this.#err("superlink peer: failed to load persisted identity; staying offline"));
    }
  }

  #reconcile(): void {
    const meta = this.#store.loadMetadata();
    if (meta === null) {
      if (this.#conn !== null) {
        this.#teardown();
        this.#out("superlink peer: persisted identity cleared; connection stopped");
      }
      this.#idle("unpaired", () =>
        this.#out(`superlink peer: not paired; waiting for \`openclaw ${PEER_COMMAND_NAME} join <KODE>\``),
      );
      return;
    }

    // `join` saves the local agent URL and token in agent.env; pick them up here, so no restart is needed.
    syncAgentEnv(this.#env, this.#store.configDir, this.#fromAgentEnv);
    this.#syncPolicy(); // `manage on|off` from another process takes effect here
    const key = `${meta.hubBaseUrl}\n${meta.peerId}\n${meta.pairingId}\n${agentSignature(this.#env)}`;
    if (this.#conn !== null && this.#connKey === key) return;

    const keyPair = this.#store.loadKeyPair();
    if (keyPair === null) {
      this.#teardown();
      this.#idle("unpaired", () =>
        this.#out(`superlink peer: not paired; waiting for \`openclaw ${PEER_COMMAND_NAME} join <KODE>\``),
      );
      return;
    }

    // Auto-connect requires HTTPS and an operator-pinned URL.
    if (!isSecureHubUrl(meta.hubBaseUrl, { env: this.#env })) {
      this.#teardown();
      this.#idle("insecure-hub-url", () =>
        this.#err(
          `superlink peer: persisted Hub URL is not https://; only https:// Hub URLs are allowed ` +
            `(set ${ENV_ALLOW_INSECURE_HUB}=1 for insecure dev mode); staying offline`,
        ),
      );
      return;
    }
    if (!hubUrlPinned(this.#store, meta.hubBaseUrl, this.#env)) {
      this.#teardown();
      this.#idle("hub-not-pinned", () =>
        this.#err(
          `superlink peer: local hub.pin or ${ENV_HUB_URL} must exactly match the persisted Hub URL ` +
            `(unset or mismatched); staying offline`,
        ),
      );
      return;
    }

    const a2aBaseUrl = resolveA2aBaseUrl({ env: this.#env });
    if (!a2aBaseUrl) {
      this.#teardown();
      this.#idle("no-a2a-url", () =>
        this.#err(`superlink peer: paired but ${ENV_A2A_BASE_URL} is not set; staying offline`),
      );
      return;
    }
    const bearer = resolveA2aBearer({ env: this.#env });
    if (!bearer) {
      this.#teardown();
      this.#idle("no-a2a-bearer", () =>
        this.#err(`superlink peer: paired but ${ENV_A2A_BEARER} is not set; staying offline`),
      );
      return;
    }

    this.#teardown();

    const contextStore = new FileA2aContextStore(this.#store.configDir);
    const attachStore = new FileAttachStore(this.#store.configDir);
    const workspaceRoot = resolveWorkspaceRoot({ env: this.#env });
    const a2aTimeoutMs = resolveA2aTimeoutMs({ env: this.#env });
    const adapter = new A2aNativeAdapter({
      baseUrl: a2aBaseUrl,
      bearer: staticBearer(bearer),
      contextStore,
      ...(this.#a2aFetch ? { fetch: this.#a2aFetch } : {}),
      ...(a2aTimeoutMs !== undefined ? { timeoutMs: a2aTimeoutMs } : {}),
      routeAgent: createAgentRouter({
        runtime: this.#env["SUPERLINK_RUNTIME"],
        baseUrl: a2aBaseUrl,
        bearer: () => bearer,
        fetch: this.#a2aFetch ?? ((input, init) => fetch(input, init)),
      }),
      ...(workspaceRoot !== undefined
        ? {
            attachmentSink: new WorkspaceAttachmentSink({ workspaceRoot }),
            attachmentDownloader: new HubAttachmentDownloader(this.#store, this.#makeHub),
          }
        : {}),
    });
    const onInbound = createNativeAdapterDispatcher({
      adapter,
      envelope: { now: Date.now, newMessageId: randomUUID, attachStore },
      onDispatchError: (e) =>
        this.#err(`superlink peer: dispatch error: ${e instanceof Error ? e.message : "unknown error"}`),
    });
    const conn = this.#makeConnection({
      hubBaseUrl: meta.hubBaseUrl,
      peerId: meta.peerId,
      privateKey: keyPair.privateKey,
      heartbeatIntervalMs: resolveHeartbeatIntervalMs({ env: this.#env }),
      backoff: resolveBackoffConfig({ env: this.#env }),
      onInbound,
      onConnected: () => this.#out(`superlink peer: connected (peerId=${meta.peerId})`),
      onWake: () => this.#session?.poke(),
      onInvalidInbound: (reason) => this.#err(`superlink peer: invalid inbound: ${reason}`),
    });
    this.#conn = conn;
    this.#connKey = key;
    this.#lastIdleReason = null;
    conn.start();
    const rt = this.#env["SUPERLINK_RUNTIME"];
    if ((rt === "hermes" || rt === "openclaw") && a2aBaseUrl && bearer) {
      this.#session = startPeerSession({
        env: this.#env,
        configDir: this.#store.configDir,
        peerId: meta.peerId,
        privateKey: keyPair.privateKey,
        hubBaseUrl: meta.hubBaseUrl,
        makeHub: this.#makeHub,
        a2aBaseUrl,
        bearer,
        out: this.#out,
        err: this.#err,
        ...(this.#reportFetch ? { reportFetch: this.#reportFetch } : {}),
      });
    }
    this.#out(`superlink peer: connection started (peerId=${meta.peerId} pairingId=${meta.pairingId})`);
  }

  /** Dispatch join/status/leave; the Gateway owns the run lifecycle. */
  async runCommand(argv: readonly string[]): Promise<number> {
    const sub = argv[0];
    if (sub !== "join" && sub !== "link" && sub !== "manage" && sub !== "status" && sub !== "leave") {
      this.#err(USAGE);
      return 2;
    }
    const code = await runCli(argv, {
      store: this.#store,
      makeHub: this.#makeHub,
      confirm: this.#confirm,
      display: this.#display,
      out: this.#out,
      err: this.#err,
      env: this.#env,
      askYesNo: this.#askYesNo,
      autoLink: {}, // `openclaw superlink join <KODE>` finds the local OpenClaw and links it by itself
    });
    // In-process changes reconcile immediately; external CLI changes are polled.
    if (code === 0 && (sub === "join" || sub === "link" || sub === "leave")) this.reconcile();
    return code;
  }

  #idle(reason: string, log: () => void): void {
    if (this.#lastIdleReason === reason) return;
    this.#lastIdleReason = reason;
    log();
  }

  #teardown(): void {
    const session = this.#session;
    this.#session = null;
    session?.stop();
    const conn = this.#conn;
    this.#conn = null;
    this.#connKey = null;
    conn?.stop();
  }
}
