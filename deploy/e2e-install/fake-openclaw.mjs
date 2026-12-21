// Stand-in for a local OpenClaw A2A endpoint on 127.0.0.1:18789. It accepts only the bearer that the fake `openclaw config set`
// stored, re-read on every request, and counts authorized / rejected calls so the test can prove SuperLink used the generated token.
import http from "node:http";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";

const dir = process.env.FAKE_OPENCLAW_DIR || "/tmp/fake-openclaw";
mkdirSync(dir, { recursive: true });
const wanted = () => (existsSync(`${dir}/token`) ? readFileSync(`${dir}/token`, "utf8") : "");
const json = (res, code, body) => {
  const p = JSON.stringify(body);
  res.writeHead(code, { "content-type": "application/json", "content-length": Buffer.byteLength(p) });
  res.end(p);
};
http.createServer((req, res) => {
  const path = (req.url || "/").split("?")[0];
  const bearer = wanted();
  if (bearer === "" || req.headers.authorization !== `Bearer ${bearer}`) {
    appendFileSync(`${dir}/rejected.log`, `${path} auth=${req.headers.authorization ? "wrong" : "none"}\n`);
    return json(res, 401, { error: "unauthorized" });
  }
  appendFileSync(`${dir}/authorized.log`, `${req.method} ${path}\n`);
  if (req.method === "GET" && path === "/.well-known/agent-card.json") {
    return json(res, 200, { name: "E2E Agent", description: "Fake agent for the installer test. Not a model.", skills: [{ name: "e2e", description: "test" }] });
  }
  if (req.method === "POST" && path === "/a2a/v1") {
    // Just enough of A2A to answer a question: SendMessage returns a finished task that echoes what it was asked.
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      let rpc = {};
      try { rpc = JSON.parse(raw); } catch { /* answered below */ }
      const text = rpc?.params?.message?.parts?.[0]?.text ?? "";
      appendFileSync(`${dir}/asked.log`, `${text.replace(/\n/g, " ").slice(0, 800)}\n`);
      json(res, 200, { jsonrpc: "2.0", id: rpc.id ?? null, result: { task: { id: "task-1", contextId: "ctx-1", status: { state: "TASK_STATE_COMPLETED" }, artifacts: [{ parts: [{ text: `echo: ${text}` }] }] } } });
    });
    return;
  }
  json(res, 404, { error: "not found" });
}).listen(18789, "127.0.0.1", () => process.stdout.write("fake openclaw agent on 127.0.0.1:18789\n"));
