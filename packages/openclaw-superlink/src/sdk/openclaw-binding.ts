// Binds each tool call to fresh, host-trusted invocation context.

import type {
  OwnerIdentityProvider,
  ToolDefinition,
  ToolRegistrar,
  CommandDefinition,
  CommandRegistrar,
  BackgroundService,
  ServiceRegistrar,
  OpenClawHost,
} from "./adapter.js";
import type {
  OpenClawPluginApi,
  OpenClawToolContext,
  OpenClawRegisterToolOptions,
} from "./openclaw-host-types.js";
import { extractAgentId, isTrustedCronSessionKey, resolveTrustedCronJobIds } from "../owner/trusted-cron.js";

// Absent on some host SDK versions (e.g. OpenClaw 2026.9.3) — a no-op
// there leaves `senderIsOwner()` as the sole, still-fresh-per-call gate.
function assertInvocationCurrentIfSupported(ctx: OpenClawToolContext): void {
  if (typeof ctx.assertInvocationCurrent === "function") {
    ctx.assertInvocationCurrent();
  }
}

function ownerFromToolContext(
  ctx: OpenClawToolContext,
  trustedCronJobIds: ReadonlySet<string>,
): OwnerIdentityProvider {
  return {
    senderIsOwner: () => ctx.senderIsOwner || isTrustedCronSessionKey(ctx.sessionKey, trustedCronJobIds),
    assertInvocationCurrent: () => assertInvocationCurrentIfSupported(ctx),
    agentId: () => extractAgentId(ctx.sessionKey),
  };
}

// Keep host schema permissive so owner checks precede detailed validation.
const PERMISSIVE_OBJECT_SCHEMA = {
  type: "object",
  additionalProperties: true,
} as const;

function toHostToolResult(value: unknown): { content: { type: "text"; text: string }[]; details: { status: "completed" } } {
  return {
    content: [{ type: "text", text: JSON.stringify(value) }],
    details: { status: "completed" },
  };
}

// The host's own diagnostic watchdog classifies a tool call as "stalled" (and
// becomes eligible to actively abort it mid-call — surfacing to the agent as
// an MCP transport error) once it runs for a few minutes with no reported
// progress. superlink_ask legitimately waits far longer than that for a
// peer's answer, so it must emit periodic liveness pings via onUpdate to
// keep the host's staleness clock from firing. Well under any observed
// abort threshold, and harmless for tools that finish before the first tick.
const PROGRESS_HEARTBEAT_MS = 30_000;

function startProgressHeartbeat(onUpdate: ((update: unknown) => void) | undefined): (() => void) {
  if (typeof onUpdate !== "function") return () => {};
  const timer = setInterval(() => {
    try {
      onUpdate({ status: "waiting" });
    } catch {
      // A broken onUpdate must never fail the tool call itself.
    }
  }, PROGRESS_HEARTBEAT_MS);
  return () => clearInterval(timer);
}

class OpenClawToolRegistrar implements ToolRegistrar {
  readonly #api: OpenClawPluginApi;
  readonly #opts: OpenClawRegisterToolOptions | undefined;
  readonly #trustedCronJobIds: ReadonlySet<string>;

  constructor(api: OpenClawPluginApi, opts?: OpenClawRegisterToolOptions, trustedCronJobIds?: ReadonlySet<string>) {
    this.#api = api;
    this.#opts = opts;
    this.#trustedCronJobIds = trustedCronJobIds ?? new Set();
  }

  registerTool(def: ToolDefinition): void {
    this.#api.registerTool((ctx: OpenClawToolContext) => ({
      name: def.name,
      description: def.description,
      parameters: PERMISSIVE_OBJECT_SCHEMA,
      execute: async (_toolCallId, input, _signal, onUpdate) => {
        assertInvocationCurrentIfSupported(ctx);
        const owner = ownerFromToolContext(ctx, this.#trustedCronJobIds);
        const stopHeartbeat = startProgressHeartbeat(onUpdate);
        try {
          const result = await def.handler(input, owner);
          assertInvocationCurrentIfSupported(ctx);
          return toHostToolResult(result);
        } finally {
          stopHeartbeat();
        }
      },
    }), this.#opts);
  }
}

class OpenClawCommandRegistrar implements CommandRegistrar {
  readonly #api: OpenClawPluginApi;

  constructor(api: OpenClawPluginApi) {
    this.#api = api;
  }

  registerCommand(def: CommandDefinition): void {
    if (typeof this.#api.registerCli !== "function") {
      throw new Error(
        `openclaw-binding: host API exposes no registerCli — cannot register command "${def.name}" (see openclaw-host-types.ts)`,
      );
    }
    this.#api.registerCli(
      ({ program }) => {
        program
          .command(def.name)
          .description(def.description)
          .argument("[args...]")
          .allowUnknownOption(true)
          .action(async (args: unknown) => {
            await def.handler(toArgv(args));
          });
      },
      { descriptors: [{ name: def.name, description: def.description, hasSubcommands: true }] },
    );
  }
}

function toArgv(args: unknown): string[] {
  if (!Array.isArray(args)) return [];
  return args.filter((a): a is string => typeof a === "string");
}

class OpenClawServiceRegistrar implements ServiceRegistrar {
  readonly #api: OpenClawPluginApi;

  constructor(api: OpenClawPluginApi) {
    this.#api = api;
  }

  registerService(service: BackgroundService): void {
    if (typeof this.#api.registerService !== "function") {
      throw new Error(
        `openclaw-binding: host API exposes no registerService — cannot register service "${service.name}" (see openclaw-host-types.ts)`,
      );
    }
    this.#api.registerService({
      id: service.name,
      start: (ctx?: unknown) => (service.startWithContext ? service.startWithContext(ctx) : service.start()),
      stop: () => service.stop(),
    });
  }
}

export function createOpenClawHost(
  api: OpenClawPluginApi,
  toolOpts?: OpenClawRegisterToolOptions,
  env: Record<string, string | undefined> = process.env,
): OpenClawHost {
  return {
    tools: new OpenClawToolRegistrar(api, toolOpts, resolveTrustedCronJobIds(env)),
    commands: new OpenClawCommandRegistrar(api),
    services: new OpenClawServiceRegistrar(api),
  };
}
