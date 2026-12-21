// AI governance and per-link policy: pure helpers so the wording, validation
// and export format are tested without a browser.

export const MIN_RETENTION_DAYS = 7
export const MAX_RETENTION_DAYS = 3650

// "a, b\nc" -> ['a','b','c'] with blanks and repeats dropped.
export function parseList(text) {
  const seen = new Set()
  const out = []
  String(text || '').split(/[\s,]+/).forEach((raw) => {
    const name = raw.trim()
    if (!name || seen.has(name.toLowerCase())) return
    seen.add(name.toLowerCase())
    out.push(name)
  })
  return out
}

export function listText(list) {
  return (list || []).join('\n')
}

function retentionProblem(label, value) {
  const n = Number(value)
  if (value === '' || value === null || value === undefined) return ''
  if (!Number.isInteger(n) || n < 0) return label + ' must be a whole number of days.'
  if (n !== 0 && (n < MIN_RETENTION_DAYS || n > MAX_RETENTION_DAYS)) {
    return label + ' must be 0 (keep forever) or between ' + MIN_RETENTION_DAYS + ' and ' + MAX_RETENTION_DAYS + ' days.'
  }
  return ''
}

export function governanceProblem(form) {
  return retentionProblem('Audit retention', form.auditRetentionDays) || retentionProblem('Message retention', form.messageRetentionDays)
}

export function formFromGovernance(g) {
  const doc = g || {}
  return {
    skills: listText(doc.approvedSkills),
    models: listText(doc.approvedModels),
    auditRetentionDays: String(doc.auditRetentionDays || 0),
    messageRetentionDays: String(doc.messageRetentionDays || 0),
    maskExports: !!doc.maskExports,
  }
}

export function governanceBody(form) {
  return {
    approvedSkills: parseList(form.skills),
    approvedModels: parseList(form.models),
    auditRetentionDays: Number(form.auditRetentionDays) || 0,
    messageRetentionDays: Number(form.messageRetentionDays) || 0,
    maskExports: !!form.maskExports,
  }
}

// One line per drifting agent, grouped by who owns it.
export function driftRows(drift, nameOf) {
  return (drift || []).map((d) => ({
    key: [d.subject, d.agentId, d.kind, d.name].join('|'),
    who: d.subject === 'owner' ? 'Owner machine' : (nameOf(d.subject) || d.subject),
    agent: d.agentId,
    runtime: d.runtime || '',
    kind: d.kind,
    name: d.name,
  }))
}

export const DAYS = [['1', 'Mon'], ['2', 'Tue'], ['3', 'Wed'], ['4', 'Thu'], ['5', 'Fri'], ['6', 'Sat'], ['0', 'Sun']]

export function formFromPolicy(policy) {
  const p = policy || {}
  const h = p.activeHours
  return {
    maxQuestionBytes: p.maxQuestionBytes ? String(p.maxQuestionBytes) : '',
    maxMessagesPerHour: p.maxMessagesPerHour ? String(p.maxMessagesPerHour) : '',
    maxAttachmentKb: p.maxAttachmentBytes ? String(Math.ceil(p.maxAttachmentBytes / 1024)) : '',
    mimeTypes: (p.allowedMimeTypes || []).join(', '),
    hoursOn: !!h,
    start: h ? h.start : '08:00',
    end: h ? h.end : '18:00',
    timezone: h ? h.timezone : 'Asia/Jakarta',
    days: h && h.days ? h.days.map(String) : [],
    agentRules: (p.agentRules || []).map((r) => ({ peer: r.peer, from: r.from, to: r.to })),
  }
}

function wholeNumber(label, value, min) {
  if (value === '') return ''
  const n = Number(value)
  if (!Number.isInteger(n) || n < min) return label + ' must be a whole number, at least ' + min + '.'
  return ''
}

export function policyProblem(form) {
  const issue = wholeNumber('Question size', form.maxQuestionBytes, 64) ||
    wholeNumber('Messages per hour', form.maxMessagesPerHour, 1) ||
    wholeNumber('File size', form.maxAttachmentKb, 1)
  if (issue) return issue
  const types = parseList(form.mimeTypes)
  if (types.some((t) => !/^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*\/(\*|[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*)$/.test(t))) {
    return 'File types look like text/plain or image/*.'
  }
  if (form.hoursOn) {
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(form.start) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(form.end)) return 'Use HH:MM for the hours.'
    if (form.start === form.end) return 'The start and end of the hours must differ.'
    if (!form.timezone.trim()) return 'Name a time zone, for example Asia/Jakarta.'
  }
  return ''
}

export function policyBody(form) {
  const body = {
    maxQuestionBytes: Number(form.maxQuestionBytes) || 0,
    maxMessagesPerHour: Number(form.maxMessagesPerHour) || 0,
    maxAttachmentBytes: (Number(form.maxAttachmentKb) || 0) * 1024,
    allowedMimeTypes: parseList(form.mimeTypes).map((t) => t.toLowerCase()),
  }
  if (form.hoursOn) {
    body.activeHours = { start: form.start, end: form.end, timezone: form.timezone.trim(), days: form.days.map(Number).sort((a, b) => a - b) }
  }
  // Left out when empty: no rules means every agent of the two peers may talk.
  if (form.agentRules && form.agentRules.length) body.agentRules = form.agentRules.map((r) => ({ peer: r.peer, from: r.from, to: r.to }))
  return body
}

// A short sentence for the link list, or '' when the link has no limits.
export function describePolicy(policy) {
  const p = policy || {}
  const bits = []
  if (p.maxMessagesPerHour) bits.push(p.maxMessagesPerHour + ' messages per hour')
  if (p.maxQuestionBytes) bits.push('questions up to ' + p.maxQuestionBytes + ' bytes')
  if (p.maxAttachmentBytes) bits.push('files up to ' + Math.ceil(p.maxAttachmentBytes / 1024) + ' KB')
  if (p.allowedMimeTypes && p.allowedMimeTypes.length) bits.push('file types ' + p.allowedMimeTypes.join(', '))
  if (p.activeHours) {
    const h = p.activeHours
    bits.push('open ' + h.start + '–' + h.end + ' ' + h.timezone)
  }
  if (p.agentRules && p.agentRules.length) bits.push('only ' + p.agentRules.length + (p.agentRules.length === 1 ? ' agent pair' : ' agent pairs'))
  return bits.join(' · ')
}

// A spreadsheet treats a cell that starts with = + - or @ as a formula.
function csvCell(value) {
  let text = value === null || value === undefined ? '' : typeof value === 'string' ? value : JSON.stringify(value)
  if (/^[=+\-@\t\r]/.test(text)) text = "'" + text
  return /[",\r\n]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text
}

const AUDIT_COLUMNS = ['happenedAt', 'actorId', 'action', 'targetId', 'decision', 'metadata']

export function auditToCsv(rows) {
  const lines = [AUDIT_COLUMNS.join(',')]
  rows.forEach((row) => lines.push(AUDIT_COLUMNS.map((key) => csvCell(row[key])).join(',')))
  return lines.join('\r\n') + '\r\n'
}

export function auditToJson(rows) {
  return JSON.stringify(rows, null, 2) + '\n'
}

export const EXPORT_LIMIT = 5000
