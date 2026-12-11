import nock from 'nock'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'

import { fetchThreatFeed } from '../../../lib/threat-feed.mts'
import { UpstreamHttpError } from '../../../lib/tool-outcome.mts'

const API = 'https://api.socket.dev'

beforeEach(() => {
  nock.disableNetConnect()
})

afterEach(() => {
  nock.cleanAll()
  nock.enableNetConnect()
})

describe('fetchThreatFeed', () => {
  test('GETs the org-scoped feed with Bearer auth + returns the body', async () => {
    nock(API)
      .matchHeader('authorization', 'Bearer tok')
      .matchHeader('user-agent', /socket-mcp-test\/1\.0$/u)
      .get('/v0/orgs/my%20org/threat-feed')
      .query({ filter: 'mal', per_page: '30', is_human_reviewed: 'false' })
      .reply(200, { results: [{ id: 'abc' }] })

    const data = await fetchThreatFeed({
      baseUrl: `${API}/`,
      orgSlug: 'my org',
      authToken: 'tok',
      userAgent: 'socket-mcp-test/1.0',
      query: { filter: 'mal', per_page: 30, is_human_reviewed: false },
    })
    expect(data).toEqual({ results: [{ id: 'abc' }] })
  })

  test('throws an UpstreamHttpError with status + body on a 4xx', async () => {
    nock(API)
      .get('/v0/orgs/my-org/threat-feed')
      .reply(403, { error: { message: 'missing scope threat-feed:list' } })

    const error = await fetchThreatFeed({
      baseUrl: API,
      orgSlug: 'my-org',
      authToken: 'tok',
    }).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(UpstreamHttpError)
    expect(error).toMatchObject({ status: 403 })
    expect(String(error)).toMatch(/threat-feed endpoint 403: .*missing scope/u)
  })

  test('throws an UpstreamHttpError with status + body on a 5xx, after one attempt', async () => {
    // One interceptor: a retry would hit nock's no-match error instead.
    nock(API).get('/v0/orgs/my-org/threat-feed').reply(500, 'boom')

    const error = await fetchThreatFeed({
      baseUrl: API,
      orgSlug: 'my-org',
      authToken: 'tok',
    }).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(UpstreamHttpError)
    expect(error).toMatchObject({
      status: 500,
      message: 'threat-feed endpoint 500: boom',
    })
  })
})
