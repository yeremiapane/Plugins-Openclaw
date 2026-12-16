// Type-only subset of the verified OpenClaw SDK surface.

export interface OpenClawToolContext {
  readonly senderIsOwner: boolean;
  /**
   * Not present on every host SDK version (e.g. absent on the
   * OpenClaw 2026.9.3 `OpenClawPluginToolContext` shape) — callers
   * must feature-detect before invoking, never call unconditionally.
   */
  assertInvocationCurrent?(): void;
  /**
   * The host's own session identifier for this invocation. Verified against
   * the real OpenClaw Gateway bundle (`resolveOpenClawPluginToolInputs` in
   * openclaw-tools-*.mjs): always present at tool-execution time, host-
   * computed, and never influenced by chat content. For a cron-triggered
   * run it has the confirmed shape "agent:<agentId>:cron:<jobId>:run:<runId>".
   * Absent at tools-catalog/listing time (a different, non-executing call
   * site) — only ever consulted here during an actual tool execution.
   */
  readonly sessionKey?: string;
}

export type OpenClawToolExecute = (
  toolCallId: string,
  input: unknown,
  signal: AbortSignal,
  onUpdate: (update: unknown) => void,
) => Promise<unknown>;

export interface OpenClawJsonSchema {
  type: string;
  [key: string]: unknown;
}

export interface OpenClawToolDefinitionFromContext {
  name: string;
  label?: string;
  description: string;
  parameters: OpenClawJsonSchema;
  outputSchema?: OpenClawJsonSchema;
  execute: OpenClawToolExecute;
}

export type OpenClawToolFactory = (ctx: OpenClawToolContext) => OpenClawToolDefinitionFromContext;

export type OpenClawRegisterToolOptions = Record<string, unknown>;

export interface OpenClawCliCommand {
  command(nameAndArgs: string): OpenClawCliCommand;
  description(text: string): OpenClawCliCommand;
  argument(name: string, description?: string): OpenClawCliCommand;
  allowUnknownOption(allow?: boolean): OpenClawCliCommand;
  action(fn: (...args: unknown[]) => void | Promise<void>): OpenClawCliCommand;
}

export interface OpenClawCliRegistrarContext {
  program: OpenClawCliCommand;
  readonly parentPath?: readonly string[];
  readonly config?: unknown;
  readonly workspaceDir?: unknown;
  readonly logger?: unknown;
}

export type OpenClawCliRegistrar = (ctx: OpenClawCliRegistrarContext) => void | Promise<void>;

export interface OpenClawCliDescriptor {
  name: string;
  description: string;
  hasSubcommands?: boolean;
}

export interface OpenClawRegisterCliOptions {
  commands?: string[];
  descriptors?: OpenClawCliDescriptor[];
  parentPath?: string[];
}

export interface OpenClawPluginService {
  id: string;
  start(ctx: unknown): void | Promise<void>;
  stop?(ctx: unknown): void | Promise<void>;
}

/** Plugin API subset; optional hooks keep partial hosts fail-closed. */
export interface OpenClawPluginApi {
  readonly pluginConfig?: unknown;
  registerTool(factory: OpenClawToolFactory, opts?: OpenClawRegisterToolOptions): void;
  registerCli?: (registrar: OpenClawCliRegistrar, opts: OpenClawRegisterCliOptions) => void;
  registerService?: (service: OpenClawPluginService) => void;
}

export interface OpenClawPluginEntry {
  id: string;
  register(api: OpenClawPluginApi): void | Promise<void>;
}
