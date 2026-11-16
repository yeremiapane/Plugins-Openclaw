import type { CoachSection } from "../shared/agents-md-coach.js";

const HEADING = "## SuperLink Ask & Follow-Up (Owner side)";

export const OWNER_ASK_AGENTS_MD_SECTION: CoachSection = {
  heading: HEADING,
  body: `${HEADING}

\`superlink_ask\` sends a question to a peer and **waits for the answer**.
It blocks until the peer responds (typically 10–60 seconds, up to 20 minutes).
The answer text is returned directly in the result — you do NOT need to poll.

**Do not re-call \`superlink_ask\` for the same or a related question while
waiting.** Each call to \`superlink_ask\` opens a brand-new, unrelated
conversation — the peer has no way to know it's the "same" question again.

The correct pattern:
1. Call \`superlink_ask\` once per topic. It returns the answer directly.
2. If \`superlink_ask\` times out (\`timedOut: true\`), tell the user the peer
   is still working. If they ask again later, use \`superlink_check\` with
   the \`conversationId\` to get the latest status — do NOT call
   \`superlink_ask\` again for the same topic.
3. If you need to add detail or ask something further on that same
   conversation, call \`superlink_followup\` with the existing
   \`conversationId\` — never \`superlink_ask\` again for it.
4. \`superlink_check\` is for one-shot status lookups only — never poll it
   in a loop.`,
};
