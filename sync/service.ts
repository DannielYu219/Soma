import http from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { object, safeRecord } from './protocol.ts'
import { canonical } from './merge.ts'
import type { RecordChange } from './protocol.ts'

const MAX_RECORD_BYTES = 10 * 1024 * 1024
const digest = (value: string) => createHash('sha256').update(value).digest()

export function createSyncService(directory: string, tokens: string[], tls?: { key: Buffer; cert: Buffer }) {
  if (!tokens.length || tokens.some(token => typeof token !== 'string' || token.length < 32 || token.length > 512 || !/^[\x21-\x7e]+$/.test(token))) throw new Error('Configure at least one strong sync token')
  const credentials = tokens.map(token => digest('Bearer ' + token))
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  chmodSync(directory, 0o700)
  const file = join(directory, 'sync.sqlite')
  const db = new DatabaseSync(file)
  chmodSync(file, 0o600)
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS records (key TEXT PRIMARY KEY, version INTEGER NOT NULL UNIQUE, value TEXT);
    CREATE TABLE IF NOT EXISTS clock (id INTEGER PRIMARY KEY CHECK (id = 1), version INTEGER NOT NULL);
    INSERT OR IGNORE INTO clock VALUES (1, 0);
  `)
  db.prepare("INSERT OR IGNORE INTO metadata VALUES ('workspace', ?)").run(randomUUID())
  const workspace = String(db.prepare("SELECT value FROM metadata WHERE key = 'workspace'").get()!.value)
  const select = db.prepare('SELECT key, value, version FROM records WHERE key = ?')
  const scan = db.prepare('SELECT key, value, version FROM records WHERE version > ? ORDER BY version LIMIT 51')
  const advance = db.prepare('UPDATE clock SET version = version + 1 WHERE id = 1 RETURNING version')
  const write = db.prepare('INSERT INTO records VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, version = excluded.version')
  const row = (item: Record<string, unknown>): RecordChange => ({
    key: String(item.key), version: Number(item.version), value: safeRecord(String(item.key), item.value === null ? null : JSON.parse(String(item.value))),
  })
  function json(res: http.ServerResponse, status: number, value: unknown) {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(JSON.stringify(value))
  }

  async function handle(req: http.IncomingMessage, res: http.ServerResponse) {
    if (req.url === '/health' && req.method === 'GET') return json(res, 200, { service: 'soma-sync' })
    const supplied = digest(req.headers.authorization ?? '')
    if (!credentials.some(token => timingSafeEqual(token, supplied))) return json(res, 401, { error: '同步凭证无效。' })
    const url = new URL(req.url ?? '/', 'http://localhost')
    if (req.method === 'GET' && url.pathname === '/v1/sync/pull') {
      const after = Number(url.searchParams.get('after') ?? 0)
      if (!Number.isSafeInteger(after) || after < 0) return json(res, 400, { error: '无效的同步游标。' })
      const changes: RecordChange[] = []
      let bytes = 0
      let more = false
      for (const item of scan.iterate(after)) {
        const change = row(item)
        const size = Buffer.byteLength(JSON.stringify(change))
        if (changes.length === 50 || (changes.length > 0 && bytes + size > MAX_RECORD_BYTES)) { more = true; break }
        changes.push(change)
        bytes += size
      }
      return json(res, 200, { workspace, changes, more })
    }
    if (req.method !== 'POST' || url.pathname !== '/v1/sync/push') return json(res, 404, { error: '接口不存在。' })
    const chunks: Buffer[] = []
    let bytes = 0
    for await (const chunk of req) {
      bytes += chunk.length
      if (bytes > MAX_RECORD_BYTES) return json(res, 413, { error: '同步记录超过 10 MB。' })
      chunks.push(chunk)
    }
    let body: Record<string, unknown>
    try { body = object(JSON.parse(Buffer.concat(chunks).toString('utf8'))) }
    catch { return json(res, 400, { error: '无效的同步请求。' }) }
    if (body.workspace !== workspace) return json(res, 409, { error: '同步空间已变更。' })
    const { key, version, value } = body
    let encoded: string | null
    try {
      if (typeof key !== 'string' || !Number.isSafeInteger(version) || Number(version) < 0 || value === undefined) throw new Error('Invalid record')
      const sanitized = safeRecord(key, value)
      encoded = sanitized === null ? null : canonical(sanitized)
    } catch { return json(res, 400, { error: '无效的同步记录。' }) }
    db.exec('BEGIN IMMEDIATE')
    try {
      const existing = select.get(key as string)
      if (existing && canonical(row(existing).value) === canonical(encoded === null ? null : JSON.parse(encoded))) {
        db.exec('COMMIT')
        return json(res, 200, row(existing))
      }
      // Entity IDs cannot be revived by a stale device; cleared settings can be selected again.
      if (Number(existing?.version ?? 0) !== version || (existing?.value === null && value !== null && !(key as string).startsWith('setting:'))) {
        db.exec('COMMIT')
        return json(res, 409, existing ? row(existing) : { key, version: 0, value: null })
      }
      const next = Number(advance.get()!.version)
      write.run(key as string, next, encoded)
      db.exec('COMMIT')
      return json(res, 200, row({ key, value: encoded, version: next }))
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK')
      throw error
    }
  }

  const listener: http.RequestListener = (req, res) => void handle(req, res).catch(() => {
    if (!res.headersSent) json(res, 500, { error: '同步服务暂时无法处理请求。' })
    else res.end()
  })
  const server = tls ? createHttpsServer(tls, listener) : http.createServer(listener)
  server.on('close', () => db.close())
  return server
}

if (process.env.SOMA_SYNC_CONFIG && import.meta.url === pathToFileURL(resolve(process.argv[1] ?? '')).href) {
  process.umask(0o077)
  const cfg = JSON.parse(readFileSync(process.env.SOMA_SYNC_CONFIG, 'utf8'))
  const tls = cfg.key && cfg.cert ? { key: readFileSync(cfg.key), cert: readFileSync(cfg.cert) } : undefined
  const host = cfg.host || '127.0.0.1'
  if (!tls && !['127.0.0.1', '::1', 'localhost'].includes(host)) throw new Error('Non-loopback sync requires TLS')
  createSyncService(cfg.directory, cfg.tokens, tls).listen(cfg.port || 8943, host, () => console.log('Soma Sync ready'))
}
