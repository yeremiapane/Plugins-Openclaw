import { Fragment, createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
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
      if (String(id).startsWith('own_')) return 'Owner'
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
  if (key === 'ownerId') return 'Owner'
  if (key === 'remoteContextId') return 'Context'
  if (key === 'messageId') return 'Message'
  if (key === 'pairingId') return directory.peer(row.peerId || '')
  if (key === 'actorId' || key === 'targetId') return directory.any(String(row[key] || ''))
  return ''
}

export const HELP = {
  id: 'Unique identifier of this record in the Hub.',
  label: 'The short name you gave it when you created it.',
  description: 'The owner\'s note. Agents use this text to pick a peer without having to remember the exact label.',
  displayName: 'Name shown in the panel. It may differ from the technical label.',
  tags: 'Short labels for grouping peers, separated by commas.',
  status: 'Current state. active means it can be used. revoked means it has been revoked.',
  state: 'Lifecycle stage. For invites: pending is not used yet, redeemed is used, expired has timed out, revoked is cancelled.',
  scope: 'The scope of authority this invite carries.',
  expiresAt: 'After this time the record is no longer valid.',
  redeemedAt: 'When the invite was used to start a pairing.',
  revokedAt: 'When the invite or peer was cancelled.',
  createdAt: 'When the record was created.',
  lastSeenAt: 'The last time the peer connected to the Hub.',
  ownerId: 'The Hub owner this record belongs to.',
  peerId: 'The peer on the other side of this record.',
  topicKey: 'Conversation topic. Used to route a request to the right peer.',
  remoteContextId: 'Context identifier on the peer\'s side, not in the Hub.',
  lastActivityAt: 'Last activity in this conversation.',
  messageId: 'The message being or already delivered.',
  targetPeerId: 'The peer that must receive this delivery.',
  attemptCount: 'How many times delivery has been tried.',
  nextAttemptAt: 'When the next attempt is scheduled if it has not succeeded.',
  ackDeadlineAt: 'How long to wait for the peer\'s receipt.',
  ackedAt: 'When the receipt arrived.',
  execState: 'Execution status on the receiving side, if the peer reports it.',
  quarantined: 'Yes means the message is held and not sent until it is reviewed.',
  lastError: 'Reason for the last failure. Empty if nothing has failed.',
  actorId: 'Who performed this action.',
  action: 'Name of the recorded action, for example peer.revoke or admin.policy.',
  targetId: 'The object the action applied to.',
  decision: 'allow means permitted. deny means rejected.',
  happenedAt: 'Time of the event according to the Hub.',
  metadata: 'Extra details. Tokens and secrets are not stored here.',
  pairingId: 'Identifier of the pairing process.',
  inviteId: 'The invite that started this pairing.',
  ownerAFingerprint: 'Fingerprint of the owner\'s key. Compare it over a channel you trust.',
  peerBFingerprint: 'Fingerprint of the peer\'s key. Type it again when approving.',
  name: 'Name used to sign in to the panel.',
  role: 'viewer can only look. operator changes peers and invites. admin also manages users and policy.',
  disabled: 'A disabled user cannot sign in.',
  created: 'When this panel account was created.',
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
  return date.toLocaleDateString('en-US', { day: 'numeric', month: 'short', year: 'numeric' })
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

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']
const WEEKDAYS = ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su']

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
  const summary = start && end ? labelDay(start) + '  –  ' + labelDay(end) : 'All dates'

  return (
    <div className="range" ref={box}>
      <span className="field-label">Date range</span>
      <button type="button" className="range-trigger" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
        <span>{summary}</span>
      </button>
      {open ? (
        <div className="range-pop" role="dialog" aria-label="Choose a date range">
          <div className="range-presets">
            <button type="button" onClick={() => preset(1)}>Today</button>
            <button type="button" onClick={() => preset(7)}>7 days</button>
            <button type="button" onClick={() => preset(30)}>30 days</button>
            <button type="button" onClick={() => commit(null, null)}>All</button>
          </div>
          <div className="range-head">
            <button type="button" aria-label="Previous month" onClick={() => setCursor(new Date(month.getFullYear(), month.getMonth() - 1, 1))}>‹</button>
            <strong>{MONTHS[month.getMonth()]} {month.getFullYear()}</strong>
            <button type="button" aria-label="Next month" onClick={() => setCursor(new Date(month.getFullYear(), month.getMonth() + 1, 1))}>›</button>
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
          <p className="range-hint">{start && !end ? 'Choose the end date of the range.' : 'Choose the start date, then the end date.'}</p>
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
        aria-label={'Resize ' + label}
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
      summary={'Columns ' + shown + '/' + columns.length}
      ariaLabel="Visible columns"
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
  id: 'ID', label: 'Label', description: 'Description', displayName: 'Display name', tags: 'Tag',
  status: 'Status', state: 'Status', scope: 'Scope', expiresAt: 'Valid until',
  redeemedAt: 'Used at', revokedAt: 'Cancelled at', createdAt: 'Created', lastSeenAt: 'Last seen',
  ownerId: 'Owner', peerId: 'Peer', topicKey: 'Topic', remoteContextId: 'Remote context',
  lastActivityAt: 'Last activity', messageId: 'Message', targetPeerId: 'Target peer',
  attemptCount: 'Attempts', nextAttemptAt: 'Next attempt', ackDeadlineAt: 'Receipt deadline',
  ackedAt: 'Received at', execState: 'Execution', quarantined: 'Quarantined', lastError: 'Last error',
  actorId: 'Actor', action: 'Action', targetId: 'Target', decision: 'Decision', happenedAt: 'Time',
  metadata: 'Metadata', pairingId: 'Pairing', inviteId: 'Invites', ownerAFingerprint: 'Owner fingerprint',
  peerBFingerprint: 'Peer fingerprint', name: 'Name', role: 'Role', disabled: 'Disabled', created: 'Created',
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
  const bubble = useRef(null)
  function place() {
    const node = box.current
    if (!node) return
    const rect = node.getBoundingClientRect()
    const width = Math.min(320, window.innerWidth - 24)
    const height = bubble.current ? bubble.current.offsetHeight : 0
    // Offsets are relative to the icon itself, so no ancestor (blur, transform) can shift the bubble.
    const dx = Math.max(12 - rect.left, Math.min(0, window.innerWidth - 12 - width - rect.left))
    const flip = height > 0 && rect.bottom + 10 + height > window.innerHeight - 12 && rect.top - 10 - height > 12
    setPos({ dx, width, flip, arrow: Math.max(14, Math.min(rect.width / 2 - dx, width - 14)) })
  }
  useLayoutEffect(() => {
    if (open) place()
  }, [open, text])
  useEffect(() => {
    if (!open) return undefined
    function onDoc(event) {
      if (box.current && !box.current.contains(event.target)) setOpen(false)
    }
    function onKey(event) {
      if (event.key === 'Escape') setOpen(false)
    }
    window.addEventListener('resize', place)
    window.addEventListener('scroll', place, true)
    document.addEventListener('mousedown', onDoc)
    document.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('resize', place)
      window.removeEventListener('scroll', place, true)
      document.removeEventListener('mousedown', onDoc)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])
  return (
    <span className="help-pop" ref={box}>
      <button
        type="button"
        className="help-toggle"
        aria-expanded={open}
        aria-label={(open ? 'Hide help: ' : 'Show help: ') + label}
        onClick={() => setOpen((value) => !value)}
      >
        <HelpIcon />
      </button>
      {open ? (
        <span
          ref={bubble}
          className={'help-bubble' + (pos && pos.flip ? ' above' : '')}
          role="tooltip"
          style={pos ? { left: pos.dx, width: pos.width, '--arrow': pos.arrow + 'px' } : { left: 0, visibility: 'hidden' }}
        >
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
