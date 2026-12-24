import crypto from 'node:crypto'

import nock from 'nock'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

import type { BlobResult } from '../../../lib/blob.mts'

const BLOB_HOST = 'https://socketusercontent.com'

function qHash(body: string): string {
  return `Q${crypto.hash('sha256', body, 'base64url')}`
}

beforeEach(() => {
  vi.stubEnv('SOCKET_BLOB_CACHE_BYTES', undefined)
  vi.stubEnv('SOCKET_BYPASS_HEADER_NAME', undefined)
  vi.stubEnv('SOCKET_BYPASS_HEADER_VALUE', undefined)
  nock.disableNetConnect()
})

afterEach(() => {
  vi.unstubAllEnvs()
  nock.cleanAll()
  nock.enableNetConnect()
})

// Import a fresh blob-cache module (empty cache) with the cap configured. The
// cap is read at import time, so it must be set before the dynamic import.
async function freshCache(capBytes?: number | undefined) {
  if (capBytes !== undefined) {
    vi.stubEnv('SOCKET_BLOB_CACHE_BYTES', String(capBytes))
  }
  vi.resetModules()
  return import('../../../lib/blob-cache.mts')
}

describe('blobWeight', () => {
  test('weighs UTF-8 byte length plus fixed overhead', async () => {
    const { blobWeight } = await freshCache()
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test double / fixture cast: the mock provides only the members the code under test touches.
    const blob = { text: 'abc', binary: false } as BlobResult
    expect(blobWeight(blob)).toBe(Buffer.byteLength('abc', 'utf8') + 512)
  })
})

describe('getOrFetchBlob', () => {
  test('fetches once then serves from cache (no second request)', async () => {
    const { getOrFetchBlob } = await freshCache()
    // A single interceptor: a second network hit would throw under
    // disableNetConnect, proving the second call was served from cache.
    nock(BLOB_HOST)
      .get(`/blob/${qHash('cached body')}`)
      .reply(200, 'cached body', { 'content-type': 'text/plain' })

    const first = await getOrFetchBlob(qHash('cached body'))
    const second = await getOrFetchBlob(qHash('cached body'))
    expect(first.text).toBe('cached body')
    expect(second).toBe(first)
  })

  test('coalesces concurrent misses onto one fetch', async () => {
    const { getOrFetchBlob } = await freshCache()
    nock(BLOB_HOST)
      .get(`/blob/${qHash('shared')}`)
      .reply(200, 'shared', { 'content-type': 'text/plain' })

    const { 0: a, 1: b } = await Promise.all([
      getOrFetchBlob(qHash('shared')),
      getOrFetchBlob(qHash('shared')),
    ])
    expect(a.text).toBe('shared')
    expect(b).toBe(a)
  })

  test('does not cache a blob larger than the whole cache', async () => {
    const { getOrFetchBlob } = await freshCache(600)
    // 'a'.repeat(200) -> weight 200 + 512 = 712 > 600 cap, so it is returned
    // but never stored; a second call must hit the network again.
    nock(BLOB_HOST)
      .get(`/blob/${qHash('a'.repeat(200))}`)
      .twice()
      .reply(200, 'a'.repeat(200), { 'content-type': 'text/plain' })

    const first = await getOrFetchBlob(qHash('a'.repeat(200)))
    const second = await getOrFetchBlob(qHash('a'.repeat(200)))
    expect(first.text).toBe('a'.repeat(200))
    expect(second.text).toBe('a'.repeat(200))
    expect(nock.isDone()).toBe(true)
  })

  test('evicts the oldest entry once the cap is exceeded', async () => {
    // Cap fits exactly one ~513-byte entry, so adding a second evicts the
    // first. Re-fetching the first must hit the network again.
    const { getOrFetchBlob } = await freshCache(560)
    nock(BLOB_HOST)
      .get(`/blob/${qHash('x')}`)
      .twice()
      .reply(200, 'x', { 'content-type': 'text/plain' })
    nock(BLOB_HOST)
      .get(`/blob/${qHash('y')}`)
      .reply(200, 'y', { 'content-type': 'text/plain' })

    await getOrFetchBlob(qHash('x'))
    await getOrFetchBlob(qHash('y'))
    // 'x' was evicted by 'y', so this re-fetches 'x' (its second interceptor).
    await getOrFetchBlob(qHash('x'))
    expect(nock.isDone()).toBe(true)
  })
})

describe('WAF bypass header', () => {
  test('sends the configured bypass header on every blob request', async () => {
    vi.stubEnv('SOCKET_BYPASS_HEADER_NAME', 'x-waf-bypass')
    vi.stubEnv('SOCKET_BYPASS_HEADER_VALUE', 'let-me-through')
    const { getOrFetchBlob } = await freshCache()
    // The matchHeader is the assertion: without the pair configured at module
    // init the interceptor never matches and the request fails.
    nock(BLOB_HOST)
      .matchHeader('x-waf-bypass', 'let-me-through')
      .get(`/blob/${qHash('through')}`)
      .reply(200, 'through', { 'content-type': 'text/plain' })

    expect((await getOrFetchBlob(qHash('through'))).text).toBe('through')
  })

  test('sends no bypass header when only the name is configured', async () => {
    vi.stubEnv('SOCKET_BYPASS_HEADER_NAME', 'x-waf-bypass')
    const { getOrFetchBlob } = await freshCache()
    // A half-configured pair must not produce a header with an empty value.
    nock(BLOB_HOST)
      .get(`/blob/${qHash('no header')}`)
      .reply(function reply() {
        return this.req.getHeader('x-waf-bypass') === undefined
          ? [200, 'no header']
          : [400, 'unexpected header']
      })

    expect((await getOrFetchBlob(qHash('no header'))).text).toBe('no header')
  })
})
