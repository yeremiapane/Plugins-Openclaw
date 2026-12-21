import { useCallback, useEffect, useState } from 'react'
import { driftRows, formFromGovernance, governanceBody, governanceProblem } from './governance.js'
import { Field, LoadGate, Pending, useDash } from './ui.jsx'
import { useNames } from './widgets.jsx'

// AI governance: which skills and models the admin approves, what is flagged
// when an agent drifts from that list, and how long records are kept.
export function GovernancePanel() {
  const { client, me, showError, showOk } = useDash()
  const names = useNames()
  const [form, setForm] = useState(null)
  const [drift, setDrift] = useState([])
  const [enforced, setEnforced] = useState(false)
  const [failed, setFailed] = useState('')
  const [busy, setBusy] = useState(false)
  const mayWrite = !!me.writes

  const nameOf = useCallback((id) => names.peer(id), [names])

  const load = useCallback(() => {
    setFailed('')
    return Promise.all([client.api('hub/governance'), client.api('hub/drift')])
      .then(([gov, dr]) => {
        setForm(formFromGovernance(gov.governance || gov))
        setDrift(dr.drift || [])
        setEnforced(!!dr.enforced)
      })
      .catch((error) => setFailed(error.message || 'Failed to load governance'))
  }, [client])

  useEffect(() => { load() }, [load])

  async function save(event) {
    event.preventDefault()
    const problem = governanceProblem(form)
    if (problem) {
      showError(problem)
      return
    }
    setBusy(true)
    try {
      await client.post('hub/governance', governanceBody(form))
      showOk('Governance saved.')
      await load()
    } catch (error) {
      showError(error.message)
    } finally {
      setBusy(false)
    }
  }

  if (!form && failed) return <LoadGate error={failed} onRetry={load} />
  if (!form) return <Pending label="Loading governance…" />
  const set = (key) => (event) => setForm({ ...form, [key]: event.target.type === 'checkbox' ? event.target.checked : event.target.value })
  const rows = driftRows(drift, nameOf)

  return (
    <div className="stack governance">
      <form className="stack" onSubmit={save}>
        <section className="panel">
          <header className="gov-head">
            <h2>Approved skills and models</h2>
            <p className="note">List what agents are allowed to use. An agent that reports something outside a list is flagged below. An empty list means that kind is not checked. Nothing is blocked: drift is only flagged.</p>
          </header>
          <div className="gov-split">
            <Field label="Approved skills (one per line)">
              <textarea rows={6} value={form.skills} onChange={set('skills')} disabled={!mayWrite} placeholder="weather&#10;calendar" />
            </Field>
            <Field label="Approved models (one per line)">
              <textarea rows={6} value={form.models} onChange={set('models')} disabled={!mayWrite} placeholder="claude-sonnet-5-5" />
            </Field>
          </div>
        </section>
        <section className="panel">
          <header className="gov-head">
            <h2>Retention and masking</h2>
            <p className="note">Use 0 to keep a record forever. After the limit, audit records are deleted. Message text of finished conversations is replaced by a marker; the conversations themselves stay. Each purge leaves one audit line.</p>
          </header>
          <div className="gov-split">
            <Field label="Keep audit records">
              <div className="with-unit">
                <input inputMode="numeric" value={form.auditRetentionDays} onChange={set('auditRetentionDays')} disabled={!mayWrite} aria-label="Audit retention in days" />
                <span className="unit-fixed">days</span>
              </div>
            </Field>
            <Field label="Keep message text">
              <div className="with-unit">
                <input inputMode="numeric" value={form.messageRetentionDays} onChange={set('messageRetentionDays')} disabled={!mayWrite} aria-label="Message retention in days" />
                <span className="unit-fixed">days</span>
              </div>
            </Field>
          </div>
          <label className="check gov-mask">
            <input type="checkbox" checked={form.maskExports} onChange={set('maskExports')} disabled={!mayWrite} />
            <span>Mask emails, phone numbers and long tokens in the audit log and in exports</span>
          </label>
          {mayWrite ? (
            <div className="actions"><button type="submit" className="primary" disabled={busy}>Save governance</button></div>
          ) : <p className="note">Only an admin can change governance.</p>}
        </section>
      </form>
      <section className="panel">
        <header className="gov-head">
          <h2>Drift {enforced && rows.length > 0 ? <span className="pill warn">{rows.length}</span> : null}</h2>
          <p className="note">Models are known only for agents whose plugin reports them (plugin 1.28 and later).</p>
        </header>
        {!enforced ? (
          <p className="empty">No approved list is set, so nothing is checked.</p>
        ) : rows.length === 0 ? (
          <p className="empty">Every reporting agent is inside the approved lists.</p>
        ) : (
          <div className="table-wrap gov-table">
            <table>
              <thead><tr><th>Machine</th><th>Agent</th><th>Runtime</th><th>Kind</th><th>Not approved</th></tr></thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.key}>
                    <td>{r.who}</td>
                    <td><code>{r.agent}</code></td>
                    <td>{r.runtime}</td>
                    <td><span className="pill warn">{r.kind}</span></td>
                    <td><code>{r.name}</code></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  )
}
