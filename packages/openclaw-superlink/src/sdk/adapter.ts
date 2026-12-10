// Implementation-free OpenClaw host seam.

/** Per-invocation owner identity and freshness; never cache across calls. */
export interface OwnerIdentityProvider {
  senderIsOwner(): boolean;
  assertInvocationCurrent(): void;
  /** Host-computed id of the calling agent (from the session key), when known. Never model input. */
  agentId?(): string | undefined;
}

export type ToolHandler = (input: unknown, owner: OwnerIdentityProvider) => Promise<unknown> | unknown;

export interface ToolDefinition {
  name: string;
  description: string;
  handler: ToolHandler;
}

export interface ToolRegistrar {
  registerTool(def: ToolDefinition): void;
}

export type CommandHandler = (argv: string[]) => Promise<void> | void;

export interface CommandDefinition {
  name: string;
  description: string;
  handler: CommandHandler;
}

export interface CommandRegistrar {
  registerCommand(def: CommandDefinition): void;
}

export interface BackgroundService {
  name: string;
  start(): Promise<void>;
  /** Optional: used instead of start() when the host provides a service context (carries `config`). */
  startWithContext?(ctx: unknown): Promise<void>;
  stop(): Promise<void>;
}

export interface ServiceRegistrar {
  registerService(service: BackgroundService): void;
}

export interface OpenClawHost {
  tools: ToolRegistrar;
  commands: CommandRegistrar;
  services: ServiceRegistrar;
}
