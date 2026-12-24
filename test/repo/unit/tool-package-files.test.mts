import crypto from 'node:crypto'

import nock from 'nock'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

import { normalizePath } from '@socketsecurity/lib-stable/paths/normalize'

import * as grepWorker from '../../../lib/package-file-grep-worker.mts'
import {
  GREP_MAX_LINE_LENGTH,
  GREP_MAX_PATTERN_LENGTH,
  GREP_TIMEOUT_MS,
  runGrepInWorker,
} from '../../../lib/package-file-grep-worker.mts'
import {
  buildPurlForFiles,
  definePackageFileContentsTool,
  definePackageFileGrepTool,
  definePackageFilesTool,
} from '../../../lib/tool-package-files.mts'
import { classifyToolOutcome } from '../../../lib/tool-outcome.mts'
import type { ToolHandlerExtra } from '../../../lib/tool-types.mts'

const API = 'https://api.socket.dev'
const BLOB_HOST = 'https://socketusercontent.com'

const withToken: ToolHandlerExtra = { accessToken: 'tok' }

function fileListPath(purl: string): string {
  return `/v0/purl/file-list/${encodeURIComponent(purl)}`
}

// blob-cache keys by hash for the process lifetime, so tests that expect a
// fetch failure use a unique, well-formed hash with no served content.
let hashCounter = 0
function uniqueHash(): string {
  hashCounter += 1
  return `Q${String(hashCounter).padStart(43, '0')}`
}

function hashOf(body: string | Uint8Array): string {
  return `Q${crypto.hash('sha256', body, 'base64url')}`
}

beforeEach(() => {
  nock.disableNetConnect()
})

afterEach(() => {
  nock.cleanAll()
  nock.enableNetConnect()
})

describe('buildPurlForFiles', () => {
  test('builds a bare purl with no qualifiers', () => {
    expect(buildPurlForFiles('npm', 'lodash', '4.17.21')).toBe(
      'pkg:npm/lodash@4.17.21',
    )
  })

  test('adds artifact_id and platform qualifiers when provided', () => {
    const purl = buildPurlForFiles(
      'openvsx',
      'meta/pyrefly',
      '1.0.0',
      'a1',
      'linux-x64',
    )
    expect(purl).toContain('artifact_id=a1')
    expect(purl).toContain('platform=linux-x64')
  })
})

describe('package_files tool description', () => {
  test('describes the tree contents and names the hash-consuming tools', () => {
    const { description } = definePackageFilesTool()
    // The tree carries a hash per file, and both follow-up tools key off that
    // hash rather than the path.
    expect(description).toContain('size and blob hash')
    expect(description).toContain(
      "pass a file's `hash` to `package_file_contents`",
    )
    expect(description).toContain('`package_file_grep`')
    expect(description).not.toContain('paths and sizes')
    expect(description).not.toContain('with one of the paths')
  })

  test('names hash as the only lookup key package_file_contents accepts', () => {
    const { inputSchema } = definePackageFileContentsTool()
    expect(inputSchema.required).toEqual(['hash'])
  })
})

describe('package_files tool handler', () => {
  test('renders the file tree with a header on success', async () => {
    nock(API)
      .get(fileListPath('pkg:npm/lodash@4.17.21'))
      .reply(200, {
        files: [
          { path: 'package', type: 'dir' },
          { path: 'package/index.js', type: 'file', size: 100, hash: 'Qa' },
        ],
      })

    const result = await definePackageFilesTool().handler(
      { ecosystem: 'npm', depname: 'lodash', version: '4.17.21' },
      withToken,
    )
    expect(result.isError).toBeUndefined()
    expect(result.content[0]!.text).toMatch(/pkg:npm\/lodash@4.17.21 — 1 files/)
    expect(result.content[0]!.text).toMatch(/index\.js/)
  })

  test('reports "No files found" for an empty list', async () => {
    nock(API).get(fileListPath('pkg:npm/empty@2.0.0')).reply(200, { files: [] })

    const result = await definePackageFilesTool().handler(
      { depname: 'empty', version: '2.0.0' },
      withToken,
    )
    expect(result.isError).toBeUndefined()
    expect(result.content[0]!.text).toMatch(/No files found/)
  })

  test('returns an isError result on upstream failure', async () => {
    nock(API).get(fileListPath('pkg:npm/missing@2.0.0')).reply(404, 'not found')
    const result = await definePackageFilesTool().handler(
      { depname: 'missing', version: '2.0.0' },
      withToken,
    )
    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toMatch(/Error fetching file list/)
  })

  test.each(['pkg:npm', ''] as const)(
    'classifies ecosystem %j as invalid instead of throwing',
    async ecosystem => {
      const result = await definePackageFilesTool().handler(
        { ecosystem, depname: 'lodash', version: '4.17.21' },
        withToken,
      )
      expect(result.isError).toBe(true)
      expect(result.content[0]!.text).toMatch(/Invalid package/)
      expect(classifyToolOutcome(result)).toBe('invalid')
      expect(nock.pendingMocks()).toEqual([])
    },
  )
})

describe('package_file_contents tool handler', () => {
  test('returns the file text with a byte header', async () => {
    const hash = hashOf('line one\nline two')
    nock(BLOB_HOST)
      .get(`/blob/${hash}`)
      .reply(200, 'line one\nline two', { 'content-type': 'text/plain' })

    const result = await definePackageFileContentsTool().handler(
      { hash, path: 'src/alpha.js' },
      withToken,
    )
    expect(result.isError).toBeUndefined()
    expect(normalizePath(result.content[0]!.text!)).toMatch(
      /src\/alpha\.js \(\d+ bytes\)/,
    )
    expect(result.content[0]!.text).toMatch(/line one\nline two/)
  })

  test('refuses to return binary content', async () => {
    const hash = hashOf(Buffer.from([0x48, 0x00, 0x6c]))
    nock(BLOB_HOST)
      .get(`/blob/${hash}`)
      .reply(200, Buffer.from([0x48, 0x00, 0x6c]))

    const result = await definePackageFileContentsTool().handler(
      { hash },
      withToken,
    )
    expect(result.content[0]!.text).toMatch(/appears to be binary/)
  })

  test('returns an isError result when the blob fetch fails', async () => {
    const hash = uniqueHash()
    nock(BLOB_HOST).get(`/blob/${hash}`).reply(404, 'gone')
    const result = await definePackageFileContentsTool().handler(
      { hash },
      withToken,
    )
    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toMatch(/Error fetching blob/)
  })

  test.each([
    ['a lone UTF-16 surrogate', '\uD800'],
    ['a malformed hash', 'not-a-hash'],
    ['a short hash', 'Qabc'],
  ] as const)(
    'classifies %s as invalid instead of throwing',
    async (_label, hash) => {
      const result = await definePackageFileContentsTool().handler(
        { hash },
        withToken,
      )
      expect(result.isError).toBe(true)
      expect(result.content[0]!.text).toMatch(/invalid blob hash/i)
      expect(classifyToolOutcome(result)).toBe('invalid')
      expect(nock.pendingMocks()).toEqual([])
    },
  )
})

describe('package_file_contents truncation', () => {
  test('labels the size as a lower bound when an unmeasured chunk is skipped', async () => {
    const chunk = 'a'.repeat(1024 * 1024)
    const manifest = JSON.stringify({
      _version: '2',
      chunks: [hashOf(chunk), hashOf('end')],
      offset: [0, chunk.length],
    })
    const hash = hashOf(manifest).replace(/^Q/, 'S')
    nock(BLOB_HOST)
      .get(`/blob/${hashOf(manifest)}`)
      .reply(200, manifest)
    nock(BLOB_HOST)
      .get(`/blob/${hashOf(chunk)}`)
      .reply(200, chunk)

    const result = await definePackageFileContentsTool().handler(
      { hash },
      withToken,
    )
    expect(result.content[0]!.text).toContain(
      `${hash} (at least ${chunk.length} bytes)`,
    )
    expect(result.content[0]!.text).toContain(
      `file is at least ${chunk.length} bytes`,
    )
  })

  test('tells the caller the file was cut at the 1 MB cap', async () => {
    const big = 'y\n'.repeat(600_000)
    const hash = hashOf(big)
    nock(BLOB_HOST)
      .get(`/blob/${hash}`)
      .reply(200, big, { 'content-type': 'text/plain' })

    const result = await definePackageFileContentsTool().handler(
      { hash },
      withToken,
    )
    expect(result.isError).toBeUndefined()
    expect(result.content[0]!.text).toMatch(
      /\[truncated — file is \d+ bytes, returning first 1 MB\]/,
    )
  })
})

describe('package_file_grep tool handler', () => {
  test('returns grep -n style matches', async () => {
    const hash = hashOf('import x\nconst y = 1\nimport z')
    nock(BLOB_HOST)
      .get(`/blob/${hash}`)
      .reply(200, 'import x\nconst y = 1\nimport z', {
        'content-type': 'text/plain',
      })

    const result = await definePackageFileGrepTool().handler(
      { hash, pattern: '^import' },
      withToken,
    )
    expect(result.isError).toBeUndefined()
    expect(result.content[0]!.text).toMatch(/2 matches for \/\^import\//)
    expect(result.content[0]!.text).toMatch(/1: import x/)
    expect(result.content[0]!.text).toMatch(/3: import z/)
  })

  test('reports no matches', async () => {
    const hash = hashOf('nothing here')
    nock(BLOB_HOST)
      .get(`/blob/${hash}`)
      .reply(200, 'nothing here', { 'content-type': 'text/plain' })

    const result = await definePackageFileGrepTool().handler(
      { hash, pattern: 'zzz' },
      withToken,
    )
    expect(result.isError).toBeUndefined()
    expect(result.content[0]!.text).toBe(`${hash}: no matches for /zzz/`)
  })

  test('honors contextLines and caseInsensitive', async () => {
    const hash = hashOf('a\nTARGET\nb\nc')
    nock(BLOB_HOST)
      .get(`/blob/${hash}`)
      .reply(200, 'a\nTARGET\nb\nc', { 'content-type': 'text/plain' })

    const result = await definePackageFileGrepTool().handler(
      { hash, pattern: 'target', caseInsensitive: true, contextLines: 1 },
      withToken,
    )
    expect(result.content[0]!.text).toMatch(/1- a/)
    expect(result.content[0]!.text).toMatch(/2: TARGET/)
    expect(result.content[0]!.text).toMatch(/3- b/)
  })

  test('caps results at maxMatches and notes the cap', async () => {
    const hash = hashOf('m\nm\nm\nm')
    nock(BLOB_HOST)
      .get(`/blob/${hash}`)
      .reply(200, 'm\nm\nm\nm', { 'content-type': 'text/plain' })

    const result = await definePackageFileGrepTool().handler(
      { hash, pattern: 'm', maxMatches: 2 },
      withToken,
    )
    expect(result.content[0]!.text).toMatch(/stopped at maxMatches=2/)
  })

  test('prints a "--" separator between non-adjacent match groups', async () => {
    const lines = ['hit', 'a', 'b', 'c', 'd', 'e', 'f', 'hit'].join('\n')
    const hash = hashOf(lines)
    nock(BLOB_HOST)
      .get(`/blob/${hash}`)
      .reply(200, lines, { 'content-type': 'text/plain' })

    const result = await definePackageFileGrepTool().handler(
      { hash, pattern: 'hit', contextLines: 1 },
      withToken,
    )
    expect(result.content[0]!.text).toMatch(/\n--\n/)
  })

  test('notes truncation when the blob exceeds the 1 MB cap', async () => {
    // 1 MB + slack so blob.truncated is set; the grep still finds the match
    // inside the retained first 1 MB.
    const big = 'match\n' + 'x\n'.repeat(600_000)
    const hash = hashOf(big)
    nock(BLOB_HOST)
      .get(`/blob/${hash}`)
      .reply(200, big, { 'content-type': 'text/plain' })

    const result = await definePackageFileGrepTool().handler(
      { hash, pattern: '^match' },
      withToken,
    )
    expect(result.content[0]!.text).toMatch(/searched only the first 1 MB/)
  })

  test('echoes the i flag back in the no-match message', async () => {
    const hash = hashOf('nothing here either')
    nock(BLOB_HOST)
      .get(`/blob/${hash}`)
      .reply(200, 'nothing here either', { 'content-type': 'text/plain' })

    const result = await definePackageFileGrepTool().handler(
      { hash, pattern: 'ZZZ', caseInsensitive: true },
      withToken,
    )
    expect(result.isError).toBeUndefined()
    expect(result.content[0]!.text).toBe(`${hash}: no matches for /ZZZ/i`)
  })

  test('rejects an invalid regular expression before fetching', async () => {
    const result = await definePackageFileGrepTool().handler(
      { hash: uniqueHash(), pattern: '(' },
      withToken,
    )
    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toMatch(/Invalid regular expression/)
  })

  test('rejects a pattern over the length cap before fetching', async () => {
    const result = await definePackageFileGrepTool().handler(
      { hash: uniqueHash(), pattern: 'a'.repeat(GREP_MAX_PATTERN_LENGTH + 1) },
      withToken,
    )
    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toMatch(/the limit is 1000/)
  })

  test('marks adjacent matches as hits even when their context overlaps', async () => {
    const text = 'a\nhit\nhit\nb'
    const hash = `Q${crypto.hash('sha256', text, 'base64url')}`
    nock(BLOB_HOST).get(`/blob/${hash}`).reply(200, text)
    const result = await definePackageFileGrepTool().handler(
      { hash, pattern: 'hit', contextLines: 1 },
      withToken,
    )
    expect(result.content[0]!.text).toContain('1- a\n2: hit\n3: hit\n4- b')
  })

  test('searches only the first GREP_MAX_LINE_LENGTH characters of a line', async () => {
    const longLine = `${'x'.repeat(GREP_MAX_LINE_LENGTH)}needle`
    const text = `needle\n${longLine}`
    const hash = `Q${crypto.hash('sha256', text, 'base64url')}`
    nock(BLOB_HOST)
      .get(`/blob/${hash}`)
      .reply(200, text, { 'content-type': 'text/plain' })

    const result = await definePackageFileGrepTool().handler(
      { hash, pattern: 'needle' },
      withToken,
    )
    expect(result.content[0]!.text).toMatch(/1 match for \/needle\//)
    expect(result.content[0]!.text).toContain('first 10000 characters')
    const missed = await definePackageFileGrepTool().handler(
      { hash, pattern: 'xneedle' },
      withToken,
    )
    expect(missed.content[0]!.text).toContain('no matches')
    expect(missed.content[0]!.text).toContain('first 10000 characters')
  })

  test('reports a timed out search as invalid input', async () => {
    const hash = `Q${crypto.hash('sha256', 'text', 'base64url')}`
    nock(BLOB_HOST)
      .get(`/blob/${hash}`)
      .reply(200, 'text', { 'content-type': 'text/plain' })
    const search = vi
      .spyOn(grepWorker, 'runGrepInWorker')
      .mockResolvedValueOnce({ kind: 'timeout' })
    try {
      const result = await definePackageFileGrepTool().handler(
        { hash, pattern: 'text' },
        withToken,
      )
      expect(classifyToolOutcome(result)).toBe('invalid')
      expect(result.content[0]!.text).toContain(
        `Search stopped after ${GREP_TIMEOUT_MS} ms`,
      )
    } finally {
      search.mockRestore()
    }
  })

  test('surfaces a blob fetch failure as an isError result', async () => {
    const hash = uniqueHash()
    nock(BLOB_HOST).get(`/blob/${hash}`).reply(502, 'upstream is down')

    const result = await definePackageFileGrepTool().handler(
      { hash, pattern: 'x' },
      withToken,
    )
    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toMatch(
      new RegExp(`Error grepping blob ${hash}: blob fetch 502`),
    )
  })

  test('refuses to grep binary content', async () => {
    const hash = hashOf(Buffer.from([0x00, 0x01, 0x02]))
    nock(BLOB_HOST)
      .get(`/blob/${hash}`)
      .reply(200, Buffer.from([0x00, 0x01, 0x02]))

    const result = await definePackageFileGrepTool().handler(
      { hash, pattern: 'x' },
      withToken,
    )
    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toMatch(/appears to be binary/)
  })
})

describe('runGrepInWorker', () => {
  test('stops a pending worker at its deadline', async () => {
    vi.useFakeTimers()
    try {
      const search = runGrepInWorker({
        cap: 100,
        flags: '',
        pattern: 'text',
        text: 'text',
        timeoutMs: 50,
      })
      vi.advanceTimersByTime(50)
      await expect(search).resolves.toEqual({ kind: 'timeout' })
    } finally {
      vi.useRealTimers()
    }
  })

  test('returns matching line indexes', async () => {
    const result = await runGrepInWorker({
      cap: 100,
      flags: 'i',
      pattern: '^b',
      text: 'a\r\nB\nb',
    })
    expect(result).toEqual({
      kind: 'matches',
      clipped: false,
      matchIndexes: [1, 2],
    })
  })
})
