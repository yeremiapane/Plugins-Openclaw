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
      showOk('Password diubah; sesi lain diakhiri.')
      closeModal()
    }).catch((error) => showError(error.message)).finally(() => setBusy(false))
  }

  return (
    <Modal title="Ubah password saya" onClose={closeModal} busy={busy}>
      <form className="stack" onSubmit={submit}>
        <Field label="Password saat ini">
          <input type="password" value={current} maxLength={256} autoComplete="current-password" onChange={(event) => setCurrent(event.target.value)} required />
        </Field>
        <Field label="Password baru (min 12)">
          <input type="password" value={password} maxLength={256} autoComplete="new-password" onChange={(event) => setPassword(event.target.value)} required />
        </Field>
        {busy ? <Pending label="Menyimpan password…" /> : null}
        <div className="actions">
          <button type="button" className="ghost" onClick={closeModal} disabled={busy}>Batal</button>
          <button type="submit" className="primary" disabled={busy}>Simpan</button>
        </div>
      </form>
    </Modal>
  )
}
