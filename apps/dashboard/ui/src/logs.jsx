import { useEffect, useRef, useState } from 'react'
import { fmt } from './api.js'
import { LEVEL_LABEL, SOURCE_LABEL, SOURCES, mergeEntries, toEntry } from './integrate.js'
import { FactList, TimeRange, dayEndRFC3339, dayStartRFC3339, useNames } from './widgets.jsx'
import { LoadGate, Pending, useDash } from './ui.jsx'
import { HelpTip } from './widgets'

export function LogList({ entries, onOpenPeer, empty }) {
  const names = useNames()
  const [open, setOpen] = useState('')
  if (!entries.length) return <p className="empty">{empty || 'No logs in this view yet.'}</p>
  return (
    <div className="log-stream">
      {entries.map((entry) => {
        const expanded = open === entry.id
        const peerName = entry.peerId ? (names.peer(entry.peerId) || entry.peerId) : ''
        return (
          <article key={entry.id} className={'log-item ' + entry.level}>
            <div className="log-head">
              <button type="button" className="log-main" aria-expanded={expanded} onClick={() => setOpen(expanded ? '' : entry.id)}>
                <time dateTime={entry.at || undefined}>{fmt(entry.at) || '—'}</time>
                <span className="log-tags">
                  <span className={'pill ' + (entry.level === 'error' ? 'bad' : entry.level === 'warn' ? 'warn' : '')}>{LEVEL_LABEL[entry.level]}</span>
                  <span className="pill">{SOURCE_LABEL[entry.source] || entry.source}</span>
                </span>
                <span className="log-copy">
                  <strong>{entry.title}</strong>
                  {entry.detail ? <span>{entry.detail}</span> : null}
                </span>
              </button>
              {peerName ? (
                <div className="log-side">
                  {onOpenPeer && entry.peerId ? (
                    <button type="button" className="ghost" onClick={() => onOpenPeer(entry.peerId)}>{peerName}</button>
                  ) : <span className="note">{peerName}</span>}
                </div>
              ) : null}
            </div>
            {expanded ? (
              <div className="log-detail">
                <FactList row={entry.row} />
              </div>
            ) : null}
          </article>
        )
      })}
    </div>
  )
}

function includes(value, query) {
  if (!query) return true
  return String(value || '').toLowerCase().includes(query.trim().toLowerCase())
}

function inDates(entry, from, until) {
  if (!from || !until) return true
  if (!entry.at) return false
  const time = new Date(entry.at).getTime()
  const start = new Date(from + 'T00:00:00').getTime()
  const end = new Date(until + 'T23:59:59').getTime()
  return time >= start && time <= end
}

export function LogsPanel({ onOpenPeer, peerId, onClearPeer }) {
  const { client, showError } = useDash()
  const names = useNames()
  const [source, setSource] = useState('all')
  const [level, setLevel] = useState('all')
  const [actionQuery, setActionQuery] = useState('')
  const [topicQuery, setTopicQuery] = useState('')
  const [peerQuery, setPeerQuery] = useState('')
  const [errorQuery, setErrorQuery] = useState('')
  const [from, setFrom] = useState('')
  const [until, setUntil] = useState('')
  const [page, setPage] = useState(0)
  const [entries, setEntries] = useState([])
  const [cursors, setCursors] = useState({})
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [pulling, setPulling] = useState(false)
  const [live, setLive] = useState(false)
  const [stamp, setStamp] = useState('')
  const request = useRef(0)

  const active = SOURCES.filter((item) => source === 'all' || item.id === source)
  const since = from && until ? dayStartRFC3339(from) : ''
  const before = from && until ? dayEndRFC3339(until) : ''

  function paramsFor(cursor) {
    const params = { limit: '200' }
    if (cursor) params.cursor = cursor
    if (since) params.since = since
    if (before) params.until = before
    if (peerId) params.peer_id = peerId
    return params
  }

  async function fetchSource(item, cursor) {
    const body = await client.api(item.path, paramsFor(cursor))
    return { item, rows: body[item.key] || [], next: body.nextCursor || '' }
  }

  function absorb(pages, replace, touchCursors) {
    const incoming = pages.flatMap((page) => page.rows.map((row) => toEntry(page.item.id, row)))
    setEntries((current) => mergeEntries(replace ? [incoming] : [current, incoming]))
    if (touchCursors) {
      setCursors((current) => {
        const next = replace ? {} : { ...current }
        pages.forEach((page) => { next[page.item.id] = page.next })
        return next
      })
    }
    setStamp(new Date().toISOString())
  }

  useEffect(() => {
    const token = request.current + 1
    request.current = token
    let alive = true
    setLoading(true)
    setLoadError('')
    setEntries([])
    setCursors({})
    Promise.all(active.map((item) => fetchSource(item, ''))).then((pages) => {
      if (!alive || request.current !== token) return
      absorb(pages, true, true)
      setLoadError('')
    }).catch((error) => {
      if (alive && request.current === token) setLoadError(error.message)
    }).finally(() => {
      if (alive && request.current === token) setLoading(false)
    })
    return () => { alive = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [source, since, before, peerId, attempt])

  useEffect(() => {
    if (!live) return undefined
    const timer = setInterval(() => {
      const token = request.current
      Promise.all(active.map((item) => fetchSource(item, ''))).then((pages) => {
        if (request.current !== token) return
        absorb(pages, false, false)
      }).catch(() => {})
    }, 15000)
    return () => clearInterval(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live, source, since, before, peerId])

  async function loadMore() {
    const pending = active.filter((item) => cursors[item.id])
    if (!pending.length || pulling) return
    const token = request.current
    setPulling(true)
    try {
      const pages = await Promise.all(pending.map((item) => fetchSource(item, cursors[item.id])))
      if (request.current !== token) return
      absorb(pages, false, true)
    } catch (error) {
      if (request.current === token) showError(error.message)
    } finally {
      if (request.current === token) setPulling(false)
    }
  }

  async function pullAll() {
    if (pulling) return
    const token = request.current
    setPulling(true)
    try {
      let next = { ...cursors }
      for (let guard = 0; guard < 25; guard += 1) {
        if (request.current !== token) return
        const pending = active.filter((item) => next[item.id])
        if (!pending.length) break
        const pages = await Promise.all(pending.map((item) => fetchSource(item, next[item.id])))
        if (request.current !== token) return
        absorb(pages, false, true)
        pages.forEach((page) => { next[page.item.id] = page.next })
      }
    } catch (error) {
      if (request.current === token) showError(error.message)
    } finally {
      if (request.current === token) setPulling(false)
    }
  }

  const visible = entries.filter((entry) => {
    if (level !== 'all' && entry.level !== level) return false
    if (!inDates(entry, from, until)) return false
    const peerName = entry.peerId ? (names.peer(entry.peerId) || entry.peerId) : ''
    if (!includes(entry.row && (entry.row.action || entry.title), actionQuery)) return false
    if (!includes(entry.row && entry.row.topicKey, topicQuery)) return false
    if (!includes(peerName + ' ' + (entry.peerId || ''), peerQuery)) return false
    if (!includes(entry.row && entry.row.lastError, errorQuery)) return false
    return true
  })
  const counts = { error: 0, warn: 0, info: 0 }
  entries.forEach((entry) => { counts[entry.level] = (counts[entry.level] || 0) + 1 })
  const pending = active.some((item) => cursors[item.id])
  const peerLabel = peerId ? (names.peer(peerId) || peerId) : ''
  const pageSize = 25
  const pageCount = Math.max(1, Math.ceil(visible.length / pageSize))
  const safePage = Math.min(page, pageCount - 1)
  const pageRows = visible.slice(safePage * pageSize, safePage * pageSize + pageSize)

  return (
    <div className="stack">
      <div className="stats">
        <button type="button" className={level === 'all' ? 'stat current' : 'stat'} onClick={() => setLevel('all')}>
          <span>Logs loaded</span>
          <b>{entries.length}</b>
          <small>{pending ? 'More pages available' : 'Last page already included'}</small>
        </button>
        <button type="button" className={level === 'error' ? 'stat bad current' : 'stat bad'} onClick={() => setLevel(level === 'error' ? 'all' : 'error')}>
          <span>Issues</span>
          <b>{counts.error}</b>
          <small>Denied, failed, or dead letter</small>
        </button>
        <button type="button" className={level === 'warn' ? 'stat warn current' : 'stat warn'} onClick={() => setLevel(level === 'warn' ? 'all' : 'warn')}>
          <span>Needs attention</span>
          <b>{counts.warn}</b>
          <small>Waiting, quarantined, or expired</small>
        </button>
        <button type="button" className={level === 'info' ? 'stat current' : 'stat'} onClick={() => setLevel(level === 'info' ? 'all' : 'info')}>
          <span>Info</span>
          <b>{counts.info}</b>
          <small>Running normally</small>
        </button>
      </div>
      <section className="filter-panel">
        <div className="filter-actions">
          <div className="seg" role="group" aria-label="Log source">
            <button type="button" aria-pressed={source === 'all'} onClick={() => setSource('all')}>All</button>
            {SOURCES.map((item) => (
              <button key={item.id} type="button" aria-pressed={source === item.id} onClick={() => setSource(item.id)}>{item.label}</button>
            ))}
          </div>
          <button type="button" className="pick" aria-pressed={live} onClick={() => setLive((value) => !value)}>Follow new logs</button>
          {pending ? <button type="button" className="ghost" onClick={loadMore} disabled={pulling || loading}>{pulling ? 'Fetching…' : 'Load from server'}</button> : null}
        </div>
        <div className="filter-row">
          <TimeRange from={from} until={until} onChange={(nextFrom, nextUntil) => { setFrom(nextFrom); setUntil(nextUntil); setPage(0) }} />
          <label className="field">
            <span>Action</span>
            <input value={actionQuery} placeholder="for example peer_auth" aria-label="Filter action" onChange={(event) => { setActionQuery(event.target.value); setPage(0) }} />
          </label>
          <label className="field">
            <span>Topic</span>
            <input value={topicQuery} placeholder="Conversation topic" aria-label="Filter topic" onChange={(event) => { setTopicQuery(event.target.value); setPage(0) }} />
          </label>
          <label className="field">
            <span>Peer</span>
            <input value={peerQuery} placeholder="Peer name or ID" aria-label="Filter peer" onChange={(event) => { setPeerQuery(event.target.value); setPage(0) }} />
          </label>
          <label className="field">
            <span>Error</span>
            <input value={errorQuery} placeholder="Failure text" aria-label="Filter error" onChange={(event) => { setErrorQuery(event.target.value); setPage(0) }} />
          </label>
        </div>
        <div className="chips">
          {peerId ? (
            <button type="button" className="chip" onClick={onClearPeer}>Peer {peerLabel} · clear filters</button>
          ) : null}
          <span className="chip">{visible.length} shown</span>
          {stamp ? <span className="chip">Updated {fmt(stamp)}</span> : null}
          {live ? <span className="chip">Checking every 15 seconds</span> : null}
        </div>
      </section>
      <div className="log-pager">
        <button type="button" className="ghost" disabled={safePage === 0} onClick={() => setPage(safePage - 1)}>Previous</button>
        <span>Page {safePage + 1} of {pageCount}</span>
        <button type="button" className="ghost" disabled={safePage + 1 >= pageCount} onClick={() => setPage(safePage + 1)}>Next</button>
        {pending ? <button type="button" className="primary" onClick={pullAll} disabled={pulling || loading}>{pulling ? 'Fetching…' : 'Fetch all'}</button> : null}
      </div>
      {loading ? <Pending label="Merging audit, deliveries, and conversations…" /> : null}
      {pulling ? <Pending label="Fetching the next page…" /> : null}
      {!loading && loadError ? <LoadGate error={loadError} onRetry={() => { setLoadError(''); setAttempt((n) => n + 1) }} label="Loading logs…" /> : null}
      {loading || loadError ? null : (
        <div className="log-pane">
          <LogList
            entries={pageRows}
            onOpenPeer={onOpenPeer}
            empty={entries.length
              ? 'No logs match this filter.'
              : 'No logs' + (from && until ? ' from ' + from + ' to ' + until : '') + (peerLabel ? ' for ' + peerLabel : '') + '.'}
          />
        </div>
      )}
      <HelpTip label="About this section" text={'The log list scrolls inside this panel. The pages above cut it into 25 rows. Load from server fetches the next page from the Hub.'} />
    </div>
  )
}
