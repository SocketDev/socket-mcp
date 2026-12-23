import { brotliCompressSync, gzipSync } from 'node:zlib'

import nock from 'nock'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'

import {
  buildTree,
  extractFileList,
  fetchFileList,
  renderTree,
} from '../../../lib/files.mts'
import {
  classifyUpstreamHttpError,
  UpstreamHttpError,
} from '../../../lib/tool-outcome.mts'

const API = 'https://api.socket.dev'
const TOKEN = 'tok'

function filePath(purl: string): string {
  return `/v0/purl/file-list/${encodeURIComponent(purl)}`
}

beforeEach(() => {
  nock.disableNetConnect()
})

afterEach(() => {
  nock.cleanAll()
  nock.enableNetConnect()
})

describe('extractFileList', () => {
  test('parses array of file/dir entries', () => {
    const files = extractFileList({
      files: [
        { path: 'package', type: 'dir' },
        { path: 'package/LICENSE', type: 'file', size: 1952, hash: 'Q9x' },
        { path: 'package/index.js', type: 'file', size: 100, hash: 'Qab' },
      ],
    })
    expect(files.length).toBe(3)
    const license = files.find(f => f.path === 'package/LICENSE')!
    const dir = files.find(f => f.path === 'package')!
    expect(dir.type).toBe('dir')
    expect(license.type).toBe('file')
    expect(license.size).toBe(1952)
    expect(license.hash).toBe(undefined)
  })

  test('includes hashes when requested', () => {
    const files = extractFileList(
      { files: [{ path: 'alpha.js', type: 'file', size: 100, hash: 'Qa' }] },
      { includeHashes: true },
    )
    expect(files[0]!.hash).toBe('Qa')
  })

  test('skips entries without path', () => {
    const files = extractFileList({
      files: [
        { path: 'alpha.js', type: 'file', size: 1 },
        { type: 'file', size: 2 },
        { path: '', type: 'file', size: 3 },
      ],
    })
    expect(files.length).toBe(1)
    expect(files[0]!.path).toBe('alpha.js')
  })

  test('sorts entries by path', () => {
    const files = extractFileList({
      files: [
        { path: 'zebra.js', type: 'file' },
        { path: 'alpha.js', type: 'file' },
        { path: 'middle.js', type: 'file' },
      ],
    })
    expect(files.map(f => f.path)).toEqual([
      'alpha.js',
      'middle.js',
      'zebra.js',
    ])
  })

  test('empty/missing files returns empty list', () => {
    expect(extractFileList({}).length).toBe(0)
    expect(extractFileList({ files: [] }).length).toBe(0)
  })
})

describe('renderTree', () => {
  test('flat layout under one directory', () => {
    const tree = renderTree([
      { path: 'package', type: 'dir' },
      { path: 'package/LICENSE', type: 'file', size: 1952 },
      { path: 'package/README.md', type: 'file', size: 1107 },
    ])
    expect(tree).toBe(
      ['└── package/', '    ├── LICENSE  1.9K', '    └── README.md  1.1K'].join(
        '\n',
      ),
    )
  })

  test('directories sort before files at same depth', () => {
    const tree = renderTree([
      { path: 'src/alpha.js', type: 'file', size: 100 },
      { path: 'index.js', type: 'file', size: 200 },
      { path: 'README.md', type: 'file', size: 50 },
    ])
    const lines = tree.split(/\r?\n/)
    expect(lines[0]).toBe('├── src/')
    expect(lines[1]).toBe('│   └── alpha.js  100B')
    expect(lines[2]).toBe('├── index.js  200B')
    expect(lines[3]).toBe('└── README.md  50B')
  })

  test('formats sizes in B/K/M', () => {
    const tree = renderTree([
      { path: 'tiny.txt', type: 'file', size: 500 },
      { path: 'medium.bin', type: 'file', size: 2048 },
      { path: 'big.bin', type: 'file', size: 5 * 1024 * 1024 },
    ])
    expect(tree).toMatch(/tiny\.txt {2}500B/)
    expect(tree).toMatch(/medium\.bin {2}2\.0K/)
    expect(tree).toMatch(/big\.bin {2}5\.0M/)
  })

  test('shows hash when showHash enabled', () => {
    const tree = renderTree(
      [{ path: 'alpha.js', type: 'file', size: 100, hash: 'QabXYZ' }],
      { showHash: true },
    )
    expect(tree).toMatch(/a\.js {2}100B {2}QabXYZ/)
  })

  test('omits size when showSize false', () => {
    const tree = renderTree([{ path: 'alpha.js', type: 'file', size: 100 }], {
      showSize: false,
    })
    expect(tree).toBe('└── alpha.js')
  })

  test('infers nested directories from file paths alone', () => {
    const tree = renderTree([
      { path: 'src/utils/helper.js', type: 'file', size: 100 },
    ])
    expect(tree).toBe(
      ['└── src/', '    └── utils/', '        └── helper.js  100B'].join('\n'),
    )
  })

  test('empty input returns empty string', () => {
    expect(renderTree([])).toBe('')
  })
})

describe('fetchFileList', () => {
  test('builds correct URL and returns tree + totals', async () => {
    nock(API)
      .matchHeader('user-agent', /socket-mcp\/test$/u)
      .matchHeader('authorization', 'Bearer secret-token')
      .get(filePath('pkg:npm/lodash@4.17.21'))
      .reply(
        200,
        {
          files: [
            { path: 'package', type: 'dir' },
            { path: 'package/index.js', type: 'file', size: 100, hash: 'Qa' },
          ],
        },
        { 'content-type': 'application/json' },
      )

    const result = await fetchFileList('pkg:npm/lodash@4.17.21', {
      baseUrl: API,
      userAgent: 'socket-mcp/test',
      authToken: 'secret-token',
    })

    expect(result.fileCount).toBe(1)
    expect(result.totalBytes).toBe(100)
    expect(result.tree).toMatch(/package\//)
    expect(result.tree).toMatch(/index\.js {2}100B/)
  })

  test('includes hashes in the tree when requested', async () => {
    nock(API)
      .get(filePath('pkg:npm/lodash@4.17.21'))
      .reply(200, {
        files: [
          { path: 'package/index.js', type: 'file', size: 100, hash: 'Qa' },
        ],
      })

    const result = await fetchFileList('pkg:npm/lodash@4.17.21', {
      baseUrl: API,
      authToken: TOKEN,
      includeHashes: true,
    })

    expect(result.files[0]!.hash).toBe('Qa')
    expect(result.tree).toMatch(/index\.js {2}100B {2}Qa/)
  })

  test('throws with status and body on non-2xx', async () => {
    nock(API).get(filePath('pkg:npm/missing@1.0.0')).reply(404, 'not found')
    const error = await fetchFileList('pkg:npm/missing@1.0.0', {
      baseUrl: API,
      authToken: TOKEN,
    }).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(UpstreamHttpError)
    expect(error).toMatchObject({ status: 404 })
    expect(String(error)).toMatch(/file-list endpoint 404.* not found/)
  })

  for (const status of [401, 403] as const) {
    test(`throws an UpstreamHttpError carrying a ${status} so the call stays denied`, async () => {
      nock(API).get(filePath('pkg:npm/lodash@4.17.21')).reply(status, 'denied')
      const error = await fetchFileList('pkg:npm/lodash@4.17.21', {
        baseUrl: API,
        authToken: TOKEN,
      }).catch((e: unknown) => e)
      expect(error).toBeInstanceOf(UpstreamHttpError)
      expect(error).toMatchObject({ status })
      expect(classifyUpstreamHttpError(error)).toBe('denied')
    })
  }

  test('throws an UpstreamHttpError with status + body on a 5xx, after one attempt', async () => {
    // One interceptor: a retry would hit nock's no-match error instead.
    nock(API).get(filePath('pkg:npm/lodash@4.17.21')).reply(500, 'boom')

    const error = await fetchFileList('pkg:npm/lodash@4.17.21', {
      baseUrl: API,
      authToken: TOKEN,
    }).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(UpstreamHttpError)
    expect(error).toMatchObject({ status: 500 })
    expect(String(error)).toContain('file-list endpoint 500: boom')
  })

  for (const status of [302, 304] as const) {
    test(`throws an UpstreamHttpError carrying a ${status}`, async () => {
      nock(API)
        .get(filePath('pkg:npm/lodash@4.17.21'))
        .reply(status, 'redirect')
      const error = await fetchFileList('pkg:npm/lodash@4.17.21', {
        baseUrl: API,
        authToken: TOKEN,
      }).catch((e: unknown) => e)
      expect(error).toBeInstanceOf(UpstreamHttpError)
      expect(error).toMatchObject({ status })
    })
  }

  test('throws the SDK error, not an UpstreamHttpError, on a 200 with malformed JSON', async () => {
    nock(API)
      .get(filePath('pkg:npm/lodash@4.17.21'))
      .reply(200, 'not json', { 'content-type': 'application/json' })

    const error = await fetchFileList('pkg:npm/lodash@4.17.21', {
      baseUrl: API,
      authToken: TOKEN,
    }).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(Error)
    expect(error).not.toBeInstanceOf(UpstreamHttpError)
    expect(String(error)).toMatch(/invalid JSON/u)
  })

  test('returns a file list larger than 10 MiB', async () => {
    const purl = 'pkg:npm/fixture@1.0.0'
    const files = Array.from({ length: 70_000 }, (_, index) => ({
      path: `files/${String(index).padStart(6, '0')}-${'a'.repeat(130)}.txt`,
      type: 'file',
      size: 8,
      hash: 'Qexample',
    }))
    nock(API).get(filePath(purl)).reply(200, { files })

    const result = await fetchFileList(purl, { baseUrl: API, authToken: TOKEN })

    expect(result.fileCount).toBe(files.length)
  })

  test('strips trailing slash from baseUrl', async () => {
    const scope = nock(API)
      .get(filePath('pkg:npm/lodash@4.17.21'))
      .reply(200, { files: [] })
    await fetchFileList('pkg:npm/lodash@4.17.21', {
      baseUrl: `${API}/`,
      authToken: TOKEN,
    })
    expect(scope.isDone()).toBe(true)
  })

  test('sends the request to a configured proxy base URL', async () => {
    const proxy = 'https://socket-api.example.test'
    const scope = nock(proxy)
      .get(filePath('pkg:npm/lodash@4.17.21'))
      .reply(200, { files: [] })
    await fetchFileList('pkg:npm/lodash@4.17.21', {
      baseUrl: proxy,
      authToken: TOKEN,
    })
    expect(scope.isDone()).toBe(true)
  })

  test('url-encodes PURL qualifiers in the path', async () => {
    const purl = 'pkg:pypi/numpy@1.26.0?artifact_id=numpy-1.26.0.tar.gz'
    const scope = nock(API).get(filePath(purl)).reply(200, { files: [] })
    await fetchFileList(purl, { baseUrl: API, authToken: TOKEN })
    // ? and = inside the PURL are percent-encoded so they don't get
    // interpreted as query-string delimiters.
    expect(encodeURIComponent(purl)).toContain('%3F')
    expect(scope.isDone()).toBe(true)
  })

  // Regression: the Socket API answers `Accept-Encoding: gzip, br` (which
  // @socketsecurity/lib advertises) with a compressed body. Through lib@6.0.6
  // httpRequest exposed the raw compressed bytes on `res.json()`, so parsing
  // blew up with `Unexpected token '\x1f'` (gzip) / `'\x1B'` (brotli) — the
  // package_files / organizations failures observed against the live API.
  // lib@6.0.7 decodes by `content-encoding` before parsing.
  const COMPRESSED_BODY = {
    files: [
      { path: 'package', type: 'dir' },
      { path: 'package/index.js', type: 'file', size: 100, hash: 'Qa' },
    ],
  }
  for (const { encoding, compress } of [
    { encoding: 'gzip', compress: gzipSync },
    { encoding: 'br', compress: brotliCompressSync },
  ]) {
    test(`decodes a ${encoding}-compressed JSON body`, async () => {
      nock(API)
        .get(filePath('pkg:npm/lodash@4.17.21'))
        .reply(200, compress(Buffer.from(JSON.stringify(COMPRESSED_BODY))), {
          'content-encoding': encoding,
          'content-type': 'application/json',
        })

      const result = await fetchFileList('pkg:npm/lodash@4.17.21', {
        baseUrl: API,
        authToken: TOKEN,
      })

      expect(result.fileCount).toBe(1)
      expect(result.totalBytes).toBe(100)
      expect(result.tree).toMatch(/index\.js {2}100B/)
    })
  }
})

describe('buildTree edge cases', () => {
  test('skips an entry whose path has no usable segments', () => {
    // A bare "/" normalizes to no path components; it must not create an
    // empty-named child under the root.
    const tree = buildTree([
      { path: '/', type: 'dir' },
      { path: 'alpha.txt', type: 'file' },
    ])
    expect([...tree.children.keys()]).toEqual(['alpha.txt'])
  })
})

describe('fetchFileList failures', () => {
  test('surfaces a transport failure with the URL that failed', async () => {
    const purl = 'pkg:npm/left-pad@1.0.0'
    nock(API).get(filePath(purl)).replyWithError('socket hang up')
    await expect(
      fetchFileList(purl, { baseUrl: API, authToken: TOKEN }),
    ).rejects.toThrow(/file-list request to .*left-pad.* failed:/)
  })

  test('counts sizeless file entries as zero bytes', async () => {
    const purl = 'pkg:npm/sizeless@1.0.0'
    nock(API)
      .get(filePath(purl))
      .reply(200, {
        files: [
          { path: 'alpha.txt', type: 'file', size: 10 },
          { path: 'beta.txt', type: 'file' },
        ],
      })
    const result = await fetchFileList(purl, {
      baseUrl: API,
      authToken: TOKEN,
    })
    expect(result.fileCount).toBe(2)
    expect(result.totalBytes).toBe(10)
  })
})
