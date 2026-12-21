import assert from 'node:assert/strict'
import test from 'node:test'
import { packTar, packable, entriesFromFolder } from './tarpack.js'

const blobOf = (text) => new Blob([text])

async function bytes(blob) {
  return new Uint8Array(await blob.arrayBuffer())
}

const str = (b, off, len) => new TextDecoder().decode(b.subarray(off, off + len)).replace(/\0.*$/s, '')

test('a packed file has a valid ustar header, its data, and the end marker', async () => {
  const b = await bytes(packTar([{ path: 'skill/SKILL.md', file: blobOf('hello') }]))
  assert.equal(b.length, 512 + 512 + 1024)
  assert.equal(str(b, 0, 100), 'skill/SKILL.md')
  assert.equal(str(b, 257, 5), 'ustar')
  assert.equal(parseInt(str(b, 124, 11), 8), 5)
  assert.equal(str(b, 512, 5), 'hello')
  // the checksum is the sum of the header with the checksum field read as spaces
  const h = b.slice(0, 512)
  const want = parseInt(str(h, 148, 6), 8)
  h.fill(0x20, 148, 156)
  assert.equal(h.reduce((a, x) => a + x, 0), want)
  assert.ok(b.subarray(1024).every((x) => x === 0))
})

test('a long path travels in a PAX record that counts itself correctly', async () => {
  const path = 'a/' + 'd'.repeat(150) + '/SKILL.md'
  const b = await bytes(packTar([{ path, file: blobOf('x') }]))
  assert.equal(String.fromCharCode(b[156]), 'x')
  const size = parseInt(str(b, 124, 11), 8)
  const rec = new TextDecoder().decode(b.subarray(512, 512 + size))
  assert.equal(rec.length, size)
  const [len, rest] = [rec.split(' ')[0], rec.slice(rec.indexOf(' ') + 1)]
  assert.equal(Number(len), size)
  assert.equal(rest, 'path=' + path + '\n')
  assert.equal(String.fromCharCode(b[1024 + 156]), '0')
})

test('a script gets an executable mode and a note does not', async () => {
  const b = await bytes(packTar([{ path: 's/run.sh', file: blobOf('#!/bin/sh') }, { path: 's/a.md', file: blobOf('a') }]))
  assert.equal(parseInt(str(b, 100, 7), 8), 0o755)
  assert.equal(parseInt(str(b, 1024 + 100, 7), 8), 0o644)
})

test('junk folders are left out of a picked folder', () => {
  assert.equal(packable('s/SKILL.md'), true)
  assert.equal(packable('s/.git/config'), false)
  assert.equal(packable('s/node_modules/x/index.js'), false)
  assert.equal(packable('s//a'), false)
  const files = [
    { name: 'SKILL.md', size: 3, webkitRelativePath: 'pack\\a\\SKILL.md' },
    { name: 'config', size: 9, webkitRelativePath: 'pack/.git/config' },
  ]
  const r = entriesFromFolder(files)
  assert.deepEqual(r.entries.map((e) => e.path), ['pack/a/SKILL.md'])
  assert.equal(r.skipped, 1)
  assert.equal(r.bytes, 3)
})
