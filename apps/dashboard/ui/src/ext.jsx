import { useCallback, useEffect, useRef, useState } from 'react'
import { Modal, useDash } from './ui.jsx'
import { useSkillApi, useElapsed } from './skills.jsx'

// Spinner + seconds while something is being read from or done on the target machine.
function Busy({ active, children }) {
  const secs = useElapsed(active)
  if (!active) return null
  return <span className="pending load-state"><span className="spin" />{children} {secs} dtk{secs >= 10 ? ' (pertama kali bisa lebih lama)' : ''}</span>
}

const AUTH_ID = { qr: 'Scan kode QR', token: 'Token / API key', none: 'Tanpa login' }
const KIND_ID = { plugin: 'Plugin', tool: 'Toolset', mcp: 'Server MCP', channel: 'Channel' }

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
      if (k.status !== 'done') throw new Error(k.message || 'Mesin tidak mengembalikan kunci enkripsi')
      body = { ...body, secret: sealed, publicKey: JSON.parse(k.content || '{}').publicKey }
    }
    const r = await call('ext-act', 'ext', JSON.stringify(body), { timeoutMs: 330000 })
    if (r.status !== 'done') throw new Error(r.message || 'Gagal')
    return r
  }, [call, runtime, targetsStr])

  const load = useCallback(async () => {
    setData((d) => ({ ...d, loading: true, error: '' }))
    try {
      const r = await call('ext-get', 'ext', JSON.stringify({ action: 'list' }), { timeoutMs: 180000 })
      if (r.status !== 'done') throw new Error(r.message || 'Gagal membaca daftar')
      if (live.current) setData({ ...JSON.parse(r.content || '{}'), loading: false })
    } catch (e) {
      if (live.current) setData({ loading: false, error: e && e.message ? e.message : String(e) })
    }
  }, [call])
  useEffect(() => { load() }, [load])

  async function run(fn, okText) {
    setBusy(true)
    try { const r = await fn(); showOk(okText || r.message); await load() } catch (e) { showError(e && e.message ? e.message : String(e)) } finally { if (live.current) setBusy(false) }
  }

  const items = (data.items || []).filter((i) => i.kind === (tab === 'channel' ? '-' : tab))
  const targets = data.targets || []
  const tabs = runtime === 'hermes' ? ['plugin', 'tool', 'mcp', 'channel'] : ['plugin', 'mcp', 'channel']
  const tabName = { plugin: 'Plugin', tool: 'Toolset', mcp: 'Server MCP', channel: 'Channel komunikasi' }
  return (
    <Modal title={'Tools & plugin · ' + agentId} onClose={onBack} busy={busy} wide>
      <div className="stack">
        <div className="md-bar">
          <span className="tabs">{tabs.map((k) => <button key={k} type="button" className={tab === k ? 'primary' : 'ghost'} onClick={() => { setTab(k); setOpen(null); if (onTab) onTab(k) }}>{tabName[k]}</button>)}</span>
          <button type="button" className="ghost" disabled={busy || data.loading} onClick={load}>Muat ulang</button>
        </div>
        {data.loading ? <><Busy active>Membaca dari mesin…</Busy><div className="skeleton" aria-hidden="true"><div className="skel-row"><span className="skel" /><span className="skel" /><span className="skel" /><span className="skel" /></div><div className="skel-row"><span className="skel" /><span className="skel" /><span className="skel" /><span className="skel" /></div></div></> : null}
        {!data.loading && !data.error && tab !== 'channel' ? <StatusSummary tab={tab} items={items} /> : null}
        {!data.loading && canManage && targets.length > 1 && tab !== 'channel' ? <TargetPicker runtime={runtime} targets={targets} sel={sel} setSel={setSel} /> : null}
        {data.error ? <p className="note err">{data.error}</p> : null}
        {!data.loading && !data.error && tab !== 'channel' ? (
          <>
            {items.length === 0 ? <p className="note">Belum ada {KIND_ID[tab].toLowerCase()} terpasang.</p> : (
              <ul className="list">
                {items.map((i) => (
                  <li key={i.name} className="row ext-row">
                    <span><strong>{i.name}</strong> {i.version ? <small> v{i.version}</small> : null} <AccountPill {...accountOf(tab, i)} />{i.source ? <small> · {i.source}</small> : null}{i.description ? <small className="block">{i.description}</small> : null}{i.detail ? <small className="block">{i.detail}</small> : null}{tab === 'mcp' && !i.signedIn ? <small className="block">Belum ada akun. Buka Pengaturan untuk token, atau Login.</small> : null}</span>
                    {canManage ? (
                      <span className="actions">
                        {tab !== 'tool' ? <button type="button" className="ghost" disabled={busy} onClick={() => setOpen(open && open.name === i.name ? null : { kind: tab, name: i.name })}>Pengaturan</button> : null}
                        {tab === 'plugin' || tab === 'tool' ? <button type="button" className="ghost" disabled={busy} onClick={() => run(() => act({ action: i.enabled ? 'disable' : 'enable', kind: tab, name: i.name }))}>{i.enabled ? 'Nonaktifkan' : 'Aktifkan'}</button> : null}
                        {runtime === 'openclaw' && tab === 'plugin' && targetsStr ? (
                          <>
                            <button type="button" className="ghost" disabled={busy} onClick={() => run(() => act({ action: 'grant', kind: 'plugin', name: i.name, targets: targetsStr }))}>Izinkan agent terpilih</button>
                            <button type="button" className="ghost" disabled={busy} onClick={() => run(() => act({ action: 'revoke', kind: 'plugin', name: i.name, targets: targetsStr }))}>Cabut</button>
                          </>
                        ) : null}
                        {tab === 'mcp' && i.signedIn ? <span className="callout ok" role="status">Terpasang</span> : null}
                        {tab === 'mcp' ? <Login kind="mcp" name={i.name} call={call} disabled={busy} label={i.signedIn ? 'Masuk lagi' : 'Login'} /> : null}
                        {i.source !== 'bundled' && tab !== 'tool' ? <button type="button" className="ghost" disabled={busy} onClick={() => { if (window.confirm('Hapus ' + i.name + '?')) run(() => act({ action: 'remove', kind: tab, name: i.name })) }}>Hapus</button> : null}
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
        {!data.loading && !data.error && tab === 'channel' ? <Channels runtime={runtime} channels={data.channels || []} canManage={canManage} call={call} act={act} run={run} busy={busy} /> : null}
        <div className="actions"><button type="button" className="ghost" onClick={onBack}>Kembali</button></div>
      </div>
    </Modal>
  )
}

// Details a plugin states about itself, then a field for every credential it mentions, plus a free one.
// Which profiles (Hermes) or agents (OpenClaw) a change is applied to: none picked = the default only.
function accountOf(tab, item) {
  if (tab === 'mcp') {
    if (item.enabled === false) return { state: 'off', label: 'Nonaktif' }
    if (item.signedIn) return { state: 'ok', label: 'Sudah masuk' }
    return { state: 'warn', label: 'Belum masuk' }
  }
  if (item.enabled === false) return { state: 'off', label: 'Nonaktif' }
  if (item.enabled) return { state: 'ok', label: 'Aktif' }
  return { state: 'off', label: 'Status tidak diketahui' }
}

function AccountPill({ state, label }) {
  const tone = state === 'ok' ? 'ok' : state === 'bad' ? 'bad' : state === 'warn' ? 'warn' : ''
  return <span className={'pill ' + tone}>{label}</span>
}

function StatusSummary({ tab, items }) {
  const rows = items.map((item) => accountOf(tab, item))
  const count = (state) => rows.filter((row) => row.state === state).length
  const word = KIND_ID[tab] || 'Item'
  if (rows.length === 0) return <p className="note">Belum ada {word.toLowerCase()} pada mesin ini.</p>
  return (
    <p className="note" role="status">
      {word}: {count('ok')} {tab === 'mcp' ? 'sudah masuk' : 'aktif'}
      {count('warn') ? `, ${count('warn')} belum masuk` : ''}
      {count('off') ? `, ${count('off')} nonaktif` : ''}
      {count('bad') ? `, ${count('bad')} gagal` : ''}.
    </p>
  )
}

function TargetPicker({ runtime, targets, sel, setSel }) {
  const word = runtime === 'hermes' ? 'profil' : 'agent'
  const toggle = (id) => setSel((s) => ({ all: false, ids: s.ids.includes(id) ? s.ids.filter((x) => x !== id) : [...s.ids, id] }))
  return (
    <div className="ext-detail">
      <strong>{runtime === 'hermes' ? 'Terapkan ke profil' : 'Agent yang boleh memakai plugin'}</strong>
      <p className="note">{runtime === 'hermes'
        ? 'Pasang, aktifkan, dan simpan kunci berlaku untuk profil yang dicentang (kosong = profil default). Tiap profil menyimpan kuncinya sendiri lewat perintah resmi Hermes.'
        : 'Plugin dipasang sekali untuk seluruh gateway. Centang agent lalu tekan "Izinkan agent terpilih" pada plugin; "Cabut" mengeluarkannya lagi.'}</p>
      <label><input type="checkbox" checked={sel.all} onChange={(e) => setSel({ all: e.target.checked, ids: [] })} /> Semua {word} ({targets.length})</label>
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
      setD(r.status === 'done' ? { ...JSON.parse(r.content || '{}') } : { error: r.message || 'Gagal membaca detail' })
    }).catch((e) => !dead && setD({ error: e.message }))
    return () => { dead = true }
  }, [call, kind, name, attempt])
  const save = (envName, value) => run(() => act({ action: 'setenv', kind, name, envName }, { sealed: value }), envName + ' tersimpan. Mulai ulang agent agar berlaku.').then(() => setKeys({}))
  if (d.loading) return <Busy active>Membaca detail…</Busy>
  if (d.error) return <p className="note err" role="alert">Gagal memuat detail: {d.error} <button type="button" className="ghost" onClick={() => setAttempt((n) => n + 1)}>Muat ulang</button></p>
  return (
    <div className="ext-detail">
      {canManage && kind === 'mcp' && runtime === 'hermes' && !signedIn ? <McpCredential name={name} signedIn={false} act={act} run={run} busy={busy} /> : null}
      {d.detail ? <pre className="note-pre">{d.detail}</pre> : null}
      {canManage && kind === 'mcp' ? <div className="actions"><button type="button" className="ghost" disabled={busy} onClick={() => run(async () => { const r = await act({ action: 'probe', kind: 'mcp', name }); const body = r.content ? JSON.parse(r.content) : {}; setProbe(body.detail || r.message || ''); return r }, 'Uji koneksi selesai.')}>Uji koneksi</button></div> : null}
      {probe ? <pre className="note-pre">{probe}</pre> : null}
      {canManage && kind === 'mcp' && runtime === 'hermes' && signedIn ? <McpCredential name={name} signedIn act={act} run={run} busy={busy} /> : null}
      {canManage && d.canSetEnv && kind !== 'mcp' ? (
        <>
          {(d.env || []).map((e) => (
            <div key={e.name} className="row">
              <label>{e.name} {e.set ? <small>(sudah diisi)</small> : <small>(belum diisi)</small>}</label>
              <input type="password" autoComplete="off" placeholder={e.set ? 'isi untuk mengganti' : 'tempel kunci / token'} value={keys[e.name] || ''} onChange={(ev) => setKeys({ ...keys, [e.name]: ev.target.value })} />
              <button type="button" className="primary" disabled={busy || (keys[e.name] || '').length < 4} onClick={() => save(e.name, keys[e.name])}>Simpan</button>
            </div>
          ))}
          <div className="row">
            <input placeholder="NAMA_VARIABEL (opsional)" value={extra.name} onChange={(e) => setExtra({ ...extra, name: e.target.value.toUpperCase().replace(/[^A-Z0-9_]/g, '') })} />
            <input type="password" autoComplete="off" placeholder="nilai" value={extra.value} onChange={(e) => setExtra({ ...extra, value: e.target.value })} />
            <button type="button" className="ghost" disabled={busy || !/^[A-Z][A-Z0-9_]{2,63}$/.test(extra.name) || extra.value.length < 4} onClick={() => save(extra.name, extra.value).then(() => setExtra({ name: '', value: '' }))}>Simpan variabel</button>
          </div>
        </>
      ) : kind === 'mcp' ? null : <p className="note">Kredensial plugin ini diatur lewat login atau pengaturan bawaan {runtime}.</p>}
    </div>
  )
}

function McpCredential({ name, signedIn, act, run, busy }) {
  const [open, setOpen] = useState(!signedIn)
  const [token, setToken] = useState('')
  const [clientId, setClientId] = useState('')
  const [secret, setSecret] = useState('')
  const idOk = /^[A-Za-z0-9][A-Za-z0-9._-]{7,80}$/.test(clientId)
  const saveToken = () => run(() => act({ action: 'mcp-cred', kind: 'mcp', name, mode: 'token' }, { sealed: token.trim() }), 'Token akses tersimpan. Server memakai header Authorization.').then(() => { setToken(''); setOpen(false) })
  const saveOAuth = () => run(() => act({ action: 'mcp-cred', kind: 'mcp', name, mode: 'oauth', clientId: clientId.trim() }, { sealed: secret }), 'Client OAuth tersimpan. Tekan Login untuk menyelesaikan masuk.').then(() => { setSecret(''); setOpen(false) })
  if (!open) {
    return (
      <div className="actions">
        <p className="note">Akun server ini sudah tersimpan. Hasil koneksi ada di atas.</p>
        <button type="button" className="ghost" onClick={() => setOpen(true)}>Ganti kredensial</button>
      </div>
    )
  }
  return (
    <div className="stack">
      <p className="note">{signedIn
        ? 'Kredensial baru menggantikan akun yang sedang dipakai. Nilainya disegel sebelum dikirim.'
        : 'Server ini belum masuk. Isi token akses, atau client ID dan client secret dari OAuth App yang Anda buat. Nilainya disegel sebelum dikirim.'}</p>
      <div className="ext-form-row">
        <input type="password" autoComplete="off" placeholder="token akses" value={token} onChange={(e) => setToken(e.target.value)} />
        <button type="button" className="primary" disabled={busy || token.trim().length < 8} onClick={saveToken}>Simpan token</button>
      </div>
      <div className="ext-form-row">
        <input placeholder="OAuth client ID" value={clientId} onChange={(e) => setClientId(e.target.value.trim())} />
        <input type="password" autoComplete="off" placeholder="client secret" value={secret} onChange={(e) => setSecret(e.target.value)} />
        <button type="button" className="ghost" disabled={busy || !idOk || secret.length < 8} onClick={saveOAuth}>Simpan OAuth</button>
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
  const install = (source) => run(() => act({ action: 'install', kind: 'plugin', source, accept: accept ? 'true' : 'false' }), source + ' terpasang.')
  return (
    <div className="field ext-installer">
      <span>Cari atau pasang plugin baru</span>
      <div className="ext-form-row">
        <input placeholder="cari, mis. tavily" value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') search() }} />
        <button type="button" className="ghost" disabled={searching} onClick={search}>{searching ? 'Mencari…' : 'Cari'}</button>
      </div>
      <label className="callout warn ext-trust"><input type="checkbox" checked={trust} onChange={(e) => setTrust(e.target.checked)} /><span>Saya percaya sumber plugin ini: plugin menjalankan kode di mesin agent ini dan dapat membaca datanya. Pemasangan dicatat di audit log.</span></label>
      {res ? (res.length === 0 ? <p className="note">Tidak ada hasil.</p> : (
        <ul className="list">{res.map((r) => (
          <li key={r.name + (r.source || '')} className="row"><span><strong>{r.name}</strong>{r.version ? <small> v{r.version}</small> : null}{r.description ? <small className="block">{r.description}</small> : null}</span>
            <button type="button" className="primary" disabled={busy || !trust} title={trust ? '' : 'Centang kepercayaan di atas dulu'} onClick={() => install(r.source || r.name)}>{r.source === 'bundled' ? 'Aktifkan' : 'Pasang'}</button></li>
        ))}</ul>
      )) : null}
      <div className="ext-form-row">
        <input placeholder="atau tempel link Git / URL, owner/repo, npm:paket, nama@marketplace" value={src} onChange={(e) => setSrc(e.target.value.trim())} />
        <button type="button" className="primary" disabled={busy || !trust || src.length < 2} onClick={() => install(src)}>Pasang dari sumber ini</button>
      </div>
      {runtime === 'openclaw' ? <label className="check"><input type="checkbox" checked={accept} onChange={(e) => setAccept(e.target.checked)} /> Terima kemampuan (capabilities) yang diminta plugin</label> : null}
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
    <div className="field">
      <span>Tambah server MCP</span>
      <div className="row">
        <input placeholder="nama server" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value.trim() })} />
        <select value={f.mode} onChange={(e) => setF({ ...f, mode: e.target.value })}><option value="url">Alamat web (HTTPS)</option><option value="cmd">Perintah lokal (stdio)</option></select>
      </div>
      {f.mode === 'url'
        ? <div className="row"><input placeholder="https://…/mcp" value={f.url} onChange={(e) => setF({ ...f, url: e.target.value.trim() })} /><label className="check"><input type="checkbox" checked={f.oauth} onChange={(e) => setF({ ...f, oauth: e.target.checked })} /> Login OAuth</label></div>
        : <div className="row"><input placeholder="perintah, mis. npx" value={f.command} onChange={(e) => setF({ ...f, command: e.target.value.trim() })} /><input placeholder="argumen dipisah spasi" value={f.args} onChange={(e) => setF({ ...f, args: e.target.value })} /></div>}
      <div className="actions"><button type="button" className="primary" disabled={busy || !ok} onClick={() => run(() => act({ action: 'install', kind: 'mcp', name: f.name, ...(f.mode === 'url' ? { url: f.url, auth: f.oauth ? 'oauth' : '' } : { command: f.command, args: f.args }) }))}>Tambah server</button></div>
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
      <span>Yang boleh menghubungi {channel === 'whatsapp' ? 'WhatsApp' : channel}</span>
      {list.length === 0 ? <p className="note">Belum ada id. Bot tidak membalas siapa pun sampai ada yang ditambahkan.</p> : (
        <ul className="list">
          {list.map((id) => (
            <li key={id} className="row ext-row">
              <span><strong>{id === '*' ? 'Semua orang (kurang aman)' : id}</strong></span>
              <button type="button" className="ghost" disabled={busy} onClick={() => setList(list.filter((item) => item !== id))}>Hapus</button>
            </li>
          ))}
        </ul>
      )}
      <div className="ext-form-row">
        <input placeholder={channel === 'whatsapp' ? 'nomor dengan kode negara, tanpa +' : 'id pengguna'} value={draft} onChange={(e) => setDraft(e.target.value)} />
        <button type="button" className="ghost" disabled={busy || !draft.trim()} onClick={add}>Tambah</button>
        <button type="button" className="primary" disabled={busy} onClick={() => onSave(list)}>Simpan daftar</button>
      </div>
      <label className="check"><input type="checkbox" checked={list.includes('*')} onChange={(e) => setList(e.target.checked ? ['*'] : list.filter((id) => id !== '*'))} /> Terbuka untuk semua orang</label>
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
  const pick = (name) => { setSel(name); setToken(''); setAccount('') }
  return (
    <div className="stack">
      <div className="field">
        <span>Channel yang tersambung</span>
        {channels.length === 0 ? <p className="note">{runtime} tidak punya channel komunikasi yang bisa diatur dari sini.</p> : null}
        {channels.length > 0 && connected.length === 0 ? <p className="note">Belum ada channel yang tersambung di mesin ini.</p> : null}
        {connected.length > 0 ? (
          <ul className="list">
            {connected.map((x) => (
              <li key={x.name} className="row ext-row">
                <span><strong>{label(x)}</strong> <AccountPill state="ok" label="Sudah tersambung" /> <small>{x.detail || 'tersambung'}</small><small className="block">{AUTH_ID[x.status] || x.status}</small></span>
                {canManage ? <button type="button" className={sel === x.name ? 'primary' : 'ghost'} disabled={busy} onClick={() => pick(sel === x.name ? '' : x.name)}>{sel === x.name ? 'Tutup' : 'Kelola'}</button> : null}
              </li>
            ))}
          </ul>
        ) : null}
      </div>
      {canManage && available.length > 0 ? (
        <div className="field">
          <span>Tambah channel lain</span>
          <select value={available.some((x) => x.name === sel) ? sel : ''} onChange={(e) => pick(e.target.value)}>
            <option value="">— pilih channel —</option>
            {available.map((x) => <option key={x.name} value={x.name}>{label(x)} · {AUTH_ID[x.status] || x.status}</option>)}
          </select>
        </div>
      ) : null}
      {canManage && channels.length > 0 && available.length === 0 ? <p className="note">Semua channel yang didukung di sini sudah tersambung.</p> : null}
      {c ? <p className="note">{(c.description || '').split(': ').slice(1).join(': ')}{c.detail ? ` Status saat ini: ${c.detail}.` : ''}</p> : null}
      {c && canManage ? (
        <>
          {runtime === 'openclaw' ? <input placeholder="nama akun (opsional, mis. default)" value={account} onChange={(e) => setAccount(e.target.value.trim().toLowerCase())} /> : null}
          {c.status === 'qr'
            ? (
              <>
                {hermesWa ? (
                  <div className="stack">
                    <select value={waMode} onChange={(e) => setWaMode(e.target.value)}>
                      <option value="">— cara pakai WhatsApp (kosongkan = tidak diubah) —</option>
                      <option value="bot">Nomor khusus untuk bot (disarankan)</option>
                      <option value="self-chat">Nomor pribadi (chat ke diri sendiri)</option>
                    </select>
                    <label className="check"><input type="checkbox" checked={waRepair} onChange={(e) => setWaRepair(e.target.checked)} /> Pasangkan ulang (pakai ini jika WhatsApp sudah keluar / "logged out")</label>
                    <p className="note">Pertama kali, Hermes memasang jembatan WhatsApp dulu; itu bisa memakan beberapa menit sebelum kode QR muncul.</p>
                  </div>
                ) : null}
                {Array.isArray(c.allow) ? <AllowEditor channel={c.name} ids={c.allow} busy={busy} onSave={(list) => run(() => act({ action: 'allow', kind: 'channel', name: c.name, allowed: list.join(',') }), 'Daftar yang boleh menghubungi disimpan.')} /> : null}
                <Login kind="channel" name={c.name} account={account} call={call} disabled={busy} label="Hubungkan dengan QR" extra={hermesWa ? { ...(waMode ? { mode: waMode } : {}), ...(waRepair ? { repair: true } : {}) } : undefined} />
              </>
            )
            : (
              <>
                <div className="row">
                  <input type="password" autoComplete="off" placeholder="token / API key" value={token} onChange={(e) => setToken(e.target.value)} />
                  <button type="button" className="primary" disabled={busy || token.length < 4} onClick={() => run(() => act({ action: 'add', kind: 'channel', name: c.name, ...(account ? { account } : {}) }, { sealed: token }), label(c) + ' terhubung.').then(() => setToken(''))}>Simpan token</button>
                </div>
                {Array.isArray(c.allow) ? <AllowEditor channel={c.name} ids={c.allow} busy={busy} onSave={(list) => run(() => act({ action: 'allow', kind: 'channel', name: c.name, allowed: list.join(',') }), 'Daftar yang boleh menghubungi disimpan.')} /> : null}
              </>
            )}
          {c.enabled && runtime === 'openclaw' ? <div className="actions"><button type="button" className="ghost" disabled={busy} onClick={() => { if (window.confirm('Putuskan ' + label(c) + '?')) run(() => act({ action: 'remove', kind: 'channel', name: c.name })) }}>Putuskan {label(c)}</button></div> : null}
          <p className="note">{runtime === 'hermes' ? 'Siapa yang boleh menghubungi bot ada di daftar di atas. Tanda semua orang kurang aman. Untuk OpenClaw, routing per agent ada di Konfigurasi, tab Routing. Gateway mungkin perlu dimulai ulang agar channel baru aktif.' : 'Daftar id channel ada di sini bila runtime menyimpannya. Siapa yang dilayani tiap agent ada di Konfigurasi, tab Routing.'}</p>
        </>
      ) : null}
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
      showOk(d.message || 'Berhasil dipasangkan. Kode QR ditutup.')
    } else if (d.status === 'failed') showError(d.message || 'Pemadanan tidak selesai.')
  }
  async function start() {
    setStarting(true)
    announced.current = false
    try {
      const r = await send({ kind, name, ...(account ? { account } : {}), ...(extra || {}) })
      if (r.status !== 'done') throw new Error(r.message || 'Gagal memulai login')
      let d = JSON.parse(r.content || '{}')
      setSt(d)
      note(d)
      const until = Date.now() + 10 * 60 * 1000
      let misses = 0
      while (live.current && d.status === 'waiting' && Date.now() < until) {
        await new Promise((ok) => setTimeout(ok, 3000))
        let p
        try { p = await send({ loginId: d.loginId }) } catch (e) { if (++misses > 4) throw e; continue }
        if (p.status !== 'done') throw new Error(p.message || 'Gagal memeriksa login')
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
      <button type="button" className="ghost" disabled={disabled || starting || (st && st.status === 'waiting')} onClick={start}>{starting || (st && st.status === 'waiting' && !st.paired) ? 'Menunggu…' : linked ? 'Terpasang' : label || 'Login'}</button>
      {starting && !(st && st.status === 'waiting') ? <Busy active>Menghubungi mesin target…</Busy> : null}
      {linked ? <div className="callout ok" role="status">{st.message || 'Berhasil dipasangkan. Kode QR ditutup.'}</div> : null}
      {st && st.status === 'failed' ? <p className="note err" role="alert">{st.message}</p> : null}
      {st && st.status === 'waiting' && !st.paired ? (
        <div className="callout">
          {!st.screen && !st.url && !st.needsCode ? <Busy active>Menyiapkan koneksi di mesin… kode QR akan muncul di sini.</Busy> : null}
          {st.screen ? <><p className="note">Buka WhatsApp / aplikasi terkait di ponsel › Perangkat tertaut › Tautkan perangkat, lalu pindai kode ini (diperbarui otomatis):</p><pre className="qr" style={inv ? { filter: 'invert(1)' } : undefined}>{st.screen}</pre><label className="check"><input type="checkbox" checked={inv} onChange={(e) => setInv(e.target.checked)} /> Balik warna jika tidak terbaca</label></> : null}
          {st.url ? <p>Buka <a href={st.url} target="_blank" rel="noreferrer noopener">{st.url}</a>{st.code ? <> dan masukkan kode <strong>{st.code}</strong></> : null}</p> : null}
          {st.hint === 'client' ? <p className="note">Server ini tidak mendaftarkan aplikasi OAuth sendiri. Buka Pengaturan, simpan token akses, atau client ID dan client secret milik Anda.</p> : null}
          {st.hint === 'token' ? <p className="note">Server ini meminta token. Buka Pengaturan dan simpan token akses.</p> : null}
          {st.needsCode || st.hint === 'callback' || st.hint === 'code' ? (
            <div className="stack">
              <p className="note">{st.hint === 'code' && st.hint !== 'callback' ? 'Tempel kode yang ditampilkan halaman penyedia.' : 'Jika browser gagal membuka 127.0.0.1, salin seluruh URL dari bilah alamat, atau tempel kode yang ditampilkan halaman. Langkah ini mengikuti apa yang diminta server, bukan daftar MCP tetap.'}</p>
              <div className="row"><input placeholder={st.hint === 'code' ? 'kode dari halaman' : 'http://127.0.0.1:…/callback?code=… atau kode'} value={code} onChange={(e) => setCode(e.target.value)} /><button type="button" className="primary" disabled={!code.trim() || code.trim().length < 4} onClick={sendCode}>Kirim</button></div>
            </div>
          ) : null}
        </div>
      ) : null}
    </span>
  )
}
