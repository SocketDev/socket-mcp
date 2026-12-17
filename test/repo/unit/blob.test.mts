import nock from 'nock'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'

import { fetchBlob } from '../../../lib/blob.mts'
import { UpstreamHttpError } from '../../../lib/tool-outcome.mts'

const HOST = 'https://socketusercontent.com'

beforeEach(() => {
  nock.disableNetConnect()
})

afterEach(() => {
  nock.cleanAll()
  nock.enableNetConnect()
})

describe('fetchBlob', () => {
  test('returns text for UTF-8 content', async () => {
    nock(HOST)
      .matchHeader('user-agent', 'socket-mcp/test')
      .get('/blob/Qabc')
      .reply(200, 'hello world', { 'content-type': 'text/plain' })

    const result = await fetchBlob('Qabc', {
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
    nock(HOST).get('/blob/Qbin').reply(200, bytes)

    const result = await fetchBlob('Qbin', { baseUrl: HOST })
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
    nock(HOST).get('/blob/Qbad').reply(200, bytes)

    const result = await fetchBlob('Qbad', { baseUrl: HOST })
    expect(result.binary).toBe(true)
  })

  test('truncates blobs larger than maxBytes', async () => {
    const big = Buffer.alloc(2048, 0x41)
    nock(HOST).get('/blob/Qbig').reply(200, big)

    const result = await fetchBlob('Qbig', { baseUrl: HOST, maxBytes: 1024 })
    expect(result.bytes).toBe(2048)
    expect(result.truncated).toBe(true)
    expect(result.text.length).toBe(1024)
  })

  test('throws on non-2xx with status and body', async () => {
    nock(HOST).get('/blob/Qmissing').reply(404, 'gone')
    await expect(fetchBlob('Qmissing', { baseUrl: HOST })).rejects.toThrow(
      /blob fetch 404 for .* gone/,
    )
  })

  for (const status of [403, 404, 503]) {
    test(`throws an UpstreamHttpError carrying a ${status}`, async () => {
      nock(HOST).get('/blob/Qstatus').reply(status, 'nope')
      const error = await fetchBlob('Qstatus', { baseUrl: HOST }).catch(
        (e: unknown) => e,
      )
      expect(error).toBeInstanceOf(UpstreamHttpError)
      expect(error).toMatchObject({ status })
    })
  }

  test('truncates a single blob over 1 MB instead of rejecting it', async () => {
    // The SDK caps one response at max(maxBytes, 1 MB) unless told otherwise;
    // the tool has always read the whole blob and returned the first 1 MB.
    const big = Buffer.alloc(1024 * 1024 + 10, 0x41)
    nock(HOST).get('/blob/Qhuge').reply(200, big)
    const result = await fetchBlob('Qhuge', { baseUrl: HOST })
    expect(result.bytes).toBe(big.length)
    expect(result.truncated).toBe(true)
    expect(result.text.length).toBe(1024 * 1024)
  })

  test('does not check the content hash', async () => {
    // `Qa` is not the sha256 of "x"; the tool never verified hashes.
    nock(HOST).get('/blob/Qa').reply(200, 'x')
    const result = await fetchBlob('Qa', { baseUrl: HOST })
    expect(result.text).toBe('x')
  })

  test('merges extraHeaders into the request', async () => {
    nock(HOST)
      .matchHeader('user-agent', 'socket-mcp/test')
      .matchHeader('tuckner-mcp-test', 'abc123')
      .get('/blob/Qa')
      .reply(200, 'x')

    await fetchBlob('Qa', {
      baseUrl: HOST,
      userAgent: 'socket-mcp/test',
      extraHeaders: { 'tuckner-mcp-test': 'abc123' },
    })
    expect(nock.isDone()).toBe(true)
  })

  test('reassembles S-prefixed chunked blobs via the Q-swapped manifest', async () => {
    const sHash = 'Sxt09IczWTqd76A0fOmQ9RuiScBju_IEMV3495LjEG9k'
    const manifestHash = 'Qxt09IczWTqd76A0fOmQ9RuiScBju_IEMV3495LjEG9k'
    nock(HOST)
      .get(`/blob/${manifestHash}`)
      .reply(
        200,
        JSON.stringify({
          _version: '2',
          size: 12,
          chunks: ['Qchunk0', 'Qchunk1'],
          offset: [0, 6],
        }),
        { 'content-type': 'application/json' },
      )
    nock(HOST).get('/blob/Qchunk0').reply(200, 'hello ')
    nock(HOST).get('/blob/Qchunk1').reply(200, 'world!')

    const result = await fetchBlob(sHash, { baseUrl: HOST })

    expect(result.text).toBe('hello world!')
    expect(result.bytes).toBe(12)
    expect(result.binary).toBe(false)
    expect(result.truncated).toBe(false)
    expect(nock.isDone()).toBe(true)
  })

  test('chunked: stops fetching chunks past maxBytes when offsets are present', async () => {
    nock(HOST)
      .get('/blob/Qmid')
      .reply(
        200,
        JSON.stringify({
          _version: '2',
          size: 192,
          chunks: ['Qa', 'Qb', 'Qc'],
          offset: [0, 64, 128],
        }),
      )
    const chunk = Buffer.alloc(64, 0x41)
    // chunk 0 (offset 0) + chunk 1 (offset 64) needed for maxBytes 80; chunk 2
    // (offset 128 >= 80) must be skipped — register only the first two.
    nock(HOST).get('/blob/Qa').reply(200, chunk)
    nock(HOST).get('/blob/Qb').reply(200, chunk)

    const result = await fetchBlob('Smid', { baseUrl: HOST, maxBytes: 80 })

    expect(result.bytes).toBe(192)
    expect(result.truncated).toBe(true)
    expect(result.text.length).toBe(80)
    // All registered interceptors consumed → Qc was never requested.
    expect(nock.isDone()).toBe(true)
  })

  test('chunked: throws when manifest is not valid JSON', async () => {
    nock(HOST).get('/blob/Qbroken').reply(200, 'definitely not json')
    await expect(fetchBlob('Sbroken', { baseUrl: HOST })).rejects.toThrow(
      /chunked blob manifest.*not valid JSON/,
    )
  })

  test('encodes hash and strips trailing slash from baseUrl', async () => {
    const scope = nock(HOST).get('/blob/Qa%2Fb%2Bc').reply(200, 'x')
    await fetchBlob('Qa/b+c', { baseUrl: `${HOST}/` })
    expect(scope.isDone()).toBe(true)
  })
})

describe('fetchBlob input and manifest guards', () => {
  test('rejects an empty hash instead of issuing a doomed fetch', async () => {
    // An empty hash makes `hash[0]` undefined, which would silently pick the
    // raw-blob branch and GET /blob/ — reject it up front.
    await expect(fetchBlob('', { baseUrl: HOST })).rejects.toThrow(
      'fetchBlob requires a non-empty blob hash',
    )
    expect(nock.pendingMocks()).toEqual([])
  })

  test('surfaces a transport failure with the URL that failed', async () => {
    nock(HOST).get('/blob/Qdead').replyWithError('socket hang up')
    await expect(fetchBlob('Qdead', { baseUrl: HOST })).rejects.toThrow(
      /blob request to https:\/\/socketusercontent.com\/blob\/Qdead failed:/,
    )
  })

  test('chunked: rejects a manifest with no usable chunks array', async () => {
    nock(HOST)
      .get('/blob/Qnochunks')
      .reply(200, JSON.stringify({ _version: '2', size: 10 }))
    await expect(fetchBlob('Snochunks', { baseUrl: HOST })).rejects.toThrow(
      /chunked blob manifest at Qnochunks is missing a valid 'chunks' array/,
    )
  })

  test('chunked: rejects a manifest whose chunks array holds an empty entry', async () => {
    nock(HOST)
      .get('/blob/Qblankchunk')
      .reply(200, JSON.stringify({ chunks: ['Qa', ''] }))
    await expect(fetchBlob('Sblankchunk', { baseUrl: HOST })).rejects.toThrow(
      /missing a valid 'chunks' array/,
    )
  })

  test('chunked: falls back to the concatenated length when size and offsets are absent', async () => {
    // No `size` and no `offset` array — the reported byte count has to come
    // from what was actually fetched.
    nock(HOST)
      .get('/blob/Qnosize')
      .reply(200, JSON.stringify({ chunks: ['Qx', 'Qy'] }))
    nock(HOST).get('/blob/Qx').reply(200, 'abc')
    nock(HOST).get('/blob/Qy').reply(200, 'de')

    const result = await fetchBlob('Snosize', { baseUrl: HOST })
    expect(result.text).toBe('abcde')
    expect(result.bytes).toBe(5)
    expect(nock.isDone()).toBe(true)
  })
})
