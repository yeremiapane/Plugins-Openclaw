import { useEffect, useState } from 'react'
import { fmt } from './api.js'
import { Field, LoadGate, Modal, Pending, Pill, Skeleton, useDash } from './ui.jsx'
import { FactList, ResizableTh, defaultColWidth, useColumnWidths } from './widgets.jsx'
import { HelpTip } from './widgets'

const USER_COLS = [
  ['name', 'User'],
  ['role', 'Role'],
  ['status', 'Status'],
  ['created', 'Created'],
  ['__action', 'Actions'],
]

export default function UsersPanel() {
  const { client, me, showError, showOk } = useDash()
  const [items, setItems] = useState(null)
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [adding, setAdding] = useState(false)
  const [dialog, setDialog] = useState(null)
  const layout = useColumnWidths('users')

  function reload() {
    return client.api('users').then((body) => { setItems(body.items || []); setError('') })
  }

  useEffect(() => {
    let alive = true
    if (!me.userMgmt) return undefined
    reload().catch((err) => {
      if (alive) setError(err.message)
    })
    return () => { alive = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [me.userMgmt, attempt])

  if (!me.userMgmt) {
    return <p className="note">User management is not enabled: set DASH_USERS_FILE on the dashboard.</p>
  }
  if (!items && error) return <LoadGate error={error} onRetry={() => { setError(''); setAttempt((n) => n + 1) }} rows={5} label="Loading users…" />
  if (!items) return <Skeleton rows={5} label="Loading users…" />

  return (
    <div className="stack">
      <div className="actions">
        <button type="button" className="primary" onClick={() => setAdding(true)}>Add user</button>
      </div>
      <div className="card table-wrap">
        <table className="grid-table" style={{ width: USER_COLS.reduce((sum, col) => sum + layout.widthOf(col[0], defaultColWidth(col[0], col[1])), 0) }}>
          <thead>
            <tr>
              {USER_COLS.map((col) => (
                <ResizableTh key={col[0]} label={col[1]} width={layout.widthOf(col[0], defaultColWidth(col[0], col[1]))} onResize={(px) => layout.setWidth(col[0], px)} />
              ))}
            </tr>
          </thead>
          <tbody>
            {items.map((user) => (
              <tr key={user.name}>
                <td>{user.name}{user.name === me.user ? ' (you)' : ''}</td>
                <td>
                  {user.name === me.user ? user.role : (
                    <select
                      aria-label={'Role ' + user.name}
                      value={user.role}
                      onChange={(event) => setDialog({ kind: 'role', user, role: event.target.value })}
                    >
                      {['viewer', 'operator', 'admin'].map((role) => <option key={role} value={role}>{role}</option>)}
                    </select>
                  )}
                </td>
                <td><Pill value={user.disabled ? 'disabled' : 'active'} /></td>
                <td>{fmt(user.created)}</td>
                <td>
                  <button type="button" className="ghost" onClick={() => setDialog({ kind: 'detail', user })}>Details</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="note">{items.length} user</p>
      {adding ? (
        <AddUser
          onClose={() => setAdding(false)}
          onDone={() => { setAdding(false); showOk('User added'); reload() }}
        />
      ) : null}
      {dialog ? (
        <UserDialog
          dialog={dialog}
          onClose={() => setDialog(null)}
          onKind={(kind) => setDialog({ ...dialog, kind })}
          onDone={(message) => { setDialog(null); if (message) showOk(message); reload() }}
        />
      ) : null}
    </div>
  )
}

function AddUser({ onClose, onDone }) {
  const { client, showError } = useDash()
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [role, setRole] = useState('viewer')
  const [current, setCurrent] = useState('')
  const [busy, setBusy] = useState(false)

  function submit(event) {
    event.preventDefault()
    setBusy(true)
    client.post('users', { username: username.trim(), password, role, current })
      .then(onDone)
      .catch((error) => showError(error.message))
      .finally(() => setBusy(false))
  }

  return (
    <Modal title="Add user" onClose={onClose} busy={busy}>
      <form className="stack" onSubmit={submit}>
        <Field label="Username (3-32: a-z 0-9 . _ -)">
          <input value={username} maxLength={32} autoComplete="off" onChange={(event) => setUsername(event.target.value)} required />
        </Field>
        <Field label="New password (min 12)">
          <input type="password" value={password} maxLength={256} autoComplete="new-password" onChange={(event) => setPassword(event.target.value)} required />
        </Field>
        <Field label="Role">
          <select value={role} onChange={(event) => setRole(event.target.value)}>
            {['viewer', 'operator', 'admin'].map((item) => <option key={item} value={item}>{item}</option>)}
          </select>
        </Field>
        <Field label="Your password">
          <input type="password" value={current} maxLength={256} autoComplete="current-password" onChange={(event) => setCurrent(event.target.value)} required />
        </Field>
        {busy ? <Pending label="Saving user…" /> : null}
        <div className="actions">
          <button type="button" className="ghost" onClick={onClose} disabled={busy}>Cancel</button>
          <button type="submit" className="primary" disabled={busy}>{busy ? 'Saving…' : 'Add'}</button>
        </div>
      </form>
    </Modal>
  )
}

function UserDialog({ dialog, onClose, onDone, onKind }) {
  const { client, me, showError } = useDash()
  const [current, setCurrent] = useState('')
  const [password, setPassword] = useState('')
  const [role, setRole] = useState(dialog.role || dialog.user.role)
  const [busy, setBusy] = useState(false)
  const user = dialog.user

  function run(work) {
    setBusy(true)
    work().then(onDone).catch((error) => showError(error.message)).finally(() => setBusy(false))
  }

  let title = 'User'
  let body = null
  if (dialog.kind === 'detail') {
    title = user.name
    body = (
      <div className="stack">
        <FactList row={{ name: user.name, role: user.role, disabled: user.disabled ? 'yes' : 'no', created: user.created }} keys={['name', 'role', 'disabled', 'created']} />
        {user.name === me.user ? <HelpTip label="More information" text={<>Change your own password with the Change password button in the side menu.</>} /> : (
          <div className="actions">
            <button type="button" className="primary" onClick={() => onKind('password')}>Reset password</button>
            <button type="button" className="ghost" onClick={() => onKind('role')}>Change role</button>
            <button type="button" className="ghost" onClick={() => onKind('disabled')}>{user.disabled ? 'Enable' : 'Disable'}</button>
            <button type="button" className="danger" onClick={() => onKind('delete')}>Delete</button>
          </div>
        )}
      </div>
    )
  } else if (dialog.kind === 'role') {
    title = 'Change role ' + user.name
    body = (
      <form className="stack" onSubmit={(event) => {
        event.preventDefault()
        run(() => client.post('users/' + encodeURIComponent(user.name) + '/role', { role, current }).then(() => 'Role changed'))
      }}>
        <Field label="New role">
          <select value={role} onChange={(event) => setRole(event.target.value)}>
            {['viewer', 'operator', 'admin'].map((item) => <option key={item} value={item}>{item}</option>)}
          </select>
        </Field>
        <Field label="Your password">
          <input type="password" value={current} maxLength={256} autoComplete="current-password" onChange={(event) => setCurrent(event.target.value)} required />
        </Field>
        <div className="actions">
          <button type="button" className="ghost" onClick={onClose} disabled={busy}>Cancel</button>
          <button type="submit" className="primary" disabled={busy}>Save</button>
        </div>
      </form>
    )
  } else if (dialog.kind === 'password') {
    title = 'Reset password: ' + user.name
    body = (
      <form className="stack" onSubmit={(event) => {
        event.preventDefault()
        run(() => client.post('users/' + encodeURIComponent(user.name) + '/password', { password, current }).then(() => 'Password reset; the user\'s sessions were ended'))
      }}>
        <Field label="New password (min 12)">
          <input type="password" value={password} maxLength={256} autoComplete="new-password" onChange={(event) => setPassword(event.target.value)} required />
        </Field>
        <Field label="Your password">
          <input type="password" value={current} maxLength={256} autoComplete="current-password" onChange={(event) => setCurrent(event.target.value)} required />
        </Field>
        <div className="actions">
          <button type="button" className="ghost" onClick={onClose} disabled={busy}>Cancel</button>
          <button type="submit" className="primary" disabled={busy}>Save</button>
        </div>
      </form>
    )
  } else {
    const deleting = dialog.kind === 'delete'
    title = (deleting ? 'Delete ' : user.disabled ? 'Enable ' : 'Disable ') + user.name + '?'
    body = (
      <form className="stack" onSubmit={(event) => {
        event.preventDefault()
        const path = 'users/' + encodeURIComponent(user.name)
        run(() => (deleting
          ? client.del(path, { current }).then(() => 'User deleted')
          : client.post(path + '/disabled', { disabled: !user.disabled, current }).then(() => (user.disabled ? 'User enabled.' : 'User disabled.'))))
      }}>
        {deleting ? <p className="note">This user will be deleted and can no longer sign in.</p> : null}
        <Field label="Your password">
          <input type="password" value={current} maxLength={256} autoComplete="current-password" onChange={(event) => setCurrent(event.target.value)} required />
        </Field>
        <div className="actions">
          <button type="button" className="ghost" onClick={onClose} disabled={busy}>Cancel</button>
          <button type="submit" className={deleting ? 'danger' : 'primary'} disabled={busy}>
            {busy ? 'Working…' : deleting ? 'Yes, delete' : user.disabled ? 'Enable' : 'Disable'}
          </button>
        </div>
      </form>
    )
  }

  return (
    <Modal title={title} onClose={onClose} busy={busy}>
      {body}
      {busy ? <Pending label="Processing…" /> : null}
    </Modal>
  )
}


