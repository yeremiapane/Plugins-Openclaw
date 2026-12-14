// Turns peer, conversation, delivery, and audit rows into one timeline.

export const SOURCES = [
  { id: 'audit', path: 'hub/audit-events', key: 'events', label: 'Audit' },
  { id: 'delivery', path: 'hub/deliveries', key: 'deliveries', label: 'Deliveries' },
  { id: 'conversation', path: 'hub/conversations', key: 'conversations', label: 'Conversations' },
]

export const SOURCE_LABEL = Object.fromEntries(SOURCES.map((source) => [source.id, source.label]))

export const LEVEL_LABEL = {
  error: 'Issues',
  warn: 'Attention',
  info: 'Info',
}

export function whenOf(row) {
  const value = row && (row.happenedAt || row.lastActivityAt || row.createdAt || '')
  return typeof value === 'string' ? value : ''
}

export function peerRef(row) {
  if (!row) return ''
  if (row.peerId) return String(row.peerId)
  if (row.targetPeerId) return String(row.targetPeerId)
  const target = row.targetId ? String(row.targetId) : ''
  if (target.startsWith('peer_')) return target
  const actor = row.actorId ? String(row.actorId) : ''
  if (actor.startsWith('peer_')) return actor
  return ''
}

export function levelOf(source, row) {
  if (source === 'audit') return /deny|reject/i.test(row.decision || '') ? 'error' : 'info'
  if (source === 'delivery') {
    if (row.lastError || /failed|dead_letter/i.test(row.state || '')) return 'error'
    if (row.quarantined || /pending|in_flight/i.test(row.state || '')) return 'warn'
    return 'info'
  }
  if (/expired/i.test(row.status || '')) return 'warn'
  return 'info'
}

function describe(source, row) {
  if (source === 'audit') {
    return {
      title: row.action || 'Audit',
      detail: [row.decision, row.actorId].filter(Boolean).join(' · '),
    }
  }
  if (source === 'delivery') {
    const tries = row.attemptCount == null ? '' : String(row.attemptCount) + ' attempts'
    return {
      title: 'Deliveries' + (row.state || ''),
      detail: row.lastError || tries || row.id || '',
    }
  }
  return {
    title: row.topicKey || 'Conversations',
    detail: row.status || '',
  }
}

export function toEntry(source, row) {
  const text = describe(source, row)
  const id = row.id || (source + ':' + (whenOf(row) || text.title))
  return {
    id: source + ':' + id,
    source,
    at: whenOf(row),
    level: levelOf(source, row),
    title: text.title,
    detail: text.detail,
    peerId: peerRef(row),
    row,
  }
}

export function mergeEntries(lists) {
  const seen = new Set()
  const out = []
  lists.flat().forEach((item) => {
    if (!item || seen.has(item.id)) return
    seen.add(item.id)
    out.push(item)
  })
  out.sort((a, b) => {
    if (a.at === b.at) return 0
    if (!a.at) return 1
    if (!b.at) return -1
    return a.at < b.at ? 1 : -1
  })
  return out
}

export function tally(rows, pick) {
  const counts = {}
  rows.forEach((row) => {
    const key = pick(row)
    const name = key === undefined || key === null || key === '' ? '—' : String(key)
    counts[name] = (counts[name] || 0) + 1
  })
  return counts
}

export async function loadOne(client, path, key, pages) {
  try {
    const result = await pullPages(client, path, key, {}, pages)
    return { ...result, error: '' }
  } catch (error) {
    return { rows: [], more: false, error: error.message || 'Failed to load' }
  }
}

export async function pullPages(client, path, key, params, maxPages) {
  const rows = []
  const seen = new Set()
  let cursor = ''
  const pages = Math.max(1, maxPages)
  for (let page = 0; page < pages; page += 1) {
    const query = { limit: '200', ...params }
    if (cursor) query.cursor = cursor
    const body = await client.api(path, query)
    rows.push(...(body[key] || []))
    const next = body.nextCursor || ''
    if (!next || seen.has(next)) return { rows, more: false }
    seen.add(next)
    cursor = next
  }
  return { rows, more: true }
}
