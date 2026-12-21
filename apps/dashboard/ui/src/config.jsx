import { useEffect, useRef, useState } from 'react'
import { fmt, isNumberField } from './api.js'
import { POLICY_FIELDS } from './catalog.js'
import { cleanDomain } from './edge-domain.js'
import { Field, LoadGate, Modal, Pending, Pill, Skeleton, useDash } from './ui.jsx'
import { HelpTip } from './widgets'

const UNIT_LABEL = { h: 'hours', m: 'minutes', s: 'seconds' }

function parseGoDuration(raw) {
  const s = String(raw ?? '').trim()
  if (!s || /ms|us|µs|ns/i.test(s)) return null
  const match = s.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s)?$/)
  if (!match || (!match[1] && !match[2] && !match[3])) return null
  const total = Number(match[1] || 0) * 3600 + Number(match[2] || 0) * 60 + Number(match[3] || 0)
  if (!Number.isFinite(total) || !Number.isInteger(total)) return null
  return total
}

function coarsestUnit(totalSeconds) {
  if (totalSeconds !== 0 && totalSeconds % 3600 === 0) return { n: totalSeconds / 3600, unit: 'h' }
  if (totalSeconds % 60 === 0) return { n: totalSeconds / 60, unit: 'm' }
  return { n: totalSeconds, unit: 's' }
}

function numberUnit(name) {
  if (/Bytes/.test(name)) return 'bytes'
  if (/Qps/.test(name)) return 'requests/second'
  if (/Burst/.test(name)) return 'burst'
  if (/Turns/.test(name)) return 'turns'
  if (/Cap/.test(name)) return 'requests'
  if (/Attempts/.test(name)) return 'times'
  if (/Connections|PerIp/.test(name)) return 'connections'
  return ''
}

function cleanLabel(label, chip) {
  if (!chip) return label
  return label.replace(/\s*\(([^)]*)\)/, (_, inner) => {
    const rest = inner.replace(/^\s*bytes?\s*,?\s*/i, '').replace(/^\s*(menit|minutes?)\s*,?\s*/i, '').trim()
    return rest ? ' (' + rest + ')' : ''
  })
}

function showValue(key, value) {
  if (typeof value === 'string') {
    const total = parseGoDuration(value)
    if (total !== null) {
      const part = coarsestUnit(total)
      const unit = UNIT_LABEL[part.unit]
      return part.n + ' ' + (part.n === 1 ? unit.replace(/s$/, '') : unit)
    }
  }
  const unit = numberUnit(key)
  if (unit && (typeof value === 'number' || (typeof value === 'string' && value !== '' && Number.isFinite(Number(value))))) {
    return String(value) + ' ' + unit
  }
  return fmt(value)
}

function splitSetting(raw) {
  const total = parseGoDuration(raw)
  if (total === null) return { text: raw, unit: '' }
  const part = coarsestUnit(total)
  return { text: String(part.n), unit: part.unit }
}

function sameSetting(next, prev) {
  if (typeof next === 'number') return Number(prev) === next
  const left = parseGoDuration(String(next))
  const right = parseGoDuration(String(prev ?? ''))
  if (left !== null && right !== null) return left === right
  return String(next) === String(prev ?? '').trim()
}

function UnitValue({ value, onChange, unit, min, max, step }) {
  return (
    <div className="with-unit">
      <input type="number" inputMode="decimal" step={step || 'any'} min={min ?? 0} max={max} value={value} onChange={onChange} />
      <span className="unit-fixed">{unit}</span>
    </div>
  )
}

function PasswordModal({ busy, onClose, onSubmit }) {
  const { me } = useDash()
  const [password, setPassword] = useState('')
  const who = me && me.user ? me.user : 'admin'
  return (
    <Modal title="Admin password" onClose={onClose} busy={busy}>
      <form className="stack" onSubmit={(event) => { event.preventDefault(); if (password) onSubmit(password) }}>
        <Field label={'Password ' + who}>
          <input type="password" autoComplete="current-password" maxLength={128} value={password} onChange={(event) => setPassword(event.target.value)} />
        </Field>
        <p className="note">Enter the password of the account {who} that is signed in to save this change.</p>
        <div className="actions">
          <button type="button" className="ghost" onClick={onClose} disabled={busy}>Cancel</button>
          <button type="submit" className="primary" disabled={busy || !password}>{busy ? 'Saving…' : 'Save changes'}</button>
        </div>
      </form>
    </Modal>
  )
}

const SECTION_TITLE = {
  attachments: 'Attachments',
  bindings: 'Agent bindings',
  database: 'Database',
  delivery: 'Deliveries',
  exposure: 'Exposure',
  lifecycle: 'Lifecycle',
  limits: 'Limits',
  metrics: 'Metrics',
  owner: 'Owner',
  server: 'Server',
  skills: 'Skills',
  wss: 'WebSocket',
}

const KEY_LABEL = {
  ackTimeout: 'ACK timeout',
  adminAllowedCidrs: 'Admin allowed networks',
  adminEnabled: 'Admin listener',
  adminMutualTls: 'Admin mutual TLS',
  adminTls: 'Admin TLS',
  apiTokenConfigured: 'API token',
  bindAddr: 'Bind address',
  clarificationTimeout: 'Clarification timeout',
  configured: 'Configured',
  conversationExpireInterval: 'Conversation expire interval',
  conversationIdleTtl: 'Idle conversation',
  enrollChallengeTtl: 'Enrollment challenge lifetime',
  enabled: 'Enabled',
  enrollGrantTtl: 'Enrollment grant lifetime',
  expireInterval: 'Expire interval',
  grantSecretConfigured: 'Grant secret',
  httpBodyReadTimeout: 'HTTP body read timeout',
  httpBurst: 'HTTP burst',
  httpIdleTimeout: 'HTTP idle timeout',
  httpMaxConcurrent: 'HTTP max concurrent',
  httpQps: 'HTTP QPS',
  httpReadHeaderTimeout: 'HTTP header read timeout',
  inlineMaxBytes: 'Inline size limit',
  inviteTtl: 'Invite lifetime',
  liveGuardTtl: 'Live-guard lifetime',
  logFormat: 'Log format',
  logLevel: 'Log level',
  maxAttempts: 'Delivery attempts',
  maxBytes: 'File size limit',
  maxConnPerIp: 'Connections per IP',
  maxConnections: 'Max connections',
  maxMessageBodyBytes: 'Message body limit',
  maxMessageBytes: 'Message limit',
  maxReadBytes: 'Read limit',
  maxWriteBytes: 'Write limit',
  mode: 'Mode',
  metricsOnAdmin: 'Metrics on admin listener',
  metricsOnPublic: 'Metrics on public listener',
  ownerId: 'Owner ID',
  pairingTtl: 'Pairing lifetime',
  path: 'Path',
  peerAttachmentDailyCap: 'Daily attachment limit per peer',
  peerBurst: 'Burst per peer',
  peerDailyRequestCap: 'Daily request limit per peer',
  peerMaxConcurrentTurns: 'Concurrent turns',
  peerQps: 'QPS per peer',
  pollFallback: 'Executor fallback polling',
  publicKeyConfigured: 'Public key',
  publicOwnerRoutes: 'Public owner routes',
  publicUrl: 'Public URL',
  requestTtl: 'Request lifetime',
  retryBaseBackoff: 'Initial delivery backoff',
  retryMaxBackoff: 'Maximum backoff',
  shutdownTimeout: 'Shutdown timeout',
  tokenConfigured: 'Token',
  ttl: 'Lifetime',
  turnTimeout: 'Turn timeout',
  write: 'Dashboard skill writes',
}

function sectionTitle(name) {
  return SECTION_TITLE[name] || name
}

function keyLabel(key) {
  if (KEY_LABEL[key]) return KEY_LABEL[key]
  const words = String(key).replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase()
  return words.charAt(0).toUpperCase() + words.slice(1)
}

function EdgeStatus({ edge }) {
  const status = edge.status || 'pending'
  return (
    <div className="cfg-status">
      <Pill value={status} />
      {edge.publicUrl ? <span className="cfg-url">{edge.publicUrl}</span> : null}
      {edge.reachable ? <span className="pill ok">reachable</span> : null}
      {edge.rolledBack ? <span className="pill warn">restored</span> : null}
      {edge.detail ? <span className="note">{edge.detail}</span> : null}
    </div>
  )
}

function DumpValue({ name, value }) {
  if (typeof value === 'boolean' || /Configured$/.test(name) || name === 'configured' || name === 'write') {
    const on = value === true || value === 'on' || value === 'true'
    const off = value === false || value === 'off' || value === 'false'
    if (on || off) return <span className={'pill ' + (on ? 'ok' : '')}>{on ? 'yes' : 'no'}</span>
  }
  if (Array.isArray(value)) {
    if (!value.length) return <span className="muted">None</span>
    return (
      <span className="cfg-chips">
        {value.map((item) => <code key={String(item)}>{String(item)}</code>)}
      </span>
    )
  }
  return <span>{showValue(name, value) || '—'}</span>
}

export default function ConfigPanel() {
  const { client, me } = useDash()
  const [cfg, setCfg] = useState(null)
  const [error, setError] = useState('')

  function reload() {
    setError('')
    return client.api('hub/config').then((body) => { setCfg(body); setError(''); return body }).catch((err) => { setError(err.message) })
  }

  useEffect(() => {
    let alive = true
    client.api('hub/config').then((body) => { if (alive) setCfg(body) }).catch((err) => { if (alive) setError(err.message) })
    return () => { alive = false }
  }, [client])

  if (!cfg && error) return <LoadGate error={error} onRetry={() => { reload().catch(() => {}) }} rows={8} label="Loading hub configuration…" />
  if (!cfg) return <Skeleton rows={8} label="Loading hub configuration…" />

  const sections = Object.keys(cfg).filter((name) => name !== 'edge')
  return (
    <div className="stack config">
      {error ? <LoadGate error={error} onRetry={reload} rows={4} label="Loading hub configuration…" /> : null}
      <SessionForm />
      <EdgeCard edge={cfg.edge || {}} onSaved={reload} />
      <section className="cfg-dump-wrap">
        <header className="cfg-head">
          <h2>Hub settings</h2>
          <p className="note">Read-only values currently loaded by the Hub. Secrets are shown only as configured or not.</p>
        </header>
        <div className="cfg-dump">
          {sections.map((name) => {
            const section = cfg[name] && typeof cfg[name] === 'object' ? cfg[name] : { value: cfg[name] }
            return (
              <section className="panel cfg-dump-card" key={name}>
                <h3>{sectionTitle(name)}</h3>
                <dl className="cfg-facts">
                  {Object.keys(section).map((key) => (
                    <div className={'cfg-fact' + (Array.isArray(section[key]) ? ' wide' : '')} key={key}>
                      <dt>{keyLabel(key)}</dt>
                      <dd><DumpValue name={key} value={section[key]} /></dd>
                    </div>
                  ))}
                </dl>
              </section>
            )
          })}
        </div>
      </section>
    </div>
  )
}

function SessionForm() {
  const { client, showError, showOk } = useDash()
  const [info, setInfo] = useState(null)
  const [minutes, setMinutes] = useState('')
  const [busy, setBusy] = useState(false)
  const [ask, setAsk] = useState(false)
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    let alive = true
    client.api('settings/dashboard').then((body) => {
      if (!alive) return
      setInfo(body)
      setMinutes(String(body.idleMinutes))
      setError('')
    }).catch((err) => {
      if (alive) setError(err.message)
    })
    return () => { alive = false }
  }, [client, attempt])

  if (!info && error) return <LoadGate error={error} onRetry={() => { setError(''); setAttempt((n) => n + 1) }} rows={3} label="Loading session…" />
  if (!info) return <Skeleton rows={3} label="Loading session…" />

  function submit(event) {
    event.preventDefault()
    const value = Number(minutes)
    if (!Number.isInteger(value) || value < info.minIdleMinutes || value > info.maxIdleMinutes) {
      showError('Idle time must be a whole number between ' + info.minIdleMinutes + ' and ' + info.maxIdleMinutes + ' minutes.')
      return
    }
    if (value === info.idleMinutes) {
      showOk('No changes.')
      return
    }
    setAsk(true)
  }

  function save(password) {
    const value = Number(minutes)
    setBusy(true)
    client.post('settings/dashboard', { idleMinutes: value, current: password }).then((body) => {
      setInfo(body)
      setMinutes(String(body.idleMinutes))
      setAsk(false)
      showOk('Idle time saved: ' + body.idleMinutes + ' minutes.')
    }).catch((error) => showError(error.message)).finally(() => setBusy(false))
  }

  return (
    <>
      <form className="panel" onSubmit={submit}>
        <header className="cfg-head">
          <h2>Dashboard session</h2>
          <p className="note">Users who stay inactive this long must sign in again. The change applies immediately. The total session limit stays {info.maxIdleMinutes} minutes.{info.persisted ? '' : ' This setting is not stored permanently and returns to the default when the dashboard restarts.'}</p>
        </header>
        <div className="cfg-session">
          <Field label={'Idle limit (' + info.minIdleMinutes + '–' + info.maxIdleMinutes + ')'}>
            <UnitValue step="1" min={info.minIdleMinutes} max={info.maxIdleMinutes} unit="minutes" value={minutes} onChange={(event) => setMinutes(event.target.value)} />
          </Field>
          <button type="submit" className="primary" disabled={busy}>{busy ? 'Saving…' : 'Save idle time'}</button>
        </div>
      </form>
      {ask ? <PasswordModal busy={busy} onClose={() => { if (!busy) setAsk(false) }} onSubmit={save} /> : null}
    </>
  )
}

function EdgeCard({ edge, onSaved }) {
  const { client, me, showError, showOk } = useDash()
  const editable = me.writes
  const [live, setLive] = useState(edge)
  const [waiting, setWaiting] = useState(false)
  const saved = useRef(onSaved)
  saved.current = onSaved

  useEffect(() => { setLive(edge) }, [edge])

  useEffect(() => {
    if (!waiting) return undefined
    let ticks = 0
    const timer = setInterval(() => {
      ticks += 1
      client.api('hub/config').then((body) => {
        const next = (body && body.edge) || {}
        setLive(next)
        if (next.status === 'active' || next.status === 'failed' || ticks > 40) {
          setWaiting(false)
          if (next.status === 'failed') showError(next.detail || 'The public edge could not be applied.')
          if (next.status === 'active') showOk('Public access is now active.')
          Promise.resolve(saved.current()).catch(() => {})
        }
      }).catch(() => {})
    }, 3000)
    return () => clearInterval(timer)
  }, [waiting, client, showError, showOk])

  if (!editable) {
    return (
      <section className="panel">
        <header className="cfg-head">
          <h2>Public access</h2>
          <p className="note">How peers reach this Hub from outside the local network.</p>
        </header>
        <EdgeStatus edge={live} />
        {live.peerNote ? <p className="note">{live.peerNote}</p> : null}
      </section>
    )
  }

  return (
    <>
      <EdgeForm edge={live} waiting={waiting} onStart={() => setWaiting(true)} />
      <PolicyForm onSaved={onSaved} />
    </>
  )
}

function EdgeForm({ edge, waiting, onStart }) {
  const { client, showError, showOk } = useDash()
  const [mode, setMode] = useState(edge.mode || 'ngrok')
  const [domain, setDomain] = useState(edge.domain || '')
  const [token, setToken] = useState('')
  const [busy, setBusy] = useState(false)
  const [ask, setAsk] = useState(false)
  const dirty = mode !== (edge.mode || 'ngrok') || cleanDomain(domain) !== (edge.domain || '').trim() || token !== ''

  function submit(event) {
    event.preventDefault()
    if (!dirty) {
      showOk('No changes.')
      return
    }
    setAsk(true)
  }

  function save(password) {
    setBusy(true)
    client.post('hub/edge', {
      mode,
      domain: cleanDomain(domain),
      token,
      password,
    }).then((body) => {
      setToken('')
      setAsk(false)
      showOk('Public access saved. ' + ((body && body.peerNote) || ''))
      onStart()
    }).catch((error) => showError(error.message)).finally(() => setBusy(false))
  }

  return (
    <>
      <form className="panel" onSubmit={submit}>
        <header className="cfg-head">
          <h2>Public access</h2>
          <p className="note">How peers reach this Hub from outside the local network.</p>
        </header>
        <EdgeStatus edge={edge} />
        <div className="grid">
          <Field label="Mode">
            <select value={mode} onChange={(event) => setMode(event.target.value)}>
              <option value="ngrok">ngrok (helper)</option>
              <option value="domain">Own domain</option>
            </select>
          </Field>
          <Field label="Domain">
            <input value={domain} maxLength={253} placeholder="name.ngrok-free.app" onChange={(event) => setDomain(event.target.value)} onBlur={() => setDomain(cleanDomain(domain))} />
          </Field>
        </div>
        <Field label="ngrok token">
          <input type="password" autoComplete="off" maxLength={255} value={token} placeholder={edge.tokenConfigured ? 'Leave empty to keep the current token' : 'ngrok token'} onChange={(event) => setToken(event.target.value)} />
        </Field>
        <p className="note">Domain is the name only, without https://, a port or a path (for example name.ngrok-free.app). In ngrok mode it is the reserved ngrok domain and may be left empty for a random one.</p>
        {waiting ? <Pending label="The edge is still applying the change. Status updates automatically." /> : null}
        {edge.peerNote ? <p className="note">{edge.peerNote}</p> : null}
        <div className="actions">
          <button type="submit" className="primary" disabled={busy}>{busy ? 'Saving…' : 'Save public access'}</button>
        </div>
      </form>
      {ask ? <PasswordModal busy={busy} onClose={() => { if (!busy) setAsk(false) }} onSubmit={save} /> : null}
    </>
  )
}

function PolicyForm({ onSaved }) {
  const { client, showError, showOk } = useDash()
  const [cfg, setCfg] = useState(null)
  const [busy, setBusy] = useState(false)
  const [ask, setAsk] = useState(false)
  const [values, setValues] = useState({})
  const [units, setUnits] = useState({})
  const [baseline, setBaseline] = useState({})
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)

  function applyConfig(body) {
    const next = {}
    const nextUnits = {}
    const base = {}
    POLICY_FIELDS.forEach((field) => {
      const value = field[2](body)
      const raw = value === undefined || value === null ? '' : String(value)
      const split = splitSetting(raw)
      next[field[0]] = split.text
      nextUnits[field[0]] = split.unit
      base[field[0]] = raw
    })
    setCfg(body)
    setValues(next)
    setUnits(nextUnits)
    setBaseline(base)
  }

  useEffect(() => {
    let alive = true
    client.api('hub/config').then((body) => {
      if (!alive) return
      applyConfig(body)
      setError('')
    }).catch((err) => {
      if (alive) setError(err.message)
    })
    return () => { alive = false }
  }, [client, attempt])

  if (!cfg && error) return <LoadGate error={error} onRetry={() => { setError(''); setAttempt((n) => n + 1) }} rows={6} label="Loading policy…" />
  if (!cfg) return <Skeleton rows={6} label="Loading policy…" />

  const groups = []
  POLICY_FIELDS.forEach((field) => {
    const name = field[3]
    let group = groups.find((item) => item.name === name)
    if (!group) {
      group = { name, fields: [] }
      groups.push(group)
    }
    group.fields.push(field)
  })

  function composed() {
    const body = {}
    for (const field of POLICY_FIELDS) {
      const raw = (values[field[0]] || '').trim()
      const unit = units[field[0]]
      if (unit) {
        if (!/^\d+$/.test(raw)) return { error: 'Enter "' + field[1] + '" as a whole number.' }
        body[field[0]] = raw + unit
      } else if (isNumberField(field[0])) {
        const num = Number(raw)
        if (raw === '' || !Number.isFinite(num)) return { error: 'Enter "' + field[1] + '" as a valid number.' }
        body[field[0]] = num
      } else {
        body[field[0]] = raw
      }
    }
    return { body }
  }

  function submit(event) {
    event.preventDefault()
    const built = composed()
    if (built.error) {
      showError(built.error)
      return
    }
    const changed = POLICY_FIELDS.some((field) => !sameSetting(built.body[field[0]], baseline[field[0]]))
    if (!changed) {
      showOk('No changes.')
      return
    }
    setAsk(true)
  }

  function save(password) {
    const built = composed()
    if (built.error) {
      showError(built.error)
      return
    }
    setBusy(true)
    client.post('hub/policy', { ...built.body, password }).then(() => {
      showOk('Policy saved. Message size, QPS, and burst on connections that are already open change on the next frame. The handshake is not repeated.')
      setAsk(false)
      return client.api('hub/config').then((body) => {
        applyConfig(body)
        return onSaved()
      })
    }).catch((error) => showError(error.message)).finally(() => setBusy(false))
  }

  return (
    <>
      <form className="panel" onSubmit={submit}>
        <header className="cfg-head">
          <h2>Operational policy <HelpTip label="About this section" text="Read, write, ping, and ACK limits, message size, and per-peer QPS and burst are used on the next frame or attempt. A handshake that has already completed is not repeated. Connection-count and receive-rate limits apply to new connections. The unit next to each number is fixed and cannot be changed." /></h2>
          <p className="note">Timeouts, size limits, and delivery behavior used by the Hub.</p>
        </header>
        {groups.map((group) => (
          <section key={group.name} className="cfg-group">
            <h3>{group.name}</h3>
            <div className="grid">
              {group.fields.map((field) => {
                const chip = units[field[0]] ? UNIT_LABEL[units[field[0]]] : numberUnit(field[0])
                return (
                  <Field key={field[0]} label={cleanLabel(field[1], chip)}>
                    {field[4] ? (
                      <select
                        value={values[field[0]] || field[4][0]}
                        onChange={(event) => setValues((current) => ({ ...current, [field[0]]: event.target.value }))}
                      >
                        {field[4].map((opt) => <option key={opt} value={opt}>{opt === 'strict' ? 'strict (no binding = denied)' : opt === 'open' ? 'open (no binding = allowed)' : opt}</option>)}
                      </select>
                    ) : chip ? (
                      <UnitValue step={units[field[0]] ? '1' : 'any'} unit={chip} value={values[field[0]] || ''} onChange={(event) => setValues((current) => ({ ...current, [field[0]]: event.target.value }))} />
                    ) : (
                      <input
                        value={values[field[0]] || ''}
                        maxLength={32}
                        onChange={(event) => setValues((current) => ({ ...current, [field[0]]: event.target.value }))}
                      />
                    )}
                  </Field>
                )
              })}
            </div>
          </section>
        ))}
        {busy ? <Pending label="Saving policy…" /> : null}
        <div className="actions">
          <button type="submit" className="primary" disabled={busy}>{busy ? 'Saving…' : 'Save policy'}</button>
        </div>
      </form>
      {ask ? <PasswordModal busy={busy} onClose={() => { if (!busy) setAsk(false) }} onSubmit={save} /> : null}
    </>
  )
}
