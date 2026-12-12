import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { Modal, useDash } from './ui.jsx'
import { ExtView } from './ext.jsx'

export const SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/
const MAX_CONTENT = 16384
const STATUS_ID = { pending: 'menunggu', claimed: 'diproses', done: 'selesai', failed: 'gagal', expired: 'kedaluwarsa' }
const OP_ID = { put: 'simpan', delete: 'hapus', get: 'baca', install: 'pasang', 'config-put': 'ubah konfigurasi', 'config-raw-put': 'ganti file konfigurasi', 'ext-act': 'tools/plugin', 'model-login': 'login' }

const template = (name, description) => '---\nname: ' + name + '\ndescription: ' + (description || 'Jelaskan kapan skill ini dipakai') + '\n---\n\n# ' + name + '\n\nTulis instruksi skill di sini.\n'

// Splits "---\nkey: value\n---\nbody" so the preview can show the metadata as a table.
export function splitFrontmatter(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text || '')
  if (!m) return { meta: [], body: text || '' }
  const meta = []
  for (const line of m[1].split(/\r?\n/)) {
    const i = line.indexOf(':')
    if (i > 0) meta.push([line.slice(0, i).trim(), line.slice(i + 1).trim()])
  }
  return { meta, body: m[2] }
}

// react-markdown never renders raw HTML and strips unsafe URL schemes.
export function MarkdownPreview({ text }) {
  const { meta, body } = useMemo(() => splitFrontmatter(text), [text])
  return (
    <div className="md-preview">
      {meta.length > 0 ? (
        <table className="md-meta"><tbody>{meta.map(([k, v]) => <tr key={k}><th>{k}</th><td>{v}</td></tr>)}</tbody></table>
      ) : null}
      {body.trim() ? <Markdown remarkPlugins={[remarkGfm]} components={{ a: (p) => <a {...p} target="_blank" rel="noreferrer noopener" /> }}>{body}</Markdown> : <p className="note">Belum ada isi.</p>}
    </div>
  )
}

const TOOLS = [
  ['H', 'Judul', (s) => ({ before: '## ', after: '', ph: s || 'Judul' })],
  ['B', 'Tebal', (s) => ({ before: '**', after: '**', ph: s || 'teks' })],
  ['i', 'Miring', (s) => ({ before: '*', after: '*', ph: s || 'teks' })],
  ['•', 'Daftar', (s) => ({ before: '- ', after: '', ph: s || 'butir' })],
  ['1.', 'Daftar bernomor', (s) => ({ before: '1. ', after: '', ph: s || 'butir' })],
  ['</>', 'Kode', (s) => ({ before: s.includes('\n') ? '```\n' : '`', after: s.includes('\n') ? '\n```' : '`', ph: s || 'kode' })],
  ['🔗', 'Tautan', (s) => ({ before: '[', after: '](https://)', ph: s || 'teks' })],
]

// Wait for one queued command. Several installs can be queued first, then watched,
// so the target machine claims them together instead of once per round trip.
export async function watchSkillCommand(client, queued, { onStage, timeoutMs = 60000 } = {}) {
  onStage?.('pending')
  const final = (c) => c && (c.status === 'done' || c.status === 'failed' || c.status === 'expired')
  const limit = Date.now() + timeoutMs
  const once = () => new Promise((resolve) => {
    if (typeof EventSource === 'undefined') { resolve(null); return }
    const es = new EventSource('/api/hub/skills/' + encodeURIComponent(queued.id) + '/events')
    const stop = (v) => { clearTimeout(timer); es.close(); resolve(v) }
    const timer = setTimeout(() => stop(undefined), Math.max(0, limit - Date.now()))
    es.addEventListener('status', (ev) => {
      let c
      try { c = JSON.parse(ev.data) } catch { return }
      if (c.status === 'claimed') onStage?.('claimed')
      if (final(c)) stop(c)
    })
    es.addEventListener('timeout', () => stop(undefined))
    es.onerror = () => stop(null)
  })
  let pushed
  do { pushed = await once() } while (pushed === undefined && Date.now() < limit)
  if (pushed) return pushed
  if (pushed === null) {
    let tries = 0
    while (Date.now() < limit) {
      await new Promise((r) => setTimeout(r, tries++ < 12 ? 500 : 1500))
      const body = await client.api('hub/skill-commands')
      const c = (body.commands || []).find((x) => x.id === queued.id)
      if (c && c.status === 'claimed') onStage?.('claimed')
      if (final(c)) return c
    }
  }
  throw new Error('Mesin target belum menjawab. Pastikan pengelolaan skill aktif di sana.')
}

export function useSkillApi(agentId, peerId) {
  const { client } = useDash()
  return useCallback(async (op, skill, content, { wait = true, onStage, timeoutMs = 60000 } = {}) => {
    onStage?.('send')
    const queued = await client.post('hub/skills', { peerId: peerId || '', agentId, op, skill, content: content || '' })
    if (!wait) return queued
    return watchSkillCommand(client, queued, { onStage, timeoutMs })
  }, [client, agentId, peerId])
}

const MANUAL = '__manual__'

export function useElapsed(active) {
  const [n, setN] = useState(0)
  useEffect(() => {
    if (!active) { setN(0); return undefined }
    const t0 = Date.now()
    const id = setInterval(() => setN(Math.floor((Date.now() - t0) / 1000)), 1000)
    return () => clearInterval(id)
  }, [active])
  return n
}

// What is happening with a lazily loaded list: spinner + seconds while it loads
// (the first load on a machine can be slow), the count when ready, a retry on failure.
function LoadState({ what, loading, options, note, onReload }) {
  const secs = useElapsed(loading)
  if (loading) {
    return (
      <span className="pending load-state"><span className="spin" />Memuat {what} dari mesin… {secs} dtk{secs >= 8 ? ' (pemuatan pertama bisa lebih lama)' : ''}</span>
    )
  }
  if (note) return <span className="note err load-state" role="alert">Gagal memuat {what}: {note}{onReload ? <> <button type="button" className="ghost" onClick={onReload}>Muat ulang</button></> : null}</span>
  return <span className="note load-state">{options.length} {what} tersedia{onReload ? <> · <button type="button" className="ghost" onClick={onReload}>Muat ulang</button></> : null}</span>
}

function WaitLine({ active, stage, label }) {
  const secs = useElapsed(active)
  if (!active) return null
  return (
    <p className="pending" role="status">
      <span className="spin" aria-hidden="true" />
      <span>{label} · {STATUS_ID[stage] || 'mengirim'} · {secs} dtk</span>
    </p>
  )
}

function FailedLoad({ children, onRetry }) {
  return (
    <div className="load-fail" role="alert">
      <p className="note err">{children}</p>
      {onRetry ? <button type="button" className="ghost" onClick={onRetry}>Muat ulang</button> : null}
    </div>
  )
}

function Pick({ field, value, options, loading, disabled, onChange }) {
  const known = options.some((o) => o.id === value)
  const [manual, setManual] = useState(false)
  const showText = manual || (value && !known && !loading && options.length === 0)
  const [q, setQ] = useState('')
  const needle = q.trim().toLowerCase()
  const shown = needle ? options.filter((o) => o.id.toLowerCase().includes(needle) || o.name.toLowerCase().includes(needle)) : options
  return (
    <>
      {options.length > 12 ? <input type="search" className="pick-search" placeholder={'Cari di ' + options.length + ' pilihan (mis. grok, xai)…'} value={q} disabled={disabled || loading} onChange={(e) => setQ(e.target.value)} /> : null}
      <select value={showText ? MANUAL : value || ''} disabled={disabled || loading} onChange={(e) => {
        if (e.target.value === MANUAL) { setManual(true); return }
        setManual(false); onChange(e.target.value)
      }}>
        <option value="">{loading ? 'Memuat daftar…' : '(tidak diubah)'}</option>
        {value && !known ? <option value={value}>{value} (saat ini)</option> : null}
        {shown.map((o) => <option key={o.id} value={o.id}>{o.name === o.id ? o.id : o.name + ' · ' + o.id}</option>)}
        {needle && shown.length === 0 ? <option disabled value="__none">Tidak ada yang cocok dengan “{q}”</option> : null}
        <option value={MANUAL}>Lainnya (ketik sendiri)…</option>
      </select>
      {showText ? <input type="text" value={value || ''} disabled={disabled} placeholder={field.hint || 'ketik nilai'} onChange={(e) => onChange(e.target.value)} /> : null}
    </>
  )
}

const MAX_FALLBACKS = 5

// One fallback: a provider and a model, with the model list loaded only for that provider.
function ChainRow({ entry, index, count, providers, loadModels, disabled, onChange, onMove, onRemove, onInstall }) {
  const [m, setM] = useState({ loading: false, options: [] })
  useEffect(() => {
    if (!entry.provider) { setM({ loading: false, options: [] }); return undefined }
    let live = true
    setM({ loading: true, options: [] })
    loadModels(entry.provider).then((o) => live && setM({ loading: false, options: o }))
      .catch((e) => live && setM({ loading: false, options: [], note: e && e.message ? e.message : String(e) }))
    return () => { live = false }
  }, [entry.provider])
  const known = providers.options.some((o) => o.connected !== undefined)
  const sel = providers.options.find((o) => o.id === entry.provider)
  const opts = providers.options.map((o) => (o.connected ? { ...o, name: '✓ ' + o.name } : o))
  return (
    <div className="chain-row">
      <span className="chain-n">{index + 1}</span>
      <div className="chain-pick">
        <Pick field={{ hint: 'id penyedia' }} value={entry.provider} options={opts} loading={providers.loading} disabled={disabled} onChange={(v) => onChange({ provider: v, model: '' })} />
        {entry.provider ? (
          <>
            <Pick field={{ hint: 'id model' }} value={entry.model} options={m.options} loading={m.loading} disabled={disabled} onChange={(v) => onChange({ model: v })} />
            <LoadState what={'model ' + entry.provider} loading={m.loading} options={m.options} note={m.note} />
          </>
        ) : null}
        {known && entry.provider && !(sel && sel.connected) ? (
          <span className="note err">Agent ini belum punya login atau kunci untuk {entry.provider}. Cadangan tidak akan jalan sebelum dipasang. <button type="button" className="ghost" onClick={onInstall}>Pasang model…</button></span>
        ) : null}
      </div>
      {disabled ? null : (
        <span className="chain-acts">
          <button type="button" className="ghost" disabled={index === 0} title="Naikkan" onClick={() => onMove(-1)}>↑</button>
          <button type="button" className="ghost" disabled={index === count - 1} title="Turunkan" onClick={() => onMove(1)}>↓</button>
          <button type="button" className="ghost" title="Hapus" onClick={onRemove}>✕</button>
        </span>
      )}
    </div>
  )
}

// The ordered fallback list: tried top to bottom when the main model fails.
function ChainEditor({ value, providers, loadModels, disabled, onChange, onInstall }) {
  let list = []
  try { list = value ? JSON.parse(value) : [] } catch { list = [] }
  const emit = (l) => onChange(l.length ? JSON.stringify(l) : '')
  const move = (i, d) => { const l = list.slice(); const [x] = l.splice(i, 1); l.splice(i + d, 0, x); emit(l) }
  const ready = list.filter((x) => x.provider && x.model)
  return (
    <div className="chain">
      {list.length === 0 ? <p className="note">Belum ada model cadangan. Kalau model utama gagal, agent berhenti dengan error.</p> : null}
      {list.map((e, i) => (
        <ChainRow key={i} entry={e} index={i} count={list.length} providers={providers} loadModels={loadModels} disabled={disabled} onInstall={onInstall}
          onChange={(p) => emit(list.map((x, j) => (j === i ? { ...x, ...p } : x)))} onMove={(d) => move(i, d)} onRemove={() => emit(list.filter((_, j) => j !== i))} />
      ))}
      {!disabled && list.length < MAX_FALLBACKS ? <button type="button" className="ghost" onClick={() => emit([...list, { provider: '', model: '' }])}>+ Tambah model cadangan</button> : null}
      {ready.length < list.length ? <span className="note err">Lengkapi penyedia dan model di tiap baris sebelum menyimpan.</span> : null}
      <span className="note">Dicoba berurutan dari atas, maksimal {MAX_FALLBACKS}. Penyedia boleh berbeda dari model utama.</span>
    </div>
  )
}

function ModelAccounts({ providers, oauth, current }) {
  const options = providers.options || []
  const known = options.some((o) => o.connected !== undefined)
  if (providers.loading) return <p className="note">Memeriksa akun penyedia…</p>
  if (!known && oauth.length === 0) return null
  const signed = options.filter((o) => o.connected)
  const waiting = oauth.filter((o) => !options.some((p) => p.connected && (p.id === o.id || p.id === o.id.replace(/-oauth$/, '') || o.id === p.id + '-oauth')))
  return (
    <div className="field">
      <span>Akun model</span>
      <p className="note">Ini dibaca dari mesin, bukan dari layar login. Muat ulang tetap menampilkan akun yang benar-benar tersimpan.</p>
      {current ? <p className="note">Penyedia yang dipilih di formulir: <b>{current}</b>{options.some((o) => o.id === current && o.connected) ? ' · sudah masuk' : known ? ' · belum tercatat sebagai akun tersambung' : ''}.</p> : null}
      {signed.length === 0 && waiting.length === 0 ? <p className="note">Belum ada akun penyedia yang tersimpan.</p> : (
        <ul className="list">
          {signed.map((o) => <li key={o.id} className="row"><span><strong>{o.name || o.id}</strong><small className="block">{o.id}</small></span><span className="pill ok">Sudah masuk</span></li>)}
          {waiting.map((o) => <li key={o.id} className="row"><span><strong>{o.name || o.id}</strong><small className="block">{o.id}</small></span><span className="pill warn">Belum masuk</span></li>)}
        </ul>
      )}
    </div>
  )
}

function ChatRouting({ data, runtime, canManage, busy, rt, setRt, changeRoute, onChannels }) {
  const chat = data.chat || (runtime === 'openclaw' ? { kind: 'binding' } : runtime === 'hermes' ? { kind: 'allow' } : { kind: 'none' })
  if (chat.kind === 'binding' && data.scope) {
    return (
      <div className="field">
        <span>Siapa yang boleh chat dengan agent ini</span>
        <p className="note">{chat.note || 'Tiap agent OpenClaw punya routing sendiri: channel, akun, dan nomor atau id.'}</p>
        {(data.bindings || []).length === 0 ? <p className="note">Belum ada routing: agent ini tidak menerima pesan dari channel mana pun.</p> : (
          <ul className="plain">{data.bindings.map((b) => (
            <li key={b.key}><code>{b.channel}{b.accountId ? ' · akun ' + b.accountId : ''}{b.peerId ? ' · ' + b.peerKind + ' ' + b.peerId : ''}</code>
              {canManage ? <> <button type="button" className="ghost" disabled={busy || !rt.ok} title={rt.ok ? '' : 'Centang konfirmasi di bawah dulu'} onClick={() => changeRoute(b.key, true)}>Lepas</button></> : null}</li>
          ))}</ul>
        )}
        {canManage ? (
          <>
            <div className="row">
              <select value={rt.channel} onChange={(e) => setRt({ ...rt, channel: e.target.value })}>
                <option value="">{(data.channels || []).length === 0 ? '— belum ada channel terhubung —' : '— pilih channel —'}</option>
                {(data.channels || []).map((c) => <option key={c} value={c}>{c}</option>)}
              </select>
              <select value={rt.kind} onChange={(e) => setRt({ ...rt, kind: e.target.value })}><option value="direct">kontak (direct)</option><option value="group">grup</option><option value="channel">channel</option></select>
              <input placeholder="nomor / id, mis. +62812…" value={rt.peer} onChange={(e) => setRt({ ...rt, peer: e.target.value.trim() })} />
              <input placeholder="akun (opsional)" value={rt.account} onChange={(e) => setRt({ ...rt, account: e.target.value.trim() })} />
            </div>
            <label className="callout warn"><input type="checkbox" checked={rt.ok} onChange={(e) => setRt({ ...rt, ok: e.target.checked })} /> Saya paham routing menentukan siapa dilayani agent mana; salah ubah bisa memutus percakapan nyata. Perubahan dicatat di audit log, dan gateway mungkin perlu dimulai ulang agar berlaku.</label>
            <div className="actions">{onChannels ? <button type="button" className="ghost" onClick={onChannels}>Hubungkan channel baru…</button> : null}<button type="button" className="primary" disabled={busy || !rt.ok || !rt.channel || (!rt.peer && !rt.account)} onClick={() => changeRoute(rt.channel + '|' + rt.account + '|' + (rt.peer ? rt.kind + ':' + rt.peer : ''), false)}>Tambah routing</button></div>
          </>
        ) : null}
      </div>
    )
  }
  if (chat.kind === 'allow') {
    return (
      <div className="field">
        <span>Siapa yang boleh chat</span>
        <p className="note">{chat.note || 'Daftar id ada di Channel komunikasi, pada kartu channel yang tersambung.'}</p>
        {onChannels ? <div className="actions"><button type="button" className="ghost" onClick={onChannels}>Buka channel komunikasi</button></div> : null}
      </div>
    )
  }
  return (
    <div className="field">
      <span>Siapa yang boleh chat</span>
      <p className="note">{chat.note || 'Runtime ini belum punya routing chat.'}</p>
    </div>
  )
}

function ConfigView({ agentId, peerId, runtime, canManage, onBack, initialTab, onTab, onChannels }) {
  const { showError, showOk } = useDash()
  const call = useSkillApi(agentId, peerId)
  const callRef = useRef(call)
  callRef.current = call
  const [tab, setTab] = useState(initialTab || 'form')
  function pickTab(next) {
    setTab(next)
    if (onTab) onTab(next)
  }
  useEffect(() => {
    if (initialTab) setTab((current) => (current === initialTab ? current : initialTab))
  }, [initialTab])
  const [state, setState] = useState({ loading: true })
  const [stage, setStage] = useState('send')
  const [vals, setVals] = useState({})
  const [risk, setRisk] = useState(false)
  const [busy, setBusy] = useState(false)
  const [opError, setOpError] = useState('')
  const [opStage, setOpStage] = useState('send')
  const [rawStage, setRawStage] = useState('send')
  const [providers, setProviders] = useState({ loading: true, options: [] })
  const [prov, setProv] = useState('')
  const [models, setModels] = useState({ loading: false, options: [] })
  const modelCache = useRef(new Map())
  const [reloadN, setReloadN] = useState(0)
  const [raw, setRaw] = useState({ loading: false })
  const [rawText, setRawText] = useState('')
  const [rawOk, setRawOk] = useState(false)
  const [inst, setInst] = useState({ provider: '', label: '', key: '' })
  const [fp, setFp] = useState('')
  const [login, setLogin] = useState(null)
  const [loginCode, setLoginCode] = useState('')
  const [loginProv, setLoginProv] = useState('')
  const [rt, setRt] = useState({ channel: '', account: '', kind: 'direct', peer: '', ok: false })
  const loginLive = useRef(true)
  useEffect(() => () => { loginLive.current = false }, [])

  const load = useCallback(() => {
    setState({ loading: true })
    setStage('send')
    callRef.current('config-get', 'config', '', { onStage: setStage }).then((r) => {
      if (r.status !== 'done') { setState({ error: r.message || 'Gagal membaca konfigurasi' }); return }
      const d = JSON.parse(r.content || '{}')
      const v = {}
      for (const f of d.fields || []) v[f.key] = f.value === undefined ? '' : String(f.value)
      setVals(v); setRisk(false); setState({ data: d })
      const pf = (d.fields || []).find((f) => f.pick === 'provider')
      const mf = (d.fields || []).find((f) => f.pick === 'model')
      const cur = pf && pf.value ? String(pf.value) : mf && mf.value && String(mf.value).includes('/') ? String(mf.value).split('/')[0] : ''
      setProv(cur)
    }).catch((e) => setState({ error: e && e.message ? e.message : String(e) }))
  }, [])
  useEffect(() => { load() }, [load])

  const errText = (e) => (e && e.message ? e.message : String(e))
  useEffect(() => {
    let live = true
    setProviders((p) => ({ loading: true, options: p.options }))
    callRef.current('config-models', 'config', '', { timeoutMs: 90000 }).then((r) => {
      if (!live) return
      setProviders({ loading: false, options: r.status === 'done' ? (JSON.parse(r.content || '{}').options || []) : [], note: r.status === 'done' ? '' : r.message || 'gagal' })
    }).catch((e) => live && setProviders({ loading: false, options: [], note: errText(e) }))
    return () => { live = false }
  }, [reloadN])
  // Models load lazily, only for the provider in view, and are remembered per provider.
  useEffect(() => {
    if (!state.data) return undefined
    const key = prov || 'anthropic'
    const hit = modelCache.current.get(key)
    if (hit) { setModels({ loading: false, options: hit }); return undefined }
    let live = true
    setModels({ loading: true, options: [] })
    callRef.current('config-models', 'config', JSON.stringify({ provider: key }), { timeoutMs: 90000 }).then((r) => {
      if (!live) return
      if (r.status !== 'done') { setModels({ loading: false, options: [], note: r.message || 'gagal' }); return }
      const o = JSON.parse(r.content || '{}').options || []
      modelCache.current.set(key, o)
      setModels({ loading: false, options: o })
    }).catch((e) => live && setModels({ loading: false, options: [], note: errText(e) }))
    return () => { live = false }
  }, [prov, Boolean(state.data), reloadN])
  const reloadLists = () => { modelCache.current.clear(); setReloadN((n) => n + 1) }
  const loadModels = useCallback((key) => {
    const hit = modelCache.current.get(key)
    if (hit) return Promise.resolve(hit)
    return callRef.current('config-models', 'config', JSON.stringify({ provider: key }), { timeoutMs: 90000 }).then((r) => {
      if (r.status !== 'done') throw new Error(r.message || 'gagal')
      const o = JSON.parse(r.content || '{}').options || []
      modelCache.current.set(key, o)
      return o
    })
  }, [])

  const loadRaw = useCallback(() => {
    setRaw({ loading: true })
    setRawStage('send')
    callRef.current('config-raw-get', 'config', '', { onStage: setRawStage }).then((r) => {
      if (r.status !== 'done') { setRaw({ error: r.message || 'Gagal membaca file' }); return }
      setRawText(r.content || ''); setRawOk(false); setRaw({ ok: true, original: r.content || '' })
    }).catch((e) => setRaw({ error: e && e.message ? e.message : String(e) }))
  }, [])
  useEffect(() => { if (tab === 'raw' && !raw.ok && !raw.loading && !raw.error) loadRaw() }, [tab])

  const fields = state.data ? state.data.fields : []
  const patch = {}
  let risky = false
  let incomplete = false
  for (const f of fields) {
    const cur = vals[f.key] === undefined ? '' : vals[f.key]
    const old = f.value === undefined ? '' : String(f.value)
    if (cur === old || (cur === '' && !f.clearable && f.type !== 'chain')) continue
    patch[f.key] = f.type === 'int' ? Number(cur) : f.type === 'bool' ? cur === 'true' : cur
    if ((f.risky || []).includes(cur)) risky = true
    if (f.type === 'chain' && cur !== '') {
      try { if (JSON.parse(cur).some((x) => !x.provider || !x.model)) incomplete = true } catch { incomplete = true }
    }
  }
  const dirty = Object.keys(patch).length > 0
  if (risky) patch.confirmRisk = true
  const set = (k, v) => setVals((p) => ({ ...p, [k]: v }))
  // Changing the provider re-points the base URL at that provider's own address
  // (or clears it so the agent uses the provider's default); it stays editable.
  const urlField = fields.find((f) => f.clearable)
  function pickProviderUrl(id) {
    if (!urlField) return
    const o = providers.options.find((x) => x.id === id)
    if (o) set(urlField.key, o.baseUrl || '')
  }

  async function save() {
    setBusy(true)
    setOpError('')
    setOpStage('send')
    try {
      const r = await call('config-put', 'config', JSON.stringify(patch), { onStage: setOpStage })
      if (r.status !== 'done') throw new Error(r.message || 'Gagal menyimpan konfigurasi')
      showOk('Konfigurasi disimpan (' + r.message + ').')
      load()
    } catch (e) {
      const msg = e && e.message ? e.message : String(e)
      setOpError(msg)
      showError(msg)
    } finally { setBusy(false) }
  }
  async function changeRoute(key, remove) {
    setBusy(true)
    setOpError('')
    setOpStage('send')
    try {
      const r = await call('config-put', 'config', JSON.stringify({ [remove ? 'bindRemove' : 'bindAdd']: key, confirmRisk: true }), { onStage: setOpStage })
      if (r.status !== 'done') throw new Error(r.message || 'Gagal mengubah routing')
      showOk(remove ? 'Routing dilepas.' : 'Routing ditambahkan.')
      setRt({ channel: '', account: '', kind: 'direct', peer: '', ok: false })
      load()
    } catch (e) {
      const msg = e && e.message ? e.message : String(e)
      setOpError(msg)
      showError(msg)
    } finally { setBusy(false) }
  }
  async function saveRaw() {
    setBusy(true)
    setOpError('')
    setOpStage('send')
    try {
      const r = await call('config-raw-put', 'config', rawText, { onStage: setOpStage })
      if (r.status !== 'done') throw new Error(r.message || 'Gagal menyimpan file')
      showOk('File konfigurasi disimpan (' + r.message + ').')
      setRaw({}); load()
    } catch (e) {
      const msg = e && e.message ? e.message : String(e)
      setOpError(msg)
      showError(msg)
    } finally { setBusy(false) }
  }
  async function installModel() {
    setBusy(true)
    setOpError('')
    setOpStage('send')
    try {
      const k = await call('secret-key', 'config', '', { onStage: setOpStage })
      if (k.status !== 'done') throw new Error(k.message || 'Mesin tidak mengembalikan kunci enkripsi')
      const info = JSON.parse(k.content || '{}')
      setFp(info.fingerprint || '')
      const r = await call('model-install', 'config', JSON.stringify({ provider: inst.provider.trim(), label: inst.label.trim(), apiKey: inst.key, publicKey: info.publicKey }), { onStage: setOpStage })
      if (r.status !== 'done') throw new Error(r.message || 'Gagal memasang model')
      setInst({ provider: '', label: '', key: '' })
      showOk('Kunci terpasang: ' + r.message)
    } catch (e) {
      const msg = e && e.message ? e.message : String(e)
      setOpError(msg)
      showError(msg)
    } finally { setBusy(false); setInst((p) => ({ ...p, key: '' })) }
  }
  const oauthList = state.data && state.data.oauth ? state.data.oauth : []
  const loginProvider = oauthList.length > 0 ? loginProv : inst.provider.trim()
  async function startLogin() {
    setBusy(true)
    setOpError('')
    setOpStage('send')
    try {
      const r = await call('model-login', 'config', JSON.stringify({ provider: loginProvider, ...(inst.label.trim() ? { label: inst.label.trim() } : {}) }), { onStage: setOpStage })
      if (r.status !== 'done') throw new Error(r.message || 'Gagal memulai login')
      let d = JSON.parse(r.content || '{}')
      setLogin(d)
      setBusy(false)
      const until = Date.now() + 10 * 60 * 1000
      while (loginLive.current && d.status === 'waiting' && Date.now() < until) {
        await new Promise((ok) => setTimeout(ok, 4000))
        const p = await call('model-login', 'config', JSON.stringify({ loginId: d.loginId }), { onStage: setOpStage })
        if (p.status !== 'done') throw new Error(p.message || 'Gagal memeriksa login')
        d = JSON.parse(p.content || '{}')
        if (loginLive.current) setLogin(d)
      }
      if (d.status === 'done') { showOk(d.message); reloadLists() }
      else if (d.status === 'failed') showError(d.message)
    } catch (e) {
      setLogin(null)
      const msg = e && e.message ? e.message : String(e)
      setOpError(msg)
      showError(msg)
    } finally { setBusy(false) }
  }
  async function sendLoginCode() {
    setBusy(true)
    setOpError('')
    setOpStage('send')
    try {
      const r = await call('model-login', 'config', JSON.stringify({ loginId: login.loginId, code: loginCode.trim() }), { onStage: setOpStage })
      if (r.status !== 'done') throw new Error(r.message || 'Kode ditolak')
      setLoginCode('')
      setLogin(JSON.parse(r.content || '{}'))
    } catch (e) {
      const msg = e && e.message ? e.message : String(e)
      setOpError(msg)
      showError(msg)
    } finally { setBusy(false) }
  }
  const rawDirty = raw.ok && rawText !== raw.original
  const hasProvField = fields.some((f) => f.pick === 'provider')

  return (
    <Modal title={'Konfigurasi · ' + agentId} onClose={onBack} busy={busy} wide>
      <div className="stack">
        <div className="md-bar">
          <span className="tabs"><button type="button" className={tab === 'form' ? 'primary' : 'ghost'} onClick={() => pickTab('form')}>Formulir</button><button type="button" className={tab === 'route' ? 'primary' : 'ghost'} onClick={() => pickTab('route')}>Routing</button><button type="button" className={tab === 'raw' ? 'primary' : 'ghost'} onClick={() => pickTab('raw')}>File lengkap</button><button type="button" className={tab === 'install' ? 'primary' : 'ghost'} onClick={() => pickTab('install')}>Pasang model</button></span>
        </div>
        {state.loading ? <SkillProgress stage={stage} steps={CONFIG_STEPS} /> : null}
        {state.error ? <FailedLoad onRetry={load}>{state.error}</FailedLoad> : null}
        {opError ? <FailedLoad>{opError}</FailedLoad> : null}
        {busy ? <WaitLine active={busy} stage={opStage} label="Menunggu mesin target" /> : null}
        {tab === 'form' && state.data ? (
          <>
            <p className="note">File: {state.data.file}{state.data.exists ? '' : ' (belum ada, akan dibuat)'} · cadangan otomatis sebelum menulis. Pengaturan lain ada di tab “File lengkap”.</p>
            <ModelAccounts providers={providers} oauth={state.data.oauth || []} current={vals.provider || ''} />
            <p className="note">Yang sedang dipakai: {fields.filter((f) => vals[f.key]).slice(0, 6).map((f) => f.label + ': ' + String(vals[f.key]).slice(0, 80)).join(' · ') || 'belum ada nilai tersimpan'}.</p>
            {!hasProvField && providers.options.length > 1 ? (
              <label className="field"><span>Penyedia model (untuk memfilter daftar)</span>
                <select value={prov} onChange={(e) => setProv(e.target.value)}>
                  <option value="">(pilih penyedia)</option>
                  {providers.options.map((o) => <option key={o.id} value={o.id}>{o.name === o.id ? o.id : o.name + ' · ' + o.id}</option>)}
                </select>
              </label>
            ) : null}
            {fields.map((f) => f.type === 'chain' ? (
              <div key={f.key} className="field">
                <span>{f.label}</span>
                <ChainEditor value={vals[f.key] || ''} providers={providers} loadModels={loadModels} disabled={!canManage} onChange={(v) => set(f.key, v)} onInstall={() => pickTab('install')} />
              </div>
            ) : (
              <label key={f.key} className="field">
                <span>{f.label}{f.inherited !== undefined && !vals[f.key] ? <em className="note"> · memakai bawaan gateway: {String(f.inherited)}</em> : null}</span>
                {f.pick === 'provider' ? (
                  <><Pick field={f} value={vals[f.key]} options={providers.options} loading={providers.loading} disabled={!canManage} onChange={(v) => { set(f.key, v); setProv(v); pickProviderUrl(v) }} />
                  <LoadState what="penyedia" loading={providers.loading} options={providers.options} note={providers.note} onReload={reloadLists} /></>
                ) : f.pick === 'model' ? (
                  <><Pick field={f} value={vals[f.key]} options={models.options} loading={models.loading} disabled={!canManage} onChange={(v) => set(f.key, v)} /><LoadState what={'model' + (prov ? ' ' + prov : '')} loading={models.loading} options={models.options} note={models.note} onReload={reloadLists} /></>
                ) : f.type === 'enum' || f.type === 'bool' ? (
                  <select value={vals[f.key] || ''} disabled={!canManage} onChange={(e) => set(f.key, e.target.value)}>
                    <option value="">(tidak diubah)</option>
                    {f.type === 'bool' ? [<option key="t" value="true">ya</option>, <option key="f" value="false">tidak</option>] : [...f.options, ...(f.risky || [])].map((o) => <option key={o} value={o}>{(f.risky || []).includes(o) ? '⚠ ' + o + ' (menurunkan keamanan)' : o}</option>)}
                  </select>
                ) : (
                  <input type={f.type === 'int' ? 'number' : 'text'} min={f.min} max={f.max} value={vals[f.key] || ''} disabled={!canManage} placeholder={f.hint || ''} onChange={(e) => set(f.key, e.target.value)} />
                )}
              </label>
            ))}
            {risky ? <label className="callout warn"><input type="checkbox" checked={risk} onChange={(e) => setRisk(e.target.checked)} /> Saya paham nilai bertanda ⚠ mematikan kontrol keamanan agent ini dan perubahan ini dicatat di audit log.</label> : null}
            <div className="actions">
              <button type="button" className="ghost" onClick={onBack}>Kembali</button>
              {canManage ? <button type="button" className="primary" disabled={!dirty || busy || incomplete || (risky && !risk)} onClick={save}>{busy ? 'Menyimpan…' : 'Simpan perubahan'}</button> : null}
            </div>
          </>
        ) : null}
        {tab === 'route' && state.data ? (
          <ChatRouting data={state.data} runtime={runtime} canManage={canManage} busy={busy} rt={rt} setRt={setRt} changeRoute={changeRoute} onChannels={onChannels} />
        ) : null}
        {tab === 'install' ? (
          <>
            <p className="note">Kunci API dienkripsi di dashboard dengan kunci publik mesin target; Hub dan database hanya melihat teks sandi. Kunci ditulis ke penyimpanan kredensial agent dan tidak akan ditampilkan lagi. Atau masuk dengan akun penyedia (OAuth) tanpa kunci. Kunci: Hermes, Codex, OpenClaw. Login OAuth: Hermes, Codex, Claude, OpenClaw.{fp ? ' Sidik jari kunci mesin: ' + fp : ''}</p>
            <ModelAccounts providers={providers} oauth={oauthList} current={inst.provider.trim()} />
            <label>Penyedia
              <input list="inst-providers" value={inst.provider} disabled={!canManage || busy} placeholder="mis. openrouter" onChange={(e) => setInst((p) => ({ ...p, provider: e.target.value }))} />
              <datalist id="inst-providers">{providers.options.map((o) => <option key={o.id} value={o.id} />)}</datalist>
              <LoadState what="penyedia" loading={providers.loading} options={providers.options} note={providers.note} onReload={reloadLists} />
            </label>
            {oauthList.length > 0 ? (
              <label>Penyedia untuk login OAuth
                <select value={loginProv} disabled={!canManage || busy} onChange={(e) => setLoginProv(e.target.value)}>
                  <option value="">(pilih penyedia yang mendukung OAuth)</option>
                  {oauthList.map((o) => <option key={o.id} value={o.id}>{o.name} · {o.id}</option>)}
                </select>
                <span className="note">Tidak semua penyedia punya OAuth. Yang lain (mis. xai biasa, openrouter) dipasang dengan kunci API di atas.</span>
              </label>
            ) : null}
            <label>Label (opsional)
              <input value={inst.label} disabled={!canManage || busy} maxLength={64} onChange={(e) => setInst((p) => ({ ...p, label: e.target.value }))} />
            </label>
            <label>Kunci API
              <input type="password" autoComplete="off" spellCheck={false} value={inst.key} disabled={!canManage || busy} onChange={(e) => setInst((p) => ({ ...p, key: e.target.value }))} />
            </label>
            <div className="actions">
              <button type="button" className="ghost" onClick={onBack}>Kembali</button>
              {canManage ? <button type="button" className="primary" disabled={busy || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(inst.provider.trim()) || inst.key.length < 8} onClick={installModel}>{busy ? 'Memasang…' : 'Pasang kunci'}</button> : null}
              {canManage ? <button type="button" className="ghost" disabled={busy || (login && login.status === 'waiting') || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(loginProvider)} onClick={startLogin}>Login dengan akun penyedia (OAuth)</button> : null}
            </div>
            {login ? (
              <div className={'callout ' + (login.status === 'failed' ? 'warn' : '')}>
                {login.status === 'waiting' ? (
                  <>
                    <p>Buka alamat ini di browser Anda, lalu setujui akses{login.code ? <> dengan kode <b>{login.code}</b></> : null}:</p>
                    <p><a href={login.url} target="_blank" rel="noopener noreferrer">{login.url}</a></p>
                    {login.needsCode || login.hint === 'callback' || login.hint === 'code' ? (
                      <p className="note">{login.hint === 'callback' || login.needsCode
                        ? 'Jika browser gagal membuka 127.0.0.1, atau halaman menampilkan kode, tempel URL lengkap dari bilah alamat atau kode itu di sini. Ini berlaku untuk Claude subscription dan login model lain yang callback-nya ada di mesin agent.'
                        : 'Tempel kode yang ditampilkan halaman penyedia.'}{' '}
                        <input type="text" autoComplete="off" spellCheck={false} placeholder={login.hint === 'code' && login.hint !== 'callback' ? 'kode dari halaman' : 'http://127.0.0.1:…/callback?code=… atau kode'} value={loginCode} disabled={busy} onChange={(e) => setLoginCode(e.target.value)} />{' '}
                        <button type="button" className="primary" disabled={busy || loginCode.trim().length < 4} onClick={sendLoginCode}>Kirim</button>
                      </p>
                    ) : null}
                    {login.hint === 'client' ? <p className="note">Penyedia ini tidak mendaftarkan aplikasi OAuth sendiri. Buat OAuth App-nya, atau gunakan kunci API di atas.</p> : null}
                    {login.hint === 'token' ? <p className="note">Penyedia ini meminta token atau kunci. Isi kolom kunci API di atas, bukan login browser.</p> : null}
                    <p className="note">Menunggu persetujuan… halaman ini memeriksa otomatis. Token disimpan langsung oleh agent di mesin target, tidak lewat dashboard.</p>
                  </>
                ) : <p>{login.message}</p>}
              </div>
            ) : null}
          </>
        ) : null}
        {tab === 'raw' ? (
          <>
            {raw.loading ? <SkillProgress stage={rawStage} steps={RAW_STEPS} /> : null}
            {raw.error ? <FailedLoad onRetry={loadRaw}>{raw.error}</FailedLoad> : null}
            {raw.ok ? (
              <>
                <p className="note">Seluruh isi file. Nilai rahasia (kunci API, token) disembunyikan sebagai <code>__KEPT_SECRET_n__</code>; biarkan apa adanya agar tetap tersimpan, atau timpa dengan nilai baru. Sintaks diperiksa dan cadangan dibuat sebelum menulis.</p>
                <textarea className="raw-edit" spellCheck={false} value={rawText} disabled={!canManage} onChange={(e) => setRawText(e.target.value)} rows={22} />
                <label className="callout warn"><input type="checkbox" checked={rawOk} onChange={(e) => setRawOk(e.target.checked)} /> Saya paham ini mengganti seluruh file konfigurasi agent dan dicatat di audit log.</label>
              </>
            ) : null}
            <div className="actions">
              <button type="button" className="ghost" onClick={onBack}>Kembali</button>
              {raw.ok ? <button type="button" className="ghost" disabled={!rawDirty || busy} onClick={() => setRawText(raw.original)}>Batalkan perubahan</button> : null}
              {canManage && raw.ok ? <button type="button" className="primary" disabled={!rawDirty || !rawOk || busy} onClick={saveRaw}>{busy ? 'Menyimpan…' : 'Simpan file'}</button> : null}
            </div>
          </>
        ) : null}
      </div>
    </Modal>
  )
}

function Editor({ agentId, peerId, runtime, initial, onBack, onSaved }) {
  const { showError, showOk } = useDash()
  const call = useSkillApi(agentId, peerId)
  const editing = Boolean(initial)
  const [name, setName] = useState(initial ? initial.name : '')
  const [content, setContent] = useState(initial ? initial.content : '')
  const [tab, setTab] = useState('write')
  const [busy, setBusy] = useState(false)
  const area = useRef(null)
  const nameOk = SKILL_NAME.test(name)
  const split = splitFrontmatter(content)
  const frontOk = content.startsWith('---\n') && split.meta.some(([k, v]) => k === 'name' && v === name)
  const sizeOk = new TextEncoder().encode(content).length <= MAX_CONTENT
  const problem = !nameOk ? (name ? 'Nama hanya boleh huruf kecil, angka, dan tanda minus (maks 64).' : '') : !content ? '' : !frontOk ? 'Isi harus diawali front matter (---) yang memuat name: ' + name + '.' : !sizeOk ? 'Isi melebihi 16 KiB.' : ''

  function onName(v) {
    setName(v)
    if (!editing && (content === '' || content === template(name)) && SKILL_NAME.test(v)) setContent(template(v))
  }
  function apply(fn) {
    const el = area.current
    if (!el) return
    const { selectionStart: a, selectionEnd: b } = el
    const sel = content.slice(a, b)
    const t = fn(sel)
    const insert = t.before + (sel || t.ph) + t.after
    setContent(content.slice(0, a) + insert + content.slice(b))
    setTab('write')
    requestAnimationFrame(() => { el.focus(); el.setSelectionRange(a + t.before.length, a + t.before.length + (sel || t.ph).length) })
  }
  async function save() {
    setBusy(true)
    try {
      const r = await call('put', name, content)
      if (r.status !== 'done') throw new Error(r.message || 'Gagal menyimpan skill')
      showOk('Skill "' + name + '" tersimpan (' + r.message + ').')
      onSaved()
    } catch (error) {
      showError(error.message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal title={(editing ? 'Edit skill · ' : 'Skill baru · ') + agentId} onClose={onBack} busy={busy} wide>
      <div className="stack">
        <label className="field">Nama skill
          <input value={name} maxLength={64} disabled={editing} placeholder="contoh: ringkas-rapat" onChange={(e) => onName(e.target.value)} />
        </label>
        <div className="md-bar">
          <div className="tabs">
            <button type="button" className={'tab' + (tab === 'write' ? ' on' : '')} onClick={() => setTab('write')}>Tulis</button>
            <button type="button" className={'tab' + (tab === 'preview' ? ' on' : '')} onClick={() => setTab('preview')}>Pratinjau</button>
            <button type="button" className={'tab' + (tab === 'split' ? ' on' : '')} onClick={() => setTab('split')}>Berdampingan</button>
          </div>
          {tab !== 'preview' ? (
            <div className="md-tools">
              {TOOLS.map(([label, title, fn]) => <button key={title} type="button" className="ghost small" title={title} onClick={() => apply(fn)}>{label}</button>)}
            </div>
          ) : null}
        </div>
        <div className={'md-pane' + (tab === 'split' ? ' split' : '')}>
          {tab !== 'preview' ? <textarea ref={area} className="md-edit" rows={16} spellCheck={false} value={content} onChange={(e) => setContent(e.target.value)} /> : null}
          {tab !== 'write' ? <MarkdownPreview text={content} /> : null}
        </div>
        {problem ? <p className="note bad">{problem}</p> : <p className="note">{new TextEncoder().encode(content).length} / {MAX_CONTENT} byte · {runtime || ''}</p>}
        <p className="note">Skill yang berupa symlink (dibagi dengan alat lain) tidak ditimpa. Ditulis oleh mesin target dalam ±15 detik.</p>
        <div className="actions">
          <button type="button" className="ghost" disabled={busy} onClick={onBack}>Batal</button>
          <button type="button" className="primary" disabled={busy || !nameOk || !frontOk || !sizeOk} onClick={save}>{busy ? 'Menyimpan…' : 'Simpan skill'}</button>
        </div>
      </div>
    </Modal>
  )
}

const STEPS = [['send', 'Mengirim perintah ke Hub'], ['pending', 'Menunggu mesin target'], ['claimed', 'Membaca isi skill'], ['done', 'Menyiapkan tampilan']]
const CONFIG_STEPS = [['send', 'Mengirim permintaan ke Hub'], ['pending', 'Menunggu mesin target'], ['claimed', 'Membaca konfigurasi di mesin'], ['done', 'Menyiapkan formulir']]
const RAW_STEPS = [['send', 'Mengirim permintaan ke Hub'], ['pending', 'Menunggu mesin target'], ['claimed', 'Membaca file di mesin'], ['done', 'Menyiapkan editor']]

// Real stages of the request (no byte count exists: the body arrives in one piece).
function SkillProgress({ stage, steps = STEPS }) {
  const [secs, setSecs] = useState(0)
  useEffect(() => {
    const t0 = Date.now()
    const t = setInterval(() => setSecs(Math.floor((Date.now() - t0) / 1000)), 500)
    return () => clearInterval(t)
  }, [])
  const at = Math.max(0, steps.findIndex((x) => x[0] === stage))
  return (
    <div className="skill-progress" role="status" aria-live="polite">
      <div className="bar"><span style={{ width: ((at + 1) / steps.length) * 100 + '%' }} /></div>
      <ol>
        {steps.map((x, i) => <li key={x[0]} className={i < at ? 'done' : i === at ? 'now' : ''}>{x[1]}{i === at ? ' … ' + secs + ' dtk' : ''}</li>)}
      </ol>
      {secs >= 8 ? <p className="note">Mesin target lambat menjawab. Pastikan pengelolaan skill aktif di sana.</p> : null}
      <div className="md-skeleton"><i /><i /><i /><i /></div>
    </div>
  )
}

function Viewer({ agentId, peerId, skill, canManage, onBack, onEdit, onDeleted }) {
  const { showError, showOk } = useDash()
  const call = useSkillApi(agentId, peerId)
  const [state, setState] = useState({ loading: true })
  const [stage, setStage] = useState('send')
  const [tab, setTab] = useState('preview')
  const [busy, setBusy] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const callRef = useRef(call)
  callRef.current = call
  useEffect(() => {
    let live = true
    setState({ loading: true })
    setStage('send')
    callRef.current('get', skill.name, '', { onStage: (x) => live && setStage(x) }).then((r) => {
      if (!live) return
      setState(r.status === 'done' ? { content: r.content || '' } : { error: r.message || 'Gagal membaca skill' })
    }).catch((error) => live && setState({ error: error.message }))
    return () => { live = false }
  }, [skill.name, attempt])
  async function remove() {
    setBusy(true)
    try {
      const r = await call('delete', skill.name)
      if (r.status !== 'done') throw new Error(r.message || 'Gagal menghapus skill')
      showOk('Skill "' + skill.name + '" dihapus.')
      onDeleted()
    } catch (error) {
      showError(error.message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal title={skill.name} onClose={onBack} busy={busy} wide>
      <div className="stack">
        {state.loading ? <SkillProgress stage={stage} /> : null}
        {state.error ? <FailedLoad onRetry={() => setAttempt((n) => n + 1)}>{state.error}</FailedLoad> : null}
        {state.content !== undefined ? (
          <>
            <div className="tabs">
              <button type="button" className={'tab' + (tab === 'preview' ? ' on' : '')} onClick={() => setTab('preview')}>Pratinjau</button>
              <button type="button" className={'tab' + (tab === 'source' ? ' on' : '')} onClick={() => setTab('source')}>Markdown</button>
            </div>
            {tab === 'preview' ? <MarkdownPreview text={state.content} /> : <pre className="secret md-source">{state.content}</pre>}
          </>
        ) : null}
        <div className="actions">
          <button type="button" className="ghost" disabled={busy} onClick={onBack}>Kembali</button>
          {canManage && state.content !== undefined ? <button type="button" className="danger" disabled={busy} onClick={remove}>{busy ? 'Menghapus…' : 'Hapus'}</button> : null}
          {canManage && state.content !== undefined ? (new Blob([state.content]).size > MAX_CONTENT
            ? <span className="note">Terlalu besar untuk diedit dari dashboard (maks 16 KiB). Edit di mesin target.</span>
            : <button type="button" className="primary" disabled={busy} onClick={() => onEdit(state.content)}>Edit</button>) : null}
        </div>
      </div>
    </Modal>
  )
}

const SCAN_STEPS = [['send', 'Mengirim perintah ke Hub'], ['pending', 'Menunggu mesin target'], ['claimed', 'Mengunduh dan memindai sumber'], ['done', 'Menyiapkan daftar']]
const INSTALL_STEPS = [['send', 'Mengirim perintah ke Hub'], ['pending', 'Menunggu mesin target'], ['claimed', 'Memasang di mesin target'], ['done', 'Selesai']]

// Guess a skill folder name from a title or path.
function slug(x) {
  return String(x || '').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64)
}

function nameFromSource(src) {
  const parts = src.replace(/^npm:/, '').split(/[/?#]/).filter(Boolean)
  let last = parts[parts.length - 1] || ''
  if (/^skill\.md$/i.test(last) || /^(tree|blob|main|master|HEAD)$/i.test(last)) last = parts[parts.length - 2] || last
  return slug(last.replace(/\.(tgz|tar\.gz|md|git)$/i, '').replace(/@.*$/, ''))
}

function fmtBytes(n) {
  if (n < 1024) return n + ' B'
  if (n < 1048576) return (n / 1024).toFixed(1) + ' KB'
  return (n / 1048576).toFixed(1) + ' MB'
}

// Pasang dari URL: (1) sumber, (2) pilih skill yang ada di dalamnya, (3) pasang satu per satu.
function InstallView({ agentId, peerId, runtime, installed, onBack, onInstalled }) {
  const { client } = useDash()
  const call = useSkillApi(agentId, peerId)
  const [step, setStep] = useState('source') // source | scanning | pick | installing | result
  const [source, setSource] = useState('')
  const [stage, setStage] = useState('send')
  const [found, setFound] = useState(null) // { skills, total, bytes, links }
  const [picked, setPicked] = useState({}) // path -> { on, name }
  const [filter, setFilter] = useState('')
  const [aware, setAware] = useState(false)
  const [results, setResults] = useState([]) // { path, name, state, message }
  const [scanError, setScanError] = useState('')
  const src = source.trim().replace(/#.*$/, '')
  const srcOk = /^(https?:\/\/|npm:)\S{3,}$/.test(src) && src.length <= 1900

  async function scan() {
    setScanError('')
    setStep('scanning'); setStage('send')
    try {
      const c = await call('inspect', 'scan', src, { onStage: setStage, timeoutMs: 15 * 60000 })
      if (c.status !== 'done') { setScanError(c.message || STATUS_ID[c.status] || c.status); setStep('source'); return }
      const data = JSON.parse(c.content || '{}')
      const list = data.skills || []
      const only = list.length === 1
      const next = {}
      for (const sk of list) {
        const base = slug(sk.path ? sk.path.split('/').pop() : '') || slug(sk.name) || nameFromSource(src)
        next[sk.path] = { on: only && !installed.has(base), name: base }
      }
      setFound(data); setPicked(next); setStep('pick')
    } catch (e) { setScanError(e && e.message ? e.message : String(e)); setStep('source') }
  }

  const skills = found ? found.skills : []
  const shown = skills.filter((sk) => !filter || (sk.name + ' ' + sk.path + ' ' + sk.description).toLowerCase().includes(filter.toLowerCase()))
  const chosen = skills.filter((sk) => picked[sk.path] && picked[sk.path].on)
  const names = chosen.map((sk) => picked[sk.path].name)
  const nameBad = (n) => !SKILL_NAME.test(n) || installed.has(n) || names.filter((x) => x === n).length > 1
  const canInstall = chosen.length > 0 && chosen.every((sk) => !nameBad(picked[sk.path].name)) && aware
  const totalBytes = chosen.reduce((a, sk) => a + sk.bytes, 0)
  const setOne = (path, patch) => setPicked((p) => ({ ...p, [path]: { ...p[path], ...patch } }))
  const setMany = (on) => setPicked((p) => {
    const n = { ...p }
    for (const sk of shown) if (!installed.has(n[sk.path].name)) n[sk.path] = { ...n[sk.path], on }
    return n
  })

  async function install() {
    const todo = chosen.map((sk) => ({ path: sk.path, name: picked[sk.path].name, state: 'wait', message: '' }))
    setResults(todo); setStep('installing'); setStage('send')
    const queued = []
    for (let i = 0; i < todo.length; i++) {
      const link = todo[i].path ? src + '#path=' + encodeURI(todo[i].path) : src
      try {
        queued.push(await call('install', todo[i].name, link, { wait: false }))
      } catch (e) {
        todo[i].state = 'fail'
        todo[i].message = e && e.message ? e.message : String(e)
        queued.push(null)
      }
    }
    setResults([...todo])
    let okCount = 0
    for (let i = 0; i < todo.length; i++) {
      if (!queued[i]) continue
      todo[i].state = 'run'
      setResults([...todo])
      try {
        const c = await watchSkillCommand(client, queued[i], { onStage: setStage, timeoutMs: 15 * 60000 })
        todo[i].state = c.status === 'done' ? 'ok' : 'fail'
        todo[i].message = c.message || STATUS_ID[c.status] || ''
        if (c.status === 'done') okCount++
      } catch (e) { todo[i].state = 'fail'; todo[i].message = e.message }
      setResults([...todo])
    }
    setStep('result')
    if (okCount > 0) onInstalled()
  }

  if (step === 'scanning') {
    return (
      <Modal title="Memindai sumber" onClose={() => {}} busy wide>
        <div className="stack">
          <p className="note">{runtime ? runtime + ' · ' : ''}<code>{src}</code></p>
          <SkillProgress stage={stage} steps={SCAN_STEPS} />
        </div>
      </Modal>
    )
  }
  if (step === 'installing' || step === 'result') {
    const done = step === 'result'
    return (
      <Modal title={done ? 'Hasil pemasangan' : 'Memasang skill…'} onClose={done ? onBack : () => {}} busy={!done} wide>
        <div className="stack">
          {done ? null : <SkillProgress stage={stage} steps={INSTALL_STEPS} />}
          <ul className="list install-results">
            {results.map((r) => (
              <li key={r.path || r.name} className={'row res-' + r.state}>
                <span className="res-icon" aria-hidden="true">{r.state === 'ok' ? '✓' : r.state === 'fail' ? '✕' : r.state === 'run' ? '…' : '·'}</span>
                <span><strong>{r.name}</strong>{r.path ? <small> {r.path}</small> : null}
                  <small> {r.state === 'wait' ? 'menunggu' : r.state === 'run' ? 'mengunduh dan memasang…' : r.message}</small></span>
              </li>
            ))}
          </ul>
          {done ? <div className="actions"><button type="button" className="primary" onClick={onBack}>Selesai</button></div> : <p className="note">Jangan tutup jendela ini sampai selesai.</p>}
        </div>
      </Modal>
    )
  }
  if (step === 'pick') {
    // Group by the first folder when the source has several; one flat list otherwise.
    const top = (sk) => (sk.path.includes('/') ? sk.path.split('/')[0] : '')
    const groups = []
    for (const sk of shown) {
      const g = top(sk)
      let grp = groups.find((x) => x.name === g)
      if (!grp) { grp = { name: g, items: [] }; groups.push(grp) }
      grp.items.push(sk)
    }
    const grouped = groups.length > 1 || (groups.length === 1 && groups[0].name !== '')
    const free = (sk) => !installed.has(picked[sk.path].name)
    const toggleGroup = (items, on) => setPicked((p) => {
      const n = { ...p }
      for (const sk of items) if (!installed.has(n[sk.path].name)) n[sk.path] = { ...n[sk.path], on }
      return n
    })
    const row = (sk) => {
      const p = picked[sk.path]
      const have = installed.has(p.name)
      const bad = p.on && nameBad(p.name)
      return (
        <li key={sk.path || '.'} className={'pk-row' + (p.on ? ' on' : '') + (have ? ' have' : '')}>
          <input type="checkbox" className="pk-check" checked={p.on} disabled={have} aria-label={'Pilih ' + sk.name}
            onChange={(e) => setOne(sk.path, { on: e.target.checked })} />
          <div className="pk-body" onClick={() => !have && setOne(sk.path, { on: !p.on })}>
            <div className="pk-title">
              <strong>{sk.name}</strong>
              {have ? <span className="badge">Sudah terpasang</span> : null}
            </div>
            <p className="pk-desc">{sk.description || 'Tanpa deskripsi'}</p>
            <div className="pk-meta">
              <span>{sk.files} berkas</span><span>{fmtBytes(sk.bytes)}</span>
              {sk.path ? <span title={sk.path}>{sk.path}</span> : null}
            </div>
          </div>
          {p.on && !have ? (
            <div className="pk-dest">
              <label>
                <span>Simpan sebagai</span>
                <input value={p.name} aria-invalid={bad} spellCheck={false} autoCapitalize="none" autoCorrect="off" autoComplete="off"
                  onChange={(e) => setOne(sk.path, { name: e.target.value })} />
              </label>
              {bad
                ? <small className="bad">{!SKILL_NAME.test(p.name) ? 'Huruf kecil, angka, tanda minus' : have ? 'Sudah terpasang' : 'Nama kembar'}</small>
                : <small>Huruf kecil, angka, dan tanda minus.</small>}
            </div>
          ) : null}
        </li>
      )
    }
    return (
      <Modal title="Pilih skill yang dipasang" onClose={onBack} wide>
        <div className="pk">
          <p className="note">{runtime ? runtime + ' · ' : ''}<strong>{found.total}</strong> skill ditemukan di <code>{src}</code> · unduhan {fmtBytes(found.bytes)}{found.total > skills.length ? ' · ' + skills.length + ' pertama ditampilkan' : ''}</p>
          <div className="pk-bar">
            <input type="search" value={filter} aria-label="Cari skill" placeholder={'Cari di ' + skills.length + ' skill…'} onChange={(e) => setFilter(e.target.value)} />
            <button type="button" className="ghost small" onClick={() => setMany(true)}>Pilih semua{filter ? ' hasil' : ''}</button>
            <button type="button" className="ghost small" onClick={() => setMany(false)}>Kosongkan</button>
          </div>
          <div className="pk-scroll">
            {groups.map((g) => (
              <section key={g.name || '.'} className="pk-group">
                {grouped ? (
                  <header className="pk-ghead">
                    <strong>{g.name || 'Lainnya'}</strong>
                    <span className="badge">{g.items.filter((sk) => picked[sk.path].on).length}/{g.items.length}</span>
                    <span className="spacer" />
                    <button type="button" className="link small" onClick={() => toggleGroup(g.items, true)}>Semua</button>
                    <button type="button" className="link small" onClick={() => toggleGroup(g.items, false)}>Tidak ada</button>
                  </header>
                ) : null}
                <ul className="pk-list">{g.items.map(row)}</ul>
              </section>
            ))}
            {shown.length === 0 ? <p className="note pk-empty">Tidak ada skill yang cocok dengan “{filter}”.</p> : null}
          </div>
          <div className="callout warn" role="note">
            <strong>Perhatikan sebelum memasang</strong>
            <ul>
              <li>Skill adalah instruksi (kadang disertai skrip) yang dibaca dan dijalankan agent. Sumber tak tepercaya bisa mengarahkan agent melakukan hal berbahaya.</li>
              <li>Hanya folder yang dipilih yang disalin. Tidak ada skrip instalasi yang dijalankan, symlink dilewati, dan skill yang sudah ada tidak ditimpa.</li>
            </ul>
            <label className="check"><input type="checkbox" checked={aware} onChange={(e) => setAware(e.target.checked)} /> Saya paham dan mempercayai sumber ini</label>
          </div>
          <footer className="pk-foot">
            <span className="pk-sum"><strong>{chosen.length}</strong> dipilih · {fmtBytes(totalBytes)}</span>
            <span className="spacer" />
            <button type="button" className="ghost" onClick={() => setStep('source')}>Kembali</button>
            <button type="button" className="primary" disabled={!canInstall} onClick={install}
              title={chosen.length === 0 ? 'Pilih minimal satu skill' : !aware ? 'Centang pernyataan di atas' : ''}>
              {chosen.length > 1 ? 'Pasang ' + chosen.length + ' skill' : 'Pasang skill'}
            </button>
          </footer>
        </div>
      </Modal>
    )
  }
  return (
    <Modal title="Pasang skill dari URL" onClose={onBack}>
      <div className="stack">
        <p className="note">{runtime ? runtime + ' · ' : ''}Mesin target mengunduh sumbernya sendiri lalu menampilkan daftar skill di dalamnya. Anda memilih mana yang dipasang.</p>
        <label>Sumber
          <input value={source} placeholder="https://github.com/pemilik/repo  ·  npm:nama-paket  ·  https://…/skill.tgz  ·  https://…/SKILL.md" onChange={(e) => setSource(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && srcOk) scan() }} />
        </label>
        {scanError ? <FailedLoad onRetry={scan}>{scanError}</FailedLoad> : null}
        <ul className="note src-help">
          <li>Repo GitHub (semua skill di dalamnya) atau folder: <code>…/tree/main/skills</code></li>
          <li>Paket npm: <code>npm:nama-paket@versi</code></li>
          <li>Arsip <code>.tgz</code> / <code>.tar.gz</code>, atau satu berkas <code>SKILL.md</code></li>
        </ul>
        <div className="actions">
          <button type="button" className="ghost" onClick={onBack}>Batal</button>
          <button type="button" className="primary" disabled={!srcOk} onClick={scan}>Periksa sumber</button>
        </div>
      </div>
    </Modal>
  )
}

// Add, rename and delete agents of the local OpenClaw gateway. The machine runs OpenClaw's own
// commands; a delete archives the agent first, and only an agent with no routing rules can go.
function AgentAdminView({ mode, agentId, peerId, runtime, onBack, onDone, onInstall }) {
  const { showError, showOk } = useDash()
  const call = useSkillApi(agentId, peerId)
  const [f, setF] = useState({ id: '', name: '', emoji: '', theme: '', model: '', confirm: '', desc: '', clone: false, profile: '' })
  const [profiles, setProfiles] = useState([])
  const [busy, setBusy] = useState(false)
  const [stage, setStage] = useState('')
  const [fb, setFb] = useState('')
  const [prov, setProv] = useState('')
  const [providers, setProviders] = useState({ loading: mode === 'add', options: [] })
  const [models, setModels] = useState({ loading: false, options: [] })
  const cache = useRef(new Map())
  const callRef = useRef(call)
  callRef.current = call
  const [reloadN, setReloadN] = useState(0)
  const set = (k, v) => setF((p) => ({ ...p, [k]: v }))
  const errMsg = (e) => (e && e.message ? e.message : String(e))
  useEffect(() => {
    if (runtime !== 'hermes' || mode !== 'delete') return undefined
    let live = true
    callRef.current('ext-get', 'ext', JSON.stringify({ action: 'list' }), { timeoutMs: 180000 }).then((r) => {
      if (live && r.status === 'done') setProfiles((JSON.parse(r.content || '{}').targets || []).map((x) => x.id).filter((x) => x !== 'default'))
    }).catch(() => undefined)
    return () => { live = false }
  }, [mode, runtime])
  useEffect(() => {
    if (mode !== 'add' || runtime === 'hermes') return undefined
    let live = true
    setProviders((p) => ({ loading: true, options: p.options }))
    callRef.current('config-models', 'config', '').then((r) => {
      if (live) setProviders({ loading: false, options: r.status === 'done' ? (JSON.parse(r.content || '{}').options || []) : [], note: r.status === 'done' ? '' : r.message || 'gagal' })
    }).catch((e) => live && setProviders({ loading: false, options: [], note: errMsg(e) }))
    return () => { live = false }
  }, [mode, reloadN])
  const loadModels = useCallback((key) => {
    const hit = cache.current.get(key)
    if (hit) return Promise.resolve(hit)
    return callRef.current('config-models', 'config', JSON.stringify({ provider: key })).then((r) => {
      if (r.status !== 'done') throw new Error(r.message || 'gagal')
      const o = JSON.parse(r.content || '{}').options || []
      cache.current.set(key, o)
      return o
    })
  }, [])
  useEffect(() => {
    if (mode !== 'add' || !prov) { setModels({ loading: false, options: [] }); return undefined }
    let live = true
    setModels({ loading: true, options: [] })
    loadModels(prov).then((o) => live && setModels({ loading: false, options: o })).catch((e) => live && setModels({ loading: false, options: [], note: errMsg(e) }))
    return () => { live = false }
  }, [mode, prov, reloadN])
  const reload = () => { cache.current.clear(); setReloadN((n) => n + 1) }
  let fbBad = false
  try { if (fb && JSON.parse(fb).some((x) => !x.provider || !x.model)) fbBad = true } catch { fbBad = true }
  const idOk = /^[a-z][a-z0-9-]{1,30}$/.test(f.id)
  async function run(op, body, okText) {
    setBusy(true)
    try {
      const r = await call(op, 'agent', JSON.stringify(body), { onStage: setStage, timeoutMs: 180000 })
      if (r.status !== 'done') throw new Error(r.message || 'Gagal')
      showOk(okText + ' ' + (r.message || ''))
      onDone(op)
    } catch (e) {
      showError(e && e.message ? e.message : String(e))
    } finally { setBusy(false) }
  }
  const trimmed = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v.trim() !== '').map(([k, v]) => [k, v.trim()]))
  const title = runtime === 'hermes' ? (mode === 'add' ? 'Profil Hermes baru' : 'Hapus profil Hermes') : mode === 'add' ? 'Agent baru' : mode === 'edit' ? 'Ubah identitas · ' + agentId : 'Hapus agent · ' + agentId
  return (
    <Modal title={title} onClose={onBack} busy={busy}>
      <div className="stack">
        {busy ? <WaitLine active={busy} stage={stage} label="Menunggu mesin target" /> : null}
        {runtime === 'hermes' && mode === 'add' ? (
          <>
            <p className="note">Membuat profil Hermes baru lewat <code>hermes profile create</code>: konfigurasi, kunci, dan skill sendiri. Menjadi agent terpisah di Hub butuh gateway dan peer sendiri; sampai itu dipasang, profil ini bisa dipilih sebagai target di "Tools &amp; plugin".</p>
            <label className="field"><span>ID profil (huruf kecil dan angka)</span><input value={f.id} onChange={(e) => set('id', e.target.value.toLowerCase().replace(/[^a-z0-9]/g, ''))} placeholder="mis. sales" /></label>
            <label className="field"><span>Deskripsi (opsional)</span><input value={f.desc} maxLength={120} onChange={(e) => set('desc', e.target.value)} /></label>
            <label className="field"><span><input type="checkbox" checked={f.clone} onChange={(e) => set('clone', e.target.checked)} /> Salin konfigurasi, kunci, dan skill dari profil default (token channel chat tidak ikut disalin)</span></label>
            <div className="actions"><button type="button" className="ghost" onClick={onBack}>Batal</button>
              <button type="button" className="primary" disabled={busy || !/^[a-z][a-z0-9]{1,30}$/.test(f.id) || f.id === 'default'} onClick={() => run('agent-add', trimmed({ id: f.id, description: f.desc, ...(f.clone ? { clone: 'true' } : {}) }), 'Profil dibuat.')}>{busy ? 'Membuat…' : 'Buat profil'}</button></div>
          </>
        ) : null}
        {runtime === 'hermes' && mode === 'delete' ? (
          <>
            <div className="callout warn">Profil dihapus setelah diekspor ke arsip (.tar.gz) di folder <code>archive</code> di samping konfigurasi Hermes. Profil default tidak bisa dihapus, dan profil yang gateway-nya sedang berjalan ditolak.</div>
            <label className="field"><span>Profil</span><select value={f.profile} onChange={(e) => { set('profile', e.target.value); set('confirm', '') }}><option value="">Pilih profil…</option>{profiles.map((x) => <option key={x} value={x}>{x}</option>)}</select></label>
            {profiles.length === 0 ? <p className="note">Belum ada profil selain default.</p> : null}
            {f.profile ? <label className="field"><span>Ketik <b>{f.profile}</b> untuk mengonfirmasi</span><input value={f.confirm} onChange={(e) => set('confirm', e.target.value)} autoComplete="off" /></label> : null}
            <div className="actions"><button type="button" className="ghost" onClick={onBack}>Batal</button>
              <button type="button" className="primary danger" disabled={busy || !f.profile || f.confirm !== f.profile} onClick={() => run('agent-delete', { confirm: f.confirm, profile: f.profile }, 'Profil dihapus.')}>{busy ? 'Mengarsipkan dan menghapus…' : 'Arsipkan lalu hapus'}</button></div>
          </>
        ) : null}
        {runtime !== 'hermes' && mode === 'add' ? (
          <>
            <p className="note">Agent baru dibuat di gateway OpenClaw lokal lewat perintah resmi <code>openclaw agents add</code>, dengan folder kerja sendiri.</p>
            <label className="field"><span>ID agent (huruf kecil, angka, tanda minus)</span><input value={f.id} onChange={(e) => set('id', e.target.value.toLowerCase())} placeholder="mis. sales" /></label>
            <label className="field"><span>Nama tampilan (opsional)</span><input value={f.name} maxLength={60} onChange={(e) => set('name', e.target.value)} /></label>
            <label className="field"><span>Emoji (opsional)</span><input value={f.emoji} maxLength={8} onChange={(e) => set('emoji', e.target.value)} /></label>
            <label className="field"><span>Penyedia model (untuk memfilter daftar)</span>
              <Pick field={{ hint: 'mis. xai' }} value={prov} options={providers.options} loading={providers.loading} disabled={busy} onChange={(v) => { setProv(v); set('model', '') }} />
              <LoadState what="penyedia" loading={providers.loading} options={providers.options} note={providers.note} onReload={reload} />
            </label>
            <label className="field"><span>Model utama (kosong = model bawaan gateway)</span>
              <Pick field={{ hint: 'mis. xai/grok-4.5' }} value={f.model} options={models.options} loading={models.loading} disabled={busy} onChange={(v) => set('model', v)} />
              <LoadState what={'model' + (prov ? ' ' + prov : '')} loading={models.loading} options={models.options} note={models.note} onReload={reload} />
            </label>
            <div className="field">
              <span>Model cadangan (fallback, opsional)</span>
              <ChainEditor value={fb} providers={providers} loadModels={loadModels} disabled={busy} onChange={setFb} onInstall={onInstall} />
            </div>
            <p className="note">Penyedia atau model yang belum ada di daftar? <button type="button" className="ghost" disabled={busy} onClick={onInstall}>Pasang model baru (kunci API / OAuth)…</button> Formulir ini akan ditutup; buka “+ Agent baru” lagi sesudahnya.</p>
            <div className="actions"><button type="button" className="ghost" onClick={onBack}>Batal</button>
              <button type="button" className="primary" disabled={busy || !idOk || fbBad} onClick={() => run('agent-add', trimmed({ id: f.id, name: f.name, emoji: f.emoji, model: f.model, fallbacks: fb }), 'Agent ditambahkan.')}>{busy ? 'Membuat… ' + (STATUS_ID[stage] || stage) : 'Buat agent'}</button></div>
          </>
        ) : null}
        {runtime !== 'hermes' && mode === 'edit' ? (
          <>
            <p className="note">Mengubah nama, emoji dan tema agent lewat <code>openclaw agents set-identity</code>. Isi hanya yang ingin diubah.</p>
            <label className="field"><span>Nama tampilan</span><input value={f.name} maxLength={60} onChange={(e) => set('name', e.target.value)} /></label>
            <label className="field"><span>Emoji</span><input value={f.emoji} maxLength={8} onChange={(e) => set('emoji', e.target.value)} /></label>
            <label className="field"><span>Tema</span><input value={f.theme} maxLength={60} onChange={(e) => set('theme', e.target.value)} /></label>
            <div className="actions"><button type="button" className="ghost" onClick={onBack}>Batal</button>
              <button type="button" className="primary" disabled={busy || Object.keys(trimmed({ name: f.name, emoji: f.emoji, theme: f.theme })).length === 0} onClick={() => run('agent-update', trimmed({ name: f.name, emoji: f.emoji, theme: f.theme }), 'Identitas diperbarui.')}>{busy ? 'Menyimpan…' : 'Simpan'}</button></div>
          </>
        ) : null}
        {runtime !== 'hermes' && mode === 'delete' ? (
          <>
            <div className="callout warn">Ini melepas agent <b>{agentId}</b> dari gateway. Sebelumnya mesin membuat arsip cadangan (.tgz) di folder <code>archive</code> di samping file konfigurasi OpenClaw. OpenClaw sendiri membiarkan folder kerja dan state agent di disk; hapus manual bila perlu. Pemulihan dari arsip tidak tersedia di dashboard. Agent bawaan dan agent yang masih punya aturan routing ditolak.</div>
            <label className="field"><span>Ketik <b>{agentId}</b> untuk mengonfirmasi</span><input value={f.confirm} onChange={(e) => set('confirm', e.target.value)} autoComplete="off" /></label>
            <div className="actions"><button type="button" className="ghost" onClick={onBack}>Batal</button>
              <button type="button" className="primary danger" disabled={busy || f.confirm !== agentId} onClick={() => run('agent-delete', { confirm: f.confirm }, 'Agent dihapus.')}>{busy ? 'Mengarsipkan dan menghapus… ' + (STATUS_ID[stage] || stage) : 'Arsipkan dan hapus'}</button></div>
          </>
        ) : null}
      </div>
    </Modal>
  )
}

export function SkillsModal({ title, runtime, skills, agentId, peerId, canManage, runtimeLabel, onClose, onChanged, view, onView }) {
  const { client } = useDash()
  const current = view || { kind: 'list' }
  const [local, setLocal] = useState(null)
  useEffect(() => { setLocal(null) }, [current.kind, current.tab, current.mode, agentId, peerId])
  const screen = local || current
  function open(next) {
    if (next.kind === 'view' || next.kind === 'edit') setLocal(next)
    else {
      setLocal(null)
      if (onView) onView(next)
    }
  }
  const [recent, setRecent] = useState([])
  const [filter, setFilter] = useState('')
  const loadRecent = useCallback(() => {
    if (!canManage) return
    client.api('hub/skill-commands').then((b) => {
      setRecent((b.commands || []).filter((c) => c.op !== 'get' && c.op !== 'inspect' && c.op !== 'config-get' && c.op !== 'config-models' && c.op !== 'config-raw-get' && c.op !== 'ext-get' && c.op !== 'secret-key' && c.agentId === agentId && (c.peerId || '') === (peerId || '')).slice(0, 5))
    }).catch(() => {})
  }, [client, canManage, agentId, peerId])
  useEffect(() => { loadRecent() }, [loadRecent, current.kind])

  const list = () => open({ kind: 'list' })
  const changed = () => { onChanged && onChanged(); loadRecent() }
  if (screen.kind === 'edit') {
    return <Editor agentId={agentId} peerId={peerId} runtime={runtime} initial={screen.initial} onBack={list} onSaved={() => { changed(); list() }} />
  }
  if (screen.kind === 'agent') return <AgentAdminView mode={screen.mode} agentId={agentId} peerId={peerId} runtime={runtime} onInstall={() => open({ kind: 'config', tab: 'install' })} onBack={list} onDone={(op) => { onChanged && onChanged(); if (op === 'agent-delete') onClose(); else list() }} />
  if (screen.kind === 'config') return <ConfigView agentId={agentId} peerId={peerId} runtime={runtime} canManage={canManage} initialTab={screen.tab || 'form'} onTab={(next) => open({ kind: 'config', tab: next })} onChannels={() => open({ kind: 'ext', tab: 'channel' })} onBack={list} />
  if (screen.kind === 'ext') return <ExtView agentId={agentId} peerId={peerId} runtime={runtime} canManage={canManage} initialTab={screen.tab || 'plugin'} onTab={(next) => open({ kind: 'ext', tab: next })} onBack={list} />
  if (screen.kind === 'install') {
    return <InstallView agentId={agentId} peerId={peerId} installed={new Set((skills || []).map((x) => x.name))} runtime={runtime ? runtimeLabel(runtime) : ''} onBack={list} onInstalled={() => { changed(); list() }} />
  }
  if (screen.kind === 'view') {
    return <Viewer agentId={agentId} peerId={peerId} skill={screen.skill} canManage={canManage} onBack={list}
      onEdit={(content) => open({ kind: 'edit', initial: { name: screen.skill.name, content } })} onDeleted={() => { changed(); list() }} />
  }
  const shown = (skills || []).filter((s) => !filter || (s.name + ' ' + (s.description || '')).toLowerCase().includes(filter.toLowerCase()))
  return (
    <Modal title={title} onClose={onClose}>
      <div className="stack">
        <p className="note">{runtime ? runtimeLabel(runtime) + ' · ' : ''}{(skills || []).length} skill{canManage ? '' : ' (hanya baca)'}</p>
        <div className="md-bar">
          {(skills || []).length > 8 ? <input value={filter} placeholder="Cari skill…" onChange={(e) => setFilter(e.target.value)} /> : <span />}
          {canManage ? <span className="actions">{runtime === 'hermes' ? <><button type="button" className="ghost" onClick={() => open({ kind: 'agent', mode: 'add' })}>+ Profil baru</button><button type="button" className="ghost" onClick={() => open({ kind: 'agent', mode: 'delete' })}>Hapus profil</button></> : null}{runtime === 'openclaw' && !peerId ? <><button type="button" className="ghost" onClick={() => open({ kind: 'agent', mode: 'add' })}>+ Agent baru</button><button type="button" className="ghost" onClick={() => open({ kind: 'agent', mode: 'edit' })}>Ubah identitas</button><button type="button" className="ghost" onClick={() => open({ kind: 'agent', mode: 'delete' })}>Hapus agent</button></> : null}<button type="button" className="ghost" onClick={() => open({ kind: 'config', tab: 'form' })}>Konfigurasi</button><button type="button" className="ghost" onClick={() => open({ kind: 'ext', tab: 'plugin' })}>Tools &amp; plugin</button><button type="button" className="ghost" onClick={() => open({ kind: 'install' })}>Pasang dari URL</button><button type="button" className="primary" onClick={() => open({ kind: 'edit' })}>+ Tambah skill</button></span> : null}
        </div>
        {shown.length === 0 ? <p className="note">Tidak ada skill{filter ? ' yang cocok' : ' yang terdeteksi'}.</p> : (
          <ul className="list skill-list">
            {shown.map((s) => (
              <li key={s.name} className="row">
                <button type="button" className="skill-open" onClick={() => open({ kind: 'view', skill: s })} title="Lihat isi skill">
                  <strong>{s.name}</strong>{s.description ? <small>{s.description}</small> : null}
                </button>
              </li>
            ))}
          </ul>
        )}
        {recent.length > 0 ? (
          <div>
            <strong>Perintah terakhir</strong>
            <ul className="list">
              {recent.map((c) => <li key={c.id} className="row"><span>{OP_ID[c.op] || c.op} {c.skill} · {STATUS_ID[c.status] || c.status}{c.message ? ' · ' + c.message : ''}</span></li>)}
            </ul>
          </div>
        ) : null}
        <div className="actions"><button type="button" className="ghost" onClick={onClose}>Tutup</button></div>
      </div>
    </Modal>
  )
}
