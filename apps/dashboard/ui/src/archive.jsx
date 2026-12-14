import { useEffect, useState } from 'react'
import { can, fmt } from './api.js'
import { Field, LoadGate, Modal, Pending, Pill, Skeleton, useDash } from './ui.jsx'
import { FactList, ResizableTh, defaultColWidth, useColumnWidths } from './widgets.jsx'
import { HelpTip } from './widgets'

const ARCHIVE_COLS = [
  ['label', 'Label'],
  ['description', 'Description'],
  ['id', 'ID'],
  ['revokedAt', 'Revoked'],
  ['createdAt', 'Created'],
]

export function ArchivePanel() {
  const { client, me, showError, showOk } = useDash()
  const [rows, setRows] = useState(null)
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [picked, setPicked] = useState({})
  const [detail, setDetail] = useState(null)
  const [purge, setPurge] = useState(null)
  const [revoke, setRevoke] = useState(null)
  const layout = useColumnWidths('archive')

  function load() {
    return client.api('hub/peers').then((body) => {
      setRows((body.peers || []).filter((peer) => peer.status === 'revoked'))
      setError('')
    })
  }

  useEffect(() => {
    let alive = true
    load().catch((err) => { if (alive) setError(err.message) })
    return () => { alive = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attempt])

  if (!rows && error) return <LoadGate error={error} onRetry={() => { setError(''); setAttempt((n) => n + 1) }} label="Loading archive…" />
  if (!rows) return <Skeleton label="Loading archive…" />
  const ids = rows.map((row) => row.id)
  const selected = ids.filter((id) => picked[id])
  const canWrite = me.writes && can(me.role, 'admin')
  const canRevoke = me.writes && can(me.role, 'operator')

  return (
    <div className="stack">
      <HelpTip label="About this section" text={'Archived peers are no longer visible in the Peers, Conversations, Deliveries, or Audit sections. Audit data for these peers is only available here. Permanently deleting a peer removes the peer along with its conversations and deliveries. The audit trail is kept.'} />
      {selected.length > 0 ? (
        <div className="bar">
          <span>{selected.length} peer in archive</span>
          {canWrite ? <button type="button" className="danger" onClick={() => setPurge(selected)}>Delete permanently</button> : null}
          <button type="button" className="ghost" onClick={() => setPicked({})}>Cancel selection</button>
        </div>
      ) : null}
      <div className="card table-wrap">
        {rows.length === 0 ? <p className="empty">Archive is empty.</p> : (
          <table className="grid-table" style={{ width: 44 + ARCHIVE_COLS.reduce((sum, col) => sum + layout.widthOf(col[0], defaultColWidth(col[0], col[1])), 0) }}>
            <thead>
              <tr>
                <th className="col-check" style={{ width: 44 }}><input type="checkbox" aria-label="Select all saved peers" checked={ids.length > 0 && selected.length === ids.length} onChange={(event) => {
                  const next = {}
                  if (event.target.checked) ids.forEach((id) => { next[id] = true })
                  setPicked(next)
                }} /></th>
                {ARCHIVE_COLS.map((col) => (
                  <ResizableTh key={col[0]} label={col[1]} width={layout.widthOf(col[0], defaultColWidth(col[0], col[1]))} onResize={(px) => layout.setWidth(col[0], px)} />
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.id} className="click" onClick={() => setDetail(row)}>
                  <td className="col-check" onClick={(event) => event.stopPropagation()}>
                    <input type="checkbox" aria-label={'Select ' + row.id} checked={!!picked[row.id]} onChange={(event) => setPicked((current) => ({ ...current, [row.id]: event.target.checked }))} />
                  </td>
                  <td title={row.label || ''}>{row.label || '—'}</td>
                  <td title={row.description || ''}>{row.description || '—'}</td>
                  <td className="mono" title={row.id}>{row.id}</td>
                  <td title={fmt(row.revokedAt) || ''}>{fmt(row.revokedAt) || '—'}</td>
                  <td title={fmt(row.createdAt) || ''}>{fmt(row.createdAt) || '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      {detail ? (
        <ArchiveDetail
          peer={detail}
          canRevoke={canRevoke}
          canPurge={canWrite}
          onClose={() => setDetail(null)}
          onPurge={() => setPurge([detail.id])}
          onRevoke={() => setRevoke(detail)}
        />
      ) : null}
      {revoke ? (
        <RevokeModal
          peer={revoke}
          onClose={() => setRevoke(null)}
          onDone={() => {
            setRevoke(null)
            showOk('Access revoked for peer.')
            load().catch((error) => showError(error.message))
          }}
        />
      ) : null}
      {purge ? (
        <PurgeModal
          ids={purge}
          onClose={() => setPurge(null)}
          onDone={() => {
            setPurge(null)
            setDetail(null)
            setPicked({})
            showOk('Peer deleted permanently.')
            load().catch((error) => showError(error.message))
          }}
        />
      ) : null}
    </div>
  )
}

function ArchiveDetail({ peer, canRevoke, canPurge, onClose, onPurge, onRevoke }) {
  const { client } = useDash()
  const [audit, setAudit] = useState(null)
  const [error, setError] = useState('')
  useEffect(() => {
    let alive = true
    client.api('hub/audit-events', { peer_id: peer.id, limit: '30' }).then((body) => {
      if (alive) setAudit(body.events || [])
    }).catch((err) => { if (alive) setError(err.message) })
    return () => { alive = false }
  }, [client, peer.id])
  return (
    <Modal title={'Archive' + (peer.label || peer.id)} onClose={onClose} wide>
      <div className="stack">
        <FactList row={peer} />
        <h3>Audit this peer</h3>
        <HelpTip label="More information" text={<>These events are hidden from the Audit menu because the peer has been archived.</>} />
        {error ? <p className="note">{error}</p> : null}
        {!audit && !error ? <Skeleton rows={3} cols={2} /> : null}
        {audit && audit.length === 0 ? <p className="note">No audit data available.</p> : null}
        {audit && audit.length > 0 ? (
          <div className="mini-list">
            {audit.map((event) => (
              <div className="mini-row" key={event.id}>
                <span>{event.action}</span>
                <Pill value={event.decision} />
                <span>{fmt(event.happenedAt)}</span>
              </div>
            ))}
          </div>
        ) : null}
        <div className="actions">
          <button type="button" className="ghost" onClick={onClose}>Close</button>
          {canRevoke && peer.status !== 'revoked' ? <button type="button" className="ghost" onClick={onRevoke}>Revoke Access</button> : null}
          {canPurge ? <button type="button" className="danger" onClick={onPurge}>Delete permanently</button> : null}
        </div>
      </div>
    </Modal>
  )
}

function RevokeModal({ peer, onClose, onDone }) {
  const { client, showError } = useDash()
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  async function submit(event) {
    event.preventDefault()
    if (!reason.trim()) {
      showError('Reason is required.')
      return
    }
    setBusy(true)
    try {
      await client.post('hub/peers/' + encodeURIComponent(peer.id) + '/revoke', { reason: reason.trim() })
      onDone()
    } catch (error) {
      showError(error.message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal title="Revoke Peer Access" onClose={onClose} busy={busy}>
      <form className="stack" onSubmit={submit}>
        <HelpTip label="About this section" text={'This peer\'s key can no longer be used. Open conversations will be closed and cannot be continued.'} />
        <Field label="Reason">
          <input value={reason} maxLength={64} onChange={(event) => setReason(event.target.value)} required />
        </Field>
        {busy ? <Pending label="Revoking access…" /> : null}
        <div className="actions">
          <button type="button" className="ghost" onClick={onClose} disabled={busy}>Cancel</button>
          <button type="submit" className="danger" disabled={busy}>Yes, revoke access</button>
        </div>
      </form>
    </Modal>
  )
}

function PurgeModal({ ids, onClose, onDone }) {
  const { client, showError } = useDash()
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  async function submit(event) {
    event.preventDefault()
    if (!reason.trim()) {
      showError('A reason is required.')
      return
    }
    setBusy(true)
    try {
      for (const id of ids) {
        await client.post('hub/peers/' + encodeURIComponent(id) + '/purge', { reason: reason.trim() })
      }
      onDone()
    } catch (error) {
      showError(error.message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal title="Delete Peer Permanently" onClose={onClose} busy={busy}>
      <form className="stack" onSubmit={submit}>
        <p className="note">{ids.length} peer will be deleted permanently along with their conversations and deliveries. The audit trail is kept. This action cannot be undone.</p>
        <Field label="Reason">
          <input value={reason} maxLength={64} onChange={(event) => setReason(event.target.value)} required />
        </Field>
        {busy ? <Pending label="Deleting peer…" /> : null}
        <div className="actions">
          <button type="button" className="ghost" onClick={onClose} disabled={busy}>Cancel</button>
          <button type="submit" className="danger" disabled={busy}>Yes, delete permanently</button>
        </div>
      </form>
    </Modal>
  )
}
