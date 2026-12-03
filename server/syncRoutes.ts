import type http from 'node:http'
import { STATE_KEYS, StateStore } from './state.ts'
import { connectSync, exchange, validateConnection } from './syncClient.ts'
import { mergeStateValue } from '../sync/merge.ts'
import { writeJson } from './sse.ts'

export function syncRoutes(store: StateStore, readJson: (req: http.IncomingMessage) => Promise<unknown>) {
  let active = false
  return async (req: http.IncomingMessage, res: http.ServerResponse, path: string): Promise<void> => {
    if (path === '/api/sync' && req.method === 'GET') {
      try {
        const { sync } = await store.getDocument()
        writeJson(res, 200, { configured: Boolean(sync), url: sync?.connection.url ?? '', lastSync: sync?.lastSync ?? null })
      } catch { writeJson(res, 500, { error: '无法读取同步设置。' }) }
      return
    }
    if (!(path === '/api/sync' && req.method === 'PUT') && !(path === '/api/sync/run' && req.method === 'POST')) {
      writeJson(res, 405, { error: '无效的同步操作。' })
      return
    }
    if (active) {
      writeJson(res, 409, { error: '同步正在进行。' })
      return
    }
    active = true
    try {
      const before = await store.getDocument()
      if (req.method === 'PUT') {
        const connection = validateConnection(await readJson(req))
        const sync = await connectSync(connection, before.sync)
        await store.update(current => ({ ...current, sync }))
        writeJson(res, 200, { configured: true, url: connection.url, lastSync: sync.lastSync ?? null })
        return
      }
      if (!before.sync) { writeJson(res, 200, { configured: false }); return }
      const values = structuredClone(before.values)
      const result = await exchange(values, before.sync)
      const merged = await store.update(current => {
        const next = { ...values }
        // Saves during the network exchange are rebased, never replaced by its old snapshot.
        for (const key of STATE_KEYS) {
          const value = mergeStateValue(key, before.values[key], current.values[key], values[key])
          if (value !== undefined && value !== null) next[key] = value
          else delete next[key]
        }
        return { ...current, values: next, sync: result.state }
      })
      writeJson(res, 200, { configured: true, values: merged.values, url: result.state.connection.url, lastSync: result.state.lastSync, conflicts: result.conflicts })
    } catch (error) {
      const message = error instanceof Error ? error.message : ''
      // Network exceptions may contain addresses; never return a raw response body or credentials.
      const readable = /^[\u3400-\u9fff]/.test(message)
      writeJson(res, 400, { error: readable ? message : '无法连接同步服务器。请检查地址、证书和网络。' })
    } finally { active = false }
  }
}
