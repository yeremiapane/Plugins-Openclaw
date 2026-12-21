import { useState } from 'react'
import { Modal, useDash } from './ui.jsx'
import { HelpTip } from './widgets'
import { MAX_PACK_BYTES, entriesFromFolder, packTar } from './tarpack.js'
import { SKILL_NAME, STATUS_ID, useSkillApi, watchSkillCommand } from './skill-api.js'
import { FailedLoad, SkillProgress } from './skill-progress.jsx'

const SCAN_STEPS = [['send', 'Sending the command to the Hub'], ['pending', 'Waiting for the target machine'], ['claimed', 'Downloading and scanning the source'], ['done', 'Preparing the list']]
const INSTALL_STEPS = [['send', 'Sending the command to the Hub'], ['pending', 'Waiting for the target machine'], ['claimed', 'Installing on the target machine'], ['done', 'Done']]

// Guess a skill folder name from a title or path.
function slug(x) {
  return String(x || '').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64)
}

function nameFromSource(src) {
  const parts = src.replace(/^npm:/, '').split(/[/?#]/).filter(Boolean)
  let last = parts[parts.length - 1] || ''
  if (/^skill\.md$/i.test(last) || /^(tree|blob|main|master|HEAD)$/i.test(last)) last = parts[parts.length - 2] || last
  return slug(last.replace(/\.(tgz|tar\.gz|md|git)$/i, '').replace(/@.*$/, ''))
}

function fmtBytes(n) {
  if (n < 1024) return n + ' B'
  if (n < 1048576) return (n / 1024).toFixed(1) + ' KB'
  return (n / 1048576).toFixed(1) + ' MB'
}

// Pasang dari URL: (1) sumber, (2) pilih skill yang ada di dalamnya, (3) pasang satu per satu.
export function InstallView({ agentId, peerId, runtime, installed, onBack, onInstalled }) {
  const { client } = useDash()
  const call = useSkillApi(agentId, peerId)
  const [step, setStep] = useState('source') // source | scanning | pick | installing | result
  const [source, setSource] = useState('')
  const [stage, setStage] = useState('send')
  const [found, setFound] = useState(null) // { skills, total, bytes, links }
  const [picked, setPicked] = useState({}) // path -> { on, name }
  const [filter, setFilter] = useState('')
  const [aware, setAware] = useState(false)
  const [results, setResults] = useState([]) // { path, name, state, message }
  const [scanError, setScanError] = useState('')
  const [mode, setMode] = useState('link') // link | upload
  const [upload, setUpload] = useState(null) // { label, state: 'sending' | 'ready', info }
  const src = source.trim().replace(/#.*$/, '')
  const srcOk = /^(https?:\/\/|npm:)\S{3,}$/.test(src) && src.length <= 1900

  // Send one file (zip, tgz, tar) or a packed folder to the Hub; the machine then fetches it from there.
  async function sendPackage(blob, label) {
    setScanError(''); setUpload({ label, state: 'sending' })
    try {
      const r = await client.postRaw('hub/skill-packages', blob, 'application/octet-stream')
      setUpload({ label, state: 'ready', info: r })
      return r.source
    } catch (e) {
      setUpload(null)
      setScanError(e && e.message ? e.message : String(e))
      return ''
    }
  }
  async function pickFile(e) {
    const f = e.target.files && e.target.files[0]
    e.target.value = ''
    if (!f) return
    if (/\.rar$/i.test(f.name)) { setScanError('RAR files are not supported. Open it and save it again as .zip or .tgz.'); return }
    if (f.size > MAX_PACK_BYTES) { setScanError('This file is larger than ' + fmtBytes(MAX_PACK_BYTES) + '.'); return }
    const s = await sendPackage(f, f.name)
    if (s) { setSource(s); scan(s) }
  }
  async function pickFolder(e) {
    const { entries, skipped, bytes } = entriesFromFolder(e.target.files || [])
    e.target.value = ''
    if (entries.length === 0) { setScanError('The folder has no files to send.'); return }
    if (bytes > MAX_PACK_BYTES) { setScanError('This folder is larger than ' + fmtBytes(MAX_PACK_BYTES) + '.'); return }
    const name = entries[0].path.split('/')[0] || 'folder'
    const s = await sendPackage(packTar(entries), name + '/ (' + entries.length + ' files' + (skipped ? ', ' + skipped + ' skipped' : '') + ')')
    if (s) { setSource(s); scan(s) }
  }

  async function scan(override) {
    const target = typeof override === 'string' ? override : src
    setScanError('')
    setStep('scanning'); setStage('send')
    try {
      const c = await call('inspect', 'scan', target, { onStage: setStage, timeoutMs: 15 * 60000 })
      if (c.status !== 'done') { setScanError(c.message || STATUS_ID[c.status] || c.status); setStep('source'); return }
      const data = JSON.parse(c.content || '{}')
      const list = data.skills || []
      const only = list.length === 1
      const next = {}
      for (const sk of list) {
        const base = slug(sk.path ? sk.path.split('/').pop() : '') || slug(sk.name) || (target.startsWith('pkg:') ? 'skill' : nameFromSource(target))
        next[sk.path] = { on: only && !installed.has(base), name: base }
      }
      setFound(data); setPicked(next); setStep('pick')
    } catch (e) { setScanError(e && e.message ? e.message : String(e)); setStep('source') }
  }

  const skills = found ? found.skills : []
  const shown = skills.filter((sk) => !filter || (sk.name + ' ' + sk.path + ' ' + sk.description).toLowerCase().includes(filter.toLowerCase()))
  const chosen = skills.filter((sk) => picked[sk.path] && picked[sk.path].on)
  const names = chosen.map((sk) => picked[sk.path].name)
  const nameBad = (n) => !SKILL_NAME.test(n) || installed.has(n) || names.filter((x) => x === n).length > 1
  const canInstall = chosen.length > 0 && chosen.every((sk) => !nameBad(picked[sk.path].name)) && aware
  const totalBytes = chosen.reduce((a, sk) => a + sk.bytes, 0)
  const setOne = (path, patch) => setPicked((p) => ({ ...p, [path]: { ...p[path], ...patch } }))
  const setMany = (on) => setPicked((p) => {
    const n = { ...p }
    for (const sk of shown) if (!installed.has(n[sk.path].name)) n[sk.path] = { ...n[sk.path], on }
    return n
  })

  async function install() {
    const todo = chosen.map((sk) => ({ path: sk.path, name: picked[sk.path].name, state: 'wait', message: '' }))
    setResults(todo); setStep('installing'); setStage('send')
    const queued = []
    for (let i = 0; i < todo.length; i++) {
      const link = todo[i].path ? src + '#path=' + encodeURI(todo[i].path) : src
      try {
        queued.push(await call('install', todo[i].name, link, { wait: false }))
      } catch (e) {
        todo[i].state = 'fail'
        todo[i].message = e && e.message ? e.message : String(e)
        queued.push(null)
      }
    }
    setResults([...todo])
    let okCount = 0
    for (let i = 0; i < todo.length; i++) {
      if (!queued[i]) continue
      todo[i].state = 'run'
      setResults([...todo])
      try {
        const c = await watchSkillCommand(client, queued[i], { onStage: setStage, timeoutMs: 15 * 60000 })
        todo[i].state = c.status === 'done' ? 'ok' : 'fail'
        todo[i].message = c.message || STATUS_ID[c.status] || ''
        if (c.status === 'done') okCount++
      } catch (e) { todo[i].state = 'fail'; todo[i].message = e.message }
      setResults([...todo])
    }
    setStep('result')
    if (okCount > 0) onInstalled()
  }

  if (step === 'scanning') {
    return (
      <Modal title="Scanning the source" onClose={() => {}} busy wide>
        <div className="stack">
          <p className="note">{runtime ? runtime + ' · ' : ''}<code>{src}</code></p>
          <SkillProgress stage={stage} steps={SCAN_STEPS} />
        </div>
      </Modal>
    )
  }
  if (step === 'installing' || step === 'result') {
    const done = step === 'result'
    return (
      <Modal title={done ? 'Installation result' : 'Installing skills…'} onClose={done ? onBack : () => {}} busy={!done} wide>
        <div className="stack">
          {done ? null : <SkillProgress stage={stage} steps={INSTALL_STEPS} />}
          <ul className="list install-results">
            {results.map((r) => (
              <li key={r.path || r.name} className={'row res-' + r.state}>
                <span className="res-icon" aria-hidden="true">{r.state === 'ok' ? '✓' : r.state === 'fail' ? '✕' : r.state === 'run' ? '…' : '·'}</span>
                <span><strong>{r.name}</strong>{r.path ? <small> {r.path}</small> : null}
                  <small> {r.state === 'wait' ? 'waiting' : r.state === 'run' ? 'downloading and installing…' : r.message}</small></span>
              </li>
            ))}
          </ul>
          {done ? <div className="actions"><button type="button" className="primary" onClick={onBack}>Done</button></div> : <p className="note">Do not close this window until it finishes.</p>}
        </div>
      </Modal>
    )
  }
  if (step === 'pick') {
    // Group by the first folder when the source has several; one flat list otherwise.
    const top = (sk) => (sk.path.includes('/') ? sk.path.split('/')[0] : '')
    const groups = []
    for (const sk of shown) {
      const g = top(sk)
      let grp = groups.find((x) => x.name === g)
      if (!grp) { grp = { name: g, items: [] }; groups.push(grp) }
      grp.items.push(sk)
    }
    const grouped = groups.length > 1 || (groups.length === 1 && groups[0].name !== '')
    const free = (sk) => !installed.has(picked[sk.path].name)
    const toggleGroup = (items, on) => setPicked((p) => {
      const n = { ...p }
      for (const sk of items) if (!installed.has(n[sk.path].name)) n[sk.path] = { ...n[sk.path], on }
      return n
    })
    const row = (sk) => {
      const p = picked[sk.path]
      const have = installed.has(p.name)
      const bad = p.on && nameBad(p.name)
      return (
        <li key={sk.path || '.'} className={'pk-row' + (p.on ? ' on' : '') + (have ? ' have' : '')}>
          <input type="checkbox" className="pk-check" checked={p.on} disabled={have} aria-label={'Select ' + sk.name}
            onChange={(e) => setOne(sk.path, { on: e.target.checked })} />
          <div className="pk-body" onClick={() => !have && setOne(sk.path, { on: !p.on })}>
            <div className="pk-title">
              <strong>{sk.name}</strong>
              {have ? <span className="badge">Already installed</span> : null}
            </div>
            <p className="pk-desc">{sk.description || 'No description'}</p>
            <div className="pk-meta">
              <span>{sk.files} berkas</span><span>{fmtBytes(sk.bytes)}</span>
              {sk.path ? <span title={sk.path}>{sk.path}</span> : null}
            </div>
          </div>
          {p.on && !have ? (
            <div className="pk-dest">
              <label>
                <span>Save as</span>
                <input value={p.name} aria-invalid={bad} spellCheck={false} autoCapitalize="none" autoCorrect="off" autoComplete="off"
                  onChange={(e) => setOne(sk.path, { name: e.target.value })} />
              </label>
              {bad
                ? <small className="bad">{!SKILL_NAME.test(p.name) ? 'Lowercase letters, digits, hyphens' : have ? 'Already installed' : 'Duplicate name'}</small>
                : <small>Lowercase letters, digits and hyphens.</small>}
            </div>
          ) : null}
        </li>
      )
    }
    return (
      <Modal title="Choose the skills to install" onClose={onBack} wide>
        <div className="pk">
          <p className="note">{runtime ? runtime + ' · ' : ''}<strong>{found.total}</strong> skills found in <code>{src}</code> · download {fmtBytes(found.bytes)}{found.total > skills.length ? ' · ' + skills.length + ' first shown' : ''}</p>
          <div className="pk-bar">
            <input type="search" value={filter} aria-label="Search skills" placeholder={'Search in ' + skills.length + ' skills…'} onChange={(e) => setFilter(e.target.value)} />
            <button type="button" className="ghost small" onClick={() => setMany(true)}>Select all{filter ? ' results' : ''}</button>
            <button type="button" className="ghost small" onClick={() => setMany(false)}>Clear</button>
          </div>
          <div className="pk-scroll">
            {groups.map((g) => (
              <section key={g.name || '.'} className="pk-group">
                {grouped ? (
                  <header className="pk-ghead">
                    <strong>{g.name || 'Other'}</strong>
                    <span className="badge">{g.items.filter((sk) => picked[sk.path].on).length}/{g.items.length}</span>
                    <span className="spacer" />
                    <button type="button" className="link small" onClick={() => toggleGroup(g.items, true)}>All</button>
                    <button type="button" className="link small" onClick={() => toggleGroup(g.items, false)}>None</button>
                  </header>
                ) : null}
                <ul className="pk-list">{g.items.map(row)}</ul>
              </section>
            ))}
            {shown.length === 0 ? <p className="note pk-empty">No skill matches “{filter}”.</p> : null}
          </div>
          <div className="callout warn" role="note">
            <strong>Read before installing</strong>
            <ul>
              <li>A skill is a set of instructions (sometimes with scripts) that an agent reads and runs. An untrusted source can steer the agent into doing something harmful.</li>
              <li>Only the chosen folders are copied. No install scripts are run, symlinks are skipped, and existing skills are not overwritten.</li>
            </ul>
            <label className="check"><input type="checkbox" checked={aware} onChange={(e) => setAware(e.target.checked)} /> I understand and trust this source</label>
          </div>
          <footer className="pk-foot">
            <span className="pk-sum"><strong>{chosen.length}</strong> selected · {fmtBytes(totalBytes)}</span>
            <span className="spacer" />
            <button type="button" className="ghost" onClick={() => setStep('source')}>Back</button>
            <button type="button" className="primary" disabled={!canInstall} onClick={install}
              title={chosen.length === 0 ? 'Choose at least one skill' : !aware ? 'Tick the statement above' : ''}>
              {chosen.length > 1 ? 'Install ' + chosen.length + ' skill' : 'Install skills'}
            </button>
          </footer>
        </div>
      </Modal>
    )
  }
  return (
    <Modal title="Install skills" onClose={onBack}>
      <div className="stack">
        <div className="seg" role="group" aria-label="Where the skills come from">
          <button type="button" aria-pressed={mode === 'link'} onClick={() => setMode('link')}>From a link</button>
          <button type="button" aria-pressed={mode === 'upload'} onClick={() => setMode('upload')}>Upload a folder or file</button>
        </div>
        {mode === 'link' ? (
          <>
            <HelpTip label="More information" text={<>{runtime ? runtime + ' · ' : ''}The target machine downloads the source itself and then lists the skills inside. You choose which ones to install.</>} />
            <label>Source
              <input value={source.startsWith('pkg:') ? '' : source} placeholder="https://github.com/owner/repo · npm:package-name · https://…/skill.tgz · https://…/SKILL.md" onChange={(e) => setSource(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter' && srcOk) scan() }} />
            </label>
            {scanError ? <FailedLoad onRetry={scan}>{scanError}</FailedLoad> : null}
            <ul className="note src-help">
              <li>GitHub repo (all skills inside) or folder: <code>…/tree/main/skills</code></li>
              <li>npm package: <code>npm:package-name@version</code></li>
              <li>Archive <code>.tgz</code> / <code>.tar.gz</code>, or a single file <code>SKILL.md</code></li>
            </ul>
            <div className="actions">
              <button type="button" className="ghost" onClick={onBack}>Cancel</button>
              <button type="button" className="primary" disabled={!srcOk} onClick={() => scan()}>Check source</button>
            </div>
          </>
        ) : (
          <>
            <HelpTip label="More information" text={<>{runtime ? runtime + ' · ' : ''}The files go to the Hub and are kept there for 30 minutes. The target machine fetches them from the Hub, lists the skills inside, and you choose which ones to install. A folder can hold many skills.</>} />
            {scanError ? <p className="note err" role="alert">{scanError}</p> : null}
            {upload && upload.state === 'sending' ? <p className="pending" role="status"><span className="spin" />Sending {upload.label}…</p> : null}
            <div className="actions up-pick">
              <label className={'btn ghost' + (upload ? ' disabled' : '')}>
                Choose a folder
                <input type="file" hidden webkitdirectory="" directory="" multiple disabled={!!upload} onChange={pickFolder} />
              </label>
              <label className={'btn ghost' + (upload ? ' disabled' : '')}>
                Choose a file (.zip, .tgz, .tar)
                <input type="file" hidden accept=".zip,.tgz,.gz,.tar,.rar" disabled={!!upload} onChange={pickFile} />
              </label>
            </div>
            <ul className="note src-help">
              <li>A folder, or one <code>.zip</code> / <code>.tgz</code> / <code>.tar</code>, up to {fmtBytes(MAX_PACK_BYTES)}.</li>
              <li><code>.rar</code> is not supported: save it again as <code>.zip</code> first.</li>
              <li>Shortcuts (symlinks) inside are dropped. <code>.git</code> and <code>node_modules</code> are left out.</li>
            </ul>
            <div className="actions">
              <button type="button" className="ghost" onClick={onBack}>Cancel</button>
            </div>
          </>
        )}
      </div>
    </Modal>
  )
}

