// Hub REST shapes; response typing is not a trust boundary.

import type { GuardProof } from "../crypto/messages.js";
import type { AttachmentRef } from "../protocol/attachment.js";

export type { GuardProof };

export type PeerStatus =
  | "pending_b"
  | "pending_a"
  | "mutually_verified"
  | "active"
  | "offline"
  | "revoked"
  | "rejected";

export type PairingState =
  | "invited"
  | "join_requested"
  | "pending_b_approval"
  | "pending_a_approval"
  | "mutually_verified"
  | "active"
  | "rejected"
  | "expired"
  | "revoked";

export type ConversationStatus = "active" | "waiting_clarification" | "closed" | "expired";

export interface MintInviteRequest {
  label: string;
  liveGuard: GuardProof;
}
export interface MintInviteResponse {
  inviteId: string;
  token: string;
  scope: string;
  label: string;
  expiresAt: string;
}

export interface RedeemRequest {
  token: string;
  peerPublicKey: string;
  proof: string;
}
export interface RedeemResponse {
  pairingId: string;
  peerId: string;
  ownerAFingerprint: string;
  peerBFingerprint: string;
  verificationNonce: string;
  sas: string;
  inviteId: string;
  pairingExpiresAt: string;
  verificationNonceHash: string;
  state: PairingState;
}

export interface ApproveLocalRequest {
  expectedAFingerprint: string;
  signature: string;
}

export interface ApproveOwnerRequest {
  expectedBFingerprint: string;
  signature: string;
  liveGuard: GuardProof;
}
export interface ApproveOwnerResponse {
  peerId: string;
  status: PeerStatus;
  scope: string;
  allowedKinds: string[];
}

export interface ReasonRequest {
  reason: string;
  liveGuard: GuardProof;
}

export interface DescribePeerRequest {
  description: string;
  liveGuard: GuardProof;
}

export interface StatusOkResponse {
  status: string;
}

export interface PeerView {
  id: string;
  label: string;
  status: PeerStatus;
  description?: string;
  lastSeenAt?: string;
  revokedAt?: string;
  createdAt: string;
}
export interface ListPeersResponse {
  peers: PeerView[];
}

export interface PairingView {
  pairingId: string;
  inviteId: string;
  peerId: string;
  state: PairingState;
  ownerAFingerprint: string;
  peerBFingerprint: string;
  verificationNonceHash: string;
  expiresAt: string;
  createdAt: string;
}
export interface ListPairingsResponse {
  pairings: PairingView[];
}

export interface OpenConversationRequest {
  peerId: string;
  question: string;
  attachments?: AttachmentRef[];
  /** Calling agent, checked by the Hub against the canvas wiring. */
  agentId?: string;
  liveGuard: GuardProof;
}
export interface OpenConversationResponse {
  conversationId: string;
  turnId: string;
  remoteContextId: string;
  status: ConversationStatus;
}

export interface AskFollowUpRequest {
  question: string;
  attachments?: AttachmentRef[];
  agentId?: string;
  liveGuard: GuardProof;
}
export interface AskFollowUpResponse {
  conversationId: string;
  turnId: string;
}

export interface AnswerClarificationRequest {
  conversationId: string;
  requestId: string;
  answer: string;
  liveGuard: GuardProof;
}
export interface AnswerClarificationResponse {
  messageId: string;
}

export type AttachmentStatus = "pending_upload" | "stored" | "expired";

export interface UploadAttachmentResponse {
  id: string;
  mimeType: string;
  name: string;
  sizeBytes: number;
  sha256?: string;
  status: AttachmentStatus;
}

export interface DownloadAttachmentResult {
  bytes: Uint8Array;
  mimeType: string;
  sizeBytes: number;
}

export interface MessageView {
  id: string;
  kind: string;
  createdAt: string;
  text?: string;
  attachments?: AttachmentRef[];
}
export interface ListMessagesResponse {
  peerId: string;
  messages: MessageView[];
}

/** One agent as shown on the dashboard map. Informational only. */
export interface ReportedAgent {
  id: string;
  name: string;
  description?: string;
  /** Model the agent runs on, as its own settings name it. Lets the admin flag drift from an approved list. */
  model?: string;
  skills?: ReportedSkill[];
  /** Per-agent runtime; lets one peer report agents from several runtimes in one call. */
  runtime?: AgentRuntime;
}

/** A peer this machine may talk to, as the admin set it up. Flow control only. */
export interface PeerLinkView {
  peerId: string;
  name: string;
  description?: string;
  /** This machine may start conversations with that peer. */
  canStart: boolean;
  /** That peer may start conversations with this machine. */
  canReceive: boolean;
  /**
   * The agent pairs this machine may use towards that peer ("*" = any agent). Absent when the admin did not narrow
   * the link to agents, which means every agent of both peers may talk.
   */
  mayAsk?: LinkAgentPair[];
  /** The pairs that peer may use towards this machine. */
  mayReceive?: LinkAgentPair[];
}

export interface LinkAgentPair {
  from: string;
  to: string;
}

export interface LinkAskResponse {
  conversationId: string;
  turnId: string;
  status?: string;
}

/** One failure seen on a machine (a dropped channel, an expired model login). Informational only. */
export interface HealthIssueReport {
  key: string;
  kind: "channel" | "auth" | "service";
  severity: "error" | "warn";
  subject: string;
  code: string;
  message: string;
}

/** Name and one-line description of a skill. Never its body. */
export interface ReportedSkill {
  name: string;
  description?: string;
}

/** A skill write/delete the Hub asks this machine to apply. */
export interface SkillCommand {
  id: string;
  agentId: string;
  runtime: AgentRuntime;
  op: "put" | "delete" | "get" | "install" | "inspect" | "config-get" | "config-put" | "config-models" | "config-raw-get" | "config-raw-put" | "secret-key" | "model-install" | "model-login" | "ext-get" | "ext-act" | "agent-add" | "agent-update" | "agent-delete";
  skill: string;
  content?: string;
}

/** Commands plus the limits the Hub's admin settings currently set. */
export type ClaimedSkillCommands = SkillCommand[] & { maxReadBytes?: number; pollSeconds?: number; writeEnabled?: boolean; autostart?: boolean };

/** Systems whose agents and skills can be listed on the map. */
export type AgentRuntime = "openclaw" | "hermes" | "claude" | "codex";
