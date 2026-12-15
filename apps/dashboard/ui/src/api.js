export class ApiError extends Error {
  constructor(message, status) {
    super(message)
    this.name = 'ApiError'
    this.status = status
  }
}

export function createClient(onUnauthorized) {
  let csrf = ''

  async function parse(res, session) {
    let body = {}
    try {
      body = await res.json()
    } catch {
      body = {}
    }
    if (session && res.status === 401) {
      onUnauthorized()
      throw new ApiError('Your session has ended. Please sign in again.', 401)
    }
    if (!res.ok) {
      throw new ApiError(body.error || body.title || ('HTTP ' + res.status), res.status)
    }
    return body
  }

  function query(params) {
    const q = new URLSearchParams()
    Object.keys(params || {}).forEach((key) => {
      if (params[key]) q.set(key, params[key])
    })
    const text = q.toString()
    return text ? '?' + text : ''
  }

  return {
    setSession(body) {
      csrf = (body && body.csrf) || ''
    },
    clear() {
      csrf = ''
    },
    api(path, params) {
      return fetch('/api/' + path + query(params), {
        credentials: 'same-origin',
        headers: { Accept: 'application/json' },
      }).then((res) => parse(res, true))
    },
    post(path, body) {
      return fetch('/api/' + path, {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'X-CSRF-Token': csrf,
        },
        body: JSON.stringify(body),
      }).then((res) => parse(res, true))
    },
    del(path, body) {
      return fetch('/api/' + path, {
        method: 'DELETE',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-CSRF-Token': csrf },
        body: JSON.stringify(body || {}),
      }).then((res) => parse(res, true))
    },
    async login(username, password) {
      let res
      try {
        res = await fetch('/api/login', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ username, password }),
        })
      } catch {
        throw new ApiError('Could not reach the server.', 0)
      }
      let body = {}
      try {
        body = await res.json()
      } catch {
        body = {}
      }
      if (res.status === 429) throw new ApiError('Too many attempts. Try again later.', 429)
      if (!res.ok) throw new ApiError(res.status === 401 || res.status === 403 ? 'Wrong username or password.' : 'Login failed. Try again later.', res.status)
      csrf = body.csrf || ''
      return body
    },
    logout() {
      return fetch('/api/logout', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'X-CSRF-Token': csrf },
      })
    },
    async session() {
      let res
      try {
        res = await fetch('/api/session', { credentials: 'same-origin', headers: { Accept: 'application/json' } })
      } catch {
        return false // network error: not the same as a rejected session
      }
      if (!res.ok) return null
      const body = await res.json()
      csrf = body.csrf || ''
      return body
    },
  }
}

const RANK = { viewer: 1, operator: 2, admin: 3 }

export function can(role, min) {
  return (RANK[role] || 0) >= RANK[min]
}

export function fmt(value) {
  if (value === null || value === undefined || value === '') return ''
  if (typeof value === 'string' && /^\d{4}-\d\d-\d\dT/.test(value)) {
    const date = new Date(value)
    if (!Number.isNaN(date.getTime())) {
      return date.toLocaleString('en-US', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })
    }
  }
  if (typeof value === 'object') return JSON.stringify(value)
  return String(value)
}

export function tone(value) {
  const text = String(value)
  if (/revoked|failed|expired|closed|deny|reject|disabled|dead_letter/i.test(text)) return 'bad'
  if (/active|ok|allow|delivered|redeemed|acked/i.test(text)) return 'ok'
  return ''
}

const NUMBER_FIELD = /Bytes|Qps|Burst|Turns|Cap|Attempts|Connections|PerIp/

export function isNumberField(name) {
  return NUMBER_FIELD.test(name)
}
