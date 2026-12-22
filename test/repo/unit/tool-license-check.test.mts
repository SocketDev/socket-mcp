import nock from 'nock'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'

import { defineLicenseCheckTool } from '../../../lib/tool-license-check.mts'
import {
  classifyToolFailure,
  classifyToolOutcome,
} from '../../../lib/tool-outcome.mts'
import type { ToolHandlerExtra } from '../../../lib/tool-types.mts'

const API = 'https://api.socket.dev'

const withToken: ToolHandlerExtra = { accessToken: 'tok' }

// Two NDJSON rows, as `POST /v0/license-policy` streams them: a package with
// one finding, and a fully allowed package.
const LODASH_FINDING = {
  filepathOrProvenance: ['package/LICENSE'],
  level: 'violation',
  purl: 'pkg:npm/lodash@4.17.21?file_name=package%2FLICENSE',
  spdxAtomOrExtraData: 'CC0-1.0',
  violationExplanation: 'CC0-1.0 is not allowed by the license policy',
}
const NDJSON = `${JSON.stringify([LODASH_FINDING])}\n[]\n`

function ndjson(body: string) {
  return [200, body, { 'content-type': 'application/x-ndjson' }] as const
}

beforeEach(() => {
  nock.disableNetConnect()
})

afterEach(() => {
  nock.cleanAll()
  nock.enableNetConnect()
})

describe('license_check tool handler', () => {
  test('sends the caller policy and returns one row per package', async () => {
    nock(API)
      .matchHeader('authorization', 'Bearer tok')
      .post('/v0/license-policy', {
        components: [
          { purl: 'pkg:npm/lodash@4.17.21' },
          { purl: 'pkg:npm/express@4.18.2' },
        ],
        allow: ['permissive'],
        warn: ['copyleft'],
        options: ['toplevelOnly'],
      })
      .reply(...ndjson(NDJSON))

    const result = await defineLicenseCheckTool().handler(
      {
        purls: ['pkg:npm/lodash@4.17.21', 'pkg:npm/express@4.18.2'],
        allow: ['permissive'],
        warn: ['copyleft'],
        toplevel_only: true,
      },
      withToken,
    )
    expect(result.isError).toBeUndefined()
    expect(JSON.parse(result.content[0]!.text!)).toEqual({
      policy: {
        allow: ['permissive'],
        warn: ['copyleft'],
        options: ['toplevelOnly'],
      },
      results: [[LODASH_FINDING], []],
    })
    expect(nock.isDone()).toBe(true)
  })

  test("starts from the org's policy and lets set flags override its options", async () => {
    nock(API)
      .get('/v0/orgs/my-org/settings/license-policy/view')
      .reply(200, {
        allow: ['MIT', 'Apache-2.0'],
        warn: ['LGPL-2.1-only'],
        monitor: ['BSD-3-Clause'],
        deny: ['GPL-3.0-only'],
        options: ['toplevelOnly'],
      })
    nock(API)
      .post('/v0/license-policy', {
        components: [{ purl: 'pkg:npm/lodash@4.17.21' }],
        allow: ['MIT', 'Apache-2.0', 'ISC'],
        warn: ['LGPL-2.1-only'],
        monitor: ['BSD-3-Clause'],
        options: ['applyToUnidentified'],
      })
      .reply(...ndjson('[]\n'))

    const result = await defineLicenseCheckTool().handler(
      {
        purls: ['pkg:npm/lodash@4.17.21'],
        org_slug: 'my-org',
        allow: ['ISC', 'MIT'],
        toplevel_only: false,
        apply_to_unidentified: true,
      },
      withToken,
    )
    expect(result.isError).toBeUndefined()
    expect(JSON.parse(result.content[0]!.text!)).toMatchObject({
      results: [[]],
    })
    expect(nock.isDone()).toBe(true)
  })

  test('keeps an org option the caller leaves unset', async () => {
    nock(API)
      .get('/v0/orgs/my-org/settings/license-policy/view')
      .reply(200, {
        allow: ['MIT'],
        warn: null,
        monitor: null,
        deny: null,
        options: ['toplevelOnly'],
      })
    nock(API)
      .post('/v0/license-policy', {
        components: [{ purl: 'pkg:npm/lodash@4.17.21' }],
        allow: ['MIT'],
        warn: [],
        options: ['toplevelOnly'],
      })
      .reply(...ndjson('[]\n'))

    const result = await defineLicenseCheckTool().handler(
      { purls: ['pkg:npm/lodash@4.17.21'], org_slug: 'my-org' },
      withToken,
    )
    expect(result.isError).toBeUndefined()
    expect(nock.isDone()).toBe(true)
  })

  test('flags packages the API returned no row for', async () => {
    nock(API)
      .post('/v0/license-policy')
      .reply(...ndjson('[]\n'))
    const result = await defineLicenseCheckTool().handler(
      {
        purls: ['pkg:npm/lodash@4.17.21', 'pkg:npm/not-resolvable@0.0.0'],
        allow: ['MIT'],
      },
      withToken,
    )
    expect(result.isError).toBeUndefined()
    expect(JSON.parse(result.content[0]!.text!)).toMatchObject({
      results: [[]],
      uncheckedPackages: 1,
      warning: expect.stringMatching(
        /^1 of 2 packages returned no license data/u,
      ),
    })
  })

  test('rejects a call with no policy before any request', async () => {
    const result = await defineLicenseCheckTool().handler(
      { purls: ['pkg:npm/lodash@4.17.21'], allow: ['   '], warn: [] },
      withToken,
    )
    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toMatch(/Pass a license policy/u)
    expect(classifyToolOutcome(result)).toBe('invalid')
  })

  test("refuses an org's empty policy before the 100-unit call", async () => {
    nock(API).get('/v0/orgs/my-org/settings/license-policy/view').reply(200, {
      allow: null,
      warn: [],
      monitor: null,
      deny: null,
      options: null,
    })
    const result = await defineLicenseCheckTool().handler(
      { purls: ['pkg:npm/lodash@4.17.21'], org_slug: 'my-org' },
      withToken,
    )
    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toMatch(
      /license policy of my-org is empty/u,
    )
    expect(classifyToolOutcome(result)).toBe('invalid')
    // nock.disableNetConnect() would fail a POST /v0/license-policy here.
    expect(nock.isDone()).toBe(true)
  })

  test('resolves the licenses in the findings when asked', async () => {
    nock(API)
      .post('/v0/license-policy')
      .reply(...ndjson(NDJSON))
    const metadata = [
      {
        licenseId: 'CC0-1.0',
        name: 'Creative Commons Zero v1.0 Universal',
        classes: ['public domain'],
      },
    ]
    nock(API).post('/v0/license-metadata', ['CC0-1.0']).reply(200, metadata)

    const result = await defineLicenseCheckTool().handler(
      {
        purls: ['pkg:npm/lodash@4.17.21', 'pkg:npm/express@4.18.2'],
        allow: ['permissive'],
        resolve_licenses: true,
      },
      withToken,
    )
    expect(result.isError).toBeUndefined()
    expect(JSON.parse(result.content[0]!.text!)).toMatchObject({
      licenses: metadata,
    })
    expect(nock.isDone()).toBe(true)
  })

  test('counts the licenses past the 100-item lookup cap', async () => {
    const row = Array.from({ length: 101 }, (_, i) => ({
      ...LODASH_FINDING,
      spdxAtomOrExtraData: `License-${i}`,
    }))
    nock(API)
      .post('/v0/license-policy')
      .reply(...ndjson(`${JSON.stringify(row)}\n`))
    nock(API)
      .post(
        '/v0/license-metadata',
        (body: unknown) => Array.isArray(body) && body.length === 100,
      )
      .reply(200, [])
    const result = await defineLicenseCheckTool().handler(
      {
        purls: ['pkg:npm/lodash@4.17.21'],
        allow: ['MIT'],
        resolve_licenses: true,
      },
      withToken,
    )
    expect(JSON.parse(result.content[0]!.text!)).toMatchObject({
      licenses: [],
      licensesOmitted: 1,
    })
    expect(nock.isDone()).toBe(true)
  })

  test('keeps the findings when the license lookup fails', async () => {
    nock(API)
      .post('/v0/license-policy')
      .reply(...ndjson(NDJSON))
    nock(API)
      .post('/v0/license-metadata')
      .reply(400, { error: { message: 'Unrecognized license: CC0-1.0' } })

    const result = await defineLicenseCheckTool().handler(
      {
        purls: ['pkg:npm/lodash@4.17.21'],
        allow: ['permissive'],
        resolve_licenses: true,
      },
      withToken,
    )
    expect(result.isError).toBeUndefined()
    const output = JSON.parse(result.content[0]!.text!)
    expect(output.results).toEqual([[LODASH_FINDING], []])
    expect(output.licensesError).toMatch(/license-metadata endpoint 400/u)
    expect(output).not.toHaveProperty('licenses')
  })

  test('marks a 403 from the policy endpoint as denied', async () => {
    nock(API)
      .post('/v0/license-policy')
      .reply(403, { error: { message: 'missing scope license-policy:read' } })
    const result = await defineLicenseCheckTool().handler(
      { purls: ['pkg:npm/lodash@4.17.21'], allow: ['MIT'] },
      withToken,
    )
    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toMatch(
      /^Error checking licenses: license-policy endpoint 403: .*missing scope license-policy:read/u,
    )
    expect(result.content[0]!.text).toMatch(/run `socket-mcp login` again/u)
    expect(classifyToolOutcome(result)).toBe('denied')
    expect(classifyToolFailure(result)).toMatchObject({
      cause: 'upstream_denied',
      status: 403,
    })
  })

  test('fails without the 100-unit check when the org policy read fails', async () => {
    nock(API)
      .get('/v0/orgs/my-org/settings/license-policy/view')
      .reply(500, 'boom')
    const result = await defineLicenseCheckTool().handler(
      { purls: ['pkg:npm/lodash@4.17.21'], org_slug: 'my-org' },
      withToken,
    )
    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toBe(
      'Error checking licenses: license-policy view endpoint 500: boom',
    )
    expect(classifyToolFailure(result)).toMatchObject({
      cause: 'upstream_5xx',
      status: 500,
    })
  })
})
