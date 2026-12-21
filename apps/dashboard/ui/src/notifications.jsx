import { useCallback, useEffect, useState } from 'react'
import { fmt } from './api.js'
import { machineName, sortIssues, stateOf } from './health.js'
import { LoadGate, Pending, useDash } from './ui.jsx'
import { useNames } from './widgets.jsx'

const TONE = { error: 'bad', warning: 'warn', seen: '', resolved: 'ok' }

// Failures the plugins report from each machine: a channel that is down, a
// model login that expired, a gateway that stopped. The dashboard only reads
// them and lets an operator mark one as seen; the fix happens on the machine.
export function NotificationsPanel({ onChanged }) {
  const { client, me, showError, showOk } = useDash()
  const names = useNames()
  const [body, setBody] = useState(null)
  const [failed, setFailed] = useState('')
  const [busyId, setBusyId] = useState('')
  const mayAck = !!me.writes

  const load = useCallback(() => {
    setFailed('')
    return client.api('hub/health').then((next) => {
      setBody(next)
      if (onChanged) onChanged(next)
    }).catch((error) => setFailed(error.message || 'Failed to load notifications'))
  }, [client, onChanged])

  useEffect(() => { load() }, [load])

  function ack(issue) {
    setBusyId(issue.id)
    client.post('hub/health/' + encodeURIComponent(issue.id) + '/ack', { reason: 'seen' })
      .then(() => { showOk('Marked as seen.'); return load() })
      .catch((error) => showError(error.message))
      .finally(() => setBusyId(''))
  }

  if (!body && failed) return <LoadGate error={failed} onRetry={load} />
  if (!body) return <Pending label="Loading notifications…" />

  const issues = sortIssues(body.issues)
  return (
    <section className="card notes">
      <div className="toolbar">
        <p className="muted">
          {body.open ? body.open + ' open · ' + body.unacked + ' not seen yet' : 'Nothing is failing right now.'}
        </p>
        <button type="button" className="ghost small" onClick={load}>Refresh</button>
      </div>
      {failed ? <p className="note err">{failed}</p> : null}
      {issues.length === 0 ? (
        <p className="empty">No failures reported. Plugins check their channels, model logins, and gateway every few minutes.</p>
      ) : (
        <ul className="note-list">
          {issues.map((issue) => {
            const state = stateOf(issue)
            return (
              <li key={issue.id} className={'note-item ' + state}>
                <div className="note-head">
                  <span className={'pill ' + TONE[state]}>{state}</span>
                  <strong>{issue.subject}</strong>
                  <span className="muted">{machineName(issue, names)}</span>
                </div>
                <p className="note-msg">{issue.message}</p>
                <div className="note-foot">
                  <small className="muted">
                    since {fmt(issue.firstSeen)}
                    {issue.resolvedAt ? ' · resolved ' + fmt(issue.resolvedAt) : ' · last seen ' + fmt(issue.lastSeen)}
                  </small>
                  {mayAck && !issue.resolvedAt && !issue.ackedAt ? (
                    <button type="button" className="ghost small" disabled={busyId === issue.id} onClick={() => ack(issue)}>
                      Mark as seen
                    </button>
                  ) : null}
                </div>
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}

export function Bell({ count, onOpen }) {
  const label = count ? 'Notifications, ' + count + ' not seen yet' : 'Notifications'
  return (
    <button type="button" className="bell" aria-label={label} title={label} onClick={onOpen}>
      <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
        <path d="M6 16V11a6 6 0 0 1 12 0v5l1.5 2h-15zM10 20a2 2 0 0 0 4 0" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
      {count ? <span className="bell-count">{count > 99 ? '99+' : count}</span> : null}
    </button>
  )
}
