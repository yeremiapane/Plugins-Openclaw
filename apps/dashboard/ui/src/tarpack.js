// Packs a picked folder into one plain tar, in the browser, so a whole folder can be uploaded
// as a single request (the browser only hands over files, not folders). No dependencies.
// The server checks, normalises and compresses it again; this only has to be a valid tar.

const enc = new TextEncoder()
const BLOCK = 512
export const MAX_PACK_BYTES = 64 * 1024 * 1024
const SKIP = new Set(['.git', 'node_modules', '__MACOSX', '.DS_Store', 'Thumbs.db'])

// Which of the picked files are worth sending: nothing inside .git, node_modules and the like.
export function packable(path) {
  return path.split('/').every((seg) => seg !== '' && !SKIP.has(seg))
}

function put(buf, off, text, len) {
  const b = enc.encode(text)
  buf.set(b.subarray(0, len), off)
}

function octal(buf, off, len, n) {
  put(buf, off, n.toString(8).padStart(len - 1, '0'), len - 1)
}

function header(name, size, type, mode) {
  const h = new Uint8Array(BLOCK)
  put(h, 0, name, 100) // a longer name is carried by the PAX record before this header
  octal(h, 100, 8, mode)
  octal(h, 108, 8, 0)
  octal(h, 116, 8, 0)
  octal(h, 124, 12, size)
  octal(h, 136, 12, 0)
  h.fill(0x20, 148, 156) // the checksum is counted as if this field held spaces
  h[156] = type.charCodeAt(0)
  put(h, 257, 'ustar', 5)
  put(h, 263, '00', 2)
  let sum = 0
  for (let i = 0; i < BLOCK; i++) sum += h[i]
  put(h, 148, sum.toString(8).padStart(6, '0'), 6)
  h[154] = 0
  h[155] = 0x20
  return h
}

function pad(n) {
  const r = n % BLOCK
  return r === 0 ? new Uint8Array(0) : new Uint8Array(BLOCK - r)
}

// One PAX record is "<len> path=<name>\n" where len counts the whole record, digits included.
function paxPath(name) {
  const body = ' path=' + name + '\n'
  let len = enc.encode(body).length + 1
  while (enc.encode(String(len) + body).length !== len) len++
  return enc.encode(String(len) + body)
}

// entries: [{ path: 'a/b.md', file: File|Blob }] -> Blob (a tar)
export function packTar(entries) {
  const parts = []
  for (const { path, file } of entries) {
    if (enc.encode(path).length > 100) {
      const rec = paxPath(path)
      parts.push(header('PaxHeader', rec.length, 'x', 0o644), rec, pad(rec.length))
    }
    const exec = /\.(sh|py|js|mjs|rb|pl)$/i.test(path)
    parts.push(header(path, file.size, '0', exec ? 0o755 : 0o644), file, pad(file.size))
  }
  parts.push(new Uint8Array(BLOCK * 2))
  return new Blob(parts, { type: 'application/x-tar' })
}

// Files from <input webkitdirectory> -> the entries packTar wants, plus what was left out.
export function entriesFromFolder(fileList) {
  const entries = []
  let skipped = 0
  let bytes = 0
  for (const f of Array.from(fileList)) {
    const path = (f.webkitRelativePath || f.name).replace(/\\/g, '/')
    if (!packable(path)) { skipped++; continue }
    bytes += f.size
    entries.push({ path, file: f })
  }
  return { entries, skipped, bytes }
}
