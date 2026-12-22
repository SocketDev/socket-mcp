import { Readable } from 'node:stream'

import nock from 'nock'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'

import {
  classifyToolFailure,
  classifyToolOutcome,
} from '../../../lib/tool-outcome.mts'
import { defineScanSummaryTool } from '../../../lib/tool-scan-summary.mts'
import type {
  ToolCallResult,
  ToolHandlerExtra,
} from '../../../lib/tool-types.mts'

const API = 'https://api.socket.dev'
const withToken: ToolHandlerExtra = { accessToken: 'tok' }

const METADATA = {
  id: 'scan-1',
  repository_slug: 'web',
  workspace: '',
  branch: 'main',
  commit_hash: 'abc123',
  pull_request: null,
  scan_type: 'socket',
  scan_state: null,
  incomplete: false,
  html_report_url: 'https://socket.dev/dashboard/org/my-org/sbom/scan-1',
  created_at: '2026-12-01T00:00:00Z',
  // Left out of the summary.
  api_url: 'https://api.socket.dev/v0/orgs/my-org/full-scans/scan-1',
  committers: ['someone'],
  ci_job_url: 'https://ci.example/job/1',
}

const SCAN_SUMMARY = {
  id: 'scan-1',
  repository_slug: 'web',
  workspace: '',
  branch: 'main',
  commit_hash: 'abc123',
  pull_request: null,
  scan_type: 'socket',
  scan_state: null,
  incomplete: false,
  html_report_url: 'https://socket.dev/dashboard/org/my-org/sbom/scan-1',
  created_at: '2026-12-01T00:00:00Z',
}

function ndjson(lines: unknown[]): string {
  return `${lines.map(line => JSON.stringify(line)).join('\n')}\n`
}

const ARTIFACTS = [
  {
    type: 'npm',
    name: 'left-pad',
    version: '1.0.0',
    alerts: [
      { type: 'malware', severity: 'critical', action: 'error' },
      { type: 'usesEval', severity: 'middle', action: 'warn' },
      { type: 'unmaintained', severity: 'low', action: 'ignore' },
    ],
  },
  {
    type: 'npm',
    name: 'lodash',
    version: '4.17.21',
    alerts: [{ type: 'cve', severity: 'high', action: 'monitor' }],
  },
  { type: 'npm', name: 'clean', version: '1.0.0', alerts: [] },
  { _type: 'scores', value: { overall: 0.9 } },
]

function run(args: Record<string, unknown>) {
  return defineScanSummaryTool().handler(args, withToken)
}

function parse(result: ToolCallResult): unknown {
  return JSON.parse(result.content[0]!.text!)
}

beforeEach(() => {
  nock.disableNetConnect()
})

afterEach(() => {
  nock.cleanAll()
  nock.enableNetConnect()
})

describe('scan_summary tool handler', () => {
  test('lists repositories when no repo or scan is named', async () => {
    nock(API)
      .matchHeader('authorization', 'Bearer tok')
      .get('/v0/orgs/my-org/repos')
      .query({
        page: '2',
        per_page: '10',
        sort: 'updated_at',
        direction: 'desc',
      })
      .reply(200, {
        results: [
          {
            id: 'repo-1',
            slug: 'web',
            workspace: '',
            name: 'web',
            default_branch: 'main',
            head_full_scan_id: 'scan-1',
            updated_at: '2026-12-01T00:00:00Z',
            description: 'dropped',
            integration_meta: { type: 'github' },
          },
        ],
        nextPage: 3,
      })

    const result = await run({ org_slug: 'my-org', page: 2, per_page: 10 })
    expect(result.isError).toBeUndefined()
    expect(parse(result)).toEqual({
      repositories: [
        {
          id: 'repo-1',
          slug: 'web',
          workspace: '',
          name: 'web',
          default_branch: 'main',
          head_full_scan_id: 'scan-1',
          updated_at: '2026-12-01T00:00:00Z',
        },
      ],
      nextPage: 3,
    })
  })

  test("summarizes the repository's head scan with alert counts", async () => {
    nock(API)
      .get('/v0/orgs/my-org/repos/web')
      .reply(200, {
        slug: 'web',
        workspace: '',
        default_branch: 'main',
        head_full_scan_id: 'scan-1',
      })
      .get('/v0/orgs/my-org/full-scans/scan-1/metadata')
      .reply(200, METADATA)
      .get('/v0/orgs/my-org/full-scans/scan-1')
      .query({ if_cached: 'true', include_license_details: 'false' })
      .reply(200, ndjson(ARTIFACTS))

    const result = await run({ org_slug: 'my-org', repo_slug: 'web' })
    expect(result.isError).toBeUndefined()
    expect(parse(result)).toEqual({
      scan: SCAN_SUMMARY,
      alert_counts: {
        artifacts: 3,
        alerts: 3,
        by_severity: { critical: 1, high: 1, middle: 1, low: 0 },
        by_action: { error: 1, warn: 1, monitor: 1 },
      },
    })
  })

  test('counts lines split across stream chunks', async () => {
    const body = ndjson(ARTIFACTS)
    nock(API)
      .get('/v0/orgs/my-org/full-scans/scan-1/metadata')
      .reply(200, METADATA)
      .get('/v0/orgs/my-org/full-scans/scan-1')
      .query(true)
      .reply(200, () => {
        // Seven-byte chunks cut through every line.
        const chunks: string[] = []
        for (let i = 0; i < body.length; i += 7) {
          chunks.push(body.slice(i, i + 7))
        }
        return Readable.from(chunks)
      })

    const result = await run({ org_slug: 'my-org', full_scan_id: 'scan-1' })
    expect(parse(result)).toMatchObject({
      alert_counts: { artifacts: 3, alerts: 3 },
    })
  })

  test('finds the latest scan matching filters, in the workspace the repository resolved to', async () => {
    nock(API)
      .get('/v0/orgs/my-org/repos/web')
      .query({ workspace: 'team' })
      .reply(200, { slug: 'web', workspace: 'team', default_branch: 'main' })
      .get('/v0/orgs/my-org/full-scans')
      .query({
        repo: 'web',
        workspace: 'team',
        branch: 'feature',
        pull_request: '42',
        sort: 'created_at',
        direction: 'desc',
        per_page: '1',
      })
      .reply(200, { results: [{ id: 'scan-1' }] })
      .get('/v0/orgs/my-org/full-scans/scan-1/metadata')
      .reply(200, METADATA)

    const result = await run({
      org_slug: 'my-org',
      repo_slug: 'web',
      workspace: 'team',
      branch: 'feature',
      pull_request: 42,
      include_alert_counts: false,
    })
    expect(parse(result)).toEqual({ scan: SCAN_SUMMARY })
  })

  test('falls back to the latest default-branch scan when the repository has no head', async () => {
    nock(API)
      .get('/v0/orgs/my-org/repos/web')
      .reply(200, {
        slug: 'web',
        default_branch: 'main',
        head_full_scan_id: null,
      })
      .get('/v0/orgs/my-org/full-scans')
      .query({
        repo: 'web',
        branch: 'main',
        sort: 'created_at',
        direction: 'desc',
        per_page: '1',
      })
      .reply(200, { results: [{ id: 'scan-1' }] })
      .get('/v0/orgs/my-org/full-scans/scan-1/metadata')
      .reply(200, METADATA)

    const result = await run({
      org_slug: 'my-org',
      repo_slug: 'web',
      include_alert_counts: false,
    })
    expect(parse(result)).toEqual({ scan: SCAN_SUMMARY })
  })

  test('says so when no scan matches the filters', async () => {
    nock(API)
      .get('/v0/orgs/my-org/repos/web')
      .reply(200, { slug: 'web', head_full_scan_id: 'scan-1' })
      .get('/v0/orgs/my-org/full-scans')
      .query(true)
      .reply(200, { results: [] })

    const result = await run({
      org_slug: 'my-org',
      repo_slug: 'web',
      branch: 'gone',
    })
    expect(result.isError).toBeUndefined()
    expect(parse(result)).toEqual({
      scan: null,
      message: 'No full scan found for this repository and filters.',
    })
  })

  test.each([
    [{ branch: 'main' }, 'branch needs repo_slug.'],
    [
      { full_scan_id: 'scan-1', repo_slug: 'web', pull_request: 7 },
      'full_scan_id names one scan; drop repo_slug, pull_request.',
    ],
  ])(
    'rejects filters it would otherwise ignore: %j',
    async (extra, message) => {
      const result = await run({ org_slug: 'my-org', ...extra })
      expect(result.isError).toBe(true)
      expect(result.content[0]!.text!).toBe(
        `Invalid tool arguments: ${message}`,
      )
      expect(classifyToolOutcome(result)).toBe('invalid')
    },
  )

  test('keeps a malformed result line out of the response', async () => {
    nock(API)
      .get('/v0/orgs/my-org/full-scans/scan-1/metadata')
      .reply(200, METADATA)
      .get('/v0/orgs/my-org/full-scans/scan-1')
      .query(true)
      .reply(200, '{"name":"secret-internal-pkg", trunc\n')

    const result = await run({ org_slug: 'my-org', full_scan_id: 'scan-1' })
    expect(result.content[0]!.text!).not.toContain('secret-internal-pkg')
    expect(parse(result)).toMatchObject({
      alert_counts: null,
      alert_counts_unavailable: 'scan result has a malformed line',
    })
  })

  test('returns metadata without counts when the scan result is not stored', async () => {
    nock(API)
      .get('/v0/orgs/my-org/full-scans/scan-1/metadata')
      .reply(200, METADATA)
      .get('/v0/orgs/my-org/full-scans/scan-1')
      .query({ if_cached: 'true', include_license_details: 'false' })
      .reply(404, { error: { message: 'Full scan results are not cached' } })

    const result = await run({ org_slug: 'my-org', full_scan_id: 'scan-1' })
    expect(result.isError).toBeUndefined()
    expect(parse(result)).toEqual({
      scan: SCAN_SUMMARY,
      alert_counts: null,
      alert_counts_unavailable: 'Socket has not stored this scan’s result',
    })
  })

  test('returns metadata without counts when the stream fails', async () => {
    nock(API)
      .get('/v0/orgs/my-org/full-scans/scan-1/metadata')
      .reply(200, METADATA)
      .get('/v0/orgs/my-org/full-scans/scan-1')
      .query(true)
      .reply(500, 'boom')

    const result = await run({ org_slug: 'my-org', full_scan_id: 'scan-1' })
    expect(result.isError).toBeUndefined()
    expect(parse(result)).toEqual({
      scan: SCAN_SUMMARY,
      alert_counts: null,
      alert_counts_unavailable: 'full-scan endpoint 500: boom',
    })
  })

  test('names the missing scopes when Socket refuses the token', async () => {
    nock(API)
      .get('/v0/orgs/my-org/repos')
      .query(true)
      .reply(403, { error: { message: 'Insufficient permissions' } })

    const result = await run({ org_slug: 'my-org' })
    expect(result.isError).toBe(true)
    expect(result.content[0]!.text!).toMatch(
      /^Error summarizing scans for my-org: repositories endpoint 403: .*This tool needs the `repo:list` and `full-scans:list` scopes on your Socket token; use a token or sign-in that grants them\.$/su,
    )
    expect(classifyToolOutcome(result)).toBe('denied')
    expect(classifyToolFailure(result)).toMatchObject({
      cause: 'upstream_denied',
      status: 403,
    })
  })

  test('returns an isError result on a 5xx, classified upstream_5xx', async () => {
    nock(API)
      .get('/v0/orgs/my-org/full-scans/scan-1/metadata')
      .reply(502, 'bad gateway')

    const result = await run({ org_slug: 'my-org', full_scan_id: 'scan-1' })
    expect(result.isError).toBe(true)
    expect(result.content[0]!.text!).toBe(
      'Error summarizing scans for my-org: full-scan metadata endpoint 502: bad gateway',
    )
    expect(classifyToolFailure(result)).toMatchObject({
      cause: 'upstream_5xx',
      status: 502,
    })
  })
})
