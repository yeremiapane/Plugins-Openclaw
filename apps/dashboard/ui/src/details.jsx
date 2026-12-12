import { Fragment, useEffect, useState } from 'react'
import { can, fmt } from './api.js'
import { SOURCES, mergeEntries, peerRef, toEntry } from './integrate.js'
import { LogList } from './logs.jsx'
import { Field, Modal, Pending, Pill, Skeleton, useDash } from './ui.jsx'
import { FactList, fieldLabel } from './widgets.jsx'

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
      if (!next) throw new Error('Detail peer tidak lengkap.')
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
        if (!(seed && seed.id === id)) setError('Detail peer tidak lengkap.')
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
          <h3>Percakapan</h3>
          <p className="note">Total {peer.conversations ? peer.conversations.total : 0}</p>
          {writable ? (
            <PeerEditor peer={peer} onSaved={(message) => { showOk(message); reload().then(onChanged) }} />
          ) : null}
          <div className="panel-h">
            <h3>Log peer</h3>
            {onOpenLogs ? <button type="button" className="ghost" onClick={() => onOpenLogs(peer.id)}>Buka log lengkap</button> : null}
          </div>
          <p className="note">20 catatan terbaru dari audit, percakapan, dan pengiriman, digabung menurut waktu.</p>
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
      <h3>Ubah peer</h3>
      <Field label="Nama tampilan">
        <input value={name} maxLength={64} placeholder="Nama yang tampil di panel" onChange={(event) => setName(event.target.value)} />
      </Field>
      <button type="button" className="primary" disabled={busy !== ''} onClick={() => save('/display-name', { displayName: name }, 'Nama tampilan disimpan')}>
        {busy === '/display-name' ? 'Menyimpan…' : 'Simpan nama'}
      </button>
      <Field label="Tag, dipisah koma (maks 10)">
        <input value={tags} maxLength={400} placeholder="lab, kantor" onChange={(event) => setTags(event.target.value)} />
      </Field>
      <button type="button" className="ghost" disabled={busy !== ''} onClick={() => save('/tags', { tags }, 'Tag disimpan')}>
        {busy === '/tags' ? 'Menyimpan…' : 'Simpan tag'}
      </button>
      <Field label="Deskripsi">
        <textarea value={description} maxLength={512} rows={3} placeholder="Catatan untuk mengenali peer ini" onChange={(event) => setDescription(event.target.value)} />
      </Field>
      <button type="button" className="ghost" disabled={busy !== ''} onClick={() => save('/description', { description: normalizeText(description) }, 'Deskripsi disimpan')}>
        {busy === '/description' ? 'Menyimpan…' : 'Simpan deskripsi'}
      </button>
      <div className="stack">
        <h3>Jalan otomatis</h3>
        <p className="note">
          Status: <strong>{peer.autostart === false ? 'Dijeda' : 'Aktif'}</strong>
          {peer.serviceState ? ' · service di mesin: ' + ({ installed: 'terpasang', removed: 'dilepas', unavailable: 'tidak tersedia di mesin ini', error: 'gagal' }[peer.serviceState] || peer.serviceState) : ''}
        </p>
        <p className="note">
          Aktif: peer memasang dirinya sebagai service OS (Windows Scheduled Task, macOS LaunchAgent, Linux systemd) sehingga hidup lagi setelah mesin atau terminal restart.
          Dijeda: pendaftaran itu dilepas pada pemeriksaan berikutnya. Mesin yang tersambung menerima perintah itu segera; kalau bangunnya terlewat, paling lama sekitar 15 detik. Peer yang sedang berjalan tidak dimatikan.
        </p>
        <button type="button" className={peer.autostart === false ? 'primary' : 'ghost'} disabled={busy !== ''}
          onClick={() => save('/autostart', { autostart: peer.autostart === false ? 'on' : 'off' }, peer.autostart === false ? 'Jalan otomatis diaktifkan' : 'Jalan otomatis dijeda')}>
          {busy === '/autostart' ? 'Menyimpan…' : (peer.autostart === false ? 'Aktifkan jalan otomatis' : 'Jedakan jalan otomatis')}
        </button>
      </div>
      <Field label="Alasan pencabutan">
        <input value={reason} maxLength={64} onChange={(event) => setReason(event.target.value)} />
      </Field>
      {confirm ? (
        <div className="stack">
          <p className="note">Peer ini tidak akan bisa dipakai lagi. Alasan: {reason.trim()}</p>
          <div className="actions">
            <button type="button" className="ghost" onClick={() => setConfirm(false)} disabled={busy === 'revoke'}>Batal</button>
            <button type="button" className="danger" disabled={busy === 'revoke'} onClick={() => {
              setBusy('revoke')
              client.post('hub/peers/' + encodeURIComponent(peer.id) + '/revoke', { reason: reason.trim() })
                .then(() => { setConfirm(false); onSaved('Peer dicabut') })
                .catch((error) => showError(error.message))
                .finally(() => setBusy(''))
            }}>{busy === 'revoke' ? 'Mencabut…' : 'Ya, cabut'}</button>
          </div>
        </div>
      ) : (
        <button type="button" className="danger" disabled={busy !== ''} onClick={() => {
          if (!reason.trim()) { showError('Alasan pencabutan wajib diisi.'); return }
          setConfirm(true)
        }}>Cabut peer</button>
      )}
      {busy && busy !== 'revoke' ? <Pending label="Menyimpan perubahan peer…" /> : null}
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
      <LogList entries={entries} empty="Peer ini belum punya audit, percakapan, atau pengiriman." />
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
              <h3>Tindakan</h3>
              {pending && can(me.role, 'admin') ? (
                <>
                  <p className="note">Cocokkan fingerprint peer di atas dengan yang ditampilkan di perangkat peer, lalu ketik ulang di sini.</p>
                  <Field label="Fingerprint peer">
                    <input value={fingerprint} maxLength={128} autoComplete="off" onChange={(event) => setFingerprint(event.target.value)} />
                  </Field>
                  <Field label="Password Anda">
                    <input type="password" value={password} maxLength={256} autoComplete="current-password" onChange={(event) => setPassword(event.target.value)} />
                  </Field>
                  {confirm === 'approve' ? (
                <div className="stack">
                  <p className="note">Peer akan menjadi aktif setelah fingerprint dan password diterima.</p>
                  <div className="actions">
                    <button type="button" className="ghost" onClick={() => setConfirm('')} disabled={busy !== ''}>Batal</button>
                    <button type="button" className="primary" disabled={busy !== ''} onClick={() => run('/approve', { fingerprint: fingerprint.trim(), password }, 'Peer disetujui dan aktif')}>Ya, setujui</button>
                  </div>
                </div>
              ) : (
                <button type="button" className="primary" onClick={() => {
                  if (!fingerprint.trim() || !password) { showError('Fingerprint dan password wajib diisi.'); return }
                  setConfirm('approve')
                }}>Setujui peer</button>
              )}
                </>
              ) : null}
              {pending && !can(me.role, 'admin') ? <p className="note">Hanya admin yang dapat menyetujui.</p> : null}
              <Field label="Alasan penolakan">
                <input value={reason} maxLength={64} onChange={(event) => setReason(event.target.value)} />
              </Field>
              {confirm === 'reject' ? (
                <div className="stack">
                  <p className="note">Pairing akan ditolak. Alasan: {reason.trim()}</p>
                  <div className="actions">
                    <button type="button" className="ghost" onClick={() => setConfirm('')} disabled={busy !== ''}>Batal</button>
                    <button type="button" className="danger" disabled={busy !== ''} onClick={() => run('/reject', { reason: reason.trim() }, 'Pairing ditolak')}>Ya, tolak</button>
                  </div>
                </div>
              ) : (
                <button type="button" className="danger" onClick={() => {
                  if (!reason.trim()) { showError('Alasan wajib diisi.'); return }
                  setConfirm('reject')
                }}>Tolak pairing</button>
              )}
            </>
          ) : null}
          {busy ? <Pending label="Menyimpan keputusan…" /> : null}
        </div>
      )}
    </Modal>
  )
}
