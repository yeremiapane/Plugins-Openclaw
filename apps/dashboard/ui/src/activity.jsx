import { Fragment, useEffect, useState } from 'react'
import { fmt } from './api.js'
import { TABS } from './catalog.js'
import { LoadGate, Modal, Pending, Pill, Skeleton, useDash } from './ui.jsx'
import { PeerThread } from './conversation.jsx'
import { ColumnPicker, FactList, ResizableTh, TimeRange, cellText, dayEndRFC3339, dayStartRFC3339, defaultColWidth, readable, useColumnWidths, useNames } from './widgets.jsx'
import { HelpTip } from './widgets'
import { EXPORT_LIMIT, auditToCsv, auditToJson } from './governance.js'

const GROUPS = {
  conversations: [['peerId', 'Peer'], ['topicKey', 'Topic'], ['status', 'Status']],
  deliveries: [['targetPeerId', 'Peer'], ['state', 'Status']],
  audit: [['action', 'Action'], ['actorId', 'Actor'], ['decision', 'Decision']],
}

const SUMMARY = {
  conversations: [['topicKey', 'Topic'], ['peerId', 'Peer'], ['status', 'Status', 'pill'], ['lastActivityAt', 'Activity']],
  deliveries: [['id', 'ID'], ['targetPeerId', 'Peer'], ['state', 'Status', 'pill'], ['attemptCount', 'Tries'], ['lastError', 'Error']],
  audit: [['happenedAt', 'Time'], ['action', 'Action'], ['actorId', 'Actor'], ['decision', 'Decision', 'pill']],
}

export function ActivityPanel({ tab, onOpenPeer }) {
  const { client, showError } = useDash()
  const spec = TABS[tab]
  const [rows, setRows] = useState([])
  const [cursor, setCursor] = useState('')
  const [filters, setFilters] = useState({})
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [more, setMore] = useState(false)
  const [mode, setMode] = useState('list')
  const [groupBy, setGroupBy] = useState(GROUPS[tab][0][0])
  const [openGroups, setOpenGroups] = useState({})
  const [selected, setSelected] = useState(null)
  const [query, setQuery] = useState('')
  const [seeking, setSeeking] = useState(false)
  const [from, setFrom] = useState('')
  const [until, setUntil] = useState('')
  const [hidden, setHidden] = useState({})
  const [exporting, setExporting] = useState(false)
  const layout = useColumnWidths('activity:' + tab)

  function paramsOf(nextFilters, nextCursor) {
    const params = {}
    Object.keys(nextFilters).forEach((key) => {
      if (nextFilters[key]) params[key] = nextFilters[key]
    })
    params.limit = '50'
    if (nextCursor) params.cursor = nextCursor
    if (nextFilters.since) params.since = nextFilters.since
    if (nextFilters.until) params.until = nextFilters.until
    return params
  }

  function load(nextFilters, nextCursor, append) {
    return client.api('hub/' + spec.path, paramsOf(nextFilters, nextCursor)).then((body) => {
      const incoming = body[spec.key] || []
      setRows((current) => (append ? current.concat(incoming) : incoming))
      setCursor(body.nextCursor || '')
      setLoadError('')
      return { incoming, next: body.nextCursor || '' }
    })
  }

  useEffect(() => {
    let alive = true
    setRows([])
    setCursor('')
    setFilters({})
    setSelected(null)
    setMode('list')
    setGroupBy(GROUPS[tab][0][0])
    setFrom('')
    setUntil('')
    setHidden({})
    setLoading(true)
    setLoadError('')
    load({}, '', false).catch((error) => {
      if (alive) setLoadError(error.message)
    }).finally(() => {
      if (alive) setLoading(false)
    })
    return () => { alive = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab])

  function applyFilter(key, value) {
    const next = { ...filters, [key]: value.trim() }
    setFilters(next)
    setSelected(null)
    setLoading(true)
    load(next, '', false).catch((error) => setLoadError(error.message)).finally(() => setLoading(false))
  }

  async function findId(event) {
    event.preventDefault()
    const id = query.trim()
    if (!id) return
    const have = rows.find((row) => String(row.id) === id)
    if (have) {
      setSelected(have)
      return
    }
    setSeeking(true)
    let next = cursor
    let guard = 0
    let found = null
    try {
      while (next && guard < 8 && !found) {
        guard += 1
        const page = await load(filters, next, true)
        found = page.incoming.find((row) => String(row.id) === id) || null
        next = page.next
      }
      if (found) setSelected(found)
      else showError('That ID is not on the pages that were loaded.')
    } catch (error) {
      showError(error.message)
    } finally {
      setSeeking(false)
    }
  }

  const counts = {}
  rows.forEach((row) => {
    const key = String(row.status || row.state || row.decision || '—')
    counts[key] = (counts[key] || 0) + 1
  })
  const groups = new Map()
  rows.forEach((row) => {
    const key = row[groupBy] === undefined || row[groupBy] === null || row[groupBy] === '' ? '(empty)' : String(row[groupBy])
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(row)
  })

  // Export pages through the same filters as the list. The Hub masks the rows
  // when masking is on, so an export never holds more than the screen shows.
  async function exportAudit(kind) {
    setExporting(true)
    try {
      let all = []
      let next = ''
      do {
        const params = paramsOf(filters, next)
        params.limit = '200'
        const body = await client.api('hub/' + spec.path, params)
        all = all.concat(body[spec.key] || [])
        next = body.nextCursor || ''
      } while (next && all.length < EXPORT_LIMIT)
      const truncated = !!next
      const text = kind === 'csv' ? auditToCsv(all) : auditToJson(all)
      const type = kind === 'csv' ? 'text/csv' : 'application/json'
      const url = URL.createObjectURL(new Blob([text], { type: type + ';charset=utf-8' }))
      const link = document.createElement('a')
      link.href = url
      link.download = 'audit-' + new Date().toISOString().slice(0, 10) + '.' + kind
      document.body.appendChild(link)
      link.click()
      link.remove()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
      if (truncated) showError('Exported the newest ' + all.length + ' records. Narrow the filters to export the rest.')
    } catch (error) {
      showError(error.message)
    } finally {
      setExporting(false)
    }
  }

  function applyTime(nextFrom, nextUntil) {
    const next = {
      ...filters,
      since: nextFrom && nextUntil ? dayStartRFC3339(nextFrom) : '',
      until: nextFrom && nextUntil ? dayEndRFC3339(nextUntil) : '',
    }
    setFilters(next)
    setFrom(nextFrom)
    setUntil(nextUntil)
    setSelected(null)
    setLoading(true)
    load(next, '', false).catch((error) => setLoadError(error.message)).finally(() => setLoading(false))
  }

  const columns = SUMMARY[tab].filter((col) => !hidden[col[0]])

  return (
    <div className="stack">
      <section className="stack">
        <div className="filter-panel">
          <div className="filter-actions">
            <div className="seg" role="group" aria-label="View as">
              <button type="button" aria-pressed={mode === 'list'} onClick={() => setMode('list')}>List</button>
              <button type="button" aria-pressed={mode === 'group'} onClick={() => setMode('group')}>Grouped</button>
            </div>
            {tab === 'audit' ? (
              <span className="seg" role="group" aria-label="Export the filtered records">
                <button type="button" disabled={exporting} onClick={() => exportAudit('csv')}>{exporting ? 'Exporting…' : 'Export CSV'}</button>
                <button type="button" disabled={exporting} onClick={() => exportAudit('json')}>Export JSON</button>
              </span>
            ) : null}
            <ColumnPicker columns={SUMMARY[tab]} hidden={hidden} onToggle={(key) => setHidden((current) => ({ ...current, [key]: !current[key] }))} />
          </div>
          <div className="filter-row">
            {mode === 'group' ? (
              <label className="field">
                <span>Grouped</span>
                <select aria-label="Group by" value={groupBy} onChange={(event) => setGroupBy(event.target.value)}>
                  {GROUPS[tab].map((item) => <option key={item[0]} value={item[0]}>{item[1]}</option>)}
                </select>
              </label>
            ) : null}
            <TimeRange from={from} until={until} onChange={applyTime} />
            {(spec.filters || []).map((filter) => (
              <label className="field" key={filter[0]}>
                <span>{filter[1]}</span>
                {Array.isArray(filter[2]) ? (
                  <select aria-label={filter[1]} defaultValue="" onChange={(event) => applyFilter(filter[0], event.target.value)}>
                    {filter[2].map((option) => <option key={option || 'any'} value={option}>{option || 'All'}</option>)}
                  </select>
                ) : (
                  <input placeholder={filter[1]} aria-label={filter[1]} onBlur={(event) => applyFilter(filter[0], event.target.value)} />
                )}
              </label>
            ))}
            <form className="field" onSubmit={findId}>
              <span>Search ID</span>
              <span className="find-line">
                <input value={query} placeholder="Record ID" aria-label="Search by ID" onChange={(event) => setQuery(event.target.value)} />
                <button type="submit" className="primary" disabled={seeking}>Search</button>
              </span>
            </form>
          </div>
        </div>
        <div className="chips">
          {Object.keys(counts).map((key) => <span className="chip" key={key}>{key} · {counts[key]}</span>)}
          <span className="chip">{rows.length} loaded{cursor ? ' · more available' : ''}</span>
        </div>
        {seeking ? <Pending label="Looking for the ID on the next pages…" /> : null}
        {loading ? <Skeleton label="Loading activity…" /> : loadError && rows.length === 0 ? (
          <LoadGate error={loadError} onRetry={() => { setLoading(true); load(filters, '', false).catch((error) => setLoadError(error.message)).finally(() => setLoading(false)) }} label="Loading activity…" />
        ) : rows.length === 0 ? (
          <div className="empty-block">
            <p className="empty">{from && until ? 'No records in this date range.' : emptyCopy(tab)}</p>
            {from && until ? <button type="button" className="ghost" onClick={() => applyTime('', '')}>Show all dates</button> : null}
          </div>
        ) : mode === 'list' ? (
          <RecordTable rows={rows} columns={columns} selected={selected} onSelect={setSelected} layout={layout} />
        ) : (
          <div className="stack">
            {[...groups.entries()].map(([name, items]) => (
              <section className="group" key={name}>
                <button type="button" aria-expanded={!!openGroups[name]} onClick={() => setOpenGroups((current) => ({ ...current, [name]: !current[name] }))}>
                  <strong>{name}</strong>
                  <span>{items.length}</span>
                </button>
                {openGroups[name] ? <RecordTable rows={items} columns={columns} selected={selected} onSelect={setSelected} layout={layout} /> : null}
              </section>
            ))}
          </div>
        )}
        {cursor ? (
          <button type="button" className="ghost" disabled={more} onClick={() => {
            setMore(true)
            load(filters, cursor, true).catch((error) => showError(error.message)).finally(() => setMore(false))
          }}>{more ? 'Loading…' : 'Load more'}</button>
        ) : null}
      </section>
      {selected ? (
        <Modal title={readable(selected, 'id') || selected.action || selected.id} onClose={() => setSelected(null)} wide>
          <RecordBody tab={tab} row={selected} onOpenPeer={onOpenPeer} onSelect={setSelected} />
        </Modal>
      ) : null}
    </div>
  )
}

function emptyCopy(tab) {
  if (tab === 'conversations') return 'No conversations yet. Records appear after the owner starts a request to a peer.'
  if (tab === 'deliveries') return 'No deliveries yet.'
  return 'No audit records yet.'
}

function RecordTable({ rows, columns, selected, onSelect, layout }) {
  const names = useNames()
  if (!rows.length) return <p className="empty">No data in this view.</p>
  const width = columns.reduce((sum, col) => sum + layout.widthOf(col[0], defaultColWidth(col[0], col[1])), 0)
  return (
    <div className="card table-wrap">
      <table className="grid-table" style={{ width }}>
        <thead>
          <tr>
            {columns.map((col) => (
              <ResizableTh key={col[0]} label={col[1]} width={layout.widthOf(col[0], defaultColWidth(col[0], col[1]))} onResize={(px) => layout.setWidth(col[0], px)} />
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.id} className="click" aria-selected={selected && selected.id === row.id} onClick={() => onSelect(row)}>
              {columns.map((col) => {
                const node = cellText(col, row, names)
                const title = typeof node === 'string' || typeof node === 'number' ? String(node) : (row[col[0]] == null ? undefined : String(row[col[0]]))
                return <td key={col[0]} className={col[0] === 'id' ? 'mono' : undefined} title={title}>{node}</td>
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function RecordBody({ tab, row, onOpenPeer, onSelect }) {
  if (tab === 'conversations' && row.peerId) return <PeerThread peerId={row.peerId} focusId={row.id} />
  return (
    <div className="stack">
      <FactList row={row} />
      {row.peerId && onOpenPeer ? <button type="button" className="ghost" onClick={() => onOpenPeer(row.peerId)}>Open peer</button> : null}
      {row.targetPeerId && onOpenPeer ? <button type="button" className="ghost" onClick={() => onOpenPeer(row.targetPeerId)}>Open target peer</button> : null}
      <Related row={row} onSelect={tab === 'conversations' ? onSelect : null} />
    </div>
  )
}

function Related({ row, onSelect }) {
  const peer = row.peerId || row.targetPeerId || ''
  const { client } = useDash()
  const [pack, setPack] = useState(null)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!peer) {
      setPack(null)
      return undefined
    }
    let alive = true
    setPack(null)
    setError('')
    Promise.all([
      client.api('hub/conversations', { peer_id: peer, limit: '30' }),
      client.api('hub/deliveries', { peer_id: peer, limit: '30' }),
      client.api('hub/audit-events', { peer_id: peer, limit: '30' }),
    ]).then(([conversations, deliveries, audit]) => {
      if (!alive) return
      setPack({
        conversations: conversations.conversations || [],
        deliveries: deliveries.deliveries || [],
        audit: audit.events || [],
        more: !!(conversations.nextCursor || deliveries.nextCursor || audit.nextCursor),
      })
    }).catch((err) => {
      if (alive) setError(err.message)
    })
    return () => { alive = false }
  }, [client, peer])

  if (!peer) return <HelpTip label="About this section" text={'This record has no peer, so deliveries and audit cannot be matched automatically.'} />
  if (error) return <p className="note">{error}</p>
  if (!pack) return <Skeleton rows={4} cols={2} />
  return (
    <div className="stack">
      <h3>Conversations of the same peer</h3>
      <Mini rows={pack.conversations} empty="No other conversations." render={(item) => (
        <button type="button" className={item.id === row.id ? 'mini-row current' : 'mini-row'} onClick={() => onSelect && onSelect(item)} disabled={!onSelect}>
          <span>{readable(item, 'id')}</span>
          <Pill value={item.status} />
        </button>
      )} />
      <h3>Deliveries to that peer</h3>
      <Mini rows={pack.deliveries} empty="No deliveries." render={(item) => (
        <div className="mini-row">
          <span className="mono">{item.id}</span>
          <Pill value={item.state} />
          <span>{item.lastError || fmt(item.createdAt)}</span>
        </div>
      )} />
      <h3>Audit involving that peer</h3>
      <Mini rows={pack.audit} empty="No audit records." render={(item) => (
        <div className="mini-row">
          <span>{item.action}</span>
          <Pill value={item.decision} />
          <span>{fmt(item.happenedAt)}</span>
        </div>
      )} />
      {pack.more ? <p className="note">Showing the latest 30 records for this peer.</p> : null}
    </div>
  )
}

function Mini({ rows, empty, render }) {
  if (!rows.length) return <p className="note">{empty}</p>
  return <div className="mini-list">{rows.map((row) => <Fragment key={row.id}>{render(row)}</Fragment>)}</div>
}
