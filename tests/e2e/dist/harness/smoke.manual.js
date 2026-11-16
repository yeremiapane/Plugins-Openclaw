// Manual smoke check for the harness core; not a test file (no .test.ts
// suffix, so `node --test` won't pick it up). Run with:
//   npx tsc && node dist/harness/smoke.manual.js
import { setupTestEnv } from "./env.js";
async function main() {
    const env = await setupTestEnv();
    try {
        console.log("hub up at", env.hub.baseUrl);
        const { peer, peerId } = await env.enrollPeer("smoke-peer");
        console.log("peer enrolled:", peerId);
        const opened = await env.conversations.initiate({ peerId, question: "what is 2+2?" });
        console.log("conversation opened:", opened);
        const question = await peer.waitForKind("QUESTION", 5000);
        console.log("peer received QUESTION:", question);
        peer.sendAnswer(opened.conversationId, opened.turnId, "2 + 2 = 4.");
        const messages = await env.commands.listMessages(opened.conversationId);
        for (let i = 0; i < 20 && !messages.messages.some((m) => m.kind === "ANSWER"); i++) {
            await new Promise((r) => setTimeout(r, 200));
        }
        const finalMessages = await env.commands.listMessages(opened.conversationId);
        console.log("messages:", JSON.stringify(finalMessages, null, 2));
        const answer = finalMessages.messages.find((m) => m.kind === "ANSWER");
        if (answer === undefined || answer.text !== "2 + 2 = 4.") {
            throw new Error("smoke check FAILED: answer not recorded as expected");
        }
        console.log("SMOKE CHECK PASSED");
    }
    finally {
        await env.teardown();
    }
}
main().catch((err) => {
    console.error("SMOKE CHECK FAILED:", err);
    process.exitCode = 1;
});
//# sourceMappingURL=smoke.manual.js.map