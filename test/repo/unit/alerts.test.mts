import { createServer } from 'node:net'

import nock from 'nock'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'

import { fetchAlerts } from '../../../lib/alerts.mts'
import {
  classifyUpstreamFailure,
  errorCode,
  UpstreamHttpError,
} from '../../../lib/tool-outcome.mts'

const API = 'https://api.socket.dev'

beforeEach(() => {
  nock.disableNetConnect()
})

afterEach(() => {
  nock.cleanAll()
  nock.enableNetConnect()
})

describe('fetchAlerts', () => {
  test('GETs the org-scoped alerts with Bearer auth + returns the body', async () => {
    nock(API)
      .matchHeader('authorization', 'Bearer tok')
      .matchHeader('user-agent', /socket-mcp-test\/1\.0$/u)
      .get('/v0/orgs/my%20org/alerts')
      .query({
        'filters.alertSeverity': 'high',
        'filters.artifactType': 'npm',
        'filters.artifactName': 'lodash',
        per_page: '100',
      })
      .reply(200, { results: [{ id: 1 }] })

    const data = await fetchAlerts({
      baseUrl: `${API}/`,
      orgSlug: 'my org',
      authToken: 'tok',
      userAgent: 'socket-mcp-test/1.0',
      query: {
        'filters.alertSeverity': 'high',
        'filters.artifactType': 'npm',
        'filters.artifactName': 'lodash',
        per_page: 100,
      },
    })
    expect(data).toEqual({ results: [{ id: 1 }] })
  })

  test('throws an UpstreamHttpError with status + body on a 4xx', async () => {
    nock(API)
      .get('/v0/orgs/my-org/alerts')
      .reply(403, { error: { message: 'missing scope alerts:list' } })

    const error = await fetchAlerts({
      baseUrl: API,
      orgSlug: 'my-org',
      authToken: 'tok',
    }).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(UpstreamHttpError)
    expect(error).toMatchObject({ status: 403 })
    expect(String(error)).toMatch(/alerts endpoint 403: .*missing scope/u)
  })

  test('throws an UpstreamHttpError with status + body on a 5xx, after one attempt', async () => {
    // One interceptor: a retry would hit nock's no-match error instead.
    nock(API).get('/v0/orgs/my-org/alerts').reply(500, 'boom')

    const error = await fetchAlerts({
      baseUrl: API,
      orgSlug: 'my-org',
      authToken: 'tok',
    }).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(UpstreamHttpError)
    expect(error).toMatchObject({
      status: 500,
      message: 'alerts endpoint 500: boom',
    })
  })

  test('throws the SDK error, not an UpstreamHttpError, on a 200 with malformed JSON', async () => {
    nock(API)
      .get('/v0/orgs/my-org/alerts')
      .reply(200, 'not json', { 'content-type': 'application/json' })

    const error = await fetchAlerts({
      baseUrl: API,
      orgSlug: 'my-org',
      authToken: 'tok',
    }).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(Error)
    expect(error).not.toBeInstanceOf(UpstreamHttpError)
    expect(String(error)).toMatch(/invalid JSON/u)
    expect(classifyUpstreamFailure(error)).toBe('exception')
  })

  test('classifies an unreachable API as a network failure and keeps the cause', async () => {
    // A port that was just bound and released refuses connections.
    const server = createServer()
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as { port: number }
    await new Promise(resolve => server.close(resolve))
    nock.enableNetConnect('127.0.0.1')

    const error = await fetchAlerts({
      baseUrl: `http://127.0.0.1:${port}`,
      orgSlug: 'my-org',
      authToken: 'tok',
    }).catch((e: unknown) => e)
    expect(error).not.toBeInstanceOf(UpstreamHttpError)
    expect(classifyUpstreamFailure(error)).toBe('network')
    expect(errorCode(error)).toBe('ECONNREFUSED')
  })
})
