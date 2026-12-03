import assert from 'node:assert/strict'
import test from 'node:test'
import { createContext, runInContext } from 'node:vm'
import { build } from 'esbuild'
import { mergeStateValue } from '../sync/merge.ts'

type Values = Record<string, unknown>
type Persistence = typeof import('../src/lib/persistence.ts')
const bundle = await build({ entryPoints: ['src/lib/persistence.ts'], bundle: true, platform: 'browser', format: 'cjs', write: false })
const script = bundle.outputFiles[0].text
const conversationKey = 'soma-conversations'
const record = (id: string, title = id) => ({ id, title, messages: [] })
const normalized = (value: unknown) => JSON.parse(JSON.stringify(value))
const response = (values: Values, initialized = true) => Response.json({ version: 1, values: structuredClone(values) }, { headers: { 'x-soma-state-initialized': initialized ? '1' : '0' } })

function server(initial: Values = {}, initialized = true) {
  const state = { values: structuredClone(initial), initialized, puts: [] as Values[], failedReads: 0, failedWrites: 0 }
  const receipts = new Map<string, number>()
  const fetcher = async (path: string, init?: RequestInit): Promise<Response> => {
    assert.equal(path, '/api/state', 'unit tests must not contact a remote service')
    if (init?.method !== 'PUT') {
      if (state.failedReads-- > 0) throw new Error('offline')
      return response(state.values, state.initialized)
    }
    const body = JSON.parse(String(init.body)) as { key: string; value: unknown; previous: unknown; writer: string; revision: number }
    state.puts.push(structuredClone(body))
    if (state.failedWrites-- > 0) throw new Error('offline')
    const receiptKey = body.writer + ':' + body.key
    if ((receipts.get(receiptKey) ?? 0) >= body.revision) return response(state.values)
    receipts.set(receiptKey, body.revision)
    const next = mergeStateValue(body.key, body.previous, body.value, state.values[body.key])
    if (next == null) delete state.values[body.key]
    else state.values[body.key] = next
    state.initialized = true
    return response(state.values)
  }
  return { state, fetcher }
}
function windowModule(fetcher: (path: string, init?: RequestInit) => Promise<Response>, shared = new Map<string, string>()) {
  const window = new EventTarget()
  let clock = 0
  let quota = false
  const timers = new Map<number, { callback: () => void; delay: number }>()
  const localStorage = {
    get length() { return shared.size },
    key: (index: number) => [...shared.keys()][index] ?? null,
    getItem: (key: string) => shared.get(key) ?? null,
    setItem: (key: string, value: string) => { if (quota) throw new Error('QuotaExceeded'); shared.set(key, value) },
    removeItem: (key: string) => { if (quota) throw new Error('QuotaExceeded'); shared.delete(key) },
  }
  const module = { exports: {} }
  const context = createContext({
    module, exports: module.exports, window, localStorage, Event, CustomEvent, structuredClone,
    fetch: fetcher, AbortSignal: { timeout: () => undefined },
    setTimeout: (callback: () => void, delay: number) => { const id = ++clock; timers.set(id, { callback, delay }); return id },
    clearTimeout: (id: number) => timers.delete(id),
  })
  runInContext(script, context)
  const api = module.exports as Persistence
  return {
    api, window, shared, timers,
    read: (key: string): unknown => { const raw = shared.get(key); return raw === undefined ? undefined : key === 'soma-theme' ? raw : JSON.parse(raw) },
    quota: (value: boolean) => { quota = value },
    async tick(delay: number) {
      const ready = [...timers].filter(([, timer]) => timer.delay === delay)
      assert.ok(ready.length, 'expected scheduled timer ' + delay)
      for (const [id, timer] of ready) { timers.delete(id); timer.callback() }
      await api.flushState()
    },
  }
}

await test('hydration migrates only a new store and never revives an existing store deletion', async () => {
  const cache = new Map([['soma-theme', 'dark'], [conversationKey, JSON.stringify([record('local')])]])
  const fresh = server({}, false)
  const first = windowModule(fresh.fetcher, cache)
  await first.api.hydrateState()
  assert.deepEqual(fresh.state.values[conversationKey], [record('local')])
  assert.equal(fresh.state.values['soma-theme'], 'dark')
  const deleted = server({}, true)
  const reopened = windowModule(deleted.fetcher, cache)
  await reopened.api.hydrateState()
  assert.equal(reopened.read(conversationKey), undefined)
  assert.equal(reopened.read('soma-theme'), undefined)
  assert.equal(deleted.state.puts.length, 0)
})

await test('failed startup automatically retries and rebases edits made while offline', async () => {
  const local = server({ [conversationKey]: [record('old'), record('remote')] })
  local.state.failedReads = 1
  const h = windowModule(local.fetcher, new Map([[conversationKey, JSON.stringify([record('old')])]]))
  await h.api.hydrateState()
  h.api.persistValue(conversationKey, [record('old', 'offline edit'), record('new')])
  await h.tick(500)
  assert.deepEqual((local.state.values[conversationKey] as ReturnType<typeof record>[]).map(item => item.id).sort(), ['new', 'old', 'remote'])
  assert.equal((local.state.values[conversationKey] as ReturnType<typeof record>[]).find(item => item.id === 'old')?.title, 'offline edit')
})

await test('failed writes automatically retry the newest generation without another user edit', async () => {
  const local = server({ 'soma-theme': 'system' })
  const h = windowModule(local.fetcher)
  await h.api.hydrateState()
  local.state.failedWrites = 1
  h.api.persistValue('soma-theme', 'dark')
  await h.api.flushState()
  h.api.persistValue('soma-theme', 'light')
  await h.tick(500)
  assert.equal(local.state.values['soma-theme'], 'light')
  assert.deepEqual(local.state.puts.map(item => item.value), ['dark', 'light'])
})

await test('two windows sharing localStorage merge stale saves and consume the actual server result', async () => {
  const original = [record('a'), record('b')]
  const local = server({ [conversationKey]: original })
  const cache = new Map<string, string>()
  const a = windowModule(local.fetcher, cache)
  const b = windowModule(local.fetcher, cache)
  await a.api.hydrateState(); await b.api.hydrateState()
  a.api.persistValue(conversationKey, [record('b'), record('from-a')])
  await a.api.flushState()
  let applied = 0
  b.window.addEventListener('soma-sync-applied', () => { applied++ })
  b.api.persistValue(conversationKey, [record('a', 'stale edit'), record('b', 'B edited')])
  await b.api.flushState()
  const saved = local.state.values[conversationKey] as ReturnType<typeof record>[]
  assert.deepEqual(saved.map(item => item.id).sort(), ['b', 'from-a'])
  assert.equal(saved.find(item => item.id === 'b')?.title, 'B edited')
  assert.deepEqual(b.read(conversationKey), saved)
  assert.equal(applied, 1)
  // No stale response baseline may recreate the deleted record on the next autosave.
  b.api.persistValue(conversationKey, [...saved, record('next')])
  await b.api.flushState()
  assert.ok(!(local.state.values[conversationKey] as ReturnType<typeof record>[]).some(item => item.id === 'a'))
})

await test('storage notifications refresh a clean window and preserve a dirty window draft', async () => {
  const local = server({ [conversationKey]: [record('a')] })
  const h = windowModule(local.fetcher)
  await h.api.hydrateState()
  h.api.persistValue(conversationKey, [record('a', 'my draft')])
  local.state.values[conversationKey] = [record('a'), record('remote')]
  const storage = new Event('storage')
  Object.defineProperty(storage, 'key', { value: conversationKey })
  h.window.dispatchEvent(storage)
  await h.tick(100)
  assert.deepEqual((h.read(conversationKey) as ReturnType<typeof record>[]).map(item => item.id).sort(), ['a', 'remote'])
  assert.equal((local.state.values[conversationKey] as ReturnType<typeof record>[]).find(item => item.id === 'a')?.title, 'my draft')
})

await test('an edit made during a PUT is rebased onto remote additions and deletions', async () => {
  const local = server({ [conversationKey]: [record('a')] })
  let release!: () => void
  let entered!: () => void
  const started = new Promise<void>(resolve => { entered = resolve })
  const gate = new Promise<void>(resolve => { release = resolve })
  let hold = true
  const h = windowModule(async (path, init) => {
    if (init?.method === 'PUT' && hold) {
      hold = false; entered(); await gate
      local.state.values[conversationKey] = [record('remote')]
    }
    return local.fetcher(path, init)
  })
  await h.api.hydrateState()
  h.api.persistValue(conversationKey, [record('a'), record('first')])
  const saving = h.api.flushState()
  await started
  h.api.persistValue(conversationKey, [record('a'), record('first'), record('newest')])
  release(); await saving
  assert.deepEqual((local.state.values[conversationKey] as ReturnType<typeof record>[]).map(item => item.id).sort(), ['first', 'newest', 'remote'])
  assert.deepEqual(h.read(conversationKey), local.state.values[conversationKey])
})

await test('concurrent sync calls coalesce and edits during sync survive the returned snapshot', async () => {
  const local = server({ [conversationKey]: [record('a')] })
  let started!: () => void
  let release!: () => void
  let calls = 0
  const entered = new Promise<void>(resolve => { started = resolve })
  const gate = new Promise<void>(resolve => { release = resolve })
  const h = windowModule(async (path, init) => {
    if (path !== '/api/sync/run') return local.fetcher(path, init)
    calls++; started(); await gate
    local.state.values[conversationKey] = [record('a', 'remote title'), record('remote')]
    return Response.json({ configured: true, values: local.state.values, lastSync: 123, conflicts: 0 })
  })
  await h.api.hydrateState()
  const first = h.api.syncState()
  assert.equal(h.api.syncState(), first)
  await entered
  h.api.persistValue(conversationKey, [record('a'), record('during-sync')])
  release()
  assert.equal((await first).lastSync, 123)
  await h.api.flushState()
  assert.equal(calls, 1)
  const saved = local.state.values[conversationKey] as ReturnType<typeof record>[]
  assert.deepEqual(saved.map(item => item.id).sort(), ['a', 'during-sync', 'remote'])
  assert.equal(saved.find(item => item.id === 'a')?.title, 'remote title')
})

await test('cache quota errors do not prevent disk persistence and caller mutations cannot alter queued snapshots', async () => {
  const local = server({})
  const h = windowModule(local.fetcher)
  await h.api.hydrateState()
  h.quota(true)
  const list = [record('safe')]
  h.api.persistValue(conversationKey, list)
  list[0].title = 'mutated after save'
  await h.api.flushState()
  assert.deepEqual(normalized(local.state.values[conversationKey]), [record('safe')])
})

await test('a reload recovers dirty drafts before hydrating an older disk snapshot', async () => {
  const local = server({ [conversationKey]: [record('a')] })
  const cache = new Map<string, string>()
  const old = windowModule(local.fetcher, cache)
  await old.api.hydrateState()
  local.state.failedWrites = 1
  old.api.persistValue(conversationKey, [record('a', 'new unsaved draft'), record('new')])
  await old.api.flushState()
  assert.ok([...cache.keys()].some(key => key.startsWith('soma-state-dirty:')))
  local.state.values[conversationKey] = [record('a'), record('from-other-window')]
  const reloaded = windowModule(local.fetcher, cache)
  await reloaded.api.hydrateState()
  const saved = local.state.values[conversationKey] as ReturnType<typeof record>[]
  assert.deepEqual(saved.map(item => item.id).sort(), ['a', 'from-other-window', 'new'])
  assert.equal(saved.find(item => item.id === 'a')?.title, 'new unsaved draft')
  assert.deepEqual(reloaded.read(conversationKey), saved)
  assert.ok(![...cache.keys()].some(key => key.startsWith('soma-state-dirty:')))
})

await test('a committed write with a lost response does not replay over later deletion after reload', async () => {
  const local = server({ [conversationKey]: [] })
  let lose = true
  const cache = new Map<string, string>()
  const old = windowModule(async (path, init) => {
    const reply = await local.fetcher(path, init)
    if (lose && init?.method === 'PUT') { lose = false; throw new Error('response lost after commit') }
    return reply
  }, cache)
  await old.api.hydrateState()
  old.api.persistValue(conversationKey, [record('once')])
  await old.api.flushState()
  const originalJournal = [...cache].find(([key]) => key.startsWith('soma-state-dirty:'))!
  assert.ok(originalJournal)
  local.state.values[conversationKey] = []
  const reloaded = windowModule(local.fetcher, cache)
  await reloaded.api.hydrateState()
  assert.deepEqual(local.state.values[conversationKey], [])
  // Even a late duplicate from a surviving old window must remain idempotent.
  cache.set(...originalJournal)
  await old.api.flushState()
  assert.deepEqual(local.state.values[conversationKey], [])
})

await test('a failed recovery keeps the dirty cache intact until retry succeeds', async () => {
  const local = server({ 'soma-theme': 'system' })
  const cache = new Map<string, string>()
  const old = windowModule(local.fetcher, cache)
  await old.api.hydrateState()
  old.api.persistValue('soma-theme', 'dark')
  local.state.failedWrites = 1
  const reloaded = windowModule(local.fetcher, cache)
  await reloaded.api.hydrateState()
  assert.equal(reloaded.read('soma-theme'), 'dark')
  assert.ok([...cache.keys()].some(key => key.startsWith('soma-state-dirty:')))
  await reloaded.tick(500)
  assert.equal(local.state.values['soma-theme'], 'dark')
})

await test('a corrupt dirty journal cannot allow an old GET to overwrite the local draft', async () => {
  const local = server({ 'soma-theme': 'system' })
  const cache = new Map([['soma-theme', 'dark'], ['soma-state-dirty:corrupt', '{broken']])
  const h = windowModule(local.fetcher, cache)
  await h.api.hydrateState()
  assert.equal(h.read('soma-theme'), 'dark')
  assert.equal(local.state.puts.length, 0)
  assert.equal(cache.get('soma-state-dirty:corrupt'), '{broken')
})
