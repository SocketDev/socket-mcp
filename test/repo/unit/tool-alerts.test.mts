import nock from 'nock'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'

import { defineAlertsTool } from '../../../lib/tool-alerts.mts'
import {
  classifyToolFailure,
  classifyToolOutcome,
} from '../../../lib/tool-outcome.mts'
import type { ToolHandlerExtra } from '../../../lib/tool-types.mts'

const API = 'https://api.socket.dev'

const withToken: ToolHandlerExtra = { accessToken: 'tok' }

beforeEach(() => {
  nock.disableNetConnect()
})

afterEach(() => {
  nock.cleanAll()
  nock.enableNetConnect()
})

describe('alerts tool handler', () => {
  test('forwards curated filters and renders the response', async () => {
    nock(API)
      .matchHeader('authorization', 'Bearer tok')
      .get('/v0/orgs/my-org/alerts')
      .query({
        'filters.alertSeverity': 'high',
        'filters.alertStatus': 'open',
        per_page: '100',
      })
      .reply(200, { results: [{ id: 1 }] })

    const result = await defineAlertsTool().handler(
      { org_slug: 'my-org', severity: 'high', status: 'open' },
      withToken,
    )
    expect(result.isError).toBeUndefined()
    expect(JSON.parse(result.content[0]!.text!)).toEqual({
      results: [{ id: 1 }],
    })
  })

  test('forwards every optional filter and the pagination cursor', async () => {
    nock(API)
      .get('/v0/orgs/my-org/alerts')
      .query({
        'filters.alertCategory': 'supplyChainRisk',
        'filters.alertSeverity': 'critical',
        'filters.alertStatus': 'triaged',
        'filters.artifactName': 'left-pad',
        'filters.alertType': 'malware',
        'filters.artifactType': 'npm',
        'filters.repoSlug': 'web',
        per_page: '25',
        startAfterCursor: 'cursor-2',
      })
      .reply(200, { results: [], nextPage: undefined })

    // The interceptor's query matcher is the assertion: it only matches when
    // every snake_case tool argument reaches its curated query parameter.
    const result = await defineAlertsTool().handler(
      {
        org_slug: 'my-org',
        alert_type: 'malware',
        artifact_name: 'left-pad',
        artifact_type: 'npm',
        category: 'supplyChainRisk',
        cursor: 'cursor-2',
        per_page: 25,
        repo_slug: 'web',
        severity: 'critical',
        status: 'triaged',
      },
      withToken,
    )
    expect(result.isError).toBeUndefined()
    expect(JSON.parse(result.content[0]!.text!)).toEqual({ results: [] })
  })

  test('forwards the prioritization, dependency and date filters', async () => {
    nock(API)
      .get('/v0/orgs/my-org/alerts')
      .query({
        'filters.alertKEV': 'true',
        'filters.alertEPSS': 'high,critical',
        'filters.alertPriority': 'critical',
        'filters.alertReachabilityType': 'reachable,maybe_reachable',
        'filters.alertReachabilityAnalysisType': 'full-scan',
        'filters.alertFixType': 'upgrade,patch',
        'filters.cvePatchStatus': 'patch_available',
        'filters.dependencyDirect': 'true',
        // false is a value filter (production only), so it must be sent.
        'filters.dependencyDev': 'false',
        'filters.dependencyDead': 'false',
        'filters.alertCveId': 'CVE-2021-44228',
        'filters.alertCweId': 'CWE-79',
        'filters.branch': 'main',
        'filters.repoFullName': 'my-org/web',
        'filters.repoLabels': 'prod',
        'filters.alertAction': 'error,warn',
        'filters.alertPolicyRule': 'p1:usesEval',
        'filters.alertCreatedAt.gte': '2026-01-01 00:00:00',
        'filters.alertCreatedAt.lt': '2026-02-01',
        'filters.alertUpdatedAt.gt': '2026-03-01 12:00:00',
        'filters.alertClearedAt.eq': '2026-04-01 00:00:00',
        'filters.alertClearedAt.lte': '2026-04-02 00:00:00',
        per_page: '100',
      })
      .reply(200, { items: [], endCursor: null })

    const args = {
      org_slug: 'my-org',
      kev: true,
      epss: 'high,critical',
      priority: 'critical',
      reachability: 'reachable,maybe_reachable',
      reachability_analysis: 'full-scan',
      fix_type: 'upgrade,patch',
      patch_status: 'patch_available',
      direct_dependency: true,
      dev_dependency: false,
      dead_dependency: false,
      cve_id: 'CVE-2021-44228',
      cwe_id: 'CWE-79',
      branch: 'main',
      repo_full_name: 'my-org/web',
      repo_labels: 'prod',
      action: 'error,warn',
      policy_rule: 'p1:usesEval',
      created_at: { gte: '2026-01-01 00:00:00', lt: '2026-02-01' },
      updated_at: { gt: '2026-03-01 12:00:00' },
      cleared_at: { eq: '2026-04-01 00:00:00', lte: '2026-04-02 00:00:00' },
    }
    const tool = defineAlertsTool()
    expect(tool.validateInput(args)).toEqual({ valid: true })
    const result = await tool.handler(args, withToken)
    expect(result.isError).toBeUndefined()
    expect(JSON.parse(result.content[0]!.text!)).toEqual({
      items: [],
      endCursor: null,
    })
  })

  test('rejects a date bound that is not a UTC timestamp', () => {
    const tool = defineAlertsTool()
    expect(
      tool.validateInput({
        org_slug: 'my-org',
        created_at: { gte: '2026-01-01T00:00:00Z' },
      }),
    ).toMatchObject({ valid: false, issues: [{ path: '/created_at/gte' }] })
    expect(
      tool.validateInput({ org_slug: 'my-org', created_at: { after: '2026' } }),
    ).toMatchObject({ valid: false })
  })

  test('tells agents to page until endCursor is null', () => {
    expect(defineAlertsTool().description).toMatch(
      /keep paging until `endCursor` is null\. Do not stop when `items` is empty/u,
    )
  })

  test('returns an isError result on a 5xx, classified upstream_5xx', async () => {
    nock(API).get('/v0/orgs/my-org/alerts').query(true).reply(500, 'boom')
    const result = await defineAlertsTool().handler(
      { org_slug: 'my-org' },
      withToken,
    )
    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toBe(
      'Error fetching alerts for my-org: alerts endpoint 500: boom',
    )
    expect(classifyToolOutcome(result)).toBe('failure')
    expect(classifyToolFailure(result)).toMatchObject({
      cause: 'upstream_5xx',
      status: 500,
    })
  })

  test.each([
    ['a token with a newline', 'tok\ninjected'],
    [
      'the retired public token',
      'sktsec_t_--RAN5U4ivauy4w37-6aoKyYPDt5ZbaT5JBVMqiwKo_api',
    ],
  ] as const)(
    'classifies %s as denied instead of throwing',
    async (_label, accessToken) => {
      const result = await defineAlertsTool().handler(
        { org_slug: 'my-org' },
        { accessToken },
      )
      expect(result.isError).toBe(true)
      expect(result.content[0]!.text).toMatch(
        /Error fetching alerts for my-org/,
      )
      expect(classifyToolOutcome(result)).toBe('denied')
      expect(nock.pendingMocks()).toEqual([])
    },
  )

  test('marks a 403 as denied', async () => {
    nock(API)
      .get('/v0/orgs/my-org/alerts')
      .query(true)
      .reply(403, { error: { message: 'missing scope alerts:list' } })
    const result = await defineAlertsTool().handler(
      { org_slug: 'my-org' },
      withToken,
    )
    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toMatch(
      /^Error fetching alerts for my-org: alerts endpoint 403: .*missing scope alerts:list/u,
    )
    expect(classifyToolOutcome(result)).toBe('denied')
    expect(classifyToolFailure(result)).toMatchObject({
      cause: 'upstream_denied',
      status: 403,
    })
  })

  test('does not classify a 200 with malformed JSON as upstream_4xx', async () => {
    nock(API)
      .get('/v0/orgs/my-org/alerts')
      .query(true)
      .reply(200, 'not json', { 'content-type': 'application/json' })
    const result = await defineAlertsTool().handler(
      { org_slug: 'my-org' },
      withToken,
    )
    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toMatch(
      /^Error fetching alerts for my-org: Socket API returned invalid JSON/u,
    )
    expect(classifyToolOutcome(result)).toBe('failure')
    const failure = classifyToolFailure(result)
    expect(failure).toMatchObject({ cause: 'exception' })
    expect(failure).not.toHaveProperty('status')
  })
})
