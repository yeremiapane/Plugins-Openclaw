// SUPERLINK_ROLE selects one fail-closed owner or peer surface.

import { homedir } from "node:os";
import { join } from "node:path";
import { HubClient } from "./hub-client/client.js";
import type { GuardAction } from "./crypto/messages.js";
import { LiveGuardSigner } from "./owner/guard.js";
import { OwnerConversations } from "./owner/conversation.js";
import { OwnerCommands } from "./owner/commands.js";
import { registerAskTool } from "./owner/tool.js";
import type { OwnerWssConfig } from "./owner/wss-subscriber.js";
import { registerPeersTool } from "./owner/peers-tool.js";
import { registerCheckTool } from "./owner/check-tool.js";
import { ConversationTracker } from "./owner/conversation-tracker.js";
import { registerDescribeTool } from "./owner/describe-tool.js";
import { registerFollowUpTool } from "./owner/followup-tool.js";
import { loadOrCreateOwnerIdentity, ownerKeyPath, resolveOwnerConfig } from "./owner/identity.js";
import { resolveOwnerWorkspaceRoot } from "./owner/run-config.js";
import { WorkspaceOwnerAttachmentSink } from "./owner/attachment-sink.js";
import { OWNER_AGENTS_MD_SECTION } from "./owner/agents-md-section.js";
import { OWNER_ASK_AGENTS_MD_SECTION } from "./owner/ask-agents-md-section.js";
import { PEER_AGENTS_MD_SECTION } from "./peer/agents-md-section.js";
import { ensureAgentsMdSection } from "./shared/agents-md-coach.js";
import { PeerIdentityStore, resolveConfigDir } from "./peer/identity.js";
import { PeerRuntime, PEER_COMMAND_NAME } from "./peer/service.js";
import { resolveAttachExtraRoots, resolveWorkspaceRoot } from "./peer/run-config.js";
import { FileAttachStore } from "./peer/attach-store.js";
import { registerAttachTool, type PeerAttachmentUploader } from "./peer/attach-tool.js";
import type { OpenClawHost } from "./sdk/adapter.js";
import { createOpenClawHost } from "./sdk/openclaw-binding.js";
import { OwnerAgentReporter } from "./owner/agent-report.js";
import { HealthCollector, HealthReporter } from "./health/collect.js";
import { OwnerSkillExecutor } from "./owner/skill-exec.js";
import { writeOverride } from "./inventory/executor.js";
import type { OpenClawPluginApi, OpenClawPluginEntry } from "./sdk/openclaw-host-types.js";
import { adoptLegacyEnv } from "./shared/env-compat.js";
import { applyOwnerLink } from "./admin/link.js";

export const PLUGIN_ID = "openclaw-superlink";

export const ENV_ROLE = "SUPERLINK_ROLE";

export type SuperlinkRole = "owner" | "peer";
export type SuperlinkMode = SuperlinkRole | "unconfigured";

type Env = Record<string, string | undefined>;

export function resolveSuperlinkRole(env: Env = process.env): SuperlinkRole {
  const raw = env[ENV_ROLE];
  if (raw === undefined || raw === "") {
    throw new Error(`superlink: role is required (set ${ENV_ROLE} to "owner" or "peer")`);
  }
  if (raw !== "owner" && raw !== "peer") {
    throw new Error(`superlink: invalid ${ENV_ROLE} value (expected exactly "owner" or "peer")`);
  }
  return raw;
}

export function resolveSuperlinkMode(
  env: Env,
  store: Pick<PeerIdentityStore, "hasKey" | "loadMetadata">,
): SuperlinkMode {
  const raw = env[ENV_ROLE];
  if (raw === "owner" || raw === "peer") return raw;
  if (raw !== undefined && raw !== "") {
    throw new Error(`superlink: invalid ${ENV_ROLE} value (expected exactly "owner" or "peer")`);
  }
  return store.hasKey() && store.loadMetadata() !== null ? "peer" : "unconfigured";
}

/** Map the public, non-secret plugin settings to the existing runtime environment contract. */
export function resolvePluginEnvironment(pluginConfig: unknown, sourceEnv: Env = process.env): Env {
  const env = adoptLegacyEnv({ ...sourceEnv });
  if (typeof pluginConfig !== "object" || pluginConfig === null || Array.isArray(pluginConfig)) return env;
  const config = pluginConfig as Record<string, unknown>;
  const role = env[ENV_ROLE] || (config["role"] === "owner" || config["role"] === "peer" ? config["role"] : undefined);
  const set = (key: string, value: unknown): void => {
    if (env[key] !== undefined && env[key] !== "") return;
    if (typeof value === "string" && value !== "") env[key] = value;
    if (typeof value === "boolean") env[key] = value ? "1" : "0";
  };
  set(ENV_ROLE, config["role"]);
  set("SUPERLINK_A2A_URL", config["a2aUrl"]);
  set("SUPERLINK_RUNTIME", config["runtime"]);
  set("SUPERLINK_WORKSPACE_ROOT", config["workspaceRoot"]);
  set("SUPERLINK_SKILL_WRITE", config["skillWrite"]);
  set("SUPERLINK_AGENT_ADMIN", config["agentAdmin"]);
  set(role === "owner" ? "SUPERLINK_HUB_URL" : "SUPERLINK_PEER_HUB_URL", config["hubUrl"]);
  set(role === "owner" ? "SUPERLINK_CONFIG_DIR" : "SUPERLINK_PEER_CONFIG_DIR", config["configDir"]);
  return env;
}

function defaultConfigDir(): string {
  return join(homedir(), ".openclaw", "superlink-owner");
}

function ownerHub(env: Env): HubClient {
  const config = resolveOwnerConfig({ defaultConfigDir: defaultConfigDir(), env });
  return new HubClient({ baseUrl: config.hubBaseUrl, bearer: config.bearer });
}

function wireOwner(env: Env): { conversations: OwnerConversations; commands: OwnerCommands; wssConfig: OwnerWssConfig; skillHub: HubClient } {
  const config = resolveOwnerConfig({ defaultConfigDir: defaultConfigDir(), env });
  const identity = loadOrCreateOwnerIdentity(ownerKeyPath(config.configDir));
  const client = new HubClient({ baseUrl: config.hubBaseUrl, bearer: config.bearer });
  const guard = new LiveGuardSigner({ signer: identity });
  const skillHub = new HubClient({
    baseUrl: config.hubBaseUrl,
    bearer: config.bearer,
    guard: (action, resource) => guard.mint(action as GuardAction, resource).token,
  });
  return {
    conversations: new OwnerConversations({ client, guard }),
    commands: new OwnerCommands({ client, identity, guard }),
    wssConfig: { hubBaseUrl: config.hubBaseUrl, bearer: config.bearer },
    skillHub,
  };
}

class HostHubAttachmentUploader implements PeerAttachmentUploader {
  constructor(private readonly identityStore: PeerIdentityStore) {}

  uploadPeerAttachment(
    params: Parameters<PeerAttachmentUploader["uploadPeerAttachment"]>[0],
  ): Promise<{ id: string }> {
    const meta = this.identityStore.loadMetadata();
    if (meta === null) {
      throw new Error("superlink_attach: not paired yet");
    }
    return new HubClient({ baseUrl: meta.hubBaseUrl }).uploadPeerAttachment(params);
  }
}

export function wirePeer(host: OpenClawHost, env: Env, runtime?: PeerRuntime, registerAttachment = true): PeerRuntime {
  const configDir = resolveConfigDir({ env });
  // Inside OpenClaw the peer runtime is this gateway. A copy keeps the caller's env unchanged.
  const peerEnv: Env = adoptLegacyEnv({ ...env });
  if (peerEnv["SUPERLINK_RUNTIME"] === undefined || peerEnv["SUPERLINK_RUNTIME"] === "") {
    peerEnv["SUPERLINK_RUNTIME"] = "openclaw";
  }
  const peer = runtime ?? new PeerRuntime({ store: new PeerIdentityStore(configDir), env: peerEnv });
  host.services.registerService(peer);
  host.commands.registerCommand({
    name: PEER_COMMAND_NAME,
    description: "SuperLink peer: join a pairing with an invite code, show status, or leave",
    handler: async (argv) => {
      const code = await peer.runCommand(argv);
      if (code !== 0) process.exitCode = code;
    },
  });

  const workspaceRoot = resolveWorkspaceRoot({ env });
  if (registerAttachment && workspaceRoot !== undefined) {
    const identityStore = new PeerIdentityStore(configDir);
    const workspaceRoots = [workspaceRoot, ...resolveAttachExtraRoots({ env })];
    registerAttachTool(host, {
      workspaceRoots,
      attachStore: new FileAttachStore(configDir),
      uploader: new HostHubAttachmentUploader(identityStore),
      get peerId() {
        const meta = identityStore.loadMetadata();
        if (meta === null) throw new Error("superlink_attach: not paired yet");
        return meta.peerId;
      },
      get privateKey() {
        const keyPair = identityStore.loadKeyPair();
        if (keyPair === null) throw new Error("superlink_attach: not paired yet");
        return keyPair.privateKey;
      },
    });
  }

  return peer;
}

function coachAgentsMd(section: Parameters<typeof ensureAgentsMdSection>[0], env: Env): void {
  const result = ensureAgentsMdSection(section, env);
  if (result.status === "error") {
    console.warn(`superlink: could not update ${result.path ?? "AGENTS.md"}: ${result.error?.message}`);
  }
}

export function activate(host: OpenClawHost, env: Env = process.env): SuperlinkMode {
  adoptLegacyEnv(env);
  const store = new PeerIdentityStore(resolveConfigDir({ env }));
  const mode = resolveSuperlinkMode(env, store);
  if (mode === "owner") {
    const { conversations, commands, wssConfig, skillHub } = wireOwner(env);
    const ownerReporter = new OwnerAgentReporter({ hub: skillHub, ...((env["SUPERLINK_CONFIG_FILE"] ?? env["OPENCLAW_CONFIG_PATH"]) ? { configFile: (env["SUPERLINK_CONFIG_FILE"] ?? env["OPENCLAW_CONFIG_PATH"])! } : {}), log: (l) => console.warn(`superlink: ${l}`) });
    host.services.registerService(ownerReporter);
    // This machine's own dropped channels and expired model logins go to the admin notifications too.
    const ownerHealth = new HealthReporter({
      collector: new HealthCollector({ runtime: "openclaw", env }),
      send: (issues) => ownerHub(env).reportOwnerHealth(issues),
      log: (l) => console.warn(`superlink: ${l}`),
    });
    host.services.registerService({ name: "superlink-owner-health", start: async () => ownerHealth.start(), stop: async () => ownerHealth.stop() });
    // Changing skills follows the Hub's admin setting; SUPERLINK_SKILL_WRITE=0 vetoes it on this machine.
    host.services.registerService(
      new OwnerSkillExecutor({ hub: skillHub, log: (l) => console.warn(`superlink: ${l}`), ...writeOverride(env), agentAdmin: env["SUPERLINK_AGENT_ADMIN"] === "1", ...((env["OPENCLAW_CONFIG_PATH"] ?? env["SUPERLINK_CONFIG_FILE"]) ? { configFile: (env["SUPERLINK_CONFIG_FILE"] ?? env["OPENCLAW_CONFIG_PATH"])! } : {}), afterWrite: () => ownerReporter.reportOnce() }),
    );
    const tracker = new ConversationTracker();
    registerAskTool(host, conversations, wssConfig, tracker);
    registerPeersTool(host, commands);
    const ownerWorkspaceRoot = resolveOwnerWorkspaceRoot({ env });
    registerCheckTool(host, commands, {
      tracker,
      wssConfig,
      ...(ownerWorkspaceRoot !== undefined
        ? { attachmentSink: new WorkspaceOwnerAttachmentSink({ workspaceRoot: ownerWorkspaceRoot }) }
        : {}),
    });
    registerDescribeTool(host, commands);
    registerFollowUpTool(host, conversations);
    coachAgentsMd(OWNER_AGENTS_MD_SECTION, env);
    coachAgentsMd(OWNER_ASK_AGENTS_MD_SECTION, env);
  } else {
    wirePeer(host, env, undefined, mode === "peer");
    if (mode === "peer") coachAgentsMd(PEER_AGENTS_MD_SECTION, env);
  }
  return mode;
}

const pluginEntry: OpenClawPluginEntry = {
  id: PLUGIN_ID,
  register(api: OpenClawPluginApi): void {
    // On a machine set up with `superlink-admin setup`, an unconfigured plugin becomes that Hub's owner.
    activate(createOpenClawHost(api), applyOwnerLink(resolvePluginEnvironment(api.pluginConfig)));
  },
};

export default pluginEntry;
