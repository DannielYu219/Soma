import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { dirname, join, resolve } from 'node:path'
import http from 'node:http'
import { HttpError } from './types.ts'
import { writeJson } from './sse.ts'
import { mergeStateValue } from '../sync/merge.ts'
import type { SyncState } from './syncClient.ts'

export const STATE_KEYS = [
  'soma-service-profiles',
  'soma-service-settings',
  'soma-theme',
  'soma-conversations',
  'soma-active-conversation',
  'soma-projects',
] as const

export type StateKey = typeof STATE_KEYS[number]
export type StateValues = Partial<Record<StateKey, unknown>>
export type WriteReceipt = { writer: string; revision: number }
export type StateDocument = { values: StateValues; sync?: SyncState; initialized: boolean; receipts?: Record<string, number> }

const DEFAULT_DIR = resolve('.soma-data')
// Multiple app/store instances in one backend must share the same file queue.
const mutations = new Map<string, Promise<void>>()

export class StateStore {
  private readonly file: string

  constructor(directory = process.env.SOMA_DATA_DIR || DEFAULT_DIR) {
    this.file = join(resolve(directory), 'state.json')
  }

  async get(): Promise<StateValues> {
    return (await this.getDocument()).values
  }

  async getDocument(): Promise<StateDocument> {
    await mutations.get(this.file)
    return this.read()
  }

  async put(key: StateKey, value: unknown, previous?: { value: unknown }, receipt?: WriteReceipt): Promise<StateValues> {
    return (await this.update(document => {
      const receiptKey = receipt ? receipt.writer + ':' + key : ''
      if (receipt && (document.receipts?.[receiptKey] ?? 0) >= receipt.revision) return document
      const values = document.values
      const next = previous ? mergeStateValue(key, previous.value, value, values[key]) : value
      if (next === null || next === undefined) delete values[key]
      else values[key] = next
      if (receipt) document.receipts = { ...document.receipts, [receiptKey]: receipt.revision }
      return document
    })).values
  }

  update(change: (document: StateDocument) => StateDocument): Promise<StateDocument> {
    const operation = (mutations.get(this.file) ?? Promise.resolve()).then(async () => {
      const next = change(await this.read())
      next.initialized = true
      await this.write(next)
      return next
    })
    const settled = operation.then(() => undefined, () => undefined)
    mutations.set(this.file, settled)
    void settled.then(() => { if (mutations.get(this.file) === settled) mutations.delete(this.file) })
    return operation
  }

  private async read(): Promise<StateDocument> {
    try {
      const data: unknown = JSON.parse(await readFile(this.file, 'utf8'))
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid state file structure')
      const values = (data as { values?: unknown }).values
      if (!values || typeof values !== 'object' || Array.isArray(values)) throw new Error('Invalid state file structure')
      return { values: values as StateValues, sync: (data as { sync?: SyncState }).sync, receipts: (data as { receipts?: Record<string, number> }).receipts, initialized: true }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { values: {}, initialized: false }
      throw error
    }
  }

  private async write(document: StateDocument): Promise<void> {
    const directory = dirname(this.file)
    await mkdir(directory, { recursive: true, mode: 0o700 })
    await chmod(directory, 0o700)
    const temporary = join(directory, `.state-${randomUUID()}.tmp`)
    try {
      await writeFile(temporary, JSON.stringify({ version: 1, values: document.values, sync: document.sync, receipts: document.receipts }), { encoding: 'utf8', mode: 0o600, flag: 'wx' })
      await chmod(temporary, 0o600)
      await rename(temporary, this.file)
    } finally {
      await rm(temporary, { force: true })
    }
  }
}

export async function handleState(req: http.IncomingMessage, res: http.ServerResponse, store: StateStore): Promise<void> {
  try {
    if (req.method === 'GET') {
      const document = await store.getDocument()
      res.setHeader('x-soma-state-initialized', document.initialized ? '1' : '0')
      writeJson(res, 200, { version: 1, values: document.values })
      return
    }
    if (req.method !== 'PUT') {
      writeJson(res, 405, { error: { message: '这个接口只接受 GET 或 PUT。', type: 'method_not_allowed' } })
      return
    }
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of req) {
      const buffer = chunk as Buffer
      size += buffer.length
      if (size > 10 * 1024 * 1024) throw new HttpError(413, '请求体超过 10 MB。')
      chunks.push(buffer)
    }
    let body: unknown
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) }
    catch { throw new HttpError(400, '请求体不是合法的 JSON。') }
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, '请求体必须是 JSON 对象。')
    const { key, value } = body as Record<string, unknown>
    if (typeof key !== 'string' || !STATE_KEYS.includes(key as StateKey) || !Object.hasOwn(body, 'value')) {
      throw new HttpError(400, '键无效或缺少 value。')
    }
    const previous = Object.hasOwn(body, 'previous') ? { value: (body as Record<string, unknown>).previous } : undefined
    const { writer, revision } = body as Record<string, unknown>
    if ((writer !== undefined || revision !== undefined) && (typeof writer !== 'string' || !/^[A-Za-z0-9_-]{8,100}$/.test(writer) || !Number.isSafeInteger(revision) || Number(revision) < 1)) throw new HttpError(400, '写入标识无效。')
    const receipt = typeof writer === 'string' ? { writer, revision: Number(revision) } : undefined
    writeJson(res, 200, { version: 1, values: await store.put(key as StateKey, value, previous, receipt) })
  } catch (error) {
    const status = error instanceof HttpError ? error.status : 500
    writeJson(res, status, { error: { message: status === 500 ? '无法读取或保存状态。' : error instanceof Error ? error.message : '请求无效。' } })
  }
}
