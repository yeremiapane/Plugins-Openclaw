import { test } from "node:test";
import assert from "node:assert/strict";
import { parseAttachmentRefs, MAX_INLINE_ATTACHMENT_BYTES, type AttachmentRef } from "./attachment.js";

const SHA256 = "922ed3d92805c7433c71f5a286f25f9d2b8d92bf4b5105d09633759e012275bf";

function refByID(overrides: Partial<AttachmentRef> = {}): Record<string, unknown> {
  return { id: "att_1", mimeType: "image/png", sizeBytes: 10, sha256: SHA256, ...overrides };
}

test("accepts absent attachments as an empty array", () => {
  assert.deepEqual(parseAttachmentRefs(undefined), []);
  assert.deepEqual(parseAttachmentRefs(null), []);
});

test("rejects a non-array value", () => {
  assert.throws(() => parseAttachmentRefs({ not: "an array" }));
  assert.throws(() => parseAttachmentRefs("nope"));
});

test("accepts a valid by-reference attachment", () => {
  const refs = parseAttachmentRefs([refByID()]);
  assert.equal(refs.length, 1);
  assert.equal(refs[0]?.id, "att_1");
  assert.equal(refs[0]?.data, undefined);
});

test("accepts a valid inline attachment", () => {
  const data = Buffer.from("hello").toString("base64");
  const refs = parseAttachmentRefs([{ mimeType: "text/plain", sizeBytes: 5, sha256: SHA256, data }]);
  assert.equal(refs.length, 1);
  assert.equal(refs[0]?.data, data);
  assert.equal(refs[0]?.id, undefined);
});

test("rejects missing mimeType", () => {
  assert.throws(() => parseAttachmentRefs([refByID({ mimeType: "" })]));
});

test("rejects negative sizeBytes", () => {
  assert.throws(() => parseAttachmentRefs([refByID({ sizeBytes: -1 })]));
});

test("rejects a malformed sha256", () => {
  assert.throws(() => parseAttachmentRefs([refByID({ sha256: "nope" })]));
});

test("rejects neither id nor data", () => {
  const ref = refByID();
  delete ref["id"];
  assert.throws(() => parseAttachmentRefs([ref]));
});

test("rejects both id and data set", () => {
  const data = Buffer.from("hello").toString("base64");
  assert.throws(() => parseAttachmentRefs([refByID({ data })]));
});

test("rejects invalid base64 data", () => {
  const ref = refByID();
  delete ref["id"];
  ref["data"] = "not-base64!!";
  assert.throws(() => parseAttachmentRefs([ref]));
});

test("rejects inline data exceeding MAX_INLINE_ATTACHMENT_BYTES", () => {
  const data = Buffer.alloc(MAX_INLINE_ATTACHMENT_BYTES + 1).toString("base64");
  const ref = refByID({ sizeBytes: MAX_INLINE_ATTACHMENT_BYTES + 1 });
  delete ref["id"];
  ref["data"] = data;
  assert.throws(() => parseAttachmentRefs([ref]));
});

test("a single malformed entry rejects the whole array", () => {
  const good = refByID();
  const bad = refByID({ id: "att_2", sha256: "nope" });
  assert.throws(() => parseAttachmentRefs([good, bad]));
});
