// Restrictive conversation-to-A2A-context persistence.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface A2aContextStore {
  get(conversationId: string): string | null;
  set(conversationId: string, contextId: string): void;
}

type ContextMap = Record<string, string>;

export class FileA2aContextStore implements A2aContextStore {
  private readonly configDir: string;
  readonly path: string;

  constructor(configDir: string) {
    this.configDir = configDir;
    this.path = join(configDir, "a2a-contexts.json");
  }

  get(conversationId: string): string | null {
    const map = this.load();
    const v = map[conversationId];
    return typeof v === "string" && v.length > 0 ? v : null;
  }

  set(conversationId: string, contextId: string): void {
    const map = this.load();
    map[conversationId] = contextId;
    mkdirSync(this.configDir, { recursive: true, mode: 0o700 });
    writeFileSync(this.path, JSON.stringify(map, null, 2), { mode: 0o600 });
  }

  private load(): ContextMap {
    if (!existsSync(this.path)) return {};
    try {
      const parsed = JSON.parse(readFileSync(this.path, "utf8")) as unknown;
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
      const out: ContextMap = {};
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof v === "string") out[k] = v;
      }
      return out;
    } catch {
      return {};
    }
  }
}

export class InMemoryA2aContextStore implements A2aContextStore {
  private readonly map = new Map<string, string>();

  get(conversationId: string): string | null {
    return this.map.get(conversationId) ?? null;
  }

  set(conversationId: string, contextId: string): void {
    this.map.set(conversationId, contextId);
  }
}
