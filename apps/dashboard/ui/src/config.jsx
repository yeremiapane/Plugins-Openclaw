import { Fragment, useEffect, useRef, useState } from 'react'
import { can, fmt, isNumberField } from './api.js'
import { POLICY_FIELDS } from './catalog.js'
import { Field, Pending, Skeleton, useDash } from './ui.jsx'

function edgeText(edge) {
  return 'Status: ' + (edge.status || 'pending')
    + (edge.publicUrl ? ' · ' + edge.publicUrl : '')
    + (edge.detail ? ' · ' + edge.detail : '')
    + (edge.rolledBack ? ' · dikembalikan' : '')
    + (edge.reachable ? ' · terjangkau' : '')
}

export default function ConfigPanel() {
  const { client, me, showError } = useDash()
  const [cfg, setCfg] = useState(null)

  function reload() {
    return client.api('hub/config').then(setCfg)
  }

  useEffect(() => {
    let alive = true
    reload().catch((error) => {
      if (alive) showError(error.message)
    })
    return () => { alive = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  if (!cfg) return <Skeleton rows={8} />

  const sections = Object.keys(cfg).filter((name) => name !== 'edge')
  return (
    <div className="stack">
      {can(me.role, 'admin') ? <SessionForm /> : null}
      <EdgeCard edge={cfg.edge || {}} onSaved={reload} />
      {sections.map((name) => (
        <section className="panel" key={name}>
          <h2>{name}</h2>
          <dl>
            {Object.keys(cfg[name] && typeof cfg[name] === 'object' ? cfg[name] : { value: cfg[name] }).map((key) => {
              const section = cfg[name] && typeof cfg[name] === 'object' ? cfg[name] : { value: cfg[name] }
              return (
                <Fragment key={key}>
                  <dt>{key}</dt>
                  <dd>{fmt(section[key])}</dd>
                </Fragment>
              )
            })}
          </dl>
        </section>
      ))}
    </div>
  )
}

function SessionForm() {
  const { client, showError, showOk } = useDash()
  const [info, setInfo] = useState(null)
  const [minutes, setMinutes] = useState('')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let alive = true
    client.api('settings/dashboard').then((body) => {
      if (!alive) return
      setInfo(body)
      setMinutes(String(body.idleMinutes))
    }).catch((error) => {
      if (alive) showError(error.message)
    })
    return () => { alive = false }
  }, [client, showError])

  if (!info) return null

  function submit(event) {
    event.preventDefault()
    const value = Number(minutes)
    if (!Number.isInteger(value) || value < info.minIdleMinutes || value > info.maxIdleMinutes) {
      showError('Waktu idle harus bilangan bulat antara ' + info.minIdleMinutes + ' dan ' + info.maxIdleMinutes + ' menit.')
      return
    }
    setBusy(true)
    client.post('settings/dashboard', { idleMinutes: value, current: password }).then((body) => {
      setInfo(body)
      setMinutes(String(body.idleMinutes))
      showOk('Waktu idle disimpan: ' + body.idleMinutes + ' menit.')
    }).catch((error) => showError(error.message)).finally(() => { setPassword(''); setBusy(false) })
  }

  return (
    <form className="panel" onSubmit={submit}>
      <h2>Sesi dashboard</h2>
      <div className="grid">
        <Field label={'Batas idle (menit, ' + info.minIdleMinutes + '-' + info.maxIdleMinutes + ')'}>
          <input type="number" inputMode="numeric" min={info.minIdleMinutes} max={info.maxIdleMinutes} step="1" value={minutes} onChange={(event) => setMinutes(event.target.value)} />
        </Field>
        <Field label="Kata sandi">
          <input type="password" autoComplete="current-password" maxLength={128} value={password} onChange={(event) => setPassword(event.target.value)} />
        </Field>
      </div>
      <p className="note">Pengguna yang tidak aktif selama waktu ini harus login lagi. Berlaku langsung untuk semua sesi yang sedang berjalan; batas total sesi tetap {info.maxIdleMinutes} menit.{info.persisted ? '' : ' Pengaturan ini tidak disimpan permanen dan kembali ke bawaan saat dashboard restart.'}</p>
      <div className="actions">
        <button type="submit" className="primary" disabled={busy || !password}>{busy ? 'Menyimpan…' : 'Simpan waktu idle'}</button>
      </div>
    </form>
  )
}

function EdgeCard({ edge, onSaved }) {
  const { client, me, showError, showOk } = useDash()
  const editable = me.writes && can(me.role, 'admin')
  const [status, setStatus] = useState(edgeText(edge))
  const [waiting, setWaiting] = useState(false)
  const saved = useRef(onSaved)
  saved.current = onSaved

  useEffect(() => { setStatus(edgeText(edge)) }, [edge])

  useEffect(() => {
    if (!waiting) return undefined
    let ticks = 0
    const timer = setInterval(() => {
      ticks += 1
      client.api('hub/config').then((body) => {
        const next = (body && body.edge) || {}
        setStatus(edgeText(next))
        if (next.status === 'active' || next.status === 'failed' || ticks > 40) {
          setWaiting(false)
          if (next.status === 'failed') showError(next.detail || 'Tepi publik gagal diterapkan.')
          if (next.status === 'active') showOk('Akses publik sudah aktif.')
          Promise.resolve(saved.current()).catch(() => {})
        }
      }).catch(() => {})
    }, 3000)
    return () => clearInterval(timer)
  }, [waiting, client, showError, showOk])

  if (!editable) {
    return (
      <section className="panel">
        <h2>Akses publik</h2>
        <p className="note">{status}</p>
        {edge.peerNote ? <p className="note">{edge.peerNote}</p> : null}
      </section>
    )
  }

  return (
    <>
      <EdgeForm edge={edge} status={status} waiting={waiting} onStart={() => setWaiting(true)} />
      <PolicyForm onSaved={onSaved} />
    </>
  )
}

function EdgeForm({ edge, status, waiting, onStart }) {
  const { client, showError, showOk } = useDash()
  const [mode, setMode] = useState(edge.mode || 'ngrok')
  const [domain, setDomain] = useState(edge.domain || '')
  const [token, setToken] = useState('')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)

  function submit(event) {
    event.preventDefault()
    setBusy(true)
    client.post('hub/edge', {
      mode,
      domain: domain.trim(),
      token,
      password,
    }).then((body) => {
      setToken('')
      showOk('Akses publik disimpan. ' + ((body && body.peerNote) || ''))
      onStart()
    }).catch((error) => showError(error.message)).finally(() => { setPassword(''); setBusy(false) })
  }

  return (
    <form className="panel" onSubmit={submit}>
      <h2>Akses publik</h2>
      <div className="grid">
        <Field label="Moda">
          <select value={mode} onChange={(event) => setMode(event.target.value)}>
            <option value="ngrok">Ngrok (pembantu)</option>
            <option value="domain">Domain sendiri</option>
          </select>
        </Field>
        <Field label="Domain">
          <input value={domain} maxLength={253} onChange={(event) => setDomain(event.target.value)} />
        </Field>
        <Field label="Token ngrok">
          <input type="password" autoComplete="off" maxLength={255} value={token} placeholder={edge.tokenConfigured ? 'kosongkan jika token tidak diganti' : 'token ngrok'} onChange={(event) => setToken(event.target.value)} />
        </Field>
        <Field label="Kata sandi">
          <input type="password" autoComplete="current-password" maxLength={128} value={password} onChange={(event) => setPassword(event.target.value)} />
        </Field>
      </div>
      <p className="note">{status}</p>
      {waiting ? <Pending label="Tepi masih menerapkan perubahan. Status diperbarui otomatis." /> : null}
      {edge.peerNote ? <p className="note">{edge.peerNote}</p> : null}
      <div className="actions">
        <button type="submit" className="primary" disabled={busy}>{busy ? 'Menyimpan…' : 'Simpan akses publik'}</button>
      </div>
    </form>
  )
}

function PolicyForm({ onSaved }) {
  const { client, showError, showOk } = useDash()
  const [cfg, setCfg] = useState(null)
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [values, setValues] = useState({})

  useEffect(() => {
    let alive = true
    client.api('hub/config').then((body) => {
      if (!alive) return
      setCfg(body)
      const next = {}
      POLICY_FIELDS.forEach((field) => {
        const value = field[2](body)
        next[field[0]] = value === undefined || value === null ? '' : String(value)
      })
      setValues(next)
    }).catch((error) => {
      if (alive) showError(error.message)
    })
    return () => { alive = false }
  }, [client, showError])

  if (!cfg) return <Skeleton rows={6} />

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

  function submit(event) {
    event.preventDefault()
    const body = { password }
    for (const field of POLICY_FIELDS) {
      const raw = (values[field[0]] || '').trim()
      if (isNumberField(field[0])) {
        const num = Number(raw)
        if (raw === '' || !Number.isFinite(num)) {
          showError('Isi "' + field[1] + '" dengan angka yang valid.')
          return
        }
        body[field[0]] = num
      } else {
        body[field[0]] = raw
      }
    }
    setBusy(true)
    client.post('hub/policy', body).then(() => {
      showOk('Kebijakan disimpan. Ukuran pesan, QPS, dan burst pada koneksi yang sudah terbuka berubah pada frame berikutnya. Handshake tidak diulang.')
      return onSaved()
    }).catch((error) => showError(error.message)).finally(() => { setPassword(''); setBusy(false) })
  }

  return (
    <form className="panel" onSubmit={submit}>
      <h2>Kebijakan operasional</h2>
      {groups.map((group) => (
        <section key={group.name} className="stack">
          <h3>{group.name}</h3>
          <div className="grid">
            {group.fields.map((field) => (
              <Field key={field[0]} label={field[1]}>
                {field[4] ? (
                  <select
                    value={values[field[0]] || field[4][0]}
                    onChange={(event) => setValues((current) => ({ ...current, [field[0]]: event.target.value }))}
                  >
                    {field[4].map((opt) => <option key={opt} value={opt}>{opt === 'strict' ? 'strict (tanpa binding = ditolak)' : opt === 'open' ? 'open (tanpa binding = diizinkan)' : opt}</option>)}
                  </select>
                ) : (
                  <input
                    value={values[field[0]] || ''}
                    maxLength={32}
                    onChange={(event) => setValues((current) => ({ ...current, [field[0]]: event.target.value }))}
                  />
                )}
              </Field>
            ))}
          </div>
        </section>
      ))}
      <Field label="Kata sandi">
        <input type="password" autoComplete="current-password" maxLength={128} value={password} onChange={(event) => setPassword(event.target.value)} />
      </Field>
      <p className="note">Batas baca, tulis, ping, ACK, ukuran pesan, serta QPS dan burst per peer dipakai pada frame atau percobaan berikutnya. Handshake yang sudah selesai tidak diulang. Batas jumlah koneksi dan kecepatan terima berlaku untuk koneksi baru.</p>
      {busy ? <Pending label="Menyimpan kebijakan…" /> : null}
      <div className="actions">
        <button type="submit" className="primary" disabled={busy}>{busy ? 'Menyimpan…' : 'Simpan kebijakan'}</button>
      </div>
    </form>
  )
}
