import { Background, Controls, Handle, MarkerType, MiniMap, Position, ReactFlow, useEdgesState, useNodesState } from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { can } from './api.js'
import { PeerThread } from './conversation.jsx'
import { PairingDialog } from './details.jsx'
import { BulkRevoke, InviteModal } from './lists.jsx'
import { SkillsModal } from './skills.jsx'
import { Field, LoadGate, Modal, Pending, Skeleton, useDash } from './ui.jsx'

const BROKEN = { offline: 'terputus', revoked: 'dicabut', rejected: 'ditolak', pending_a: 'menunggu persetujuan', pending_b: 'menunggu peer', mutually_verified: 'menunggu aktivasi' }
const PER_PEER = 4

function OwnerNode({ data }) {
  return (
    <div className="mapnode owner">
      <strong>{data.label}</strong>
      <small>Owner · {data.count} peer</small>
      <small>{data.strict ? 'mode KETAT · ' + data.links + ' sambungan' : data.enforced ? 'penegakan AKTIF · ' + data.links + ' sambungan' : 'penegakan nonaktif: semua agent diizinkan'}</small>
      <Handle type="source" position={Position.Right} />
    </div>
  )
}

const RUNTIME = { openclaw: 'OpenClaw', hermes: 'Hermes', claude: 'Claude Code', codex: 'Codex' }
const runtimeLabel = (r) => RUNTIME[r] || r || ''

function AgentNode({ data }) {
  return (
    <div className={'mapnode agent' + (data.bound ? '' : ' unbound')}>
      <Handle type="target" position={Position.Left} />
      <strong>{data.label}</strong>
      {data.title ? <small>{data.title}</small> : null}
      {data.runtime ? <small>{runtimeLabel(data.runtime)} · {data.skills.length} skill</small> : null}
      <small>{data.bound ? 'agent · ' + data.bound + ' peer' : 'agent · belum tersambung'}{data.orphan ? ' · TIDAK ADA di OpenClaw' : data.detected ? '' : ' · manual'}</small>
      <small>klik untuk kelola sambungan</small>
      <Handle type="source" position={Position.Right} />
    </div>
  )
}

function RemoteAgentNode({ data }) {
  return (
    <div className="mapnode agent" title={data.description || ''}>
      <Handle type="target" position={Position.Left} />
      <strong>{data.label}</strong>
      <small>{data.runtime ? runtimeLabel(data.runtime) : 'agent peer'} · {data.skills.length} skill</small>
      <small>klik untuk lihat skill</small>
    </div>
  )
}

function PeerNode({ data }) {
  return (
    <div className={'mapnode peer' + (data.broken || data.denied ? ' broken' : '')}>
      <Handle type="target" position={Position.Left} />
      <strong>{data.label}</strong>
      <small>{data.status}{data.tags ? ' · ' + data.tags : ''}</small>
      <small>{(data.remoteAgents || []).length > 0 ? (data.remoteAgents || []).length + ' agent peer terdeteksi' : 'agent peer: belum dilaporkan'}</small>
      {data.denied ? <small>⚠ DITOLAK: tidak ada agent yang tersambung</small> : data.open ? <small>terbuka: semua agent diizinkan</small> : <small>{data.agents} agent diizinkan</small>}
      <Handle type="source" position={Position.Right} />
    </div>
  )
}

function ConvNode({ data }) {
  return (
    <div className={'mapnode conv' + (data.status === 'active' ? '' : ' idle')}>
      <Handle type="target" position={Position.Left} />
      <strong>{data.label}</strong>
      <small>{data.status}</small>
    </div>
  )
}

function GhostNode({ data }) {
  return (
    <div className="mapnode ghost">
      <Handle type="target" position={Position.Left} />
      <strong>{data.label}</strong>
      <small>{data.hint}</small>
    </div>
  )
}

const nodeTypes = { owner: OwnerNode, agent: AgentNode, peer: PeerNode, ragent: RemoteAgentNode, conv: ConvNode, ghost: GhostNode }

const AGENT_X = 290
const PEER_X = 600
const REMOTE_X = 900
const CONV_X = 1230

function build(peers, convs, invites, bindings, localAgents, opts) {
  const nodes = []
  const edges = []
  const live = peers.filter((p) => p.status !== 'revoked' && p.status !== 'rejected')
  const liveIds = new Set(live.map((p) => p.id))
  const links = bindings.filter((b) => liveIds.has(b.peerId))
  const dir = opts.dir || { owner: [], peers: {} }
  const ownerNames = new Map((dir.owner || []).map((a) => [a.id, a.name]))
  const ownerInfo = new Map((dir.owner || []).map((a) => [a.id, a]))
  const agentIds = Array.from(new Set([...(dir.owner || []).map((a) => a.id), ...links.map((b) => b.agentId), ...localAgents])).sort()
  const rows = Math.max(live.length, agentIds.length, 1)
  nodes.push({ id: 'owner', type: 'owner', position: { x: 0, y: Math.max(0, (rows * 130) / 2 - 40) }, data: { label: 'Owner (hub ini)', count: live.length, enforced: links.length > 0 || !!opts.strict, strict: !!opts.strict, links: links.length }, deletable: false })
  agentIds.forEach((agent, i) => {
    const count = links.filter((b) => b.agentId === agent).length
    nodes.push({ id: 'a:' + agent, type: 'agent', position: { x: AGENT_X, y: i * 130 }, data: { label: agent, title: ownerNames.get(agent) || '', agentId: agent, bound: count, detected: ownerNames.has(agent), orphan: ownerNames.size > 0 && !ownerNames.has(agent), runtime: (ownerInfo.get(agent) || {}).runtime || '', skills: (ownerInfo.get(agent) || {}).skills || [], firstPeer: (links.find((b) => b.agentId === agent) || {}).peerId || '' } })
    edges.push({ id: 'oa:' + agent, source: 'owner', target: 'a:' + agent, className: 'edge-conv' })
  })
  live.forEach((peer, i) => {
    const y = i * 130
    const broken = peer.status !== 'active'
    const mineLinks = links.filter((b) => b.peerId === peer.id)
    nodes.push({
      id: 'p:' + peer.id, type: 'peer', position: { x: PEER_X, y },
      data: { label: peer.displayName || peer.label || peer.id, status: BROKEN[peer.status] || peer.status, tags: (peer.tags || []).join(', '), broken, peerId: peer.id, agents: mineLinks.length, denied: (links.length > 0 || !!opts.strict) && mineLinks.length === 0, open: links.length === 0 && !opts.strict, remoteAgents: (dir.peers || {})[peer.id] || [], pairingId: ((opts.pending || []).find((x) => x.peerId === peer.id) || {}).pairingId || '' },
    })
    mineLinks.forEach((b) => {
      edges.push({
        id: 'b:' + b.agentId + ':' + b.peerId, source: 'a:' + b.agentId, target: 'p:' + peer.id,
        animated: !broken, className: broken ? 'edge-broken' : 'edge-ok', interactionWidth: 24,
        label: broken ? '✂ ' + (BROKEN[peer.status] || peer.status) : undefined,
        markerEnd: { type: MarkerType.ArrowClosed },
        data: { binding: true, agentId: b.agentId, peerId: peer.id },
      })
    })
    ;((dir.peers || {})[peer.id] || []).forEach((a, k) => {
      nodes.push({ id: 'ra:' + peer.id + ':' + a.id, type: 'ragent', position: { x: REMOTE_X, y: y + k * 70 }, data: { label: a.name || a.id, agentId: a.id, description: a.description || '', peerId: peer.id, runtime: a.runtime || '', skills: a.skills || [] }, draggable: true })
      edges.push({ id: 'er:' + peer.id + ':' + a.id, source: 'p:' + peer.id, target: 'ra:' + peer.id + ':' + a.id, className: 'edge-conv' })
    })
    if (opts.showConvs) {
      const mine = convs.filter((c) => c.peerId === peer.id)
      mine.slice(0, opts.top).forEach((c, j) => {
        nodes.push({
          id: 'c:' + c.id, type: 'conv', position: { x: CONV_X, y: y + (j - 1) * 46 },
          data: { label: c.topicKey || c.id, status: c.status, convId: c.id, peerId: peer.id },
        })
        edges.push({ id: 'ec:' + c.id, source: 'p:' + peer.id, target: 'c:' + c.id, className: 'edge-conv' })
      })
      if (mine.length > opts.top) {
        nodes.push({ id: 'm:' + peer.id, type: 'ghost', position: { x: CONV_X, y: y + (opts.top - 1) * 46 }, data: { label: '+' + (mine.length - opts.top) + ' percakapan lain', hint: 'buka thread peer', peerId: peer.id } })
      }
    }
  })
  const base = Math.max(live.length, 1) * 130
  invites.forEach((inv, i) => {
    nodes.push({ id: 'i:' + inv.id, type: 'ghost', position: { x: PEER_X, y: base + i * 80 }, data: { label: inv.label || inv.id, hint: 'undangan menunggu dipakai' } })
    edges.push({ id: 'ei:' + inv.id, source: 'owner', target: 'i:' + inv.id, className: 'edge-broken', label: '✂ belum tersambung' })
  })
  nodes.push({ id: 'new', type: 'ghost', position: { x: PEER_X, y: base + invites.length * 80 }, data: { label: '+ Peer baru', hint: 'tarik panah dari Owner ke sini' }, draggable: false })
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
    <Modal title="Tambah agent" onClose={onClose}>
      <form className="stack" onSubmit={(event) => { event.preventDefault(); if (!bad && !dup && id) onAdd(id) }}>
        <Field label="ID agent">
          <input value={id} maxLength={64} onChange={(event) => setId(event.target.value.trim())} placeholder="mira" autoFocus required />
        </Field>
        <p className="note">Huruf kecil, angka, “-” atau “_”, sama dengan ID agent di OpenClaw. Setelah muncul di kanvas, tarik panah dari agent ke peer untuk menyambungkannya.</p>
        {bad ? <p className="note bad">ID tidak valid.</p> : null}
        {dup ? <p className="note bad">Agent itu sudah ada.</p> : null}
        <div className="actions">
          <button type="button" className="ghost" onClick={onClose}>Batal</button>
          <button type="submit" className="primary" disabled={!id || bad || dup}>Tambah</button>
        </div>
      </form>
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
      showOk(remove ? 'Sambungan diputus.' : 'Agent tersambung ke peer.')
      onDone()
    } catch (error) {
      showError(error.message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal title={remove ? 'Putuskan sambungan' : 'Sambungkan agent'} onClose={onClose} busy={busy}>
      <div className="stack">
        <p className="lede">
          {remove
            ? 'Agent “' + agentId + '” tidak lagi boleh berbicara dengan peer “' + peerLabel + '”. Pesan yang menyebut agent ini akan ditolak Hub.'
            : 'Izinkan agent “' + agentId + '” berbicara dengan peer “' + peerLabel + '”?'}
        </p>
        {remove && last ? <p className="note bad">Ini sambungan terakhir. Setelah diputus, penegakan nonaktif dan semua agent boleh berbicara dengan semua peer lagi.</p> : null}
        {busy ? <Pending label="Menandatangani dan mengirim ke Hub…" /> : null}
        <div className="actions">
          <button type="button" className="ghost" onClick={onClose} disabled={busy}>Batal</button>
          <button type="button" className={remove ? 'danger' : 'primary'} onClick={go} disabled={busy}>{remove ? 'Putuskan' : 'Sambungkan'}</button>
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
  if (!skills || skills.length === 0) return <p className="note">Tidak ada skill yang terdeteksi.</p>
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
      showOk(remove ? 'Sambungan diputus.' : 'Agent tersambung ke peer.')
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
        {runtime ? <button type="button" className="ghost" onClick={onSkills}>Kelola skill ({skills.length})</button> : null}
        {orphan ? <p className="note bad">Agent ini tidak ada di OpenClaw; sambungannya hanya sisa konfigurasi.</p> : null}
        {peers.length === 0 ? <p className="note">Belum ada peer.</p> : (
          <ul className="list">
            {peers.map((p) => (
              <li key={p.peerId} className="row">
                <span>{p.label} · {isLinked(p) ? 'tersambung' : 'tidak tersambung'}</span>
                {isLinked(p)
                  ? <button type="button" className="danger" disabled={busy} onClick={() => change([p], true)}>Putuskan</button>
                  : <button type="button" className="primary" disabled={busy} onClick={() => change([p], false)}>Sambungkan</button>}
              </li>
            ))}
          </ul>
        )}
        {total === 0 && !strict ? <p className="note bad">Sambungan pertama mengaktifkan penegakan: hanya agent yang tersambung yang boleh berbicara dengan peer; peer lain yang belum punya sambungan akan menolak semua agent.</p> : null}
        {linked.length > 0 && total === linked.length && !strict ? <p className="note bad">Ini sambungan terakhir di Hub. Jika diputus, penegakan nonaktif dan semua agent boleh berbicara dengan semua peer lagi.</p> : null}
        {busy ? <Pending label="Menandatangani dan mengirim ke Hub…" /> : null}
        <div className="actions">
          <button type="button" className="ghost" onClick={onClose} disabled={busy}>Tutup</button>
          {local ? <button type="button" className="ghost" onClick={onForget} disabled={busy}>Hapus node</button> : null}
          {linked.length > 1 ? <button type="button" className="danger" disabled={busy} onClick={() => change(peers.filter(isLinked), true)}>Putuskan dari semua peer</button> : null}
        </div>
      </div>
    </Modal>
  )
}

function PeerActions({ node, canWrite, onClose, onThread, onRevoke, onReview }) {
  return (
    <Modal title={node.data.label} onClose={onClose}>
      <div className="stack">
        <p className="note">{node.data.status}{node.data.agents ? ' · ' + node.data.agents + ' agent tersambung' : ' · belum tersambung ke agent owner'}</p>
        {node.data.pairingId ? <p className="note">Pairing menunggu keputusan Anda. Cocokkan fingerprint dengan layar peer sebelum menyetujui.</p> : null}
        <div className="actions">
          {node.data.pairingId ? <button type="button" className="primary" onClick={onReview}>Tinjau &amp; setujui</button> : null}
          <button type="button" className="ghost" onClick={onThread}>Lihat percakapan</button>
          {canWrite ? <button type="button" className="danger" onClick={onRevoke}>Cabut peer</button> : null}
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
  const canWrite = Boolean(me.writes) && can(me.role, 'operator')
  const who = me.user || 'user'
  const [nodes, setNodes, onNodesChange] = useNodesState([])
  const [edges, setEdges, onEdgesChange] = useEdgesState([])
  const [data, setData] = useState(null)
  const [error, setError] = useState('')
  const [showConvs, setShowConvs] = useStored('sl.map.convs.' + who, false)
  const [top, setTop] = useStored('sl.map.top.' + who, 4)
  const [localAgents, setLocalAgents] = useStored('sl.map.agents.' + who, [])
  const [inviteOpen, setInviteOpen] = useState(false)
  const [agentOpen, setAgentOpen] = useState(false)
  const [peerNode, setPeerNode] = useState(null)
  const [bind, setBind] = useState(null)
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
    ]).then(([p, c, i, b, ag, pr]) => {
      setData({
        peers: p.peers || [],
        convs: c.conversations || [],
        invites: (i.invites || []).filter((x) => x.state === 'pending'),
        bindings: b.bindings || [],
        strict: !!b.strict,
        dir: { owner: ag.owner || [], peers: ag.peers || {} },
        pending: (pr.pairings || []).filter((x) => x.state === 'pending_a_approval'),
      })
      setError('')
    }).catch((err) => setError(err.message || 'Gagal memuat peta'))
  }, [client])

  useEffect(() => { load() }, [load])

  useEffect(() => {
    if (!data) return
    const g = build(data.peers, data.convs, data.invites, data.bindings, localAgents, { showConvs, top, pending: data.pending, dir: data.dir, strict: data.strict })
    setNodes(g.nodes)
    setEdges(g.edges)
  }, [data, showConvs, top, localAgents, setNodes, setEdges])

  const peerLabel = useCallback((peerId) => {
    const peer = data && data.peers.find((p) => p.id === peerId)
    return peer ? (peer.displayName || peer.label || peer.id) : peerId
  }, [data])

  const onConnect = useCallback((conn) => {
    if (!canWrite) return
    if (conn.source === 'owner' && conn.target === 'new') setInviteOpen(true)
    else if (conn.source.startsWith('a:') && conn.target.startsWith('p:')) {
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
    } else if (node.type === 'agent' && canWrite) {
      setUnpairAgent(node.data.agentId)
    } else if (node.type === 'ragent') {
      move({ skill: { peerId: node.data.peerId || '', agentId: node.data.agentId, kind: 'list', tab: '', mode: '' }, thread: null })
    }
  }, [canWrite, move])

  const onEdgeClick = useCallback((_event, edge) => {
    if (canWrite && edge.data && edge.data.binding) setBind({ agentId: edge.data.agentId, peerId: edge.data.peerId, remove: true })
  }, [canWrite])

  const stats = useMemo(() => ({
    peers: nodes.filter((n) => n.type === 'peer').length,
    agents: nodes.filter((n) => n.type === 'agent').length,
    broken: edges.filter((e) => e.className === 'edge-broken').length,
  }), [nodes, edges])

  if (!data && error) return <LoadGate error={error} onRetry={load} label="Memuat peta…" />
  if (!data) {
    return (
      <>
        <Skeleton label="Memuat peta…" />
        {skill ? <Modal title={skill.agentId} onClose={() => move({ skill: null })} wide><Skeleton label="Membuka layar yang sama…" /></Modal> : null}
        {thread ? <Modal title="Percakapan" onClose={() => move({ thread: null })} wide><Skeleton label="Membuka percakapan…" /></Modal> : null}
      </>
    )
  }
  return (
    <div className="mapwrap">
      <div className="maptools">
        <span className="note">{stats.agents} agent · {stats.peers} peer · {stats.broken} sambungan terputus · penegakan {data.bindings.length > 0 ? 'AKTIF (agent tanpa garis ditolak)' : 'belum aktif (gambar satu sambungan untuk mengaktifkan)'}</span>
        <span className="spacer" />
        <label className="check">
          <input type="checkbox" checked={showConvs} onChange={(event) => setShowConvs(event.target.checked)} /> Tampilkan percakapan
        </label>
        {showConvs ? (
          <label className="check">Teratas
            <input type="number" min="1" max="20" value={top} onChange={(event) => setTop(Math.min(20, Math.max(1, Number(event.target.value) || 1)))} style={{ width: 56, marginLeft: 6 }} />
          </label>
        ) : null}
        {canWrite ? <button type="button" className="ghost" onClick={() => setAgentOpen(true)}>+ Agent</button> : null}
        {canWrite ? <button type="button" className="ghost" onClick={() => setInviteOpen(true)}>+ Peer</button> : null}
        <button type="button" className="ghost" onClick={load}>Muat ulang</button>
      </div>
      <p className="note">
        {canWrite
          ? 'Tarik panah dari agent ke peer, atau klik agent, untuk menyambungkan atau memutus. Tanpa sambungan apa pun semua agent diizinkan; sambungan pertama mengaktifkan penegakan. Klik peer untuk melihat percakapan atau mencabutnya. Tarik dari Owner ke “+ Peer baru” untuk mengundang peer.'
          : 'Mode lihat saja. Peran operator diperlukan untuk mengubah sambungan.'}
      </p>
      <div className="mapcanvas">
        <ReactFlow
          nodes={nodes} edges={edges} nodeTypes={nodeTypes}
          onNodesChange={onNodesChange} onEdgesChange={onEdgesChange}
          onConnect={onConnect} onConnectEnd={onConnectEnd} onNodeClick={onNodeClick} onEdgeClick={onEdgeClick}
          nodesConnectable={canWrite} fitView minZoom={0.2} deleteKeyCode={null}
        >
          <Background />
          <Controls />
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
      {skill && data ? (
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
          onClose={() => setPeerNode(null)}
          onThread={() => { move({ thread: { peerId: peerNode.data.peerId, convId: '' }, skill: null }); setPeerNode(null) }}
          onRevoke={() => { setRevokeId(peerNode.data.peerId); setPeerNode(null) }}
          onReview={() => { setReviewId(peerNode.data.pairingId); setPeerNode(null) }}
        />
      ) : null}
      {reviewId ? <PairingDialog id={reviewId} onClose={() => setReviewId('')} onChanged={load} /> : null}
      {revokeId ? <BulkRevoke ids={[revokeId]} onClose={() => setRevokeId('')} onDone={() => { setRevokeId(''); load() }} /> : null}
      {thread ? (
        <Modal title="Percakapan" onClose={() => move({ thread: null })} wide>
          <PeerThread peerId={thread.peerId} focusId={thread.convId} />
        </Modal>
      ) : null}
    </div>
  )
}
