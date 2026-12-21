import type { HubClient } from "../hub-client/client.js";
import type { AttachmentDownloader } from "./a2a-adapter.js";
import type { PeerIdentityStore } from "./identity.js";

/** Downloads referenced attachments using fresh persisted peer identity. */
export class HubAttachmentDownloader implements AttachmentDownloader {
  constructor(
    private readonly store: PeerIdentityStore,
    private readonly makeHub: (baseUrl: string) => HubClient,
  ) {}

  downloadAttachment(id: string): Promise<{ bytes: Uint8Array; mimeType: string; sizeBytes: number }> {
    const meta = this.store.loadMetadata();
    const keyPair = this.store.loadKeyPair();
    if (meta === null || keyPair === null) {
      throw new Error("superlink peer: not paired yet");
    }
    return this.makeHub(meta.hubBaseUrl).downloadAttachmentAsPeer({
      id,
      peerId: meta.peerId,
      privateKey: keyPair.privateKey,
    });
  }
}
