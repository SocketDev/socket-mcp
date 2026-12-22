import nock from 'nock'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'

import { defineDependencySearchTool } from '../../../lib/tool-dependency-search.mts'
import {
  classifyToolFailure,
  classifyToolOutcome,
} from '../../../lib/tool-outcome.mts'
import type { ToolHandlerExtra } from '../../../lib/tool-types.mts'

const API = 'https://api.socket.dev'

const withToken: ToolHandlerExtra = { accessToken: 'tok' }

const RESPONSE = {
  end: true,
  limit: 50,
  offset: 0,
  purlFilters: { valid: ['pkg:npm/lodash@4.17.21'], invalid: ['pkg:npm/'] },
  rows: [
    {
      branch: 'main',
      direct: false,
      id: '1',
      name: 'lodash',
      namespace: '',
      repository: 'acme/web',
      release: 'r1',
      type: 'npm',
      version: '4.17.21',
      workspace: 'packages/app',
    },
  ],
}

beforeEach(() => {
  nock.disableNetConnect()
})

afterEach(() => {
  nock.cleanAll()
  nock.enableNetConnect()
})

describe('dependency_search tool handler', () => {
  test('POSTs the PURLs with Bearer auth and renders the response', async () => {
    nock(API)
      .matchHeader('authorization', 'Bearer tok')
      .post('/v0/dependencies/search', {
        purls: ['pkg:npm/lodash@4.17.21', 'pkg:npm/'],
      })
      .reply(200, RESPONSE)

    const result = await defineDependencySearchTool().handler(
      { purls: ['pkg:npm/lodash@4.17.21', 'pkg:npm/'] },
      withToken,
    )
    expect(result.isError).toBeUndefined()
    expect(JSON.parse(result.content[0]!.text!)).toEqual(RESPONSE)
  })

  test('forwards limit and offset for paging', async () => {
    nock(API)
      .post('/v0/dependencies/search', {
        purls: ['pkg:pypi/requests'],
        limit: 10,
        offset: 20,
      })
      .reply(200, { ...RESPONSE, limit: 10, offset: 20 })

    const result = await defineDependencySearchTool().handler(
      { purls: ['pkg:pypi/requests'], limit: 10, offset: 20 },
      withToken,
    )
    expect(result.isError).toBeUndefined()
  })

  test('returns an invalid result when no PURL parses, not the unfiltered rows', async () => {
    // The API drops an empty PURL filter and lists every dependency.
    nock(API)
      .post('/v0/dependencies/search')
      .reply(200, {
        ...RESPONSE,
        purlFilters: { valid: [], invalid: ['pkg:npm/'] },
      })

    const result = await defineDependencySearchTool().handler(
      { purls: ['pkg:npm/'] },
      withToken,
    )
    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toBe(
      'Error searching dependencies: none of the PURLs could be parsed: pkg:npm/',
    )
    expect(classifyToolOutcome(result)).toBe('invalid')
  })

  test('marks a 403 as denied', async () => {
    nock(API)
      .post('/v0/dependencies/search')
      .reply(403, { error: { message: 'missing scope dependencies:list' } })

    const result = await defineDependencySearchTool().handler(
      { purls: ['pkg:npm/lodash'] },
      withToken,
    )
    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toMatch(
      /^Error searching dependencies: dependencies search endpoint 403: /u,
    )
    expect(classifyToolOutcome(result)).toBe('denied')
  })

  test('returns an isError result on a 5xx after one attempt', async () => {
    // One interceptor: a retry would hit nock's no-match error instead.
    nock(API).post('/v0/dependencies/search').reply(503, 'busy')

    const result = await defineDependencySearchTool().handler(
      { purls: ['pkg:npm/lodash'] },
      withToken,
    )
    expect(result.content[0]!.text).toBe(
      'Error searching dependencies: dependencies search endpoint 503: busy',
    )
    expect(classifyToolFailure(result)).toMatchObject({
      cause: 'upstream_5xx',
      status: 503,
    })
  })
})
