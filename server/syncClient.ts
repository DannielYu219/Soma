import { createHash, X509Certificate } from 'node:crypto'
import http from 'node:http'
import https from 'node:https'
import { object, recordChange, safeRecord, validKey } from '../sync/protocol.ts'
import { canonical } from '../sync/merge.ts'
import type { PullPage, RecordChange, RecordValue } from '../sync/protocol.ts'
import type { StateValues } from './state.ts'

export type SyncConnection = { url: string; token: string; certificate: string }
type Baseline = { version: number; hash: string | null }
export type SyncState = {
  connection: SyncConnection
  workspace: string
  cursor: number
  baseline: Record<string, Baseline>
  lastSync?: number
}
function hash(value: RecordValue | null): string | null {
  if (value === null) return null
  // The UI refreshes this timestamp on autosave; it alone is not a content edit.
  const content = typeof value === 'object' ? Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'updatedAt')) : value
  return createHash('sha256').update(canonical(content)).digest('hex')
}
const conversationKey = 'soma-conversations'
const projectKey = 'soma-projects'
const profileKey = 'soma-service-profiles'
const themeKey = 'soma-theme'
const legacyKey = 'soma-service-settings'
const profileSelection = 'setting:active-profile'
const list = (value: unknown): Record<string, unknown>[] => Array.isArray(value) ? value.map(object) : []

function legacyProfiles(values: StateValues): Record<string, unknown> {
  const envelope = object(values[profileKey])
  if (Array.isArray(envelope.profiles)) return envelope
  const legacy = object(values[legacyKey])
  if (legacy.model && legacy.apiKey) return { activeId: 'migrated-service', profiles: [{ id: 'migrated-service', name: '我的模型服务', settings: legacy }] }
  return {}
}

function readRecords(values: StateValues): Map<string, RecordValue> {
  const out = new Map<string, RecordValue>()
  const profiles = legacyProfiles(values)
  for (const [prefix, items] of [['conversation', values[conversationKey]], ['project', values[projectKey]], ['profile', profiles.profiles]] as const) {
    for (const item of list(items)) {
      const key = prefix + ':' + item.id
      if (validKey(key)) out.set(key, safeRecord(key, item)!)
    }
  }
  if (typeof profiles.activeId === 'string' && profiles.activeId) out.set(profileSelection, safeRecord(profileSelection, profiles.activeId)!)
  if (values[themeKey] === 'light' || values[themeKey] === 'dark' || values[themeKey] === 'system') out.set('setting:theme', values[themeKey])
  return out
}

export function validateConnection(input: unknown): SyncConnection {
  const data = object(input)
  if (typeof data.url !== 'string' || typeof data.token !== 'string' || data.token.length < 32 || data.token.length > 512 || !/^[\x21-\x7e]+$/.test(data.token)) throw new Error('填写服务地址和有效的同步凭证。')
  const url = new URL(data.url)
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/' ||
      (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) throw new Error('同步地址需要 HTTPS，或使用本机 SSH 隧道。')
  const certificate = typeof data.certificate === 'string' ? data.certificate.trim() : ''
  if (certificate) new X509Certificate(certificate)
  return { url: url.origin, token: data.token, certificate }
}

async function request(connection: SyncConnection, path: string, body?: unknown): Promise<{ status: number; value: unknown }> {
  const url = new URL(path, connection.url)
  const data = body === undefined ? undefined : JSON.stringify(body)
  if (data && Buffer.byteLength(data) > 10 * 1024 * 1024) throw new Error('同步记录超过 10 MB。')
  const protocol = url.protocol === 'https:' ? https : http
  return new Promise((resolve, reject) => {
    const req = protocol.request(url, {
      method: data === undefined ? 'GET' : 'POST',
      ...(connection.certificate ? { ca: connection.certificate } : {}),
      headers: { authorization: 'Bearer ' + connection.token, ...(data === undefined ? {} : {
        'content-type': 'application/json', 'content-length': Buffer.byteLength(data),
      }) },
      signal: AbortSignal.timeout(4500),
    }, res => {
      const chunks: Buffer[] = []
      let size = 0
      res.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > 12 * 1024 * 1024) res.destroy(new Error('同步响应过大。'))
        else chunks.push(chunk)
      })
      res.on('error', reject)
      res.on('aborted', () => reject(new Error('同步连接中断。')))
      res.on('end', () => {
        try { resolve({ status: res.statusCode ?? 500, value: JSON.parse(Buffer.concat(chunks).toString('utf8')) }) }
        catch { reject(new Error('同步服务返回了无效的数据。')) }
      })
    })
    req.on('error', reject)
    req.end(data)
  })
}

async function pull(connection: SyncConnection, cursor: number): Promise<PullPage> {
  const { status, value } = await request(connection, '/v1/sync/pull?after=' + cursor)
  if (status === 401) throw new Error('同步凭证无效。')
  const page = object(value)
  if (status !== 200 || typeof page.workspace !== 'string' || !page.workspace || !Array.isArray(page.changes) || typeof page.more !== 'boolean') throw new Error('无法读取同步空间。')
  const changes = page.changes.map(recordChange)
  let last = cursor
  for (const change of changes) {
    if (change.version <= last) throw new Error('同步数据格式无效。')
    last = change.version
  }
  if (page.more && !changes.length) throw new Error('同步分页未前进。')
  return { workspace: page.workspace, changes, more: page.more }
}

export async function connectSync(connection: SyncConnection, existing?: SyncState): Promise<SyncState> {
  connection = validateConnection(connection)
  const remote = await pull(connection, 0)
  if (existing && existing.workspace !== remote.workspace) throw new Error('此设备已关联另一份同步数据。')
  return existing ? { ...existing, connection } : { connection, workspace: remote.workspace, cursor: 0, baseline: {} }
}

function apply(values: StateValues, change: Pick<RecordChange, 'key' | 'value'>, profileSource?: Record<string, unknown>): void {
  const { key, value } = change
  if (key === 'setting:theme') {
    if (value === null) delete values[themeKey]
    else values[themeKey] = value
    return
  }
  if (key === profileSelection || key.startsWith('profile:')) {
    const envelope = legacyProfiles(values)
    const profiles = list(envelope.profiles)
    let activeId = envelope.activeId
    if (key === profileSelection) activeId = value ?? ''
    else {
      const id = key.slice('profile:'.length)
      const existing = profiles.findIndex(profile => profile.id === id)
      if (value === null) {
        if (existing >= 0) profiles.splice(existing, 1)
      } else {
        const incoming = object(value)
        const settings = object(incoming.settings)
        const previous = object((profileSource ?? profiles[existing])?.settings)
        // Empty/sanitized URLs must never retain a credential for a different endpoint.
        const sameEndpoint = previous.provider === settings.provider && previous.baseUrl === settings.baseUrl
        const profile = { ...incoming, settings: { ...settings, apiKey: sameEndpoint ? previous.apiKey ?? '' : '', ...(sameEndpoint && previous.models ? { models: previous.models } : {}) } }
        if (existing < 0) profiles.push(profile)
        else profiles[existing] = profile
      }
    }
    values[profileKey] = { version: 1, activeId: typeof activeId === 'string' ? activeId : '', profiles }
    values[legacyKey] = profiles.find(profile => profile.id === activeId)?.settings ?? null
    return
  }
  const [kind, id] = key.split(':')
  const localKey = kind === 'conversation' ? conversationKey : projectKey
  const items = list(values[localKey])
  const index = items.findIndex(item => item.id === id)
  if (value === null) {
    if (index >= 0) items.splice(index, 1)
  } else {
    let incoming = object(value)
    const current = items[index]
    if (kind === 'conversation' && current?.pendingRun) {
      const assistantId = object(current.pendingRun).assistantId
      const assistant = list(current.messages).find(message => message.id === assistantId)
      const messages = list(incoming.messages).filter(message => message.id !== assistantId)
      if (assistant) messages.push(assistant)
      incoming = { ...incoming, messages, pendingRun: current.pendingRun, ...(current.pendingCreator ? { pendingCreator: current.pendingCreator } : {}) }
    }
    if (index >= 0) items[index] = incoming
    else items.unshift(incoming)
  }
  values[localKey] = items
}

async function push(state: SyncState, key: string, value: RecordValue | null, version: number) {
  const reply = await request(state.connection, '/v1/sync/push', { workspace: state.workspace, key, value: safeRecord(key, value), version })
  if (![200, 409].includes(reply.status)) throw new Error(reply.status === 401 ? '同步凭证无效。' : '无法上传变更。')
  const change = recordChange(reply.value)
  if (change.key !== key || (change.version === 0 && change.value !== null)) throw new Error('同步数据格式无效。')
  return { status: reply.status, change }
}

export async function exchange(values: StateValues, state: SyncState) {
  // Validate persisted connections too, before sending any credential.
  state = { ...state, connection: validateConnection(state.connection) }
  const local = readRecords(values)
  const baseline = { ...state.baseline }
  let conflicts = 0
  let uploaded = false
  let page = await pull(state.connection, state.cursor)
  if (page.workspace !== state.workspace) throw new Error('同步空间已变更。')
  for (const key of new Set([...local.keys(), ...Object.keys(baseline)])) {
    if (!validKey(key)) throw new Error('同步基线无效。')
    const value = local.get(key) ?? null
    const previous = baseline[key]
    if (hash(value) === (previous?.hash ?? null)) continue
    if (!previous && key.startsWith('setting:') && value === 'system') continue
    const { status, change } = await push(state, key, value, previous?.version ?? 0)
    if (change.version < (previous?.version ?? 0)) throw new Error('同步版本已倒退。')
    baseline[key] = { version: change.version, hash: hash(change.value) }
    uploaded = true
    if (status === 200) {
      if (hash(value) !== hash(change.value)) throw new Error('同步服务未保存完整变更。')
      continue
    }
    if (value !== null && !key.startsWith('setting:') && hash(value) !== hash(change.value)) {
      const id = 'conflict-' + createHash('sha256').update(key + '\0' + hash(value)).digest('hex').slice(0, 32)
      const record = object(value)
      const kind = key.split(':')[0]
      const conflict = { ...record, id, ...(kind === 'profile' ? { name: String(record.name || '模型服务') + '（冲突副本）' } : { title: String(record.title || '未命名') + '（冲突副本）' }) }
      const conflictKey = kind + ':' + id
      const { change: saved } = await push(state, conflictKey, conflict, 0)
      if (saved.value !== null && hash(saved.value) !== hash(conflict)) throw new Error('冲突副本保存失败。')
      const profile = kind === 'profile' ? list(legacyProfiles(values).profiles).find(item => item.id === record.id) : undefined
      if (saved.value !== null) apply(values, saved, profile)
      if (saved.value !== null) local.set(conflictKey, saved.value)
      baseline[conflictKey] = { version: saved.version, hash: hash(saved.value) }
      conflicts++
    } else if (previous && hash(value) !== hash(change.value)) conflicts++
    apply(values, change)
    if (change.value === null) local.delete(key)
    else local.set(key, change.value)
  }
  let cursor = state.cursor
  if (uploaded) page = await pull(state.connection, cursor)
  let pages = 0
  while (true) {
    if (page.workspace !== state.workspace) throw new Error('同步空间已变更。')
    for (const change of page.changes) {
      cursor = change.version
      const before = baseline[change.key]
      if (before && change.version <= before.version) continue
      if (hash(local.get(change.key) ?? null) !== hash(change.value)) apply(values, change)
      if (change.value === null) local.delete(change.key)
      else local.set(change.key, change.value)
      baseline[change.key] = { version: change.version, hash: hash(change.value) }
    }
    if (!page.more) break
    if (++pages > 10000) throw new Error('同步数据过多，请稍后重试。')
    page = await pull(state.connection, cursor)
  }
  return { state: { ...state, cursor, baseline, lastSync: Date.now() }, conflicts }
}
