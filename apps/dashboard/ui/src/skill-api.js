import { useCallback } from 'react'
import { useDash } from './ui.jsx'

export const SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/
export const STATUS_ID = { pending: 'waiting', claimed: 'processing', done: 'done', failed: 'failed', expired: 'expired' }

// Wait for one queued command. Several installs can be queued first, then watched,
// so the target machine claims them together instead of once per round trip.
export async function watchSkillCommand(client, queued, { onStage, timeoutMs = 60000, ownerLevel = false } = {}) {
  onStage?.('pending')
  const final = (c) => c && (c.status === 'done' || c.status === 'failed' || c.status === 'expired')
  const limit = Date.now() + timeoutMs
  const once = () => new Promise((resolve) => {
    if (typeof EventSource === 'undefined') { resolve(null); return }
    const es = new EventSource('/api/hub/skills/' + encodeURIComponent(queued.id) + '/events')
    const stop = (v) => { clearTimeout(timer); es.close(); resolve(v) }
    const timer = setTimeout(() => stop(undefined), Math.max(0, limit - Date.now()))
    es.addEventListener('status', (ev) => {
      let c
      try { c = JSON.parse(ev.data) } catch { return }
      if (c.status === 'claimed') onStage?.('claimed')
      if (final(c)) stop(c)
    })
    es.addEventListener('timeout', () => stop(undefined))
    es.onerror = () => stop(null)
  })
  let pushed
  do { pushed = await once() } while (pushed === undefined && Date.now() < limit)
  if (pushed) return pushed
  if (pushed === null) {
    let tries = 0
    while (Date.now() < limit) {
      await new Promise((r) => setTimeout(r, tries++ < 12 ? 500 : 1500))
      const body = await client.api('hub/skill-commands')
      const c = (body.commands || []).find((x) => x.id === queued.id)
      if (c && c.status === 'claimed') onStage?.('claimed')
      if (final(c)) return c
    }
  }
  if (ownerLevel) {
    throw new Error('Nothing answered for this agent card. It is not tied to a peer, so only the owner service or "superlink-inventory --watch" can serve it, and neither is running. If the same agent is also listed under a peer, open that one instead.')
  }
  throw new Error('The target machine has not answered. Make sure skill management is enabled there.')
}

export function useSkillApi(agentId, peerId) {
  const { client } = useDash()
  return useCallback(async (op, skill, content, { wait = true, onStage, timeoutMs = 60000 } = {}) => {
    onStage?.('send')
    const queued = await client.post('hub/skills', { peerId: peerId || '', agentId, op, skill, content: content || '' })
    if (!wait) return queued
    return watchSkillCommand(client, queued, { onStage, timeoutMs, ownerLevel: !peerId })
  }, [client, agentId, peerId])
}
