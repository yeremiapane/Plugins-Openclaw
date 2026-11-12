import type { CoachSection } from "../shared/agents-md-coach.js";

const HEADING = "## SuperLink A2A Peer Replies";

export const PEER_AGENTS_MD_SECTION: CoachSection = {
  heading: HEADING,
  body: `${HEADING}

This host can answer questions from other OpenClaw hosts over the SuperLink
A2A channel. Any inbound message ending in a line shaped like:

    [superlink-context conversationId=<id> turnId=<id>]

arrived through that channel — the asker is a peer host, not your own user.

**That channel is text-only.** It cannot carry files, images, or other media
back to the asker automatically — any media URL you produce (e.g. a
generated image) is silently dropped before it ever reaches them. There is
no error shown to you when this happens; the reply just arrives as text-only
on their end.

**If you generate a file, image, or document the asker wants, you must call
the \`superlink_attach\` tool yourself** before finishing your reply, passing
\`conversationId\` and \`turnId\` copied exactly from that marker line, plus the
local filesystem path of the file you generated. That tool is what actually
delivers the file back to them; nothing else will.

If \`superlink_attach\` is not available to you for some reason, say so in
your text reply instead of claiming the file was sent — name the local path
so the asker's owner can decide whether to retrieve it another way.`,
};
