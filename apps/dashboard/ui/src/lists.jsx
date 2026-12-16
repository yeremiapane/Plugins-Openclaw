import { useEffect, useRef, useState } from 'react'
import { can, fmt } from './api.js'
import { TABS } from './catalog.js'
import { Field, LoadGate, Modal, Pending, Pill, Skeleton, useDash } from './ui.jsx'
import { ColumnPicker, FactList, HELP, HelpTip, ResizableTh, cellText, defaultColWidth, readable, useColumnWidths, useNames } from './widgets.jsx'

export function ListPanel({ tab, onOpen }) {
  const { client, me, showError, showOk } = useDash()
  const names = useNames()
  const spec = TABS[tab]
  const [rows, setRows] = useState([])
  const [cursor, setCursor] = useState('')
  const [filters, setFilters] = useState({})
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [more, setMore] = useState(false)
  const [inviteOpen, setInviteOpen] = useState(false)
  const [hidden, setHidden] = useState({})
  const [picked, setPicked] = useState({})
  const [peerFind, setPeerFind] = useState({ label: '', description: '', name: '', id: '' })
  const [statuses, setStatuses] = useState(tab === 'invites' ? ['pending'] : [])
  const columnsLayout = useColumnWidths('list:' + tab)
  const [inviteRow, setInviteRow] = useState(null)
  const [revokeOpen, setRevokeOpen] = useState(false)
  const [cancelOpen, setCancelOpen] = useState(false)

  function paramsOf(nextFilters, nextCursor) {
    const params = {}
    Object.keys(nextFilters).forEach((key) => {
      if (nextFilters[key]) params[key] = nextFilters[key]
    })
    if (spec.paged) {
      params.limit = '50'
      if (nextCursor) params.cursor = nextCursor
    }
    return params
  }

  function load(nextFilters, nextCursor, append) {
    return client.api('hub/' + spec.path, paramsOf(nextFilters, nextCursor)).then((body) => {
      const incoming = body[spec.key] || []
      setRows((current) => (append ? current.concat(incoming) : incoming))
      setCursor(body.nextCursor || '')
      setLoadError('')
    })
  }

  useEffect(() => {
    let alive = true
    setRows([])
    setCursor('')
    setFilters({})
    setPicked({})
    setHidden({})
    setStatuses(tab === 'invites' ? ['pending'] : [])
    setPeerFind({ label: '', description: '', name: '', id: '' })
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
    setLoading(true)
    load(next, '', false).catch((error) => setLoadError(error.message)).finally(() => setLoading(false))
  }

  function loadMore() {
    setMore(true)
    load(filters, cursor, true).catch((error) => showError(error.message)).finally(() => setMore(false))
  }

  const columns = spec.cols.filter((col) => !hidden[col[0]])
  const shown = rows.filter((row) => {
    if (tab === 'peers' && statuses.length === 0 && row.status === 'revoked') return false
    if (tab === 'invites' && statuses.length > 0 && !statuses.includes(row.state)) return false
    if (tab !== 'peers') return true
    if (statuses.length > 0 && !statuses.includes(row.status)) return false
    if (!includesText(row.label, peerFind.label)) return false
    if (!includesText(row.description, peerFind.description)) return false
    if (!includesText(row.displayName || row.label, peerFind.name)) return false
    if (!includesText(row.id, peerFind.id)) return false
    return true
  })
  const ids = shown.map((row) => row.id).filter(Boolean)
  const selectedIds = ids.filter((id) => picked[id])
  const revocableIds = shown.filter((row) => row.id && picked[row.id] && row.status !== 'revoked').map((row) => row.id)
  const selectable = tab === 'peers' || tab === 'invites'
  const canWrite = me.writes && can(me.role, 'operator')

  function toggleAll(checked) {
    const next = { ...picked }
    ids.forEach((id) => { next[id] = checked })
    setPicked(next)
  }

  return (
    <div className="stack">
      <div className="filter-panel">
        <div className="filter-actions">
          <ColumnPicker columns={spec.cols} hidden={hidden} onToggle={(key) => setHidden((current) => ({ ...current, [key]: !current[key] }))} />
          {canWrite && tab === 'invites' ? <button type="button" className="primary" onClick={() => setInviteOpen(true)}>Create invite</button> : null}
          {canWrite && tab === 'invites' ? <button type="button" className="danger" disabled={selectedIds.length === 0} onClick={() => setCancelOpen(true)}>Cancel selected</button> : null}
          {canWrite && tab === 'peers' ? <button type="button" className="danger" disabled={revocableIds.length === 0} onClick={() => setRevokeOpen(true)}>Revoke selected</button> : null}
          {selectable && selectedIds.length > 0 ? <button type="button" className="ghost" onClick={() => setPicked({})}>Clear selection ({selectedIds.length})</button> : null}
        </div>
        <div className="filter-row">
          {tab === 'peers' ? (
            <>
              <label className="field">
                <span>Label</span>
                <input placeholder="Peer label" aria-label="Filter label" value={peerFind.label} onChange={(event) => setPeerFind((current) => ({ ...current, label: event.target.value }))} />
              </label>
              <label className="field">
                <span>Description</span>
                <input placeholder="Description" aria-label="Filter description" value={peerFind.description} onChange={(event) => setPeerFind((current) => ({ ...current, description: event.target.value }))} />
              </label>
              <label className="field">
                <span>Display name</span>
                <input placeholder="Display name" aria-label="Filter display name" value={peerFind.name} onChange={(event) => setPeerFind((current) => ({ ...current, name: event.target.value }))} />
              </label>
              <label className="field">
                <span>ID</span>
                <input placeholder="Peer ID" aria-label="Filter ID" value={peerFind.id} onChange={(event) => setPeerFind((current) => ({ ...current, id: event.target.value }))} />
              </label>
            </>
          ) : null}
          {tab === 'peers' ? (
            <StatusFilter label="Status" ariaLabel="Peer status" options={['active', 'offline', 'pending_a', 'pending_b', 'revoked', 'rejected']} value={statuses} onChange={setStatuses} />
          ) : null}
          {tab === 'invites' ? (
            <StatusFilter label="Status" ariaLabel="Invite status" options={['pending', 'redeemed', 'expired', 'revoked']} value={statuses} onChange={setStatuses} />
          ) : null}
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
        </div>
      </div>
      {loading ? <Skeleton label="Loading list…" /> : loadError && shown.length === 0 ? (
        <LoadGate error={loadError} onRetry={() => { setLoading(true); load(filters, '', false).catch((error) => setLoadError(error.message)).finally(() => setLoading(false)) }} label="Loading list…" />
      ) : tab === 'pairings' ? (
        <PairingTable rows={shown} onOpen={(row) => onOpen('pairing', row)} />
      ) : (
        <div className="card table-wrap">
          {shown.length === 0 ? <p className="empty">No data.</p> : (
            <table className="grid-table" style={{ width: tableWidth(columnsLayout, columns, selectable, tab === 'invites') }}>
              <thead>
                <tr>
                  {selectable ? <th className="col-check" style={{ width: 44 }}><input type="checkbox" aria-label="Select all rows" checked={ids.length > 0 && selectedIds.length === ids.length} onChange={(event) => toggleAll(event.target.checked)} /></th> : null}
                  {columns.map((col) => (
                    <ResizableTh key={col[0]} label={col[1]} width={columnsLayout.widthOf(col[0], defaultColWidth(col[0], col[1]))} onResize={(px) => columnsLayout.setWidth(col[0], px)} />
                  ))}
                  {tab === 'invites' ? (
                    <ResizableTh label="Actions" width={columnsLayout.widthOf('__action', 110)} onResize={(px) => columnsLayout.setWidth('__action', px)} />
                  ) : null}
                </tr>
              </thead>
              <tbody>
                {shown.map((row) => (
                  <tr key={row.id || row.pairingId} className="click" aria-selected={tab === 'invites' && !!picked[row.id]} onClick={() => {
                    if (tab === 'peers') onOpen('peer', row)
                    if (tab === 'invites') setPicked((current) => ({ ...current, [row.id]: !current[row.id] }))
                  }}>
                    {selectable ? (
                      <td className="col-check" onClick={(event) => event.stopPropagation()}>
                        <input type="checkbox" aria-label={'Select ' + row.id} checked={!!picked[row.id]} onChange={(event) => setPicked((current) => ({ ...current, [row.id]: event.target.checked }))} />
                      </td>
                    ) : null}
                    {columns.map((col) => {
                      const node = cellText(col, row, names)
                      return <td key={col[0]} className={col[0] === 'id' ? 'mono' : undefined} title={cellTitle(node, row[col[0]])}>{node}</td>
                    })}
                    {tab === 'invites' ? (
                      <td onClick={(event) => event.stopPropagation()}>
                        <button type="button" className="ghost" onClick={() => setInviteRow(row)}>Detail</button>
                      </td>
                    ) : null}
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}
      <p className="note">{loading ? '' : shown.length + ' rows' + (cursor ? ' · more pages available' : '')}</p>
      {cursor ? <button type="button" className="ghost" onClick={loadMore} disabled={more}>{more ? 'Loading…' : 'Load more'}</button> : null}
      {inviteOpen ? (
        <InviteModal onClose={() => setInviteOpen(false)} onCreated={(created) => {
          showOk(created && created.token ? 'Invite created. Copy the code before closing the window.' : 'Invite created.')
          if (created && created.row) {
            setStatuses(['pending'])
            setRows((current) => [created.row, ...current.filter((row) => row.id !== created.row.id)])
          }
          setLoading(true)
          load({ ...filters }, '', false).then(() => {
            if (!created || !created.row) return
            setRows((current) => current.some((row) => row.id === created.row.id) ? current : [created.row, ...current])
          }).catch((error) => showError(error.message)).finally(() => setLoading(false))
        }} />
      ) : null}
      {inviteRow ? <InviteDetail row={inviteRow} onClose={() => setInviteRow(null)} /> : null}
      {cancelOpen ? (
        <BulkCancel
          rows={shown.filter((row) => picked[row.id])}
          onClose={() => setCancelOpen(false)}
          onDone={() => {
            setCancelOpen(false)
            setPicked({})
            showOk('Pending invites were cancelled.')
            setLoading(true)
            load(filters, '', false).catch((error) => showError(error.message)).finally(() => setLoading(false))
          }}
        />
      ) : null}
      {revokeOpen ? (
        <BulkRevoke
          ids={revocableIds}
          onClose={() => setRevokeOpen(false)}
          onDone={() => {
            setRevokeOpen(false)
            setPicked({})
            showOk('The selected peers were revoked.')
            setLoading(true)
            load(filters, '', false).catch((error) => showError(error.message)).finally(() => setLoading(false))
          }}
        />
      ) : null}
    </div>
  )
}

const PAIR_COLS = [
  ['peerId', 'Peer'],
  ['state', 'Status'],
  ['pairingId', 'Pairing'],
  ['peerBFingerprint', 'Peer fingerprint'],
  ['expiresAt', 'Valid until'],
  ['__action', 'Actions'],
]

function PairingTable({ rows, onOpen }) {
  const names = useNames()
  const layout = useColumnWidths('list:pairings')
  if (!rows.length) return <p className="empty">No pairings.</p>
  const width = PAIR_COLS.reduce((sum, col) => sum + layout.widthOf(col[0], defaultColWidth(col[0], col[1])), 0)
  return (
    <div className="card table-wrap">
      <table className="grid-table" style={{ width }}>
        <thead>
          <tr>
            {PAIR_COLS.map((col) => (
              <ResizableTh key={col[0]} label={col[1]} width={layout.widthOf(col[0], defaultColWidth(col[0], col[1]))} onResize={(px) => layout.setWidth(col[0], px)} />
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.pairingId}>
              <td title={readable(row, 'peerId', names) || ''}>{readable(row, 'peerId', names) || '—'}</td>
              <td><Pill value={row.state} /></td>
              <td className="mono" title={readable(row, 'pairingId', names)}>{readable(row, 'pairingId', names)}</td>
              <td className="mono" title={row.peerBFingerprint || ''}>{row.peerBFingerprint || '—'}</td>
              <td title={fmt(row.expiresAt) || ''}>{fmt(row.expiresAt) || '—'}</td>
              <td><button type="button" className="primary" onClick={() => onOpen(row)}>Detail</button></td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function StatusFilter({ label, ariaLabel, options, value, onChange }) {
  const [open, setOpen] = useState(false)
  const box = useRef(null)
  useEffect(() => {
    if (!open) return undefined
    const away = (event) => { if (box.current && !box.current.contains(event.target)) setOpen(false) }
    const esc = (event) => { if (event.key === 'Escape') setOpen(false) }
    document.addEventListener('mousedown', away)
    document.addEventListener('keydown', esc)
    return () => { document.removeEventListener('mousedown', away); document.removeEventListener('keydown', esc) }
  }, [open])
  function toggle(option) {
    onChange(value.includes(option) ? value.filter((item) => item !== option) : value.concat(option))
  }
  const summary = value.length === 0 ? 'All' : value.length <= 2 ? value.join(', ') : value.length + ' selected'
  return (
    <div className="field multiselect" ref={box}>
      <span>{label}</span>
      <button type="button" className="msel-btn" aria-haspopup="listbox" aria-expanded={open} aria-label={ariaLabel} onClick={() => setOpen(!open)}>
        <span>{summary}</span><span aria-hidden="true">▾</span>
      </button>
      {open ? (
        <div className="msel-menu" role="listbox" aria-multiselectable="true" aria-label={ariaLabel}>
          <label className="msel-item"><input type="checkbox" checked={value.length === 0} onChange={() => onChange([])} /> All</label>
          {options.map((option) => (
            <label key={option} className="msel-item">
              <input type="checkbox" checked={value.includes(option)} onChange={() => toggle(option)} /> {option}
            </label>
          ))}
        </div>
      ) : null}
    </div>
  )
}

function tableWidth(layout, columns, selectable, action) {
  return (selectable ? 44 : 0)
    + columns.reduce((sum, col) => sum + layout.widthOf(col[0], defaultColWidth(col[0], col[1])), 0)
    + (action ? layout.widthOf('__action', 110) : 0)
}

function cellTitle(node, raw) {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (raw === undefined || raw === null || raw === '') return undefined
  if (typeof raw === 'string' || typeof raw === 'number') return String(raw)
  return undefined
}

function BulkCancel({ rows, onClose, onDone }) {
  const { client, showError } = useDash()
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const pending = rows.filter((row) => row.state === 'pending')

  async function submit(event) {
    event.preventDefault()
    if (!pending.length) {
      showError('Only pending invites can be cancelled.')
      return
    }
    if (!reason.trim()) {
      showError('A cancellation reason is required.')
      return
    }
    setBusy(true)
    try {
      let done = 0
      try {
        for (const row of pending) {
          await client.post('hub/invites/' + encodeURIComponent(row.id) + '/revoke', { reason: reason.trim() })
          done++
        }
      } catch (error) {
        showError('Stopped after ' + done + ' of ' + pending.length + ' invites: ' + error.message)
        if (done > 0) onDone()
        return
      }
      onDone()
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal title="Cancel invites" onClose={onClose} busy={busy}>
      <form className="stack" onSubmit={submit}>
        <p className="note">{pending.length} pending invites will be cancelled. Invites that were already used or have expired are skipped.</p>
        <Field label="Reason">
          <input value={reason} maxLength={64} onChange={(event) => setReason(event.target.value)} required />
        </Field>
        {busy ? <Pending label="Cancelling invites…" /> : null}
        <div className="actions">
          <button type="button" className="ghost" onClick={onClose} disabled={busy}>Cancel</button>
          <button type="submit" className="danger" disabled={busy}>Yes, cancel</button>
        </div>
      </form>
    </Modal>
  )
}

function InviteDetail({ row, onClose }) {
  return (
    <Modal title={'Invites ' + (row.label || row.id)} onClose={onClose}>
      <div className="stack">
        <div className="panel-h">
          <h3>Details</h3>
          <HelpTip label="Invites" text="Peer approval is in the Pairing menu after an invite is used. Pending invites are cancelled from the list." />
        </div>
        <FactList row={row} keys={['id', 'label', 'state', 'scope', 'expiresAt', 'redeemedAt', 'revokedAt', 'createdAt']} />
        <div className="actions"><button type="button" className="primary" onClick={onClose}>Close</button></div>
      </div>
    </Modal>
  )
}

export function BulkRevoke({ ids, onClose, onDone }) {
  const { client, showError } = useDash()
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)

  async function submit(event) {
    event.preventDefault()
    if (!reason.trim()) {
      showError('A revocation reason is required.')
      return
    }
    setBusy(true)
    try {
      let done = 0
      try {
        for (const id of ids) {
          await client.post('hub/peers/' + encodeURIComponent(id) + '/revoke', { reason: reason.trim() })
          done++
        }
      } catch (error) {
        showError('Stopped after ' + done + ' of ' + ids.length + ' peers: ' + error.message)
        if (done > 0) onDone()
        return
      }
      onDone()
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal title="Revoke selected peers" onClose={onClose} busy={busy}>
      <form className="stack" onSubmit={submit}>
        <p className="note">{ids.length} peers will be revoked permanently. They can no longer be used.</p>
        <Field label="Reason">
          <input value={reason} maxLength={64} onChange={(event) => setReason(event.target.value)} required />
        </Field>
        {busy ? <Pending label="Revoking peers…" /> : null}
        <div className="actions">
          <button type="button" className="ghost" onClick={onClose} disabled={busy}>Cancel</button>
          <button type="submit" className="danger" disabled={busy}>Yes, revoke</button>
        </div>
      </form>
    </Modal>
  )
}

function includesText(value, query) {
  const needle = query.trim().toLowerCase()
  if (!needle) return true
  return String(value || '').toLowerCase().includes(needle)
}

function inviteFrom(body, label) {
  const token = body && (body.token || body.inviteToken || body.code || '')
  const id = body && (body.inviteId || body.id || '')
  return {
    token,
    row: id ? {
      id,
      label: (body && body.label) || label,
      state: 'pending',
      scope: (body && body.scope) || '',
      expiresAt: body && body.expiresAt,
      createdAt: new Date().toISOString(),
    } : null,
  }
}

function isHubInviteUrl(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2048 || value.trim() !== value) return false
  if (!value.startsWith('https://') && !value.startsWith('http://')) return false
  if (/[\u0000-\u001f\u007f]/.test(value)) return false
  try {
    const url = new URL(value)
    const loopback = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]'
    return (url.protocol === 'https:' || (url.protocol === 'http:' && loopback))
      && !value.includes('?') && !value.includes('#')
      && url.hostname !== '' && !url.username && !url.password && !url.search && !url.hash
  } catch {
    return false
  }
}

function makeInviteCode(hub, token) {
  if (typeof token !== 'string' || token.length === 0 || token.length > 4096 || /[\u0000-\u001f\u007f]/.test(token)) {
    throw new Error('The Hub returned an invalid invite token.')
  }
  const bytes = new TextEncoder().encode(JSON.stringify({ v: 1, hub, token }))
  let binary = ''
  bytes.forEach((byte) => { binary += String.fromCharCode(byte) })
  const code = 'sl1.' + btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
  if (code.length > 8192) throw new Error('The Hub returned an oversized invite token.')
  return code
}

export function InviteModal({ onClose, onCreated }) {
  const { client, showError, showOk } = useDash()
  const [label, setLabel] = useState('')
  const [busy, setBusy] = useState(false)
  const [hubUrl, setHubUrl] = useState('')
  const [joinCode, setJoinCode] = useState(null)
  const [commands, setCommands] = useState(null)
  const [made, setMade] = useState(null)

  useEffect(() => {
    let alive = true
    client.api('hub/config').then((body) => {
      if (alive && body.edge && body.edge.publicUrl) setHubUrl(body.edge.publicUrl)
    }).catch(() => {})
    return () => { alive = false }
  }, [client])

  async function submit(event) {
    event.preventDefault()
    if (!label.trim()) {
      showError('A label is required.')
      return
    }
    if (!isHubInviteUrl(hubUrl)) {
      showError('Enter a valid Hub URL without credentials, query, or fragment.')
      return
    }
    setBusy(true)
    try {
      const body = await client.post('hub/invites', { label: label.trim() })
      const created = inviteFrom(body, label.trim())
      const code = created.token ? makeInviteCode(hubUrl.trim(), created.token) : ''
      setJoinCode(code)
      setCommands(code ? [
        { label: 'OpenClaw plugin', value: 'openclaw superlink join ' + code },
        { label: 'Standalone peer CLI', value: 'npx --yes --package @openclaw/superlink superlink-peer join ' + code },
      ] : null)
      setMade(created.row)
      onCreated(created)
    } catch (error) {
      showError(error.message)
    } finally {
      setBusy(false)
    }
  }

  async function copy(value, message) {
    try {
      await navigator.clipboard.writeText(value || '')
      showOk(message)
    } catch {
      showError('The browser refused to copy. Select the code in the box and copy it manually.')
    }
  }

  return (
    <Modal title={joinCode === null ? 'Create invite' : 'Invite code'} onClose={onClose} busy={busy}>
      {joinCode === null ? (
        <form className="stack" onSubmit={submit}>
          <Field label="Hub URL">
            <input type="url" value={hubUrl} onChange={(event) => setHubUrl(event.target.value)} placeholder="https://hub.example.com" required />
          </Field>
          <p className="note">Use the public HTTPS Hub URL peers will connect to. It is prefilled from edge configuration when available.</p>
          <Field label="Label">
            <input value={label} maxLength={128} onChange={(event) => setLabel(event.target.value)} required />
          </Field>
          <p className="note">{HELP.label}</p>
          <div className="actions">
            <button type="button" className="ghost" onClick={onClose} disabled={busy}>Cancel</button>
            <button type="submit" className="primary" disabled={busy}>{busy ? 'Creating…' : 'Create'}</button>
          </div>
          {busy ? <Pending label="The Hub is creating the invite…" /> : null}
        </form>
      ) : (
        <div className="stack">
          <p className="lede">{joinCode ? 'This invite code contains a one-time secret. Share it only with the peer owner.' : 'The invite is in the list, but the Hub did not send its code.'}</p>
          {made ? <p className="note">{made.label} · {made.id}</p> : null}
          {joinCode ? <p className="secret">{joinCode}</p> : null}
          {commands ? commands.map((command) => (
            <div className="stack" key={command.label}>
              <Field label={command.label}>
                <input value={command.value} readOnly onFocus={(event) => event.target.select()} />
              </Field>
              <div className="actions">
                <button type="button" className="ghost" onClick={() => copy(command.value, command.label + ' command copied.')}>Copy command</button>
              </div>
            </div>
          )) : null}
          <div className="actions">
            {joinCode ? <button type="button" className="ghost" onClick={() => copy(joinCode, 'Invite code copied.')}>Copy code</button> : null}
            <button type="button" className="primary" onClick={onClose}>Close</button>
          </div>
        </div>
      )}
    </Modal>
  )
}
