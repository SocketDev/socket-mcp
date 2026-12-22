import { gzipSync } from 'node:zlib'

import nock from 'nock'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'

import {
  defineFixSuggestionsTool,
  MAX_LISTED_VULNERABILITIES,
} from '../../../lib/tool-fix-suggestions.mts'
import {
  classifyToolFailure,
  classifyToolOutcome,
} from '../../../lib/tool-outcome.mts'
import type {
  ToolCallResult,
  ToolHandlerExtra,
} from '../../../lib/tool-types.mts'

const API = 'https://api.socket.dev'
const COMPUTATIONS = '/v0/orgs/my-org/fixes/computations'
const ID = '0b8f7a4e-4f7b-4c63-9d3e-2f0a1c9d8e71'

const withToken: ToolHandlerExtra = { accessToken: 'tok' }

// A fake clock: each wait between status reads moves time forward by its
// length, so the time budget runs out deterministically and instantly.
function fakeTime() {
  let now = 1_000_000
  const waits: number[] = []
  return {
    waits,
    now: () => now,
    sleep: async (ms: number) => {
      waits.push(ms)
      now += ms
    },
  }
}

function tool(clock = fakeTime()) {
  return defineFixSuggestionsTool({
    baseUrl: API,
    now: clock.now,
    sleep: clock.sleep,
  })
}

function parse(result: ToolCallResult) {
  return JSON.parse(result.content[0]!.text!) as Record<string, unknown>
}

const START_ARGS = {
  org_slug: 'my-org',
  repo_slug: 'web',
  vulnerability_ids: ['GHSA-aaaa-bbbb-cccc', 'CVE-2024-12345'],
}

const artifact = {
  manifestFiles: ['package-lock.json'],
  manifestFilesWithOffsets: [{ file: 'package-lock.json', start: 1, end: 9 }],
  direct: false,
  dev: false,
  toplevelAncestors: [{ purl: 'pkg:npm/app@1.0.0', manifestFiles: [] }],
}

const succeeded = {
  id: ID,
  status: 'succeeded',
  createdAt: '2026-12-01T00:00:00Z',
  finishedAt: '2026-12-01T00:00:10Z',
  result: {
    fixDetails: {
      'GHSA-aaaa-bbbb-cccc': {
        type: 'fixFound',
        value: {
          type: 'fixFound',
          ghsa: 'GHSA-aaaa-bbbb-cccc',
          cve: 'CVE-2024-11111',
          advisoryDetails: {
            title: 'Prototype pollution',
            severity: 'HIGH',
            kev: false,
            epss: 0.02,
            cvssVector: 'CVSS:3.1/AV:N',
            description: 'x'.repeat(400),
            affectedPurls: [{ purl: 'pkg:npm/lodash', affectedRange: '<4' }],
          },
          fixDetails: {
            fixes: [
              {
                ...artifact,
                purl: 'pkg:npm/lodash@4.17.20',
                fixedVersion: '4.17.21',
                updateType: 'patch',
              },
            ],
          },
        },
      },
      'CVE-2024-12345': {
        type: 'partialFixFound',
        value: {
          type: 'partialFixFound',
          ghsa: 'GHSA-dddd-eeee-ffff',
          cve: 'CVE-2024-12345',
          advisoryDetails: null,
          fixDetails: {
            fixes: [
              {
                ...artifact,
                purl: 'pkg:npm/minimist@1.2.0',
                fixedVersion: '1.2.6',
                updateType: 'patch',
              },
            ],
            unfixablePurls: [
              {
                ...artifact,
                purl: 'pkg:npm/minimist@0.0.8',
                reasons: ['majorUpdate'],
                withheldFix: {
                  purl: 'pkg:npm/minimist@1.2.6',
                  version: '1.2.6',
                  reason: 'majorUpdate',
                },
                dependencyChain: ['a', 'b'],
              },
            ],
          },
        },
      },
    },
  },
}

beforeEach(() => {
  nock.disableNetConnect()
})

afterEach(() => {
  nock.cleanAll()
  nock.enableNetConnect()
})

describe('fix_suggestions starts a computation', () => {
  test('starts once, polls until it succeeds, and returns a compact result', async () => {
    const clock = fakeTime()
    const api = nock(API)
      .matchHeader('authorization', 'Bearer tok')
      .post(COMPUTATIONS)
      .query({
        repo_slug: 'web',
        vulnerability_ids: 'GHSA-aaaa-bbbb-cccc,CVE-2024-12345',
        allow_major_updates: 'false',
      })
      .reply(202, { id: ID, status: 'pending' })
      .get(`${COMPUTATIONS}/${ID}`)
      .reply(200, { id: ID, status: 'running', createdAt: 'c' })
      .get(`${COMPUTATIONS}/${ID}`)
      .reply(200, succeeded)

    const result = await tool(clock).handler(START_ARGS, withToken)

    expect(result.isError).toBeUndefined()
    expect(api.isDone()).toBe(true)
    expect(clock.waits).toEqual([1000, 2000])
    expect(parse(result)).toEqual({
      computation_id: ID,
      status: 'succeeded',
      summary: { fixFound: 1, partialFixFound: 1 },
      vulnerabilities: [
        {
          id: 'GHSA-aaaa-bbbb-cccc',
          type: 'fixFound',
          ghsa: 'GHSA-aaaa-bbbb-cccc',
          cve: 'CVE-2024-11111',
          advisory: {
            title: 'Prototype pollution',
            severity: 'HIGH',
            kev: false,
            epss: 0.02,
            description: `${'x'.repeat(300)}…`,
          },
          fixes: [
            {
              purl: 'pkg:npm/lodash@4.17.20',
              fixedVersion: '4.17.21',
              updateType: 'patch',
              manifestFiles: ['package-lock.json'],
              direct: false,
              dev: false,
            },
          ],
        },
        {
          id: 'CVE-2024-12345',
          type: 'partialFixFound',
          ghsa: 'GHSA-dddd-eeee-ffff',
          cve: 'CVE-2024-12345',
          fixes: [
            {
              purl: 'pkg:npm/minimist@1.2.0',
              fixedVersion: '1.2.6',
              updateType: 'patch',
              manifestFiles: ['package-lock.json'],
              direct: false,
              dev: false,
            },
          ],
          unfixable: [
            {
              purl: 'pkg:npm/minimist@0.0.8',
              manifestFiles: ['package-lock.json'],
              reasons: ['majorUpdate'],
              withheldFix: {
                purl: 'pkg:npm/minimist@1.2.6',
                version: '1.2.6',
                reason: 'majorUpdate',
              },
            },
          ],
        },
      ],
    })
  })

  test('lower-cases a GHSA suffix, as the API requires', async () => {
    const api = nock(API)
      .post(COMPUTATIONS)
      .query({
        repo_slug: 'web',
        vulnerability_ids: 'GHSA-aaaa-bbbb-cccc,CVE-2024-12345',
        allow_major_updates: 'false',
      })
      .reply(202, { id: ID, status: 'pending' })

    await tool().handler(
      {
        ...START_ARGS,
        vulnerability_ids: ['GHSA-AAAA-bbbb-CCCC', 'CVE-2024-12345'],
        wait_seconds: 0,
      },
      withToken,
    )
    expect(api.isDone()).toBe(true)
  })

  test('a start that gets no answer says the computation may have started', async () => {
    nock(API)
      .post(COMPUTATIONS)
      .query(true)
      .replyWithError({ code: 'ECONNRESET', message: 'socket hang up' })

    const result = await tool().handler(START_ARGS, withToken)
    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toContain(
      'The computation may have started anyway',
    )
  })

  test('a result over the SDK size limit says to start a narrower one', async () => {
    nock(API)
      .post(COMPUTATIONS)
      .query(true)
      .reply(202, { id: ID, status: 'pending' })
      .get(`${COMPUTATIONS}/${ID}`)
      .reply(200, `{"id":"${ID}","pad":"${'x'.repeat(11 * 1024 * 1024)}"}`)

    const result = await tool().handler(START_ARGS, withToken)
    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toBe(
      `The status response for fix computation ${ID} is too large to read. Start a new computation with fewer vulnerability_ids instead of "*" (costs 10 quota units).`,
    )
  })

  test('a compressed result that inflates past the SDK size limit says to start a narrower one', async () => {
    const body = gzipSync(
      `{"id":"${ID}","pad":"${'x'.repeat(11 * 1024 * 1024)}"}`,
    )
    nock(API)
      .get(`${COMPUTATIONS}/${ID}`)
      .reply(200, body, { 'content-encoding': 'gzip' })

    const result = await tool().handler(
      { org_slug: 'my-org', computation_id: ID },
      withToken,
    )
    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toMatch(
      /status response for fix computation .* is too large to read\. Start a new computation/u,
    )
  })

  test('a finished start whose status read fails hands back the id, not an empty result', async () => {
    nock(API)
      .post(COMPUTATIONS)
      .query(true)
      .reply(202, { id: ID, status: 'succeeded' })
      .get(`${COMPUTATIONS}/${ID}`)
      .reply(502, 'bad gateway')

    const result = await tool().handler(START_ARGS, withToken)
    expect(result.isError).toBeUndefined()
    expect(parse(result)).toEqual({
      computation_id: ID,
      message: `Still computing. Call fix_suggestions again with org_slug "my-org" and computation_id "${ID}" to get the result; resuming costs no quota.`,
    })
  })

  test('forwards every start option for a full scan target', async () => {
    const api = nock(API)
      .post(COMPUTATIONS)
      .query({
        full_scan_id: 'scan-1',
        vulnerability_ids: '*',
        allow_major_updates: 'true',
        minimum_release_age: '2d',
        include_details: 'true',
        include_responsible_direct_dependencies: 'false',
      })
      .reply(202, { id: ID, status: 'pending' })

    const result = await tool().handler(
      {
        org_slug: 'my-org',
        full_scan_id: 'scan-1',
        vulnerability_ids: ['*'],
        allow_major_updates: true,
        minimum_release_age: '2d',
        include_details: true,
        include_responsible_direct_dependencies: false,
        wait_seconds: 0,
      },
      withToken,
    )
    expect(api.isDone()).toBe(true)
    expect(parse(result)).toMatchObject({ computation_id: ID })
  })

  test('returns the computation id when the time budget runs out', async () => {
    const clock = fakeTime()
    nock(API)
      .post(COMPUTATIONS)
      .query(true)
      .reply(202, { id: ID, status: 'pending' })
      .get(`${COMPUTATIONS}/${ID}`)
      .times(20)
      .reply(200, { id: ID, status: 'running', createdAt: 'c' })

    const result = await tool(clock).handler(START_ARGS, withToken)

    // Waits of 1, 2, 3, 5 and 5 seconds end at 16 s; another 5 s wait plus a
    // status read's 3 s reserve would pass the 20 s default.
    expect(clock.waits).toEqual([1000, 2000, 3000, 5000, 5000])
    expect(result.isError).toBeUndefined()
    expect(parse(result)).toEqual({
      computation_id: ID,
      status: 'running',
      created_at: 'c',
      message: `Still computing. Call fix_suggestions again with org_slug "my-org" and computation_id "${ID}" to get the result; resuming costs no quota.`,
    })
  })

  test('wait_seconds 0 starts the computation and returns at once', async () => {
    const clock = fakeTime()
    const api = nock(API)
      .post(COMPUTATIONS)
      .query(true)
      .reply(202, { id: ID, status: 'pending' })

    const result = await tool(clock).handler(
      { ...START_ARGS, wait_seconds: 0 },
      withToken,
    )
    expect(api.isDone()).toBe(true)
    expect(clock.waits).toEqual([])
    expect(parse(result)).toMatchObject({
      computation_id: ID,
      status: 'pending',
    })
  })

  test('reads the result of a start that is already finished without waiting', async () => {
    const clock = fakeTime()
    nock(API)
      .post(COMPUTATIONS)
      .query(true)
      .reply(202, { id: ID, status: 'succeeded' })
      .get(`${COMPUTATIONS}/${ID}`)
      .reply(200, succeeded)

    const result = await tool(clock).handler(START_ARGS, withToken)
    expect(clock.waits).toEqual([])
    expect(parse(result)).toMatchObject({
      status: 'succeeded',
      summary: { fixFound: 1, partialFixFound: 1 },
    })
  })

  test('a status read that fails upstream hands back the id instead of an error', async () => {
    nock(API)
      .post(COMPUTATIONS)
      .query(true)
      .reply(202, { id: ID, status: 'pending' })
      .get(`${COMPUTATIONS}/${ID}`)
      .reply(502, 'bad gateway')

    const result = await tool().handler(START_ARGS, withToken)
    expect(result.isError).toBeUndefined()
    expect(parse(result)).toMatchObject({
      computation_id: ID,
      status: 'pending',
    })
  })

  test('stops waiting when the client cancels the call', async () => {
    const clock = fakeTime()
    const controller = new AbortController()
    nock(API)
      .post(COMPUTATIONS)
      .query(true)
      .reply(202, { id: ID, status: 'pending' })
      .get(`${COMPUTATIONS}/${ID}`)
      .reply(200, () => {
        controller.abort()
        return { id: ID, status: 'running' }
      })

    const result = await tool(clock).handler(START_ARGS, {
      ...withToken,
      signal: controller.signal,
    })
    expect(clock.waits).toEqual([1000])
    expect(parse(result)).toMatchObject({
      computation_id: ID,
      status: 'pending',
    })
  })

  test('lists fixable vulnerabilities first, at most 50, and names the rest', async () => {
    const fixDetails = Object.fromEntries([
      ...Array.from({ length: MAX_LISTED_VULNERABILITIES + 3 }, (_, i) => [
        `CVE-2024-${10000 + i}`,
        {
          type: 'errorComputingFix',
          value: {
            type: 'errorComputingFix',
            ghsa: null,
            cve: `CVE-2024-${10000 + i}`,
            advisoryDetails: null,
            message: 'boom',
          },
        },
      ]),
      [
        'GHSA-aaaa-bbbb-cccc',
        succeeded.result.fixDetails['GHSA-aaaa-bbbb-cccc'],
      ],
    ])
    nock(API)
      .post(COMPUTATIONS)
      .query(true)
      .reply(202, { id: ID, status: 'succeeded' })
      .get(`${COMPUTATIONS}/${ID}`)
      .reply(200, { id: ID, status: 'succeeded', result: { fixDetails } })

    const body = parse(
      await tool().handler(
        { ...START_ARGS, vulnerability_ids: ['*'] },
        withToken,
      ),
    )
    expect(body['summary']).toEqual({ errorComputingFix: 53, fixFound: 1 })
    const listed = body['vulnerabilities'] as Array<Record<string, unknown>>
    expect(listed).toHaveLength(50)
    // Listed last upstream, the one with a fix comes first.
    expect(listed[0]).toMatchObject({
      id: 'GHSA-aaaa-bbbb-cccc',
      type: 'fixFound',
    })
    expect(listed[1]).toEqual({
      id: 'CVE-2024-10000',
      type: 'errorComputingFix',
      ghsa: null,
      cve: 'CVE-2024-10000',
      message: 'boom',
    })
    expect(body['truncated']).toEqual({
      shown: 50,
      total: 54,
      omitted_ids: [
        'CVE-2024-10049',
        'CVE-2024-10050',
        'CVE-2024-10051',
        'CVE-2024-10052',
      ],
      message:
        'Start a new computation with some of omitted_ids as vulnerability_ids (costs 10 quota units) to see them.',
    })
  })

  test('lists the vulnerable packages of a vulnerability with no fix', async () => {
    nock(API)
      .post(COMPUTATIONS)
      .query(true)
      .reply(202, { id: ID, status: 'succeeded' })
      .get(`${COMPUTATIONS}/${ID}`)
      .reply(200, {
        id: ID,
        status: 'succeeded',
        result: {
          fixDetails: {
            'GHSA-aaaa-bbbb-cccc': {
              type: 'noFixAvailable',
              value: {
                type: 'noFixAvailable',
                ghsa: 'GHSA-aaaa-bbbb-cccc',
                cve: null,
                advisoryDetails: null,
                vulnerableArtifacts: [
                  { ...artifact, purl: 'pkg:npm/x@1.0.0', reasons: [] },
                ],
              },
            },
          },
        },
      })

    const body = parse(await tool().handler(START_ARGS, withToken))
    expect(body['vulnerabilities']).toEqual([
      {
        id: 'GHSA-aaaa-bbbb-cccc',
        type: 'noFixAvailable',
        ghsa: 'GHSA-aaaa-bbbb-cccc',
        cve: null,
        vulnerable: [
          { purl: 'pkg:npm/x@1.0.0', manifestFiles: ['package-lock.json'] },
        ],
      },
    ])
  })
})

describe('fix_suggestions resumes a computation', () => {
  test('resumes with status reads only, which cost no quota', async () => {
    const clock = fakeTime()
    const api = nock(API)
      .get(`${COMPUTATIONS}/${ID}`)
      .reply(200, { id: ID, status: 'running' })
      .get(`${COMPUTATIONS}/${ID}`)
      .reply(200, succeeded)
    // Any start would fail the test with an unmatched request.

    const result = await tool(clock).handler(
      { org_slug: 'my-org', computation_id: ID },
      withToken,
    )
    expect(api.isDone()).toBe(true)
    expect(clock.waits).toEqual([1000])
    expect(parse(result)).toMatchObject({ status: 'succeeded' })
  })

  test('a resume whose status read fails upstream hands back the id', async () => {
    nock(API).get(`${COMPUTATIONS}/${ID}`).reply(502, 'bad gateway')

    const result = await tool().handler(
      { org_slug: 'my-org', computation_id: ID },
      withToken,
    )
    expect(result.isError).toBeUndefined()
    // The status is unknown, so the result names none.
    expect(parse(result)).toEqual({
      computation_id: ID,
      message: `Still computing. Call fix_suggestions again with org_slug "my-org" and computation_id "${ID}" to get the result; resuming costs no quota.`,
    })
  })

  test('reports a failed computation as an error with its reason', async () => {
    nock(API).get(`${COMPUTATIONS}/${ID}`).reply(200, {
      id: ID,
      status: 'failed',
      failureReason: 'timeout',
      failureDetail: 'took too long',
    })

    const result = await tool().handler(
      { org_slug: 'my-org', computation_id: ID },
      withToken,
    )
    expect(result.isError).toBe(true)
    expect(parse(result)).toEqual({
      computation_id: ID,
      status: 'failed',
      failure_reason: 'timeout',
      failure_detail: 'took too long',
      message:
        'The fix computation failed. Start a new one with the same inputs (costs 10 quota units).',
    })
  })

  test('says when the computation id is unknown in the organization', async () => {
    nock(API)
      .get(`${COMPUTATIONS}/${ID}`)
      .reply(404, { error: { message: 'Fix computation not found' } })

    const result = await tool().handler(
      { org_slug: 'my-org', computation_id: ID },
      withToken,
    )
    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toMatch(
      new RegExp(`^No fix computation "${ID}" in organization "my-org"`, 'u'),
    )
    expect(classifyToolFailure(result)).toMatchObject({
      cause: 'upstream_4xx',
      status: 404,
    })
  })

  test('a rate-limited status read says to resume the same id later', async () => {
    nock(API).get(`${COMPUTATIONS}/${ID}`).reply(429, 'Too many requests')

    const result = await tool().handler(
      { org_slug: 'my-org', computation_id: ID },
      withToken,
    )
    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toContain(
      `call fix_suggestions again with org_slug "my-org" and computation_id "${ID}"`,
    )
  })
})

describe('fix_suggestions start errors', () => {
  test('a 429 for the active-computation limit says to wait or resume', async () => {
    nock(API)
      .post(COMPUTATIONS)
      .query(true)
      .reply(429, {
        error: {
          message:
            'Organization already has 10 fix computations pending or running',
        },
      })

    const result = await tool().handler(START_ARGS, withToken)
    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toMatch(
      /^Organization "my-org" already has the maximum of 10 fix computations pending or running\./u,
    )
    expect(classifyToolOutcome(result)).toBe('failure')
  })

  test('a 429 for exhausted quota says the start costs 10 units', async () => {
    nock(API)
      .post(COMPUTATIONS)
      .query(true)
      .reply(429, {
        error: { message: 'Insufficient quota for API route. Requires 10' },
      })

    const result = await tool().handler(START_ARGS, withToken)
    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toMatch(
      /^Socket API quota for organization "my-org" is too low to start a fix computation, which costs 10 units\./u,
    )
  })

  test('any other 429 is a plain rate limit', async () => {
    nock(API).post(COMPUTATIONS).query(true).reply(429, 'Too many requests')

    const result = await tool().handler(START_ARGS, withToken)
    expect(result.content[0]!.text).toMatch(
      /^Socket rate-limited the request to start a fix computation for organization "my-org"\./u,
    )
  })

  test('a 403 for the token quota ceiling says to use a bigger token', async () => {
    nock(API)
      .post(COMPUTATIONS)
      .query(true)
      .reply(403, {
        error: {
          message:
            'Insufficient max quota on API token. Please use a token with more max quota.',
        },
      })

    const result = await tool().handler(START_ARGS, withToken)
    expect(result.content[0]!.text).toMatch(
      /^The token's maximum Socket API quota is below the 10 units/u,
    )
  })

  test('a 403 names the fixes:list scope and marks the call denied', async () => {
    nock(API)
      .post(COMPUTATIONS)
      .query(true)
      .reply(403, { error: { message: 'Insufficient permissions' } })

    const result = await tool().handler(START_ARGS, withToken)
    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toContain('`fixes:list`')
    expect(classifyToolOutcome(result)).toBe('denied')
    expect(classifyToolFailure(result)).toMatchObject({
      cause: 'upstream_denied',
      status: 403,
    })
  })

  test('a 5xx start is reported once, without a retry', async () => {
    // One interceptor: a retry would hit nock's no-match error instead.
    nock(API).post(COMPUTATIONS).query(true).reply(500, 'boom')

    const result = await tool().handler(START_ARGS, withToken)
    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toBe(
      'Error starting a fix computation for my-org: fix computation start 500: boom',
    )
    expect(classifyToolFailure(result)).toMatchObject({
      cause: 'upstream_5xx',
    })
  })
})

describe('fix_suggestions argument rules', () => {
  const { validateInput } = defineFixSuggestionsTool()

  test('accepts a start and a resume', () => {
    expect(validateInput(START_ARGS)).toEqual({ valid: true })
    // 30 days in seconds, which the API parses.
    expect(
      validateInput({ ...START_ARGS, minimum_release_age: '2592000s' }),
    ).toEqual({ valid: true })
    expect(
      validateInput({
        org_slug: 'my-org',
        tar_hash: 'h',
        vulnerability_ids: ['*'],
      }),
    ).toEqual({ valid: true })
    expect(
      validateInput({
        org_slug: 'my-org',
        computation_id: ID,
        wait_seconds: 5,
      }),
    ).toEqual({ valid: true })
  })

  test.each([
    [
      'no target',
      { org_slug: 'o', vulnerability_ids: ['*'] },
      [
        {
          path: '/repo_slug',
          reason: 'one of repo_slug, full_scan_id or tar_hash is required',
        },
      ],
    ],
    [
      'two targets',
      {
        org_slug: 'o',
        repo_slug: 'r',
        tar_hash: 'h',
        vulnerability_ids: ['*'],
      },
      [
        {
          path: '/tar_hash',
          reason: 'only one of repo_slug, full_scan_id or tar_hash is allowed',
        },
      ],
    ],
    [
      'no vulnerability_ids',
      { org_slug: 'o', repo_slug: 'r' },
      [{ path: '/vulnerability_ids', reason: 'required field' }],
    ],
    [
      '"*" with other ids',
      {
        org_slug: 'o',
        repo_slug: 'r',
        vulnerability_ids: ['*', 'CVE-2024-1234'],
      },
      [{ path: '/vulnerability_ids', reason: '"*" must be the only entry' }],
    ],
    [
      'start inputs with computation_id',
      {
        org_slug: 'o',
        computation_id: ID,
        repo_slug: 'r',
        include_details: true,
      },
      [
        { path: '/repo_slug', reason: 'not allowed with computation_id' },
        { path: '/include_details', reason: 'not allowed with computation_id' },
      ],
    ],
  ])('rejects %s', (_name, args, issues) => {
    expect(validateInput(args)).toEqual({ valid: false, issues })
  })

  test.each([
    [
      'an id that is not GHSA or CVE',
      { vulnerability_ids: ['lodash'] },
      '/vulnerability_ids/0',
    ],
    ['an empty id list', { vulnerability_ids: [] }, '/vulnerability_ids'],
    [
      'a blank target',
      { repo_slug: '  ', vulnerability_ids: ['*'] },
      '/repo_slug',
    ],
    [
      'a release age the API rejects',
      { vulnerability_ids: ['*'], minimum_release_age: 'tomorrow' },
      '/minimum_release_age',
    ],
  ])('rejects %s', (_name, extra, path) => {
    expect(
      validateInput({ org_slug: 'o', repo_slug: 'r', ...extra }),
    ).toMatchObject({ valid: false, issues: [{ path }] })
  })

  test.each([
    [
      'a computation_id that is not a UUID',
      { computation_id: '..' },
      '/computation_id',
    ],
    [
      'a wait past the cap',
      { computation_id: ID, wait_seconds: 26 },
      '/wait_seconds',
    ],
    [
      'a negative wait',
      { computation_id: ID, wait_seconds: -1 },
      '/wait_seconds',
    ],
  ])('rejects %s on resume', (_name, extra, path) => {
    expect(validateInput({ org_slug: 'o', ...extra })).toMatchObject({
      valid: false,
      issues: [{ path }],
    })
  })
})
