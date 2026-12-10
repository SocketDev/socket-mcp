import nock from 'nock'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

import {
  buildPackageComponents,
  collectDepscoreAlertTypes,
  defineDepscoreTool,
  formatAlerts,
  formatScoreEntries,
  formatScoreLine,
  handleDepscore,
  parseNdjsonPackageBody,
  parseSinglePackageBody,
} from '../../../lib/tool-depscore.mts'
import { classifyToolFailure } from '../../../lib/tool-outcome.mts'

const API = 'https://api.socket.dev'

interface PackagesItemSchema {
  required: string[]
  properties: Record<string, { default?: string | undefined } | undefined>
}

// Read back the JSON Schema the tool ships to clients for one `packages[]`
// entry. TypeBox emits plain JSON Schema, so this is the exact object a client
// compiles into its request validator.
function packagesItemSchema(): PackagesItemSchema {
  const { properties } = defineDepscoreTool().inputSchema
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the emitted schema is typed as generic JSON; the asserted shape is fixed by the tool's own Type.Object definition.
  const packages = properties!['packages'] as unknown as {
    items: PackagesItemSchema
  }
  return packages.items
}

describe('formatScoreLine', () => {
  test('renders a scored package with a report URL', () => {
    const line = formatScoreLine({
      type: 'npm',
      name: 'express',
      version: '4.18.2',
      score: { overall: 0.9, supply_chain: 1, quality: 0.9 },
    })
    expect(line).toContain('pkg:npm/express@4.18.2:')
    expect(line).toContain('supply_chain: 100')
    expect(line).toContain('Report: https://socket.dev/npm/package/express')
  })

  test('renders "No score found" when overall is absent', () => {
    expect(formatScoreLine({ type: 'npm', name: 'x', version: '1.2.3' })).toBe(
      'pkg:npm/x@1.2.3: No score found',
    )
  })

  test('keeps the namespace segment of a scoped purl', () => {
    const line = formatScoreLine({
      type: 'npm',
      namespace: '@types',
      name: 'node',
      version: '22.0.0',
      score: { overall: 0.9, quality: 0.9 },
    })
    expect(line).toContain('pkg:npm/@types/node@22.0.0:')
  })

  test('substitutes "unknown" for every purl part the API left off', () => {
    // A record with no usable type / name / version still renders a
    // well-formed purl instead of stringifying undefined into the template.
    expect(formatScoreLine({ score: { overall: 0.4 } })).toContain(
      'pkg:unknown/unknown@unknown:',
    )
  })

  test('substitutes "unknown" for non-string purl parts', () => {
    expect(
      formatScoreLine({ type: 42, name: {}, version: [], namespace: 7 }),
    ).toBe('pkg:unknown/unknown@unknown: No score found')
  })

  test('includes alert reasons with and without scores', () => {
    expect(
      formatScoreLine({
        type: 'npm',
        name: 'example',
        version: '1.0.0',
        score: { overall: 0.4 },
        alerts: [{ type: 'malware', severity: 'critical' }],
      }),
    ).toContain('\n  Reasons: Reason unavailable for malware (critical)')
    expect(
      formatScoreLine({
        type: 'npm',
        name: 'example',
        version: '1.0.0',
        alerts: [{ type: 'usesEval' }],
      }),
    ).toBe(
      'pkg:npm/example@1.0.0: No score found\n  Reasons: Reason unavailable for usesEval',
    )
  })
})

describe('formatAlerts', () => {
  test('deduplicates alert types and includes severity when available', () => {
    expect(
      formatAlerts([
        { type: 'malware', severity: 'critical' },
        { type: 'usesEval', severity: 'middle' },
        { type: 'usesEval', severity: 'middle' },
      ]),
    ).toBe(
      'Reason unavailable for malware (critical) and Reason unavailable for usesEval (middle)',
    )
  })

  test('renders the description and useful alert properties', () => {
    const metadata = new Map([
      [
        'usesEval',
        {
          description:
            'Package uses dynamic code execution, which can introduce risk.',
          title: 'Uses eval',
          propLabels: new Map([['evalType', 'Dynamic execution type']]),
        },
      ],
      [
        'malware',
        {
          description: 'This package version is identified as malware.',
          title: 'Known malware',
          propLabels: new Map([['note', 'Note']]),
        },
      ],
    ])
    const summary = formatAlerts(
      [
        {
          type: 'usesEval',
          severity: 'middle',
          props: { evalType: 'eval' },
        },
        {
          type: 'malware',
          severity: 'critical',
          props: { note: 'Confirmed malicious payload' },
        },
      ],
      metadata,
    )
    expect(summary).toContain(
      'This package version is identified as malware. Details: Note: Confirmed malicious payload (critical)',
    )
    expect(summary).toContain(
      'Package uses dynamic code execution, which can introduce risk.',
    )
    expect(summary).toContain('Dynamic execution type: eval')
    expect(summary).not.toContain('usesEval')
  })

  test('ignores malformed alerts and strips line breaks from API values', () => {
    expect(
      formatAlerts([
        null,
        { type: 'malware\nalert', severity: 'critical\nseverity' },
        { severity: 'high' },
      ]),
    ).toBe('Reason unavailable for malware alert (critical severity)')
  })

  test('prioritizes severe alerts and reports omitted alert types', () => {
    const alerts = [
      ...Array.from({ length: 13 }, (_, index) => ({
        type: 'alert' + index,
        severity: 'low',
      })),
      { type: 'criticalFinding', severity: 'critical' },
    ]
    expect(formatAlerts(alerts)).toBe(
      'Reason unavailable for criticalFinding (critical), Reason unavailable for alert0 (low), Reason unavailable for alert1 (low), Reason unavailable for alert2 (low), Reason unavailable for alert3 (low), Reason unavailable for alert4 (low), Reason unavailable for alert5 (low), Reason unavailable for alert6 (low), Reason unavailable for alert7 (low), Reason unavailable for alert8 (low), and 4 more',
    )
  })

  test('omits the summary when there are no usable alerts', () => {
    expect(formatAlerts(undefined)).toBe('')
    expect(formatAlerts([])).toBe('')
    expect(formatAlerts([{ severity: 'high' }, null])).toBe('')
  })
})

describe('collectDepscoreAlertTypes', () => {
  test('collects unique alert types and ignores NDJSON control records', () => {
    const body = [
      JSON.stringify({ _type: 'meta' }),
      JSON.stringify({
        type: 'npm',
        name: 'one',
        alerts: [{ type: 'malware' }, { type: 'usesEval' }],
      }),
      JSON.stringify({
        type: 'npm',
        name: 'two',
        alerts: [{ type: 'malware' }],
      }),
    ].join('\n')
    expect(collectDepscoreAlertTypes(body, true)).toEqual([
      'malware',
      'usesEval',
    ])
  })
})

describe('parseNdjsonPackageBody', () => {
  test('parses valid lines and drops _type control frames', () => {
    const body = [
      JSON.stringify({ _type: 'meta', note: 'ignored' }),
      JSON.stringify({
        type: 'npm',
        name: 'a',
        version: '1.2.3',
        score: { overall: 0.8, quality: 0.8 },
      }),
    ].join('\n')
    const result = parseNdjsonPackageBody(body, undefined)
    expect(Array.isArray(result)).toBe(true)
    expect(result).toHaveLength(1)
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test double / fixture cast: the mock provides only the members the code under test touches.
    expect((result as string[])[0]).toContain('pkg:npm/a@1.2.3:')
  })

  test('skips a malformed line instead of throwing the whole batch', () => {
    const body = [
      JSON.stringify({
        type: 'npm',
        name: 'good',
        version: '2.0.0',
        score: { overall: 0.9, quality: 0.9 },
      }),
      '{ this is not json',
      JSON.stringify({
        type: 'npm',
        name: 'good2',
        version: '3.0.0',
        score: { overall: 0.9, quality: 0.9 },
      }),
    ].join('\n')
    const result = parseNdjsonPackageBody(body, undefined)
    expect(Array.isArray(result)).toBe(true)
    // both valid lines survive; the garbage line is skipped
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test double / fixture cast: the mock provides only the members the code under test touches.
    expect((result as string[]).length).toBe(2)
  })

  test('skips blank lines between documents', () => {
    const body = [
      '',
      JSON.stringify({
        type: 'npm',
        name: 'a',
        version: '1.0.0',
        score: { overall: 0.8, quality: 0.8 },
      }),
      '   ',
      '',
    ].join('\n')
    const result = parseNdjsonPackageBody(body, undefined)
    // The trailing newline an NDJSON producer emits must not count as a
    // malformed document.
    expect(result).toHaveLength(1)
  })

  test('returns an error object when no valid JSON objects remain', () => {
    const result = parseNdjsonPackageBody('not json\nalso not json', undefined)
    expect(Array.isArray(result)).toBe(false)
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test double / fixture cast: the mock provides only the members the code under test touches.
    expect((result as { error: string }).error).toMatch(/No valid JSON objects/)
  })
})

describe('parseSinglePackageBody', () => {
  test('parses a single JSON document into one line', () => {
    const body = JSON.stringify({
      type: 'pypi',
      name: 'requests',
      version: '2.31.0',
      score: { overall: 0.95, quality: 0.95 },
    })
    const result = parseSinglePackageBody(body)
    expect(result).toHaveLength(1)
    expect(result[0]).toContain('pkg:pypi/requests@2.31.0:')
  })
})

describe('formatScoreEntries', () => {
  test('renders sub-1 scores as percentages and skips overall/uuid', () => {
    const out = formatScoreEntries({
      overall: 0.5,
      uuid: 'abc',
      quality: 0.9,
      supplyChain: 0.42,
    })
    expect(out).toBe('quality: 90, supplyChain: 42')
  })

  test('passes through values above 1 unchanged', () => {
    expect(formatScoreEntries({ vulnerabilities: 3 })).toBe(
      'vulnerabilities: 3',
    )
  })

  test('passes a non-numeric value through raw instead of rendering NaN', () => {
    const out = formatScoreEntries({ quality: 'n/a', supplyChain: 0.9 })
    expect(out).toBe('quality: n/a, supplyChain: 90')
    expect(out).not.toContain('NaN')
  })

  test('JSON-encodes a non-string non-numeric value instead of collapsing it', () => {
    // A bare template interpolation would render "[object Object]" and lose
    // whatever the API actually sent.
    const out = formatScoreEntries({ quality: { note: 'pending' } })
    expect(out).toBe('quality: {"note":"pending"}')
  })
})

describe('buildPackageComponents', () => {
  test('strips range prefixes and defaults the ecosystem to npm', () => {
    const components = buildPackageComponents([
      { depname: 'express', version: '^4.18.2' },
    ])
    expect(components).toEqual([{ purl: 'pkg:npm/express@4.18.2' }])
  })

  test('defaults both ecosystem and version when only depname is given', () => {
    // The ecosystem default supplies the `npm` purl type; the `unknown`
    // version default is a placeholder buildPurl leaves off the purl.
    expect(buildPackageComponents([{ depname: 'lodash' }])).toEqual([
      { purl: 'pkg:npm/lodash' },
    ])
  })
})

describe('handleDepscore', () => {
  beforeEach(() => {
    nock.disableNetConnect()
  })

  afterEach(() => {
    nock.cleanAll()
    nock.enableNetConnect()
  })

  test.each([
    {
      ecosystem: 'swift',
      depname: 'example',
      version: '1.2.3',
      field: 'namespace',
    },
    {
      ecosystem: 'swift',
      depname: 'owner/repo',
      version: '1.2.3',
      field: 'namespace',
    },
    { ecosystem: 'swift', depname: 'github.com/owner/repo', field: 'version' },
    { ecosystem: 'maven', depname: 'artifact', field: 'namespace' },
    { ecosystem: 'git', depname: 'repo', field: 'namespace' },
    { ecosystem: 'vscode-extension', depname: 'extension', field: 'namespace' },
    { ecosystem: 'cran', depname: 'example', field: 'version' },
  ])(
    'reports the missing $field for $ecosystem $depname',
    async ({ field, ...pkg }) => {
      const result = await handleDepscore([pkg], undefined, 'tok')

      expect(result.isError).toBe(true)
      expect(result.content[0]!.text).toContain(pkg.depname)
      expect(result.content[0]!.text).toContain(field)
    },
  )

  test.each(['github.com/owner/repo', 'https://github.com/owner/repo.git'])(
    'looks up a Swift repository given as %s',
    async depname => {
      const upstream = nock(API)
        .post('/v0/purl', {
          components: [{ purl: 'pkg:swift/github.com/owner/repo@1.2.3' }],
        })
        .query(true)
        .reply(200, {
          type: 'swift',
          namespace: 'github.com/owner',
          name: 'repo',
          version: '1.2.3',
          score: { overall: 0.9 },
        })

      const result = await handleDepscore(
        [{ ecosystem: 'swift', depname, version: '1.2.3' }],
        undefined,
        'tok',
      )

      expect(upstream.isDone()).toBe(true)
      expect(result.isError).toBeUndefined()
    },
  )

  test('reports malformed Unicode in the package instead of throwing', async () => {
    const result = await handleDepscore(
      [{ depname: '\uD800' }],
      undefined,
      'tok',
    )

    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toContain('Unicode')
  })

  test('renders a single-document JSON response', async () => {
    nock(API)
      .post('/v0/purl')
      .query({
        alerts: 'true',
        compact: 'false',
        fixable: 'false',
        licenseattrib: 'false',
        licensedetails: 'false',
      })
      .reply(
        200,
        JSON.stringify({
          type: 'npm',
          name: 'express',
          version: '4.18.2',
          score: { overall: 0.9, supply_chain: 1 },
        }),
        { 'content-type': 'application/json' },
      )

    const result = await handleDepscore(
      [{ ecosystem: 'npm', depname: 'express', version: '4.18.2' }],
      undefined,
      'tok',
    )
    expect(result.isError).toBeUndefined()
    expect(result.content[0]!.text).toMatch(/Dependency scores:/)
    expect(result.content[0]!.text).toMatch(/pkg:npm\/express@4.18.2/)
  })

  test('polls only the packages the first lookup left unscored', async () => {
    const scanned = {
      inputPurl: 'pkg:npm/express@4.18.2',
      type: 'npm',
      name: 'express',
      version: '4.18.2',
      score: { overall: 0.88, supplyChain: 0.97 },
    }
    const missing = {
      inputPurl: 'pkg:npm/fresh@1.0.0',
      type: 'npm',
      name: 'fresh',
      version: '1.0.0',
      alerts: [{ type: 'notFound' }],
    }
    nock(API)
      .post('/v0/purl')
      .query(q => q['poll'] === undefined && q['timeoutSec'] === undefined)
      .reply(200, `${JSON.stringify(scanned)}\n${JSON.stringify(missing)}\n`, {
        'content-type': 'application/x-ndjson',
      })
    const poll = nock(API)
      .post('/v0/purl', { components: [{ purl: 'pkg:npm/fresh@1.0.0' }] })
      .query(q => q['poll'] === 'true' && q['timeoutSec'] === '20')
      .reply(
        200,
        JSON.stringify({
          ...missing,
          alerts: [],
          score: { overall: 0.95, maintenance: 0.96 },
        }),
        { 'content-type': 'application/x-ndjson' },
      )

    const result = await handleDepscore(
      [
        { depname: 'express', version: '4.18.2' },
        { depname: 'fresh', version: '1.0.0' },
      ],
      undefined,
      'tok',
    )
    expect(poll.isDone()).toBe(true)
    expect(result.content[0]!.text).toMatch(/express@4\.18\.2: supplyChain: 97/)
    expect(result.content[0]!.text).toMatch(/fresh@1\.0\.0: maintenance: 96/)
  })

  test.each([
    ['application/x-ndjson', undefined, /pkg:pypi\/demo@1\.0\.0: quality: 90/],
    [
      'application/x-ndjson',
      'win32-x64',
      /pkg:pypi\/demo@1\.0\.0: quality: 50/,
    ],
    ['application/json', undefined, /pkg:pypi\/demo@1\.0\.0: quality: 90/],
    ['application/json', 'win32-x64', /pkg:pypi\/demo@1\.0\.0: quality: 50/],
  ])(
    'uses every scored artifact the poll returns (%s first response, platform %s)',
    async (contentType, platform, expected) => {
      const base = {
        inputPurl: 'pkg:pypi/demo@1.0.0',
        type: 'pypi',
        name: 'demo',
        version: '1.0.0',
      }
      const sdist = { ...base, release: 'demo-1.0.0.tar.gz' }
      const wheel = { ...base, release: 'demo-1.0.0-cp312-win_amd64.whl' }
      const ndjson = (...docs: object[]) =>
        docs.map(doc => JSON.stringify(doc)).join('\n')
      nock(API)
        .post('/v0/purl')
        .query(q => q['poll'] === undefined)
        .reply(
          200,
          contentType === 'application/json'
            ? JSON.stringify(sdist)
            : ndjson(sdist, wheel),
          { 'content-type': contentType },
        )
      nock(API)
        .post('/v0/purl')
        .query(q => q['poll'] === 'true')
        .reply(
          200,
          ndjson(
            { ...sdist, score: { overall: 0.9, quality: 0.9 } },
            { ...wheel, score: { overall: 0.5, quality: 0.5 } },
          ),
          { 'content-type': 'application/x-ndjson' },
        )

      const result = await handleDepscore(
        [{ ecosystem: 'pypi', depname: 'demo', version: '1.0.0' }],
        platform,
        'tok',
      )
      expect(result.content[0]!.text).toMatch(expected)
    },
  )

  test('prefers a scored artifact over an unscored sibling', async () => {
    const base = {
      inputPurl: 'pkg:pypi/demo@1.0.0',
      type: 'pypi',
      name: 'demo',
      version: '1.0.0',
    }
    nock(API)
      .post('/v0/purl')
      .query(q => q['poll'] === undefined)
      .reply(
        200,
        [
          { ...base, release: 'demo-1.0.0.tar.gz' },
          {
            ...base,
            release: 'demo-1.0.0-py3-none-any.whl',
            score: { overall: 0.7, quality: 0.7 },
          },
        ]
          .map(doc => JSON.stringify(doc))
          .join('\n'),
        { 'content-type': 'application/x-ndjson' },
      )
    nock(API)
      .post('/v0/purl')
      .query(q => q['poll'] === 'true')
      .reply(200, JSON.stringify({ ...base, release: 'demo-1.0.0.tar.gz' }), {
        'content-type': 'application/x-ndjson',
      })

    const result = await handleDepscore(
      [{ ecosystem: 'pypi', depname: 'demo', version: '1.0.0' }],
      undefined,
      'tok',
    )
    expect(result.content[0]!.text).toMatch(
      /pkg:pypi\/demo@1\.0\.0: quality: 70/,
    )
  })

  test('keeps the first answer when polling returns no score', async () => {
    const missing = {
      inputPurl: 'pkg:npm/new@0.0.1',
      type: 'npm',
      name: 'new',
      version: '0.0.1',
      alerts: [{ type: 'notFound' }],
    }
    nock(API)
      .post('/v0/purl')
      .query(q => q['poll'] === undefined)
      .reply(200, JSON.stringify(missing), {
        'content-type': 'application/x-ndjson',
      })
    const poll = nock(API)
      .post('/v0/purl')
      .query(q => q['poll'] === 'true')
      .reply(
        200,
        JSON.stringify({ ...missing, alerts: [{ type: 'pendingScan' }] }),
        { 'content-type': 'application/x-ndjson' },
      )

    const result = await handleDepscore(
      [{ depname: 'new', version: '0.0.1' }],
      undefined,
      'tok',
    )
    expect(poll.isDone()).toBe(true)
    expect(result.content[0]!.text).toMatch(/new@0\.0\.1: No score found/)
    expect(result.content[0]!.text).toMatch(/notFound/)
    expect(result.content[0]!.text).not.toMatch(/pendingScan/)
  })

  test('includes human-readable alert reasons from Socket metadata', async () => {
    nock(API)
      .post('/v0/purl')
      .query(true)
      .reply(
        200,
        JSON.stringify({
          type: 'npm',
          name: 'example',
          version: '1.0.0',
          score: { overall: 0.4 },
          alerts: [
            {
              type: 'usesEval',
              severity: 'middle',
              props: { evalType: 'eval' },
            },
          ],
        }),
        { 'content-type': 'application/json' },
      )
    nock(API)
      .matchHeader('authorization', 'Bearer tok')
      .post('/v0/alert-types', ['usesEval'])
      .reply(200, [
        {
          type: 'usesEval',
          title: 'Uses eval',
          description: 'Package uses dynamic code execution.',
          props: { evalType: 'Dynamic execution type' },
        },
      ])

    const result = await handleDepscore(
      [{ depname: 'example', version: '1.0.0' }],
      undefined,
      'tok',
    )
    expect(result.isError).toBeUndefined()
    expect(result.content[0]!.text).toContain(
      'Reasons: Package uses dynamic code execution.',
    )
    expect(result.content[0]!.text).toContain('Dynamic execution type: eval')
    expect(result.content[0]!.text).not.toContain('Alerts: usesEval')
  })

  test.each([
    { status: 403, alertType: 'deniedAlertType' },
    { status: 500, alertType: 'brokenAlertType' },
  ])(
    'falls back to the alert type when alert-types answers $status, after one attempt',
    async ({ status, alertType }) => {
      nock(API)
        .post('/v0/purl')
        .query(true)
        .reply(
          200,
          JSON.stringify({
            type: 'npm',
            name: 'example',
            version: '1.0.0',
            score: { overall: 0.4 },
            alerts: [{ type: alertType, severity: 'low' }],
          }),
          { 'content-type': 'application/json' },
        )
      // Room for two attempts; exactly one may be used.
      const alertTypes = nock(API)
        .post('/v0/alert-types', [alertType])
        .times(2)
        .reply(status, 'nope')

      const result = await handleDepscore(
        [{ depname: 'example', version: '1.0.0' }],
        undefined,
        'tok',
      )
      expect(alertTypes.pendingMocks()).toHaveLength(1)
      expect(result.isError).toBeUndefined()
      expect(result.content[0]!.text).toContain(
        `Reasons: Reason unavailable for ${alertType} (low)`,
      )
    },
  )

  test('parses an NDJSON response body', async () => {
    const body = [
      JSON.stringify({ _type: 'meta' }),
      JSON.stringify({
        type: 'npm',
        name: 'a',
        version: '2.0.0',
        score: { overall: 0.8 },
      }),
    ].join('\n')
    nock(API)
      .post('/v0/purl')
      .query(true)
      .reply(200, body, { 'content-type': 'application/x-ndjson' })

    const result = await handleDepscore(
      [{ depname: 'a', version: '2.0.0' }],
      undefined,
      'tok',
    )
    expect(result.content[0]!.text).toMatch(/pkg:npm\/a@2.0.0/)
  })

  test('surfaces a 401 as an auth error', async () => {
    nock(API).post('/v0/purl').query(true).reply(401, 'nope')
    const result = await handleDepscore(
      [{ depname: 'a', version: '2.0.0' }],
      undefined,
      'tok',
    )
    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toMatch(/authentication failed \[401\]/)
  })

  test('surfaces a 403 as a permission error', async () => {
    nock(API).post('/v0/purl').query(true).reply(403, 'denied')
    const result = await handleDepscore(
      [{ depname: 'a', version: '2.0.0' }],
      undefined,
      'tok',
    )
    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toMatch(/denied access \[403\]/)
  })

  test('reports an empty body as no packages found', async () => {
    nock(API)
      .post('/v0/purl')
      .query(true)
      .reply(200, '', { 'content-type': 'application/json' })
    const result = await handleDepscore(
      [{ depname: 'a', version: '2.0.0' }],
      undefined,
      'tok',
    )
    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toMatch(/No packages were found/)
  })

  test('surfaces a generic non-200 status', async () => {
    nock(API).post('/v0/purl').query(true).reply(503, 'unavailable')
    const result = await handleDepscore(
      [{ depname: 'a', version: '2.0.0' }],
      undefined,
      'tok',
    )
    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toMatch(
      /Error processing packages: \[503\]/,
    )
  })

  test('returns a connection error when the request throws', async () => {
    nock(API).post('/v0/purl').query(true).replyWithError('socket hang up')
    const result = await handleDepscore(
      [{ depname: 'a', version: '2.0.0' }],
      undefined,
      'tok',
    )
    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toMatch(/Error connecting to Socket API/)
  })

  test('errors when an NDJSON body has no valid objects', async () => {
    nock(API)
      .post('/v0/purl')
      .query(true)
      .reply(200, 'not json\nalso not json', {
        'content-type': 'application/x-ndjson',
      })
    const result = await handleDepscore(
      [{ depname: 'a', version: '2.0.0' }],
      undefined,
      'tok',
    )
    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toMatch(/No valid JSON objects/)
    expect(classifyToolFailure(result)?.cause).toBe('exception')
  })

  test('leaves a body of only control frames unmarked', async () => {
    nock(API)
      .post('/v0/purl')
      .query(true)
      .reply(
        200,
        '{"_type":"purlError","inputPurl":"pkg:npm/a@2.0.0"}\n{"_type":"summary"}\n',
        { 'content-type': 'application/x-ndjson' },
      )
    const result = await handleDepscore(
      [{ depname: 'a', version: '2.0.0' }],
      undefined,
      'tok',
    )
    expect(result.isError).toBe(true)
    // Unresolved purls are the caller's outcome, not a failure to report.
    expect(classifyToolFailure(result)).toBeUndefined()
  })

  test('treats a body with no content-type as a single JSON document', async () => {
    nock(API)
      .post('/v0/purl')
      .query(true)
      .reply(
        200,
        JSON.stringify({
          type: 'npm',
          name: 'express',
          version: '4.18.2',
          score: { overall: 0.9, quality: 0.9 },
        }),
      )
    const result = await handleDepscore(
      [{ depname: 'express', version: '4.18.2' }],
      undefined,
      'tok',
    )
    expect(result.isError).toBeUndefined()
    expect(result.content[0]!.text).toMatch(/pkg:npm\/express@4.18.2/)
  })

  test('handles a JSON parse failure on a single-document body', async () => {
    nock(API)
      .post('/v0/purl')
      .query(true)
      .reply(200, '{ broken', { 'content-type': 'application/json' })
    const result = await handleDepscore(
      [{ depname: 'a', version: '2.0.0' }],
      undefined,
      'tok',
    )
    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toMatch(
      /Error parsing response from Socket/,
    )
  })
})

describe('depscore tool spec', () => {
  afterEach(() => {
    nock.cleanAll()
    nock.enableNetConnect()
  })

  test('handler delegates to handleDepscore with the resolved token', async () => {
    nock.disableNetConnect()
    // The header matcher is the assertion: the request matches only when the
    // handler sends the token `tools/call` resolved, never a fallback.
    nock(API)
      .matchHeader('authorization', 'Bearer caller-token')
      .post('/v0/purl')
      .query(true)
      .reply(
        200,
        JSON.stringify({
          type: 'npm',
          name: 'x',
          version: '2.0.0',
          score: { overall: 0.5 },
        }),
        { 'content-type': 'application/json' },
      )
    const spec = defineDepscoreTool()
    expect(spec.name).toBe('depscore')
    const result = await spec.handler(
      { packages: [{ depname: 'x', version: '2.0.0' }] },
      { accessToken: 'caller-token' },
    )
    expect(result.isError).toBeUndefined()
    expect(result.content[0]!.text).toMatch(/pkg:npm\/x@2.0.0/)
  })

  test('requires only depname on a packages[] entry', () => {
    const items = packagesItemSchema()
    expect(items.required).toEqual(['depname'])
  })

  test('keeps the ecosystem and version defaults on the optional fields', () => {
    const { properties } = packagesItemSchema()
    expect(properties['ecosystem']?.default).toBe('npm')
    expect(properties['version']?.default).toBe('unknown')
  })

  test('accepts a packages entry carrying only depname', async () => {
    nock.disableNetConnect()
    // The interceptor's body matcher is the assertion: it matches only when
    // the handler defaults the absent ecosystem and version into the purl.
    nock(API)
      .post('/v0/purl', { components: [{ purl: 'pkg:npm/lodash' }] })
      .query(true)
      .reply(
        200,
        JSON.stringify({
          type: 'npm',
          name: 'lodash',
          version: '4.17.21',
          score: { overall: 0.9, quality: 0.9 },
        }),
        { 'content-type': 'application/json' },
      )

    const result = await defineDepscoreTool().handler(
      { packages: [{ depname: 'lodash' }] },
      { accessToken: 'tok' },
    )
    expect(result.isError).toBeUndefined()
    expect(result.content[0]!.text).toMatch(/pkg:npm\/lodash@4.17.21/)
  })
})

describe('local-stack mode', () => {
  afterEach(() => {
    nock.cleanAll()
    nock.enableNetConnect()
    vi.unstubAllEnvs()
    vi.resetModules()
  })

  test('SOCKET_DEBUG points depscore at the local Socket stack', async () => {
    vi.stubEnv('SOCKET_DEBUG', '1')
    // The explicit override wins over the debug default, so clear it.
    vi.stubEnv('SOCKET_API_BASE_URL', '')
    vi.resetModules()
    nock.disableNetConnect()
    nock.enableNetConnect('localhost:8866')
    // The interceptor host is the assertion: it only matches when the debug
    // default replaced api.socket.dev.
    nock('http://localhost:8866')
      .post('/v0/purl')
      .query(true)
      .reply(
        200,
        JSON.stringify({
          type: 'npm',
          name: 'local',
          version: '1.0.0',
          score: { overall: 0.7, quality: 0.7 },
        }),
        { 'content-type': 'application/json' },
      )

    const local = await import('../../../lib/tool-depscore.mts')
    const result = await local.handleDepscore(
      [{ depname: 'local', version: '1.0.0' }],
      undefined,
      'tok',
    )
    expect(result.isError).toBeUndefined()
    expect(result.content[0]!.text).toMatch(/pkg:npm\/local@1.0.0/)
  })
})
