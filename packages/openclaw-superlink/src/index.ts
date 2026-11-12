// Public plugin surface; CLIs and private-key access are intentionally excluded.
export * from "./protocol/kinds.js";
export * from "./protocol/envelope.js";
export * from "./crypto/keys.js";
export * from "./crypto/messages.js";
export * from "./crypto/base32.js";
export * from "./hub-client/types.js";
export * from "./hub-client/client.js";
export * from "./sdk/adapter.js";

export { joinPairing } from "./peer/join.js";
export type {
  JoinParams,
  JoinResult,
  JoinDeps,
  PairingVerification,
  ConfirmFn,
  DisplayFn,
} from "./peer/join.js";
export { PeerConnection, nextBackoffDelayMs, connectUrl } from "./peer/wss-client.js";
export type {
  PeerConnectionConfig,
  WebSocketLike,
  WebSocketFactory,
  BackoffConfig,
  TimerApi,
  TimerHandle,
} from "./peer/wss-client.js";
export { buildPeerEnvelope, InMemoryNativeAdapter } from "./peer/native-adapter.js";
export type {
  NativeAdapter,
  NativeOutput,
  NativeOutputKind,
  EnvelopeBuildDeps,
} from "./peer/native-adapter.js";
export { createNativeAdapterDispatcher } from "./peer/dispatch.js";
export type { NativeDispatcherDeps } from "./peer/dispatch.js";
export { PeerIdentityStore, resolveConfigDir, resolveHubBaseUrl } from "./peer/identity.js";
export type { PeerPairingMetadata, ConfigLocationOptions } from "./peer/identity.js";
export {
  A2aNativeAdapter,
  A2aAdapterError,
  resolveA2aBaseUrl,
  staticBearer,
  ENV_A2A_BASE_URL,
} from "./peer/a2a-adapter.js";
export type { A2aNativeAdapterConfig, A2aBearerSource, FetchLike as A2aFetchLike } from "./peer/a2a-adapter.js";
export { FileA2aContextStore, InMemoryA2aContextStore } from "./peer/a2a-context-store.js";
export type { A2aContextStore } from "./peer/a2a-context-store.js";
export {
  resolveA2aBearer,
  resolveHeartbeatIntervalMs,
  resolveBackoffConfig,
  ENV_A2A_BEARER,
  ENV_HEARTBEAT_MS,
  ENV_BACKOFF_BASE_MS,
  ENV_BACKOFF_MAX_MS,
} from "./peer/run-config.js";
export type { RunConfigOptions } from "./peer/run-config.js";

export {
  ownerIdentityFromKeyPair,
  ownerIdentityFromSeed,
  loadOwnerIdentity,
  createOwnerIdentity,
  loadOrCreateOwnerIdentity,
  resolveOwnerConfig,
  ownerKeyPath,
} from "./owner/identity.js";
export type { OwnerIdentity, OwnerConfig, ResolveConfigParams } from "./owner/identity.js";
export { LiveGuardSigner, MIN_NONCE_BYTES } from "./owner/guard.js";
export type { LiveGuard, GuardSigner, LiveGuardSignerOptions } from "./owner/guard.js";
export { OwnerCommands } from "./owner/commands.js";
export type { OwnerCommandsDeps, ApproveParams } from "./owner/commands.js";
export { OwnerConversations } from "./owner/conversation.js";
export type {
  OwnerConversationsDeps,
  InitiateParams,
  FollowUpParams,
  AnswerClarificationParams,
} from "./owner/conversation.js";
export { registerAskTool, createAskTool, ASK_TOOL_NAME } from "./owner/tool.js";
export type { AskToolDeps, AskToolInput } from "./owner/tool.js";
