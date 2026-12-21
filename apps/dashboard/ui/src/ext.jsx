import { useCallback, useEffect, useRef, useState } from 'react'
import { Modal, useDash } from './ui.jsx'
import { useSkillApi, useElapsed, PeerOfflineNote } from './skills.jsx'
import { HelpTip } from './widgets'
import { OpenableAddress } from './safe-url.jsx'

// Spinner + seconds while something is being read from or done on the target machine.
function Busy({ active, children }) {
  const secs = useElapsed(active)
  if (!active) return null
  return <span className="pending load-state"><span className="spin" />{children} {secs} dtk{secs >= 10 ? ' (the first time can take longer)' : ''}</span>
}

const AUTH_ID = { qr: 'Scan QR code', token: 'Token / API key', none: 'No login' }
const KIND_ID = { plugin: 'Plugin', tool: 'Toolset', mcp: 'MCP server', channel: 'Channel' }

// One tool/plugin/channel manager for any runtime: every list, form and action comes from what the
// agent's own CLI reports, so nothing here is specific to one plugin or provider.
export function ExtView({ agentId, peerId, runtime, canManage, initialTab, onTab, onBack }) {
  const { showError, showOk } = useDash()
  const call = useSkillApi(agentId, peerId)
  const [tab, setTab] = useState(initialTab || 'plugin')
  useEffect(() => {
    if (initialTab) setTab((current) => (current === initialTab ? current : initialTab))
  }, [initialTab])
  const [data, setData] = useState({ loading: true })
  const [busy, setBusy] = useState(false)
  const [open, setOpen] = useState(null) // { kind, name } being configured
  const [sel, setSel] = useState({ all: false, ids: [] }) // profiles/agents a change applies to
  const live = useRef(true)
  useEffect(() => () => { live.current = false }, [])

  const targetsStr = sel.all ? '*' : sel.ids.join(',')
  const act = useCallback(async (payload, { sealed } = {}) => {
    let body = payload
    if (runtime === 'hermes' && targetsStr && !payload.targets) body = { ...payload, targets: targetsStr }
    if (sealed) {
      const k = await call('secret-key', 'config', '')
      if (k.status !== 'done') throw new Error(k.message || 'The machine did not return an encryption key')
      body = { ...body, secret: sealed, publicKey: JSON.parse(k.content || '{}').publicKey }
    }
    const r = await call('ext-act', 'ext', JSON.stringify(body), { timeoutMs: 330000 })
    if (r.status !== 'done') throw new Error(r.message || 'Failed')
    return r
  }, [call, runtime, targetsStr])

  // Hermes starts its CLI once per list (seconds each, one after another on the machine), so the list is read in two
  // parts: "core" (plugins, MCP, channels, profiles) and "tool" (toolsets). The part of the tab the user is looking
  // at is asked first; the other follows as soon as that one is back, so it is ready when its tab is opened.
  // "fresh" (the Reload button) skips the machine's saved answer. Other runtimes have the one part.
  const [tools, setTools] = useState({ state: 'idle', items: [], error: '' })
  const [nonce, setNonce] = useState(0)
  const gen = useRef(0)
  const started = useRef({ core: false, tool: false })
  const freshRef = useRef(false)
  const startRef = useRef(null)
  startRef.current = (part) => {
    if (started.current[part] || (part === 'tool' && runtime !== 'hermes')) return
    started.current[part] = true
    const g = gen.current
    const current = () => live.current && g === gen.current
    const body = { action: 'list', ...(runtime === 'hermes' ? { scope: part } : {}), ...(freshRef.current ? { fresh: true } : {}) }
    const message = (e) => (e && e.message ? e.message : String(e))
    call('ext-get', 'ext', JSON.stringify(body), { timeoutMs: 180000 }).then((r) => {
      if (r.status !== 'done') throw new Error(r.message || 'Failed to read the list')
      const res = JSON.parse(r.content || '{}')
      if (!current()) return
      if (part === 'core') setData({ ...res, loading: false })
      else setTools({ state: 'done', items: res.items || [], error: '' })
    }).catch((e) => {
      if (!current()) return
      if (part === 'core') setData({ loading: false, error: message(e) })
      else setTools({ state: 'error', items: [], error: message(e) })
    }).then(() => {
      if (current()) startRef.current(part === 'core' ? 'tool' : 'core')
    })
    if (part === 'tool') setTools((t) => (t.state === 'idle' ? { ...t, state: 'loading' } : t))
  }
  const load = useCallback((fresh) => {
    gen.current += 1
    started.current = { core: false, tool: false }
    freshRef.current = fresh === true
    setData((d) => ({ ...d, loading: true, error: '' }))
    setTools({ state: 'idle', items: [], error: '' })
    setNonce((n) => n + 1)
  }, [])
  const wanted = tab === 'tool' ? 'tool' : 'core'
  useEffect(() => { startRef.current(wanted) }, [wanted, nonce, call, runtime])

  async function run(fn, okText) {
    setBusy(true)
    try { const r = await fn(); showOk(okText || r.message); await load() } catch (e) { showError(e && e.message ? e.message : String(e)) } finally { if (live.current) setBusy(false) }
  }

  // An older plugin ignores the scope and answers with everything, so the same toolset can arrive twice.
  const seen = new Set()
  const items = [...tools.items, ...(data.items || [])].filter((i) => i.kind === (tab === 'channel' ? '-' : tab) && !seen.has(i.kind + '/' + i.name) && seen.add(i.kind + '/' + i.name))
  const partBusy = tab === 'tool' ? tools.state === 'idle' || tools.state === 'loading' : data.loading
  const anyBusy = data.loading || tools.state === 'loading'
  const shown = !partBusy
  const coreErr = tab === 'tool' ? '' : data.error
  const targets = data.targets || []
  const tabs = runtime === 'hermes' ? ['plugin', 'tool', 'mcp', 'channel'] : ['plugin', 'mcp', 'channel']
  const tabName = { plugin: 'Plugin', tool: 'Toolset', mcp: 'MCP server', channel: 'Communication channels' }
  return (
    <Modal title={'Tools & plugin · ' + agentId} onClose={onBack} busy={busy} wide>
      <div className="stack">
        <PeerOfflineNote peerId={peerId} />
        <div className="md-bar">
          <span className="tabs">{tabs.map((k) => <button key={k} type="button" className={tab === k ? 'primary' : 'ghost'} onClick={() => { setTab(k); setOpen(null); if (onTab) onTab(k) }}>{tabName[k]}</button>)}</span>
          <button type="button" className="ghost" disabled={busy || anyBusy} onClick={() => load(true)}>Reload</button>
        </div>
        {partBusy ? <><Busy active>Reading from the machine…</Busy><div className="skeleton" aria-hidden="true"><div className="skel-row"><span className="skel" /><span className="skel" /><span className="skel" /><span className="skel" /></div><div className="skel-row"><span className="skel" /><span className="skel" /><span className="skel" /><span className="skel" /></div></div></> : null}
        {tab === 'tool' && tools.state === 'error' ? <p className="note err">{tools.error}</p> : null}
        {shown && !coreErr && tab !== 'channel' ? <StatusSummary tab={tab} items={items} /> : null}
        {shown && canManage && targets.length > 1 && tab !== 'channel' ? <TargetPicker runtime={runtime} targets={targets} sel={sel} setSel={setSel} /> : null}
        {coreErr ? <p className="note err">{coreErr}</p> : null}
        {shown && !coreErr && !(tab === 'tool' && tools.state === 'error') && tab !== 'channel' ? (
          <>
            {items.length === 0 ? <p className="note">None yet {KIND_ID[tab].toLowerCase()} installed.</p> : (
              <ul className="list">
                {items.map((i) => (
                  <li key={i.name} className="row ext-row">
                    <span><strong>{i.name}</strong> {i.version ? <small> v{i.version}</small> : null} <AccountPill {...accountOf(tab, i)} />{i.source ? <small> · {i.source}</small> : null}{i.description ? <small className="block">{i.description}</small> : null}{i.detail ? <small className="block">{i.detail}</small> : null}{tab === 'mcp' && !i.signedIn ? <small className="block">No account yet. Open Settings for a token, or Login.</small> : null}</span>
                    {canManage ? (
                      <span className="actions">
                        {tab !== 'tool' ? <button type="button" className="ghost" disabled={busy} onClick={() => setOpen(open && open.name === i.name ? null : { kind: tab, name: i.name })}>Settings</button> : null}
                        {tab === 'plugin' || tab === 'tool' ? <button type="button" className="ghost" disabled={busy} onClick={() => run(() => act({ action: i.enabled ? 'disable' : 'enable', kind: tab, name: i.name }))}>{i.enabled ? 'Disable' : 'Enable'}</button> : null}
                        {runtime === 'openclaw' && tab === 'plugin' && targetsStr ? (
                          <>
                            <button type="button" className="ghost" disabled={busy} onClick={() => run(() => act({ action: 'grant', kind: 'plugin', name: i.name, targets: targetsStr }))}>Allow selected agents</button>
                            <button type="button" className="ghost" disabled={busy} onClick={() => run(() => act({ action: 'revoke', kind: 'plugin', name: i.name, targets: targetsStr }))}>Revoke</button>
                          </>
                        ) : null}
                        {tab === 'mcp' && i.signedIn ? <span className="callout ok" role="status">Installed</span> : null}
                        {tab === 'mcp' ? <Login kind="mcp" name={i.name} call={call} disabled={busy} label={i.signedIn ? 'Sign in again' : 'Login'} /> : null}
                        {i.source !== 'bundled' && tab !== 'tool' ? <button type="button" className="ghost" disabled={busy} onClick={() => { if (window.confirm('Delete ' + i.name + '?')) run(() => act({ action: 'remove', kind: tab, name: i.name })) }}>Delete</button> : null}
                      </span>
                    ) : null}
                    {open && open.name === i.name ? <Detail kind={tab} name={i.name} runtime={runtime} signedIn={!!i.signedIn} call={call} act={act} run={run} busy={busy} canManage={canManage} /> : null}
                  </li>
                ))}
              </ul>
            )}
            {canManage && tab === 'plugin' ? <Installer runtime={runtime} call={call} act={act} run={run} busy={busy} /> : null}
            {canManage && tab === 'mcp' ? <McpAdd runtime={runtime} act={act} run={run} busy={busy} /> : null}
          </>
        ) : null}
        {!partBusy && !coreErr && tab === 'channel' ? <Channels runtime={runtime} channels={data.channels || []} canManage={canManage} call={call} act={act} run={run} busy={busy} /> : null}
        <div className="actions"><button type="button" className="ghost" onClick={onBack}>Back</button></div>
      </div>
    </Modal>
  )
}

// Details a plugin states about itself, then a field for every credential it mentions, plus a free one.
// Which profiles (Hermes) or agents (OpenClaw) a change is applied to: none picked = the default only.
function accountOf(tab, item) {
  if (tab === 'mcp') {
    if (item.enabled === false) return { state: 'off', label: 'Disabled' }
    if (item.signedIn) return { state: 'ok', label: 'Signed in' }
    return { state: 'warn', label: 'Not signed in' }
  }
  if (item.enabled === false) return { state: 'off', label: 'Disabled' }
  if (item.enabled) return { state: 'ok', label: 'Active' }
  return { state: 'off', label: 'Unknown status' }
}

function AccountPill({ state, label }) {
  const tone = state === 'ok' ? 'ok' : state === 'bad' ? 'bad' : state === 'warn' ? 'warn' : ''
  return <span className={'pill ' + tone}>{label}</span>
}

function StatusSummary({ tab, items }) {
  const rows = items.map((item) => accountOf(tab, item))
  const count = (state) => rows.filter((row) => row.state === state).length
  const word = KIND_ID[tab] || 'Item'
  if (rows.length === 0) return <p className="note">None yet {word.toLowerCase()} on this machine.</p>
  return (
    <p className="note" role="status">
      {word}: {count('ok')} {tab === 'mcp' ? 'signed in' : 'active'}
      {count('warn') ? `, ${count('warn')} not signed in` : ''}
      {count('off') ? `, ${count('off')} disabled` : ''}
      {count('bad') ? `, ${count('bad')} failed` : ''}.
    </p>
  )
}

function TargetPicker({ runtime, targets, sel, setSel }) {
  const word = runtime === 'hermes' ? 'profile' : 'agent'
  const toggle = (id) => setSel((s) => ({ all: false, ids: s.ids.includes(id) ? s.ids.filter((x) => x !== id) : [...s.ids, id] }))
  return (
    <div className="ext-detail">
      <strong>{runtime === 'hermes' ? 'Apply to profile' : 'Agents that may use the plugin'}</strong>
      <HelpTip label="More information" text={<>{runtime === 'hermes'
        ? 'Install, enable, and save key apply to the ticked profiles (none = the default profile). Each profile keeps its own keys through the official Hermes command.'
        : 'A plugin is installed once for the whole gateway. Tick the agents, then press "Allow selected agents" on the plugin; "Revoke" removes them again.'}</>} />
      <label><input type="checkbox" checked={sel.all} onChange={(e) => setSel({ all: e.target.checked, ids: [] })} /> All {word} ({targets.length})</label>
      {targets.map((t) => (
        <label key={t.id} className="block"><input type="checkbox" checked={sel.all || sel.ids.includes(t.id)} disabled={sel.all} onChange={() => toggle(t.id)} /> {t.id}{t.label ? <small> · {t.label}</small> : null}</label>
      ))}
    </div>
  )
}

function Detail({ kind, name, runtime, signedIn, call, act, run, busy, canManage }) {
  const [d, setD] = useState({ loading: true })
  const [probe, setProbe] = useState('')
  const [keys, setKeys] = useState({})
  const [extra, setExtra] = useState({ name: '', value: '' })
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    let dead = false
    setD({ loading: true })
    call('ext-get', 'ext', JSON.stringify({ action: 'info', kind, name })).then((r) => {
      if (dead) return
      setD(r.status === 'done' ? { ...JSON.parse(r.content || '{}') } : { error: r.message || 'Failed to read details' })
    }).catch((e) => !dead && setD({ error: e.message }))
    return () => { dead = true }
  }, [call, kind, name, attempt])
  const save = (envName, value) => run(() => act({ action: 'setenv', kind, name, envName }, { sealed: value }), envName + ' saved. Restart the agent for it to take effect.').then(() => setKeys({}))
  if (d.loading) return <Busy active>Reading details…</Busy>
  if (d.error) return <p className="note err" role="alert">Failed to load details: {d.error} <button type="button" className="ghost" onClick={() => setAttempt((n) => n + 1)}>Reload</button></p>
  return (
    <div className="ext-detail">
      {canManage && kind === 'mcp' && runtime === 'hermes' && !signedIn ? <McpCredential name={name} signedIn={false} act={act} run={run} busy={busy} /> : null}
      {d.detail ? <pre className="note-pre">{d.detail}</pre> : null}
      {canManage && kind === 'mcp' ? <div className="actions"><button type="button" className="ghost" disabled={busy} onClick={() => run(async () => { const r = await act({ action: 'probe', kind: 'mcp', name }); const body = r.content ? JSON.parse(r.content) : {}; setProbe(body.detail || r.message || ''); return r }, 'Connection test finished.')}>Test connection</button></div> : null}
      {probe ? <pre className="note-pre">{probe}</pre> : null}
      {canManage && kind === 'mcp' && runtime === 'hermes' && signedIn ? <McpCredential name={name} signedIn act={act} run={run} busy={busy} /> : null}
      {canManage && d.canSetEnv && kind !== 'mcp' ? (
        <>
          {(d.env || []).map((e) => (
            <div key={e.name} className="ext-form-row ext-env">
              <label>{e.name} {e.set ? <small>(already filled)</small> : <small>(not filled)</small>}</label>
              <input type="password" autoComplete="off" placeholder={e.set ? 'fill in to replace' : 'paste key / token'} value={keys[e.name] || ''} onChange={(ev) => setKeys({ ...keys, [e.name]: ev.target.value })} />
              <button type="button" className="primary" disabled={busy || (keys[e.name] || '').length < 4} onClick={() => save(e.name, keys[e.name])}>Save</button>
            </div>
          ))}
          <div className="ext-form-row ext-env">
            <input placeholder="VARIABLE_NAME (optional)" value={extra.name} onChange={(e) => setExtra({ ...extra, name: e.target.value.toUpperCase().replace(/[^A-Z0-9_]/g, '') })} />
            <input type="password" autoComplete="off" placeholder="value" value={extra.value} onChange={(e) => setExtra({ ...extra, value: e.target.value })} />
            <button type="button" className="ghost" disabled={busy || !/^[A-Z][A-Z0-9_]{2,63}$/.test(extra.name) || extra.value.length < 4} onClick={() => save(extra.name, extra.value).then(() => setExtra({ name: '', value: '' }))}>Save variable</button>
          </div>
        </>
      ) : kind === 'mcp' ? null : <HelpTip label="More information" text={<>This plugin's credentials are managed by login or its built-in settings {runtime}.</>} />}
    </div>
  )
}

function McpCredential({ name, signedIn, act, run, busy }) {
  const [open, setOpen] = useState(!signedIn)
  const [token, setToken] = useState('')
  const [clientId, setClientId] = useState('')
  const [secret, setSecret] = useState('')
  const idOk = /^[A-Za-z0-9][A-Za-z0-9._-]{7,80}$/.test(clientId)
  const saveToken = () => run(() => act({ action: 'mcp-cred', kind: 'mcp', name, mode: 'token' }, { sealed: token.trim() }), 'Access token saved. The server uses the Authorization header.').then(() => { setToken(''); setOpen(false) })
  const saveOAuth = () => run(() => act({ action: 'mcp-cred', kind: 'mcp', name, mode: 'oauth', clientId: clientId.trim() }, { sealed: secret }), 'OAuth client saved. Press Login to finish signing in.').then(() => { setSecret(''); setOpen(false) })
  if (!open) {
    return (
      <div className="actions">
        <HelpTip label="More information" text={<>This server's account is already saved. The connection result is above.</>} />
        <button type="button" className="ghost" onClick={() => setOpen(true)}>Replace credentials</button>
      </div>
    )
  }
  return (
    <div className="stack">
      <HelpTip label="More information" text={<>{signedIn
        ? 'New credentials replace the account in use. The value is sealed before it is sent.'
        : 'This server is not signed in. Enter an access token, or the client ID and client secret of an OAuth app you created. The value is sealed before it is sent.'}</>} />
      <div className="ext-form-row">
        <input type="password" autoComplete="off" placeholder="access token" value={token} onChange={(e) => setToken(e.target.value)} />
        <button type="button" className="primary" disabled={busy || token.trim().length < 8} onClick={saveToken}>Save token</button>
      </div>
      <div className="ext-form-row">
        <input placeholder="OAuth client ID" value={clientId} onChange={(e) => setClientId(e.target.value.trim())} />
        <input type="password" autoComplete="off" placeholder="client secret" value={secret} onChange={(e) => setSecret(e.target.value)} />
        <button type="button" className="ghost" disabled={busy || !idOk || secret.length < 8} onClick={saveOAuth}>Save OAuth</button>
      </div>
    </div>
  )
}

function Installer({ runtime, call, act, run, busy }) {
  const [q, setQ] = useState('')
  const [res, setRes] = useState(null)
  const [src, setSrc] = useState('')
  const [trust, setTrust] = useState(false)
  const [accept, setAccept] = useState(false)
  const [searching, setSearching] = useState(false)
  async function search() {
    setSearching(true)
    try {
      const r = await call('ext-get', 'ext', JSON.stringify({ action: 'search', query: q.trim() }))
      setRes(r.status === 'done' ? JSON.parse(r.content || '{}').results || [] : [])
      if (r.status !== 'done') throw new Error(r.message)
    } catch (e) { setRes([]) ; run(() => Promise.reject(e)) } finally { setSearching(false) }
  }
  const install = (source) => run(() => act({ action: 'install', kind: 'plugin', source, accept: accept ? 'true' : 'false' }), source + ' installed.')
  return (
    <div className="field ext-installer">
      <span>Search for or install a new plugin</span>
      <div className="ext-form-row">
        <input placeholder="search, e.g. tavily" value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') search() }} />
        <button type="button" className="ghost" disabled={searching} onClick={search}>{searching ? 'Searching…' : 'Search'}</button>
      </div>
      <label className="callout warn ext-trust"><input type="checkbox" checked={trust} onChange={(e) => setTrust(e.target.checked)} /><span>I trust this plugin source: a plugin runs code on this agent's machine and can read its data. Installs are recorded in the audit log.</span></label>
      {res ? (res.length === 0 ? <p className="note">No results.</p> : (
        <ul className="list">{res.map((r) => (
          <li key={r.name + (r.source || '')} className="row"><span><strong>{r.name}</strong>{r.version ? <small> v{r.version}</small> : null}{r.description ? <small className="block">{r.description}</small> : null}</span>
            <button type="button" className="primary" disabled={busy || !trust} title={trust ? '' : 'Tick the trust box above first'} onClick={() => install(r.source || r.name)}>{r.source === 'bundled' ? 'Enable' : 'Install'}</button></li>
        ))}</ul>
      )) : null}
      <div className="ext-form-row">
        <input placeholder="or paste a Git link / URL, owner/repo, npm:package, name@marketplace" value={src} onChange={(e) => setSrc(e.target.value.trim())} />
        <button type="button" className="primary" disabled={busy || !trust || src.length < 2} onClick={() => install(src)}>Install from this source</button>
      </div>
      {runtime === 'openclaw' ? <label className="check"><input type="checkbox" checked={accept} onChange={(e) => setAccept(e.target.checked)} /> Accept the capabilities the plugin asks for</label> : null}
    </div>
  )
}

function mcpUrlOk(raw) {
  try {
    const u = new URL(raw)
    if (u.protocol !== 'https:' || u.username || u.password || !u.hostname || raw.length > 300 || /[\s"'`$;&|<>\\]/.test(raw)) return false
    return !/(?:^|[?&])(?:api_?key|token|secret|password|access_token|authorization)=/i.test(u.search)
  } catch { return false }
}

function McpAdd({ act, run, busy }) {
  const [f, setF] = useState({ name: '', mode: 'url', url: '', command: '', args: '', oauth: false })
  const ok = /^[A-Za-z0-9][\w.-]{0,63}$/.test(f.name) && (f.mode === 'url' ? mcpUrlOk(f.url) : /^[A-Za-z0-9][\w./:@+-]*$/.test(f.command))
  return (
    <div className="field ext-form">
      <span>Add MCP server</span>
      <div className="ext-form-row">
        <input placeholder="server name" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value.trim() })} />
        <select value={f.mode} onChange={(e) => setF({ ...f, mode: e.target.value })}><option value="url">Web address (HTTPS)</option><option value="cmd">Local command (stdio)</option></select>
      </div>
      {f.mode === 'url'
        ? <div className="ext-form-row"><input placeholder="https://…/mcp" value={f.url} onChange={(e) => setF({ ...f, url: e.target.value.trim() })} /><label className="check"><input type="checkbox" checked={f.oauth} onChange={(e) => setF({ ...f, oauth: e.target.checked })} /> <span>OAuth login</span></label></div>
        : <div className="ext-form-row"><input placeholder="command, e.g. npx" value={f.command} onChange={(e) => setF({ ...f, command: e.target.value.trim() })} /><input placeholder="arguments separated by spaces" value={f.args} onChange={(e) => setF({ ...f, args: e.target.value })} /></div>}
      <div className="actions"><button type="button" className="primary" disabled={busy || !ok} onClick={() => run(() => act({ action: 'install', kind: 'mcp', name: f.name, ...(f.mode === 'url' ? { url: f.url, auth: f.oauth ? 'oauth' : '' } : { command: f.command, args: f.args }) }))}>Add server</button></div>
    </div>
  )
}

// Connected channels stay visible with their live status. Another channel is added from the list below.
function AllowEditor({ channel, ids, busy, onSave }) {
  const [list, setList] = useState(ids)
  const [draft, setDraft] = useState('')
  const key = ids.join(',')
  useEffect(() => { setList(ids) }, [key])
  const add = () => {
    const value = draft.trim().replace(/\s+/g, '')
    if (!value || list.includes(value)) return
    setList([...list.filter((id) => id !== '*'), value])
    setDraft('')
  }
  return (
    <div className="stack">
      <span>Who may contact the bot {channel === 'whatsapp' ? 'WhatsApp' : channel}</span>
      <div className="ext-allow-card">
        {list.length === 0 ? <p className="note">No IDs yet. The bot replies to no one until one is added.</p> : (
          <ul className="list">
            {list.map((id) => (
              <li key={id} className="row ext-row">
                <span><strong>{id === '*' ? 'Everyone (less safe)' : id}</strong></span>
                <button type="button" className="ghost" disabled={busy} onClick={() => setList(list.filter((item) => item !== id))}>Delete</button>
              </li>
            ))}
          </ul>
        )}
        <label className="check ext-everyone">
          <input type="checkbox" checked={list.includes('*')} onChange={(e) => setList(e.target.checked ? ['*'] : list.filter((id) => id !== '*'))} />
          <span>Open to everyone</span>
        </label>
      </div>
      <div className="ext-form-row">
        <input placeholder={channel === 'whatsapp' ? 'number with country code, without +' : 'user id'} value={draft} onChange={(e) => setDraft(e.target.value)} />
        <button type="button" className="ghost" disabled={busy || !draft.trim()} onClick={add}>Add</button>
        <button type="button" className="primary" disabled={busy} onClick={() => onSave(list)}>Save list</button>
      </div>
    </div>
  )
}

const CHAT_ID = { dm: 'private chat', group: 'group', channel: 'channel', supergroup: 'group', thread: 'thread' }

// People and chats the bot has already seen on this channel (Hermes pairing store and channel directory).
const INLINE_MAX = 3

/** A list of people or groups: up to three rows inline, more in a window with search, selection and one action for all selected. */
function AccessList({ title, noun, items, empty, canManage, busy, actionLabel, primary, onOne, onBulk, confirmText }) {
  const [open, setOpen] = useState(false)
  const [q, setQ] = useState('')
  const [sel, setSel] = useState(() => new Set())
  const keys = items.map((i) => i.key).join('|')
  useEffect(() => { setSel((cur) => new Set([...cur].filter((k) => items.some((i) => i.key === k)))) }, [keys]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!open) return undefined
    const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); if (!busy) setOpen(false) } }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [open, busy])
  const needle = q.trim().toLowerCase()
  const shown = needle ? items.filter((i) => (i.label + ' ' + i.id + ' ' + (i.sub || '')).toLowerCase().includes(needle)) : items
  const allShown = shown.length > 0 && shown.every((i) => sel.has(i.key))
  const toggle = (k) => setSel((cur) => { const n = new Set(cur); if (n.has(k)) n.delete(k); else n.add(k); return n })
  const toggleAll = () => setSel((cur) => { const n = new Set(cur); for (const i of shown) { if (allShown) n.delete(i.key); else n.add(i.key) } return n })
  const picked = items.filter((i) => sel.has(i.key))
  const row = (i) => (
    <>
      <span><strong>{i.label}</strong> <small>{i.sub}</small> {i.pill}</span>
      {canManage && (i.act !== false) ? <button type="button" className={primary ? 'primary' : 'ghost'} disabled={busy} onClick={() => onOne(i)}>{actionLabel}</button> : null}
    </>
  )
  const doBulk = async () => {
    if (picked.length === 0) return
    if (confirmText && !window.confirm(confirmText(picked.length))) return
    await onBulk(picked)
    setSel(new Set())
  }
  return (
    <>
      <span>{title} ({items.length})</span>
      {items.length === 0 ? <p className="note">{empty}</p> : (
        <ul className="list">
          {items.slice(0, INLINE_MAX).map((i) => <li key={i.key} className="row ext-row">{row(i)}</li>)}
        </ul>
      )}
      {items.length > INLINE_MAX ? <div className="actions"><button type="button" className="ghost" onClick={() => setOpen(true)}>View all {items.length} {noun}{canManage ? ' / select several' : ''}</button></div> : null}
      {open ? (
        <Modal title={title + ' (' + items.length + ')'} onClose={() => { if (!busy) setOpen(false) }} busy={busy} wide>
          <div className="stack">
            <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder={'Search ' + noun + ' (name or id)'} aria-label={'Search ' + noun} />
            {canManage ? (
              <label className="row"><input type="checkbox" checked={allShown} onChange={toggleAll} disabled={shown.length === 0 || busy} /> <span>Select all shown ({shown.length})</span></label>
            ) : null}
            {shown.length === 0 ? <p className="note">No {noun} matches your search.</p> : (
              <ul className="list access-scroll">
                {shown.map((i) => (
                  <li key={i.key} className="row ext-row">
                    {canManage && i.act !== false ? <input type="checkbox" checked={sel.has(i.key)} onChange={() => toggle(i.key)} disabled={busy} aria-label={'Select ' + i.label} /> : null}
                    <span><strong>{i.label}</strong> <small>{i.sub}</small> {i.pill}</span>
                  </li>
                ))}
              </ul>
            )}
            <div className="actions">
              {canManage ? <button type="button" className={primary ? 'primary' : 'danger'} disabled={busy || picked.length === 0} onClick={doBulk}>{actionLabel} selected ({picked.length})</button> : null}
              <button type="button" className="ghost" disabled={busy} onClick={() => setOpen(false)}>Close</button>
            </div>
          </div>
        </Modal>
      ) : null}
    </>
  )
}

function Detected({ c, runtime, canManage, busy, act, run }) {
  const d = c && c.detected
  if (!d) return null
  const chats = d.chats || []
  const accounts = d.accounts || []
  const lbl = c.label || c.name
  const send = (payload) => act({ kind: 'channel', name: c.name, ...payload })
  const approveP = (a) => send({ action: 'approve', ref: a.ref, ...(a.account ? { account: a.account } : {}) })
  const removeP = (scope, id) => send({ action: 'remove-access', scope, ref: id })
  // One action over several rows: keep going on a failure and say how many went through.
  const many = (rows, fn, done) => run(async () => {
    let n = 0
    let first = ''
    for (const r of rows) { try { await fn(r); n++ } catch (e) { if (!first) first = e && e.message ? e.message : String(e) } }
    if (first) throw new Error(n + ' succeeded, ' + (rows.length - n) + ' failed: ' + first)
    return { message: n + ' ' + done }
  })
  const person = (a) => ({ key: a.id + '|' + (a.account || '') + '|' + (a.ref || ''), id: a.id, label: a.name || a.id, sub: [a.name ? 'id ' + a.id : '', a.since ? a.since.replace('T', ' ').slice(0, 16) : '', a.account ? 'account ' + a.account : '', a.src === 'allowlist' ? 'from the allow list' : ''].filter(Boolean).join(' · '), raw: a })
  const waiting = accounts.filter((a) => a.state === 'waiting').map((a) => ({ ...person(a), act: !!a.ref }))
  const approved = accounts.filter((a) => a.state === 'approved').map((a) => ({ ...person(a), pill: <AccountPill state="ok" label="has access" /> }))
  const groups = chats.filter((x) => x.type !== 'dm').map((x) => ({ key: x.id, id: x.id, label: x.name, sub: (CHAT_ID[x.type] || x.type) + ' · id ' + x.id, pill: x.allowed ? <AccountPill state="ok" label="allowed" /> : null, act: !!x.allowed }))
  return (
    <div className="stack ext-detected">
      <AccessList title="Waiting for approval" noun="requests" items={waiting} canManage={canManage} busy={busy} primary actionLabel="Approve"
        empty="Nobody is waiting. A person who messages the bot for the first time appears here while their code is valid (about 1 hour). Reload this panel to refresh."
        onOne={(i) => run(() => approveP(i.raw), i.label + ' approved. They can now use the bot.')}
        onBulk={(rows) => many(rows, (i) => approveP(i.raw), 'people approved.')} />
      <AccessList title="People with access" noun="people" items={approved} canManage={canManage} busy={busy} actionLabel="Remove access"
        empty="Nobody is allowed through pairing or the allow list yet."
        confirmText={(n) => 'Remove access for ' + n + ' people from ' + lbl + '? The bot will no longer answer them.'}
        onOne={(i) => { if (window.confirm('Remove access for ' + i.label + ' from ' + lbl + '? The bot will no longer answer them.')) run(() => removeP('user', i.id), 'Access for ' + i.label + ' removed.') }}
        onBulk={(rows) => many(rows, (i) => removeP('user', i.id), 'access removed.')} />
      <AccessList title="Groups & chats" noun="groups" items={groups} canManage={canManage} busy={busy} actionLabel="Remove group"
        empty={runtime === 'hermes' ? 'No groups or chats detected yet. Add the bot to a group and send one message; this list refreshes automatically every few minutes.' : 'No groups are allowed for this channel yet.'}
        confirmText={(n) => 'Remove ' + n + ' groups from ' + lbl + '? The bot will no longer answer in them.'}
        onOne={(i) => { if (window.confirm('Remove group ' + i.label + ' from ' + lbl + '? The bot will no longer answer in it.')) run(() => removeP('chat', i.id), 'Group ' + i.label + ' removed.') }}
        onBulk={(rows) => many(rows, (i) => removeP('chat', i.id), 'groups removed.')} />
    </div>
  )
}

function Channels({ runtime, channels, canManage, call, act, run, busy }) {
  const [sel, setSel] = useState('')
  const [account, setAccount] = useState('')
  const [token, setToken] = useState('')
  const [waMode, setWaMode] = useState('')
  const [waRepair, setWaRepair] = useState(false)
  const c = channels.find((x) => x.name === sel)
  const hermesWa = runtime === 'hermes' && c && c.name === 'whatsapp'
  const label = (x) => (x.description || x.name).split(':')[0]
  const connected = channels.filter((x) => x.enabled)
  const available = channels.filter((x) => !x.enabled)
  const waitingOf = (x) => ((x.detected && x.detected.accounts) || []).filter((a) => a.state === 'waiting').length
  const totalWaiting = channels.reduce((n, x) => n + waitingOf(x), 0)
  const pick = (name) => { setSel(name); setToken(''); setAccount('') }
  const panel = c ? (
    <div className="stack ext-manage">
      {c ? <HelpTip label="More information" text={<>{(c.description || '').split(': ').slice(1).join(': ')}{c.detail ? ` Current status: ${c.detail}.` : ''}</>} /> : null}
      {c && canManage ? (
        <>
          {runtime === 'openclaw' ? <input placeholder="account name (optional, e.g. default)" value={account} onChange={(e) => setAccount(e.target.value.trim().toLowerCase())} /> : null}
          {c.status === 'qr'
            ? (
              <>
                {hermesWa ? (
                  <div className="stack">
                    <select value={waMode} onChange={(e) => setWaMode(e.target.value)}>
                      <option value="">— how to use WhatsApp (leave empty = unchanged) —</option>
                      <option value="bot">A dedicated number for the bot (recommended)</option>
                      <option value="self-chat">Personal number (chat with yourself)</option>
                    </select>
                    <label className="check"><input type="checkbox" checked={waRepair} onChange={(e) => setWaRepair(e.target.checked)} /> Pair again (use this if WhatsApp was signed out / "logged out")</label>
                    <HelpTip label="About this section" text={'The first time, Hermes installs the WhatsApp bridge; that can take a few minutes before the QR code appears.'} />
                  </div>
                ) : null}
                {Array.isArray(c.allow) ? <AllowEditor channel={c.name} ids={c.allow} busy={busy} onSave={(list) => run(() => act({ action: 'allow', kind: 'channel', name: c.name, allowed: list.join(',') }), 'The allow list was saved.')} /> : null}
                <Login kind="channel" name={c.name} account={account} call={call} disabled={busy} label="Connect with QR" extra={hermesWa ? { ...(waMode ? { mode: waMode } : {}), ...(waRepair ? { repair: true } : {}) } : undefined} />
              </>
            )
            : (
              <>
                <div className="ext-form-row">
                  <input type="password" autoComplete="off" placeholder="token / API key" value={token} onChange={(e) => setToken(e.target.value)} />
                  <button type="button" className="primary" disabled={busy || token.length < 4} onClick={() => run(() => act({ action: 'add', kind: 'channel', name: c.name, ...(account ? { account } : {}) }, { sealed: token }), label(c) + ' connected.').then(() => setToken(''))}>Save token</button>
                </div>
                {Array.isArray(c.allow) ? <AllowEditor channel={c.name} ids={c.allow} busy={busy} onSave={(list) => run(() => act({ action: 'allow', kind: 'channel', name: c.name, allowed: list.join(',') }), 'The allow list was saved.')} /> : null}
              </>
            )}
          {c.enabled && runtime === 'openclaw' ? <div className="actions"><button type="button" className="ghost" disabled={busy} onClick={() => { if (window.confirm('Disconnect ' + label(c) + '?')) run(() => act({ action: 'remove', kind: 'channel', name: c.name })) }}>Disconnect {label(c)}</button></div> : null}
          <HelpTip label="More information" text={<>{runtime === 'hermes' ? 'Who may contact the bot is in the lists above. Allowing everyone is less safe. For OpenClaw, per-agent routing is in Configuration, the Routing tab. The gateway may need a restart before a new channel becomes active.' : 'The channel ID list is here when the runtime stores it. Who each agent serves is in Configuration, the Routing tab.'}</>} />
        </>
      ) : null}
      <Detected c={c} runtime={runtime} canManage={canManage} busy={busy} act={act} run={run} />
    </div>
  ) : null
  return (
    <div className="stack">
      {totalWaiting > 0 ? <p className="note"><strong>{totalWaiting} people waiting for approval.</strong> Open Manage on the marked channel to approve them.</p> : null}
      <div className="field">
        <span>Connected channels</span>
        {channels.length === 0 ? <p className="note">{runtime} has no communication channels that can be set up from here.</p> : null}
        {channels.length > 0 && connected.length === 0 ? <p className="note">No channels are connected on this machine yet.</p> : null}
        {connected.length > 0 ? (
          <ul className="list">
            {connected.map((x) => (
              <li key={x.name} className="row ext-row ext-wrap">
                <span><strong>{label(x)}</strong> <AccountPill state="ok" label="Already connected" /> {waitingOf(x) > 0 ? <AccountPill state="warn" label={waitingOf(x) + ' waiting for approval'} /> : null} <small>{x.detail || 'tersambung'}</small><small className="block">{AUTH_ID[x.status] || x.status}</small></span>
                {canManage ? <button type="button" className={sel === x.name ? 'primary' : 'ghost'} disabled={busy} onClick={() => pick(sel === x.name ? '' : x.name)}>{sel === x.name ? 'Close' : 'Manage'}</button> : null}
              {sel === x.name ? panel : null}
              </li>
            ))}
          </ul>
        ) : null}
      </div>
      {canManage && available.length > 0 ? (
        <div className="field">
          <span>Add another channel</span>
          <select value={available.some((x) => x.name === sel) ? sel : ''} onChange={(e) => pick(e.target.value)}>
            <option value="">— choose a channel —</option>
            {available.map((x) => <option key={x.name} value={x.name}>{label(x)} · {AUTH_ID[x.status] || x.status}</option>)}
          </select>
          {available.some((x) => x.name === sel) ? panel : null}
        </div>
      ) : null}
      {canManage && channels.length > 0 && available.length === 0 ? <p className="note">Every channel supported here is already connected.</p> : null}
    </div>
  )
}

// OAuth device login / QR sign-in, polled until it finishes. Shows the address + code, or the QR.
function Login({ kind, name, account, call, disabled, label, extra }) {
  const { showError, showOk } = useDash()
  const [st, setSt] = useState(null)
  const [code, setCode] = useState('')
  const [inv, setInv] = useState(false)
  const [starting, setStarting] = useState(false)
  const live = useRef(true)
  const announced = useRef(false)
  useEffect(() => () => { live.current = false }, [])
  const send = (o) => call('ext-act', 'ext', JSON.stringify({ action: 'login', ...o }), { timeoutMs: 150000 })
  function note(d) {
    if (!live.current || !d) return
    if ((d.status === 'done' || d.paired) && !announced.current) {
      announced.current = true
      showOk(d.message || 'Paired successfully. The QR code was closed.')
    } else if (d.status === 'failed') showError(d.message || 'Pairing did not finish.')
  }
  async function start() {
    setStarting(true)
    announced.current = false
    try {
      const r = await send({ kind, name, ...(account ? { account } : {}), ...(extra || {}) })
      if (r.status !== 'done') throw new Error(r.message || 'Failed to start login')
      let d = JSON.parse(r.content || '{}')
      setSt(d)
      note(d)
      const until = Date.now() + 10 * 60 * 1000
      let misses = 0
      while (live.current && d.status === 'waiting' && Date.now() < until) {
        await new Promise((ok) => setTimeout(ok, 3000))
        let p
        try { p = await send({ loginId: d.loginId }) } catch (e) { if (++misses > 4) throw e; continue }
        if (p.status !== 'done') throw new Error(p.message || 'Failed to check login')
        misses = 0
        d = JSON.parse(p.content || '{}')
        if (live.current) setSt(d)
        note(d)
      }
    } catch (e) { setSt(null); showError(e && e.message ? e.message : String(e)) } finally { if (live.current) setStarting(false) }
  }
  async function sendCode() {
    try { const r = await send({ loginId: st.loginId, code: code.trim() }); setCode(''); if (r.status === 'done') setSt(JSON.parse(r.content || '{}')) } catch (e) { showError(e.message) }
  }
  const linked = st && (st.status === 'done' || st.paired)
  return (
    <span className="login-box">
      <button type="button" className="ghost" disabled={disabled || starting || (st && st.status === 'waiting')} onClick={start}>{starting || (st && st.status === 'waiting' && !st.paired) ? 'Waiting…' : linked ? 'Installed' : label || 'Login'}</button>
      {starting && !(st && st.status === 'waiting') ? <Busy active>Contacting the target machine…</Busy> : null}
      {linked ? <div className="callout ok" role="status">{st.message || 'Paired successfully. The QR code was closed.'}</div> : null}
      {st && st.status === 'failed' ? <p className="note err" role="alert">{st.message}</p> : null}
      {st && st.status === 'waiting' && !st.paired ? (
        <div className="callout">
          {!st.screen && !st.url && !st.needsCode ? <Busy active>Preparing the connection on the machine… the QR code will appear here.</Busy> : null}
          {st.screen ? <><HelpTip label="About this section" text={'Open WhatsApp / the related app on the phone › Linked devices › Link a device, then scan this code (updates automatically):'} /><pre className="qr" style={inv ? { filter: 'invert(1)' } : undefined}>{st.screen}</pre><label className="check"><input type="checkbox" checked={inv} onChange={(e) => setInv(e.target.checked)} /> Invert colours if it cannot be read</label></> : null}
          {st.url ? <p>Open <OpenableAddress url={st.url} />{st.code ? <> and enter the code <strong>{st.code}</strong></> : null}</p> : null}
          {st.hint === 'client' ? <HelpTip label="About this section" text={'This server does not register an OAuth app itself. Open Settings and save an access token, or your own client ID and client secret.'} /> : null}
          {st.hint === 'token' ? <HelpTip label="More information" text={<>This server asks for a token. Open Settings and save an access token.</>} /> : null}
          {st.needsCode || st.hint === 'callback' || st.hint === 'code' ? (
            <div className="stack">
              <HelpTip label="More information" text={<>{st.hint === 'code' && st.hint !== 'callback' ? 'Paste the code shown by the provider\'s page.' : 'If the browser fails to open 127.0.0.1, copy the whole URL from the address bar, or paste the code shown on the page. This step follows what the server asks for, not a fixed MCP list.'}</>} />
              <div className="ext-form-row"><input placeholder={st.hint === 'code' ? 'code from the page' : 'http://127.0.0.1:…/callback?code=… or the code'} value={code} onChange={(e) => setCode(e.target.value)} /><button type="button" className="primary" disabled={!code.trim() || code.trim().length < 4} onClick={sendCode}>Send</button></div>
            </div>
          ) : null}
        </div>
      ) : null}
    </span>
  )
}
