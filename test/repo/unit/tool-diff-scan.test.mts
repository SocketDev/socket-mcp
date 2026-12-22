import nock from 'nock'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'

import {
  compactDiffArtifact,
  defineDiffScanTool,
} from '../../../lib/tool-diff-scan.mts'
import {
  classifyToolFailure,
  classifyToolOutcome,
} from '../../../lib/tool-outcome.mts'
import type {
  ToolCallResult,
  ToolHandlerExtra,
} from '../../../lib/tool-types.mts'

const API = 'https://api.socket.dev'
const withToken: ToolHandlerExtra = { accessToken: 'tok' }
// Stored results only: `if_cached` never queues a computation.
const DIFF_QUERY = {
  if_cached: 'true',
  omit_unchanged: 'true',
}

function run(args: Record<string, unknown>) {
  return defineDiffScanTool().handler(args, withToken)
}

function parse(result: ToolCallResult): unknown {
  return JSON.parse(result.content[0]!.text!)
}

function artifact(name: string, alerts: unknown[] = []) {
  return {
    type: 'npm',
    name,
    version: '1.0.0',
    diffType: 'added',
    licenseDetails: [{ spdxDisj: 'MIT' }],
    capabilities: { env: true },
    score: { overall: 0.5 },
    alerts,
  }
}

function scanRef(id: string, branch: string) {
  return {
    id,
    repository_slug: 'web',
    branch,
    commit_hash: `${id}-sha`,
    pull_request: branch === 'main' ? null : 7,
    committers: ['someone'],
    api_url: 'dropped',
  }
}

beforeEach(() => {
  nock.disableNetConnect()
})

afterEach(() => {
  nock.cleanAll()
  nock.enableNetConnect()
})

describe('diff_scan tool handler', () => {
  test('lists diff scans with filters and the pagination cursor', async () => {
    nock(API)
      .matchHeader('authorization', 'Bearer tok')
      .get('/v0/orgs/my-org/diff-scans')
      .query({
        repository_id: 'repo-1',
        before_full_scan_id: 'scan-a',
        after_full_scan_id: 'scan-b',
        per_page: '5',
        startAfterCursor: 'cursor-2',
      })
      .reply(200, {
        results: [
          {
            id: 'diff-1',
            repository_id: 'repo-1',
            before_full_scan_id: 'scan-a',
            after_full_scan_id: 'scan-b',
            created_at: '2026-12-01T00:00:00Z',
            organization_id: 'dropped',
          },
        ],
        endCursor: 'cursor-3',
      })

    const result = await run({
      org_slug: 'my-org',
      repository_id: 'repo-1',
      before_full_scan_id: 'scan-a',
      after_full_scan_id: 'scan-b',
      per_page: 5,
      cursor: 'cursor-2',
    })
    expect(result.isError).toBeUndefined()
    expect(parse(result)).toEqual({
      results: [
        {
          id: 'diff-1',
          repository_id: 'repo-1',
          before_full_scan_id: 'scan-a',
          after_full_scan_id: 'scan-b',
          created_at: '2026-12-01T00:00:00Z',
        },
      ],
      endCursor: 'cursor-3',
    })
  })

  test('lists with the default page size and no filters', async () => {
    nock(API)
      .get('/v0/orgs/my-org/diff-scans')
      .query({ per_page: '20' })
      .reply(200, { results: [] })

    expect(parse(await run({ org_slug: 'my-org' }))).toEqual({
      results: [],
      endCursor: null,
    })
  })

  test('returns compacted artifact changes with exact counts', async () => {
    nock(API)
      .get('/v0/orgs/my-org/diff-scans/diff-1')
      .query(DIFF_QUERY)
      .reply(200, {
        diff_scan: {
          id: 'diff-1',
          repository_id: 'repo-1',
          html_url: 'https://socket.dev/diff/diff-1',
          organization_id: 'dropped',
          before_full_scan: scanRef('scan-a', 'main'),
          after_full_scan: scanRef('scan-b', 'feature'),
          incomplete: false,
          artifacts: {
            added: [
              artifact('evil', [
                {
                  type: 'malware',
                  severity: 'critical',
                  action: 'error',
                  props: {},
                },
                { type: 'unmaintained', severity: 'low', action: 'ignore' },
              ]),
            ],
            removed: [artifact('old')],
            updated: [],
            replaced: [],
            unchanged: null,
          },
        },
      })

    const result = await run({ org_slug: 'my-org', diff_scan_id: 'diff-1' })
    expect(result.isError).toBeUndefined()
    expect(parse(result)).toEqual({
      status: 'ready',
      id: 'diff-1',
      repository_id: 'repo-1',
      html_url: 'https://socket.dev/diff/diff-1',
      before_full_scan: {
        id: 'scan-a',
        repository_slug: 'web',
        branch: 'main',
        commit_hash: 'scan-a-sha',
        pull_request: null,
      },
      after_full_scan: {
        id: 'scan-b',
        repository_slug: 'web',
        branch: 'feature',
        commit_hash: 'scan-b-sha',
        pull_request: 7,
      },
      incomplete: false,
      counts: { added: 1, removed: 1, updated: 0, replaced: 0 },
      truncated: false,
      artifacts: {
        added: [
          {
            type: 'npm',
            name: 'evil',
            version: '1.0.0',
            alerts: [
              { type: 'malware', severity: 'critical', action: 'error' },
            ],
          },
        ],
        removed: [{ type: 'npm', name: 'old', version: '1.0.0', alerts: [] }],
        updated: [],
        replaced: [],
      },
    })
  })

  test('caps each group at 100 artifacts and says so', async () => {
    const added = Array.from({ length: 150 }, (_, i) => artifact(`pkg-${i}`))
    nock(API)
      .get('/v0/orgs/my-org/diff-scans/diff-1')
      .query(DIFF_QUERY)
      .reply(200, { diff_scan: { id: 'diff-1', artifacts: { added } } })

    const data = parse(
      await run({ org_slug: 'my-org', diff_scan_id: 'diff-1' }),
    )
    expect(data).toMatchObject({
      counts: { added: 150, removed: 0, updated: 0, replaced: 0 },
      truncated: true,
    })
    expect(
      (data as { artifacts: { added: unknown[] } }).artifacts.added,
    ).toHaveLength(100)
  })

  test('reports a diff with no stored result as not_cached, not an error', async () => {
    nock(API)
      .get('/v0/orgs/my-org/diff-scans/diff-1')
      .query(DIFF_QUERY)
      .reply(404, { error: { message: 'Diff scan results are not cached' } })

    const result = await run({ org_slug: 'my-org', diff_scan_id: 'diff-1' })
    expect(result.isError).toBeUndefined()
    expect(classifyToolOutcome(result)).toBe('success')
    expect(parse(result)).toEqual({
      status: 'not_cached',
      id: 'diff-1',
      message:
        'Socket has no stored result for this diff scan, and this read-only tool does not start one.',
    })
  })

  test('keeps an unknown diff scan id a 404 error', async () => {
    nock(API)
      .get('/v0/orgs/my-org/diff-scans/diff-1')
      .query(DIFF_QUERY)
      .reply(404, { error: { message: 'Diff scan not found' } })

    const result = await run({ org_slug: 'my-org', diff_scan_id: 'diff-1' })
    expect(result.isError).toBe(true)
    expect(classifyToolFailure(result)).toMatchObject({
      cause: 'upstream_4xx',
      status: 404,
    })
  })

  test.each([
    ['no diff_scan', { id: 'diff-1' }],
    ['no artifacts', { diff_scan: { id: 'diff-1' } }],
  ])(
    'reports a 200 with %s as an error, not an empty diff',
    async (_name, body) => {
      nock(API)
        .get('/v0/orgs/my-org/diff-scans/diff-1')
        .query(DIFF_QUERY)
        .reply(200, body)

      const result = await run({ org_slug: 'my-org', diff_scan_id: 'diff-1' })
      expect(result.isError).toBe(true)
      expect(result.content[0]!.text).toBe(
        'Error fetching diff scans for my-org: Diff scan response is missing its artifacts.',
      )
    },
  )

  test('rejects list arguments alongside diff_scan_id', async () => {
    const result = await run({
      org_slug: 'my-org',
      diff_scan_id: 'diff-1',
      cursor: 'next',
    })
    expect(result.content[0]!.text!).toBe(
      'Invalid tool arguments: diff_scan_id reads one diff scan; drop cursor.',
    )
    expect(classifyToolOutcome(result)).toBe('invalid')
  })

  test('names the missing scope when Socket refuses the token', async () => {
    nock(API)
      .get('/v0/orgs/my-org/diff-scans/diff-1')
      .query(true)
      .reply(403, { error: { message: 'Insufficient permissions' } })

    const result = await run({ org_slug: 'my-org', diff_scan_id: 'diff-1' })
    expect(result.isError).toBe(true)
    expect(result.content[0]!.text!).toMatch(
      /^Error fetching diff scans for my-org: diff-scan endpoint 403: .*This tool needs the `diff-scans:list` scope on your Socket token; use a token or sign-in that grants it\.$/su,
    )
    expect(classifyToolOutcome(result)).toBe('denied')
  })

  test('records a deadline as a timeout, not an exception', async () => {
    nock(API)
      .get('/v0/orgs/my-org/diff-scans')
      .query(true)
      .delay(200)
      .reply(200, {})
    const timeout = AbortSignal.timeout
    AbortSignal.timeout = () => timeout.call(AbortSignal, 20)
    try {
      const result = await run({ org_slug: 'my-org' })
      expect(result.isError).toBe(true)
      expect(result.content[0]!.text!).toBe(
        'Error fetching diff scans for my-org: diff-scans endpoint timed out: The operation was aborted due to timeout',
      )
      expect(classifyToolFailure(result)).toMatchObject({ cause: 'timeout' })
    } finally {
      AbortSignal.timeout = timeout
    }
  })

  test('returns an isError result on a 5xx, classified upstream_5xx', async () => {
    nock(API).get('/v0/orgs/my-org/diff-scans').query(true).reply(503, 'down')

    const result = await run({ org_slug: 'my-org' })
    expect(result.isError).toBe(true)
    expect(result.content[0]!.text!).toBe(
      'Error fetching diff scans for my-org: diff-scans endpoint 503: down',
    )
    expect(classifyToolFailure(result)).toMatchObject({
      cause: 'upstream_5xx',
      status: 503,
    })
  })
})

test('compactDiffArtifact caps alerts per artifact and keeps the total', () => {
  const alerts = Array.from({ length: 25 }, (_, i) => ({
    type: `t${i}`,
    severity: 'low',
    action: 'warn',
  }))
  const compact = compactDiffArtifact(artifact('noisy', alerts))
  expect(compact['alerts']).toHaveLength(20)
  expect(compact['alerts_total']).toBe(25)
})
