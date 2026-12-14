import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { Modal, useDash } from './ui.jsx'
import { ExtView } from './ext.jsx'
import { HelpTip } from './widgets'

export const SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/
const MAX_CONTENT = 16384
const STATUS_ID = { pending: 'waiting', claimed: 'processing', done: 'done', failed: 'failed', expired: 'expired' }
const OP_ID = { put: 'save', delete: 'delete', get: 'read', install: 'install', 'config-put': 'change configuration', 'config-raw-put': 'replace the configuration file', 'ext-act': 'tools/plugin', 'model-login': 'login' }

const template = (name, description) => '---\nname: ' + name + '\ndescription: ' + (description || 'Describe when this skill is used') + '\n---\n\n# ' + name + '\n\nWrite the skill instructions here.\n'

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
      {body.trim() ? <Markdown remarkPlugins={[remarkGfm]} components={{ a: (p) => <a {...p} target="_blank" rel="noreferrer noopener" /> }}>{body}</Markdown> : <p className="note">No content yet.</p>}
    </div>
  )
}

const TOOLS = [
  ['H', 'Heading', (s) => ({ before: '## ', after: '', ph: s || 'Heading' })],
  ['B', 'Bold', (s) => ({ before: '**', after: '**', ph: s || 'text' })],
  ['i', 'Italic', (s) => ({ before: '*', after: '*', ph: s || 'text' })],
  ['•', 'List', (s) => ({ before: '- ', after: '', ph: s || 'butir' })],
  ['1.', 'Numbered list', (s) => ({ before: '1. ', after: '', ph: s || 'butir' })],
  ['</>', 'Code', (s) => ({ before: s.includes('\n') ? '```\n' : '`', after: s.includes('\n') ? '\n```' : '`', ph: s || 'code' })],
  ['🔗', 'Link', (s) => ({ before: '[', after: '](https://)', ph: s || 'text' })],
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
  throw new Error('The target machine has not answered. Make sure skill management is enabled there.')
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
      <span className="pending load-state"><span className="spin" />Loading {what} from the machine… {secs} dtk{secs >= 8 ? ' (the first load can take longer)' : ''}</span>
    )
  }
  if (note) return <span className="note err load-state" role="alert">Could not load {what}: {note}{onReload ? <> <button type="button" className="ghost" onClick={onReload}>Reload</button></> : null}</span>
  return <span className="note load-state">{options.length} {what} available{onReload ? <> · <button type="button" className="ghost" onClick={onReload}>Reload</button></> : null}</span>
}

function WaitLine({ active, stage, label }) {
  const secs = useElapsed(active)
  if (!active) return null
  return (
    <p className="pending" role="status">
      <span className="spin" aria-hidden="true" />
      <span>{label} · {STATUS_ID[stage] || 'sending'} · {secs} s</span>
    </p>
  )
}

function FailedLoad({ children, onRetry }) {
  return (
    <div className="load-fail" role="alert">
      <p className="note err">{children}</p>
      {onRetry ? <button type="button" className="ghost" onClick={onRetry}>Reload</button> : null}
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
      {options.length > 12 ? <input type="search" className="pick-search" placeholder={'Search in ' + options.length + ' options (e.g. grok, xai)…'} value={q} disabled={disabled || loading} onChange={(e) => setQ(e.target.value)} /> : null}
      <select value={showText ? MANUAL : value || ''} disabled={disabled || loading} onChange={(e) => {
        if (e.target.value === MANUAL) { setManual(true); return }
        setManual(false); onChange(e.target.value)
      }}>
        <option value="">{loading ? 'Loading list…' : '(unchanged)'}</option>
        {value && !known ? <option value={value}>{value} (current)</option> : null}
        {shown.map((o) => <option key={o.id} value={o.id}>{o.name === o.id ? o.id : o.name + ' · ' + o.id}</option>)}
        {needle && shown.length === 0 ? <option disabled value="__none">Nothing matches “{q}”</option> : null}
        <option value={MANUAL}>Other (type your own)…</option>
      </select>
      {showText ? <input type="text" value={value || ''} disabled={disabled} placeholder={field.hint || 'type a value'} onChange={(e) => onChange(e.target.value)} /> : null}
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
        <Pick field={{ hint: 'provider id' }} value={entry.provider} options={opts} loading={providers.loading} disabled={disabled} onChange={(v) => onChange({ provider: v, model: '' })} />
        {entry.provider ? (
          <>
            <Pick field={{ hint: 'model id' }} value={entry.model} options={m.options} loading={m.loading} disabled={disabled} onChange={(v) => onChange({ model: v })} />
            <LoadState what={'model ' + entry.provider} loading={m.loading} options={m.options} note={m.note} />
          </>
        ) : null}
        {known && entry.provider && !(sel && sel.connected) ? (
          <span className="note err">This agent has no login or key for {entry.provider}. The fallback will not work until one is installed. <button type="button" className="ghost" onClick={onInstall}>Install a model…</button></span>
        ) : null}
      </div>
      {disabled ? null : (
        <span className="chain-acts">
          <button type="button" className="ghost" disabled={index === 0} title="Move up" onClick={() => onMove(-1)}>↑</button>
          <button type="button" className="ghost" disabled={index === count - 1} title="Move down" onClick={() => onMove(1)}>↓</button>
          <button type="button" className="ghost" title="Delete" onClick={onRemove}>✕</button>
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
      {list.length === 0 ? <p className="note">No fallback models yet. If the main model fails, the agent stops with an error.</p> : null}
      {list.map((e, i) => (
        <ChainRow key={i} entry={e} index={i} count={list.length} providers={providers} loadModels={loadModels} disabled={disabled} onInstall={onInstall}
          onChange={(p) => emit(list.map((x, j) => (j === i ? { ...x, ...p } : x)))} onMove={(d) => move(i, d)} onRemove={() => emit(list.filter((_, j) => j !== i))} />
      ))}
      {!disabled && list.length < MAX_FALLBACKS ? <button type="button" className="ghost" onClick={() => emit([...list, { provider: '', model: '' }])}>+ Add fallback model</button> : null}
      {ready.length < list.length ? <span className="note err">Fill in the provider and model on every row before saving.</span> : null}
      <HelpTip label="More information" text={<>Tried in order from the top, at most {MAX_FALLBACKS}. The provider may differ from the main model.</>} />
    </div>
  )
}

function ModelAccounts({ providers, oauth, current }) {
  const options = providers.options || []
  const known = options.some((o) => o.connected !== undefined)
  if (providers.loading) return <p className="note">Checking provider accounts…</p>
  if (!known && oauth.length === 0) return null
  const signed = options.filter((o) => o.connected)
  const waiting = oauth.filter((o) => !options.some((p) => p.connected && (p.id === o.id || p.id === o.id.replace(/-oauth$/, '') || o.id === p.id + '-oauth')))
  return (
    <div className="field">
      <span>Model accounts</span>
      <HelpTip label="About this section" text={'This is read from the machine, not from the login screen. Reloading still shows the accounts that are really stored.'} />
      {current ? <p className="note">Provider chosen in the form: <b>{current}</b>{options.some((o) => o.id === current && o.connected) ? ' · signed in' : known ? ' · not yet recorded as a connected account' : ''}.</p> : null}
      {signed.length === 0 && waiting.length === 0 ? <p className="note">No provider account saved yet.</p> : (
        <ul className="list">
          {signed.map((o) => <li key={o.id} className="row"><span><strong>{o.name || o.id}</strong><small className="block">{o.id}</small></span><span className="pill ok">Signed in</span></li>)}
          {waiting.map((o) => <li key={o.id} className="row"><span><strong>{o.name || o.id}</strong><small className="block">{o.id}</small></span><span className="pill warn">Not signed in</span></li>)}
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
        <span>Who may chat with this agent</span>
        <HelpTip label="More information" text={<>{chat.note || 'Each OpenClaw agent has its own routing: channel, account, and number or id.'}</>} />
        {(data.bindings || []).length === 0 ? <p className="note">No routing yet: this agent receives messages from no channel.</p> : (
          <ul className="plain">{data.bindings.map((b) => (
            <li key={b.key}><code>{b.channel}{b.accountId ? ' · account ' + b.accountId : ''}{b.peerId ? ' · ' + b.peerKind + ' ' + b.peerId : ''}</code>
              {canManage ? <> <button type="button" className="ghost" disabled={busy || !rt.ok} title={rt.ok ? '' : 'Tick the confirmation below first'} onClick={() => changeRoute(b.key, true)}>Remove</button></> : null}</li>
          ))}</ul>
        )}
        {canManage ? (
          <>
            <div className="row">
              <select value={rt.channel} onChange={(e) => setRt({ ...rt, channel: e.target.value })}>
                <option value="">{(data.channels || []).length === 0 ? '— no connected channel yet —' : '— choose a channel —'}</option>
                {(data.channels || []).map((c) => <option key={c} value={c}>{c}</option>)}
              </select>
              <select value={rt.kind} onChange={(e) => setRt({ ...rt, kind: e.target.value })}><option value="direct">contact (direct)</option><option value="group">group</option><option value="channel">channel</option></select>
              <input placeholder="number / id, e.g. +62812…" value={rt.peer} onChange={(e) => setRt({ ...rt, peer: e.target.value.trim() })} />
              <input placeholder="account (optional)" value={rt.account} onChange={(e) => setRt({ ...rt, account: e.target.value.trim() })} />
            </div>
            <label className="callout warn"><input type="checkbox" checked={rt.ok} onChange={(e) => setRt({ ...rt, ok: e.target.checked })} /> I understand routing decides who is served by which agent; a wrong change can cut real conversations. Changes are recorded in the audit log, and the gateway may need a restart to apply them.</label>
            <div className="actions">{onChannels ? <button type="button" className="ghost" onClick={onChannels}>Connect a new channel…</button> : null}<button type="button" className="primary" disabled={busy || !rt.ok || !rt.channel || (!rt.peer && !rt.account)} onClick={() => changeRoute(rt.channel + '|' + rt.account + '|' + (rt.peer ? rt.kind + ':' + rt.peer : ''), false)}>Add routing</button></div>
          </>
        ) : null}
      </div>
    )
  }
  if (chat.kind === 'allow') {
    return (
      <div className="field">
        <span>Who may chat</span>
        <HelpTip label="More information" text={<>{chat.note || 'The list of ids is under Communication channels, on the card of a connected channel.'}</>} />
        {onChannels ? <div className="actions"><button type="button" className="ghost" onClick={onChannels}>Open communication channels</button></div> : null}
      </div>
    )
  }
  return (
    <div className="field">
      <span>Who may chat</span>
      <HelpTip label="More information" text={<>{chat.note || 'This runtime has no chat routing yet.'}</>} />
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
      if (r.status !== 'done') { setState({ error: r.message || 'Could not read the configuration' }); return }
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
      setProviders({ loading: false, options: r.status === 'done' ? (JSON.parse(r.content || '{}').options || []) : [], note: r.status === 'done' ? '' : r.message || 'failed' })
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
      if (r.status !== 'done') { setModels({ loading: false, options: [], note: r.message || 'failed' }); return }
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
      if (r.status !== 'done') throw new Error(r.message || 'failed')
      const o = JSON.parse(r.content || '{}').options || []
      modelCache.current.set(key, o)
      return o
    })
  }, [])

  const loadRaw = useCallback(() => {
    setRaw({ loading: true })
    setRawStage('send')
    callRef.current('config-raw-get', 'config', '', { onStage: setRawStage }).then((r) => {
      if (r.status !== 'done') { setRaw({ error: r.message || 'Could not read the file' }); return }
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
      if (r.status !== 'done') throw new Error(r.message || 'Could not save the configuration')
      showOk('Configuration saved (' + r.message + ').')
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
      if (r.status !== 'done') throw new Error(r.message || 'Could not change the routing')
      showOk(remove ? 'Routing removed.' : 'Routing added.')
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
      if (r.status !== 'done') throw new Error(r.message || 'Could not save the file')
      showOk('Configuration file saved (' + r.message + ').')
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
      if (k.status !== 'done') throw new Error(k.message || 'The machine did not return an encryption key')
      const info = JSON.parse(k.content || '{}')
      setFp(info.fingerprint || '')
      const r = await call('model-install', 'config', JSON.stringify({ provider: inst.provider.trim(), label: inst.label.trim(), apiKey: inst.key, publicKey: info.publicKey }), { onStage: setOpStage })
      if (r.status !== 'done') throw new Error(r.message || 'Could not install the model')
      setInst({ provider: '', label: '', key: '' })
      showOk('Key installed: ' + r.message)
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
      if (r.status !== 'done') throw new Error(r.message || 'Could not start the login')
      let d = JSON.parse(r.content || '{}')
      setLogin(d)
      setBusy(false)
      const until = Date.now() + 10 * 60 * 1000
      while (loginLive.current && d.status === 'waiting' && Date.now() < until) {
        await new Promise((ok) => setTimeout(ok, 4000))
        const p = await call('model-login', 'config', JSON.stringify({ loginId: d.loginId }), { onStage: setOpStage })
        if (p.status !== 'done') throw new Error(p.message || 'Could not check the login')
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
      if (r.status !== 'done') throw new Error(r.message || 'Code rejected')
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
    <Modal title={'Configuration · ' + agentId} onClose={onBack} busy={busy} wide>
      <div className="stack">
        <div className="md-bar">
          <span className="tabs"><button type="button" className={tab === 'form' ? 'primary' : 'ghost'} onClick={() => pickTab('form')}>Form</button><button type="button" className={tab === 'route' ? 'primary' : 'ghost'} onClick={() => pickTab('route')}>Routing</button><button type="button" className={tab === 'raw' ? 'primary' : 'ghost'} onClick={() => pickTab('raw')}>Full file</button><button type="button" className={tab === 'install' ? 'primary' : 'ghost'} onClick={() => pickTab('install')}>Install model</button></span>
        </div>
        {state.loading ? <SkillProgress stage={stage} steps={CONFIG_STEPS} /> : null}
        {state.error ? <FailedLoad onRetry={load}>{state.error}</FailedLoad> : null}
        {opError ? <FailedLoad>{opError}</FailedLoad> : null}
        {busy ? <WaitLine active={busy} stage={opStage} label="Waiting for the target machine" /> : null}
        {tab === 'form' && state.data ? (
          <>
            <HelpTip label="More information" text={<>File: {state.data.file}{state.data.exists ? '' : ' (does not exist yet, will be created)'} · automatic backup before writing. Other settings are in the “Full file” tab.</>} />
            <ModelAccounts providers={providers} oauth={state.data.oauth || []} current={vals.provider || ''} />
            <HelpTip label="More information" text={<>Currently in use: {fields.filter((f) => vals[f.key]).slice(0, 6).map((f) => f.label + ': ' + String(vals[f.key]).slice(0, 80)).join(' · ') || 'no value saved yet'}.</>} />
            {!hasProvField && providers.options.length > 1 ? (
              <label className="field"><span>Model provider (to filter the list)</span>
                <select value={prov} onChange={(e) => setProv(e.target.value)}>
                  <option value="">(choose a provider)</option>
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
                <span>{f.label}{f.inherited !== undefined && !vals[f.key] ? <em className="note"> · using the gateway default: {String(f.inherited)}</em> : null}</span>
                {f.pick === 'provider' ? (
                  <><Pick field={f} value={vals[f.key]} options={providers.options} loading={providers.loading} disabled={!canManage} onChange={(v) => { set(f.key, v); setProv(v); pickProviderUrl(v) }} />
                  <LoadState what="providers" loading={providers.loading} options={providers.options} note={providers.note} onReload={reloadLists} /></>
                ) : f.pick === 'model' ? (
                  <><Pick field={f} value={vals[f.key]} options={models.options} loading={models.loading} disabled={!canManage} onChange={(v) => set(f.key, v)} /><LoadState what={'model' + (prov ? ' ' + prov : '')} loading={models.loading} options={models.options} note={models.note} onReload={reloadLists} /></>
                ) : f.type === 'enum' || f.type === 'bool' ? (
                  <select value={vals[f.key] || ''} disabled={!canManage} onChange={(e) => set(f.key, e.target.value)}>
                    <option value="">(unchanged)</option>
                    {f.type === 'bool' ? [<option key="t" value="true">yes</option>, <option key="f" value="false">no</option>] : [...f.options, ...(f.risky || [])].map((o) => <option key={o} value={o}>{(f.risky || []).includes(o) ? '⚠ ' + o + ' (lowers security)' : o}</option>)}
                  </select>
                ) : (
                  <input type={f.type === 'int' ? 'number' : 'text'} min={f.min} max={f.max} value={vals[f.key] || ''} disabled={!canManage} placeholder={f.hint || ''} onChange={(e) => set(f.key, e.target.value)} />
                )}
              </label>
            ))}
            {risky ? <label className="callout warn"><input type="checkbox" checked={risk} onChange={(e) => setRisk(e.target.checked)} /> I understand values marked ⚠ turn off security controls of this agent and this change is recorded in the audit log.</label> : null}
            <div className="actions">
              <button type="button" className="ghost" onClick={onBack}>Back</button>
              {canManage ? <button type="button" className="primary" disabled={!dirty || busy || incomplete || (risky && !risk)} onClick={save}>{busy ? 'Saving…' : 'Save changes'}</button> : null}
            </div>
          </>
        ) : null}
        {tab === 'route' && state.data ? (
          <ChatRouting data={state.data} runtime={runtime} canManage={canManage} busy={busy} rt={rt} setRt={setRt} changeRoute={changeRoute} onChannels={onChannels} />
        ) : null}
        {tab === 'install' ? (
          <>
            <HelpTip label="More information" text={<>The API key is encrypted in the dashboard with the target machine's public key; the Hub and database only see ciphertext. The key is written to the agent's credential store and is never shown again. Or sign in with a provider account (OAuth) without a key. Keys: Hermes, Codex, OpenClaw. OAuth login: Hermes, Codex, Claude, OpenClaw.{fp ? ' Machine key fingerprint: ' + fp : ''}</>} />
            <ModelAccounts providers={providers} oauth={oauthList} current={inst.provider.trim()} />
            <label>Provider
              <input list="inst-providers" value={inst.provider} disabled={!canManage || busy} placeholder="e.g. openrouter" onChange={(e) => setInst((p) => ({ ...p, provider: e.target.value }))} />
              <datalist id="inst-providers">{providers.options.map((o) => <option key={o.id} value={o.id} />)}</datalist>
              <LoadState what="providers" loading={providers.loading} options={providers.options} note={providers.note} onReload={reloadLists} />
            </label>
            {oauthList.length > 0 ? (
              <label>Provider for OAuth login
                <select value={loginProv} disabled={!canManage || busy} onChange={(e) => setLoginProv(e.target.value)}>
                  <option value="">(choose a provider that supports OAuth)</option>
                  {oauthList.map((o) => <option key={o.id} value={o.id}>{o.name} · {o.id}</option>)}
                </select>
                <HelpTip label="More information" text={<>Not every provider has OAuth. Others (e.g. plain xai, openrouter) are installed with the API key above.</>} />
              </label>
            ) : null}
            <label>Label (optional)
              <input value={inst.label} disabled={!canManage || busy} maxLength={64} onChange={(e) => setInst((p) => ({ ...p, label: e.target.value }))} />
            </label>
            <label>API key
              <input type="password" autoComplete="off" spellCheck={false} value={inst.key} disabled={!canManage || busy} onChange={(e) => setInst((p) => ({ ...p, key: e.target.value }))} />
            </label>
            <div className="actions">
              <button type="button" className="ghost" onClick={onBack}>Back</button>
              {canManage ? <button type="button" className="primary" disabled={busy || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(inst.provider.trim()) || inst.key.length < 8} onClick={installModel}>{busy ? 'Installing…' : 'Install key'}</button> : null}
              {canManage ? <button type="button" className="ghost" disabled={busy || (login && login.status === 'waiting') || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(loginProvider)} onClick={startLogin}>Sign in with a provider account (OAuth)</button> : null}
            </div>
            {login ? (
              <div className={'callout ' + (login.status === 'failed' ? 'warn' : '')}>
                {login.status === 'waiting' ? (
                  <>
                    <p>Open this address in your browser, then approve access{login.code ? <> with code <b>{login.code}</b></> : null}:</p>
                    <p><a href={login.url} target="_blank" rel="noopener noreferrer">{login.url}</a></p>
                    {login.needsCode || login.hint === 'callback' || login.hint === 'code' ? (
                      <HelpTip label="More information" text={<>{login.hint === 'callback' || login.needsCode
                        ? 'If the browser fails to open 127.0.0.1, or the page shows a code, paste the full URL from the address bar, or that code, here. This applies to a Claude subscription and to other model logins whose callback is on the agent machine.'
                        : 'Paste the code shown by the provider\'s page.'}{' '}
                        <input type="text" autoComplete="off" spellCheck={false} placeholder={login.hint === 'code' && login.hint !== 'callback' ? 'code from the page' : 'http://127.0.0.1:…/callback?code=… or the code'} value={loginCode} disabled={busy} onChange={(e) => setLoginCode(e.target.value)} />{' '}
                        <button type="button" className="primary" disabled={busy || loginCode.trim().length < 4} onClick={sendLoginCode}>Send</button>
                      </>} />
                    ) : null}
                    {login.hint === 'client' ? <HelpTip label="About this section" text={'This provider does not register an OAuth app itself. Create the OAuth app, or use the API key above.'} /> : null}
                    {login.hint === 'token' ? <HelpTip label="About this section" text={'This provider asks for a token or key. Fill in the API key field above instead of using a browser login.'} /> : null}
                    <HelpTip label="About this section" text={'Waiting for approval… this page checks automatically. The token is stored by the agent on the target machine directly, not through the dashboard.'} />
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
                <HelpTip label="More information" text={<>The whole file. Secret values (API keys, tokens) are hidden as <code>__KEPT_SECRET_n__</code>; leave it as is to keep it stored, or overwrite it with a new value. Syntax is checked and a backup is made before writing.</>} />
                <textarea className="raw-edit" spellCheck={false} value={rawText} disabled={!canManage} onChange={(e) => setRawText(e.target.value)} rows={22} />
                <label className="callout warn"><input type="checkbox" checked={rawOk} onChange={(e) => setRawOk(e.target.checked)} /> I understand this replaces the agent's whole configuration file and is recorded in the audit log.</label>
              </>
            ) : null}
            <div className="actions">
              <button type="button" className="ghost" onClick={onBack}>Back</button>
              {raw.ok ? <button type="button" className="ghost" disabled={!rawDirty || busy} onClick={() => setRawText(raw.original)}>Discard changes</button> : null}
              {canManage && raw.ok ? <button type="button" className="primary" disabled={!rawDirty || !rawOk || busy} onClick={saveRaw}>{busy ? 'Saving…' : 'Save file'}</button> : null}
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
  const problem = !nameOk ? (name ? 'The name may only contain lowercase letters, digits and hyphens (max 64).' : '') : !content ? '' : !frontOk ? 'The content must start with front matter (---) that contains name: ' + name + '.' : !sizeOk ? 'The content exceeds 16 KiB.' : ''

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
      if (r.status !== 'done') throw new Error(r.message || 'Could not save the skill')
      showOk('Skill "' + name + '" saved (' + r.message + ').')
      onSaved()
    } catch (error) {
      showError(error.message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal title={(editing ? 'Edit skill · ' : 'New skill · ') + agentId} onClose={onBack} busy={busy} wide>
      <div className="stack">
        <label className="field">Skill name
          <input value={name} maxLength={64} disabled={editing} placeholder="example: meeting-summary" onChange={(e) => onName(e.target.value)} />
        </label>
        <div className="md-bar">
          <div className="tabs">
            <button type="button" className={'tab' + (tab === 'write' ? ' on' : '')} onClick={() => setTab('write')}>Write</button>
            <button type="button" className={'tab' + (tab === 'preview' ? ' on' : '')} onClick={() => setTab('preview')}>Preview</button>
            <button type="button" className={'tab' + (tab === 'split' ? ' on' : '')} onClick={() => setTab('split')}>Side by side</button>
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
        {problem ? <p className="note bad">{problem}</p> : <p className="note">{new TextEncoder().encode(content).length} / {MAX_CONTENT} bytes · {runtime || ''}</p>}
        <HelpTip label="About this section" text={'Skills that are symlinks (shared with other tools) are not overwritten. Written by the target machine within ~15 seconds.'} />
        <div className="actions">
          <button type="button" className="ghost" disabled={busy} onClick={onBack}>Cancel</button>
          <button type="button" className="primary" disabled={busy || !nameOk || !frontOk || !sizeOk} onClick={save}>{busy ? 'Saving…' : 'Save skill'}</button>
        </div>
      </div>
    </Modal>
  )
}

const STEPS = [['send', 'Sending the command to the Hub'], ['pending', 'Waiting for the target machine'], ['claimed', 'Reading the skill'], ['done', 'Preparing the view']]
const CONFIG_STEPS = [['send', 'Sending the request to the Hub'], ['pending', 'Waiting for the target machine'], ['claimed', 'Reading the configuration on the machine'], ['done', 'Preparing the form']]
const RAW_STEPS = [['send', 'Sending the request to the Hub'], ['pending', 'Waiting for the target machine'], ['claimed', 'Reading the file on the machine'], ['done', 'Preparing the editor']]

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
      {secs >= 8 ? <HelpTip label="About this section" text={'The target machine is slow to answer. Make sure skill management is enabled there.'} /> : null}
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
      setState(r.status === 'done' ? { content: r.content || '' } : { error: r.message || 'Could not read the skill' })
    }).catch((error) => live && setState({ error: error.message }))
    return () => { live = false }
  }, [skill.name, attempt])
  async function remove() {
    setBusy(true)
    try {
      const r = await call('delete', skill.name)
      if (r.status !== 'done') throw new Error(r.message || 'Could not delete the skill')
      showOk('Skill "' + skill.name + '" deleted.')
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
              <button type="button" className={'tab' + (tab === 'preview' ? ' on' : '')} onClick={() => setTab('preview')}>Preview</button>
              <button type="button" className={'tab' + (tab === 'source' ? ' on' : '')} onClick={() => setTab('source')}>Markdown</button>
            </div>
            {tab === 'preview' ? <MarkdownPreview text={state.content} /> : <pre className="secret md-source">{state.content}</pre>}
          </>
        ) : null}
        <div className="actions">
          <button type="button" className="ghost" disabled={busy} onClick={onBack}>Back</button>
          {canManage && state.content !== undefined ? <button type="button" className="danger" disabled={busy} onClick={remove}>{busy ? 'Deleting…' : 'Delete'}</button> : null}
          {canManage && state.content !== undefined ? (new Blob([state.content]).size > MAX_CONTENT
            ? <span className="note">Too large to edit from the dashboard (max 16 KiB). Edit it on the target machine.</span>
            : <button type="button" className="primary" disabled={busy} onClick={() => onEdit(state.content)}>Edit</button>) : null}
        </div>
      </div>
    </Modal>
  )
}

const SCAN_STEPS = [['send', 'Sending the command to the Hub'], ['pending', 'Waiting for the target machine'], ['claimed', 'Downloading and scanning the source'], ['done', 'Preparing the list']]
const INSTALL_STEPS = [['send', 'Sending the command to the Hub'], ['pending', 'Waiting for the target machine'], ['claimed', 'Installing on the target machine'], ['done', 'Done']]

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
      <Modal title="Scanning the source" onClose={() => {}} busy wide>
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
      <Modal title={done ? 'Installation result' : 'Installing skills…'} onClose={done ? onBack : () => {}} busy={!done} wide>
        <div className="stack">
          {done ? null : <SkillProgress stage={stage} steps={INSTALL_STEPS} />}
          <ul className="list install-results">
            {results.map((r) => (
              <li key={r.path || r.name} className={'row res-' + r.state}>
                <span className="res-icon" aria-hidden="true">{r.state === 'ok' ? '✓' : r.state === 'fail' ? '✕' : r.state === 'run' ? '…' : '·'}</span>
                <span><strong>{r.name}</strong>{r.path ? <small> {r.path}</small> : null}
                  <small> {r.state === 'wait' ? 'waiting' : r.state === 'run' ? 'downloading and installing…' : r.message}</small></span>
              </li>
            ))}
          </ul>
          {done ? <div className="actions"><button type="button" className="primary" onClick={onBack}>Done</button></div> : <p className="note">Do not close this window until it finishes.</p>}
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
          <input type="checkbox" className="pk-check" checked={p.on} disabled={have} aria-label={'Select ' + sk.name}
            onChange={(e) => setOne(sk.path, { on: e.target.checked })} />
          <div className="pk-body" onClick={() => !have && setOne(sk.path, { on: !p.on })}>
            <div className="pk-title">
              <strong>{sk.name}</strong>
              {have ? <span className="badge">Already installed</span> : null}
            </div>
            <p className="pk-desc">{sk.description || 'No description'}</p>
            <div className="pk-meta">
              <span>{sk.files} berkas</span><span>{fmtBytes(sk.bytes)}</span>
              {sk.path ? <span title={sk.path}>{sk.path}</span> : null}
            </div>
          </div>
          {p.on && !have ? (
            <div className="pk-dest">
              <label>
                <span>Save as</span>
                <input value={p.name} aria-invalid={bad} spellCheck={false} autoCapitalize="none" autoCorrect="off" autoComplete="off"
                  onChange={(e) => setOne(sk.path, { name: e.target.value })} />
              </label>
              {bad
                ? <small className="bad">{!SKILL_NAME.test(p.name) ? 'Lowercase letters, digits, hyphens' : have ? 'Already installed' : 'Duplicate name'}</small>
                : <small>Lowercase letters, digits and hyphens.</small>}
            </div>
          ) : null}
        </li>
      )
    }
    return (
      <Modal title="Choose the skills to install" onClose={onBack} wide>
        <div className="pk">
          <p className="note">{runtime ? runtime + ' · ' : ''}<strong>{found.total}</strong> skills found in <code>{src}</code> · download {fmtBytes(found.bytes)}{found.total > skills.length ? ' · ' + skills.length + ' first shown' : ''}</p>
          <div className="pk-bar">
            <input type="search" value={filter} aria-label="Search skills" placeholder={'Search in ' + skills.length + ' skills…'} onChange={(e) => setFilter(e.target.value)} />
            <button type="button" className="ghost small" onClick={() => setMany(true)}>Select all{filter ? ' results' : ''}</button>
            <button type="button" className="ghost small" onClick={() => setMany(false)}>Clear</button>
          </div>
          <div className="pk-scroll">
            {groups.map((g) => (
              <section key={g.name || '.'} className="pk-group">
                {grouped ? (
                  <header className="pk-ghead">
                    <strong>{g.name || 'Other'}</strong>
                    <span className="badge">{g.items.filter((sk) => picked[sk.path].on).length}/{g.items.length}</span>
                    <span className="spacer" />
                    <button type="button" className="link small" onClick={() => toggleGroup(g.items, true)}>All</button>
                    <button type="button" className="link small" onClick={() => toggleGroup(g.items, false)}>None</button>
                  </header>
                ) : null}
                <ul className="pk-list">{g.items.map(row)}</ul>
              </section>
            ))}
            {shown.length === 0 ? <p className="note pk-empty">No skill matches “{filter}”.</p> : null}
          </div>
          <div className="callout warn" role="note">
            <strong>Read before installing</strong>
            <ul>
              <li>A skill is a set of instructions (sometimes with scripts) that an agent reads and runs. An untrusted source can steer the agent into doing something harmful.</li>
              <li>Only the chosen folders are copied. No install scripts are run, symlinks are skipped, and existing skills are not overwritten.</li>
            </ul>
            <label className="check"><input type="checkbox" checked={aware} onChange={(e) => setAware(e.target.checked)} /> I understand and trust this source</label>
          </div>
          <footer className="pk-foot">
            <span className="pk-sum"><strong>{chosen.length}</strong> selected · {fmtBytes(totalBytes)}</span>
            <span className="spacer" />
            <button type="button" className="ghost" onClick={() => setStep('source')}>Back</button>
            <button type="button" className="primary" disabled={!canInstall} onClick={install}
              title={chosen.length === 0 ? 'Choose at least one skill' : !aware ? 'Tick the statement above' : ''}>
              {chosen.length > 1 ? 'Install ' + chosen.length + ' skill' : 'Install skills'}
            </button>
          </footer>
        </div>
      </Modal>
    )
  }
  return (
    <Modal title="Install skills from a URL" onClose={onBack}>
      <div className="stack">
        <HelpTip label="More information" text={<>{runtime ? runtime + ' · ' : ''}The target machine downloads the source itself and then lists the skills inside. You choose which ones to install.</>} />
        <label>Source
          <input value={source} placeholder="https://github.com/owner/repo · npm:package-name · https://…/skill.tgz · https://…/SKILL.md" onChange={(e) => setSource(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && srcOk) scan() }} />
        </label>
        {scanError ? <FailedLoad onRetry={scan}>{scanError}</FailedLoad> : null}
        <ul className="note src-help">
          <li>GitHub repo (all skills inside) or folder: <code>…/tree/main/skills</code></li>
          <li>npm package: <code>npm:package-name@version</code></li>
          <li>Archive <code>.tgz</code> / <code>.tar.gz</code>, or a single file <code>SKILL.md</code></li>
        </ul>
        <div className="actions">
          <button type="button" className="ghost" onClick={onBack}>Cancel</button>
          <button type="button" className="primary" disabled={!srcOk} onClick={scan}>Check source</button>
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
      if (live) setProviders({ loading: false, options: r.status === 'done' ? (JSON.parse(r.content || '{}').options || []) : [], note: r.status === 'done' ? '' : r.message || 'failed' })
    }).catch((e) => live && setProviders({ loading: false, options: [], note: errMsg(e) }))
    return () => { live = false }
  }, [mode, reloadN])
  const loadModels = useCallback((key) => {
    const hit = cache.current.get(key)
    if (hit) return Promise.resolve(hit)
    return callRef.current('config-models', 'config', JSON.stringify({ provider: key })).then((r) => {
      if (r.status !== 'done') throw new Error(r.message || 'failed')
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
      if (r.status !== 'done') throw new Error(r.message || 'Failed')
      showOk(okText + ' ' + (r.message || ''))
      onDone(op)
    } catch (e) {
      showError(e && e.message ? e.message : String(e))
    } finally { setBusy(false) }
  }
  const trimmed = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v.trim() !== '').map(([k, v]) => [k, v.trim()]))
  const title = runtime === 'hermes' ? (mode === 'add' ? 'New Hermes profile' : 'Delete Hermes profile') : mode === 'add' ? 'New agent' : mode === 'edit' ? 'Change identity · ' + agentId : 'Delete agent · ' + agentId
  return (
    <Modal title={title} onClose={onBack} busy={busy}>
      <div className="stack">
        {busy ? <WaitLine active={busy} stage={stage} label="Waiting for the target machine" /> : null}
        {runtime === 'hermes' && mode === 'add' ? (
          <>
            <HelpTip label="More information" text={<>Creates a new Hermes profile through <code>hermes profile create</code>: its own configuration, keys and skills. Becoming a separate agent on the Hub needs its own gateway and peer; until that is installed, this profile can be chosen as a target in "Tools &amp; plugins".</>} />
            <label className="field"><span>Profile ID (lowercase letters and digits)</span><input value={f.id} onChange={(e) => set('id', e.target.value.toLowerCase().replace(/[^a-z0-9]/g, ''))} placeholder="e.g. sales" /></label>
            <label className="field"><span>Description (optional)</span><input value={f.desc} maxLength={120} onChange={(e) => set('desc', e.target.value)} /></label>
            <label className="field"><span><input type="checkbox" checked={f.clone} onChange={(e) => set('clone', e.target.checked)} /> Copy configuration, keys and skills from the default profile (chat channel tokens are not copied)</span></label>
            <div className="actions"><button type="button" className="ghost" onClick={onBack}>Cancel</button>
              <button type="button" className="primary" disabled={busy || !/^[a-z][a-z0-9]{1,30}$/.test(f.id) || f.id === 'default'} onClick={() => run('agent-add', trimmed({ id: f.id, description: f.desc, ...(f.clone ? { clone: 'true' } : {}) }), 'Profile created.')}>{busy ? 'Creating…' : 'Create profile'}</button></div>
          </>
        ) : null}
        {runtime === 'hermes' && mode === 'delete' ? (
          <>
            <div className="callout warn">The profile is deleted after being exported to an archive (.tar.gz) in the folder <code>archive</code> next to the Hermes configuration. The default profile cannot be deleted, and a profile whose gateway is running is refused.</div>
            <label className="field"><span>Profile</span><select value={f.profile} onChange={(e) => { set('profile', e.target.value); set('confirm', '') }}><option value="">Choose a profile…</option>{profiles.map((x) => <option key={x} value={x}>{x}</option>)}</select></label>
            {profiles.length === 0 ? <p className="note">No profile besides the default yet.</p> : null}
            {f.profile ? <label className="field"><span>Type <b>{f.profile}</b> to confirm</span><input value={f.confirm} onChange={(e) => set('confirm', e.target.value)} autoComplete="off" /></label> : null}
            <div className="actions"><button type="button" className="ghost" onClick={onBack}>Cancel</button>
              <button type="button" className="primary danger" disabled={busy || !f.profile || f.confirm !== f.profile} onClick={() => run('agent-delete', { confirm: f.confirm, profile: f.profile }, 'Profile deleted.')}>{busy ? 'Archiving and deleting…' : 'Archive, then delete'}</button></div>
          </>
        ) : null}
        {runtime !== 'hermes' && mode === 'add' ? (
          <>
            <HelpTip label="More information" text={<>The new agent is created on the local OpenClaw gateway through the official command <code>openclaw agents add</code>, with its own working folder.</>} />
            <label className="field"><span>Agent ID (lowercase letters, digits, hyphens)</span><input value={f.id} onChange={(e) => set('id', e.target.value.toLowerCase())} placeholder="e.g. sales" /></label>
            <label className="field"><span>Display name (optional)</span><input value={f.name} maxLength={60} onChange={(e) => set('name', e.target.value)} /></label>
            <label className="field"><span>Emoji (optional)</span><input value={f.emoji} maxLength={8} onChange={(e) => set('emoji', e.target.value)} /></label>
            <label className="field"><span>Model provider (to filter the list)</span>
              <Pick field={{ hint: 'e.g. xai' }} value={prov} options={providers.options} loading={providers.loading} disabled={busy} onChange={(v) => { setProv(v); set('model', '') }} />
              <LoadState what="providers" loading={providers.loading} options={providers.options} note={providers.note} onReload={reload} />
            </label>
            <label className="field"><span>Main model (empty = gateway default model)</span>
              <Pick field={{ hint: 'e.g. xai/grok-4.5' }} value={f.model} options={models.options} loading={models.loading} disabled={busy} onChange={(v) => set('model', v)} />
              <LoadState what={'model' + (prov ? ' ' + prov : '')} loading={models.loading} options={models.options} note={models.note} onReload={reload} />
            </label>
            <div className="field">
              <span>Fallback models (optional)</span>
              <ChainEditor value={fb} providers={providers} loadModels={loadModels} disabled={busy} onChange={setFb} onInstall={onInstall} />
            </div>
            <HelpTip label="More information" text={<>A provider or model that is not in the list? <button type="button" className="ghost" disabled={busy} onClick={onInstall}>Install a new model (API key / OAuth)…</button> This form will close; open “+ New agent” again afterwards.</>} />
            <div className="actions"><button type="button" className="ghost" onClick={onBack}>Cancel</button>
              <button type="button" className="primary" disabled={busy || !idOk || fbBad} onClick={() => run('agent-add', trimmed({ id: f.id, name: f.name, emoji: f.emoji, model: f.model, fallbacks: fb }), 'Agent added.')}>{busy ? 'Creating… ' + (STATUS_ID[stage] || stage) : 'Create agent'}</button></div>
          </>
        ) : null}
        {runtime !== 'hermes' && mode === 'edit' ? (
          <>
            <HelpTip label="More information" text={<>Changes the agent's name, emoji and theme through <code>openclaw agents set-identity</code>. Fill in only what you want to change.</>} />
            <label className="field"><span>Display name</span><input value={f.name} maxLength={60} onChange={(e) => set('name', e.target.value)} /></label>
            <label className="field"><span>Emoji</span><input value={f.emoji} maxLength={8} onChange={(e) => set('emoji', e.target.value)} /></label>
            <label className="field"><span>Theme</span><input value={f.theme} maxLength={60} onChange={(e) => set('theme', e.target.value)} /></label>
            <div className="actions"><button type="button" className="ghost" onClick={onBack}>Cancel</button>
              <button type="button" className="primary" disabled={busy || Object.keys(trimmed({ name: f.name, emoji: f.emoji, theme: f.theme })).length === 0} onClick={() => run('agent-update', trimmed({ name: f.name, emoji: f.emoji, theme: f.theme }), 'Identity updated.')}>{busy ? 'Saving…' : 'Save'}</button></div>
          </>
        ) : null}
        {runtime !== 'hermes' && mode === 'delete' ? (
          <>
            <div className="callout warn">This detaches the agent <b>{agentId}</b> from the gateway. Beforehand the machine makes a backup archive (.tgz) in the folder <code>archive</code> next to the OpenClaw configuration file. OpenClaw itself leaves the agent's working folder and state on disk; delete them manually if needed. Restoring from the archive is not available in the dashboard. The built-in agent and agents that still have routing rules are refused.</div>
            <label className="field"><span>Type <b>{agentId}</b> to confirm</span><input value={f.confirm} onChange={(e) => set('confirm', e.target.value)} autoComplete="off" /></label>
            <div className="actions"><button type="button" className="ghost" onClick={onBack}>Cancel</button>
              <button type="button" className="primary danger" disabled={busy || f.confirm !== agentId} onClick={() => run('agent-delete', { confirm: f.confirm }, 'Agent deleted.')}>{busy ? 'Archiving and deleting… ' + (STATUS_ID[stage] || stage) : 'Archive and delete'}</button></div>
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
        <p className="note">{runtime ? runtimeLabel(runtime) + ' · ' : ''}{(skills || []).length} skill{canManage ? '' : ' (read-only)'}</p>
        <div className="md-bar">
          {(skills || []).length > 8 ? <input value={filter} placeholder="Search skills…" onChange={(e) => setFilter(e.target.value)} /> : <span />}
          {canManage ? <span className="actions">{runtime === 'hermes' ? <><button type="button" className="ghost" onClick={() => open({ kind: 'agent', mode: 'add' })}>+ New profile</button><button type="button" className="ghost" onClick={() => open({ kind: 'agent', mode: 'delete' })}>Delete profile</button></> : null}{runtime === 'openclaw' && !peerId ? <><button type="button" className="ghost" onClick={() => open({ kind: 'agent', mode: 'add' })}>+ New agent</button><button type="button" className="ghost" onClick={() => open({ kind: 'agent', mode: 'edit' })}>Change identity</button><button type="button" className="ghost" onClick={() => open({ kind: 'agent', mode: 'delete' })}>Delete agent</button></> : null}<button type="button" className="ghost" onClick={() => open({ kind: 'config', tab: 'form' })}>Configuration</button><button type="button" className="ghost" onClick={() => open({ kind: 'ext', tab: 'plugin' })}>Tools &amp; plugin</button><button type="button" className="ghost" onClick={() => open({ kind: 'install' })}>Install from URL</button><button type="button" className="primary" onClick={() => open({ kind: 'edit' })}>+ Add skill</button></span> : null}
        </div>
        {shown.length === 0 ? <p className="note">No skills{filter ? ' matching' : ' detected'}.</p> : (
          <ul className="list skill-list">
            {shown.map((s) => (
              <li key={s.name} className="row">
                <button type="button" className="skill-open" onClick={() => open({ kind: 'view', skill: s })} title="View skill content">
                  <strong>{s.name}</strong>{s.description ? <small>{s.description}</small> : null}
                </button>
              </li>
            ))}
          </ul>
        )}
        {recent.length > 0 ? (
          <div>
            <strong>Last command</strong>
            <ul className="list">
              {recent.map((c) => <li key={c.id} className="row"><span>{OP_ID[c.op] || c.op} {c.skill} · {STATUS_ID[c.status] || c.status}{c.message ? ' · ' + c.message : ''}</span></li>)}
            </ul>
          </div>
        ) : null}
        <div className="actions"><button type="button" className="ghost" onClick={onClose}>Close</button></div>
      </div>
    </Modal>
  )
}
