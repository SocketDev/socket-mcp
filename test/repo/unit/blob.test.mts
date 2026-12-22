import crypto from 'node:crypto'

import nock from 'nock'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'

import { fetchBlob, parseChunkedManifest } from '../../../lib/blob.mts'

const HOST = 'https://socketusercontent.com'

function digestOf(body: string | Uint8Array): string {
  return crypto.hash('sha256', body, 'base64url')
}

function qHash(body: string | Uint8Array): string {
  return `Q${digestOf(body)}`
}

// A well-formed hash whose content the test never serves.
function placeholderHash(seed: number): string {
  return `Q${String(seed).padStart(43, '0')}`
}

interface ChunkedFixture {
  sHash: string
  manifestHash: string
  manifestBody: string
}

function chunkedFixture(manifest: unknown): ChunkedFixture {
  const manifestBody = JSON.stringify(manifest)
  const digest = digestOf(manifestBody)
  return { sHash: `S${digest}`, manifestHash: `Q${digest}`, manifestBody }
}

function serveChunked(manifest: unknown): ChunkedFixture {
  const fixture = chunkedFixture(manifest)
  nock(HOST)
    .get(`/blob/${fixture.manifestHash}`)
    .reply(200, fixture.manifestBody, { 'content-type': 'application/json' })
  return fixture
}

beforeEach(() => {
  nock.disableNetConnect()
})

afterEach(() => {
  nock.cleanAll()
  nock.enableNetConnect()
})

describe('fetchBlob', () => {
  test('returns text for UTF-8 content', async () => {
    const hash = qHash('hello world')
    nock(HOST)
      .matchHeader('user-agent', 'socket-mcp/test')
      .get(`/blob/${hash}`)
      .reply(200, 'hello world', { 'content-type': 'text/plain' })

    const result = await fetchBlob(hash, {
      baseUrl: HOST,
      userAgent: 'socket-mcp/test',
    })

    expect(result.text).toBe('hello world')
    expect(result.bytes).toBe(11)
    expect(result.binary).toBe(false)
    expect(result.truncated).toBe(false)
    expect(result.contentType).toBe('text/plain')
  })

  test('flags content with NUL bytes as binary', async () => {
    const bytes = Buffer.from([0x48, 0x65, 0x00, 0x6c, 0x6c, 0x6f]) // "He\0llo"
    const hash = qHash(bytes)
    nock(HOST).get(`/blob/${hash}`).reply(200, bytes)

    const result = await fetchBlob(hash, { baseUrl: HOST })
    expect(result.binary).toBe(true)
    expect(result.text).toBe('')
    expect(result.bytes).toBe(6)
  })

  test('flags invalid UTF-8 as binary', async () => {
    // Invalid UTF-8: 0xC3 followed by an ASCII byte (continuation expected).
    // Pad to >4096 bytes so the NUL pre-check doesn't trigger.
    const bytes = Buffer.alloc(5000, 0x41) // 'A'
    bytes[4500] = 0xc3
    bytes[4501] = 0x28
    const hash = qHash(bytes)
    nock(HOST).get(`/blob/${hash}`).reply(200, bytes)

    const result = await fetchBlob(hash, { baseUrl: HOST })
    expect(result.binary).toBe(true)
  })

  test('truncates blobs larger than maxBytes', async () => {
    const big = Buffer.alloc(2048, 0x41)
    const hash = qHash(big)
    nock(HOST).get(`/blob/${hash}`).reply(200, big)

    const result = await fetchBlob(hash, { baseUrl: HOST, maxBytes: 1024 })
    expect(result.bytes).toBe(2048)
    expect(result.truncated).toBe(true)
    expect(result.text.length).toBe(1024)
  })

  test('a cut through a multi-byte character still decodes as text', async () => {
    // 1023 ASCII bytes, then a 3-byte euro sign straddling the 1024 cap.
    const big = Buffer.concat([
      Buffer.alloc(1023, 0x41),
      Buffer.from('€€', 'utf8'),
    ])
    nock(HOST)
      .get(`/blob/${qHash(big)}`)
      .reply(200, big)

    const result = await fetchBlob(qHash(big), {
      baseUrl: HOST,
      maxBytes: 1024,
    })
    expect(result.truncated).toBe(true)
    expect(result.binary).toBe(false)
    expect(result.text).toBe('A'.repeat(1023))
    expect(result.data).toBeUndefined()
  })

  test('throws on non-2xx with status and body', async () => {
    const hash = placeholderHash(1)
    nock(HOST).get(`/blob/${hash}`).reply(404, 'gone')
    await expect(fetchBlob(hash, { baseUrl: HOST })).rejects.toThrow(
      /blob fetch 404 for .* gone/,
    )
  })

  test('merges extraHeaders into the request', async () => {
    const hash = qHash('x')
    nock(HOST)
      .matchHeader('user-agent', 'socket-mcp/test')
      .matchHeader('tuckner-mcp-test', 'abc123')
      .get(`/blob/${hash}`)
      .reply(200, 'x')

    await fetchBlob(hash, {
      baseUrl: HOST,
      userAgent: 'socket-mcp/test',
      extraHeaders: { 'tuckner-mcp-test': 'abc123' },
    })
    expect(nock.isDone()).toBe(true)
  })

  test('strips a trailing slash from baseUrl', async () => {
    const hash = qHash('x')
    const scope = nock(HOST).get(`/blob/${hash}`).reply(200, 'x')
    await fetchBlob(hash, { baseUrl: `${HOST}/` })
    expect(scope.isDone()).toBe(true)
  })

  test('reassembles S-prefixed chunked blobs via the Q-swapped manifest', async () => {
    const { sHash } = serveChunked({
      _version: '2',
      size: 12,
      chunks: [qHash('hello '), qHash('world!')],
      offset: [0, 6],
    })
    nock(HOST)
      .get(`/blob/${qHash('hello ')}`)
      .reply(200, 'hello ')
    nock(HOST)
      .get(`/blob/${qHash('world!')}`)
      .reply(200, 'world!')

    const result = await fetchBlob(sHash, { baseUrl: HOST })

    expect(result.text).toBe('hello world!')
    expect(result.bytes).toBe(12)
    expect(result.binary).toBe(false)
    expect(result.truncated).toBe(false)
    expect(nock.isDone()).toBe(true)
  })

  test('chunked: stops fetching chunks past maxBytes', async () => {
    const chunks = [0x41, 0x42, 0x43].map(fill => Buffer.alloc(64, fill))
    const { sHash } = serveChunked({
      _version: '2',
      size: 192,
      chunks: chunks.map(c => qHash(c)),
      offset: [0, 64, 128],
    })
    // Chunks 0 and 1 cover maxBytes 80; chunk 2 (offset 128) must be skipped,
    // so only the first two are registered.
    nock(HOST)
      .get(`/blob/${qHash(chunks[0]!)}`)
      .reply(200, chunks[0])
    nock(HOST)
      .get(`/blob/${qHash(chunks[1]!)}`)
      .reply(200, chunks[1])

    const result = await fetchBlob(sHash, { baseUrl: HOST, maxBytes: 80 })

    expect(result.bytes).toBe(192)
    expect(result).not.toHaveProperty('sizeIsLowerBound')
    expect(result.truncated).toBe(true)
    expect(result.text).toBe('A'.repeat(64) + 'B'.repeat(16))
    expect(nock.isDone()).toBe(true)
  })

  test('uses offsets and marks skipped chunks as truncated without size', async () => {
    const { sHash } = serveChunked({
      _version: '2',
      chunks: [qHash('good'), qHash('late'), qHash('last')],
      offset: [0, 4, 8],
    })
    nock(HOST)
      .get(`/blob/${qHash('good')}`)
      .reply(200, 'good')
    const result = await fetchBlob(sHash, { baseUrl: HOST, maxBytes: 4 })
    expect(result).toMatchObject({
      text: 'good',
      truncated: true,
      bytes: 8,
      sizeIsLowerBound: true,
    })
  })

  test('uses the actual last chunk length without size', async () => {
    const { sHash } = serveChunked({
      _version: '2',
      chunks: [qHash('last')],
      offset: [0],
    })
    nock(HOST)
      .get(`/blob/${qHash('last')}`)
      .reply(200, 'last')
    const result = await fetchBlob(sHash, { baseUrl: HOST })
    expect(result).not.toHaveProperty('sizeIsLowerBound')
    expect(result).toMatchObject({
      text: 'last',
      bytes: 4,
      truncated: false,
    })
  })

  test('chunked: throws when manifest is not valid JSON', async () => {
    const body = 'definitely not json'
    const digest = digestOf(body)
    nock(HOST).get(`/blob/Q${digest}`).reply(200, body)
    await expect(fetchBlob(`S${digest}`, { baseUrl: HOST })).rejects.toThrow(
      /chunked blob manifest.*not valid JSON/,
    )
  })
})

describe('fetchBlob input and response guards', () => {
  test.each([-1, 0.5, NaN, Infinity, 8 * 1024 * 1024 + 1])(
    'rejects an unsafe byte limit %s',
    async maxBytes => {
      await expect(
        fetchBlob(qHash('x'), { baseUrl: HOST, maxBytes }),
      ).rejects.toThrow(/maxBytes/)
    },
  )

  test('rejects an empty hash instead of issuing a doomed fetch', async () => {
    await expect(fetchBlob('', { baseUrl: HOST })).rejects.toThrow(
      'fetchBlob requires a non-empty blob hash',
    )
    expect(nock.pendingMocks()).toEqual([])
  })

  test.each([
    '\uD800',
    'Qabc',
    `X${'a'.repeat(43)}`,
    `Q${'a'.repeat(42)}/`,
    `Q${'a'.repeat(44)}`,
    `Q${'a'.repeat(43)}:org`,
  ])('rejects malformed hash %s without a request', async hash => {
    const requested: string[] = []
    await expect(
      fetchBlob(hash, { baseUrl: HOST, onRequest: url => requested.push(url) }),
    ).rejects.toThrow(/invalid blob hash/)
    expect(requested).toEqual([])
  })

  test('rejects content that does not match its hash', async () => {
    const hash = qHash('expected')
    nock(HOST).get(`/blob/${hash}`).reply(200, 'tampered')
    await expect(fetchBlob(hash, { baseUrl: HOST })).rejects.toThrow(
      /blob integrity check failed/,
    )
  })

  test('does not follow redirects', async () => {
    const hash = qHash('x')
    nock(HOST)
      .get(`/blob/${hash}`)
      .reply(302, '', { location: 'https://elsewhere.example/blob' })
    const elsewhere = nock('https://elsewhere.example')
      .get('/blob')
      .reply(200, 'x')

    await expect(fetchBlob(hash, { baseUrl: HOST })).rejects.toThrow(
      /blob fetch 302/,
    )
    expect(elsewhere.isDone()).toBe(false)
  })

  test('surfaces a transport failure with the URL that failed', async () => {
    const hash = placeholderHash(2)
    nock(HOST).get(`/blob/${hash}`).replyWithError('socket hang up')
    await expect(fetchBlob(hash, { baseUrl: HOST })).rejects.toThrow(
      new RegExp(`blob request to ${HOST}/blob/${hash} failed:`),
    )
  })

  test('chunked: rejects a manifest response over 1 MiB', async () => {
    const body = ' '.repeat(1024 * 1024 + 1)
    const digest = digestOf(body)
    nock(HOST).get(`/blob/Q${digest}`).reply(200, body)
    await expect(fetchBlob(`S${digest}`, { baseUrl: HOST })).rejects.toThrow(
      /blob request to .* failed/,
    )
  })

  test('chunked: rejects a chunk larger than its manifest span', async () => {
    const chunk = 'too long'
    const { sHash } = serveChunked({
      _version: '2',
      size: 4,
      chunks: [qHash(chunk)],
      offset: [0],
    })
    nock(HOST)
      .get(`/blob/${qHash(chunk)}`)
      .reply(200, chunk)
    await expect(fetchBlob(sHash, { baseUrl: HOST })).rejects.toThrow(
      /blob request to .* failed/,
    )
  })

  test('chunked: rejects a chunk shorter than its manifest span', async () => {
    const chunk = 'ab'
    const { sHash } = serveChunked({
      _version: '2',
      size: 4,
      chunks: [qHash(chunk)],
      offset: [0],
    })
    nock(HOST)
      .get(`/blob/${qHash(chunk)}`)
      .reply(200, chunk)
    await expect(fetchBlob(sHash, { baseUrl: HOST })).rejects.toThrow(
      /is 2 bytes; manifest says 4/,
    )
  })

  test('chunked: rejects a chunk whose content does not match its hash', async () => {
    const { sHash } = serveChunked({
      _version: '2',
      size: 4,
      chunks: [qHash('good')],
      offset: [0],
    })
    nock(HOST)
      .get(`/blob/${qHash('good')}`)
      .reply(200, 'evil')
    await expect(fetchBlob(sHash, { baseUrl: HOST })).rejects.toThrow(
      /blob integrity check failed/,
    )
  })

  test('chunked: a large manifest fetches a bounded number of chunks with bounded concurrency', async () => {
    const chunkSize = 64 * 1024
    const chunkCount = 1500
    const served = new Map<string, Buffer>()
    const chunks: string[] = []
    const offset: number[] = []
    for (let i = 0; i < chunkCount; i += 1) {
      offset.push(i * chunkSize)
      if (i < 32) {
        const body = Buffer.alloc(chunkSize, i)
        const hash = qHash(body)
        served.set(hash, body)
        chunks.push(hash)
      } else {
        chunks.push(placeholderHash(i))
      }
    }
    const { sHash } = serveChunked({
      _version: '2',
      size: chunkCount * chunkSize,
      chunks,
      offset,
    })
    let inFlight = 0
    let peakInFlight = 0
    let chunkBytes = 0
    nock(HOST)
      .get(/^\/blob\/Q/u)
      .times(chunkCount)
      .reply((uri, _body, callback) => {
        inFlight += 1
        peakInFlight = Math.max(peakInFlight, inFlight)
        const body = served.get(uri.slice('/blob/'.length))
        setTimeout(() => {
          inFlight -= 1
          chunkBytes += body?.length ?? 0
          callback(null, body ? [200, body] : [404, 'not served'])
        }, 2)
      })
    const requested: string[] = []

    const result = await fetchBlob(sHash, {
      baseUrl: HOST,
      onRequest: url => requested.push(url),
    })

    // The manifest plus the 16 chunks that start below 1 MiB.
    expect(requested).toHaveLength(17)
    expect(chunkBytes).toBe(16 * chunkSize)
    expect(peakInFlight).toBeLessThanOrEqual(4)
    expect(result.bytes).toBe(chunkCount * chunkSize)
    expect(result.truncated).toBe(true)
  })

  test('chunked: refuses a manifest that needs too many chunks to cover maxBytes', async () => {
    const chunkCount = 2000
    const { sHash } = serveChunked({
      _version: '2',
      size: chunkCount,
      chunks: Array.from({ length: chunkCount }, (_, i) => placeholderHash(i)),
      offset: Array.from({ length: chunkCount }, (_, i) => i),
    })
    const requested: string[] = []
    await expect(
      fetchBlob(sHash, {
        baseUrl: HOST,
        maxBytes: 16 * 1024,
        onRequest: url => requested.push(url),
      }),
    ).rejects.toThrow(/needs \d+ chunks to cover/)
    expect(requested).toHaveLength(1)
  })
})

describe('parseChunkedManifest', () => {
  const chunk = placeholderHash(7)
  const valid = { _version: '2', size: 10, chunks: [chunk], offset: [0] }

  test('accepts a well-formed manifest', () => {
    expect(parseChunkedManifest(valid, 'Qm')).toEqual({
      size: 10,
      chunks: [chunk],
      offset: [0],
    })
  })

  test('accepts an empty file', () => {
    expect(
      parseChunkedManifest(
        { _version: '2', size: 0, chunks: [], offset: [] },
        'Qm',
      ).chunks,
    ).toEqual([])
  })

  test.each([
    ['a non-object', ['not', 'an', 'object'], /not a JSON object/],
    ['a missing version', { ...valid, _version: undefined }, /version/],
    ['a missing chunks array', { ...valid, chunks: undefined }, /'chunks'/],
    ['an empty chunk hash', { ...valid, chunks: [''] }, /'chunks'/],
    ['a malformed chunk hash', { ...valid, chunks: ['Qabc'] }, /'chunks'/],
    [
      'an S chunk hash',
      { ...valid, chunks: [`S${chunk.slice(1)}`] },
      /'chunks'/,
    ],
    ['a null size', { ...valid, size: null }, /'size'/],
    ['a negative size', { ...valid, size: -1 }, /'size'/],
    ['a fractional size', { ...valid, size: 1.5 }, /'size'/],
    ['an oversized size', { ...valid, size: 2 ** 33 }, /'size'/],
    ['a missing offset array', { ...valid, offset: undefined }, /'offset'/],
    ['a short offset array', { ...valid, offset: [] }, /'offset'/],
    ['a non-integer offset', { ...valid, offset: ['0'] }, /'offset'/],
    ['a non-zero first offset', { ...valid, offset: [1] }, /start at 0/],
    [
      'non-increasing offsets',
      { ...valid, chunks: [chunk, chunk], offset: [0, 0] },
      /chunk span at index 0/,
    ],
    [
      'decreasing offsets',
      { ...valid, chunks: [chunk, chunk, chunk], offset: [0, 5, 3] },
      /chunk span at index 1/,
    ],
    [
      'a last offset at or past size',
      { ...valid, chunks: [chunk, chunk], offset: [0, 10] },
      /chunk span at index 1/,
    ],
    [
      'a chunk over 1 MiB',
      { ...valid, size: 1024 * 1024 + 1 },
      /chunk span at index 0/,
    ],
    [
      'a non-empty size with no chunks',
      { _version: '2', size: 3, chunks: [], offset: [] },
      /non-zero 'size'/,
    ],
  ])('rejects %s', (_label, manifest, error) => {
    expect(() => parseChunkedManifest(manifest, 'Qm')).toThrow(error)
  })

  test('rejects more than 16384 chunks', () => {
    const count = 16_385
    expect(() =>
      parseChunkedManifest(
        {
          _version: '2',
          size: count,
          chunks: Array.from({ length: count }, () => chunk),
          offset: Array.from({ length: count }, (_, i) => i),
        },
        'Qm',
      ),
    ).toThrow(/lists 16385 chunks/)
  })
})
