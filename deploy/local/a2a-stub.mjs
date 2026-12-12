// Local stand-in for an agent card and a completed A2A task.
// It lets superlink-peer run report a name. It is not a model.
import http from "node:http";

const bearer = process.env.OPENCLAW_SUPERLINK_A2A_BEARER || "";
const name = process.env.AGENT_CARD_NAME || "Agent";
const host = "127.0.0.1";
const port = 9900;

const card = {
  name,
  description: "Stub kartu agen untuk uji pairing SuperLink. Ini bukan model sungguhan.",
  skills: [{ name: "catatan-uji", description: "Skill contoh pada container uji." }],
};

function json(res, code, body) {
  const payload = JSON.stringify(body);
  res.writeHead(code, { "content-type": "application/json", "content-length": Buffer.byteLength(payload) });
  res.end(payload);
}

const server = http.createServer((req, res) => {
  const path = (req.url || "/").split("?")[0];
  if (req.method === "GET" && path === "/healthz") {
    json(res, 200, { ok: true });
    return;
  }
  if (bearer === "" || req.headers.authorization !== `Bearer ${bearer}`) {
    json(res, 401, { error: "unauthorized" });
    return;
  }
  if (req.method === "GET" && path === "/.well-known/agent-card.json") {
    json(res, 200, card);
    return;
  }
  if (req.method === "POST" && path === "/a2a/v1") {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > 1_000_000) {
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      let id = "stub";
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (parsed && (typeof parsed.id === "string" || typeof parsed.id === "number")) id = parsed.id;
      } catch {
        // A bad body still gets a completed stub task so the caller does not hang.
      }
      json(res, 200, {
        jsonrpc: "2.0",
        id,
        result: {
          task: {
            id: "stub-task",
            contextId: "stub-context",
            status: { state: "TASK_STATE_COMPLETED" },
            artifacts: [{
              artifactId: "stub-artifact",
              parts: [{ text: "Ini jawaban stub lokal. Bukan model Hermes atau OpenClaw yang sungguhan." }],
            }],
          },
        },
      });
    });
    return;
  }
  json(res, 404, { error: "not found" });
});

server.listen(port, host, () => {
  process.stdout.write(`a2a stub listening on ${host}:${port} name=${name}\n`);
});
