import { useState } from 'react'
import { Field, Modal, Pending, useDash } from './ui.jsx'

export function OwnPassword() {
  const { client, showError, showOk, closeModal } = useDash()
  const [current, setCurrent] = useState('')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)

  function submit(event) {
    event.preventDefault()
    setBusy(true)
    client.post('me/password', { current, password }).then(() => {
      showOk('Password changed; other sessions were ended.')
      closeModal()
    }).catch((error) => showError(error.message)).finally(() => setBusy(false))
  }

  return (
    <Modal title="Change my password" onClose={closeModal} busy={busy}>
      <form className="stack" onSubmit={submit}>
        <Field label="Current password">
          <input type="password" value={current} maxLength={256} autoComplete="current-password" onChange={(event) => setCurrent(event.target.value)} required />
        </Field>
        <Field label="New password (min 12)">
          <input type="password" value={password} maxLength={256} autoComplete="new-password" onChange={(event) => setPassword(event.target.value)} required />
        </Field>
        {busy ? <Pending label="Saving password…" /> : null}
        <div className="actions">
          <button type="button" className="ghost" onClick={closeModal} disabled={busy}>Cancel</button>
          <button type="submit" className="primary" disabled={busy}>Save</button>
        </div>
      </form>
    </Modal>
  )
}
