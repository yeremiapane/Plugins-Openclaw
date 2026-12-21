// Pure helpers for the notification center. The Hub sends every open issue
// plus the ones resolved in the last day; the screen only has to order them.

const RANK = { error: 0, warn: 1 }

/** The machine an issue belongs to. An empty peer id is the admin's own machine. */
export function machineName(issue, names) {
  if (!issue.peerId) return 'Admin machine'
  const label = names && names.peer ? names.peer(issue.peerId) : ''
  return label || issue.peerId
}

/** Open issues first (errors before warnings, newest first), resolved ones last. */
export function sortIssues(issues) {
  return (issues || []).slice().sort((a, b) => {
    const ar = a.resolvedAt ? 1 : 0
    const br = b.resolvedAt ? 1 : 0
    if (ar !== br) return ar - br
    const as = RANK[a.severity] === undefined ? 2 : RANK[a.severity]
    const bs = RANK[b.severity] === undefined ? 2 : RANK[b.severity]
    if (as !== bs) return as - bs
    return String(b.lastSeen || '').localeCompare(String(a.lastSeen || ''))
  })
}

/** The state shown as a pill: resolved, acknowledged, or the severity. */
export function stateOf(issue) {
  if (issue.resolvedAt) return 'resolved'
  if (issue.ackedAt) return 'seen'
  return issue.severity === 'error' ? 'error' : 'warning'
}

export function summarize(body) {
  const unacked = Number(body && body.unacked) || 0
  const open = Number(body && body.open) || 0
  return { unacked, open }
}
