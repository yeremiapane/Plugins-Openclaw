import assert from "node:assert/strict";
import test from "node:test";
import { assertPublicHost, isBlockedAddress, isBlockedHostname, pinningFetch, privateSourcesAllowed, publicHttpsUrlAllowed } from "./netguard.js";

test("addresses on this machine or a private network are blocked, public ones are not", () => {
  for (const h of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "198.18.0.1", "224.0.0.1", "::1", "::", "fe80::1", "febf::1", "fec0::1", "fec1::1", "feff::1", "fd00::1", "fc00::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "::7f00:1", "2002:7f00:1::", "2001:0:1234::", "2001:db8::1", "64:ff9b::7f00:1", "64:ff9b:1::1", "ff02::1", "[::1]"]) {
    assert.equal(isBlockedAddress(h), true, h);
  }
  for (const h of ["8.8.8.8", "93.184.216.34", "172.32.0.1", "2606:4700:4700::1111", "mcp.apify.com"]) assert.equal(isBlockedAddress(h), false, h);
});

test("local names are blocked whatever they resolve to", () => {
  for (const h of ["localhost", "a.localhost", "printer.local", "db.internal", "metadata.google.internal", "intranet", "host.localdomain", "localhost."]) assert.equal(isBlockedHostname(h), true, h);
  for (const h of ["example.com", "mcp.apify.com", "github.com"]) assert.equal(isBlockedHostname(h), false, h);
});

test("publicHttpsUrlAllowed refuses http, credentials, and the numeric spellings of a private address", () => {
  const env = {};
  assert.equal(publicHttpsUrlAllowed("https://example.com/x.tgz", env), true);
  for (const u of ["http://example.com/x", "https://user:pw@example.com/", "https://127.0.0.1/", "https://2130706433/", "https://0x7f.0.0.1/", "https://[::ffff:127.0.0.1]/", "https://localhost:8443/", "https://169.254.169.254/latest", "not a url"]) {
    assert.equal(publicHttpsUrlAllowed(u, env), false, u);
  }
});

test("SUPERLINK_ALLOW_PRIVATE_SOURCES=1 opens private addresses, but never http or credentials", () => {
  const env = { SUPERLINK_ALLOW_PRIVATE_SOURCES: "1" };
  assert.equal(privateSourcesAllowed(env), true);
  assert.equal(publicHttpsUrlAllowed("https://skills.corp.internal/x.tgz", env), true);
  assert.equal(publicHttpsUrlAllowed("http://skills.corp.internal/x.tgz", env), false);
  assert.equal(publicHttpsUrlAllowed("https://u:p@skills.corp.internal/x.tgz", env), false);
});

test("assertPublicHost refuses a public name that resolves to a private address", async () => {
  await assert.rejects(assertPublicHost("evil.example.com", async () => ["93.184.216.34", "10.0.0.5"], {}), /private or local/);
  await assert.rejects(assertPublicHost("evil.example.com", async () => [], {}), /private or local/);
  await assert.rejects(assertPublicHost("nope.example.com", async () => { throw new Error("ENOTFOUND"); }, {}), /could not be resolved/);
  await assertPublicHost("fine.example.com", async () => ["93.184.216.34"], {});
  await assertPublicHost("evil.example.com", async () => ["10.0.0.5"], { SUPERLINK_ALLOW_PRIVATE_SOURCES: "1" });
});

test("pinningFetch refuses a name that is not https or that resolves to anything other than a public address", async () => {
  await assert.rejects(pinningFetch("http://example.com/a", undefined, async () => ["8.8.8.8"]), /not allowed/);
  await assert.rejects(pinningFetch("https://example.com/a", undefined, async () => ["8.8.8.8", "127.0.0.1"]), /private or local/);
  await assert.rejects(pinningFetch("https://example.com/a", undefined, async () => ["localhost"]), /private or local/);
  await assert.rejects(pinningFetch("https://example.com/a", undefined, async () => ["fec1::1"]), /private or local/);
  await assert.rejects(pinningFetch("https://example.com/a", undefined, async () => []), /private or local/);
});
