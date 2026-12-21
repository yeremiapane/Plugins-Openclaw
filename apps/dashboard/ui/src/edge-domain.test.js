import test from 'node:test'
import assert from 'node:assert/strict'
import { cleanDomain } from './edge-domain.js'

test('cleanDomain strips the scheme, path and trailing dot', () => {
  assert.equal(cleanDomain('https://Abc-1.ngrok-free.app/'), 'abc-1.ngrok-free.app')
  assert.equal(cleanDomain('  http://hub.example.com/path?x=1#y '), 'hub.example.com')
  assert.equal(cleanDomain('hub.example.com.'), 'hub.example.com')
})

test('cleanDomain leaves a bare name alone and keeps a port for the Hub to reject', () => {
  assert.equal(cleanDomain('hub.example.com'), 'hub.example.com')
  assert.equal(cleanDomain('hub.example.com:8443'), 'hub.example.com:8443')
  assert.equal(cleanDomain(''), '')
  assert.equal(cleanDomain(null), '')
})
