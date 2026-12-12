import { useEffect, useState } from 'react'
import { fmt } from './api.js'
import { Field, LoadGate, Modal, Pending, Pill, Skeleton, useDash } from './ui.jsx'
import { FactList, ResizableTh, defaultColWidth, useColumnWidths } from './widgets.jsx'

const USER_COLS = [
  ['name', 'User'],
  ['role', 'Role'],
  ['status', 'Status'],
  ['created', 'Dibuat'],
  ['__action', 'Aksi'],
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
    return <p className="note">Manajemen user belum aktif: set DASH_USERS_FILE pada dashboard.</p>
  }
  if (!items && error) return <LoadGate error={error} onRetry={() => { setError(''); setAttempt((n) => n + 1) }} rows={5} label="Memuat user…" />
  if (!items) return <Skeleton rows={5} label="Memuat user…" />

  return (
    <div className="stack">
      <div className="actions">
        <button type="button" className="primary" onClick={() => setAdding(true)}>Tambah user</button>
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
                <td>{user.name}{user.name === me.user ? ' (Anda)' : ''}</td>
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
                  <button type="button" className="ghost" onClick={() => setDialog({ kind: 'detail', user })}>Detail</button>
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
          onDone={() => { setAdding(false); showOk('User ditambahkan'); reload() }}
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
    <Modal title="Tambah user" onClose={onClose} busy={busy}>
      <form className="stack" onSubmit={submit}>
        <Field label="Username (3-32: a-z 0-9 . _ -)">
          <input value={username} maxLength={32} autoComplete="off" onChange={(event) => setUsername(event.target.value)} required />
        </Field>
        <Field label="Password baru (min 12)">
          <input type="password" value={password} maxLength={256} autoComplete="new-password" onChange={(event) => setPassword(event.target.value)} required />
        </Field>
        <Field label="Role">
          <select value={role} onChange={(event) => setRole(event.target.value)}>
            {['viewer', 'operator', 'admin'].map((item) => <option key={item} value={item}>{item}</option>)}
          </select>
        </Field>
        <Field label="Password Anda">
          <input type="password" value={current} maxLength={256} autoComplete="current-password" onChange={(event) => setCurrent(event.target.value)} required />
        </Field>
        {busy ? <Pending label="Menyimpan user…" /> : null}
        <div className="actions">
          <button type="button" className="ghost" onClick={onClose} disabled={busy}>Batal</button>
          <button type="submit" className="primary" disabled={busy}>{busy ? 'Menyimpan…' : 'Tambah'}</button>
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
        <FactList row={{ name: user.name, role: user.role, disabled: user.disabled ? 'ya' : 'tidak', created: user.created }} keys={['name', 'role', 'disabled', 'created']} />
        {user.name === me.user ? <p className="note">Password Anda diubah lewat tombol Ubah password di menu samping.</p> : (
          <div className="actions">
            <button type="button" className="primary" onClick={() => onKind('password')}>Reset password</button>
            <button type="button" className="ghost" onClick={() => onKind('role')}>Ubah peran</button>
            <button type="button" className="ghost" onClick={() => {
              client.post('users/' + encodeURIComponent(user.name) + '/disabled', { disabled: !user.disabled })
                .then(() => onDone(user.disabled ? 'Pengguna diaktifkan.' : 'Pengguna dinonaktifkan.'))
                .catch((error) => showError(error.message))
            }}>{user.disabled ? 'Aktifkan' : 'Nonaktifkan'}</button>
            <button type="button" className="danger" onClick={() => onKind('delete')}>Hapus</button>
          </div>
        )}
      </div>
    )
  } else if (dialog.kind === 'role') {
    title = 'Ubah role ' + user.name
    body = (
      <form className="stack" onSubmit={(event) => {
        event.preventDefault()
        run(() => client.post('users/' + encodeURIComponent(user.name) + '/role', { role, current }).then(() => 'Peran diubah'))
      }}>
        <Field label="Peran baru">
          <select value={role} onChange={(event) => setRole(event.target.value)}>
            {['viewer', 'operator', 'admin'].map((item) => <option key={item} value={item}>{item}</option>)}
          </select>
        </Field>
        <Field label="Password Anda">
          <input type="password" value={current} maxLength={256} autoComplete="current-password" onChange={(event) => setCurrent(event.target.value)} required />
        </Field>
        <div className="actions">
          <button type="button" className="ghost" onClick={onClose} disabled={busy}>Batal</button>
          <button type="submit" className="primary" disabled={busy}>Simpan</button>
        </div>
      </form>
    )
  } else if (dialog.kind === 'password') {
    title = 'Reset password: ' + user.name
    body = (
      <form className="stack" onSubmit={(event) => {
        event.preventDefault()
        run(() => client.post('users/' + encodeURIComponent(user.name) + '/password', { password, current }).then(() => 'Password direset; sesi user diakhiri'))
      }}>
        <Field label="Password baru (min 12)">
          <input type="password" value={password} maxLength={256} autoComplete="new-password" onChange={(event) => setPassword(event.target.value)} required />
        </Field>
        <Field label="Password Anda">
          <input type="password" value={current} maxLength={256} autoComplete="current-password" onChange={(event) => setCurrent(event.target.value)} required />
        </Field>
        <div className="actions">
          <button type="button" className="ghost" onClick={onClose} disabled={busy}>Batal</button>
          <button type="submit" className="primary" disabled={busy}>Simpan</button>
        </div>
      </form>
    )
  } else {
    title = 'Hapus ' + user.name + '?'
    body = (
      <div className="stack">
        <p className="note">User ini akan dihapus dan tidak bisa masuk lagi.</p>
        <div className="actions">
          <button type="button" className="ghost" onClick={onClose} disabled={busy}>Batal</button>
          <button type="button" className="danger" disabled={busy} onClick={() => run(() => client.del('users/' + encodeURIComponent(user.name)).then(() => 'User dihapus'))}>
            {busy ? 'Menghapus…' : 'Ya, hapus'}
          </button>
        </div>
      </div>
    )
  }

  return (
    <Modal title={title} onClose={onClose} busy={busy}>
      {body}
      {busy ? <Pending label="Memproses…" /> : null}
    </Modal>
  )
}


