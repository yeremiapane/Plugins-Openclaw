import { TABS } from './catalog.js'

// The screen the operator is on. The hash is the record, so a refresh opens
// the same tab, dialog, or agent screen instead of the overview.

const VIEWS = new Set(['config', 'ext', 'install', 'agent'])
const CONFIG_TABS = new Set(['form', 'raw', 'install', 'route'])
const EXT_TABS = new Set(['plugin', 'tool', 'mcp', 'channel'])
const AGENT_MODES = new Set(['add', 'edit', 'delete'])

export function emptyPlace() {
  return { tab: 'overview', peer: '', pairing: '', logPeer: '', skill: null, thread: null }
}

// Same shape the dashboard already requires before it calls the Hub.
const HUB_ID = /^[A-Za-z0-9_-]{1,64}$/
const AGENT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/

function hubId(value) {
  return typeof value === 'string' && HUB_ID.test(value)
}

function agentId(value) {
  return typeof value === 'string' && AGENT_ID.test(value)
}

function part(value) {
  try {
    return decodeURIComponent(value)
  } catch {
    return ''
  }
}

function skillOf(peerId, agent, view, sub) {
  if (!agentId(agent) || (peerId !== '' && !hubId(peerId))) return null
  const skill = { peerId, agentId: agent, kind: 'list', tab: '', mode: '' }
  if (!VIEWS.has(view)) return skill
  skill.kind = view
  if (view === 'config') skill.tab = CONFIG_TABS.has(sub) ? sub : 'form'
  else if (view === 'ext') skill.tab = EXT_TABS.has(sub) ? sub : 'plugin'
  else if (view === 'agent') skill.mode = AGENT_MODES.has(sub) ? sub : 'add'
  return skill
}

function parseMap(place, rest) {
  if (rest[0] === 'thread' && hubId(rest[1])) {
    place.thread = { peerId: rest[1], convId: hubId(rest[2]) ? rest[2] : '' }
    return place
  }
  if (rest[0] === 'agent') place.skill = skillOf('', rest[1], rest[2], rest[3])
  else if (rest[0] === 'remote') place.skill = skillOf(rest[1], rest[2], rest[3], rest[4])
  return place
}

/** Reads a location hash. An unknown or empty hash is the overview. */
export function parsePlace(hash) {
  const place = emptyPlace()
  const parts = String(hash || '').replace(/^#\/?/, '').split('/').filter((item) => item !== '').map(part)
  if (!parts.length || !TABS[parts[0]]) return place
  place.tab = parts[0]
  const rest = parts.slice(1)
  if (place.tab === 'map') return parseMap(place, rest)
  for (let i = 0; i < rest.length; i += 2) {
    const value = rest[i + 1]
    if (rest[i] === 'peer' && hubId(value)) place.peer = value
    else if (place.tab === 'pairings' && rest[i] === 'pairing' && hubId(value)) place.pairing = value
    else if (place.tab === 'logs' && rest[i] === 'for' && hubId(value)) place.logPeer = value
  }
  return place
}

function enc(value) {
  return encodeURIComponent(value)
}

function subOf(skill) {
  if (skill.kind === 'config') return skill.tab && skill.tab !== 'form' && CONFIG_TABS.has(skill.tab) ? skill.tab : ''
  if (skill.kind === 'ext') return skill.tab && skill.tab !== 'plugin' && EXT_TABS.has(skill.tab) ? skill.tab : ''
  if (skill.kind === 'agent') return skill.mode && skill.mode !== 'add' && AGENT_MODES.has(skill.mode) ? skill.mode : ''
  return ''
}

/** Writes a place as a hash. Defaults (the form tab, the plugin tab, a new profile) are left out. */
export function formatPlace(place) {
  const tab = place && TABS[place.tab] ? place.tab : 'overview'
  const bits = [tab]
  if (tab === 'map' && place.thread && hubId(place.thread.peerId)) {
    bits.push('thread', enc(place.thread.peerId))
    if (hubId(place.thread.convId)) bits.push(enc(place.thread.convId))
  } else if (tab === 'map' && place.skill && agentId(place.skill.agentId) && (place.skill.peerId === '' || hubId(place.skill.peerId))) {
    if (place.skill.peerId) bits.push('remote', enc(place.skill.peerId), enc(place.skill.agentId))
    else bits.push('agent', enc(place.skill.agentId))
    if (VIEWS.has(place.skill.kind)) {
      bits.push(place.skill.kind)
      const sub = subOf(place.skill)
      if (sub) bits.push(sub)
    }
  } else if (place) {
    if (tab === 'logs' && hubId(place.logPeer)) bits.push('for', enc(place.logPeer))
    if (tab === 'pairings' && hubId(place.pairing)) bits.push('pairing', enc(place.pairing))
    if (hubId(place.peer)) bits.push('peer', enc(place.peer))
  }
  return '#/' + bits.join('/')
}
