// Remembers the conversationId most recently opened per peer, in memory.
//
// Why: superlink_ask blocks for minutes. If the host<->plugin MCP transport
// drops mid-call, the agent never receives the tool result and therefore never
// learns the conversationId — yet the conversation is open on the Hub and the
// peer keeps working. Recording the id the moment the Hub returns it (before the
// wait starts) lets superlink_check and the "peer already has an open
// conversation" refusal hand it back, so the lost answer can be recovered.

export interface TrackedConversation {
  peerId: string;
  conversationId: string;
  openedAt: number;
}

export class ConversationTracker {
  readonly #byPeer = new Map<string, TrackedConversation>();
  #latest: TrackedConversation | undefined;
  readonly #now: () => number;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  record(peerId: string, conversationId: string): void {
    const entry: TrackedConversation = { peerId, conversationId, openedAt: this.#now() };
    this.#byPeer.set(peerId, entry);
    this.#latest = entry;
  }

  forPeer(peerId: string): TrackedConversation | undefined {
    return this.#byPeer.get(peerId);
  }

  latest(): TrackedConversation | undefined {
    return this.#latest;
  }
}
