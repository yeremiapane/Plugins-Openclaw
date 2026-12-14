import { useCallback, useEffect, useState } from 'react'
import { fmt } from './api.js'
import { SOURCES, loadOne, mergeEntries, tally, toEntry } from './integrate.js'
import { LogList } from './logs.jsx'
import { LoadGate, Pending, useDash } from './ui.jsx'
import { HelpTip } from './widgets'

function count(rows, pred) {
  return rows.reduce((total, row) => total + (pred(row) ? 1 : 0), 0)
}

function hint(block, noun) {
  if (!block) return ''
  if (block.error) return block.error
  const loaded = block.rows.length + ' ' + noun
  return block.more ? loaded + ' · more available' : loaded
}

export function OverviewPanel({ onNavigate, onOpenPeer }) {
  const { client } = useDash()
  const [pack, setPack] = useState(null)
  const [at, setAt] = useState('')
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState('')

  const load = useCallback(() => {
    setBusy(true)
    setFailed('')
    return Promise.all([
      loadOne(client, 'hub/peers', 'peers', 25),
      loadOne(client, 'hub/pairings', 'pairings', 25),
      loadOne(client, 'hub/invites', 'invites', 1),
      loadOne(client, 'hub/conversations', 'conversations', 1),
      loadOne(client, 'hub/deliveries', 'deliveries', 1),
      loadOne(client, 'hub/audit-events', 'events', 1),
    ]).then(([peers, pairings, invites, conversations, deliveries, audit]) => {
      setPack({ peers, pairings, invites, conversations, deliveries, audit })
      setAt(new Date().toISOString())
    }).catch((error) => setFailed(error.message || 'Failed to collect metrics')).finally(() => setBusy(false))
  }, [client])

  useEffect(() => { load() }, [load])

  if (!pack && failed && !busy) return <LoadGate error={failed} onRetry={load} label="Collecting metrics…" />
  if (!pack) return <Pending label="Collecting metrics from peers, deliveries, and audit…" />

  const activePeers = count(pack.peers.rows, (row) => row.status === 'active')
  const waitingPairs = count(pack.pairings.rows, (row) => /^pending/.test(row.state || ''))
  const pendingInvites = count(pack.invites.rows, (row) => row.state === 'pending')
  const activeTalks = count(pack.conversations.rows, (row) => row.status === 'active')
  const broken = count(pack.deliveries.rows, (row) => row.lastError || /failed|dead_letter/i.test(row.state || ''))
  const denied = count(pack.audit.rows, (row) => /deny|reject/i.test(row.decision || ''))
  const feed = mergeEntries([
    pack.audit.rows.map((row) => toEntry('audit', row)),
    pack.deliveries.rows.map((row) => toEntry('delivery', row)),
    pack.conversations.rows.map((row) => toEntry('conversation', row)),
  ]).slice(0, 12)
  const failures = [
    ['Peer', pack.peers],
    ['Pairing', pack.pairings],
    ['Invites', pack.invites],
    ['Conversations', pack.conversations],
    ['Deliveries', pack.deliveries],
    ['Audit', pack.audit],
  ].filter((item) => item[1].error)

  return (
    <div className="stack">
      <div className="filter-actions">
        {busy ? <Pending label="Refreshing metrics…" /> : <HelpTip label="More information" text={<>Updated {fmt(at)}. Peer and pairing counts follow the pages that loaded successfully. Activity uses the latest 200 records.</>} />}
        <button type="button" className="ghost" onClick={load} disabled={busy}>Refresh</button>
      </div>
      {failures.length ? (
        <p className="note">{failures.map((item) => item[0] + ': ' + item[1].error).join(' · ')}</p>
      ) : null}
      <div className="stats">
        <Stat label="Active peers" value={pack.peers.error ? '—' : activePeers} hint={hint(pack.peers, 'peer')} tone="" onClick={() => onNavigate('peers')} />
        <Stat label="Pairings waiting" value={pack.pairings.error ? '—' : waitingPairs} hint={hint(pack.pairings, 'pairing')} tone={waitingPairs ? 'warn' : ''} onClick={() => onNavigate('pairings')} />
        <Stat label="Pending invites" value={pack.invites.error ? '—' : pendingInvites} hint={hint(pack.invites, 'invites')} tone="" onClick={() => onNavigate('invites')} />
        <Stat label="Active conversations" value={pack.conversations.error ? '—' : activeTalks} hint={hint(pack.conversations, 'conversations')} tone="" onClick={() => onNavigate('conversations')} />
        <Stat label="Problem deliveries" value={pack.deliveries.error ? '—' : broken} hint={hint(pack.deliveries, 'deliveries')} tone={broken ? 'bad' : ''} onClick={() => onNavigate('deliveries')} />
        <Stat label="Audit denials" value={pack.audit.error ? '—' : denied} hint={hint(pack.audit, 'audit')} tone={denied ? 'bad' : ''} onClick={() => onNavigate('audit')} />
      </div>
      <div className="split">
        <section className="panel">
          <h2>Peer breakdown</h2>
          <Meters counts={tally(pack.peers.rows, (row) => row.status)} />
        </section>
        <section className="panel">
          <h2>Latest delivery status</h2>
          <Meters counts={tally(pack.deliveries.rows, (row) => row.state)} />
        </section>
      </div>
      <section className="panel">
        <div className="panel-h">
          <h2>Latest logs</h2>
          <button type="button" className="ghost" onClick={() => onNavigate('logs')}>Open unified log</button>
        </div>
        <HelpTip label="More information" text={<>Audit, deliveries, and conversations ordered together. {SOURCES.map((item) => item.label).join(', ')}.</>} />
        <LogList entries={feed} onOpenPeer={onOpenPeer} empty="No activity to merge yet." />
      </section>
    </div>
  )
}

function Stat({ label, value, hint, tone, onClick }) {
  return (
    <button type="button" className={tone ? 'stat ' + tone : 'stat'} onClick={onClick}>
      <span>{label}</span>
      <b>{value}</b>
      <small>{hint}</small>
    </button>
  )
}

function Meters({ counts }) {
  const keys = Object.keys(counts).sort((a, b) => counts[b] - counts[a])
  const total = keys.reduce((sum, key) => sum + counts[key], 0)
  if (!keys.length) return <p className="note">No data yet.</p>
  return (
    <div className="meters">
      {keys.map((key) => {
        const width = total ? Math.max(4, Math.round((counts[key] / total) * 100)) : 0
        return (
          <div className="meter" key={key}>
            <span>{key}</span>
            <span className="meter-bar" title={counts[key] + ' of ' + total}><i style={{ width: width + '%' }} /></span>
            <span className="meter-n">{counts[key]}</span>
          </div>
        )
      })}
    </div>
  )
}
