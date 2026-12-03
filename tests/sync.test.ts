import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import http from 'node:http'
import test from 'node:test'
import type { AddressInfo } from 'node:net'
import { spawnSync } from 'node:child_process'
import type { SyncState } from '../server/syncClient.ts'
import { createSyncService } from '../sync/service.ts'
import { connectSync, exchange, validateConnection } from '../server/syncClient.ts'
import { createApp } from '../server/app.ts'
import { loadConfig } from '../server/config.ts'
import { StateStore } from '../server/state.ts'
import { mergeStateValue } from '../sync/merge.ts'
import { object } from '../sync/protocol.ts'
import type { StateValues } from '../server/state.ts'

const token = 'a'.repeat(64)
const temporary = (name: string) => mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(), name))
function origin(server: http.Server): Promise<string> {
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve('http://127.0.0.1:' + (server.address() as AddressInfo).port)))
}
function close(server: http.Server): Promise<void> {
  return new Promise(resolve => { server.close(() => resolve()); server.closeAllConnections() })
}
const snapshot = (id: string, title = id) => ({ id, title, messages: [], creator: null })
const conversations = (state: StateValues) => (state['soma-conversations'] || []) as ReturnType<typeof snapshot>[]
const profiles = (state: StateValues) => object(state['soma-service-profiles']).profiles as Record<string, unknown>[]
const connection = (url: string) => ({ url, token, certificate: '' })

await test('two devices trade records and preferences, preserve conflicts and durable deletes across restart', async () => {
  const dir = await temporary('soma-sync-')
  let service = createSyncService(dir, [token])
  try {
    const url = await origin(service)
    assert.equal((await fetch(url + '/v1/sync/pull')).status, 401)
    const a: StateValues = {
      'soma-conversations': [snapshot('a')],
      'soma-projects': [{ id: 'writing', title: 'Writing', sharedInfo: [] }],
      'soma-theme': 'dark',
      'soma-service-profiles': { version: 1, activeId: 'provider', profiles: [{ id: 'provider', name: 'Work', settings: { model: 'm1', provider: 'openai-compatible', baseUrl: 'https://example.test/v1', apiKey: 'device-only' } }] },
    }
    const b: StateValues = { 'soma-conversations': [snapshot('b')], 'soma-theme': 'system' }
    let sa = (await exchange(a, await connectSync(connection(url)))).state
    let sb: SyncState = (await exchange(b, await connectSync(connection(url)))).state
    sa = (await exchange(a, sa)).state
    assert.deepEqual(conversations(a).map(item => item.id).sort(), ['a', 'b'])
    assert.deepEqual(conversations(b).map(item => item.id).sort(), ['a', 'b'])
    assert.deepEqual(b['soma-projects'], a['soma-projects'])
    assert.equal(b['soma-theme'], 'dark')
    assert.ok(JSON.stringify(b).includes('m1'))
    assert.ok(!JSON.stringify(b).includes('device-only'))
    a['soma-conversations'] = [snapshot('b'), snapshot('a', 'A edited')]
    b['soma-conversations'] = [snapshot('b'), snapshot('a', 'B edited')]
    sa = (await exchange(a, sa)).state
    const conflict = await exchange(b, sb)
    sb = conflict.state
    assert.equal(conflict.conflicts, 1)
    assert.deepEqual(conversations(b).map(item => item.title).sort(), ['A edited', 'B edited（冲突副本）', 'b'])
    sa = (await exchange(a, sa)).state
    a['soma-conversations'] = conversations(a).filter(item => item.id !== 'a')
    sa = (await exchange(a, sa)).state
    await close(service)
    service = createSyncService(dir, [token])
    sb = await connectSync(connection(await origin(service)), sb)
    await exchange(b, sb)
    assert.ok(!conversations(b).some(item => item.id === 'a'))
    const stale: StateValues = { 'soma-conversations': [snapshot('a', 'old offline edit')] }
    const restored = await exchange(stale, await connectSync(sb.connection))
    assert.equal(restored.conflicts, 1)
    assert.ok(!conversations(stale).some(item => item.id === 'a'))
    assert.ok(conversations(stale).some(item => item.title === 'old offline edit（冲突副本）'))
  } finally { await close(service); await rm(dir, { recursive: true, force: true }) }
})

await test('parallel store instances and stale windows preserve additions, independent fields and deletes', async () => {
  const dir = await temporary('soma-sync-local-')
  try {
    const a = new StateStore(dir)
    const b = new StateStore(dir)
    await Promise.all([a.put('soma-theme', 'dark'), b.put('soma-projects', [{ id: 'p' }]), a.put('soma-active-conversation', 'c')])
    assert.deepEqual(await b.get(), { 'soma-theme': 'dark', 'soma-projects': [{ id: 'p' }], 'soma-active-conversation': 'c' })
    const original = [{ ...snapshot('kept'), input: 'old' }, snapshot('deleted')]
    await a.put('soma-conversations', original)
    await b.put('soma-conversations', [{ ...original[0], title: 'remote title' }, snapshot('new')])
    const result = await a.put('soma-conversations', [{ ...original[0], input: 'local draft' }, { ...original[1], title: 'stale edit' }, snapshot('mine')], { value: original })
    assert.deepEqual(conversations(result).map(item => item.id).sort(), ['kept', 'mine', 'new'])
    assert.equal(conversations(result).find(item => item.id === 'kept')?.title, 'remote title')
    assert.equal(object(conversations(result).find(item => item.id === 'kept')).input, 'local draft')
    assert.equal((await stat(join(dir, 'state.json'))).mode & 0o777, 0o600)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

await test('profile merge never combines a stale credential with another endpoint', () => {
  const envelope = (baseUrl: string, apiKey: string, name = 'Original') => ({ version: 1, activeId: 'p', profiles: [{ id: 'p', name, settings: { provider: 'responses', baseUrl, apiKey } }] })
  const merged = object(mergeStateValue('soma-service-profiles', envelope('https://a.test', 'old'), envelope('https://a.test', 'edited', 'Renamed'), envelope('https://b.test', 'other')))
  const settings = object(object((merged.profiles as unknown[])[0]).settings)
  assert.equal(settings.baseUrl, 'https://b.test')
  assert.equal(settings.apiKey, 'other')
})

await test('wire data and SQLite exclude credentials, cached models and in-progress runs', async () => {
  const dir = await temporary('soma-sync-secrets-')
  const service = createSyncService(dir, [token])
  const wire: string[] = []
  let url = ''
  const proxy = http.createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk)
    const body = Buffer.concat(chunks).toString()
    wire.push(body)
    const reply = await fetch(url + req.url, { method: req.method, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, ...(body ? { body } : {}) })
    res.writeHead(reply.status, { 'content-type': 'application/json' })
    res.end(await reply.text())
  })
  try {
    url = await origin(service)
    const profile = { id: 'p', name: 'Local', settings: { provider: 'responses', baseUrl: 'https://example.test/v1?api_key=URL-SECRET', model: 'm1', apiKey: 'PROFILE-SECRET', headers: { Authorization: 'HEADER-SECRET' }, models: { items: [{ id: 'CACHE-SECRET' }] } } }
    const state: StateValues = {
      'soma-service-profiles': { version: 1, activeId: 'p', profiles: [profile] },
      'soma-conversations': [{ ...snapshot('c'), messages: [{ id: 'user', role: 'user', paragraphs: ['hello'] }, { id: 'stream', role: 'assistant', paragraphs: ['PARTIAL-SECRET'] }], pendingRun: { assistantId: 'stream', token: 'RUN-SECRET' }, metadata: { api_key: 'NESTED-SECRET' } }],
      'soma-projects': [{ id: 'p', title: 'Project', service: { apiKey: 'PROJECT-SECRET', baseUrl: 'https://example.test?api_key=PROJECT-URL-SECRET', headers: { 'X-Custom-Key': 'PROJECT-HEADER-SECRET' } } }],
    }
    await exchange(state, await connectSync(connection(await origin(proxy))))
    const remote = await (await fetch(url + '/v1/sync/pull', { headers: { authorization: 'Bearer ' + token } })).text()
    const db = (await readFile(join(dir, 'sync.sqlite'))).toString() + (await readFile(join(dir, 'sync.sqlite-wal'))).toString()
    for (const secret of ['URL-SECRET', 'PROFILE-SECRET', 'HEADER-SECRET', 'CACHE-SECRET', 'PARTIAL-SECRET', 'RUN-SECRET', 'NESTED-SECRET', 'PROJECT-SECRET', 'PROJECT-URL-SECRET', 'PROJECT-HEADER-SECRET']) {
      assert.ok(!wire.join('').includes(secret), 'credential reached HTTP body: ' + secret)
      assert.ok(!remote.includes(secret), 'credential returned by pull: ' + secret)
      assert.ok(!db.includes(secret), 'credential persisted on sync server: ' + secret)
    }
    assert.equal(object(profiles(state)[0].settings).apiKey, 'PROFILE-SECRET')
    assert.equal(object((state['soma-conversations'] as unknown[])[0]).pendingRun !== undefined, true)
    assert.equal((await stat(join(dir, 'sync.sqlite'))).mode & 0o777, 0o600)
  } finally { await close(proxy); await close(service); await rm(dir, { recursive: true, force: true }) }
})

await test('a lost upload response can be retried without duplicate records or conflicts', async () => {
  const dir = await temporary('soma-sync-retry-')
  const service = createSyncService(dir, [token])
  let url = ''
  let drop = true
  const proxy = http.createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk)
    const body = Buffer.concat(chunks).toString()
    const reply = await fetch(url + req.url, { method: req.method, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, ...(body ? { body } : {}) })
    const text = await reply.text()
    if (req.method === 'POST' && drop) { drop = false; res.destroy(); return }
    res.writeHead(reply.status); res.end(text)
  })
  try {
    url = await origin(service)
    const local: StateValues = { 'soma-conversations': [snapshot('retry')] }
    const baseline = await connectSync(connection(await origin(proxy)))
    await assert.rejects(exchange(local, baseline))
    assert.deepEqual(baseline.baseline, {})
    const result = await exchange(local, baseline)
    assert.equal(result.conflicts, 0)
    assert.deepEqual(conversations(local).map(item => item.id), ['retry'])
    assert.equal(Object.keys(result.state.baseline).length, 1)
  } finally { await close(proxy); await close(service); await rm(dir, { recursive: true, force: true }) }
})

await test('pull paginates more than fifty records and rejects malformed/non-advancing data', async () => {
  const dir = await temporary('soma-sync-pages-')
  const service = createSyncService(dir, [token])
  try {
    const config = connection(await origin(service))
    const a: StateValues = { 'soma-conversations': Array.from({ length: 63 }, (_, i) => snapshot('c' + i)) }
    await exchange(a, await connectSync(config))
    const b: StateValues = {}
    const result = await exchange(b, await connectSync(config))
    assert.equal(conversations(b).length, 63)
    assert.equal(result.state.cursor, 63)
  } finally { await close(service); await rm(dir, { recursive: true, force: true }) }
  for (const payload of [
    { workspace: 'w', changes: [], more: true },
    { workspace: 'w', changes: [{ key: 'setting:theme', value: { bad: true }, version: 1 }], more: false },
    { workspace: 'w', changes: [{ key: 'conversation:a', value: { id: 'b' }, version: 1 }], more: false },
    { workspace: 'w', changes: [{ key: 'project:a', value: { id: 'a' }, version: 0 }], more: false },
  ]) {
    const invalid = http.createServer((_req, res) => { res.end(JSON.stringify(payload)) })
    try { await assert.rejects(connectSync(connection(await origin(invalid)))) }
    finally { await close(invalid) }
  }
})

await test('sync routes retain saves made during exchange and conceal pairing credentials', async () => {
  const dir = await temporary('soma-sync-routes-')
  const service = createSyncService(join(dir, 'remote'), [token])
  const app = createApp({ ...loadConfig({}), staticDir: '', allowedOrigins: [] }, join(dir, 'device'))
  let remote = ''
  let pause = false
  let release!: () => void
  let started!: () => void
  const waiting = new Promise<void>(resolve => { started = resolve })
  const gate = new Promise<void>(resolve => { release = resolve })
  const proxy = http.createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk)
    if (pause) { pause = false; started(); await gate }
    const body = Buffer.concat(chunks).toString()
    const reply = await fetch(remote + req.url, { method: req.method, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, ...(body ? { body } : {}) })
    res.writeHead(reply.status); res.end(await reply.text())
  })
  try {
    remote = await origin(service)
    const local = await origin(app)
    const pairing = connection(await origin(proxy))
    const configure = await fetch(local + '/api/sync', { method: 'PUT', body: JSON.stringify(pairing) })
    assert.equal(configure.status, 200)
    const store = new StateStore(join(dir, 'device'))
    await store.put('soma-conversations', [snapshot('original')])
    pause = true
    const run = fetch(local + '/api/sync/run', { method: 'POST' })
    await waiting
    assert.equal((await fetch(local + '/api/sync/run', { method: 'POST' })).status, 409)
    await store.put('soma-conversations', [snapshot('during-sync'), snapshot('original', 'Edited during sync')])
    release()
    const response = await run
    assert.equal(response.status, 200)
    const result = await response.json() as { values: StateValues }
    assert.deepEqual(conversations(result.values).map(item => item.id).sort(), ['during-sync', 'original'])
    assert.equal(conversations(result.values).find(item => item.id === 'original')?.title, 'Edited during sync')
    const status = await (await fetch(local + '/api/sync')).text()
    const state = await (await fetch(local + '/api/state')).text()
    assert.ok(!status.includes(token) && !state.includes(token))
    assert.equal((await store.getDocument()).sync?.connection.token, token)
  } finally { release(); await close(proxy); await close(app); await close(service); await rm(dir, { recursive: true, force: true }) }
})

await test('connection validation accepts only HTTPS or loopback tunnels without embedded credentials', () => {
  for (const url of ['http://example.test', 'https://user:pass@example.test', 'https://example.test?key=secret', 'https://example.test/path']) assert.throws(() => validateConnection(connection(url)))
  assert.equal(validateConnection(connection('http://127.0.0.1:8943')).url, 'http://127.0.0.1:8943')
  assert.throws(() => validateConnection({ ...connection('https://example.test'), token: 'short' }))
})

await test('local recovery receipts survive restart and prevent stale journal replay after deletion', async () => {
  const dir = await temporary('soma-state-receipts-')
  try {
    const first = new StateStore(dir)
    await first.put('soma-conversations', [snapshot('once')], { value: [] }, { writer: 'first-window', revision: 1 })
    await new StateStore(dir).put('soma-conversations', [], { value: [snapshot('once')] }, { writer: 'other-window', revision: 1 })
    const replayed = await new StateStore(dir).put('soma-conversations', [snapshot('once')], { value: [] }, { writer: 'first-window', revision: 1 })
    assert.deepEqual(conversations(replayed), [])
    await first.update(document => ({ ...document, values: { ...document.values, 'soma-theme': 'dark' } }))
    assert.equal((await new StateStore(dir).getDocument()).receipts?.['first-window:soma-conversations'], 1)
  } finally { await rm(dir, { recursive: true, force: true }) }
})

await test('independent message edits merge and legacy settings do not transfer keys between endpoints', () => {
  const before = [{ ...snapshot('c'), messages: [{ id: 'm', text: 'original' }] }]
  const mine = [{ ...snapshot('c'), messages: [{ id: 'm', text: 'mine' }, { id: 'local', text: 'local' }] }]
  const theirs = [{ ...snapshot('c'), messages: [{ id: 'm', text: 'original' }, { id: 'remote', text: 'remote' }] }]
  const merged = mergeStateValue('soma-conversations', before, mine, theirs) as { messages: { id: string; text: string }[] }[]
  assert.deepEqual(merged[0].messages.map(item => item.id).sort(), ['local', 'm', 'remote'])
  assert.equal(merged[0].messages.find(item => item.id === 'm')?.text, 'mine')
  const settings = (baseUrl: string, apiKey: string) => ({ provider: 'responses', baseUrl, apiKey })
  assert.deepEqual(mergeStateValue('soma-service-settings', settings('https://a.test', 'old'), settings('https://a.test', 'changed'), settings('https://b.test', 'for-b')), settings('https://b.test', 'for-b'))
})

await test('cleared settings can be selected again while deleted entity IDs remain tombstoned', async () => {
  const dir = await temporary('soma-sync-settings-')
  const service = createSyncService(dir, [token])
  try {
    const config = connection(await origin(service))
    const values: StateValues = { 'soma-theme': 'dark' }
    let state = (await exchange(values, await connectSync(config))).state
    delete values['soma-theme']
    state = (await exchange(values, state)).state
    values['soma-theme'] = 'light'
    state = (await exchange(values, state)).state
    const other: StateValues = {}
    await exchange(other, await connectSync(config))
    assert.equal(other['soma-theme'], 'light')
    assert.ok(state.baseline['setting:theme'].version > 1)
  } finally { await close(service); await rm(dir, { recursive: true, force: true }) }
})

await test('deployment pairing generator creates private importable files and TLS trusts only the supplied certificate', async () => {
  const dir = await temporary('soma-sync-pairing-')
  let service: http.Server | undefined
  try {
    const cert = join(dir, 'server.crt')
    const key = join(dir, 'server.key')
    const generated = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-sha256', '-nodes', '-days', '1', '-keyout', key, '-out', cert, '-subj', '/CN=Soma Test', '-addext', 'subjectAltName=IP:127.0.0.1'], { encoding: 'utf8' })
    assert.equal(generated.status, 0, 'local TLS certificate generation must succeed')
    const certificate = await readFile(cert, 'utf8')
    const script = await readFile('scripts/deploy-sync.sh', 'utf8')
    const generator = script.match(/<<'PAIRING'\n([\s\S]*?)\nPAIRING/)?.[1]
    assert.ok(generator)
    const exported = { url: 'https://127.0.0.1:8943', tokens: [token, 'b'.repeat(64)], certificate }
    await writeFile(join(dir, 'export.json'), JSON.stringify(exported), { mode: 0o600 })
    const result = spawnSync(process.execPath, ['--input-type=module', '-', dir, '127.0.0.1'], { input: generator, encoding: 'utf8' })
    assert.equal(result.status, 0, 'local pairing generator must succeed')
    assert.equal(result.stdout, '', 'pairing secrets must not be logged')
    for (const index of [1, 2]) {
      const file = join(dir, `soma-sync-device-${index}.json`)
      const pairing = JSON.parse(await readFile(file, 'utf8'))
      assert.deepEqual(Object.keys(pairing).sort(), ['certificate', 'token', 'url'])
      assert.equal(validateConnection(pairing).token, exported.tokens[index - 1])
      assert.equal((await stat(file)).mode & 0o777, 0o600)
    }
    await assert.rejects(readFile(join(dir, 'export.json')))
    service = createSyncService(join(dir, 'remote'), [token], { key: await readFile(key), cert: await readFile(cert) })
    const url = (await origin(service)).replace('http:', 'https:')
    await connectSync({ ...connection(url), certificate })
    await assert.rejects(connectSync(connection(url)))
  } finally { if (service) await close(service); await rm(dir, { recursive: true, force: true }) }
})
