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

// Absent on some host SDK versions (e.g. OpenClaw 2026.9.3) — a no-op
// there leaves `senderIsOwner()` as the sole, still-fresh-per-call gate.
function assertInvocationCurrentIfSupported(ctx: OpenClawToolContext): void {
  if (typeof ctx.assertInvocationCurrent === "function") {
    ctx.assertInvocationCurrent();
  }
}

function ownerFromToolContext(ctx: OpenClawToolContext): OwnerIdentityProvider {
  return {
    senderIsOwner: () => ctx.senderIsOwner,
    assertInvocationCurrent: () => assertInvocationCurrentIfSupported(ctx),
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

class OpenClawToolRegistrar implements ToolRegistrar {
  readonly #api: OpenClawPluginApi;
  readonly #opts: OpenClawRegisterToolOptions | undefined;

  constructor(api: OpenClawPluginApi, opts?: OpenClawRegisterToolOptions) {
    this.#api = api;
    this.#opts = opts;
  }

  registerTool(def: ToolDefinition): void {
    this.#api.registerTool((ctx: OpenClawToolContext) => ({
      name: def.name,
      description: def.description,
      parameters: PERMISSIVE_OBJECT_SCHEMA,
      execute: async (_toolCallId, input, _signal, _onUpdate) => {
        assertInvocationCurrentIfSupported(ctx);
        const owner = ownerFromToolContext(ctx);
        const result = await def.handler(input, owner);
        assertInvocationCurrentIfSupported(ctx);
        return toHostToolResult(result);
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
      start: () => service.start(),
      stop: () => service.stop(),
    });
  }
}

export function createOpenClawHost(api: OpenClawPluginApi, toolOpts?: OpenClawRegisterToolOptions): OpenClawHost {
  return {
    tools: new OpenClawToolRegistrar(api, toolOpts),
    commands: new OpenClawCommandRegistrar(api),
    services: new OpenClawServiceRegistrar(api),
  };
}
