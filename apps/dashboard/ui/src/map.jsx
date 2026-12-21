import { Background, ConnectionLineType, Controls, Handle, MarkerType, MiniMap, Position, ReactFlow, useEdgesState, useNodesState } from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { fmt } from './api.js'
import { PeerThread } from './conversation.jsx'
import { PairingDialog } from './details.jsx'
import { PolicyDialog } from './links.jsx'
import { BulkRevoke, InviteModal } from './lists.jsx'
import { SkillsModal } from './skills.jsx'
import { Field, LoadGate, Modal, Pending, Skeleton, useDash } from './ui.jsx'
import { HelpTip } from './widgets'
import { DIRECTIONS, describeLink, mapLink } from './links.js'

const BROKEN = { offline: 'disconnected', revoked: 'revoked', rejected: 'rejected', pending_a: 'waiting for approval', pending_b: 'waiting for peer', mutually_verified: 'waiting for activation' }
const PER_PEER = 4

function OwnerNode({ data }) {
  const mode = data.strict ? 'Strict' : data.enforced ? 'Enforced' : 'Open'
  return (
    <div className="mapnode owner">
      <span className="mn-kicker">This hub</span>
      <strong title={data.label}>Owner</strong>
      <div className="mn-pills">
        <span className="pill">{data.count} peer</span>
        <span className={'pill ' + (data.strict ? 'warn' : 'ok')}>{mode}</span>
        <span className="pill">{data.links} links</span>
      </div>
      <Handle type="source" id="out" position={Position.Right} />
    </div>
  )
}

const RUNTIME = { openclaw: 'OpenClaw', hermes: 'Hermes', claude: 'Claude Code', codex: 'Codex' }
const runtimeLabel = (r) => RUNTIME[r] || r || ''

function HideButton({ data }) {
  if (!data.canHide) return null
  return (
    <button
      type="button" className="hidebtn nodrag"
      title={data.hidden ? 'Show this agent again' : 'Hide this agent from the map and the admin panel'}
      onClick={(event) => { event.stopPropagation(); data.onToggle(data.peerKey, data.agentId, !data.hidden) }}
    >{data.hidden ? 'Show' : 'Hide'}</button>
  )
}

function AgentNode({ data }) {
  const name = data.title || data.label
  return (
    <div className={'mapnode agent' + (data.bound ? '' : ' unbound') + (data.hidden ? ' hiddenagent' : '')}>
      <Handle type="target" id="in" position={Position.Left} />
      <strong title={name}>{name}</strong>
      {data.title ? <small className="mn-id">{data.label}</small> : null}
      <small className="mn-line">{[data.runtime ? runtimeLabel(data.runtime) : '', data.skills.length + ' skill', data.bound ? data.bound + ' peer' : 'not connected'].filter(Boolean).join(' · ')}</small>
      {data.orphan || !data.detected || data.hidden ? (
        <div className="mn-pills">
          {data.orphan ? <span className="pill bad">Not found</span> : null}
          {!data.orphan && !data.detected ? <span className="pill">Manual</span> : null}
          {data.hidden ? <span className="pill">Hidden</span> : null}
        </div>
      ) : null}
      <HideButton data={data} />
      <Handle type="source" id="out" position={Position.Right} />
    </div>
  )
}

function RemoteAgentNode({ data }) {
  return (
    <div className={'mapnode agent remote' + (data.hidden ? ' hiddenagent' : '')} title={data.description || data.label}>
      <Handle type="target" id="in" position={Position.Left} />
      <strong title={data.label}>{data.label}</strong>
      <small className="mn-line">{[data.runtime ? runtimeLabel(data.runtime) : 'Peer agent', data.skills.length + ' skill'].join(' · ')}</small>
      {data.hidden ? <div className="mn-pills"><span className="pill">Hidden</span></div> : null}
      <HideButton data={data} />
    </div>
  )
}

function PeerNode({ data }) {
  const access = data.denied ? 'Denied' : data.open ? 'All agents' : data.agents + (data.agents === 1 ? ' agent' : ' agents')
  const detail = [(data.remoteAgents || []).length ? (data.remoteAgents || []).length + ' peer agents' : '', data.tags, data.peerLinks ? data.peerLinks + ' peer links' : ''].filter(Boolean).join(' · ')
  return (
    <div className={'mapnode peer' + (data.broken || data.denied ? ' broken' : '')}>
      <Handle type="target" id="in" position={Position.Left} />
      <Handle type="source" id="out" position={Position.Right} />
      <strong title={data.label}>{data.label}</strong>
      <div className="mn-pills">
        <span className={'pill ' + (data.broken ? 'bad' : 'ok')}>{data.status}</span>
        <span className={'pill ' + (data.denied ? 'bad' : '')}>{access}</span>
      </div>
      <small className="mn-line">{detail || 'No peer link yet'}</small>
      <Handle type="source" id="lk-s" className="linkhandle" position={Position.Bottom} style={{ left: '34%' }} title="Drag to another peer to let them talk" />
      <Handle type="target" id="lk-t" className="linkhandle" position={Position.Bottom} style={{ left: '66%' }} />
    </div>
  )
}

function ConvNode({ data }) {
  return (
    <div className={'mapnode conv' + (data.status === 'active' ? '' : ' idle')}>
      <Handle type="target" id="in" position={Position.Left} />
      <strong title={data.label}>{data.label}</strong>
      <span className={'pill ' + (data.status === 'active' ? 'ok' : '')}>{data.status}</span>
    </div>
  )
}

function GhostNode({ data }) {
  return (
    <div className="mapnode ghost">
      <Handle type="target" id="in" position={Position.Left} />
      <strong title={data.label}>{data.label}</strong>
      <small className="mn-line">{data.hint}</small>
    </div>
  )
}

const nodeTypes = { owner: OwnerNode, agent: AgentNode, peer: PeerNode, ragent: RemoteAgentNode, conv: ConvNode, ghost: GhostNode }

const X = { owner: 16, agent: 280, peer: 544, remote: 808, conv: 1072 }
const ROW = 144
const smooth = { type: 'smoothstep', pathOptions: { borderRadius: 20, offset: 28 } }
const labelChip = {
  labelBgPadding: [6, 3],
  labelBgBorderRadius: 8,
  labelBgStyle: { fill: '#ffffff', fillOpacity: 0.94 },
  labelStyle: { fill: '#e25d6c', fontSize: 11, fontWeight: 600 },
}

function build(peers, convs, invites, bindings, localAgents, opts) {
  const nodes = []
  const edges = []
  const live = peers.filter((p) => p.status !== 'revoked' && p.status !== 'rejected')
  const liveIds = new Set(live.map((p) => p.id))
  const links = bindings.filter((b) => liveIds.has(b.peerId))
  const dir = opts.dir || { owner: [], peers: {} }
  const ownerNames = new Map((dir.owner || []).map((a) => [a.id, a.name]))
  const ownerInfo = new Map((dir.owner || []).map((a) => [a.id, a]))
  const hidden = opts.hidden || new Set()
  const hide = { canHide: !!opts.canHide, onToggle: opts.onToggle }
  const agentIds = Array.from(new Set([...(dir.owner || []).map((a) => a.id), ...links.map((b) => b.agentId), ...localAgents])).sort()
    .filter((a) => opts.showHidden || !hidden.has('|' + a))
  const shownAgents = new Set(agentIds)
  nodes.push({ id: 'owner', type: 'owner', position: { x: X.owner, y: Math.max(0, ((Math.max(agentIds.length, 1) - 1) * ROW) / 2) }, data: { label: 'Owner (this hub)', count: live.length, enforced: links.length > 0 || !!opts.strict, strict: !!opts.strict, links: links.length }, deletable: false })
  agentIds.forEach((agent, i) => {
    const count = links.filter((b) => b.agentId === agent).length
    nodes.push({ id: 'a:' + agent, type: 'agent', position: { x: X.agent, y: i * ROW }, data: { ...hide, peerKey: '', hidden: hidden.has('|' + agent), label: agent, title: ownerNames.get(agent) || '', agentId: agent, bound: count, detected: ownerNames.has(agent), orphan: ownerNames.size > 0 && !ownerNames.has(agent), runtime: (ownerInfo.get(agent) || {}).runtime || '', skills: (ownerInfo.get(agent) || {}).skills || [], firstPeer: (links.find((b) => b.agentId === agent) || {}).peerId || '' } })
    edges.push({ id: 'oa:' + agent, source: 'owner', sourceHandle: 'out', target: 'a:' + agent, targetHandle: 'in', className: 'edge-conv', ...smooth })
  })
  let cursor = 0
  live.forEach((peer) => {
    const y = cursor
    const broken = peer.status !== 'active'
    const mineLinks = links.filter((b) => b.peerId === peer.id)
    const remotes = ((dir.peers || {})[peer.id] || []).filter((a) => opts.showHidden || !hidden.has(peer.id + '|' + a.id))
    const mine = opts.showConvs ? convs.filter((c) => c.peerId === peer.id) : []
    const convSlots = opts.showConvs ? Math.min(mine.length, opts.top) + (mine.length > opts.top ? 1 : 0) : 0
    cursor += Math.max(remotes.length, convSlots, 1) * ROW
    nodes.push({
      id: 'p:' + peer.id, type: 'peer', position: { x: X.peer, y },
      data: { peerLinks: (opts.peerLinks || []).filter((l) => l.peerA === peer.id || l.peerB === peer.id).length, label: peer.displayName || peer.label || peer.id, status: BROKEN[peer.status] || peer.status, tags: (peer.tags || []).join(', '), broken, peerId: peer.id, agents: mineLinks.length, denied: (links.length > 0 || !!opts.strict) && mineLinks.length === 0, open: links.length === 0 && !opts.strict, remoteAgents: (dir.peers || {})[peer.id] || [], pairingId: ((opts.pending || []).find((x) => x.peerId === peer.id) || {}).pairingId || '' },
    })
    mineLinks.filter((b) => shownAgents.has(b.agentId)).forEach((b) => {
      edges.push({
        id: 'b:' + b.agentId + ':' + b.peerId, source: 'a:' + b.agentId, sourceHandle: 'out', target: 'p:' + peer.id, targetHandle: 'in',
        animated: !broken, className: broken ? 'edge-broken' : 'edge-ok', interactionWidth: 20,
        label: broken ? '✂ ' + (BROKEN[peer.status] || peer.status) : undefined,
        ...(broken ? labelChip : {}),
        markerEnd: { type: MarkerType.ArrowClosed, width: 16, height: 16, color: broken ? '#e25d6c' : '#3db98a' },
        data: { binding: true, agentId: b.agentId, peerId: peer.id },
        ...smooth,
      })
    })
    remotes.forEach((a, k) => {
      nodes.push({ id: 'ra:' + peer.id + ':' + a.id, type: 'ragent', position: { x: X.remote, y: y + k * ROW }, data: { ...hide, peerKey: peer.id, hidden: hidden.has(peer.id + '|' + a.id), label: a.name || a.id, agentId: a.id, description: a.description || '', peerId: peer.id, runtime: a.runtime || '', skills: a.skills || [] }, draggable: true })
      edges.push({ id: 'er:' + peer.id + ':' + a.id, source: 'p:' + peer.id, sourceHandle: 'out', target: 'ra:' + peer.id + ':' + a.id, targetHandle: 'in', className: 'edge-conv', ...smooth })
    })
    if (opts.showConvs) {
      mine.slice(0, opts.top).forEach((c, j) => {
        nodes.push({
          id: 'c:' + c.id, type: 'conv', position: { x: X.conv, y: y + j * ROW },
          data: { label: c.topicKey || c.id, status: c.status, convId: c.id, peerId: peer.id },
        })
        edges.push({ id: 'ec:' + c.id, source: 'p:' + peer.id, sourceHandle: 'out', target: 'c:' + c.id, targetHandle: 'in', className: 'edge-conv', ...smooth })
      })
      if (mine.length > opts.top) {
        nodes.push({ id: 'm:' + peer.id, type: 'ghost', position: { x: X.conv, y: y + opts.top * ROW }, data: { label: '+' + (mine.length - opts.top) + ' more conversations', hint: 'open peer thread', peerId: peer.id } })
      }
    }
  })
  const onlineOf = (id) => { const p = live.find((x) => x.id === id); return !!p && p.status === 'active' }
  ;(opts.peerLinks || []).filter((l) => liveIds.has(l.peerA) && liveIds.has(l.peerB)).forEach((l) => {
    const m = mapLink(l, onlineOf)
    edges.push({
      id: 'pl:' + l.id, source: 'p:' + m.source, sourceHandle: 'lk-s', target: 'p:' + m.target, targetHandle: 'lk-t',
      className: m.off ? 'edge-link edge-link-off' : 'edge-link', label: m.label, interactionWidth: 20,
      animated: !m.off,
      markerEnd: { type: MarkerType.ArrowClosed, width: 16, height: 16, color: m.off ? '#a99fd6' : '#7c5cff' },
      ...(m.both ? { markerStart: { type: MarkerType.ArrowClosed, width: 16, height: 16, color: '#7c5cff' } } : {}),
      labelBgPadding: [6, 3], labelBgBorderRadius: 8, labelBgStyle: { fill: '#ffffff', fillOpacity: 0.94 },
      labelStyle: { fill: '#5b3fd0', fontSize: 11, fontWeight: 600 },
      data: { peerLink: l },
      ...smooth,
    })
  })
  const base = Math.max(cursor, ROW) + 24
  invites.forEach((inv, i) => {
    nodes.push({ id: 'i:' + inv.id, type: 'ghost', position: { x: X.peer, y: base + i * ROW }, data: { label: inv.label || inv.id, hint: 'invites waiting to be used' } })
    edges.push({ id: 'ei:' + inv.id, source: 'owner', sourceHandle: 'out', target: 'i:' + inv.id, targetHandle: 'in', className: 'edge-broken', label: '✂ not connected', ...labelChip, ...smooth })
  })
  nodes.push({ id: 'new', type: 'ghost', position: { x: X.peer, y: base + invites.length * ROW }, data: { label: '+ New peer', hint: 'drag the arrow from Owner to here' }, draggable: false })
  return { nodes, edges }
}

function readJSON(key, fallback) {
  try {
    const v = JSON.parse(localStorage.getItem(key))
    return v === null || v === undefined ? fallback : v
  } catch {
    return fallback
  }
}

function useStored(key, fallback) {
  const [value, setValue] = useState(() => readJSON(key, fallback))
  const set = useCallback((next) => {
    setValue(next)
    try { localStorage.setItem(key, JSON.stringify(next)) } catch { /* private mode */ }
  }, [key])
  return [value, set]
}

const AGENT_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/

function AgentModal({ onClose, onAdd, existing }) {
  const [id, setId] = useState('')
  const bad = id !== '' && !AGENT_RE.test(id)
  const dup = existing.includes(id)
  return (
    <Modal title="Add agent" onClose={onClose}>
      <form className="stack" onSubmit={(event) => { event.preventDefault(); if (!bad && !dup && id) onAdd(id) }}>
        <Field label="Agent ID">
          <input value={id} maxLength={64} onChange={(event) => setId(event.target.value.trim())} placeholder="mira" autoFocus required />
        </Field>
        <HelpTip label="About this section" text={'Lowercase letters, digits, “-” or “_”, the same as the agent ID in OpenClaw. Once it appears on the canvas, drag an arrow from the agent to a peer to connect it.'} />
        {bad ? <p className="note bad">Invalid ID.</p> : null}
        {dup ? <p className="note bad">That agent already exists.</p> : null}
        <div className="actions">
          <button type="button" className="ghost" onClick={onClose}>Cancel</button>
          <button type="submit" className="primary" disabled={!id || bad || dup}>Add</button>
        </div>
      </form>
    </Modal>
  )
}

// Create, change or remove the link between two peers. A link only carries questions and answers.
function PeerLinkModal({ peerA, peerB, link, canWrite, nameOf, onClose, onDone, onAgents }) {
  const { client, showError, showOk } = useDash()
  const [direction, setDirection] = useState(link ? link.direction : 'both')
  const [busy, setBusy] = useState(false)
  const view = describeLink(link || { peerA, peerB, direction }, nameOf)
  async function save() {
    setBusy(true)
    try {
      await client.post('hub/links', { peerA, peerB, direction })
      showOk('Link saved.')
      onDone()
    } catch (error) {
      showError(error.message)
      setBusy(false)
    }
  }
  async function remove() {
    setBusy(true)
    try {
      await client.post('hub/links/' + encodeURIComponent(link.id) + '/remove', { reason: 'removed' })
      showOk('Link removed. These peers can no longer talk.')
      onDone()
    } catch (error) {
      showError(error.message)
      setBusy(false)
    }
  }
  return (
    <Modal title={link ? 'Peer link' : 'Link two peers'} onClose={onClose} busy={busy}>
      <div className="stack">
        <p className="note"><strong>{nameOf(peerA)}</strong> {view.arrow} <strong>{nameOf(peerB)}</strong></p>
        <HelpTip label="About this section" text="A link lets two peers send questions to each other through the Hub; every message is recorded in the audit log. It never lets a peer change another machine." />
        {canWrite ? (
          <Field label="Who may start">
            <select value={direction} onChange={(event) => setDirection(event.target.value)}>
              {DIRECTIONS.map(([key, text]) => <option key={key} value={key}>{text}</option>)}
            </select>
          </Field>
        ) : <p className="note">{view.text}</p>}
        <div className="actions">
          <button type="button" className="ghost" onClick={onClose}>Close</button>
          {canWrite && link ? <button type="button" className="danger" disabled={busy} onClick={remove}>Remove link</button> : null}
          {canWrite && link && onAgents ? <button type="button" className="ghost" disabled={busy} onClick={() => onAgents(link)}>Agents and limits</button> : null}
          {canWrite ? <button type="button" className="primary" disabled={busy || (link && link.direction === direction)} onClick={save}>{link ? 'Save' : 'Create link'}</button> : null}
        </div>
      </div>
    </Modal>
  )
}

function BindingModal({ agentId, peerLabel, peerId, remove, last, onClose, onDone }) {
  const { client, showError, showOk } = useDash()
  const [busy, setBusy] = useState(false)
  async function go() {
    setBusy(true)
    try {
      await client.post('hub/peers/' + encodeURIComponent(peerId) + (remove ? '/bindings/remove' : '/bindings'), { agentId })
      showOk(remove ? 'Connection removed.' : 'Agent connected to the peer.')
      onDone()
    } catch (error) {
      showError(error.message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal title={remove ? 'Disconnect' : 'Connect agent'} onClose={onClose} busy={busy}>
      <div className="stack">
        <p className="lede">
          {remove
            ? 'Agent “' + agentId + '” may no longer talk to peer “' + peerLabel + '”. Messages that name this agent will be rejected by the Hub.'
            : 'Allow agent “' + agentId + '” to talk to peer “' + peerLabel + '”?'}
        </p>
        {remove && last ? <p className="note bad">This is the last connection. Once removed, enforcement turns off and every agent may talk to every peer again.</p> : null}
        {busy ? <Pending label="Signing and sending to the Hub…" /> : null}
        <div className="actions">
          <button type="button" className="ghost" onClick={onClose} disabled={busy}>Cancel</button>
          <button type="button" className={remove ? 'danger' : 'primary'} onClick={go} disabled={busy}>{remove ? 'Disconnect' : 'Connect'}</button>
        </div>
      </div>
    </Modal>
  )
}

// The skills of an open agent, read from the latest load so a change shows up without reopening the modal.
function liveSkills(data, view) {
  if (!data || !data.dir) return view.skills || []
  const list = view.peerId ? (data.dir.peers || {})[view.peerId] : data.dir.owner
  const a = (list || []).find((x) => x.id === view.agentId)
  return a ? a.skills || [] : view.skills || []
}

function SkillList({ skills }) {
  if (!skills || skills.length === 0) return <p className="note">No skills detected.</p>
  return (
    <ul className="list">
      {skills.map((s) => (
        <li key={s.name} className="row"><span><strong>{s.name}</strong>{s.description ? ' · ' + s.description : ''}</span></li>
      ))}
    </ul>
  )
}

function AgentUnpair({ agentId, peers, linked, total, strict, orphan, local, runtime, skills, onSkills, onClose, onDone, onForget }) {
  const { client, showError, showOk } = useDash()
  const [busy, setBusy] = useState(false)
  async function change(list, remove) {
    setBusy(true)
    try {
      for (const p of list) {
        await client.post('hub/peers/' + encodeURIComponent(p.peerId) + (remove ? '/bindings/remove' : '/bindings'), { agentId })
      }
      showOk(remove ? 'Connection removed.' : 'Agent connected to the peer.')
    } catch (error) {
      showError(error.message)
    } finally {
      setBusy(false)
      onDone()
    }
  }
  const isLinked = (p) => linked.includes(p.peerId)
  return (
    <Modal title={'Agent ' + agentId} onClose={onClose} busy={busy}>
      <div className="stack">
        {runtime ? <p className="note">{runtimeLabel(runtime)} · {skills.length} skill</p> : null}
        {runtime ? <button type="button" className="ghost" onClick={onSkills}>Manage skills ({skills.length})</button> : null}
        {orphan ? <p className="note bad">This agent is not in OpenClaw; its connection is only a leftover of the configuration.</p> : null}
        {peers.length === 0 ? <p className="note">No peers yet.</p> : (
          <ul className="list">
            {peers.map((p) => (
              <li key={p.peerId} className="row">
                <span>{p.label} · {isLinked(p) ? 'connected' : 'not connected'}</span>
                {isLinked(p)
                  ? <button type="button" className="danger" disabled={busy} onClick={() => change([p], true)}>Disconnect</button>
                  : <button type="button" className="primary" disabled={busy} onClick={() => change([p], false)}>Connect</button>}
              </li>
            ))}
          </ul>
        )}
        {total === 0 && !strict ? <p className="note bad">The first connection turns enforcement on: only connected agents may talk to a peer; other peers that have no connection will reject every agent.</p> : null}
        {linked.length > 0 && total === linked.length && !strict ? <p className="note bad">This is the last connection in the Hub. If it is removed, enforcement turns off and every agent may talk to every peer again.</p> : null}
        {busy ? <Pending label="Signing and sending to the Hub…" /> : null}
        <div className="actions">
          <button type="button" className="ghost" onClick={onClose} disabled={busy}>Close</button>
          {local ? <button type="button" className="ghost" onClick={onForget} disabled={busy}>Delete node</button> : null}
          {linked.length > 1 ? <button type="button" className="danger" disabled={busy} onClick={() => change(peers.filter(isLinked), true)}>Disconnect from all peers</button> : null}
        </div>
      </div>
    </Modal>
  )
}

function Row({ label, children }) {
  if (children === undefined || children === null || children === '') return null
  return (
    <div className="detail-row"><span className="detail-key">{label}</span><span className="detail-val">{children}</span></div>
  )
}

function PeerActions({ node, canWrite, detail, onClose, onThread, onRevoke, onReview }) {
  const peer = detail.peer || {}
  const d = node.data
  const state = d.status + (d.agents ? ' · ' + d.agents + ' agents connected' : ' · not connected to an owner agent')
  return (
    <Modal title={d.label} onClose={onClose}>
      <div className="stack">
        <p className="note">{state}</p>
        {d.pairingId ? <HelpTip label="About this section" text={'A pairing is waiting for your decision. Compare the fingerprint with the peer\'s screen before approving.'} /> : null}
        <div className="detail-grid">
          <Row label="ID"><code>{peer.id || d.peerId}</code></Row>
          <Row label="Label">{peer.label}</Row>
          <Row label="Display name">{peer.displayName}</Row>
          <Row label="Description">{peer.description}</Row>
          <Row label="Tag">{Array.isArray(peer.tags) && peer.tags.length ? peer.tags.join(', ') : ''}</Row>
          <Row label="Hub status">{peer.status}</Row>
          <Row label="Peer service">{peer.serviceState}</Row>
          <Row label="Autostart">{peer.autostartOff === undefined ? '' : peer.autostartOff ? 'off' : 'on'}</Row>
          <Row label="Last seen">{peer.lastSeenAt ? fmt(peer.lastSeenAt) : 'never'}</Row>
          <Row label="Enrolled">{peer.createdAt ? fmt(peer.createdAt) : ''}</Row>
          <Row label="Revoked">{peer.revokedAt ? fmt(peer.revokedAt) : ''}</Row>
          <Row label="Conversations">{detail.convs} conversations{detail.openConvs ? ' (' + detail.openConvs + ' active)' : ''}</Row>
        </div>
        <h4 className="detail-head">Connected owner agents ({detail.bound.length})</h4>
        {detail.bound.length ? (
          <ul className="detail-list">{detail.bound.map((a) => <li key={a}><code>{a}</code></li>)}</ul>
        ) : <p className="note">{detail.enforced ? 'None: this peer is rejected by connection enforcement.' : 'No connections; all agents are allowed.'}</p>}
        <h4 className="detail-head">Agents on this peer ({detail.remote.length})</h4>
        {detail.remote.length ? (
          <ul className="detail-list">
            {detail.remote.map((a) => (
              <li key={a.id}>
                <code>{a.name || a.id}</code>{a.runtime ? ' · ' + a.runtime : ''}{(a.skills || []).length ? ' · ' + a.skills.length + ' skill' : ''}
                {a.description ? <small className="detail-sub">{a.description}</small> : null}
              </li>
            ))}
          </ul>
        ) : <p className="note">The peer has not reported its agents yet.</p>}
        <div className="actions">
          {d.pairingId ? <button type="button" className="primary" onClick={onReview}>Review &amp; approve</button> : null}
          <button type="button" className="ghost" onClick={onThread}>View conversations</button>
          {canWrite ? <button type="button" className="danger" onClick={onRevoke}>Revoke peer</button> : null}
        </div>
      </div>
    </Modal>
  )
}

function skillTarget(data, skill) {
  const peerId = skill.peerId || ''
  const list = peerId ? (data.dir.peers || {})[peerId] : data.dir.owner
  const agent = (list || []).find((item) => item.id === skill.agentId) || {}
  return {
    title: agent.name || skill.agentId,
    runtime: agent.runtime || '',
    skills: liveSkills(data, { peerId, agentId: skill.agentId, skills: agent.skills || [] }),
    agentId: skill.agentId,
    peerId,
  }
}

export default function MapPanel({ place, onPlace }) {
  const { client, me, showError } = useDash()
  const canWrite = Boolean(me.writes)
  const who = me.user || 'user'
  const [nodes, setNodes, onNodesChange] = useNodesState([])
  const [edges, setEdges, onEdgesChange] = useEdgesState([])
  const [data, setData] = useState(null)
  const [error, setError] = useState('')
  const [showConvs, setShowConvs] = useStored('sl.map.convs.' + who, false)
  const [top, setTop] = useStored('sl.map.top.' + who, 4)
  const [localAgents, setLocalAgents] = useStored('sl.map.agents.' + who, [])
  const [showHidden, setShowHidden] = useStored('sl.map.showhidden.' + who, false)
  const canHide = true

  // The layout (node positions and the display switches) is kept on the server
  // per account, so it follows the account to any browser. localStorage only
  // seeds an account that has nothing saved yet.
  const positionsRef = useRef({})
  const [layoutReady, setLayoutReady] = useState(false)
  const [layoutTick, setLayoutTick] = useState(0)
  useEffect(() => {
    let live = true
    client.api('me/layout').then((r) => {
      if (!live) return
      if (r && r.saved && r.layout) {
        const l = r.layout
        let migrated = false
        try { migrated = localStorage.getItem('sl.map.layoutv2.' + who) === '1' } catch { /* private mode keeps the saved positions */ }
        if (!migrated) {
          positionsRef.current = {}
          try { localStorage.setItem('sl.map.layoutv2.' + who, '1') } catch { /* the next visit tries the new arrangement again */ }
        } else {
          positionsRef.current = l.positions || {}
        }
        setShowConvs(!!l.showConvs)
        if (l.top) setTop(l.top)
        setLocalAgents(l.localAgents || [])
        setShowHidden(!!l.showHidden)
      }
      setLayoutReady(true)
    }).catch(() => { /* leave saving off so a failed load never overwrites the saved layout */ })
    return () => { live = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client])
  useEffect(() => {
    if (!layoutReady) return undefined
    const timer = setTimeout(() => {
      client.post('me/layout', { positions: positionsRef.current, showConvs, top, localAgents, showHidden }).catch(() => {})
    }, 700)
    return () => clearTimeout(timer)
  }, [layoutReady, layoutTick, showConvs, top, localAgents, showHidden, client])
  const onNodeDragStop = useCallback((_event, node) => {
    if (!/^(owner|a:|p:|ra:)/.test(node.id)) return
    positionsRef.current = { ...positionsRef.current, [node.id]: { x: Math.round(node.position.x), y: Math.round(node.position.y) } }
    setLayoutTick((n) => n + 1)
  }, [])
  const resetLayout = useCallback(() => {
    positionsRef.current = {}
    setLayoutTick((n) => n + 1)
  }, [])
  const [inviteOpen, setInviteOpen] = useState(false)
  const [agentOpen, setAgentOpen] = useState(false)
  const [peerNode, setPeerNode] = useState(null)
  const [bind, setBind] = useState(null)
  const [linkEdit, setLinkEdit] = useState(null) // { peerA, peerB, link? } being created or changed on the map
  const [policyLink, setPolicyLink] = useState(null) // the link whose agent pairs and limits are being edited
  const [unpairAgent, setUnpairAgent] = useState(null)
  const [revokeId, setRevokeId] = useState('')
  const skill = place && place.skill
  const thread = place && place.thread
  const move = useCallback((patch) => {
    if (onPlace) onPlace({ tab: 'map', peer: '', pairing: '', logPeer: '', ...patch })
  }, [onPlace])
  const [reviewId, setReviewId] = useState('')

  const load = useCallback(() => {
    setError('')
    return Promise.all([
      client.api('hub/peers'),
      client.api('hub/conversations', { limit: '200' }),
      client.api('hub/invites', { limit: '100' }),
      client.api('hub/bindings'),
      client.api('hub/agents').catch(() => ({ owner: [], peers: {} })),
      client.api('hub/pairings', { limit: '100' }).catch(() => ({ pairings: [] })),
      client.api('settings/agents').catch(() => ({ hidden: [] })),
      client.api('hub/links').catch(() => ({ links: [] })),
    ]).then(([p, c, i, b, ag, pr, hid, lk]) => {
      setData({
        peers: p.peers || [],
        convs: c.conversations || [],
        invites: (i.invites || []).filter((x) => x.state === 'pending'),
        bindings: b.bindings || [],
        peerLinks: lk.links || [],
        strict: !!b.strict,
        dir: { owner: ag.owner || [], peers: ag.peers || {} },
        pending: (pr.pairings || []).filter((x) => x.state === 'pending_a_approval'),
        hidden: (hid.hidden || []).map((h) => h.peerId + '|' + h.agentId),
      })
      setError('')
    }).catch((err) => setError(err.message || 'Failed to load the map'))
  }, [client])

  useEffect(() => { load() }, [load])

  const toggleHidden = useCallback((peerId, agentId, hide) => {
    client.post('settings/agents', { peerId, agentId, hidden: hide }).then((body) => {
      setData((d) => (d ? { ...d, hidden: (body.hidden || []).map((h) => h.peerId + '|' + h.agentId) } : d))
    }).catch((err) => showError(err.message || 'Failed to save'))
  }, [client, showError])

  const hiddenSet = useMemo(() => new Set((data && data.hidden) || []), [data])

  useEffect(() => {
    if (!data || !layoutReady) return
    const g = build(data.peers, data.convs, data.invites, data.bindings, localAgents, { showConvs, top, pending: data.pending, peerLinks: data.peerLinks, dir: data.dir, strict: data.strict, hidden: hiddenSet, showHidden: showHidden && canHide, canHide, onToggle: toggleHidden })
    const saved = positionsRef.current
    setNodes(g.nodes.map((n) => (saved[n.id] ? { ...n, position: saved[n.id] } : n)))
    setEdges(g.edges)
  }, [data, layoutReady, showConvs, top, localAgents, hiddenSet, showHidden, canHide, toggleHidden, setNodes, setEdges])
  useEffect(() => {
    // "Reset layout": rebuild with the default positions.
    if (!data || !layoutReady || Object.keys(positionsRef.current).length) return
    const g = build(data.peers, data.convs, data.invites, data.bindings, localAgents, { showConvs, top, pending: data.pending, peerLinks: data.peerLinks, dir: data.dir, strict: data.strict, hidden: hiddenSet, showHidden: showHidden && canHide, canHide, onToggle: toggleHidden })
    setNodes(g.nodes)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [layoutTick])

  const peerLabel = useCallback((peerId) => {
    const peer = data && data.peers.find((p) => p.id === peerId)
    return peer ? (peer.displayName || peer.label || peer.id) : peerId
  }, [data])

  const onConnect = useCallback((conn) => {
    if (!canWrite) return
    if (conn.source === 'owner' && conn.target === 'new') setInviteOpen(true)
    else if (conn.source.startsWith('p:') && conn.target.startsWith('p:') && conn.source !== conn.target) {
      // Peer to peer: the Hub keeps each pair once, so an existing pair is changed, not duplicated.
      const a = conn.source.slice(2)
      const b = conn.target.slice(2)
      const existing = (data && data.peerLinks || []).find((l) => (l.peerA === a && l.peerB === b) || (l.peerA === b && l.peerB === a))
      setLinkEdit({ peerA: a, peerB: b, link: existing })
    } else if (conn.source.startsWith('a:') && conn.target.startsWith('p:')) {
      const agentId = conn.source.slice(2)
      const peerId = conn.target.slice(2)
      if (data && data.bindings.some((b) => b.agentId === agentId && b.peerId === peerId)) return
      setBind({ agentId, peerId, remove: false })
    }
  }, [canWrite, data])

  const onConnectEnd = useCallback((_event, state) => {
    if (canWrite && !state.isValid && state.fromNode && state.fromNode.id === 'owner') setInviteOpen(true)
  }, [canWrite])

  const onNodeClick = useCallback((_event, node) => {
    if (node.id === 'new') {
      if (canWrite) setInviteOpen(true)
    } else if (node.type === 'peer') {
      setPeerNode(node)
    } else if (node.type === 'conv' || node.id.startsWith('m:')) {
      move({ thread: { peerId: node.data.peerId, convId: node.data.convId || '' }, skill: null })
    } else if ((node.type === 'agent' || node.type === 'ragent') && node.data.hidden) {
      // A hidden agent cannot be configured; only its "Show" button does anything.
    } else if (node.type === 'agent' && canWrite) {
      setUnpairAgent(node.data.agentId)
    } else if (node.type === 'ragent') {
      move({ skill: { peerId: node.data.peerId || '', agentId: node.data.agentId, kind: 'list', tab: '', mode: '' }, thread: null })
    }
  }, [canWrite, move])

  const onEdgeClick = useCallback((_event, edge) => {
    if (!edge.data) return
    if (edge.data.peerLink) setLinkEdit({ peerA: edge.data.peerLink.peerA, peerB: edge.data.peerLink.peerB, link: edge.data.peerLink })
    else if (canWrite && edge.data.binding) setBind({ agentId: edge.data.agentId, peerId: edge.data.peerId, remove: true })
  }, [canWrite])

  const stats = useMemo(() => ({
    peers: nodes.filter((n) => n.type === 'peer').length,
    agents: nodes.filter((n) => n.type === 'agent' && !n.data.hidden).length,
    broken: edges.filter((e) => e.className === 'edge-broken').length,
    peerLinks: edges.filter((e) => e.data && e.data.peerLink).length,
  }), [nodes, edges])

  if (!data && error) return <LoadGate error={error} onRetry={load} label="Loading map…" />
  if (!data) {
    return (
      <>
        <Skeleton label="Loading map…" />
        {skill ? <Modal title={skill.agentId} onClose={() => move({ skill: null })} wide><Skeleton label="Opening the same screen…" /></Modal> : null}
        {thread ? <Modal title="Conversations" onClose={() => move({ thread: null })} wide><Skeleton label="Opening conversation…" /></Modal> : null}
      </>
    )
  }
  return (
    <div className="mapwrap">
      <div className="maptools">
        <span className="note">{stats.agents} agent · {stats.peers} peer · {stats.broken} connection removed · {stats.peerLinks} peer link · enforcement {data.bindings.length > 0 ? 'ON (agents without a line are denied)' : 'not active (draw one connection to enable)'}</span>
        <span className="spacer" />
        {canHide && hiddenSet.size > 0 ? (
          <label className="check">
            <input type="checkbox" checked={showHidden} onChange={(event) => setShowHidden(event.target.checked)} /> Show hidden agents ({hiddenSet.size})
          </label>
        ) : null}
        <label className="check">
          <input type="checkbox" checked={showConvs} onChange={(event) => setShowConvs(event.target.checked)} /> Show conversations
        </label>
        {showConvs ? (
          <label className="check">Top
            <input type="number" min="1" max="20" value={top} onChange={(event) => setTop(Math.min(20, Math.max(1, Number(event.target.value) || 1)))} style={{ width: 56, marginLeft: 6 }} />
          </label>
        ) : null}
        {canWrite ? <button type="button" className="ghost" onClick={() => setAgentOpen(true)}>+ Agent</button> : null}
        {canWrite ? <button type="button" className="ghost" onClick={() => setInviteOpen(true)}>+ Peer</button> : null}
        <button type="button" className="ghost" onClick={resetLayout} title="Restore every position to the default layout">Reset layout</button>
        <button type="button" className="ghost" onClick={load}>Reload</button>
      </div>
      {canWrite
        ? <HelpTip label="Connection map" text="Drag an arrow from an agent to a peer (or click an agent) to connect or disconnect. With no connections every agent is allowed; the first one turns enforcement on. Drag from the small dot on the bottom of a peer to another peer to link them (click the dashed line to change or remove it). Click a peer for its conversations or to revoke it. Drag from Owner to “+ New peer” to invite one." />
        : <p className="note">View only. The dashboard is read-only, so connections cannot be changed.</p>}
      <div className="mapcanvas">
        <ReactFlow
          nodes={nodes} edges={edges} nodeTypes={nodeTypes}
          onNodesChange={onNodesChange} onEdgesChange={onEdgesChange}
          onConnect={onConnect} onConnectEnd={onConnectEnd} onNodeClick={onNodeClick} onNodeDragStop={onNodeDragStop} onEdgeClick={onEdgeClick}
          nodesConnectable={canWrite} fitView minZoom={0.25} deleteKeyCode={null}
          connectionLineType={ConnectionLineType.SmoothStep}
          defaultEdgeOptions={smooth}
        >
          <Background gap={22} size={1.2} color="#e4e8f1" />
          <Controls showInteractive={false} />
          <MiniMap pannable zoomable />
        </ReactFlow>
      </div>
      {inviteOpen ? <InviteModal onClose={() => setInviteOpen(false)} onCreated={() => { load() }} /> : null}
      {agentOpen ? (
        <AgentModal
          existing={[...localAgents, ...data.bindings.map((b) => b.agentId)]}
          onClose={() => setAgentOpen(false)}
          onAdd={(id) => { setLocalAgents([...localAgents, id]); setAgentOpen(false) }}
        />
      ) : null}
      {skill && data && hiddenSet.has((skill.peerId || '') + '|' + skill.agentId) ? (
        <Modal title={skill.agentId} onClose={() => move({ skill: null })}>
          <HelpTip label="About this section" text={'This agent is hidden from the dashboard, so it cannot be configured. Show it again from the map to manage it.'} />
          {canHide ? <button type="button" onClick={() => { toggleHidden(skill.peerId || '', skill.agentId, false); move({ skill: null }) }}>Show again</button> : null}
        </Modal>
      ) : skill && data ? (
        <SkillsModal
          {...skillTarget(data, skill)}
          view={{ kind: skill.kind || 'list', tab: skill.tab || '', mode: skill.mode || '' }}
          runtimeLabel={runtimeLabel}
          canManage={canWrite}
          onChanged={load}
          onView={(view) => move({ skill: { peerId: skill.peerId || '', agentId: skill.agentId, kind: view.kind, tab: view.tab || '', mode: view.mode || '' }, thread: null })}
          onClose={() => move({ skill: null })}
        />
      ) : null}
      {unpairAgent && data ? (
        <AgentUnpair
          agentId={unpairAgent}
          peers={data.peers.filter((p) => p.status !== 'revoked' && p.status !== 'rejected').map((p) => ({ peerId: p.id, label: peerLabel(p.id) }))}
          linked={data.bindings.filter((b) => b.agentId === unpairAgent).map((b) => b.peerId)}
          total={data.bindings.length}
          strict={data.strict}
          orphan={data.dir.owner.length > 0 && !data.dir.owner.some((a) => a.id === unpairAgent)}
          local={localAgents.includes(unpairAgent)}
          runtime={(data.dir.owner.find((a) => a.id === unpairAgent) || {}).runtime || ''}
          skills={(data.dir.owner.find((a) => a.id === unpairAgent) || {}).skills || []}
          onSkills={() => {
            move({ skill: { peerId: '', agentId: unpairAgent, kind: 'list', tab: '', mode: '' }, thread: null })
            setUnpairAgent(null)
          }}
          onClose={() => setUnpairAgent(null)}
          onDone={() => { setUnpairAgent(null); load() }}
          onForget={() => { setLocalAgents(localAgents.filter((a) => a !== unpairAgent)); setUnpairAgent(null) }}
        />
      ) : null}
      {linkEdit ? (
        <PeerLinkModal
          {...linkEdit} canWrite={canWrite} nameOf={peerLabel}
          onClose={() => setLinkEdit(null)}
          onDone={() => { setLinkEdit(null); load() }}
          onAgents={(link) => { setLinkEdit(null); setPolicyLink(link) }}
        />
      ) : null}
      {policyLink ? (
        <PolicyDialog
          link={policyLink} nameOf={peerLabel}
          title={peerLabel(policyLink.peerA) + ' ' + describeLink(policyLink, peerLabel).arrow + ' ' + peerLabel(policyLink.peerB)}
          onClose={() => setPolicyLink(null)}
          onSaved={() => { setPolicyLink(null); load() }}
        />
      ) : null}
      {bind ? (
        <BindingModal
          {...bind} last={data.bindings.length === 1} peerLabel={peerLabel(bind.peerId)}
          onClose={() => setBind(null)}
          onDone={() => { setBind(null); load() }}
        />
      ) : null}
      {peerNode ? (
        <PeerActions
          node={peerNode} canWrite={canWrite}
          detail={{
            peer: data.peers.find((p) => p.id === peerNode.data.peerId),
            convs: data.convs.filter((c) => c.peerId === peerNode.data.peerId).length,
            openConvs: data.convs.filter((c) => c.peerId === peerNode.data.peerId && c.status === 'active').length,
            bound: data.bindings.filter((b) => b.peerId === peerNode.data.peerId).map((b) => b.agentId),
            enforced: data.bindings.length > 0 || !!data.strict,
            remote: (data.dir.peers || {})[peerNode.data.peerId] || [],
          }}
          onClose={() => setPeerNode(null)}
          onThread={() => { move({ thread: { peerId: peerNode.data.peerId, convId: '' }, skill: null }); setPeerNode(null) }}
          onRevoke={() => { setRevokeId(peerNode.data.peerId); setPeerNode(null) }}
          onReview={() => { setReviewId(peerNode.data.pairingId); setPeerNode(null) }}
        />
      ) : null}
      {reviewId ? <PairingDialog id={reviewId} onClose={() => setReviewId('')} onChanged={load} /> : null}
      {revokeId ? <BulkRevoke ids={[revokeId]} onClose={() => setRevokeId('')} onDone={() => { setRevokeId(''); load() }} /> : null}
      {thread ? (
        <Modal title="Conversations" onClose={() => move({ thread: null })} wide>
          <PeerThread peerId={thread.peerId} focusId={thread.convId} />
        </Modal>
      ) : null}
    </div>
  )
}
