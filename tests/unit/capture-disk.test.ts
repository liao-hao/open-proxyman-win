import { afterEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'node:fs'
import * as path from 'node:path'
import * as os from 'node:os'
import { CaptureStore } from '../../src/engine/capture'
import { DiskBodyStore } from '../../src/engine/body-store'

const directories: string[] = []
function directory(): string { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opx-capture-disk-test-')); directories.push(dir); return dir }
afterEach(() => { for (const dir of directories.splice(0)) { const resolved = path.resolve(dir); if (!resolved.startsWith(path.resolve(os.tmpdir()) + path.sep)) throw Error('Unexpected test cleanup directory'); fs.rmSync(resolved, { recursive: true, force: true }) } })
function store(options: { maxDiskBytes?: number; previewBytes?: number; maxTransactions?: number } = {}) {
  const removed: string[] = []
  return { capture: new CaptureStore({ rowsBatch() {}, removed(ids) { removed.push(...ids) }, reset() {}, breakpoint() {} }, { directory: directory(), previewBytes: 128, ...options }), removed }
}
function tx(capture: CaptureStore): string {
  return capture.createTransaction({ scheme: 'http', request: { method: 'POST', scheme: 'http', host: 'example.test', port: 80, path: '/body', httpVersion: '1.1', headers: [], bodySize: 0 } }).id
}

describe('disk-backed capture storage', () => {
  it('refuses export after capture decompression fails even if all written bytes fit on disk', async () => {
    const { capture } = store()
    const id = tx(capture)
    capture.update(id,{response:{status:200,statusMessage:'OK',httpVersion:'1.1',headers:[],bodySize:0}})
    capture.appendRawBody(id,'response',Buffer.from('prefix'))
    capture.markBodyIncomplete(id,'response','Capture decompression failed')
    capture.finishRawBody(id,'response')
    expect(capture.getDetail(id)?.response?.bodyStorage?.complete).toBe(false)
    await expect(capture.getDetailForExport(id)).rejects.toThrow('decompression failed')
    capture.setRequestBody(id,Buffer.from('complete request').toString('base64'),16)
    expect(Buffer.from((await capture.getDetailForExport(id,'request'))!.request.body!,'base64').toString()).toBe('complete request')
    capture.disposeStorage()
  })
  it('preserves complete disk bodies when relays update preview-bearing metadata', async () => {
    const { capture } = store({ previewBytes: 2 })
    const id = tx(capture)
    capture.setRequestBody(id, Buffer.from('full request').toString('base64'), 12)
    capture.update(id, { response: { status: 200, statusMessage: 'OK', httpVersion: '1.1', headers: [], bodySize: 0 } })
    capture.setResponseBody(id, Buffer.from('full response'))
    const current = capture.get(id)!
    capture.update(id, { request: { ...current.request, headers: [{ name: 'X-Test', value: 'edited' }] }, response: { ...current.response!, status: 201 } })
    const full = (await capture.getDetailForExport(id))!
    expect(Buffer.from(full.request.body!, 'base64').toString()).toBe('full request')
    expect(Buffer.from(full.response!.body!, 'base64').toString()).toBe('full response')
    capture.setRequestBody(id, undefined, 0)
    expect((await capture.getDetailForExport(id))!.request.body).toBeUndefined()
    capture.disposeStorage()
  })
  it('keeps previews bounded while a body above the previous 24 MiB limit exports byte-exactly', async () => {
    const { capture } = store({ previewBytes: 127 })
    const id = tx(capture)
    const chunk = Buffer.alloc(1024 * 1024, 0x57)
    capture.beginRawBody(id)
    for (let i = 0; i < 27; i++) capture.appendRawBody(id, 'request', chunk)
    capture.finishRawBody(id, 'request')
    const preview = capture.getDetail(id)!
    expect(Buffer.from(preview.request.body!, 'base64').length).toBe(127)
    expect(preview.request.bodySize).toBe(27 * chunk.length)
    expect(preview.request.bodyStorage).toMatchObject({ complete: true, previewTruncated: true, diskBacked: true })
    const exported = (await capture.getDetailForExport(id))!
    const body = Buffer.from(exported.request.body!, 'base64')
    expect(body.length).toBe(27 * chunk.length)
    expect(body.every(byte => byte === 0x57)).toBe(true)
    expect(exported.request.bodyStorage?.previewTruncated).toBe(false)
    capture.disposeStorage()
  })

  it('reports quota exhaustion and refuses to export a misleading partial body', async () => {
    const { capture } = store({ maxDiskBytes: 5 })
    const id = tx(capture)
    capture.appendRawBody(id, 'request', Buffer.from('abc'))
    capture.appendRawBody(id, 'request', Buffer.from('def'))
    capture.finishRawBody(id, 'request')
    expect(capture.getDetail(id)?.request.bodyStorage).toMatchObject({ complete: false, bytes: 6, capturedBytes: 3 })
    expect(capture.get(id)?.notes?.join('\n')).toContain('disk budget exceeded')
    await expect(capture.getDetailForExport(id)).rejects.toThrow('disk budget exceeded')
    capture.disposeStorage()
  })

  it('replaces edited bodies without concatenating old disk content, in both directions', async () => {
    const { capture } = store({ previewBytes: 2 })
    const id = tx(capture)
    capture.setRequestBody(id, Buffer.from('old').toString('base64'), 3)
    capture.setRequestBody(id, Buffer.from('new-request').toString('base64'), 11)
    capture.update(id, { response: { status: 200, statusMessage: 'OK', httpVersion: '1.1', headers: [], bodySize: 0 } })
    capture.setResponseBody(id, Buffer.from('first-response'))
    capture.setResponseBody(id, Buffer.from('new-response'))
    const full = (await capture.getDetailForExport(id))!
    expect(Buffer.from(full.request.body!, 'base64').toString()).toBe('new-request')
    expect(Buffer.from(full.response!.body!, 'base64').toString()).toBe('new-response')
    capture.disposeStorage()
  })

  it('reclaims deleted disk bytes and preserves user-marked rows at the configured transaction limit', async () => {
    const { capture, removed } = store({ maxTransactions: 2, maxDiskBytes: 10 })
    const first = tx(capture)
    capture.update(first, { pinned: true })
    capture.setRequestBody(first, Buffer.from('abc').toString('base64'), 3)
    const second = tx(capture)
    capture.setRequestBody(second, Buffer.from('12345').toString('base64'), 5)
    const third = tx(capture)
    expect(removed).toContain(second)
    expect(capture.get(first)).toBeDefined()
    capture.setRequestBody(third, Buffer.from('abcde').toString('base64'), 5)
    expect(Buffer.from((await capture.getDetailForExport(first))!.request.body!, 'base64').toString()).toBe('abc')
    expect(Buffer.from((await capture.getDetailForExport(third))!.request.body!, 'base64').toString()).toBe('abcde')
    capture.disposeStorage()
  })

  it('keeps saved disk bodies across clear and deletes ordinary bodies', async () => {
    const { capture } = store()
    const keep = tx(capture), drop = tx(capture)
    capture.update(keep, { saved: true })
    capture.setRequestBody(keep, Buffer.from('keep').toString('base64'), 4)
    capture.setRequestBody(drop, Buffer.from('drop').toString('base64'), 4)
    capture.clear(false)
    expect(capture.get(drop)).toBeUndefined()
    expect(Buffer.from((await capture.getDetailForExport(keep))!.request.body!, 'base64').toString()).toBe('keep')
    capture.disposeStorage()
  })

  it('leaves the in-memory preview available and reports filesystem write failure', async () => {
    const dir = directory()
    const capture = new CaptureStore({ rowsBatch() {}, removed() {}, reset() {}, breakpoint() {} }, { directory: dir, previewBytes: 10 })
    const session = fs.readdirSync(dir).find(name => name.startsWith('session-'))!
    const sessionPath = path.join(dir, session)
    fs.unlinkSync(path.join(sessionPath, 'owner.json'))
    fs.rmdirSync(sessionPath)
    const id = tx(capture)
    capture.appendRawBody(id, 'request', Buffer.from('recoverable'))
    capture.finishRawBody(id, 'request')
    expect(Buffer.from(capture.getDetail(id)!.request.body!, 'base64').toString()).toBe('recoverabl')
    await expect(capture.getDetailForExport(id)).rejects.toThrow('could not be written')
    expect(capture.getDetail(id)!.request.bodyStorage?.complete).toBe(false)
    capture.disposeStorage()
  })

  it('coalesces buffered async writes, preserves 0o600 permissions, and keeps read-after-write consistency', async () => {
    const dir = directory()
    const bodyStore = new DiskBodyStore(dir, 10 * 1024 * 1024, {
      flushThresholdBytes: 64 * 1024,
      flushDelayMs: 500
    })

    // Append multiple small chunks below flushThresholdBytes: data is still buffered in memory
    const chunks = [Buffer.from('hello-'), Buffer.from('buffered-'), Buffer.from('world!')]
    for (const chunk of chunks) bodyStore.append('tx1', 'response', chunk)

    // Synchronous readPrefix must see buffered bytes immediately before flush
    expect(bodyStore.readPrefix('tx1', 'response', 5)?.toString()).toBe('hello')
    expect(bodyStore.readPrefix('tx1', 'response', 100)?.toString()).toBe('hello-buffered-world!')

    // Async read() flushes pending buffers and returns exact full content
    const full = await bodyStore.read('tx1', 'response')
    expect(full?.toString()).toBe('hello-buffered-world!')

    // Append more chunks crossing the threshold and verify readChunks() + readPrefix()
    const extra = Buffer.alloc(70 * 1024, 0x41)
    bodyStore.append('tx1', 'response', extra)
    expect(bodyStore.readPrefix('tx1', 'response', 25)?.toString()).toBe('hello-buffered-world!AAAA')

    const streamed: Buffer[] = []
    for await (const part of bodyStore.readChunks('tx1', 'response')) streamed.push(part)
    const combined = Buffer.concat(streamed)
    expect(combined.length).toBe('hello-buffered-world!'.length + extra.length)
    expect(combined.subarray(0, 21).toString()).toBe('hello-buffered-world!')
    expect(combined.subarray(21).every((b) => b === 0x41)).toBe(true)

    // Verify 0o600 permissions on POSIX
    if (process.platform !== 'win32') {
      const session = fs.readdirSync(dir).find((name) => name.startsWith('session-'))!
      const bodyFile = fs.readdirSync(path.join(dir, session)).find((name) => name.endsWith('.body'))!
      const mode = fs.statSync(path.join(dir, session, bodyFile)).mode & 0o777
      expect(mode).toBe(0o600)
    }

    await bodyStore.close()
    // Session directory should be cleanly removed after close()
    expect(fs.readdirSync(dir)).toEqual([])
  })

  it('marks capture incomplete when global pending-write cap is exceeded', async () => {
    const dir = directory()
    const bodyStore = new DiskBodyStore(dir, 10 * 1024 * 1024, {
      flushThresholdBytes: 1024 * 1024,
      maxPendingBytes: 16,
      flushDelayMs: 500
    })

    const s1 = bodyStore.append('tx1', 'request', Buffer.from('0123456789')) // 10 bytes
    expect(s1.complete).toBe(true)
    const s2 = bodyStore.append('tx1', 'request', Buffer.from('abcdefghij')) // +10 > 16 cap
    expect(s2.complete).toBe(false)
    expect(s2.error).toContain('write queue exceeded')
    expect(s2.capturedBytes).toBe(10)
    expect(s2.bytes).toBe(20)
    await expect(bodyStore.read('tx1', 'request')).rejects.toThrow('write queue exceeded')

    await bodyStore.close()
  })

  it('cleanly cancels and unlinks files on remove/replace/clearExcept/close with buffered or in-flight writes', async () => {
    const dir = directory()
    const bodyStore = new DiskBodyStore(dir, 10 * 1024 * 1024, {
      flushThresholdBytes: 32 * 1024,
      flushDelayMs: 500
    })

    // Trigger in-flight async flush on tx-drop and buffered write on tx-keep
    bodyStore.append('tx-drop', 'response', Buffer.alloc(64 * 1024, 0x62))
    bodyStore.append('tx-keep', 'response', Buffer.from('keep-me'))
    bodyStore.replace('tx-keep', 'response', Buffer.from('replaced-value'))
    bodyStore.clearExcept(new Set(['tx-keep']))

    expect(await bodyStore.read('tx-drop', 'response')).toBeUndefined()
    expect((await bodyStore.read('tx-keep', 'response'))?.toString()).toBe('replaced-value')

    // Remove tx-keep and close cleanly
    bodyStore.remove('tx-keep')
    await bodyStore.close()
    expect(fs.readdirSync(dir)).toEqual([])
  })

  it('streams disk-backed appendBody with exact base64 previews and short-circuits once previewBytes is full', async () => {
    const { capture } = store({ previewBytes: 16 })
    const id = tx(capture)
    capture.update(id, { response: { status: 200, statusMessage: 'OK', httpVersion: '1.1', headers: [], bodySize: 0 } })

    // Non-3-byte-aligned chunks up to and beyond previewBytes (16)
    const initialChunks = [Buffer.from('a'), Buffer.from('bc'), Buffer.from('defg'), Buffer.from('hijkl'), Buffer.from('mnopqrstuv')]
    const fullParts: Buffer[] = [...initialChunks]
    let received = 0
    for (const chunk of initialChunks) {
      received += chunk.length
      capture.appendBody(id, 'response', chunk, received)
      const expectedSoFar = Buffer.concat(fullParts.slice(0, initialChunks.indexOf(chunk) + 1)).subarray(0, 16)
      expect(Buffer.from(capture.get(id)!.response!.body!, 'base64').equals(expectedSoFar)).toBe(true)
    }

    const previewAtCap = capture.get(id)!.response!.body!
    expect(Buffer.from(previewAtCap, 'base64').toString()).toBe('abcdefghijklmnop')

    // Once preview is full, subsequent chunks must short-circuit without calling Buffer.from(..., 'base64')
    const fromSpy = vi.spyOn(Buffer, 'from')
    try {
      for (let i = 0; i < 100; i++) {
        const extra = Buffer.alloc(1024, 0x5a)
        fullParts.push(extra)
        received += extra.length
        capture.appendBody(id, 'response', extra, received)
      }
      const base64DecodeCalls = fromSpy.mock.calls.filter((args) => args[1] === 'base64')
      expect(base64DecodeCalls).toHaveLength(0)
    } finally {
      fromSpy.mockRestore()
    }

    // Preview string is unchanged, bodySize reflects total bytes, and full export matches byte-for-byte
    expect(capture.get(id)!.response!.body).toBe(previewAtCap)
    expect(capture.get(id)!.response!.bodySize).toBe(received)
    capture.setState(id, 'complete')

    const exported = (await capture.getDetailForExport(id))!
    expect(Buffer.from(exported.response!.body!, 'base64').equals(Buffer.concat(fullParts))).toBe(true)
    capture.disposeStorage()
  })
})
