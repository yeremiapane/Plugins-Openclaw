import assert from 'node:assert/strict'
import test from 'node:test'
import { formatPlace, parsePlace } from './place.js'

test('an empty or unknown hash opens the overview', () => {
  assert.equal(formatPlace(parsePlace('')), '#/overview')
  assert.equal(formatPlace(parsePlace('#/nope')), '#/overview')
  assert.equal(parsePlace('#/peers').tab, 'peers')
})

test('a refresh keeps the agent screen, including its tab', () => {
  const hash = '#/map/agent/Hermes/ext/channel'
  const place = parsePlace(hash)
  assert.equal(place.tab, 'map')
  assert.equal(place.skill.agentId, 'Hermes')
  assert.equal(place.skill.peerId, '')
  assert.equal(place.skill.kind, 'ext')
  assert.equal(place.skill.tab, 'channel')
  assert.equal(formatPlace(place), hash)
  const remote = '#/map/remote/peer_01ARZ3NDEKTSV4RRFFQ69G5FAV/Hermes/config/raw'
  assert.equal(formatPlace(parsePlace(remote)), remote)
  assert.equal(parsePlace('#/map/agent/Hermes/config').skill.tab, 'form')
  assert.equal(formatPlace(parsePlace('#/map/agent/Hermes/config')), '#/map/agent/Hermes/config')
  assert.equal(parsePlace('#/map/agent/Hermes/ext').skill.tab, 'plugin')
  assert.equal(parsePlace('#/map/agent/Hermes/agent/delete').skill.mode, 'delete')
})

test('a refresh keeps an open peer, pairing, log filter, and thread', () => {
  const peer = '#/overview/peer/peer_01ARZ3NDEKTSV4RRFFQ69G5FAV'
  assert.equal(formatPlace(parsePlace(peer)), peer)
  const pairing = '#/pairings/pairing/pair_01ARZ3NDEKTSV4RRFFQ69G5FAV'
  assert.equal(formatPlace(parsePlace(pairing)), pairing)
  const logs = '#/logs/for/peer_01ARZ3NDEKTSV4RRFFQ69G5FAV'
  assert.equal(formatPlace(parsePlace(logs)), logs)
  const both = '#/logs/for/peer_01ARZ3NDEKTSV4RRFFQ69G5FAV/peer/peer_01ARZ3NDEKTSV4RRFFQ69G5FAV'
  assert.equal(formatPlace(parsePlace(both)), both)
  const thread = '#/map/thread/peer_01ARZ3NDEKTSV4RRFFQ69G5FAV/conv_01ARZ3NDEKTSV4RRFFQ69G5FAV'
  assert.equal(formatPlace(parsePlace(thread)), thread)
  assert.equal(formatPlace(parsePlace('#/map/agent/a%2Fb')), '#/map')
  assert.equal(formatPlace(parsePlace('#/map/agent/My%20Agent')), '#/map')
  assert.equal(formatPlace(parsePlace('#/peers/peer/' + encodeURIComponent('../secret'))), '#/peers')
  assert.equal(formatPlace(parsePlace('#/overview/peer/token=sk-live')), '#/overview')
  assert.equal(parsePlace('#/map/agent/' + encodeURIComponent('Agen ūji')).skill, null)
})
