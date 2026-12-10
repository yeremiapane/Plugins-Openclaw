import { Fragment, createContext, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { fmt } from './api.js'
import { Pill, useDash } from './ui.jsx'

const NamesContext = createContext({
  peer() { return '' },
  invite() { return '' },
  any() { return '' },
})

export function NamesProvider({ children }) {
  const { client } = useDash()
  const [peers, setPeers] = useState({})
  const [invites, setInvites] = useState({})
  useEffect(() => {
    let alive = true
    Promise.all([
      client.api('hub/peers'),
      client.api('hub/invites', { limit: '200' }),
    ]).then(([peerBody, inviteBody]) => {
      if (!alive) return
      const nextPeers = {}
      ;(peerBody.peers || []).forEach((peer) => {
        nextPeers[peer.id] = peer.displayName || peer.label || ''
      })
      const nextInvites = {}
      ;(inviteBody.invites || []).forEach((invite) => {
        nextInvites[invite.id] = invite.label || ''
      })
      setPeers(nextPeers)
      setInvites(nextInvites)
    }).catch(() => {})
    return () => { alive = false }
  }, [client])
  const value = useMemo(() => ({
    peer(id) { return peers[id] || '' },
    invite(id) { return invites[id] || '' },
    any(id) {
      if (!id) return ''
      if (peers[id]) return peers[id]
      if (invites[id]) return invites[id]
      if (String(id).startsWith('own_')) return 'Pemilik'
      return ''
    },
  }), [peers, invites])
  return <NamesContext.Provider value={value}>{children}</NamesContext.Provider>
}

export function useNames() {
  return useContext(NamesContext)
}

const NAMED_KEYS = new Set([
  'id', 'peerId', 'targetPeerId', 'proposedPeerId', 'ownerId', 'inviteId',
  'remoteContextId', 'messageId', 'actorId', 'targetId', 'pairingId',
])

export function readable(row, key, names) {
  const value = row ? row[key] : ''
  if (value === undefined || value === null || value === '') return ''
  if (typeof value !== 'string') return ''
  const name = nameFor(row, key, names)
  if (!name || name === value) return value
  return name + ' (' + value + ')'
}

function nameFor(row, key, names) {
  const directory = names || { peer() { return '' }, invite() { return '' }, any() { return '' } }
  if (key === 'id') return row.displayName || row.label || row.topicKey || ''
  if (key === 'peerId' || key === 'targetPeerId' || key === 'proposedPeerId') return directory.peer(String(row[key] || ''))
  if (key === 'inviteId') return directory.invite(String(row[key] || ''))
  if (key === 'ownerId') return 'Pemilik'
  if (key === 'remoteContextId') return 'Konteks'
  if (key === 'messageId') return 'Pesan'
  if (key === 'pairingId') return directory.peer(row.peerId || '')
  if (key === 'actorId' || key === 'targetId') return directory.any(String(row[key] || ''))
  return ''
}

export const HELP = {
  id: 'Pengenal unik catatan ini di Hub.',
  label: 'Nama singkat yang Anda beri saat membuatnya.',
  description: 'Catatan pemilik. Agen memakai teks ini untuk memilih peer tanpa harus mengingat label persis.',
  displayName: 'Nama yang tampil di panel. Boleh berbeda dari label teknis.',
  tags: 'Label pendek untuk mengelompokkan peer, dipisah koma.',
  status: 'Kondisi saat ini. active berarti boleh dipakai. revoked berarti sudah dicabut.',
  state: 'Tahap siklus. Untuk undangan: pending belum dipakai, redeemed sudah dipakai, expired habis waktu, revoked dibatalkan.',
  scope: 'Batas wewenang yang dibawa undangan ini.',
  expiresAt: 'Setelah waktu ini, catatan tidak lagi berlaku.',
  redeemedAt: 'Saat undangan berhasil dipakai untuk memulai pairing.',
  revokedAt: 'Saat undangan atau peer dibatalkan.',
  createdAt: 'Saat catatan dibuat.',
  lastSeenAt: 'Terakhir kali peer terhubung ke Hub.',
  ownerId: 'Pemilik Hub yang menaungi catatan ini.',
  peerId: 'Peer yang menjadi lawan pada catatan ini.',
  topicKey: 'Topik percakapan. Dipakai untuk mengarahkan permintaan ke peer yang tepat.',
  remoteContextId: 'Pengenal konteks di sisi peer, bukan di Hub.',
  lastActivityAt: 'Aktivitas terakhir pada percakapan ini.',
  messageId: 'Pesan yang sedang atau sudah dikirim.',
  targetPeerId: 'Peer yang harus menerima pengiriman ini.',
  attemptCount: 'Berapa kali pengiriman sudah dicoba.',
  nextAttemptAt: 'Jadwal percobaan berikutnya bila belum berhasil.',
  ackDeadlineAt: 'Batas waktu menunggu tanda terima dari peer.',
  ackedAt: 'Saat tanda terima masuk.',
  execState: 'Status eksekusi di sisi penerima, kalau peer melaporkannya.',
  quarantined: 'Ya berarti pesan ditahan dan tidak dikirim sampai ditinjau.',
  lastError: 'Alasan kegagalan terakhir. Kosong bila belum ada gagal.',
  actorId: 'Siapa yang melakukan aksi ini.',
  action: 'Nama aksi yang dicatat, misalnya peer.revoke atau admin.policy.',
  targetId: 'Objek yang dikenai aksi.',
  decision: 'allow berarti diizinkan. deny berarti ditolak.',
  happenedAt: 'Waktu kejadian menurut Hub.',
  metadata: 'Rincian tambahan. Token dan rahasia tidak disimpan di sini.',
  pairingId: 'Pengenal proses pairing.',
  inviteId: 'Undangan yang memulai pairing ini.',
  ownerAFingerprint: 'Sidik jari kunci pemilik. Cocokkan lewat saluran yang Anda percaya.',
  peerBFingerprint: 'Sidik jari kunci peer. Ketik ulang saat menyetujui.',
  name: 'Nama yang dipakai untuk masuk ke panel.',
  role: 'viewer hanya melihat. operator mengubah peer dan undangan. admin juga mengatur pengguna dan kebijakan.',
  disabled: 'Pengguna nonaktif tidak bisa masuk.',
  created: 'Saat akun panel ini dibuat.',
}

export function toRFC3339(value) {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z')
}

function parseDay(value) {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null
  const [year, month, day] = value.split('-').map(Number)
  return new Date(year, month - 1, day)
}

function formatDay(date) {
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return date.getFullYear() + '-' + month + '-' + day
}

function labelDay(date) {
  return date.toLocaleDateString('id-ID', { day: 'numeric', month: 'short', year: 'numeric' })
}

export function dayStartRFC3339(value) {
  const date = parseDay(value)
  if (!date) return ''
  return toRFC3339(date)
}

export function dayEndRFC3339(value) {
  const date = parseDay(value)
  if (!date) return ''
  date.setHours(23, 59, 59, 0)
  return toRFC3339(date)
}

const MONTHS = ['Januari', 'Februari', 'Maret', 'April', 'Mei', 'Juni', 'Juli', 'Agustus', 'September', 'Oktober', 'November', 'Desember']
const WEEKDAYS = ['Sn', 'Sl', 'Rb', 'Km', 'Jm', 'Sb', 'Mg']

export function TimeRange({ from, until, onChange }) {
  const [open, setOpen] = useState(false)
  const [cursor, setCursor] = useState(() => parseDay(from) || new Date())
  const [start, setStart] = useState(() => parseDay(from))
  const [end, setEnd] = useState(() => parseDay(until))
  const [hover, setHover] = useState(null)
  const box = useRef(null)

  useEffect(() => {
    setStart(parseDay(from))
    setEnd(parseDay(until))
  }, [from, until])

  useEffect(() => {
    if (!open) return undefined
    function onDoc(event) {
      if (box.current && !box.current.contains(event.target)) setOpen(false)
    }
    function onKey(event) {
      if (event.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onDoc)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDoc)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  function commit(nextStart, nextEnd) {
    setStart(nextStart)
    setEnd(nextEnd)
    onChange(nextStart ? formatDay(nextStart) : '', nextEnd ? formatDay(nextEnd) : '')
    setOpen(false)
  }

  function pick(day) {
    if (!start || end) {
      setStart(day)
      setEnd(null)
      setHover(null)
      return
    }
    const nextStart = day < start ? day : start
    const nextEnd = day < start ? start : day
    commit(nextStart, nextEnd)
  }

  function preset(days) {
    const nextEnd = new Date()
    nextEnd.setHours(0, 0, 0, 0)
    const nextStart = new Date(nextEnd)
    nextStart.setDate(nextEnd.getDate() - (days - 1))
    setCursor(nextStart)
    commit(nextStart, nextEnd)
  }

  const month = new Date(cursor.getFullYear(), cursor.getMonth(), 1)
  const lead = (month.getDay() + 6) % 7
  const count = new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate()
  const cells = []
  for (let i = 0; i < lead; i += 1) cells.push(null)
  for (let day = 1; day <= count; day += 1) cells.push(new Date(month.getFullYear(), month.getMonth(), day))
  const tail = end || (!end && hover) || null
  const rangeStart = start && tail ? (tail < start ? tail : start) : null
  const rangeEnd = start && tail ? (tail < start ? start : tail) : null
  const summary = start && end ? labelDay(start) + '  –  ' + labelDay(end) : 'Semua tanggal'

  return (
    <div className="range" ref={box}>
      <span className="field-label">Rentang tanggal</span>
      <button type="button" className="range-trigger" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
        <span>{summary}</span>
      </button>
      {open ? (
        <div className="range-pop" role="dialog" aria-label="Pilih rentang tanggal">
          <div className="range-presets">
            <button type="button" onClick={() => preset(1)}>Hari ini</button>
            <button type="button" onClick={() => preset(7)}>7 hari</button>
            <button type="button" onClick={() => preset(30)}>30 hari</button>
            <button type="button" onClick={() => commit(null, null)}>Semua</button>
          </div>
          <div className="range-head">
            <button type="button" aria-label="Bulan sebelumnya" onClick={() => setCursor(new Date(month.getFullYear(), month.getMonth() - 1, 1))}>‹</button>
            <strong>{MONTHS[month.getMonth()]} {month.getFullYear()}</strong>
            <button type="button" aria-label="Bulan berikutnya" onClick={() => setCursor(new Date(month.getFullYear(), month.getMonth() + 1, 1))}>›</button>
          </div>
          <div className="range-grid" aria-hidden="true">
            {WEEKDAYS.map((name) => <span key={name}>{name}</span>)}
          </div>
          <div className="range-grid">
            {cells.map((day, index) => {
              if (!day) return <span key={'e' + index} />
              const inside = rangeStart && rangeEnd && day >= rangeStart && day <= rangeEnd
              const edge = (start && sameDay(day, start)) || (end && sameDay(day, end)) || (!end && start && sameDay(day, start))
              const klass = 'range-day' + (inside ? ' in' : '') + (edge ? ' edge' : '')
              return (
                <button
                  key={formatDay(day)}
                  type="button"
                  className={klass}
                  onMouseEnter={() => setHover(day)}
                  onMouseLeave={() => setHover(null)}
                  onClick={() => pick(day)}
                >
                  {day.getDate()}
                </button>
              )
            })}
          </div>
          <p className="range-hint">{start && !end ? 'Pilih tanggal akhir rentang.' : 'Pilih tanggal awal, lalu tanggal akhir.'}</p>
        </div>
      ) : null}
    </div>
  )
}

function sameDay(a, b) {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate()
}

const COL_MIN = 72
const COL_MAX = 640

export function defaultColWidth(key, label) {
  if (key === 'description' || key === 'lastError') return 240
  if (key === 'id' || key === 'pairingId' || key === 'peerBFingerprint' || key === 'ownerAFingerprint') return 220
  if (key === 'displayName' || key === 'label' || key === 'topicKey' || key === 'actorId' || key === 'targetId') return 170
  if (key === 'status' || key === 'state' || key === 'decision') return 132
  if (/At$/.test(key || '') || key === 'created') return 196
  const guess = Math.ceil(((label || key || '').length || 8) * 8 + 36)
  return Math.min(220, Math.max(120, guess))
}

function readWidths(tableId) {
  try {
    const parsed = JSON.parse(localStorage.getItem('sl-dash-colw:' + tableId) || '{}')
    if (!parsed || typeof parsed !== 'object') return {}
    const next = {}
    Object.keys(parsed).forEach((key) => {
      const n = Number(parsed[key])
      if (Number.isFinite(n)) next[key] = Math.min(COL_MAX, Math.max(COL_MIN, Math.round(n)))
    })
    return next
  } catch {
    return {}
  }
}

export function useColumnWidths(tableId) {
  const [widths, setWidths] = useState(() => readWidths(tableId))
  useEffect(() => {
    try {
      localStorage.setItem('sl-dash-colw:' + tableId, JSON.stringify(widths))
    } catch {
      /* private mode or a full disk should not break the table */
    }
  }, [tableId, widths])
  return {
    widthOf(key, fallback) {
      return widths[key] || fallback
    },
    setWidth(key, px) {
      const next = Math.min(COL_MAX, Math.max(COL_MIN, Math.round(px)))
      setWidths((current) => (current[key] === next ? current : { ...current, [key]: next }))
    },
  }
}

export function ResizableTh({ label, width, onResize }) {
  const drag = useRef(null)
  function down(event) {
    event.preventDefault()
    event.stopPropagation()
    drag.current = { x: event.clientX, width }
    event.currentTarget.setPointerCapture(event.pointerId)
    document.body.classList.add('col-dragging')
  }
  function move(event) {
    if (!drag.current) return
    onResize(drag.current.width + (event.clientX - drag.current.x))
  }
  function up() {
    drag.current = null
    document.body.classList.remove('col-dragging')
  }
  return (
    <th style={{ width }} title={label}>
      <span className="th-label">{label}</span>
      <span
        className="col-resize"
        role="separator"
        aria-orientation="vertical"
        aria-label={'Ubah lebar ' + label}
        onPointerDown={down}
        onPointerMove={move}
        onPointerUp={up}
        onPointerCancel={up}
      />
    </th>
  )
}

export function PickList({ summary, ariaLabel, items }) {
  return (
    <details className="picker">
      <summary aria-label={ariaLabel}>{summary}</summary>
      <div className="picker-menu" role="group" aria-label={ariaLabel}>
        {items.map((item) => (
          <button key={item.id} type="button" className="pick" aria-pressed={item.on} onClick={item.onClick}>
            {item.label}
          </button>
        ))}
      </div>
    </details>
  )
}

export function ColumnPicker({ columns, hidden, onToggle }) {
  const shown = columns.filter((col) => !hidden[col[0]]).length
  return (
    <PickList
      summary={'Kolom ' + shown + '/' + columns.length}
      ariaLabel="Kolom yang tampil"
      items={columns.map((col) => ({
        id: col[0],
        label: col[1],
        on: !hidden[col[0]],
        onClick: () => onToggle(col[0]),
      }))}
    />
  )
}

export function cellText(column, row, names) {
  const value = row[column[0]]
  if (Array.isArray(value)) return value.join(', ')
  if (column[2] === 'pill' && value) return <Pill value={value} />
  if (NAMED_KEYS.has(column[0])) {
    const named = readable(row, column[0], names)
    return named || '—'
  }
  const text = fmt(value)
  return text || '—'
}

export function fieldLabel(key) {
  return NAMES[key] || key
}

const NAMES = {
  id: 'ID', label: 'Label', description: 'Deskripsi', displayName: 'Nama tampilan', tags: 'Tag',
  status: 'Status', state: 'Status', scope: 'Cakupan', expiresAt: 'Berlaku sampai',
  redeemedAt: 'Dipakai pada', revokedAt: 'Dibatalkan pada', createdAt: 'Dibuat', lastSeenAt: 'Terakhir terlihat',
  ownerId: 'Pemilik', peerId: 'Peer', topicKey: 'Topik', remoteContextId: 'Konteks remote',
  lastActivityAt: 'Aktivitas terakhir', messageId: 'Pesan', targetPeerId: 'Peer tujuan',
  attemptCount: 'Percobaan', nextAttemptAt: 'Percobaan berikutnya', ackDeadlineAt: 'Batas tanda terima',
  ackedAt: 'Diterima pada', execState: 'Eksekusi', quarantined: 'Karantina', lastError: 'Error terakhir',
  actorId: 'Aktor', action: 'Aksi', targetId: 'Target', decision: 'Keputusan', happenedAt: 'Waktu',
  metadata: 'Metadata', pairingId: 'Pairing', inviteId: 'Undangan', ownerAFingerprint: 'Sidik jari pemilik',
  peerBFingerprint: 'Sidik jari peer', name: 'Nama', role: 'Peran', disabled: 'Nonaktif', created: 'Dibuat',
}

function HelpIcon() {
  return (
    <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true">
      <circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" strokeWidth="1.8" />
      <path d="M12 11v6" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
      <circle cx="12" cy="8" r="1" fill="currentColor" />
    </svg>
  )
}

export function HelpTip({ label, text }) {
  const [open, setOpen] = useState(false)
  const [pos, setPos] = useState(null)
  const box = useRef(null)
  function place() {
    const node = box.current
    if (!node) return
    const rect = node.getBoundingClientRect()
    const width = Math.min(260, window.innerWidth - 24)
    const left = Math.max(12, Math.min(rect.left, window.innerWidth - width - 12))
    setPos({ left, top: rect.bottom + 8, width })
  }
  useEffect(() => {
    if (!open) return undefined
    place()
    function onDoc(event) {
      if (box.current && !box.current.contains(event.target)) setOpen(false)
    }
    window.addEventListener('resize', place)
    document.addEventListener('mousedown', onDoc)
    return () => {
      window.removeEventListener('resize', place)
      document.removeEventListener('mousedown', onDoc)
    }
  }, [open])
  return (
    <span className="help-pop" ref={box}>
      <button
        type="button"
        className="help-toggle"
        aria-expanded={open}
        aria-label={(open ? 'Sembunyikan penjelasan ' : 'Lihat penjelasan ') + label}
        onClick={() => setOpen((value) => !value)}
      >
        <HelpIcon />
      </button>
      {open && pos ? (
        <span className="help-bubble" role="tooltip" style={{ left: pos.left, top: pos.top, width: pos.width }}>
          {text}
        </span>
      ) : null}
    </span>
  )
}

export function FactList({ row, keys }) {
  const list = keys || Object.keys(row)
  const names = useNames()
  return (
    <dl className="facts">
      {list.map((key) => {
        const named = NAMED_KEYS.has(key) ? readable(row, key, names) : ''
        return (
          <Fragment key={key}>
            <dt>
              <span className="fact-label">
                <span>{NAMES[key] || key}</span>
                {HELP[key] ? <HelpTip label={NAMES[key] || key} text={HELP[key]} /> : null}
              </span>
            </dt>
            <dd>
              {key === 'metadata' ? <Metadata value={row[key]} /> : key === 'status' || key === 'state' || key === 'decision' ? <Pill value={row[key]} /> : named || fmt(row[key]) || '—'}
            </dd>
          </Fragment>
        )
      })}
    </dl>
  )
}

function Metadata({ value }) {
  let data = value
  if (typeof value === 'string') {
    try { data = JSON.parse(value) } catch { data = value }
  }
  if (!data || typeof data !== 'object') return fmt(data) || '—'
  return (
    <dl className="facts nested">
      {Object.keys(data).map((key) => (
        <Fragment key={key}>
          <dt>{key}</dt>
          <dd>{typeof data[key] === 'object' ? JSON.stringify(data[key]) : fmt(data[key])}</dd>
        </Fragment>
      ))}
    </dl>
  )
}
