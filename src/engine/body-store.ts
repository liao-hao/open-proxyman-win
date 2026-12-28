import * as fs from 'node:fs'
import * as path from 'node:path'
import * as crypto from 'node:crypto'

type Direction = 'request' | 'response'
interface StoredBody {
  id: string
  direction: Direction
  file: string
  /** Total accepted bytes (writtenBytes + inFlightBytes + queuedBytes). */
  bytes: number
  /** Total bytes passed to append() (including rejected bytes). */
  received: number
  /** Bytes confirmed written to disk. */
  writtenBytes: number
  /** Queued buffers waiting to be flushed to disk. */
  queue: Buffer[]
  /** Total byte length of buffers in `queue`. */
  queuedBytes: number
  /** Buffers currently in-flight in an active async write. */
  inFlightChunks: Buffer[]
  /** Total byte length of buffers in `inFlightChunks`. */
  inFlightBytes: number
  handle: fs.promises.FileHandle | null
  flushPromise: Promise<void> | null
  closingPromise: Promise<void> | null
  deferredFlush: NodeJS.Timeout | null
  finished: boolean
  closeAfterFlush: boolean
  removed: boolean
  error?: string
}
export interface StoredBodyState {
  diskBacked: boolean
  bytes: number
  capturedBytes: number
  complete: boolean
  previewTruncated: boolean
  error?: string
}
export interface DiskBodyStoreOptions {
  /** Coalesce chunks in memory until reaching this threshold before flushing (default 128 KiB). */
  flushThresholdBytes?: number
  /** Global cap on queued + in-flight bytes across all bodies (default 64 MiB). */
  maxPendingBytes?: number
  /** Maximum number of concurrently open file handles (default 64). */
  maxOpenHandles?: number
  /** Delay before flushing sub-threshold buffers when finish() has not been called yet (default 50 ms). */
  flushDelayMs?: number
  /** Optional callback invoked when an asynchronous disk write fails. */
  onError?: (id: string, direction: Direction, state: StoredBodyState) => void
}

const DEFAULT_FLUSH_THRESHOLD_BYTES = 128 * 1024
const DEFAULT_MAX_PENDING_BYTES = 64 * 1024 * 1024
const DEFAULT_MAX_OPEN_HANDLES = 64
const DEFAULT_FLUSH_DELAY_MS = 50
const MAX_WRITEV_BUFFERS = 64

/** Owns only its newly-created session directory. Body paths never cross IPC. */
export class DiskBodyStore {
  private entries = new Map<string, StoredBody>()
  private openHandles = new Set<StoredBody>()
  private pendingCleanups = new Set<Promise<void>>()
  private used = 0
  private pendingBytes = 0
  private disposed = false
  private readonly sessionDir: string
  private readonly flushThresholdBytes: number
  private readonly maxPendingBytes: number
  private readonly maxOpenHandles: number
  private readonly flushDelayMs: number
  private readonly onError?: (id: string, direction: Direction, state: StoredBodyState) => void

  constructor(directory: string, private limit = 4 * 1024 * 1024 * 1024, options?: DiskBodyStoreOptions) {
    this.flushThresholdBytes = Number.isSafeInteger(options?.flushThresholdBytes) && options!.flushThresholdBytes! > 0
      ? options!.flushThresholdBytes!
      : DEFAULT_FLUSH_THRESHOLD_BYTES
    this.maxPendingBytes = Number.isSafeInteger(options?.maxPendingBytes) && options!.maxPendingBytes! > 0
      ? options!.maxPendingBytes!
      : DEFAULT_MAX_PENDING_BYTES
    this.maxOpenHandles = Number.isSafeInteger(options?.maxOpenHandles) && options!.maxOpenHandles! > 0
      ? options!.maxOpenHandles!
      : DEFAULT_MAX_OPEN_HANDLES
    this.flushDelayMs = Number.isSafeInteger(options?.flushDelayMs) && options!.flushDelayMs! >= 0
      ? options!.flushDelayMs!
      : DEFAULT_FLUSH_DELAY_MS
    this.onError = options?.onError
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
    this.cleanOrphanedSessions(directory)
    this.sessionDir = fs.mkdtempSync(path.join(directory, 'session-'))
    fs.writeFileSync(path.join(this.sessionDir, 'owner.json'), JSON.stringify({ owner: 'OpenProxymanCaptureBodyStore', pid: process.pid }), { mode: 0o600 })
  }

  private cleanOrphanedSessions(directory: string): void {
    const root = path.resolve(directory)
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^session-[a-zA-Z0-9]{6}$/.test(entry.name)) continue
      const candidate = path.resolve(root, entry.name)
      if (!candidate.startsWith(root + path.sep)) continue
      try {
        const marker = JSON.parse(fs.readFileSync(path.join(candidate, 'owner.json'), 'utf8'))
        if (marker.owner !== 'OpenProxymanCaptureBodyStore' || !Number.isSafeInteger(marker.pid) || marker.pid < 1) continue
        let alive = true
        try { process.kill(marker.pid, 0) } catch (error) { alive = (error as NodeJS.ErrnoException).code !== 'ESRCH' }
        if (alive) continue
        const files = fs.readdirSync(candidate)
        if (files.some(name => name !== 'owner.json' && !/^[a-f0-9]{64}\.body$/.test(name))) continue
        // Only delete known owned leaves; never recurse or follow a directory.
        for (const name of files) if (fs.lstatSync(path.join(candidate, name)).isFile()) fs.unlinkSync(path.join(candidate, name))
        fs.rmdirSync(candidate)
      } catch { /* ambiguous ownership, active/locked file or filesystem error: leave untouched */ }
    }
  }

  setLimit(bytes: number): void { if (Number.isSafeInteger(bytes) && bytes > 0) this.limit = bytes }
  markIncomplete(id: string, direction: Direction, error: string): void {
    const item = this.item(id, direction)
    item.error = error
    this.finish(id, direction)
  }
  private key(id: string, direction: Direction): string { return `${id}:${direction}` }
  private item(id: string, direction: Direction): StoredBody {
    const key = this.key(id, direction)
    let item = this.entries.get(key)
    if (!item) {
      item = {
        id,
        direction,
        file: path.join(this.sessionDir, crypto.randomBytes(32).toString('hex') + '.body'),
        bytes: 0,
        received: 0,
        writtenBytes: 0,
        queue: [],
        queuedBytes: 0,
        inFlightChunks: [],
        inFlightBytes: 0,
        handle: null,
        flushPromise: null,
        closingPromise: null,
        deferredFlush: null,
        finished: false,
        closeAfterFlush: false,
        removed: false
      }
      this.entries.set(key, item)
    }
    return item
  }

  private buildState(item: StoredBody, previewBytes = Number.MAX_SAFE_INTEGER): StoredBodyState {
    return {
      diskBacked: true,
      bytes: item.received,
      capturedBytes: item.bytes,
      complete: !item.error && item.bytes === item.received,
      previewTruncated: item.bytes > previewBytes,
      ...(item.error ? { error: item.error } : {})
    }
  }

  private cancelDeferredFlush(item: StoredBody): void {
    if (item.deferredFlush) {
      clearTimeout(item.deferredFlush)
      item.deferredFlush = null
    }
  }

  private evictIdleHandles(exclude?: StoredBody): void {
    if (this.openHandles.size < this.maxOpenHandles) return
    for (const candidate of this.openHandles) {
      if (this.openHandles.size < this.maxOpenHandles) break
      if (candidate === exclude || candidate.flushPromise || !candidate.handle) continue
      void this.closeHandle(candidate)
    }
  }

  private closeHandle(item: StoredBody): Promise<void> {
    const handle = item.handle
    if (!handle) return item.closingPromise ?? Promise.resolve()
    item.handle = null
    this.openHandles.delete(item)
    const closing = handle.close().catch(() => {}).finally(() => {
      if (item.closingPromise === closing) item.closingPromise = null
    })
    item.closingPromise = closing
    return closing
  }

  private trackCleanup(promise: Promise<void>): void {
    this.pendingCleanups.add(promise)
    void promise.finally(() => {
      this.pendingCleanups.delete(promise)
      if (this.disposed && this.pendingCleanups.size === 0) this.tryRemoveSessionDir()
    })
  }

  private unlinkRemovedItem(item: StoredBody): void {
    const cleanup = fs.promises.rm(item.file, { force: true }).catch(() => {})
    this.trackCleanup(cleanup)
  }

  private async writeBatch(handle: fs.promises.FileHandle, batch: Buffer[], batchBytes: number): Promise<void> {
    if (batch.length === 1 || batch.length > MAX_WRITEV_BUFFERS) {
      const buf = batch.length === 1 ? batch[0] : Buffer.concat(batch, batchBytes)
      let offset = 0
      while (offset < buf.length) {
        const { bytesWritten } = await handle.write(buf, offset, buf.length - offset)
        if (bytesWritten === 0) throw new Error('Short write (0 bytes written)')
        offset += bytesWritten
      }
      return
    }
    let idx = 0
    let offset = 0
    while (idx < batch.length) {
      const slice = offset === 0 ? batch.slice(idx) : [batch[idx].subarray(offset), ...batch.slice(idx + 1)]
      const { bytesWritten } = await handle.writev(slice)
      if (bytesWritten === 0) throw new Error('Short write (0 bytes written)')
      let remaining = bytesWritten
      while (remaining > 0 && idx < batch.length) {
        const avail = batch[idx].length - offset
        if (remaining >= avail) {
          remaining -= avail
          idx++
          offset = 0
        } else {
          offset += remaining
          remaining = 0
        }
      }
    }
  }

  private startFlush(item: StoredBody): Promise<void> {
    this.cancelDeferredFlush(item)
    if (item.flushPromise) return item.flushPromise
    const promise = this.drainItem(item)
    item.flushPromise = promise
    this.trackCleanup(promise)
    return promise
  }

  private async drainItem(item: StoredBody): Promise<void> {
    let writeFailed = false
    try {
      if (item.closingPromise) await item.closingPromise
      while (!item.removed && item.queue.length > 0) {
        if (!item.handle) {
          this.evictIdleHandles(item)
          const handle = await fs.promises.open(item.file, 'a', 0o600)
          if (item.removed) {
            await handle.close().catch(() => {})
            break
          }
          item.handle = handle
          this.openHandles.add(item)
        }
        const batch = item.queue
        const batchBytes = item.queuedBytes
        item.queue = []
        item.queuedBytes = 0
        item.inFlightChunks = batch
        item.inFlightBytes = batchBytes
        try {
          await this.writeBatch(item.handle, batch, batchBytes)
          item.writtenBytes += batchBytes
        } finally {
          item.inFlightChunks = []
          item.inFlightBytes = 0
          this.pendingBytes = Math.max(0, this.pendingBytes - batchBytes)
        }
      }
    } catch (error) {
      writeFailed = true
      if (!item.removed) {
        const droppedQueue = item.queuedBytes
        item.queue = []
        item.queuedBytes = 0
        this.pendingBytes = Math.max(0, this.pendingBytes - droppedQueue)
        // A failing write may already have persisted a prefix (for example
        // ENOSPC). Charge those bytes even though the export is now refused.
        let actual = item.writtenBytes
        try {
          const stat = item.handle ? await item.handle.stat() : await fs.promises.stat(item.file)
          actual = stat.size
        } catch { /* no file was created */ }
        this.used = Math.max(0, this.used + (actual - item.bytes))
        item.bytes = actual
        item.writtenBytes = actual
        item.error = `Capture body could not be written: ${(error as Error).message}`
        this.onError?.(item.id, item.direction, this.buildState(item))
      }
    } finally {
      if (item.handle && (item.removed || writeFailed || item.finished || item.closeAfterFlush || item.error)) {
        await this.closeHandle(item)
      }
      item.closeAfterFlush = false
      item.flushPromise = null
      if (item.removed) {
        this.unlinkRemovedItem(item)
      } else if (!writeFailed && item.queue.length > 0 && (item.queuedBytes >= this.flushThresholdBytes || item.finished)) {
        this.startFlush(item)
      }
    }
  }

  private async flushItem(item: StoredBody): Promise<void> {
    this.cancelDeferredFlush(item)
    while (!item.removed && (item.flushPromise || item.queue.length > 0)) {
      if (item.flushPromise) await item.flushPromise
      else if (item.queue.length > 0) await this.startFlush(item)
    }
    if (item.closingPromise) await item.closingPromise
  }

  append(id: string, direction: Direction, chunk: Buffer): StoredBodyState {
    const item = this.item(id, direction)
    item.received += chunk.length
    if (!item.error && chunk.length > 0) {
      if (this.disposed) {
        item.error = 'Capture body could not be written: store is closed'
      } else if (this.used + chunk.length > this.limit) {
        item.error = `Capture disk budget exceeded (${this.limit} bytes); body export is incomplete`
      } else if (this.pendingBytes + chunk.length > this.maxPendingBytes) {
        item.error = `Capture write queue exceeded (${this.maxPendingBytes} bytes); body export is incomplete`
      } else {
        item.finished = false
        // Copy chunk: caller buffers (e.g. stream/zlib outputs) may be reused.
        item.queue.push(Buffer.from(chunk))
        item.queuedBytes += chunk.length
        item.bytes += chunk.length
        this.used += chunk.length
        this.pendingBytes += chunk.length
        if (item.queuedBytes >= this.flushThresholdBytes) {
          this.startFlush(item)
        } else if (!item.flushPromise && !item.deferredFlush) {
          item.deferredFlush = setTimeout(() => {
            item.deferredFlush = null
            if (!item.removed && item.queue.length > 0) {
              item.closeAfterFlush = true
              this.startFlush(item)
            }
          }, this.flushDelayMs)
          item.deferredFlush.unref?.()
        }
      }
    }
    return this.buildState(item)
  }

  /** Flush buffered writes for one side and close its file handle once drained. */
  finish(id: string, direction: Direction): void {
    const item = this.entries.get(this.key(id, direction))
    if (!item || item.removed) return
    item.finished = true
    this.cancelDeferredFlush(item)
    if (item.queue.length > 0) {
      this.startFlush(item)
    } else if (!item.flushPromise && item.handle) {
      const closing = this.closeHandle(item)
      this.trackCleanup(closing)
    }
  }

  replace(id: string, direction: Direction, bytes: Buffer): StoredBodyState {
    this.removeSide(id, direction)
    const state = this.append(id, direction, bytes)
    this.finish(id, direction)
    return state
  }

  state(id: string, direction: Direction, previewBytes = Number.MAX_SAFE_INTEGER): StoredBodyState | undefined {
    const item = this.entries.get(this.key(id, direction))
    if (!item) return undefined
    return this.buildState(item, previewBytes)
  }

  async flush(): Promise<void> {
    const items = [...this.entries.values()]
    await Promise.all(items.map((item) => this.flushItem(item)))
  }

  async read(id: string, direction: Direction): Promise<Buffer | undefined> {
    const key = this.key(id, direction)
    const item = this.entries.get(key)
    if (!item) return undefined
    await this.flushItem(item)
    if (item.removed || this.entries.get(key) !== item) return undefined
    if (item.error || item.bytes !== item.received) throw new Error(item.error || 'Captured body is incomplete')
    if (!item.bytes) return Buffer.alloc(0)
    return fs.promises.readFile(item.file)
  }

  /** Full-body searches stream from disk instead of loading every body into memory. */
  async *readChunks(id: string, direction: Direction): AsyncGenerator<Buffer> {
    const key = this.key(id, direction)
    const item = this.entries.get(key)
    if (!item) return
    await this.flushItem(item)
    if (item.removed || this.entries.get(key) !== item) return
    if (item.error) throw new Error(item.error)
    if (!item.bytes) return
    for await (const chunk of fs.createReadStream(item.file, { highWaterMark: 64 * 1024 })) yield chunk as Buffer
  }

  readPrefix(id: string, direction: Direction, maxBytes: number): Buffer | undefined {
    const item = this.entries.get(this.key(id, direction))
    if (!item) return undefined
    const target = Math.min(Math.max(0, maxBytes), item.bytes)
    if (target === 0) return Buffer.alloc(0)
    const out = Buffer.allocUnsafe(target)
    let copied = 0
    if (item.writtenBytes > 0) {
      const toRead = Math.min(target, item.writtenBytes)
      const fd = fs.openSync(item.file, 'r')
      try { copied = fs.readSync(fd, out, 0, toRead, 0) }
      finally { fs.closeSync(fd) }
    }
    for (const chunk of item.inFlightChunks) {
      if (copied >= target) break
      const take = Math.min(chunk.length, target - copied)
      chunk.copy(out, copied, 0, take)
      copied += take
    }
    for (const chunk of item.queue) {
      if (copied >= target) break
      const take = Math.min(chunk.length, target - copied)
      chunk.copy(out, copied, 0, take)
      copied += take
    }
    return copied === target ? out : out.subarray(0, copied)
  }

  private removeSide(id: string, direction: Direction): void {
    const key = this.key(id, direction), item = this.entries.get(key)
    if (!item) return
    item.removed = true
    this.cancelDeferredFlush(item)
    if (item.queuedBytes > 0) {
      this.pendingBytes = Math.max(0, this.pendingBytes - item.queuedBytes)
      item.queue = []
      item.queuedBytes = 0
    }
    this.entries.delete(key)
    if (item.flushPromise || item.handle || item.closingPromise) {
      // Active write or open handle: reclaim quota now and unlink once closed.
      this.used = Math.max(0, this.used - item.bytes)
      if (!item.flushPromise) {
        const cleanup = this.closeHandle(item).then(() => fs.promises.rm(item.file, { force: true }).catch(() => {}))
        this.trackCleanup(cleanup)
      }
      return
    }
    if (item.writtenBytes === 0) {
      this.used = Math.max(0, this.used - item.bytes)
      return
    }
    let removed = false
    try { fs.rmSync(item.file, { force: true }); removed = true } catch { /* failed cleanup remains charged to this session's disk quota */ }
    if (removed) this.used = Math.max(0, this.used - item.bytes)
  }

  remove(id: string): void { this.removeSide(id, 'request'); this.removeSide(id, 'response') }
  clearExcept(ids: Set<string>): void {
    for (const key of [...this.entries.keys()]) {
      const split = key.lastIndexOf(':')
      const id = key.slice(0, split)
      if (!ids.has(id)) this.remove(id)
    }
  }

  private tryRemoveSessionDir(): void {
    // No recursive deletion: only this owned empty session directory is removed.
    try {
      const files = fs.readdirSync(this.sessionDir)
      if (files.length === 1 && files[0] === 'owner.json') fs.unlinkSync(path.join(this.sessionDir, 'owner.json'))
      fs.rmdirSync(this.sessionDir)
    } catch { /* files with a cleanup error remain on disk */ }
  }

  /** Asynchronously close all open handles, wait for pending I/O, and clean up. */
  async close(): Promise<void> {
    this.disposed = true
    this.clearExcept(new Set())
    while (this.pendingCleanups.size > 0) {
      await Promise.allSettled([...this.pendingCleanups])
    }
    this.tryRemoveSessionDir()
  }

  dispose(): void {
    this.disposed = true
    this.clearExcept(new Set())
    if (this.pendingCleanups.size === 0) this.tryRemoveSessionDir()
  }
}
