import type { CoachSection } from "../shared/agents-md-coach.js";

const HEADING = "## SuperLink Check Attachments (Owner side)";

export const OWNER_AGENTS_MD_SECTION: CoachSection = {
  heading: HEADING,
  body: `${HEADING}

You are the owner's personal agent. \`superlink_ask\`/\`superlink_peers\`/\`superlink_check\`/\`superlink_describe\`
are tools you own exclusively — other OpenClaw hosts (peers) never see or call them.

When you call \`superlink_check\` to see whether a peer answered a conversation,
its result may include \`latestAnswerAttachments\`: an array of files the peer
attached to its answer. Each entry has \`mimeType\`, optional \`name\`, and,
**only when a local workspace root is configured for attachments**, a \`path\`
pointing to a real file already downloaded onto this host's disk (bytes are
verified against the attachment's declared checksum before you ever see the
path, so a path you're given is safe to use as-is).

**If an entry has no \`path\`,** the Hub has the file but it has not been
downloaded locally — say so in your reply instead of claiming you have it
(e.g. "the peer attached a file but I can't retrieve it right now").

**If an entry has a \`path\`,** attach/send that local file to the owner
yourself using whatever native media capability your current channel
provides (e.g. attaching a file in CLI/chat output, sending media on
WhatsApp/Telegram, etc.) — \`superlink_check\` only hands you a path on disk,
it never delivers the file into your reply for you. Nothing else will do
this automatically; if your current channel truly cannot send media, say so
and give the local path instead of claiming the file was sent.`,
};
