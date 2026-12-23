import nock from 'nock'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'

import { defineThreatFeedTool } from '../../../lib/tool-threat-feed.mts'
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

describe('threat_feed tool handler', () => {
  test('forwards filters and renders the response', async () => {
    nock(API)
      .matchHeader('authorization', 'Bearer tok')
      .get('/v0/orgs/my-org/threat-feed')
      .query({ filter: 'mal', ecosystem: 'npm' })
      .reply(200, { results: [{ id: 'a' }], endCursor: 'c2' })

    const result = await defineThreatFeedTool().handler(
      { org_slug: 'my-org', filter: 'mal', ecosystem: 'npm' },
      withToken,
    )
    expect(result.isError).toBeUndefined()
    expect(JSON.parse(result.content[0]!.text!)).toEqual({
      results: [{ id: 'a' }],
      endCursor: 'c2',
    })
  })

  test('forwards every optional filter and the pagination cursor', async () => {
    nock(API)
      .get('/v0/orgs/my-org/threat-feed')
      .query({
        created_after: '2026-02-01T00:00:00Z',
        direction: 'asc',
        ecosystem: 'pypi',
        filter: 'typo',
        is_human_reviewed: 'true',
        name: 'reqeusts',
        startAfterCursor: 'cursor-2',
        per_page: '50',
        sort: 'created_at',
        updated_after: '2026-01-01T00:00:00Z',
        version: '1.0.0',
      })
      .reply(200, { results: [], endCursor: undefined })

    // The interceptor's query matcher is the assertion: it only matches when
    // every snake_case tool argument reaches its curated query parameter.
    const result = await defineThreatFeedTool().handler(
      {
        org_slug: 'my-org',
        created_after: '2026-02-01T00:00:00Z',
        cursor: 'cursor-2',
        direction: 'asc',
        ecosystem: 'pypi',
        filter: 'typo',
        is_human_reviewed: true,
        name: 'reqeusts',
        per_page: 50,
        sort: 'created_at',
        updated_after: '2026-01-01T00:00:00Z',
        version: '1.0.0',
      },
      withToken,
    )
    expect(result.isError).toBeUndefined()
    expect(JSON.parse(result.content[0]!.text!)).toEqual({ results: [] })
  })

  test('sends is_human_reviewed=false and no cursor when none is given', async () => {
    nock(API)
      .get('/v0/orgs/my-org/threat-feed')
      .query({ is_human_reviewed: 'false' })
      .reply(200, { results: [] })

    const result = await defineThreatFeedTool().handler(
      { org_slug: 'my-org', is_human_reviewed: false },
      withToken,
    )
    expect(result.isError).toBeUndefined()
  })

  test('returns an isError result on a 5xx, classified upstream_5xx', async () => {
    nock(API).get('/v0/orgs/my-org/threat-feed').query(true).reply(500, 'boom')
    const result = await defineThreatFeedTool().handler(
      { org_slug: 'my-org' },
      withToken,
    )
    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toBe(
      'Error fetching threat feed for my-org: threat-feed endpoint 500: boom',
    )
    expect(result.content[0]!.text).not.toMatch(/Threat Feed enabled/u)
    expect(classifyToolOutcome(result)).toBe('failure')
    expect(classifyToolFailure(result)).toMatchObject({
      cause: 'upstream_5xx',
      status: 500,
    })
  })

  test('explains a 403 threat_feed_not_entitled as an organization entitlement denial', async () => {
    nock(API)
      .get('/v0/orgs/my-org/threat-feed')
      .reply(403, {
        error: {
          message:
            'Threat feed is not enabled for this organization. Please contact sales for information on enabling this feature.',
          details: { code: 'threat_feed_not_entitled' },
        },
      })
    const result = await defineThreatFeedTool().handler(
      { org_slug: 'my-org' },
      withToken,
    )
    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toBe(
      'Organization my-org does not have Threat Feed enabled. Select an organization with Threat Feed enabled, or ask an organization admin about access.',
    )
    expect(result.content[0]!.text).not.toMatch(
      /threat-feed:list|insufficient_scope|re-authoriz/iu,
    )
    expect(classifyToolOutcome(result)).toBe('denied')
    expect(classifyToolFailure(result)).toMatchObject({
      cause: 'upstream_denied',
      status: 403,
    })
  })

  test('marks a 403 as denied', async () => {
    nock(API)
      .get('/v0/orgs/my-org/threat-feed')
      .reply(403, { error: { message: 'missing scope threat-feed:list' } })
    const result = await defineThreatFeedTool().handler(
      { org_slug: 'my-org' },
      withToken,
    )
    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toMatch(
      /^Error fetching threat feed for my-org: threat-feed endpoint 403: .*missing scope threat-feed:list/u,
    )
    expect(result.content[0]!.text).not.toMatch(/Threat Feed enabled/u)
    expect(classifyToolOutcome(result)).toBe('denied')
    expect(classifyToolFailure(result)).toMatchObject({
      cause: 'upstream_denied',
      status: 403,
    })
  })

  test('keeps a 403 insufficient_scope denial distinct from an entitlement denial', async () => {
    nock(API)
      .get('/v0/orgs/my-org/threat-feed')
      .reply(403, {
        error: {
          message: 'Insufficient scope',
          details: { code: 'insufficient_scope' },
        },
      })
    const result = await defineThreatFeedTool().handler(
      { org_slug: 'my-org' },
      withToken,
    )
    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toMatch(
      /^Error fetching threat feed for my-org: threat-feed endpoint 403: .*Insufficient scope/u,
    )
    expect(result.content[0]!.text).not.toMatch(/Threat Feed enabled/u)
    expect(classifyToolOutcome(result)).toBe('denied')
    expect(classifyToolFailure(result)).toMatchObject({
      cause: 'upstream_denied',
      status: 403,
    })
  })
})
