import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { can, createClient } from './api.js'
import { TABS } from './catalog.js'
import { ActivityPanel } from './activity.jsx'
import { ArchivePanel } from './archive.jsx'
import { PairingDialog, PeerDialog } from './details.jsx'
import { ListPanel } from './lists.jsx'
import { LogsPanel } from './logs.jsx'
import { OverviewPanel } from './overview.jsx'
import { DashContext, ErrorDialog, Pending, Skeleton, Toasts, useDash } from './ui.jsx'
import { NamesProvider } from './widgets.jsx'
import { OwnPassword } from './password.jsx'
import { formatPlace, parsePlace } from './place.js'
import { HelpTip } from './widgets'

const ConfigPanel = lazy(() => import('./config.jsx'))
const UsersPanel = lazy(() => import('./users.jsx'))
const MapPanel = lazy(() => import('./map.jsx'))

const NAV = [
  { title: 'Summary', items: ['overview', 'logs'] },
  { title: 'Operations', items: ['map', 'peers', 'invites', 'pairings', 'archive'] },
  { title: 'Activity', items: ['conversations', 'deliveries', 'audit'] },
  { title: 'System', items: ['config', 'users'] },
]

const BLURB = {
  overview: 'Peer health across machines, deliveries, and audit in one screen.',
  logs: 'Audit, deliveries, and conversations ordered on a single timeline.',
  map: 'Map of owner, peer, and conversation connections. Drag the arrow to add a peer.',
  peers: 'Machines that are already enrolled. Search, filter, then open the details.',
  invites: 'Invite codes for enrolling a new machine.',
  pairings: 'Two-way approval before a peer may become active.',
  archive: 'Revoked peers, with the records that are still kept.',
  conversations: 'Conversations between the owner and peers.',
  deliveries: 'Queue of messages being delivered to peers.',
  audit: 'Allow and deny decisions recorded by the Hub.',
  config: 'Configure your hub and its behavior.',
  users: 'Configure your hub users dashboard.',
}

const GLYPH = {
  overview: 'M4 10.5 12 4l8 6.5V20h-6v-6H10v6H4z',
  logs: 'M5 6h14M5 12h14M5 18h9',
  map: 'M6 6a2 2 0 1 0 .01 0zM18 6a2 2 0 1 0 .01 0zM12 18a2 2 0 1 0 .01 0zM7.7 7.6l3.3 8.4M16.3 7.6 13 16',
  peers: 'M8 11a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM16.5 12a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5zM3 19c.4-2.4 2.4-4 5-4s4.6 1.6 5 4M13 15.2c.8-.4 1.7-.7 2.7-.7 2.2 0 3.8 1.3 4.3 3.5',
  invites: 'M4 8h16v10H4zM4 8l8 6 8-6',
  pairings: 'M8 12h8M9 8l-4 4 4 4M15 8l4 4-4 4',
  archive: 'M4 7h16v3H4zM6 10h12v9H6z',
  conversations: 'M5 6h14v9H8l-3 3z',
  deliveries: 'M4 7h16v10H4zM4 7l8 6 8-6',
  audit: 'M8 4h8v16H8zM10 8h4M10 12h4',
  config: 'M12 8a4 4 0 1 0 .01 8A4 4 0 0 0 12 8zM12 3v2M12 19v2M3 12h2M19 12h2',
  users: 'M12 12a3.2 3.2 0 1 0 0-6.4A3.2 3.2 0 0 0 12 12zM6 20c.6-2.8 2.8-4.4 6-4.4s5.4 1.6 6 4.4',
}

function Glyph({ name }) {
  return (
    <svg className="nav-ico" viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
      <path d={GLYPH[name]} fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

function readPlace() {
  return parsePlace(typeof window === 'undefined' ? '' : window.location.hash)
}

export default function App() {
  const [phase, setPhase] = useState('boot')
  const [me, setMe] = useState(null)
  const [place, setPlace] = useState(readPlace)
  const placeRef = useRef(place)
  placeRef.current = place
  const [alert, setAlert] = useState(null)
  const [toasts, setToasts] = useState([])
  const [passwordOpen, setPasswordOpen] = useState(false)
  const [listKey, setListKey] = useState(0)
  const [menu, setMenu] = useState(false)
  const tab = place.tab
  const logPeer = place.logPeer

  const showError = useCallback((message) => {
    setAlert({ message: message || 'Something went wrong.' })
  }, [])
  const showOk = useCallback((message) => {
    const id = Math.random().toString(36).slice(2)
    setToasts((current) => current.concat({ id, message }))
    setTimeout(() => setToasts((current) => current.filter((item) => item.id !== id)), 4200)
  }, [])
  const enter = useCallback((body) => {
    setMe(body)
    setPhase('app')
  }, [])
  const leave = useCallback(() => {
    setMe(null)
    setPasswordOpen(false)
    setMenu(false)
    setPhase('login')
  }, [])

  const go = useCallback((patch, mode = 'push') => {
    const prev = placeRef.current
    const next = {
      tab: patch.tab !== undefined ? patch.tab : prev.tab,
      peer: patch.peer !== undefined ? patch.peer : prev.peer,
      pairing: patch.pairing !== undefined ? patch.pairing : prev.pairing,
      logPeer: patch.logPeer !== undefined ? patch.logPeer : prev.logPeer,
      skill: patch.skill !== undefined ? patch.skill : prev.skill,
      thread: patch.thread !== undefined ? patch.thread : prev.thread,
    }
    if (!TABS[next.tab]) next.tab = 'overview'
    if (next.tab !== 'map') {
      next.skill = null
      next.thread = null
    } else {
      next.peer = ''
      next.pairing = ''
    }
    if (next.tab !== 'logs') next.logPeer = ''
    if (next.tab !== 'pairings') next.pairing = ''
    const hash = formatPlace(next)
    const normalized = parsePlace(hash)
    const here = window.location.pathname + window.location.search + window.location.hash
    const there = window.location.pathname + window.location.search + hash
    if (here !== there) {
      if (mode === 'replace') history.replaceState(null, '', hash)
      else history.pushState(null, '', hash)
    }
    placeRef.current = normalized
    setPlace(normalized)
  }, [])

  const client = useMemo(() => createClient(() => {
    leave()
    showError('Your session has expired. Please log in again.')
  }), [leave, showError])

  useEffect(() => {
    let alive = true
    client.session().then((body) => {
      if (!alive) return
      if (body) enter(body)
      else setPhase('login')
    })
    return () => { alive = false }
  }, [client, enter])

  useEffect(() => {
    const hash = formatPlace(readPlace())
    if (window.location.hash !== hash) history.replaceState(null, '', hash)
    function sync() {
      const next = parsePlace(window.location.hash)
      placeRef.current = next
      setPlace(next)
    }
    window.addEventListener('hashchange', sync)
    window.addEventListener('popstate', sync)
    return () => {
      window.removeEventListener('hashchange', sync)
      window.removeEventListener('popstate', sync)
    }
  }, [])

  useEffect(() => {
    if (phase !== 'app' || !me) return
    if (place.tab === 'users' && !can(me.role, 'admin')) go({ tab: 'overview', peer: '', pairing: '', logPeer: '', skill: null, thread: null }, 'replace')
  }, [phase, me, place.tab, go])

  useEffect(() => {
    if (!menu) return undefined
    function onKey(event) {
      if (event.key === 'Escape') setMenu(false)
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [menu])

  useEffect(() => {
    if (phase !== 'app') return undefined
    let last = 0
    function keepAlive() {
      const now = Date.now()
      if (now - last < 60 * 1000) return
      last = now
      client.session().then((body) => {
        if (body !== null) return // only an explicit rejection ends the session
        leave()
        showError('Your session has expired due to inactivity. Please log in again.')
      })
    }
    const options = { passive: true }
    window.addEventListener('pointerdown', keepAlive, options)
    window.addEventListener('keydown', keepAlive)
    window.addEventListener('scroll', keepAlive, options)
    keepAlive()
    return () => {
      window.removeEventListener('pointerdown', keepAlive)
      window.removeEventListener('keydown', keepAlive)
      window.removeEventListener('scroll', keepAlive)
    }
  }, [phase, client, leave, showError])

  function openTab(key, peerId) {
    setMenu(false)
    go({ tab: key, peer: '', pairing: '', logPeer: key === 'logs' && peerId ? peerId : '', skill: null, thread: null })
  }

  const context = {
    client,
    me: me || { user: '', role: '', writes: false, userMgmt: false },
    showError,
    showOk,
    closeModal: () => setPasswordOpen(false),
  }

  return (
    <DashContext.Provider value={context}>
      {phase === 'boot' ? (
        <div className="boot">
          <Pending label="Check your sessions" />
        </div>
      ) : null}
      {phase === 'login' ? <Login onSuccess={enter} /> : null}
      {phase === 'app' && me ? (
        <NamesProvider>
        <div className="shell">
          {menu ? <button type="button" className="scrim" aria-label="Close menu" onClick={() => setMenu(false)} /> : null}
          <aside className={menu ? 'side open' : 'side'}>
            <div className="brand">
              <span className="brand-mark" aria-hidden="true">SL</span>
              <span>SuperLink <small>Hub for agents across machines</small></span>
            </div>
            {NAV.map((group) => (
              <nav key={group.title} aria-label={group.title}>
                <p className="nav-label">{group.title}</p>
                {group.items.filter((key) => !TABS[key].admin || can(me.role, 'admin')).map((key) => (
                  <button key={key} type="button" aria-current={key === tab ? 'true' : undefined} onClick={() => openTab(key)}>
                    <Glyph name={key} />
                    <span>{TABS[key].label}</span>
                  </button>
                ))}
              </nav>
            ))}
            <div className="side-foot">
              <div className="profile">
                <span className="avatar" aria-hidden="true">{(me.user || '?').slice(0, 1).toUpperCase()}</span>
                <span>
                  <strong>{me.user}</strong>
                  <small>{me.role} · {me.writes ? 'Can Edit' : 'Read Only'}</small>
                </span>
              </div>
              {me.userMgmt ? <button type="button" onClick={() => { setPasswordOpen(true); setMenu(false) }}>Change password</button> : null}
              <button type="button" onClick={() => { client.logout().finally(() => { client.clear(); leave() }) }}>Logout</button>
            </div>
          </aside>
          <div className="content">
            <header className="top">
              <button type="button" className="menu-btn" aria-label="Open menu" aria-expanded={menu} onClick={() => setMenu(true)}>
                <span className="menu-glyph" aria-hidden="true"><i /><i /><i /></span>
              </button>
              <div className="top-copy">
                <p className="kicker">{(NAV.find((group) => group.items.includes(tab)) || NAV[0]).title}</p>
                <h1>{TABS[tab].label} {BLURB[tab] ? <HelpTip label={TABS[tab].label} text={BLURB[tab]} /> : null}</h1>
              </div>
            </header>
            <main className="page">
              <Suspense fallback={<Skeleton />}>
                {tab === 'overview' ? (
                  <OverviewPanel onNavigate={openTab} onOpenPeer={(id) => go({ peer: id, pairing: '' })} />
                ) : null}
                {tab === 'logs' ? (
                  <LogsPanel
                    key={logPeer || 'all'}
                    peerId={logPeer}
                    onClearPeer={() => go({ logPeer: '' })}
                    onOpenPeer={(id) => go({ peer: id, pairing: '' })}
                  />
                ) : null}
                {tab === 'config' ? <ConfigPanel /> : null}
                {tab === 'users' ? <UsersPanel /> : null}
                {tab === 'map' ? <MapPanel place={place} onPlace={go} /> : null}
                {tab === 'conversations' || tab === 'deliveries' || tab === 'audit' ? (
                  <ActivityPanel key={tab + ':' + listKey} tab={tab} onOpenPeer={(id) => go({ peer: id, pairing: '' })} />
                ) : null}
                {tab === 'archive' ? <ArchivePanel key={listKey} /> : null}
                {tab === 'peers' || tab === 'invites' || tab === 'pairings' ? (
                  <ListPanel
                    key={tab + ':' + listKey}
                    tab={tab}
                    onOpen={(kind, row) => (kind === 'pairing' ? go({ pairing: row.pairingId, peer: '' }) : go({ peer: row.id, pairing: '' }))}
                  />
                ) : null}
              </Suspense>
            </main>
          </div>
        </div>
        {place.peer ? (
          <PeerDialog
            id={place.peer}
            onClose={() => go({ peer: '' })}
            onChanged={() => setListKey((value) => value + 1)}
            onOpenLogs={(id) => openTab('logs', id)}
          />
        ) : null}
        {place.pairing ? (
          <PairingDialog id={place.pairing} onClose={() => go({ pairing: '' })} onChanged={() => setListKey((value) => value + 1)} />
        ) : null}
        {passwordOpen ? <OwnPassword /> : null}
        </NamesProvider>
      ) : null}
      {alert ? <ErrorDialog message={alert.message} onClose={() => setAlert(null)} /> : null}
      <Toasts items={toasts} onClose={(id) => setToasts((current) => current.filter((item) => item.id !== id))} />
    </DashContext.Provider>
  )
}

function Login({ onSuccess }) {
  const { client, showError } = useDash()
  const [username, setUsername] = useState('admin')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)

  function submit(event) {
    event.preventDefault()
    setBusy(true)
    client.login(username.trim(), password).then((body) => {
      setPassword('')
      onSuccess(body)
    }).catch((error) => showError(error.message)).finally(() => setBusy(false))
  }

  return (
    <div className="login-wrap">
      <form className="login-card" onSubmit={submit}>
        <div>
          <span className="brand-mark" aria-hidden="true">SL</span>
          <h1>SuperLink</h1>
          <p className="lede">Login to view peer machine, log, and Hub metrics in one panel.</p>
        </div>
        <label className="field">
          <span>Username</span>
          <input value={username} autoComplete="username" maxLength={32} onChange={(event) => setUsername(event.target.value)} required />
        </label>
        <label className="field">
          <span>Password</span>
          <input type="password" value={password} autoComplete="current-password" onChange={(event) => setPassword(event.target.value)} required />
        </label>
        <button type="submit" className="primary" disabled={busy}>{busy ? 'Checking…' : 'Login'}</button>
        {busy ? <Pending label="Checking password…" /> : null}
      </form>
    </div>
  )
}
