import nock from 'nock'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'

import { defineOrganizationsTool } from '../../../lib/tool-organizations.mts'
import { classifyToolOutcome } from '../../../lib/tool-outcome.mts'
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

describe('organizations tool handler', () => {
  test('renders the fetched organizations as pretty JSON', async () => {
    nock(API)
      .get('/v0/organizations')
      .reply(200, { organizations: { o1: { name: 'Acme' } } })

    const result = await defineOrganizationsTool().handler({}, withToken)
    expect(result.isError).toBeUndefined()
    expect(JSON.parse(result.content[0]!.text!)).toEqual({
      organizations: { o1: { name: 'Acme' } },
    })
  })

  test('sends the session access token as a Bearer token', async () => {
    // Hosted OAuth sessions carry a user access token (a JWT), which the
    // Socket API accepts only as `Authorization: Bearer`.
    const accessToken = 'eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJ1In0.c2ln'
    const scope = nock(API)
      .matchHeader('authorization', `Bearer ${accessToken}`)
      .get('/v0/organizations')
      .reply(200, { organizations: {} })

    const result = await defineOrganizationsTool().handler({}, { accessToken })
    expect(scope.isDone()).toBe(true)
    expect(result.isError).toBeUndefined()
  })

  test('returns an isError result on upstream failure', async () => {
    const scope = nock(API)
      .get('/v0/organizations')
      .reply(401, { error: 'unauthorized' })
    const result = await defineOrganizationsTool().handler({}, withToken)
    expect(scope.isDone()).toBe(true)
    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toMatch(/Error fetching organizations/)
  })

  test.each([
    ['a token with a newline', 'tok\ninjected'],
    [
      'the retired public token',
      'sktsec_t_--RAN5U4ivauy4w37-6aoKyYPDt5ZbaT5JBVMqiwKo_api',
    ],
    ['a non-string token', 42 as unknown as string],
  ] as const)(
    'classifies %s as denied instead of throwing',
    async (_label, accessToken) => {
      const result = await defineOrganizationsTool().handler(
        {},
        { accessToken },
      )
      expect(result.isError).toBe(true)
      expect(result.content[0]!.text).toMatch(/Error fetching organizations/)
      expect(classifyToolOutcome(result)).toBe('denied')
      expect(nock.pendingMocks()).toEqual([])
    },
  )
})
