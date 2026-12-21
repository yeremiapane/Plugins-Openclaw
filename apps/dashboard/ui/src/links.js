// Peer links: the admin decides which two peers may talk through the Hub and
// who may start. Pure helpers so the wording is tested without a browser.

export const DIRECTIONS = [
  ['a_to_b', 'only the first may start'],
  ['b_to_a', 'only the second may start'],
  ['both', 'either may start'],
]

// Describe a stored link (peerA < peerB in canonical order) with peer names.
export function describeLink(link, nameOf) {
  const a = nameOf(link.peerA) || link.peerA
  const b = nameOf(link.peerB) || link.peerB
  if (link.direction === 'a_to_b') return { a, b, arrow: '→', text: a + ' may start a conversation with ' + b }
  if (link.direction === 'b_to_a') return { a, b, arrow: '←', text: b + ' may start a conversation with ' + a }
  return { a, b, arrow: '↔', text: a + ' and ' + b + ' may each start a conversation' }
}

// Peers that can still be linked: active ones, including one that is offline right now (a link is only a rule; the
// peer can come back later).
export function linkablePeers(peers) {
  return (peers || []).filter((p) => p.status === 'active' || p.status === 'offline')
}

// How one stored link is drawn between two peer nodes on the map. The arrow points at the peer that may be asked;
// "both" has arrowheads on each end. `off` is true when either peer is not connected right now.
export function mapLink(link, online) {
  const both = link.direction === 'both'
  const reverse = link.direction === 'b_to_a'
  const source = reverse ? link.peerB : link.peerA
  const target = reverse ? link.peerA : link.peerB
  const off = !online(link.peerA) || !online(link.peerB)
  const text = both ? 'either may start' : 'may start'
  const pairs = ((link.policy || {}).agentRules || []).length
  const only = pairs ? ' · ' + pairs + (pairs === 1 ? ' agent pair' : ' agent pairs') : ''
  return { id: link.id, source, target, both, off, label: (both ? '↔ ' : '→ ') + text + only + (off ? ' · offline' : '') }
}

// Why a form cannot be sent yet, or '' when it can.
export function linkFormProblem(a, b, direction) {
  if (!a || !b) return 'Choose two peers.'
  if (a === b) return 'Choose two different peers.'
  if (!DIRECTIONS.some(([key]) => key === direction)) return 'Choose who may start.'
  return ''
}

// --- agent rules: which agent of one peer may ask which agent of the other ---

// The agents a peer reported, as { id, label } choices for a select. The directory is the body of hub/agents.
export function agentChoices(directory, peerId) {
  const list = ((directory && directory.peers) || {})[peerId] || []
  return list.map((a) => ({ id: a.id, label: a.name && a.name !== a.id ? a.name + ' (' + a.id + ')' : a.id }))
}

// A new rule for a link: the peer that may start asks, any agent to any agent. The admin narrows it from there.
export function newAgentRule(link) {
  return { peer: link.direction === 'b_to_a' ? link.peerB : link.peerA, from: '*', to: '*' }
}

// One rule as a sentence, using peer names.
export function describeRule(rule, link, nameOf) {
  const other = rule.peer === link.peerA ? link.peerB : link.peerA
  const who = (peer, agent) => (agent === '*' ? 'any agent' : 'agent ' + agent) + ' of ' + (nameOf(peer) || peer)
  return who(rule.peer, rule.from) + ' may ask ' + who(other, rule.to)
}

// Why the rules cannot be saved yet, or ''.
export function rulesProblem(rules, link) {
  for (const r of rules || []) {
    if (r.peer !== link.peerA && r.peer !== link.peerB) return 'A rule names a peer that is not on this link.'
    if (!r.from || !r.to) return 'Choose an agent (or any agent) on both sides of every rule.'
  }
  return ''
}

// Rules whose peer may not start on this link are saved but never used; the dialog warns about them.
export function unusedRules(rules, link) {
  const mayStart = (peer) => link.direction === 'both' || (link.direction === 'a_to_b' && peer === link.peerA) || (link.direction === 'b_to_a' && peer === link.peerB)
  return (rules || []).filter((r) => !mayStart(r.peer))
}
