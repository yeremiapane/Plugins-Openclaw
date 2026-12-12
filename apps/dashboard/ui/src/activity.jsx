import { Fragment, useEffect, useState } from 'react'
import { fmt } from './api.js'
import { TABS } from './catalog.js'
import { LoadGate, Modal, Pending, Pill, Skeleton, useDash } from './ui.jsx'
import { PeerThread } from './conversation.jsx'
import { ColumnPicker, FactList, ResizableTh, TimeRange, cellText, dayEndRFC3339, dayStartRFC3339, defaultColWidth, readable, useColumnWidths, useNames } from './widgets.jsx'

const GROUPS = {
  conversations: [['peerId', 'Peer'], ['topicKey', 'Topik'], ['status', 'Status']],
  deliveries: [['targetPeerId', 'Peer'], ['state', 'Status']],
  audit: [['action', 'Aksi'], ['actorId', 'Aktor'], ['decision', 'Keputusan']],
}

const SUMMARY = {
  conversations: [['topicKey', 'Topik'], ['peerId', 'Peer'], ['status', 'Status', 'pill'], ['lastActivityAt', 'Aktivitas']],
  deliveries: [['id', 'ID'], ['targetPeerId', 'Peer'], ['state', 'Status', 'pill'], ['attemptCount', 'Coba'], ['lastError', 'Error']],
  audit: [['happenedAt', 'Waktu'], ['action', 'Aksi'], ['actorId', 'Aktor'], ['decision', 'Keputusan', 'pill']],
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
      else showError('ID itu tidak ada pada halaman yang berhasil diambil.')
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
    const key = row[groupBy] === undefined || row[groupBy] === null || row[groupBy] === '' ? '(kosong)' : String(row[groupBy])
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(row)
  })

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
            <div className="seg" role="group" aria-label="Cara melihat">
              <button type="button" aria-pressed={mode === 'list'} onClick={() => setMode('list')}>Daftar</button>
              <button type="button" aria-pressed={mode === 'group'} onClick={() => setMode('group')}>Kelompok</button>
            </div>
            <ColumnPicker columns={SUMMARY[tab]} hidden={hidden} onToggle={(key) => setHidden((current) => ({ ...current, [key]: !current[key] }))} />
          </div>
          <div className="filter-row">
            {mode === 'group' ? (
              <label className="field">
                <span>Kelompok</span>
                <select aria-label="Kelompokkan menurut" value={groupBy} onChange={(event) => setGroupBy(event.target.value)}>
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
                    {filter[2].map((option) => <option key={option || 'any'} value={option}>{option || 'Semua'}</option>)}
                  </select>
                ) : (
                  <input placeholder={filter[1]} aria-label={filter[1]} onBlur={(event) => applyFilter(filter[0], event.target.value)} />
                )}
              </label>
            ))}
            <form className="field" onSubmit={findId}>
              <span>Cari ID</span>
              <span className="find-line">
                <input value={query} placeholder="ID catatan" aria-label="Cari menurut ID" onChange={(event) => setQuery(event.target.value)} />
                <button type="submit" className="primary" disabled={seeking}>Cari</button>
              </span>
            </form>
          </div>
        </div>
        <div className="chips">
          {Object.keys(counts).map((key) => <span className="chip" key={key}>{key} · {counts[key]}</span>)}
          <span className="chip">{rows.length} dimuat{cursor ? ' · ada lagi' : ''}</span>
        </div>
        {seeking ? <Pending label="Mencari ID di halaman berikutnya…" /> : null}
        {loading ? <Skeleton label="Memuat aktivitas…" /> : loadError && rows.length === 0 ? (
          <LoadGate error={loadError} onRetry={() => { setLoading(true); load(filters, '', false).catch((error) => setLoadError(error.message)).finally(() => setLoading(false)) }} label="Memuat aktivitas…" />
        ) : rows.length === 0 ? (
          <div className="empty-block">
            <p className="empty">{from && until ? 'Tidak ada catatan pada rentang tanggal ini.' : emptyCopy(tab)}</p>
            {from && until ? <button type="button" className="ghost" onClick={() => applyTime('', '')}>Tampilkan semua tanggal</button> : null}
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
          }}>{more ? 'Memuat…' : 'Muat lagi'}</button>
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
  if (tab === 'conversations') return 'Belum ada percakapan. Catatan muncul setelah pemilik memulai permintaan ke peer.'
  if (tab === 'deliveries') return 'Belum ada pengiriman.'
  return 'Belum ada audit.'
}

function RecordTable({ rows, columns, selected, onSelect, layout }) {
  const names = useNames()
  if (!rows.length) return <p className="empty">Tidak ada data pada tampilan ini.</p>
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
      {row.peerId && onOpenPeer ? <button type="button" className="ghost" onClick={() => onOpenPeer(row.peerId)}>Buka peer</button> : null}
      {row.targetPeerId && onOpenPeer ? <button type="button" className="ghost" onClick={() => onOpenPeer(row.targetPeerId)}>Buka peer tujuan</button> : null}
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

  if (!peer) return <p className="note">Catatan ini tidak punya peer, jadi pengiriman dan audit tidak bisa digabung otomatis.</p>
  if (error) return <p className="note">{error}</p>
  if (!pack) return <Skeleton rows={4} cols={2} />
  return (
    <div className="stack">
      <h3>Percakapan peer yang sama</h3>
      <Mini rows={pack.conversations} empty="Tidak ada percakapan lain." render={(item) => (
        <button type="button" className={item.id === row.id ? 'mini-row current' : 'mini-row'} onClick={() => onSelect && onSelect(item)} disabled={!onSelect}>
          <span>{readable(item, 'id')}</span>
          <Pill value={item.status} />
        </button>
      )} />
      <h3>Pengiriman ke peer itu</h3>
      <Mini rows={pack.deliveries} empty="Tidak ada pengiriman." render={(item) => (
        <div className="mini-row">
          <span className="mono">{item.id}</span>
          <Pill value={item.state} />
          <span>{item.lastError || fmt(item.createdAt)}</span>
        </div>
      )} />
      <h3>Audit yang melibatkan peer itu</h3>
      <Mini rows={pack.audit} empty="Tidak ada audit." render={(item) => (
        <div className="mini-row">
          <span>{item.action}</span>
          <Pill value={item.decision} />
          <span>{fmt(item.happenedAt)}</span>
        </div>
      )} />
      {pack.more ? <p className="note">Yang tampil 30 catatan terbaru untuk peer ini.</p> : null}
    </div>
  )
}

function Mini({ rows, empty, render }) {
  if (!rows.length) return <p className="note">{empty}</p>
  return <div className="mini-list">{rows.map((row) => <Fragment key={row.id}>{render(row)}</Fragment>)}</div>
}
