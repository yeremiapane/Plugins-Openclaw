import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  auditToCsv, auditToJson, describePolicy, driftRows, formFromGovernance, formFromPolicy,
  governanceBody, governanceProblem, parseList, policyBody, policyProblem,
} from './governance.js'

test('parseList splits on commas, spaces and lines and drops repeats', () => {
  assert.deepEqual(parseList('a, b\nc  A ,, d'), ['a', 'b', 'c', 'd'])
  assert.deepEqual(parseList(''), [])
})

test('retention must be 0 or between a week and ten years', () => {
  assert.equal(governanceProblem({ auditRetentionDays: '0', messageRetentionDays: '' }), '')
  assert.equal(governanceProblem({ auditRetentionDays: '90', messageRetentionDays: '30' }), '')
  assert.match(governanceProblem({ auditRetentionDays: '3', messageRetentionDays: '0' }), /Audit retention/)
  assert.match(governanceProblem({ auditRetentionDays: '0', messageRetentionDays: '9999' }), /Message retention/)
  assert.match(governanceProblem({ auditRetentionDays: '1.5', messageRetentionDays: '0' }), /whole number/)
})

test('a governance form round-trips through its body', () => {
  const doc = { approvedSkills: ['weather'], approvedModels: ['m1', 'm2'], auditRetentionDays: 90, messageRetentionDays: 0, maskExports: true }
  assert.deepEqual(governanceBody(formFromGovernance(doc)), doc)
})

test('drift rows name the owner machine and known peers', () => {
  const rows = driftRows([{ subject: 'owner', agentId: 'main', kind: 'skill', name: 'shell' }, { subject: 'peer_1', agentId: 'x', kind: 'model', name: 'gpt' }], (id) => (id === 'peer_1' ? 'Hermes' : ''))
  assert.equal(rows[0].who, 'Owner machine')
  assert.equal(rows[1].who, 'Hermes')
})

test('a link policy form round-trips and validates', () => {
  const policy = { maxQuestionBytes: 2000, maxMessagesPerHour: 10, maxAttachmentBytes: 20480, allowedMimeTypes: ['text/*'], activeHours: { start: '08:00', end: '18:00', timezone: 'Asia/Jakarta', days: [1, 2, 3] } }
  const form = formFromPolicy(policy)
  assert.equal(policyProblem(form), '')
  assert.deepEqual(policyBody(form), policy)
  assert.deepEqual(policyBody(formFromPolicy({})), { maxQuestionBytes: 0, maxMessagesPerHour: 0, maxAttachmentBytes: 0, allowedMimeTypes: [] })
  assert.match(policyProblem({ ...form, maxQuestionBytes: '10' }), /Question size/)
  assert.match(policyProblem({ ...form, mimeTypes: 'plain' }), /File types/)
  assert.match(policyProblem({ ...form, start: '8am' }), /HH:MM/)
  assert.match(policyProblem({ ...form, end: form.start }), /differ/)
})

test('describePolicy is empty for an unrestricted link', () => {
  assert.equal(describePolicy({}), '')
  assert.match(describePolicy({ maxMessagesPerHour: 5, activeHours: { start: '08:00', end: '18:00', timezone: 'UTC' } }), /5 messages per hour · open 08:00–18:00 UTC/)
})

test('CSV export quotes cells and defuses spreadsheet formulas', () => {
  const csv = auditToCsv([{ happenedAt: 't', actorId: '=cmd()', action: 'a,b', targetId: null, decision: 'allow', metadata: { note: 'say "hi"' } }])
  const [head, row] = csv.split('\r\n')
  assert.equal(head, 'happenedAt,actorId,action,targetId,decision,metadata')
  assert.ok(row.includes("'=cmd()"), row)
  assert.ok(row.includes('"a,b"'))
  assert.ok(row.includes('""note""'), row)
  assert.deepEqual(JSON.parse(auditToJson([{ a: 1 }])), [{ a: 1 }])
})

test('agent pairs survive the policy form and are left out when there are none', () => {
  const rules = [{ peer: 'p1', from: 'main', to: 'reader' }, { peer: 'p2', from: '*', to: '*' }]
  const form = formFromPolicy({ maxMessagesPerHour: 5, agentRules: rules })
  assert.deepEqual(policyBody(form).agentRules, rules)
  assert.equal('agentRules' in policyBody(formFromPolicy({})), false)
  assert.match(describePolicy({ agentRules: rules }), /only 2 agent pairs/)
  assert.match(describePolicy({ agentRules: [rules[0]] }), /only 1 agent pair$/)
})
