import { useCallback, useEffect, useState } from 'react'
import { fmt } from './api.js'
import { DIRECTIONS, agentChoices, describeLink, describeRule, linkFormProblem, linkablePeers, newAgentRule, rulesProblem, unusedRules } from './links.js'
import { DAYS, describePolicy, formFromPolicy, policyBody, policyProblem } from './governance.js'
import { Field, LoadGate, Modal, Pending, useDash } from './ui.jsx'

// Which peers may talk to each other through the Hub, and who may start. A link
// only carries questions and answers: it never lets a peer change another
// machine. Changing settings or skills stays with the admin on this dashboard.
export function LinksPanel() {
  const { client, me, showError, showOk } = useDash()
  const [links, setLinks] = useState(null)
  const [peers, setPeers] = useState([])
  const [failed, setFailed] = useState('')
  const [busy, setBusy] = useState(false)
  const [a, setA] = useState('')
  const [b, setB] = useState('')
  const [direction, setDirection] = useState('both')
  const [editing, setEditing] = useState(null)
  const mayWrite = !!me.writes

  const load = useCallback(() => {
    setFailed('')
    return Promise.all([client.api('hub/links'), client.api('hub/peers')])
      .then(([linkBody, peerBody]) => {
        setLinks(linkBody.links || [])
        setPeers(linkablePeers(peerBody.peers))
      })
      .catch((error) => setFailed(error.message || 'Failed to load links'))
  }, [client])

  useEffect(() => { load() }, [load])

  const nameOf = useCallback((id) => {
    const peer = peers.find((p) => p.id === id)
    return peer ? (peer.displayName || peer.label || '') : ''
  }, [peers])

  async function save(event) {
    event.preventDefault()
    const problem = linkFormProblem(a, b, direction)
    if (problem) {
      showError(problem)
      return
    }
    setBusy(true)
    try {
      await client.post('hub/links', { peerA: a, peerB: b, direction })
      showOk('Link saved.')
      await load()
    } catch (error) {
      showError(error.message)
    } finally {
      setBusy(false)
    }
  }

  async function remove(link) {
    setBusy(true)
    try {
      await client.post('hub/links/' + encodeURIComponent(link.id) + '/remove', { reason: 'removed' })
      showOk('Link removed. These peers can no longer talk.')
      await load()
    } catch (error) {
      showError(error.message)
    } finally {
      setBusy(false)
    }
  }

  if (!links && failed) return <LoadGate error={failed} onRetry={load} />
  if (!links) return <Pending label="Loading links…" />

  return (
    <div className="stack links">
      <section className="panel">
        <header className="link-head">
          <h2>Add a link</h2>
          <p className="note">
            A link lets two peers send questions to each other through the Hub. Every message is recorded in the audit log.
            A link never lets a peer change another machine.
          </p>
        </header>
        {mayWrite ? (
          <form className="stack link-form" onSubmit={save}>
            <div className="link-row">
              <Field label="First peer">
                <select value={a} onChange={(event) => setA(event.target.value)}>
                  <option value="">Choose…</option>
                  {peers.map((p) => <option key={p.id} value={p.id}>{p.displayName || p.label || p.id}</option>)}
                </select>
              </Field>
              <Field label="Who may start">
                <select value={direction} onChange={(event) => setDirection(event.target.value)}>
                  {DIRECTIONS.map(([key, text]) => <option key={key} value={key}>{text}</option>)}
                </select>
              </Field>
              <Field label="Second peer">
                <select value={b} onChange={(event) => setB(event.target.value)}>
                  <option value="">Choose…</option>
                  {peers.map((p) => <option key={p.id} value={p.id}>{p.displayName || p.label || p.id}</option>)}
                </select>
              </Field>
            </div>
            <div className="link-form-foot">
              <p className="note">Saving a pair that is already linked changes who may start.</p>
              <button type="submit" className="primary" disabled={busy}>Save link</button>
            </div>
          </form>
        ) : (
          <p className="note">Links cannot be changed: the dashboard is read-only.</p>
        )}
      </section>
      <section className="panel">
        <header className="link-head">
          <h2>Current links {links.length ? <span className="pill">{links.length}</span> : null}</h2>
        </header>
        {failed ? <p className="note err">{failed}</p> : null}
        {links.length === 0 ? (
          <p className="empty">No links yet. Peers cannot talk to each other until you add one.</p>
        ) : (
          <ul className="link-list">
            {links.map((link) => {
              const d = describeLink(link, nameOf)
              return (
                <li key={link.id} className="link-item">
                  <div className="link-pair">
                    <strong>{d.a}</strong>
                    <span className="link-arrow" aria-hidden="true">{d.arrow}</span>
                    <strong>{d.b}</strong>
                  </div>
                  <p className="note-msg">{d.text}</p>
                  <small className="muted">{describePolicy(link.policy) || 'No extra limits.'}</small>
                  <div className="link-item-foot">
                    <small className="muted">changed {fmt(link.updatedAt)}</small>
                    {mayWrite ? (
                      <span className="actions">
                        <button type="button" className="ghost small" disabled={busy} onClick={() => setEditing(link)}>Limits</button>
                        <button type="button" className="ghost small" disabled={busy} onClick={() => remove(link)}>Remove</button>
                      </span>
                    ) : null}
                  </div>
                </li>
              )
            })}
          </ul>
        )}
      </section>
      {editing ? (
        <PolicyDialog
          link={editing}
          nameOf={nameOf}
          title={(() => { const d = describeLink(editing, nameOf); return d.a + ' ' + d.arrow + ' ' + d.b })()}
          onClose={() => setEditing(null)}
          onSaved={() => { setEditing(null); load() }}
        />
      ) : null}
    </div>
  )
}

// Limits on one link. They only narrow what the link allows: a link with no
// limits behaves as before. The agent pairs decide which agent of one peer may
// ask which agent of the other; with none listed, every agent of both peers may.
export function PolicyDialog({ link, title, nameOf, onClose, onSaved }) {
  const { client, showError, showOk } = useDash()
  const [form, setForm] = useState(() => formFromPolicy(link.policy))
  const [busy, setBusy] = useState(false)
  const [directory, setDirectory] = useState(null)
  useEffect(() => {
    let live = true
    client.api('hub/agents').then((body) => { if (live) setDirectory(body) }).catch(() => { if (live) setDirectory({ peers: {} }) })
    return () => { live = false }
  }, [client])
  const setRule = (index, patch) => setForm({ ...form, agentRules: form.agentRules.map((r, i) => (i === index ? { ...r, ...patch } : r)) })
  const dropRule = (index) => setForm({ ...form, agentRules: form.agentRules.filter((_, i) => i !== index) })
  const addRule = () => setForm({ ...form, agentRules: form.agentRules.concat(newAgentRule(link)) })
  const peerName = (id) => (nameOf && nameOf(id)) || id
  const unused = unusedRules(form.agentRules, link)
  const set = (key) => (event) => setForm({ ...form, [key]: event.target.type === 'checkbox' ? event.target.checked : event.target.value })
  const toggleDay = (day) => setForm({ ...form, days: form.days.includes(day) ? form.days.filter((d) => d !== day) : form.days.concat(day) })

  async function submit(event) {
    event.preventDefault()
    const problem = policyProblem(form) || rulesProblem(form.agentRules, link)
    if (problem) {
      showError(problem)
      return
    }
    setBusy(true)
    try {
      await client.post('hub/links/' + encodeURIComponent(link.id) + '/policy', { policy: policyBody(form) })
      showOk('Limits saved.')
      onSaved()
    } catch (error) {
      showError(error.message)
      setBusy(false)
    }
  }

  return (
    <Modal title={'Limits: ' + title} onClose={onClose} busy={busy} wide>
      <form className="stack policy-form" onSubmit={submit}>
        <p className="note">Leave a field empty for no limit. Anything over a limit is refused and written to the audit log.</p>
        <div className="link-row two">
          <Field label="Messages per hour (each direction)"><input inputMode="numeric" value={form.maxMessagesPerHour} onChange={set('maxMessagesPerHour')} /></Field>
          <Field label="Question size (bytes, at least 64)"><input inputMode="numeric" value={form.maxQuestionBytes} onChange={set('maxQuestionBytes')} /></Field>
        </div>
        <div className="link-row two">
          <Field label="File size (KB)"><input inputMode="numeric" value={form.maxAttachmentKb} onChange={set('maxAttachmentKb')} /></Field>
          <Field label="Allowed file types (empty = any)"><input value={form.mimeTypes} placeholder="text/plain, image/*" onChange={set('mimeTypes')} /></Field>
        </div>
        <label className="check">
          <input type="checkbox" checked={form.hoursOn} onChange={set('hoursOn')} />
          <span>Only allow new messages during set hours</span>
        </label>
        {form.hoursOn ? (
          <div className="stack">
            <div className="link-row two">
              <Field label="From (HH:MM)"><input value={form.start} onChange={set('start')} /></Field>
              <Field label="Until (HH:MM)"><input value={form.end} onChange={set('end')} /></Field>
            </div>
            <Field label="Time zone"><input value={form.timezone} onChange={set('timezone')} /></Field>
            <div className="chips" role="group" aria-label="Days (none selected = every day)">
              {DAYS.map(([key, label]) => (
                <button key={key} type="button" className="chip" aria-pressed={form.days.includes(key)} onClick={() => toggleDay(key)}>{label}</button>
              ))}
            </div>
          </div>
        ) : null}
        <h4 className="detail-head">Agents</h4>
        {form.agentRules.length === 0 ? (
          <p className="note">No agent pairs: every agent of both peers may talk. Add a pair to allow only that agent to ask that agent; once there is one pair, nothing else is allowed.</p>
        ) : null}
        {form.agentRules.map((rule, index) => {
          const other = rule.peer === link.peerA ? link.peerB : link.peerA
          const agentSelect = ({ peer, value, onChange, label }) => {
            const choices = agentChoices(directory, peer)
            const known = value === '*' || choices.some((c) => c.id === value)
            return (
              <select aria-label={label} value={value} onChange={(event) => onChange(event.target.value)}>
                <option value="*">Any agent</option>
                {choices.map((c) => <option key={c.id} value={c.id}>{c.label}</option>)}
                {known ? null : <option value={value}>{value}</option>}
              </select>
            )
          }
          return (
            <div key={index} className="link-rule">
              <div className="link-row two">
                <Field label="Asking peer">
                  <select value={rule.peer} onChange={(event) => setRule(index, { peer: event.target.value, from: '*', to: '*' })}>
                    {[link.peerA, link.peerB].map((id) => <option key={id} value={id}>{peerName(id)}</option>)}
                  </select>
                </Field>
                <Field label={'Agent of ' + peerName(rule.peer)}>{agentSelect({ peer: rule.peer, value: rule.from, onChange: (v) => setRule(index, { from: v }), label: 'Asking agent' })}</Field>
              </div>
              <div className="link-row two">
                <Field label="may ask">
                  <input value={peerName(other)} readOnly aria-readonly="true" />
                </Field>
                <Field label={'Agent of ' + peerName(other)}>{agentSelect({ peer: other, value: rule.to, onChange: (v) => setRule(index, { to: v }), label: 'Asked agent' })}</Field>
              </div>
              <small className="muted">{describeRule(rule, link, peerName)}</small>
              <div className="actions"><button type="button" className="ghost small" onClick={() => dropRule(index)}>Remove pair</button></div>
            </div>
          )
        })}
        {unused.length ? <p className="note bad">{unused.length === 1 ? 'One pair is' : unused.length + ' pairs are'} never used: the asking peer may not start on this link.</p> : null}
        {directory && form.agentRules.length > 0 && Object.keys(directory.peers || {}).length === 0 ? <p className="note">The peers have not reported their agents yet.</p> : null}
        <div className="actions"><button type="button" className="ghost small" onClick={addRule}>Add agent pair</button></div>
        <p className="note">The asking agent's name comes from the peer's own machine, so treat these pairs as a guard against mistakes and a record in the audit log, not as proof against a peer you do not trust.</p>
        <div className="actions"><button type="submit" className="primary" disabled={busy}>Save limits</button></div>
      </form>
    </Modal>
  )
}
