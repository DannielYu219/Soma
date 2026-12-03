// Shared wire format. A null value is a durable tombstone.
export type RecordValue = Record<string, unknown> | string
export type RecordChange = { key: string; value: RecordValue | null; version: number }
export type PullPage = { workspace: string; changes: RecordChange[]; more: boolean }

export function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

export function safeEndpoint(value: string): string {
  if (!value) return ''
  try {
    const url = new URL(value)
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash ? value : ''
  } catch { return '' }
}

// Profiles use an allowlist: API keys, model caches and provider headers stay on device.
export function safeProfile(value: unknown) {
  const profile = object(value)
  const settings = object(profile.settings)
  const search = object(settings.search)
  return {
    id: typeof profile.id === 'string' ? profile.id : '',
    name: typeof profile.name === 'string' ? profile.name : '',
    settings: {
      provider: typeof settings.provider === 'string' ? settings.provider : '',
      baseUrl: typeof settings.baseUrl === 'string' ? safeEndpoint(settings.baseUrl) : '',
      model: typeof settings.model === 'string' ? settings.model : '',
      ...(['auto', 'low', 'medium', 'high'].includes(String(settings.reasoningEffort)) ? { reasoningEffort: settings.reasoningEffort } : {}),
      search: { enabled: search.enabled !== false, model: typeof search.model === 'string' ? search.model : '' },
    },
  }
}

export function validKey(key: string): boolean {
  return /^(conversation|project|profile):[A-Za-z0-9_-]{1,100}$/.test(key) || key === 'setting:theme' || key === 'setting:active-profile'
}

// Defense in depth for credentials accidentally embedded in a conversation/project.
// User-authored prose is preserved; structured authentication fields are never synced.
function withoutCredentials(value: unknown, depth = 0): unknown {
  if (depth > 100) throw new Error('同步记录嵌套过深。')
  if (Array.isArray(value)) return value.map(item => withoutCredentials(item, depth + 1))
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(Object.entries(value).filter(([key]) => {
    const name = key.replace(/[-_]/g, '').toLowerCase()
    return !['apikey', 'xapikey', 'apitoken', 'apisecret', 'authorization', 'proxyauthorization', 'accesstoken', 'refreshtoken', 'token', 'password', 'secret', 'secretkey', 'privatekey', 'clientsecret', 'credentials', 'cookie', 'setcookie', 'headers', 'requestheaders'].includes(name)
  }).map(([key, field]) => [key, typeof field === 'string' && ['baseurl', 'endpoint'].includes(key.replace(/[-_]/g, '').toLowerCase()) ? safeEndpoint(field) : withoutCredentials(field, depth + 1)]))
}

export function safeRecord(key: string, value: unknown): RecordValue | null {
  if (!validKey(key)) throw new Error('同步记录键无效。')
  if (value === null) return null
  if (key === 'setting:theme') {
    if (value !== 'system' && value !== 'light' && value !== 'dark') throw new Error('同步主题无效。')
    return value
  }
  if (key === 'setting:active-profile') {
    if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{0,100}$/.test(value)) throw new Error('同步服务选择无效。')
    return value
  }
  const record = object(value)
  if (record.id !== key.split(':')[1]) throw new Error('同步记录标识无效。')
  if (key.startsWith('profile:')) return safeProfile(record)
  if (key.startsWith('conversation:')) {
    const { pendingRun, pendingCreator: _pendingCreator, ...snapshot } = record
    if (pendingRun && Array.isArray(snapshot.messages)) {
      snapshot.messages = snapshot.messages.filter(message => object(message).id !== object(pendingRun).assistantId)
    }
    return withoutCredentials(snapshot) as Record<string, unknown>
  }
  return withoutCredentials(record) as Record<string, unknown>
}

export function recordChange(value: unknown): RecordChange {
  const change = object(value)
  if (typeof change.key !== 'string' || !Number.isSafeInteger(change.version) || Number(change.version) < 0 || !Object.hasOwn(change, 'value')) throw new Error('同步数据格式无效。')
  return { key: change.key, version: Number(change.version), value: safeRecord(change.key, change.value) }
}
