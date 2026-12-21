import assert from 'node:assert/strict'
import test from 'node:test'
import { machineName, sortIssues, stateOf, summarize } from './health.js'

const base = { kind: 'channel', subject: 's', message: 'm' }

test('open errors come first, resolved issues last', () => {
  const list = sortIssues([
    { ...base, id: 'a', severity: 'warn', lastSeen: '2026-01-02T00:00:00Z' },
    { ...base, id: 'b', severity: 'error', lastSeen: '2026-01-01T00:00:00Z', resolvedAt: '2026-01-03T00:00:00Z' },
    { ...base, id: 'c', severity: 'error', lastSeen: '2026-01-01T00:00:00Z' },
    { ...base, id: 'd', severity: 'error', lastSeen: '2026-01-04T00:00:00Z' },
  ])
  assert.deepEqual(list.map((item) => item.id), ['d', 'c', 'a', 'b'])
})

test('state prefers resolved, then seen, then severity', () => {
  assert.equal(stateOf({ severity: 'error', resolvedAt: 'x', ackedAt: 'y' }), 'resolved')
  assert.equal(stateOf({ severity: 'error', ackedAt: 'y' }), 'seen')
  assert.equal(stateOf({ severity: 'error' }), 'error')
  assert.equal(stateOf({ severity: 'warn' }), 'warning')
})

test('an empty peer id is the admin machine; a known peer shows its name', () => {
  assert.equal(machineName({ peerId: '' }, null), 'Admin machine')
  assert.equal(machineName({ peerId: 'p1' }, { peer: () => 'Mira' }), 'Mira')
  assert.equal(machineName({ peerId: 'p1' }, { peer: () => '' }), 'p1')
})

test('summarize tolerates a missing or odd body', () => {
  assert.deepEqual(summarize(null), { unacked: 0, open: 0 })
  assert.deepEqual(summarize({ unacked: 3, open: 5 }), { unacked: 3, open: 5 })
  assert.deepEqual(summarize({ unacked: 'x' }), { unacked: 0, open: 0 })
})
