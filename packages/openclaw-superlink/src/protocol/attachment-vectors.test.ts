// Shared Go/TS fixtures pin attachment field names and validation boundaries.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { validateEnvelope } from "./envelope.js";
import { parseAttachmentRefs } from "./attachment.js";

const VECTORS_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
  "..",
  "packages",
  "protocol",
  "testdata",
  "attachment-vectors",
);

interface AttachmentVectorFixture {
  name: string;
  description: string;
  kind: string;
  payload: Record<string, unknown>;
  shouldDecode: boolean;
  expectedAttachmentCount: number;
  tsAttachmentsShouldParse: boolean;
  note?: string;
}

function loadFixtures(): AttachmentVectorFixture[] {
  const files = readdirSync(VECTORS_DIR).filter((f) => f.endsWith(".json"));
  assert.ok(files.length > 0, "expected at least one attachment-vectors fixture");
  return files.map((f) => JSON.parse(readFileSync(join(VECTORS_DIR, f), "utf8")) as AttachmentVectorFixture);
}

const fixtures = loadFixtures();

test("contract: validateEnvelope accepts every fixture's payload (schemaless by design)", () => {
  for (const fx of fixtures) {
    const envelope = {
      version: 1,
      messageId: "m-" + fx.name,
      type: fx.kind,
      conversationId: "c-1",
      timestamp: "2026-11-07T00:00:00Z",
      payload: fx.payload,
    };
    const r = validateEnvelope(envelope);
    assert.equal(r.ok, true, `${fx.name}: ${fx.description}`);
  }
});

test("contract: parseAttachmentRefs matches each fixture's tsAttachmentsShouldParse/expectedAttachmentCount", () => {
  for (const fx of fixtures) {
    const raw = (fx.payload as Record<string, unknown>)["attachments"];
    if (fx.tsAttachmentsShouldParse) {
      const refs = parseAttachmentRefs(raw);
      const rawLength = Array.isArray(raw) ? raw.length : 0;
      assert.equal(refs.length, rawLength, `${fx.name}: ${fx.description}`);
      if (fx.shouldDecode) {
        assert.equal(refs.length, fx.expectedAttachmentCount, `${fx.name}: ${fx.description}`);
      }
    } else {
      assert.throws(() => parseAttachmentRefs(raw), `${fx.name}: ${fx.description}`);
    }
  }
});

test("contract: fixtures exercise at least one real divergence-detecting case", () => {
  const positive = fixtures.filter((fx) => fx.tsAttachmentsShouldParse && fx.expectedAttachmentCount > 0);
  assert.ok(positive.length > 0, "expected at least one fixture with a real parsed attachment");
});
