// Persists staged attachments by conversation and turn.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseAttachmentRefs, type AttachmentRef } from "../protocol/attachment.js";

export interface AttachStore {
  add(conversationId: string, turnId: string, ref: AttachmentRef): void;
  list(conversationId: string, turnId: string): AttachmentRef[];
  clear(conversationId: string, turnId: string): void;
}

type TurnMap = Record<string, AttachmentRef[]>;
type ConversationMap = Record<string, TurnMap>;

export class FileAttachStore implements AttachStore {
  private readonly configDir: string;
  readonly path: string;

  constructor(configDir: string) {
    this.configDir = configDir;
    this.path = join(configDir, "pending-attachments.json");
  }

  add(conversationId: string, turnId: string, ref: AttachmentRef): void {
    const map = this.load();
    const convo: TurnMap = map[conversationId] ?? {};
    const turn = convo[turnId] ?? [];
    turn.push(ref);
    convo[turnId] = turn;
    map[conversationId] = convo;
    this.save(map);
  }

  list(conversationId: string, turnId: string): AttachmentRef[] {
    const map = this.load();
    return (map[conversationId]?.[turnId] ?? []).slice();
  }

  clear(conversationId: string, turnId: string): void {
    const map = this.load();
    const convo = map[conversationId];
    if (convo === undefined || convo[turnId] === undefined) return;
    delete convo[turnId];
    if (Object.keys(convo).length === 0) {
      delete map[conversationId];
    } else {
      map[conversationId] = convo;
    }
    this.save(map);
  }

  private save(map: ConversationMap): void {
    mkdirSync(this.configDir, { recursive: true, mode: 0o700 });
    writeFileSync(this.path, JSON.stringify(map, null, 2), { mode: 0o600 });
  }

  // Missing/corrupt data is empty; malformed entries do not poison siblings.
  private load(): ConversationMap {
    if (!existsSync(this.path)) return {};
    try {
      const parsed = JSON.parse(readFileSync(this.path, "utf8")) as unknown;
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
      const out: ConversationMap = {};
      for (const [conversationId, rawTurns] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof rawTurns !== "object" || rawTurns === null || Array.isArray(rawTurns)) continue;
        const turns: TurnMap = {};
        for (const [turnId, rawRefs] of Object.entries(rawTurns as Record<string, unknown>)) {
          try {
            turns[turnId] = parseAttachmentRefs(rawRefs);
          } catch {
            continue;
          }
        }
        if (Object.keys(turns).length > 0) out[conversationId] = turns;
      }
      return out;
    } catch {
      return {};
    }
  }
}

export class InMemoryAttachStore implements AttachStore {
  private readonly map = new Map<string, Map<string, AttachmentRef[]>>();

  add(conversationId: string, turnId: string, ref: AttachmentRef): void {
    let convo = this.map.get(conversationId);
    if (convo === undefined) {
      convo = new Map();
      this.map.set(conversationId, convo);
    }
    const turn = convo.get(turnId) ?? [];
    turn.push(ref);
    convo.set(turnId, turn);
  }

  list(conversationId: string, turnId: string): AttachmentRef[] {
    return (this.map.get(conversationId)?.get(turnId) ?? []).slice();
  }

  clear(conversationId: string, turnId: string): void {
    this.map.get(conversationId)?.delete(turnId);
  }
}
