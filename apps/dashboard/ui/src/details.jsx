import { Fragment, useEffect, useState } from 'react'
import { can, fmt } from './api.js'
import { SOURCES, mergeEntries, peerRef, toEntry } from './integrate.js'
import { LogList } from './logs.jsx'
import { Field, Modal, Pending, Pill, Skeleton, useDash } from './ui.jsx'
import { FactList, fieldLabel } from './widgets.jsx'
import { HelpTip } from './widgets'

function peerFrom(body) {
  if (!body || typeof body !== 'object') return null
  if (body.id) return body
  if (body.peer && body.peer.id) return { ...body.peer, conversations: body.conversations || body.peer.conversations }
  return null
}

// Optional fields the Hub omits once cleared; reset them so a merge cannot keep stale values.
// The Hub rejects control characters, so line breaks become single spaces.
function normalizeText(value) {
  return value.split(/[\r\n]+/).map((part) => part.trim()).filter(Boolean).join(' ')
}

const CLEARABLE = { displayName: undefined, description: undefined, tags: undefined }

export function PeerDialog({ id, seed, onClose, onChanged, onOpenLogs }) {
  const { client, me, showError, showOk } = useDash()
  const [peer, setPeer] = useState(() => (seed && seed.id === id ? seed : null))
  const [error, setError] = useState('')

  function reload() {
    return client.api('hub/peers/' + encodeURIComponent(id)).then((body) => {
      const next = peerFrom(body)
      if (!next) throw new Error('Peer details are incomplete.')
      setPeer((current) => ({ ...(current || {}), ...CLEARABLE, ...next }))
      setError('')
      return next
    }).catch((err) => {
      setError(err.message)
      showError(err.message)
    })
  }

  useEffect(() => {
    let alive = true
    setPeer(seed && seed.id === id ? seed : null)
    setError('')
    client.api('hub/peers/' + encodeURIComponent(id)).then((body) => {
      if (!alive) return
      const next = peerFrom(body)
      if (!next) {
        if (!(seed && seed.id === id)) setError('Peer details are incomplete.')
        return
      }
      setPeer((current) => ({ ...(current || {}), ...CLEARABLE, ...next }))
    }).catch((err) => {
      if (!alive) return
      if (!(seed && seed.id === id)) {
        setError(err.message)
        showError(err.message)
      }
    })
    return () => { alive = false }
  }, [client, id, seed, showError])

  const writable = me.writes && can(me.role, 'operator') && peer && peer.status !== 'revoked'

  return (
    <Modal title={(peer && (peer.displayName || peer.label || peer.id)) || 'Peer'} onClose={onClose} wide>
      {!peer && !error ? <Skeleton rows={4} cols={2} /> : null}
      {error ? <p className="note">{error}</p> : null}
      {peer ? (
        <div className="stack">
          <Definition rows={[
            ['id', peer.id], ['label', peer.label], ['displayName', peer.displayName],
            ['tags', Array.isArray(peer.tags) ? peer.tags.join(', ') : peer.tags],
            ['status', peer.status], ['description', peer.description],
            ['lastSeenAt', fmt(peer.lastSeenAt)], ['revokedAt', fmt(peer.revokedAt)], ['createdAt', fmt(peer.createdAt)],
          ]} />
          <h3>Conversations</h3>
          <p className="note">Total {peer.conversations ? peer.conversations.total : 0}</p>
          {writable ? (
            <PeerEditor peer={peer} onSaved={(message) => { showOk(message); reload().then(onChanged) }} />
          ) : null}
          <div className="panel-h">
            <h3>Peer log</h3>
            {onOpenLogs ? <button type="button" className="ghost" onClick={() => onOpenLogs(peer.id)}>Open full log</button> : null}
          </div>
          <HelpTip label="More information" text={<>Latest 20 records from audit, conversations, and deliveries, merged by time.</>} />
          <PeerLogs id={peer.id} />
        </div>
      ) : null}
    </Modal>
  )
}

function Definition({ rows }) {
  return (
    <dl>
      {rows.filter((row) => row[1] !== undefined && row[1] !== '').map((row) => (
        <Fragment key={row[0]}>
          <dt>{fieldLabel(row[0])}</dt>
          <dd>{row[0] === 'status' || row[0] === 'state' ? <Pill value={row[1]} /> : fmt(row[1])}</dd>
        </Fragment>
      ))}
    </dl>
  )
}

function shownName(peer) {
  return peer.displayName || peer.label || ''
}

function PeerEditor({ peer, onSaved }) {
  const { client, showError } = useDash()
  const [name, setName] = useState(shownName(peer))
  const [tags, setTags] = useState(Array.isArray(peer.tags) ? peer.tags.join(', ') : (peer.tags || ''))
  const [description, setDescription] = useState(peer.description || '')
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState('')
  const [confirm, setConfirm] = useState(false)

  useEffect(() => {
    setName(shownName(peer))
    setTags(Array.isArray(peer.tags) ? peer.tags.join(', ') : (peer.tags || ''))
    setDescription(peer.description || '')
  }, [peer])

  function save(path, body, label) {
    setBusy(path)
    client.post('hub/peers/' + encodeURIComponent(peer.id) + path, body)
      .then(() => onSaved(label))
      .catch((error) => showError(error.message))
      .finally(() => setBusy(''))
  }

  return (
    <div className="stack">
      <h3>Edit peer</h3>
      <Field label="Display name">
        <input value={name} maxLength={64} placeholder="Name shown in the panel" onChange={(event) => setName(event.target.value)} />
      </Field>
      <button type="button" className="primary" disabled={busy !== ''} onClick={() => save('/display-name', { displayName: name }, 'Display name saved')}>
        {busy === '/display-name' ? 'Saving…' : 'Save name'}
      </button>
      <Field label="Tags, comma separated (max 10)">
        <input value={tags} maxLength={400} placeholder="lab, office" onChange={(event) => setTags(event.target.value)} />
      </Field>
      <button type="button" className="ghost" disabled={busy !== ''} onClick={() => save('/tags', { tags }, 'Tags saved')}>
        {busy === '/tags' ? 'Saving…' : 'Save tags'}
      </button>
      <Field label="Description">
        <textarea value={description} maxLength={512} rows={3} placeholder="A note to recognise this peer" onChange={(event) => setDescription(event.target.value)} />
      </Field>
      <button type="button" className="ghost" disabled={busy !== ''} onClick={() => save('/description', { description: normalizeText(description) }, 'Description saved')}>
        {busy === '/description' ? 'Saving…' : 'Save description'}
      </button>
      <div className="stack">
        <h3>Autostart</h3>
        <p className="note">
          Status: <strong>{peer.autostart === false ? 'Paused' : 'Active'}</strong>
          {peer.serviceState ? ' · service on the machine: ' + ({ installed: 'installed', removed: 'removed', unavailable: 'not available on this machine', error: 'failed' }[peer.serviceState] || peer.serviceState) : ''}
        </p>
        <HelpTip label="Autostart" text="Active: the peer registers itself as an OS service so it restarts with the machine. Paused: the registration is removed on the next check (about 15 s at most). A running peer is not stopped." />
        <button type="button" className={peer.autostart === false ? 'primary' : 'ghost'} disabled={busy !== ''}
          onClick={() => save('/autostart', { autostart: peer.autostart === false ? 'on' : 'off' }, peer.autostart === false ? 'Autostart enabled' : 'Autostart paused')}>
          {busy === '/autostart' ? 'Saving…' : (peer.autostart === false ? 'Enable autostart' : 'Pause autostart')}
        </button>
      </div>
      <Field label="Revocation reason">
        <input value={reason} maxLength={64} onChange={(event) => setReason(event.target.value)} />
      </Field>
      {confirm ? (
        <div className="stack">
          <p className="note">This peer can no longer be used. Reason: {reason.trim()}</p>
          <div className="actions">
            <button type="button" className="ghost" onClick={() => setConfirm(false)} disabled={busy === 'revoke'}>Cancel</button>
            <button type="button" className="danger" disabled={busy === 'revoke'} onClick={() => {
              setBusy('revoke')
              client.post('hub/peers/' + encodeURIComponent(peer.id) + '/revoke', { reason: reason.trim() })
                .then(() => { setConfirm(false); onSaved('Peer revoked') })
                .catch((error) => showError(error.message))
                .finally(() => setBusy(''))
            }}>{busy === 'revoke' ? 'Revoking…' : 'Yes, revoke'}</button>
          </div>
        </div>
      ) : (
        <button type="button" className="danger" disabled={busy !== ''} onClick={() => {
          if (!reason.trim()) { showError('A revocation reason is required.'); return }
          setConfirm(true)
        }}>Revoke peer</button>
      )}
      {busy && busy !== 'revoke' ? <Pending label="Saving peer changes…" /> : null}
    </div>
  )
}

function matchesPeer(row, id) {
  return peerRef(row) === id || row.actorId === id || row.targetId === id
}

function PeerLogs({ id }) {
  const { client } = useDash()
  const [entries, setEntries] = useState(null)
  const [errors, setErrors] = useState([])
  useEffect(() => {
    let alive = true
    Promise.all(SOURCES.map(async (source) => {
      try {
        const filtered = await client.api(source.path, { peer_id: id, limit: '50' })
        let rows = filtered[source.key] || []
        if (!rows.length) {
          const page = await client.api(source.path, { limit: '50' })
          rows = (page[source.key] || []).filter((row) => matchesPeer(row, id))
        }
        return { source, rows, error: '' }
      } catch (err) {
        return { source, rows: [], error: err.message }
      }
    })).then((packs) => {
      if (!alive) return
      setErrors(packs.filter((pack) => pack.error).map((pack) => pack.source.label + ': ' + pack.error))
      setEntries(mergeEntries(packs.map((pack) => pack.rows.map((row) => toEntry(pack.source.id, row)))))
    })
    return () => { alive = false }
  }, [client, id])
  if (!entries) return <Skeleton rows={4} cols={2} />
  return (
    <div className="stack">
      {errors.length ? <p className="note">{errors.join(' · ')}</p> : null}
      <LogList entries={entries} empty="This peer has no audit, conversations, or deliveries yet." />
    </div>
  )
}

export function PairingDialog({ id, onClose, onChanged }) {
  const { client, me, showError, showOk } = useDash()
  const [item, setItem] = useState(null)
  const [fingerprint, setFingerprint] = useState('')
  const [password, setPassword] = useState('')
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState('')
  const [confirm, setConfirm] = useState('')

  useEffect(() => {
    let alive = true
    client.api('hub/pairings/' + encodeURIComponent(id)).then((body) => {
      if (alive) setItem(body)
    }).catch((err) => {
      if (alive) showError(err.message)
    })
    return () => { alive = false }
  }, [client, id, showError])

  const pending = item && item.state === 'pending_a_approval'
  const actionable = item && me.writes && can(me.role, 'operator') && /^pending/.test(item.state)

  function run(path, body, done) {
    setBusy(path)
    client.post('hub/pairings/' + encodeURIComponent(item.pairingId) + path, body).then(() => {
      showOk(done)
      onChanged()
      onClose()
    }).catch((error) => {
      setPassword('')
      showError(error.message)
    }).finally(() => { setBusy(''); setConfirm('') })
  }

  return (
    <Modal title={item ? 'Pairing ' + item.pairingId : 'Pairing'} onClose={onClose} busy={busy !== ''}>
      {!item ? <Skeleton rows={4} cols={2} /> : (
        <div className="stack">
          <FactList row={item} keys={['pairingId', 'inviteId', 'peerId', 'state', 'ownerAFingerprint', 'peerBFingerprint', 'expiresAt', 'createdAt']} />
          {actionable ? (
            <>
              <h3>Actions</h3>
              {pending && can(me.role, 'admin') ? (
                <>
                  <HelpTip label="About this section" text={'Compare the peer fingerprint above with the one shown on the peer device, then type it again here.'} />
                  <Field label="Peer fingerprint">
                    <input value={fingerprint} maxLength={128} autoComplete="off" onChange={(event) => setFingerprint(event.target.value)} />
                  </Field>
                  <Field label="Your password">
                    <input type="password" value={password} maxLength={256} autoComplete="current-password" onChange={(event) => setPassword(event.target.value)} />
                  </Field>
                  {confirm === 'approve' ? (
                <div className="stack">
                  <HelpTip label="More information" text={<>The peer becomes active after the fingerprint and password are accepted.</>} />
                  <div className="actions">
                    <button type="button" className="ghost" onClick={() => setConfirm('')} disabled={busy !== ''}>Cancel</button>
                    <button type="button" className="primary" disabled={busy !== ''} onClick={() => run('/approve', { fingerprint: fingerprint.trim(), password }, 'Peer approved and active')}>Yes, approve</button>
                  </div>
                </div>
              ) : (
                <button type="button" className="primary" onClick={() => {
                  if (!fingerprint.trim() || !password) { showError('Fingerprint and password are required.'); return }
                  setConfirm('approve')
                }}>Approve peer</button>
              )}
                </>
              ) : null}
              {pending && !can(me.role, 'admin') ? <p className="note">Only admins can approve.</p> : null}
              <Field label="Rejection reason">
                <input value={reason} maxLength={64} onChange={(event) => setReason(event.target.value)} />
              </Field>
              {confirm === 'reject' ? (
                <div className="stack">
                  <p className="note">The pairing will be rejected. Reason: {reason.trim()}</p>
                  <div className="actions">
                    <button type="button" className="ghost" onClick={() => setConfirm('')} disabled={busy !== ''}>Cancel</button>
                    <button type="button" className="danger" disabled={busy !== ''} onClick={() => run('/reject', { reason: reason.trim() }, 'Pairing rejected')}>Yes, reject</button>
                  </div>
                </div>
              ) : (
                <button type="button" className="danger" onClick={() => {
                  if (!reason.trim()) { showError('A reason is required.'); return }
                  setConfirm('reject')
                }}>Reject pairing</button>
              )}
            </>
          ) : null}
          {busy ? <Pending label="Saving decision…" /> : null}
        </div>
      )}
    </Modal>
  )
}
