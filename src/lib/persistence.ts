import { mergeStateValue, sameValue } from '../../sync/merge.ts'

const KEYS = ['soma-service-profiles', 'soma-service-settings', 'soma-theme', 'soma-conversations', 'soma-active-conversation', 'soma-projects'] as const
const diskValues: Record<string, unknown> = {}
// localStorage is shared by windows; it cannot serve as this window's merge baseline.
const viewValues: Record<string, unknown> = {}
const initialValues: Record<string, unknown> = {}
const generations = new Map<string, number>()
const pending = new Map<string, unknown>()
const DIRTY_PREFIX = 'soma-state-dirty:'
const writer = globalThis.crypto?.randomUUID?.() ?? Date.now().toString(36) + '-' + Math.random().toString(36).slice(2)
type DirtyEntry = { name: string; key: string; value: unknown; previous: unknown; writer: string; revision: number; at: number }
const journal = new Map<string, DirtyEntry>()
let queue = Promise.resolve()
let flushing: Promise<void> | undefined
let syncWork: Promise<SyncStatus> | undefined
let timer: ReturnType<typeof setTimeout> | undefined
let retryTimer: ReturnType<typeof setTimeout> | undefined
let refreshTimer: ReturnType<typeof setTimeout> | undefined
let retryDelay = 500
let diskAvailable = false
let syncing = false
let needsRefresh = false

const clone = (value: unknown): unknown => value === undefined ? undefined : structuredClone(value)
function storageError(detail: string): void {
  window.dispatchEvent(new CustomEvent('soma-storage-error', { detail }))
}
function cacheValue(key: string, value: unknown): void {
  try {
    if (value === null || value === undefined) localStorage.removeItem(key)
    else localStorage.setItem(key, key === 'soma-theme' ? String(value) : JSON.stringify(value))
  } catch { storageError('窗口缓存无法写入，仍会尝试保存到磁盘。') }
}
function cacheRead(key: string): unknown {
  try {
    const raw = localStorage.getItem(key)
    if (raw === null) return undefined
    if (key === 'soma-theme') { try { return JSON.parse(raw) } catch { return raw } }
    return JSON.parse(raw)
  } catch { return undefined }
}
for (const key of KEYS) initialValues[key] = viewValues[key] = cacheRead(key)

function dirtyEntries(): DirtyEntry[] {
  const entries: DirtyEntry[] = []
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const name = localStorage.key(i)
      if (!name?.startsWith(DIRTY_PREFIX)) continue
      const entry = JSON.parse(localStorage.getItem(name) || 'null') as DirtyEntry | null
      if (!entry || !KEYS.includes(entry.key as typeof KEYS[number]) || !/^[A-Za-z0-9_-]{8,100}$/.test(entry.writer) || !Number.isSafeInteger(entry.revision) || entry.revision < 1 || !Object.hasOwn(entry, 'value') || !Object.hasOwn(entry, 'previous')) throw new Error('Invalid recovery journal')
      if (name !== DIRTY_PREFIX + entry.writer + ':' + entry.key + ':' + entry.revision) throw new Error('Invalid recovery journal')
      entries.push({ ...entry, name })
    }
  } catch { throw new Error('无法读取未落盘更改的恢复日志，请保留当前窗口。') }
  return entries.sort((a, b) => (a.at - b.at) || a.writer.localeCompare(b.writer) || a.revision - b.revision)
}
function forget(entry: DirtyEntry): void {
  try { localStorage.removeItem(entry.name) } catch { /* The disk receipt makes a later replay safe. */ }
  if (journal.get(entry.key)?.name === entry.name) journal.delete(entry.key)
}
function remember(key: string, value: unknown, previous = diskAvailable ? diskValues[key] : initialValues[key]): void {
  const revision = (generations.get(key) || 0) + 1
  generations.set(key, revision)
  const entry: DirtyEntry = { name: DIRTY_PREFIX + writer + ':' + key + ':' + revision, key, value: clone(value ?? null), previous: clone(previous ?? null), writer, revision, at: Date.now() }
  const old = journal.get(key)
  journal.set(key, entry)
  try {
    // Each revision has an immutable key, so recovery cannot remove a newer window write.
    localStorage.setItem(entry.name, JSON.stringify(entry))
    if (old) forget(old)
  } catch { storageError('无法保存恢复日志，请保持窗口打开，等待磁盘保存成功。') }
}
async function sendState(entry: Pick<DirtyEntry, 'key' | 'value' | 'previous' | 'writer' | 'revision'>): Promise<Record<string, unknown>> {
  const body = JSON.stringify(entry)
  const response = await fetch('/api/state', { method: 'PUT', headers: { 'content-type': 'application/json' }, body, keepalive: body.length * 3 < 16_000, signal: AbortSignal.timeout(10_000) })
  if (!response.ok) throw new Error('写入失败')
  return valuesFrom(await response.json())
}

function enqueue<T>(task: () => Promise<T>): Promise<T> {
  const work = queue.then(task)
  queue = work.then(() => undefined, () => undefined)
  return work
}
function retry(): void {
  if (retryTimer !== undefined) return
  retryTimer = setTimeout(() => {
    retryTimer = undefined
    void flushState()
    if (needsRefresh) refreshDisk()
  }, retryDelay)
  retryDelay = Math.min(retryDelay * 2, 30_000)
}
function recovered(): void {
  clearTimeout(retryTimer)
  retryTimer = undefined
  retryDelay = 500
}
function valuesFrom(data: unknown): Record<string, unknown> {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('无效的本机状态')
  const values = (data as { values?: unknown }).values
  if (!values || typeof values !== 'object' || Array.isArray(values)) throw new Error('无效的本机状态')
  return values as Record<string, unknown>
}
async function readDisk(): Promise<{ values: Record<string, unknown>; initialized?: boolean }> {
  const response = await fetch('/api/state', { cache: 'no-store', signal: AbortSignal.timeout(10_000) })
  if (!response.ok) throw new Error('无法读取本机设置')
  const data: unknown = await response.json()
  return { values: valuesFrom(data), initialized: response.headers.get('x-soma-state-initialized') !== '0' }
}

// Consume a server snapshot only after rebasing edits made while its request was in flight.
function consume(remote: Record<string, unknown>, bases: Record<string, unknown>, keys: readonly string[] = KEYS): void {
  if (keys.some(key => !sameValue(bases[key], remote[key]))) window.dispatchEvent(new Event('soma-sync-before-apply'))
  const changed = new Set<string>()
  for (const key of keys) {
    const current = viewValues[key]
    const next = mergeStateValue(key, bases[key], current, remote[key])
    diskValues[key] = clone(remote[key])
    viewValues[key] = clone(next)
    // Always restore the shared cache: another window may have changed it silently.
    cacheValue(key, next)
    if (!sameValue(current, next)) changed.add(key)
    if (pending.has(key)) {
      if (sameValue(next, remote[key])) {
        pending.delete(key)
        const entry = journal.get(key)
        if (entry) forget(entry)
      } else {
        pending.set(key, clone(next ?? null))
        remember(key, next, remote[key])
      }
    }
  }
  if (changed.size) window.dispatchEvent(new CustomEvent('soma-sync-applied', { detail: changed }))
}

async function openDisk(): Promise<boolean> {
  try {
    const data = await readDisk()
    // Recover immutable local dirty entries before an old GET can replace a newer draft.
    for (const entry of dirtyEntries()) {
      data.values = await sendState(entry)
      if (entry.writer === writer && generations.get(entry.key) === entry.revision) pending.delete(entry.key)
      forget(entry)
    }
    // Only a missing state file permits migration. Absence in an existing file is a deletion.
    if (data.initialized === false) {
      for (const key of KEYS) {
        diskValues[key] = clone(data.values[key])
        if (viewValues[key] !== undefined && !Object.hasOwn(data.values, key)) {
          pending.set(key, clone(viewValues[key]))
          remember(key, viewValues[key], data.values[key])
        }
      }
      const bases = Object.fromEntries(KEYS.map(key => [key, pending.has(key) ? data.values[key] : viewValues[key]]))
      consume(data.values, bases)
    } else {
      const bases = Object.fromEntries(KEYS.map(key => [key, pending.has(key) ? initialValues[key] : viewValues[key]]))
      consume(data.values, bases)
    }
    diskAvailable = true
    recovered()
    return true
  } catch {
    storageError('本机设置暂时无法读取，当前使用此窗口已有设置，将自动重试。')
    retry()
    return false
  }
}

/** Hydrate before mounting React. Migrate a local-only cache only onto a new disk store. */
export async function hydrateState(): Promise<void> {
  await flushState()
}

export function persistValue(key: string, value: unknown): void {
  if (!KEYS.includes(key as typeof KEYS[number])) throw new Error('未知设置项')
  if (sameValue(value, viewValues[key]) && (diskAvailable || pending.has(key))) return
  const snapshot = clone(value ?? null)
  viewValues[key] = snapshot
  pending.set(key, snapshot)
  remember(key, snapshot)
  cacheValue(key, snapshot)
  clearTimeout(timer)
  timer = setTimeout(() => void flushState(), 120)
}

export function flushState(): Promise<void> {
  if (syncing) return queue
  if (flushing) return flushing
  const work = enqueue(async () => {
    if (!diskAvailable && !await openDisk()) return
    while (pending.size) {
      const [key, value] = pending.entries().next().value!
      const generation = generations.get(key) || 0
      const entry = journal.get(key)
      pending.delete(key)
      try {
        const remote = await sendState({ key, value, previous: diskValues[key] ?? null, writer, revision: generation })
        if (entry) forget(entry)
        consume(remote, { [key]: value }, [key])
        recovered()
      } catch {
        if (!pending.has(key) && (generations.get(key) || 0) === generation) pending.set(key, value)
        storageError('设置未能写入磁盘，窗口中的内容仍保留，将自动重试。')
        retry()
        break
      }
    }
  })
  flushing = work.finally(() => { flushing = undefined })
  return flushing
}

export type SyncStatus = { url?: string; lastSync?: number | null; conflicts?: number; configured?: boolean }
export type SyncPairing = { url: string; token: string; certificate: string }

async function syncRequest(path: string, method = 'GET', body?: SyncPairing): Promise<Record<string, unknown>> {
  const response = await fetch(path, {
    method, cache: 'no-store', signal: AbortSignal.timeout(60_000),
    ...(body && { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  })
  const data: unknown = await response.json()
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('同步服务返回了无效的数据。')
  if (!response.ok) throw new Error(typeof (data as { error?: unknown }).error === 'string' ? (data as { error: string }).error : '同步服务暂时不可用。')
  return data as Record<string, unknown>
}

export const getSyncStatus = (): Promise<SyncStatus> => syncRequest('/api/sync') as Promise<SyncStatus>
export const configureSync = (config: SyncPairing): Promise<SyncStatus> => syncRequest('/api/sync', 'PUT', config) as Promise<SyncStatus>

export function syncState(): Promise<SyncStatus> {
  if (syncWork) return syncWork
  syncWork = (async () => {
    await flushState()
    syncing = true
    try {
      return await enqueue(async () => {
        if (!diskAvailable || pending.size) throw new Error('本机更改尚未保存，请稍后同步。')
        const before = clone(viewValues) as Record<string, unknown>
        const result = await syncRequest('/api/sync/run', 'POST')
        if (result.configured === false) return { configured: false }
        consume(valuesFrom(result), before)
        return { configured: result.configured === true, url: typeof result.url === 'string' ? result.url : undefined, lastSync: typeof result.lastSync === 'number' ? result.lastSync : null, conflicts: typeof result.conflicts === 'number' ? result.conflicts : 0 }
      })
    } finally {
      syncing = false
      syncWork = undefined
      void flushState()
    }
  })()
  return syncWork
}

function refreshDisk(): void {
  if (refreshTimer !== undefined) return
  refreshTimer = setTimeout(() => {
    refreshTimer = undefined
    if (syncing) return
    void enqueue(async () => {
      if (!diskAvailable) { void flushState(); return }
      try {
        const { values } = await readDisk()
        consume(values, { ...diskValues })
        needsRefresh = false
        recovered()
      } catch { needsRefresh = true; storageError('暂时无法读取其他窗口的更改。'); retry() }
    })
  }, 100)
}
window.addEventListener('pagehide', () => void flushState())
window.addEventListener('online', () => { void flushState(); refreshDisk() })
window.addEventListener('focus', refreshDisk)
window.addEventListener('storage', event => { if (event.key === null || KEYS.includes(event.key as typeof KEYS[number])) refreshDisk() })
