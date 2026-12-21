import assert from 'node:assert/strict'
import { test } from 'node:test'
import { agentChoices, describeLink, describeRule, linkFormProblem, linkablePeers, mapLink, newAgentRule, rulesProblem, unusedRules } from './links.js'

const nameOf = (id) => ({ peer_a: 'Hermes', peer_b: 'Kantor' }[id] || '')

test('describeLink says who may start', () => {
  const link = { peerA: 'peer_a', peerB: 'peer_b' }
  assert.equal(describeLink({ ...link, direction: 'a_to_b' }, nameOf).text, 'Hermes may start a conversation with Kantor')
  assert.equal(describeLink({ ...link, direction: 'b_to_a' }, nameOf).text, 'Kantor may start a conversation with Hermes')
  assert.equal(describeLink({ ...link, direction: 'both' }, nameOf).arrow, '↔')
})

test('describeLink falls back to the id when a name is unknown', () => {
  assert.equal(describeLink({ peerA: 'peer_x', peerB: 'peer_b', direction: 'a_to_b' }, nameOf).a, 'peer_x')
})

test('only active peers can be linked, even when one is offline right now', () => {
  const list = [{ id: '1', status: 'active' }, { id: '2', status: 'revoked' }, { id: '3', status: 'offline' }, { id: '4', status: 'pending_a' }]
  assert.deepEqual(linkablePeers(list).map((p) => p.id), ['1', '3'])
  assert.deepEqual(linkablePeers(undefined), [])
})

test('linkFormProblem refuses an incomplete or self link', () => {
  assert.ok(linkFormProblem('', 'b', 'both'))
  assert.ok(linkFormProblem('a', 'a', 'both'))
  assert.ok(linkFormProblem('a', 'b', 'sideways'))
  assert.equal(linkFormProblem('a', 'b', 'both'), '')
})

test('mapLink points at the peer that may be asked and marks a pair with a peer that is away', () => {
  const up = () => true
  assert.deepEqual(mapLink({ id: 'l1', peerA: 'a', peerB: 'b', direction: 'a_to_b' }, up), { id: 'l1', source: 'a', target: 'b', both: false, off: false, label: '→ may start' })
  const back = mapLink({ id: 'l2', peerA: 'a', peerB: 'b', direction: 'b_to_a' }, up)
  assert.equal(back.source, 'b')
  assert.equal(back.target, 'a')
  const two = mapLink({ id: 'l3', peerA: 'a', peerB: 'b', direction: 'both' }, (id) => id !== 'b')
  assert.equal(two.both, true)
  assert.equal(two.off, true)
  assert.equal(two.label, '↔ either may start · offline')
})

test('agent choices come from what the peer reported', () => {
  const directory = { peers: { p1: [{ id: 'main', name: 'main' }, { id: 'hermes-x', name: 'Reader' }] } }
  assert.deepEqual(agentChoices(directory, 'p1'), [{ id: 'main', label: 'main' }, { id: 'hermes-x', label: 'Reader (hermes-x)' }])
  assert.deepEqual(agentChoices(directory, 'p2'), [])
  assert.deepEqual(agentChoices(null, 'p1'), [])
})

test('a new rule starts at the peer that may start, and reads as a sentence', () => {
  const link = { peerA: 'a', peerB: 'b', direction: 'b_to_a' }
  const rule = newAgentRule(link)
  assert.deepEqual(rule, { peer: 'b', from: '*', to: '*' })
  assert.equal(newAgentRule({ ...link, direction: 'both' }).peer, 'a')
  const names = (id) => ({ a: 'Hermes', b: 'Kantor' }[id])
  assert.equal(describeRule({ peer: 'b', from: 'main', to: '*' }, link, names), 'agent main of Kantor may ask any agent of Hermes')
})

test('rules are checked against the link, and unused ones are found', () => {
  const link = { peerA: 'a', peerB: 'b', direction: 'a_to_b' }
  assert.equal(rulesProblem([{ peer: 'a', from: 'x', to: '*' }], link), '')
  assert.match(rulesProblem([{ peer: 'z', from: 'x', to: 'y' }], link), /not on this link/)
  assert.match(rulesProblem([{ peer: 'a', from: '', to: 'y' }], link), /Choose an agent/)
  assert.deepEqual(unusedRules([{ peer: 'a', from: '*', to: '*' }, { peer: 'b', from: '*', to: '*' }], link), [{ peer: 'b', from: '*', to: '*' }])
  assert.deepEqual(unusedRules([{ peer: 'b', from: '*', to: '*' }], { ...link, direction: 'both' }), [])
})

test('mapLink says how many agent pairs a link is limited to', () => {
  const up = () => true
  const l = mapLink({ id: 'l', peerA: 'a', peerB: 'b', direction: 'a_to_b', policy: { agentRules: [{}, {}] } }, up)
  assert.equal(l.label, '→ may start · 2 agent pairs')
})
