import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { can, fmt } from './api.js'
import { Pill, Skeleton, useDash } from './ui.jsx'
import { FactList, useNames } from './widgets.jsx'
import { HelpTip } from './widgets'

const SENDER = { owner: 'Owner', peer: 'Peer', hub: 'Hub' }
const PAGE = 10
const MAX_SEEK_PAGES = 10

// PeerThread shows every conversation with one peer as a single chat. Message
// text is fetched only for admins (each conversation read is audited); other
// roles see the same thread with the text hidden. Peer info, deliveries, audit
// and per-conversation metadata sit in a side panel that starts closed.
export function PeerThread({ peerId, focusId }) {
  const { client, me } = useDash()
  const names = useNames()
  const canChat = can(me.role, 'admin')
  const [convs, setConvs] = useState([])
  const [details, setDetails] = useState({})
  const [cursor, setCursor] = useState('')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [panel, setPanel] = useState('')
  const [selected, setSelected] = useState({})
  const [copied, setCopied] = useState('')
  const [infoConv, setInfoConv] = useState('')
  const [side, setSide] = useState({})
  const focusRef = useRef(null)
  const scrolled = useRef(false)

  const loadDetail = useCallback((conv) => {
    const base = 'hub/conversations/' + encodeURIComponent(conv.id)
    return client.api(canChat ? base + '/content' : base).then((body) => {
      setDetails((current) => ({ ...current, [conv.id]: body }))
    }).catch((err) => {
      setDetails((current) => ({ ...current, [conv.id]: { error: err.message } }))
    })
  }, [client, canChat])

  const loadPage = useCallback(async (from) => {
    setLoading(true)
    setError('')
    try {
      let next = from
      let found = !focusId || !!from
      let pages = 0
      const fresh = []
      do {
        const params = { peer_id: peerId, limit: String(PAGE) }
        if (next) params.cursor = next
        const body = await client.api('hub/conversations', params)
        const batch = body.conversations || []
        fresh.push(...batch)
        next = body.nextCursor || ''
        if (focusId && batch.some((item) => item.id === focusId)) found = true
        pages += 1
      } while (!found && next && pages < MAX_SEEK_PAGES)
      setConvs((current) => {
        const seen = new Set(current.map((item) => item.id))
        return current.concat(fresh.filter((item) => !seen.has(item.id)))
      })
      setCursor(next)
      await Promise.all(fresh.map(loadDetail))
    } catch (err) {
      setError(err.message)
    } finally {
      setLoading(false)
    }
  }, [client, peerId, focusId, loadDetail])

  useEffect(() => {
    scrolled.current = false
    setConvs([])
    setDetails({})
    setSide({})
    setPanel('')
    setSelected({})
    setInfoConv('')
    loadPage('')
  }, [peerId]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!loading && focusRef.current && !scrolled.current) {
      scrolled.current = true
      focusRef.current.scrollIntoView({ block: 'start' })
    }
  }, [loading, convs])

  function ensureSide(key) {
    if (side[key] || key === 'meta' || key === 'info') return
    const request = pagedList(client, key === 'deliveries' ? 'hub/deliveries' : 'hub/audit-events', key === 'deliveries' ? 'deliveries' : 'events', peerId)
    setSide((current) => ({ ...current, [key]: current[key] || undefined }))
    request.then((value) => setSide((current) => ({ ...current, [key]: value })))
      .catch((err) => setSide((current) => ({ ...current, [key]: { error: err.message } })))
  }

  function openPanel(name) {
    const next = panel === name ? '' : name
    setPanel(next)
    if (next) ensureSide(next)
    if (next && groups.length) { ensureSide('deliveries'); ensureSide('audit') }
  }

  function toggleMessage(id) {
    setSelected((current) => {
      const copy = { ...current }
      if (copy[id]) delete copy[id]
      else copy[id] = true
      return copy
    })
    setInfoConv('')
    ensureSide('deliveries')
    ensureSide('audit')
    if (!panel) setPanel('info')
  }

  const ordered = useMemo(() => convs.slice().sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt))), [convs])
  const deliveryOf = useMemo(() => {
    const map = {}
    ;(Array.isArray(side.deliveries) ? side.deliveries : []).forEach((item) => { map[item.messageId] = item })
    return map
  }, [side.deliveries])
  const peerName = names.peer(peerId) || peerId
  const groups = useMemo(() => {
    const audit = Array.isArray(side.audit) ? side.audit : []
    const out = []
    ordered.forEach((conv) => {
      const detail = details[conv.id] || {}
      const all = detail.messages || []
      const picked = all.filter((message) => selected[message.id])
      if (!picked.length && infoConv !== conv.id) return
      const ids = new Set([conv.id])
      all.forEach((message) => {
        ids.add(message.id)
        if (deliveryOf[message.id]) ids.add(deliveryOf[message.id].id)
      })
      const idList = Array.from(ids)
      out.push({
        conversation: conv,
        turns: detail.turns || [],
        truncated: !!detail.truncated,
        deliveries: all.map((message) => deliveryOf[message.id]).filter(Boolean),
        audit: audit.filter((item) => {
          if (item.targetId && ids.has(item.targetId)) return true
          const meta = item.metadata ? JSON.stringify(item.metadata) : ''
          return idList.some((id) => meta.includes(id))
        }),
        messages: picked.map((message) => {
          const delivery = deliveryOf[message.id] || null
          return {
            message: canChat ? message : { ...message, text: undefined, attachmentRefs: undefined },
            delivery,
            audit: relatedAudit(audit, message.id, delivery),
          }
        }),
      })
    })
    return out
  }, [ordered, details, selected, infoConv, deliveryOf, side.audit, canChat])
  const chosen = Object.keys(selected).length

  function flash(label) {
    setCopied(label)
    setTimeout(() => setCopied(''), 1800)
  }
  function copyJSON() {
    const text = JSON.stringify({ peer: peerId, conversations: groups }, null, 2)
    if (navigator.clipboard) navigator.clipboard.writeText(text).then(() => flash('Copied'), () => flash('Copy failed'))
  }
  function downloadJSON() {
    const blob = new Blob([JSON.stringify({ peer: peerId, conversations: groups }, null, 2)], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = 'messages-' + peerId + '.json'
    link.click()
    URL.revokeObjectURL(url)
  }
  function openInfo(id) {
    setInfoConv(id)
    setSelected({})
    ensureSide('deliveries')
    ensureSide('audit')
    setPanel((current) => current || 'info')
  }
  function selectAllIn(conv) {
    const detail = details[conv.id]
    setSelected((current) => {
      const copy = { ...current }
      ;((detail && detail.messages) || []).forEach((message) => { copy[message.id] = true })
      return copy
    })
    setInfoConv('')
    ensureSide('deliveries')
    ensureSide('audit')
    if (!panel) setPanel('info')
  }

  return (
    <div className="thread">
      <header className="thread-h">
        <div>
          <strong>{peerName}</strong>
          <span className="note"> · {ordered.length} conversations loaded{chosen ? ' · ' + chosen + ' messages selected' : ''}</span>
        </div>
        <div className="tabs" role="toolbar" aria-label="Additional information">
          {[['info', 'Info'], ['deliveries', 'Deliveries'], ['audit', 'Audit'], ['meta', 'Metadata']].map(([key, label]) => (
            <button key={key} type="button" className={panel === key ? 'tab on' : 'tab'} aria-pressed={panel === key} onClick={() => openPanel(key)}>{label}</button>
          ))}
        </div>
      </header>
      {!canChat ? <HelpTip label="Access" text="Conversation content is visible to admins only; your role sees the outline only." /> : null}
      <div className="thread-body">
        <div className="chat" role="log" aria-label="Conversation with peer">
          {cursor ? <button type="button" className="ghost" disabled={loading} onClick={() => loadPage(cursor)}>Load older conversations</button> : null}
          {error ? <p className="note">{error}</p> : null}
          {loading && ordered.length === 0 ? <Skeleton rows={5} cols={1} /> : null}
          {!loading && !error && ordered.length === 0 ? <p className="empty">No conversations with this peer yet.</p> : null}
          {ordered.map((conv) => (
            <Fragment key={conv.id}>
              <div className={conv.id === focusId ? 'sep focus' : 'sep'} ref={conv.id === focusId ? focusRef : null}>
                <span>{conv.topicKey || 'Conversation'}</span>
                <Pill value={conv.status} />
                <span>{fmt(conv.createdAt)}</span>
                <button type="button" className="ghost small" onClick={() => openInfo(conv.id)}>Full info</button>
                <button type="button" className="ghost small" onClick={() => selectAllIn(conv)}>Select all messages</button>
              </div>
              <Bubbles
                detail={details[conv.id]}
                canChat={canChat}
                selected={selected}
                onToggle={toggleMessage}
              />
            </Fragment>
          ))}
        </div>
        {panel ? (
          <aside className="thread-side" aria-label={panel}>
            <div className="tabs">
              <button type="button" className="tab" onClick={copyJSON} disabled={!groups.length}>Copy JSON</button>
              <button type="button" className="tab" onClick={downloadJSON} disabled={!groups.length}>Download JSON</button>
              <button type="button" className="tab" onClick={() => { setSelected({}); setInfoConv('') }} disabled={!groups.length}>Clear</button>
              {copied ? <span className="note">{copied}</span> : null}
            </div>
            {!canChat ? <HelpTip label="More information" text={<>The export does not include message content for your role.</>} /> : null}
            <ScopePane tab={panel} groups={groups} loading={!side.deliveries || !side.audit} onRemove={toggleMessage} />
          </aside>
        ) : null}
      </div>
    </div>
  )
}

function Bubbles({ detail, canChat, selected, onToggle }) {
  if (!detail) return <Skeleton rows={2} cols={1} />
  if (detail.error) return <p className="note">{detail.error}</p>
  const messages = detail.messages || []
  if (messages.length === 0) return <p className="note">No messages yet.</p>
  return (
    <>
      {messages.map((message) => {
        const on = !!selected[message.id]
        return (
          <div
            key={message.id}
            className={'bubble ' + message.from + (on ? ' picked' : '')}
            onClick={(event) => {
              // A drag to select text must not toggle the message.
              if (event.target.closest('input, a')) return
              const picked = window.getSelection && window.getSelection().toString()
              if (picked) return
              onToggle(message.id)
            }}
          >
            <div className="bubble-h">
              <label className="bubble-pick">
                <input type="checkbox" checked={on} onChange={() => onToggle(message.id)} aria-label="Select this message" />
                <strong>{SENDER[message.from] || message.from}</strong>
              </label>
              <span>{message.kind} · {fmt(message.createdAt)}</span>
            </div>
            {canChat && message.text ? <p className="bubble-t">{message.text}</p> : null}
            {!canChat ? <p className="bubble-t muted">Content hidden · {message.sizeBytes} B</p> : null}
            {(message.attachmentRefs || []).map((ref, index) => (
              <p className="note" key={index}>Attachments: {ref.name || ref.id}{ref.mimeType ? ' (' + ref.mimeType + ')' : ''}</p>
            ))}
          </div>
        )
      })}
    </>
  )
}

// ScopePane shows one tab of information for exactly what is selected: the
// chosen messages, or one whole conversation when no message is chosen.
function ScopePane({ tab, groups, loading, onRemove }) {
  if (groups.length === 0) return <HelpTip label="About this section" text={'Select one or more messages (click the bubble or its checkbox), or press "Full info" on a conversation. This panel only shows data for what is selected.'} />
  return (
    <div className="stack">
      {tab !== 'info' && tab !== 'meta' && loading ? <p className="note">Loading deliveries and audit…</p> : null}
      {groups.map((group) => (
        <section key={group.conversation.id} className="card msg-card stack">
          <header className="msg-card-h">
            <strong>{group.conversation.topicKey || 'Conversation'}</strong>
            <Pill value={group.conversation.status} />
          </header>
          {group.messages.length === 0 ? <ConversationScope tab={tab} group={group} /> : group.messages.map((rec) => (
            <MessageScope key={rec.message.id} tab={tab} rec={rec} group={group} onRemove={onRemove} />
          ))}
        </section>
      ))}
    </div>
  )
}

function Rows({ items, empty, render }) {
  if (!items.length) return <p className="note">{empty}</p>
  return <div className="mini-list">{items.map((item) => <Fragment key={item.id}>{render(item)}</Fragment>)}</div>
}

const deliveryRow = (item) => (
  <div className="mini-row"><span className="mono">{item.id}</span><Pill value={item.state} /><span>tries {item.attemptCount}{item.lastError ? ' · ' + item.lastError : ''}</span></div>
)
const auditRow = (item) => (
  <div className="mini-row"><span>{item.action}</span><Pill value={item.decision} /><span>{fmt(item.happenedAt)}</span></div>
)

function ConversationScope({ tab, group }) {
  const conv = group.conversation
  if (tab === 'info') return <FactList row={conv} keys={['id', 'peerId', 'remoteContextId', 'createdAt', 'lastActivityAt', 'expiresAt']} />
  if (tab === 'deliveries') return <Rows items={group.deliveries} empty="No deliveries for this conversation." render={deliveryRow} />
  if (tab === 'audit') return <Rows items={group.audit} empty="No related audit records." render={auditRow} />
  return (
    <div className="stack">
      <Rows items={group.turns} empty="No turns yet." render={(turn) => (
        <div className="mini-row"><span className="mono">{turn.id}</span><Pill value={turn.status} /><span>{turn.initiatedByOwner ? 'owner' : 'peer'} · {fmt(turn.createdAt)}</span></div>
      )} />
      {group.truncated ? <p className="note">Only the last 500 messages of this conversation.</p> : null}
      <details><summary>Raw data</summary><pre className="raw">{JSON.stringify({ conversation: conv, turns: group.turns }, null, 2)}</pre></details>
    </div>
  )
}

function MessageScope({ tab, rec, group, onRemove }) {
  const message = rec.message
  const turn = group.turns.find((item) => item.id === message.turnId)
  return (
    <section className="card msg-card">
      <header className="msg-card-h">
        <strong>{SENDER[message.from] || message.from} · {message.kind}</strong>
        <button type="button" className="icon" aria-label="Clear selection" onClick={() => onRemove(message.id)}>×</button>
      </header>
      {tab === 'info' ? (
        <dl className="bubble-d">
          <dt>ID</dt><dd className="mono">{message.id}</dd>
          <dt>Time</dt><dd>{fmt(message.createdAt)}</dd>
          <dt>Sender</dt><dd>{SENDER[message.from] || message.from}</dd>
          <dt>Type</dt><dd>{message.kind}</dd>
          <dt>Size</dt><dd>{message.sizeBytes} B · {message.attachments} attachments</dd>
          <dt>Conversation</dt><dd className="mono">{group.conversation.id}</dd>
        </dl>
      ) : null}
      {tab === 'deliveries' ? (rec.delivery ? deliveryRow(rec.delivery) : <p className="note">No deliveries for this message.</p>) : null}
      {tab === 'audit' ? <Rows items={rec.audit} empty="No audit records related to this message." render={auditRow} /> : null}
      {tab === 'meta' ? (
        <div className="stack">
          <dl className="bubble-d">
            <dt>Turn</dt><dd className="mono">{message.turnId}</dd>
            <dt>Turn status</dt><dd>{turn ? turn.status + ' · ' + (turn.initiatedByOwner ? 'owner' : 'peer') : 'unknown'}</dd>
          </dl>
          <details><summary>Raw data</summary><pre className="raw">{JSON.stringify({ message, delivery: rec.delivery, audit: rec.audit, turn }, null, 2)}</pre></details>
        </div>
      ) : null}
    </section>
  )
}

function relatedAudit(audit, messageId, delivery) {
  return audit.filter((item) => {
    if (item.targetId && (item.targetId === messageId || (delivery && item.targetId === delivery.id))) return true
    const meta = item.metadata ? JSON.stringify(item.metadata) : ''
    return meta.includes(messageId)
  })
}

// pagedList reads up to 200 rows for one peer, following cursors.
async function pagedList(client, path, key, peerId) {
  let cursor = ''
  let out = []
  for (let page = 0; page < 4; page += 1) {
    const params = { peer_id: peerId, limit: '50' }
    if (cursor) params.cursor = cursor
    const body = await client.api(path, params)
    out = out.concat(body[key] || [])
    cursor = body.nextCursor || ''
    if (!cursor) break
  }
  return out
}
