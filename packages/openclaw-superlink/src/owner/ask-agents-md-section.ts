import type { CoachSection } from "../shared/agents-md-coach.js";

const HEADING = "## SuperLink Ask & Follow-Up (Owner side)";

export const OWNER_ASK_AGENTS_MD_SECTION: CoachSection = {
  heading: HEADING,
  body: `${HEADING}

\`superlink_ask\` does NOT wait for the peer's answer. It triggers real
inference on a remote OpenClaw host, which can legitimately take minutes —
the tool call itself returns almost immediately with just a
\`conversationId\`, before any answer exists.

**Do not re-call \`superlink_ask\` for the same or a related question while
waiting.** Each call to \`superlink_ask\` opens a brand-new, unrelated
conversation — the peer has no way to know it's the "same" question again,
and firing several at once can trip the peer's own rate limits, making a
slow-but-live peer look broken when it was simply still thinking.

The correct pattern:
1. Call \`superlink_ask\` once per topic. Keep the \`conversationId\` it returns.
2. Call \`superlink_check\` with that \`conversationId\` to poll for the
   answer. If \`stillWaiting\` is true, wait (e.g. tell the owner you're
   still waiting, or check again shortly) — do not re-ask.
3. If you need to add detail, narrow scope, or ask something further on that
   same conversation, call \`superlink_followup\` with the existing
   \`conversationId\` — never \`superlink_ask\` again for it.`,
};
