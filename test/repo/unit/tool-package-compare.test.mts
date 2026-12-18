import nock from 'nock'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'

import { extractToolAuditResources } from '../../../lib/tool-audit-event.mts'
import {
  MAX_ALERT_CHANGES,
  MAX_ALERT_ROWS,
  MAX_COMPARE_PURLS,
  MAX_FILE_DIFF_LINES,
  definePackageCompareTool,
  diffAlerts,
  diffFileEntries,
  formatFileDiff,
  handlePackageCompare,
} from '../../../lib/tool-package-compare.mts'
import { classifyToolFailure } from '../../../lib/tool-outcome.mts'
import { TOOL_REQUIRED_SCOPES } from '../../../lib/tool-scopes.mts'

const API = 'https://api.socket.dev'
const options = { accessToken: 'tok' }

function artifact(
  name: string,
  version: string,
  score: Record<string, number> | undefined,
  alerts: Array<{ type: string; severity: string }> = [],
): Record<string, unknown> {
  return {
    type: 'npm',
    name,
    version,
    inputPurl: `pkg:npm/${name}@${version}`,
    ...(score ? { score: { overall: 0.8, ...score } } : {}),
    alerts,
  }
}

function replyPurl(...documents: Array<Record<string, unknown>>): nock.Scope {
  return nock(API)
    .post('/v0/purl')
    .query(true)
    .reply(200, documents.map(doc => JSON.stringify(doc)).join('\n') + '\n', {
      'content-type': 'application/x-ndjson',
    })
}

function textOf(result: { content: Array<{ text: string }> }): string {
  return result.content[0]!.text
}

beforeEach(() => {
  nock.disableNetConnect()
})

afterEach(() => {
  nock.cleanAll()
  nock.enableNetConnect()
})

describe('package_compare schema', () => {
  test('caps the PURL count and needs the packages:list scope', () => {
    const { inputSchema, name } = definePackageCompareTool()
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the emitted schema is typed as generic JSON; the shape is fixed by the tool's Type.Object.
    const purls = inputSchema.properties!['purls'] as unknown as {
      minItems: number
      maxItems: number
    }
    expect(purls.minItems).toBe(2)
    expect(purls.maxItems).toBe(MAX_COMPARE_PURLS)
    expect(inputSchema.required).toEqual(['purls'])
    expect(TOOL_REQUIRED_SCOPES.get(name)).toEqual(['packages:list'])
  })

  test('rejects more PURLs than the cap before any request', () => {
    const { validateInput } = definePackageCompareTool()
    const purls = Array.from(
      { length: MAX_COMPARE_PURLS + 1 },
      (_, i) => `pkg:npm/p${i}@1.0.0`,
    )
    expect(validateInput({ purls }).valid).toBe(false)
    expect(validateInput({ purls: purls.slice(0, 2) }).valid).toBe(true)
  })
})

describe('package_compare handler', () => {
  test('renders scores side by side with deltas and flags new, removed and worse alerts', async () => {
    const scope = replyPurl(
      artifact('left-pad', '1.0.0', { quality: 0.9, maintenance: 0.7 }, [
        { type: 'usesEval', severity: 'low' },
        { type: 'unmaintained', severity: 'low' },
      ]),
      artifact('left-pad', '2.0.0', { quality: 0.85, maintenance: 0.9 }, [
        { type: 'usesEval', severity: 'high' },
        { type: 'networkAccess', severity: 'middle' },
      ]),
    )
    const result = await handlePackageCompare(
      { purls: ['pkg:npm/left-pad@1.0.0', 'pkg:npm/left-pad@2.0.0'] },
      options,
    )
    expect(scope.isDone()).toBe(true)
    expect(result.isError).toBeUndefined()
    const text = textOf(result)
    expect(text).toContain(
      '[1] pkg:npm/left-pad@1.0.0  Report: https://socket.dev/npm/package/left-pad',
    )
    expect(text).toContain('| score | [1] | [2] |')
    expect(text).toContain('| overall | 80 | 80 |')
    expect(text).toContain('| quality | 90 | 85 (-5) |')
    expect(text).toContain('| maintenance | 70 | 90 (+20) |')
    expect(text).toContain('| usesEval | low | high |')
    expect(text).toContain('| networkAccess | - | middle |')
    expect(text).toContain('| unmaintained | low | - |')
    expect(text).toContain('  New: networkAccess (middle)')
    expect(text).toContain('  Worse: usesEval (low -> high)')
    expect(text).toContain('  Removed: unmaintained (low)')
    expect(text).not.toContain('File diff')
  })

  test('sends every PURL in one batched /v0/purl call', async () => {
    const purls = ['pkg:npm/a@1.0.0', 'pkg:npm/b@1.0.0', 'pkg:npm/c@1.0.0']
    const scope = nock(API)
      .post('/v0/purl', { components: purls.map(purl => ({ purl })) })
      .query(true)
      .reply(
        200,
        [
          artifact('a', '1.0.0', {}),
          artifact('b', '1.0.0', {}),
          artifact('c', '1.0.0', {}),
        ]
          .map(doc => JSON.stringify(doc))
          .join('\n'),
        { 'content-type': 'application/x-ndjson' },
      )
    const result = await handlePackageCompare({ purls }, options)
    expect(scope.isDone()).toBe(true)
    expect(textOf(result)).toContain('[2]: no new, removed or worse alerts')
    expect(textOf(result)).toContain('[3]: no new, removed or worse alerts')
  })

  test('marks a missing candidate and a missing baseline', async () => {
    replyPurl(artifact('a', '1.0.0', {}))
    const missingCandidate = await handlePackageCompare(
      { purls: ['pkg:npm/a@1.0.0', 'pkg:npm/nope@9.9.9'] },
      options,
    )
    expect(textOf(missingCandidate)).toContain(
      '[2] pkg:npm/nope@9.9.9: Not found',
    )
    expect(textOf(missingCandidate)).toContain('[2]: not found')

    replyPurl(artifact('a', '1.0.0', {}))
    const missingBaseline = await handlePackageCompare(
      { purls: ['pkg:npm/nope@9.9.9', 'pkg:npm/a@1.0.0'] },
      options,
    )
    expect(textOf(missingBaseline)).toContain(
      'Alert changes: unavailable, the baseline [1] was not found.',
    )
  })

  test('answers an error when no package is found', async () => {
    replyPurl()
    const result = await handlePackageCompare(
      { purls: ['pkg:npm/x@1.0.0', 'pkg:npm/y@1.0.0'] },
      options,
    )
    expect(result.isError).toBe(true)
    expect(textOf(result)).toContain('No packages were found')
  })

  test('rejects an invalid PURL and fileDiff with more than two PURLs without calling Socket', async () => {
    const invalid = await handlePackageCompare(
      { purls: ['pkg:npm/a@1.0.0', 'not-a-purl'] },
      options,
    )
    expect(invalid.isError).toBe(true)
    expect(textOf(invalid)).toContain('purls[1]')

    const tooMany = await handlePackageCompare(
      {
        purls: ['pkg:npm/a@1.0.0', 'pkg:npm/b@1.0.0', 'pkg:npm/c@1.0.0'],
        fileDiff: true,
      },
      options,
    )
    expect(tooMany.isError).toBe(true)
    expect(textOf(tooMany)).toContain('fileDiff compares exactly two PURLs')
  })

  test('surfaces a 403 from /v0/purl as an upstream failure', async () => {
    nock(API).post('/v0/purl').query(true).reply(403, 'forbidden')
    const result = await handlePackageCompare(
      { purls: ['pkg:npm/a@1.0.0', 'pkg:npm/b@1.0.0'] },
      options,
    )
    expect(result.isError).toBe(true)
    expect(textOf(result)).toContain('[403]')
    expect(classifyToolFailure(result)).toBeDefined()
  })

  test('diffs the file trees of two versions through the file-list endpoint', async () => {
    replyPurl(artifact('a', '1.0.0', {}), artifact('a', '2.0.0', {}))
    const files = (entries: Array<[string, number, string]>) => ({
      files: entries.map(([path, size, hash]) => ({
        path,
        type: 'file',
        size,
        hash,
      })),
    })
    const lists = nock(API)
      .get(`/v0/purl/file-list/${encodeURIComponent('pkg:npm/a@1.0.0')}`)
      .matchHeader('authorization', 'Bearer tok')
      .reply(
        200,
        files([
          ['package.json', 100, 'h1'],
          ['index.js', 2048, 'h2'],
          ['old.js', 10, 'h3'],
        ]),
      )
      .get(`/v0/purl/file-list/${encodeURIComponent('pkg:npm/a@2.0.0')}`)
      .reply(
        200,
        files([
          ['package.json', 100, 'h1'],
          ['index.js', 4096, 'h4'],
          ['postinstall.js', 50, 'h5'],
        ]),
      )
    const result = await handlePackageCompare(
      { purls: ['pkg:npm/a@1.0.0', 'pkg:npm/a@2.0.0'], fileDiff: true },
      options,
    )
    expect(lists.isDone()).toBe(true)
    const text = textOf(result)
    expect(text).toContain(
      'File diff [1] -> [2]: 1 added, 1 removed, 1 changed, 1 unchanged',
    )
    expect(text).toContain('+ postinstall.js  50B')
    expect(text).toContain('~ index.js  2.0K -> 4.0K')
    expect(text).toContain('- old.js  10B')
  })

  test('keeps the comparison when the file-list endpoint fails', async () => {
    replyPurl(artifact('a', '1.0.0', {}), artifact('a', '2.0.0', {}))
    nock(API)
      .get(/\/v0\/purl\/file-list\//)
      .twice()
      .reply(404, { error: { message: 'gone' } })
    const result = await handlePackageCompare(
      { purls: ['pkg:npm/a@1.0.0', 'pkg:npm/a@2.0.0'], fileDiff: true },
      options,
    )
    expect(result.isError).toBeUndefined()
    expect(textOf(result)).toContain('| score | [1] | [2] |')
    expect(textOf(result)).toContain('File diff: unavailable.')
  })
})

describe('output caps', () => {
  test('caps the alert table rows and keeps the most severe', async () => {
    const many = Array.from({ length: MAX_ALERT_ROWS + 5 }, (_, i) => ({
      type: `lowAlert${String(i).padStart(2, '0')}`,
      severity: 'low',
    }))
    replyPurl(
      artifact('a', '1.0.0', {}, [{ type: 'malware', severity: 'critical' }]),
      artifact('a', '2.0.0', {}, many),
    )
    const text = textOf(
      await handlePackageCompare(
        { purls: ['pkg:npm/a@1.0.0', 'pkg:npm/a@2.0.0'] },
        options,
      ),
    )
    const rows = text
      .split('\n')
      .filter(line => /^\| \w+ \| (critical|low|-) /.test(line))
    expect(rows).toHaveLength(MAX_ALERT_ROWS)
    expect(rows[0]).toBe('| malware | critical | - |')
    expect(text).toContain('6 more alert type(s) not shown')
    // The change list is capped separately.
    expect(text).toContain(`and ${MAX_ALERT_ROWS + 5 - MAX_ALERT_CHANGES} more`)
  })

  test('caps the file diff lines', () => {
    const after = Array.from({ length: MAX_FILE_DIFF_LINES + 20 }, (_, i) => ({
      path: `f${i}.js`,
      type: 'file' as const,
      size: 1,
      hash: `h${i}`,
    }))
    const text = formatFileDiff(diffFileEntries([], after))
    const lines = text.split('\n')
    expect(lines[0]).toContain(`${MAX_FILE_DIFF_LINES + 20} added`)
    expect(lines.filter(line => line.startsWith('+ '))).toHaveLength(
      MAX_FILE_DIFF_LINES,
    )
    expect(lines.at(-1)).toContain('20 more changed path(s) not shown')
  })
})

describe('diffAlerts', () => {
  test('a lower severity is neither new nor worse', () => {
    const changes = diffAlerts(
      new Map([['usesEval', 'high']]),
      new Map([['usesEval', 'low']]),
    )
    expect(changes).toEqual({ added: [], removed: [], worse: [] })
  })
})

describe('diffFileEntries', () => {
  test('falls back to size when a side has no hash and skips directories', () => {
    const diff = diffFileEntries(
      [
        { path: 'a.js', type: 'file', size: 1 },
        { path: 'lib', type: 'dir' },
      ],
      [
        { path: 'a.js', type: 'file', size: 2 },
        { path: 'lib', type: 'dir' },
      ],
    )
    expect(diff.changed).toHaveLength(1)
    expect(diff.added).toEqual([])
    expect(diff.unchanged).toBe(0)
  })
})

describe('package_compare audit resources', () => {
  test('records each PURL as a package resource', () => {
    expect(
      extractToolAuditResources(
        'package_compare',
        {
          purls: [
            'pkg:npm/%40babel/core@7.0.0',
            'pkg:maven/org.example/lib@1.0',
          ],
        },
        { inputValidated: true },
      ).resources,
    ).toEqual([
      {
        kind: 'package',
        ecosystem: 'npm',
        name: '@babel/core',
        version: '7.0.0',
      },
      {
        kind: 'package',
        ecosystem: 'maven',
        name: 'org.example:lib',
        version: '1.0',
      },
    ])
  })
})
