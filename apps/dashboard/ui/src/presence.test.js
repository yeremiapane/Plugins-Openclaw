import assert from 'node:assert/strict'
import { test } from 'node:test'
import { markOffline } from './api.js'

test('an active peer without a live connection reads as offline, in lists and in a single answer', () => {
  const list = markOffline({ peers: [{ id: 'a', status: 'active', online: false }, { id: 'b', status: 'active', online: true }, { id: 'c', status: 'revoked', online: false }] })
  assert.deepEqual(list.peers.map((p) => p.status), ['offline', 'active', 'revoked'])
  assert.equal(markOffline({ id: 'a', status: 'active', online: false }).status, 'offline')
  assert.equal(markOffline({ peer: { id: 'a', status: 'active', online: false } }).peer.status, 'offline')
})

test('a Hub that does not say leaves the status alone', () => {
  const body = { peers: [{ id: 'a', status: 'active' }] }
  assert.equal(markOffline(body).peers[0].status, 'active')
  assert.equal(markOffline(null), null)
})
