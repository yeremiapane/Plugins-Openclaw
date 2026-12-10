import { test } from "node:test";
import assert from "node:assert/strict";
import { extractAgentId, extractCronJobId, isTrustedCronSessionKey, resolveTrustedCronJobIds } from "./trusted-cron.js";

const REAL_CRON_SESSION_KEY =
  "agent:superuser:cron:abcccdf3-d7e8-49bb-a1a2-cf732987cc3b:run:7ff539cb-bd2a-46c3-9499-fd368dfb677e";

test("extractCronJobId parses the confirmed cron sessionKey shape", () => {
  assert.equal(extractCronJobId(REAL_CRON_SESSION_KEY), "abcccdf3-d7e8-49bb-a1a2-cf732987cc3b");
});

test("extractCronJobId returns undefined for an interactive (non-cron) sessionKey", () => {
  assert.equal(extractCronJobId("agent:superuser:session:abc123"), undefined);
});

test("extractCronJobId returns undefined for undefined/empty input", () => {
  assert.equal(extractCronJobId(undefined), undefined);
  assert.equal(extractCronJobId(""), undefined);
});

test("isTrustedCronSessionKey is false when no job ids are configured, even for a well-formed cron key", () => {
  assert.equal(isTrustedCronSessionKey(REAL_CRON_SESSION_KEY, new Set()), false);
});

test("isTrustedCronSessionKey is true only for an exact, allowlisted job id", () => {
  const trusted = new Set(["abcccdf3-d7e8-49bb-a1a2-cf732987cc3b"]);
  assert.equal(isTrustedCronSessionKey(REAL_CRON_SESSION_KEY, trusted), true);
});

test("isTrustedCronSessionKey is false for a different job id, even with the same cron shape", () => {
  const trusted = new Set(["some-other-job-id"]);
  assert.equal(isTrustedCronSessionKey(REAL_CRON_SESSION_KEY, trusted), false);
});

test("isTrustedCronSessionKey is false for a non-cron sessionKey regardless of allowlist", () => {
  const trusted = new Set(["abcccdf3-d7e8-49bb-a1a2-cf732987cc3b"]);
  assert.equal(isTrustedCronSessionKey("agent:superuser:session:abc123", trusted), false);
});

test("isTrustedCronSessionKey never matches a prefix or substring of an allowlisted id", () => {
  const trusted = new Set(["abcccdf3-d7e8-49bb-a1a2-cf732987cc3b"]);
  const spoofed = "agent:superuser:cron:abcccdf3-d7e8-49bb-a1a2-cf732987cc3b-evil:run:x";
  assert.equal(isTrustedCronSessionKey(spoofed, trusted), false);
});

test("resolveTrustedCronJobIds parses a comma-separated env var, trimming whitespace and empties", () => {
  const ids = resolveTrustedCronJobIds({ SUPERLINK_TRUSTED_CRON_JOB_IDS: " job-a ,job-b,,job-c " });
  assert.deepEqual([...ids].sort(), ["job-a", "job-b", "job-c"]);
});

test("resolveTrustedCronJobIds returns an empty set when unset or blank", () => {
  assert.equal(resolveTrustedCronJobIds({}).size, 0);
  assert.equal(resolveTrustedCronJobIds({ SUPERLINK_TRUSTED_CRON_JOB_IDS: "   " }).size, 0);
});

test("extractAgentId reads the agent from a session key, lower-cased", () => {
  assert.equal(extractAgentId("agent:Mira:cron:j1:run:r1"), "mira");
  assert.equal(extractAgentId("agent:main:chat:abc"), "main");
  assert.equal(extractAgentId(undefined), undefined);
  assert.equal(extractAgentId("cron:j1"), undefined);
});
