import assert from "node:assert/strict";
import test from "node:test";
import { loginAddressText, safeBrowserUrl } from "./safe-url.js";

test("only https, and http on this machine, become links", () => {
  assert.equal(safeBrowserUrl("https://accounts.example/login"), "https://accounts.example/login");
  assert.equal(safeBrowserUrl("http://127.0.0.1:1455/callback?code=1"), "http://127.0.0.1:1455/callback?code=1");
  assert.equal(safeBrowserUrl("http://[::1]/cb"), "http://[::1]/cb");
  for (const raw of ["javascript:alert(1)", "data:text/html,hi", "http://evil.example/phish", "https://user:pw@accounts.example/", "file:///etc/passwd", ""]) {
    assert.equal(safeBrowserUrl(raw), null, raw);
  }
  assert.equal(loginAddressText("http://evil.example/phish"), "http://evil.example/phish");
  assert.equal(loginAddressText("java\nscript:alert(1)"), "");
});
