import { createContext, useContext, useEffect, useRef, useState } from 'react'

export const DashContext = createContext(null)

export function useDash() {
  return useContext(DashContext)
}

export function Pill({ value }) {
  if (value === undefined || value === null || value === '') return null
  const kind = /revoked|failed|expired|closed|deny|reject|disabled|dead_letter/i.test(String(value))
    ? 'bad'
    : /active|ok|allow|delivered|redeemed|acked/i.test(String(value))
      ? 'ok'
      : ''
  return <span className={'pill ' + kind} title={String(value)}>{String(value)}</span>
}

export function Pending({ label }) {
  return (
    <p className="pending" role="status">
      <span className="spin" aria-hidden="true" />
      <span>{label}</span>
    </p>
  )
}

export function Skeleton({ rows = 6, cols = 4, label = 'Memuat data…' }) {
  return (
    <div className="skeleton" aria-busy="true" aria-live="polite">
      <p className="pending" role="status"><span className="spin" aria-hidden="true" /><span>{label}</span></p>
      {Array.from({ length: rows }, (_, row) => (
        <div className="skel-row" key={row}>
          {Array.from({ length: cols }, (_, col) => (
            <span className="skel" key={col} />
          ))}
        </div>
      ))}
    </div>
  )
}

// A fetch is either still running or it failed. An empty list is a third state,
// shown by the caller once loading is false and error is empty.
export function LoadGate({ loading, error, onRetry, rows = 6, cols = 4, label }) {
  if (error) {
    return (
      <div className="load-fail" role="alert">
        <p className="note err">Gagal memuat: {error}</p>
        {onRetry ? <button type="button" className="ghost" onClick={onRetry}>Muat ulang</button> : null}
      </div>
    )
  }
  if (loading) return <Skeleton rows={rows} cols={cols} label={label} />
  return null
}

const MIN_W = 320
const MIN_H = 200

function sizeKey(user, wide) {
  return 'sl.modal.' + (user || '_') + '.' + (wide ? 'wide' : 'base')
}

function readSize(key) {
  try {
    const v = JSON.parse(localStorage.getItem(key) || 'null')
    if (v && Number.isFinite(v.w) && Number.isFinite(v.h)) return v
  } catch (e) { /* unreadable: use the default size */ }
  return null
}

// Modal can be resized from its bottom-right corner. The size is remembered
// per dashboard user (and per modal kind) in this browser.
export function Modal({ title, children, onClose, busy, wide }) {
  const ref = useRef(null)
  const dash = useDash()
  const user = dash && dash.me ? dash.me.user : ''
  const key = sizeKey(user, wide)
  const [size, setSize] = useState(() => readSize(key))
  const applied = useRef(size)
  applied.current = size
  useEffect(() => {
    const node = ref.current
    const previous = document.activeElement
    const first = node && node.querySelector('input, select, textarea, button')
    if (first) first.focus()
    function onKey(event) {
      if (event.key === 'Escape' && !busy) onClose()
    }
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('keydown', onKey)
      if (previous && previous.focus) previous.focus()
    }
  }, [busy, onClose])
  useEffect(() => {
    const node = ref.current
    if (!node || typeof ResizeObserver === 'undefined') return undefined
    let timer = 0
    let first = true
    const observer = new ResizeObserver(() => {
      if (first) { first = false; return } // initial layout, not a user resize
      clearTimeout(timer)
      timer = setTimeout(() => {
        const w = Math.round(node.offsetWidth)
        const h = Math.round(node.offsetHeight)
        const cur = applied.current
        if (cur && Math.abs(cur.w - w) < 3 && Math.abs(cur.h - h) < 3) return
        const next = { w: Math.max(MIN_W, w), h: Math.max(MIN_H, h) }
        try { localStorage.setItem(key, JSON.stringify(next)) } catch (e) { /* storage full or blocked */ }
        setSize(next)
      }, 250)
    })
    observer.observe(node)
    return () => { clearTimeout(timer); observer.disconnect() }
  }, [key])
  function resetSize() {
    try { localStorage.removeItem(key) } catch (e) { /* ignore */ }
    setSize(null)
  }
  const style = size ? { width: Math.min(size.w, window.innerWidth - 24), height: Math.min(size.h, window.innerHeight - 24), maxHeight: '96vh' } : undefined
  return (
    <div
      className="backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) onClose()
      }}
    >
      <div className={wide ? 'modal wide' : 'modal'} style={style} role="dialog" aria-modal="true" aria-labelledby="modal-title" ref={ref}>
        <header className="modal-h">
          <h2 id="modal-title">{title}</h2>
          {size ? <button type="button" className="icon" onClick={resetSize} title="Kembalikan ukuran awal" aria-label="Kembalikan ukuran awal">↺</button> : null}
          <button type="button" className="icon" onClick={onClose} disabled={busy} aria-label="Tutup">
            ×
          </button>
        </header>
        <div className="modal-b">{children}</div>
      </div>
    </div>
  )
}

export function ErrorDialog({ message, onClose }) {
  const button = useRef(null)
  useEffect(() => {
    if (button.current) button.current.focus()
    function onKey(event) {
      if (event.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onClose])
  return (
    <div
      className="backdrop alert-layer"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div className="modal alert" role="alertdialog" aria-modal="true" aria-labelledby="err-title" aria-describedby="err-body">
        <header className="modal-h">
          <h2 id="err-title">Tidak dapat diselesaikan</h2>
          <button ref={button} type="button" className="icon" onClick={onClose} aria-label="Tutup">
            ×
          </button>
        </header>
        <p id="err-body" className="alert-msg">{message}</p>
      </div>
    </div>
  )
}

export function Toasts({ items, onClose }) {
  if (!items.length) return null
  return (
    <div className="toasts" aria-live="polite">
      {items.map((item) => (
        <div className="toast" key={item.id} role="status">
          <p>{item.message}</p>
          <button type="button" className="icon" aria-label="Tutup pemberitahuan" onClick={() => onClose(item.id)}>
            ×
          </button>
        </div>
      ))}
    </div>
  )
}

export function Field({ label, children }) {
  return (
    <label className="field">
      <span>{label}</span>
      {children}
    </label>
  )
}
