import nock from 'nock'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

import {
  buildPackageComponents,
  collectDepscoreAlertTypes,
  defineDepscoreTool,
  formatAlerts,
  formatScoreEntries,
  formatScoreLine,
  formatDepscoreOutcomes,
  handleDepscore,
  handleDepscoreRequest,
  isNotFoundDocument,
  parseDepscoreBody,
} from '../../../lib/tool-depscore.mts'
import {
  buildLegacyPurlUrl,
  buildOrgPurlUrl,
  formatOrgSlugs,
  listTokenOrgSlugs,
  resolveDepscoreTarget,
  withPoll,
} from '../../../lib/depscore-target.mts'
import {
  classifyToolFailure,
  classifyToolOutcome,
} from '../../../lib/tool-outcome.mts'

const API = 'https://api.socket.dev'

// The token's organization lookup fails, so depscore keeps the legacy
// /v0/purl route. Tests of the response handling run on that route.
function failOrgLookup(host = API): void {
  nock(host).get('/v0/organizations').reply(401, '{}').persist()
}

function orgLookup(slugs: string[]): nock.Scope {
  return nock(API)
    .get('/v0/organizations')
    .reply(200, {
      organizations: Object.fromEntries(
        slugs.map((slug, index) => [
          `org-${index}`,
          { id: `org-${index}`, name: slug, slug, plan: 'enterprise' },
        ]),
      ),
    })
}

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
          nextStepTitle: '',
          suggestion: '',
          propLabels: new Map([['evalType', 'Dynamic execution type']]),
        },
      ],
      [
        'malware',
        {
          description: 'This package version is identified as malware.',
          title: 'Known malware',
          nextStepTitle: '',
          suggestion: '',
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

  test('lists blocking policy actions before severity', () => {
    const alerts = [
      ...Array.from({ length: 11 }, (_, index) => ({
        type: 'ignored' + index,
        severity: 'critical',
        action: 'ignore',
      })),
      { type: 'blocked', severity: 'low', action: 'error' },
      { type: 'blocked', severity: 'high', action: 'ignore' },
    ]
    expect(formatAlerts(alerts)).toMatch(
      /^Reason unavailable for blocked \(low, action: error\), Reason unavailable for ignored0 /,
    )
  })

  test('keeps alerts of one type apart when the policy decided them differently', () => {
    expect(
      formatAlerts([
        { type: 'usesEval', action: 'warn', actionSource: { type: 'a' } },
        { type: 'usesEval', action: 'error', actionSource: { type: 'b' } },
        { type: 'usesEval', action: 'error', actionSource: { type: 'b' } },
      ]),
    ).toBe(
      'Reason unavailable for usesEval (action: error, actionSource: b) and Reason unavailable for usesEval (action: warn, actionSource: a)',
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
      JSON.stringify({ _type: 'meta', alerts: [{ type: 'ignored' }] }),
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
    const { documents } = parseDepscoreBody(body, true)
    expect(collectDepscoreAlertTypes(documents)).toEqual([
      'malware',
      'usesEval',
    ])
  })
})

describe('parseDepscoreBody', () => {
  test('splits NDJSON into documents and control frames', () => {
    const body = [
      JSON.stringify({ _type: 'meta', note: 'ignored' }),
      JSON.stringify({ type: 'npm', name: 'a', version: '1.2.3' }),
    ].join('\n')
    const parsed = parseDepscoreBody(body, true)
    expect(parsed.documents).toEqual([
      { type: 'npm', name: 'a', version: '1.2.3' },
    ])
    expect(parsed.controlFrames).toEqual([{ _type: 'meta', note: 'ignored' }])
    expect(parsed.malformed).toBe(0)
  })

  test('counts malformed lines instead of throwing the whole batch', () => {
    const body = [
      JSON.stringify({ type: 'npm', name: 'good', version: '2.0.0' }),
      '{ this is not json',
      'null',
      JSON.stringify({ type: 'npm', name: 'good2', version: '3.0.0' }),
    ].join('\n')
    const parsed = parseDepscoreBody(body, true)
    expect(parsed.documents).toHaveLength(2)
    expect(parsed.malformed).toBe(2)
  })

  test('skips blank lines between documents', () => {
    const body = ['', JSON.stringify({ name: 'a' }), '   ', ''].join('\n')
    // The trailing newline an NDJSON producer emits must not count as a
    // malformed document.
    expect(parseDepscoreBody(body, true)).toEqual({
      documents: [{ name: 'a' }],
      controlFrames: [],
      malformed: 0,
    })
  })

  test('returns nothing for an empty body', () => {
    expect(parseDepscoreBody('  \n', false)).toEqual({
      documents: [],
      controlFrames: [],
      malformed: 0,
    })
  })

  test('parses a single JSON document and throws when it is broken', () => {
    expect(
      parseDepscoreBody(JSON.stringify({ name: 'requests' }), false).documents,
    ).toEqual([{ name: 'requests' }])
    expect(() => parseDepscoreBody('{ broken', false)).toThrow()
    expect(() => parseDepscoreBody('[]', false)).toThrow()
  })
})

describe('isNotFoundDocument', () => {
  test('detects the synthetic notFound record', () => {
    expect(
      isNotFoundDocument({
        id: 'synthetic:notFound:1',
        alerts: [{ type: 'notFound', severity: 'low' }],
      }),
    ).toBe(true)
  })

  test('keeps a scored package even with a notFound alert', () => {
    expect(
      isNotFoundDocument({
        score: { overall: 0.5 },
        alerts: [{ type: 'notFound' }],
      }),
    ).toBe(false)
    expect(isNotFoundDocument({ alerts: [{ type: 'usesEval' }] })).toBe(false)
  })
})

describe('formatDepscoreOutcomes', () => {
  const scored = (name: string, version: string, extra = {}) => ({
    type: 'npm',
    name,
    version,
    score: { overall: 0.8, quality: 0.8 },
    ...extra,
  })
  const parsed = (
    documents: Array<Record<string, unknown>>,
    frames: Array<Record<string, unknown>> = [],
  ) => ({
    documents,
    controlFrames: frames,
    malformed: 0,
  })

  test('orders outcomes by request, not by response', () => {
    const outcome = formatDepscoreOutcomes(
      [
        { index: 0, purl: 'pkg:npm/b@2.0.0' },
        { index: 1, purl: 'pkg:npm/a@1.0.0' },
      ],
      parsed([scored('a', '1.0.0'), scored('b', '2.0.0')]),
      undefined,
    )
    expect(outcome.missing).toBe(0)
    expect(outcome.lines[0]).toMatch(/^pkg:npm\/b@2.0.0: quality: 80/)
    expect(outcome.lines[1]).toMatch(/^pkg:npm\/a@1.0.0: quality: 80/)
  })

  test('links an openvsx extension to its report with the platform hint', () => {
    const outcome = formatDepscoreOutcomes(
      [
        {
          index: 0,
          purl: 'pkg:vscode/meta/pyrefly@1.0.0?repository_url=https%3A%2F%2Fopen-vsx.org',
        },
      ],
      parsed([
        {
          type: 'vscode',
          namespace: 'meta',
          name: 'pyrefly',
          version: '1.0.0',
          qualifiers: { repository_url: 'https://open-vsx.org' },
          score: { overall: 0.8, quality: 0.8 },
        },
      ]),
      'linux-x64',
    )
    expect(outcome.links.map(link => link.uri)).toEqual([
      'socket://package/openvsx/meta%2Fpyrefly@1.0.0?platform=linux-x64',
    ])
  })

  test('names each request the response omitted', () => {
    const outcome = formatDepscoreOutcomes(
      [
        { index: 0, purl: 'pkg:npm/gone@1.0.0' },
        { index: 1, purl: 'pkg:npm/a@1.0.0' },
        { index: 2, purl: 'pkg:npm/also-gone@3.0.0' },
      ],
      parsed([scored('a', '1.0.0')]),
      undefined,
    )
    expect(outcome.missing).toBe(2)
    expect(outcome.lines).toEqual([
      'pkg:npm/gone@1.0.0: Not found (packages[0])',
      expect.stringMatching(/^pkg:npm\/a@1.0.0: quality: 80\n  Report: /),
      'pkg:npm/also-gone@3.0.0: Not found (packages[2])',
    ])
  })

  test('matches by inputPurl when Socket resolved a version', () => {
    const outcome = formatDepscoreOutcomes(
      [
        { index: 0, purl: 'pkg:npm/is-number' },
        { index: 1, purl: 'pkg:npm/is-number@7.0.0' },
      ],
      parsed([
        scored('is-number', '7.0.0', { inputPurl: 'pkg:npm/is-number@7.0.0' }),
        scored('is-number', '7.0.0', { inputPurl: 'pkg:npm/is-number' }),
      ]),
      undefined,
    )
    expect(outcome.missing).toBe(0)
    expect(outcome.lines).toHaveLength(2)
    expect(outcome.lines.every(line => line.includes('@7.0.0: '))).toBe(true)
  })

  test('falls back to identity: versionless request takes the resolved version', () => {
    const outcome = formatDepscoreOutcomes(
      [{ index: 0, purl: 'pkg:npm/%40types/node' }],
      parsed([
        {
          type: 'npm',
          namespace: '@types',
          name: 'node',
          version: '22.0.0',
          score: { overall: 0.9 },
        },
      ]),
      undefined,
    )
    expect(outcome.missing).toBe(0)
    expect(outcome.lines[0]).toMatch(/^pkg:npm\/@types\/node@22.0.0: /)
  })

  test('falls back to identity case-sensitively for Maven', () => {
    const outcome = formatDepscoreOutcomes(
      [
        { index: 0, purl: 'pkg:maven/com.example/Foo@1.0.0' },
        { index: 1, purl: 'pkg:maven/com.example/foo@1.0.0' },
      ],
      parsed([
        {
          type: 'maven',
          namespace: 'com.example',
          name: 'Foo',
          version: '1.0.0',
          score: { overall: 0.9 },
        },
      ]),
      undefined,
    )
    expect(outcome.missing).toBe(1)
    expect(outcome.lines[0]).toMatch(/^pkg:maven\/com.example\/Foo@1.0.0: /)
    expect(outcome.lines[1]).toBe(
      'pkg:maven/com.example/foo@1.0.0: Not found (packages[1])',
    )
  })

  test('never scores a version Socket left out', () => {
    const outcome = formatDepscoreOutcomes(
      [
        { index: 0, purl: 'pkg:npm/a@2.0.0' },
        { index: 1, purl: 'pkg:npm/a@1.0.1' },
        { index: 2, purl: 'pkg:npm/a' },
      ],
      parsed([scored('a', '1.0.1')]),
      undefined,
    )
    expect(outcome.missing).toBe(1)
    expect(outcome.lines[0]).toBe('pkg:npm/a@2.0.0: Not found (packages[0])')
    // The exact and the versionless request both take the document.
    expect(outcome.lines[1]).toMatch(/^pkg:npm\/a@1.0.1: /)
    expect(outcome.lines[2]).toMatch(/^pkg:npm\/a@1.0.1: /)
  })

  test('renders the synthetic notFound record as missing, with its reason', () => {
    const outcome = formatDepscoreOutcomes(
      [{ index: 0, purl: 'pkg:npm/is-number@99.99.99' }],
      parsed([
        {
          id: 'synthetic:notFound:1',
          type: 'npm',
          name: 'is-number',
          version: '99.99.99',
          inputPurl: 'pkg:npm/is-number@99.99.99',
          alerts: [{ type: 'notFound', severity: 'low' }],
        },
      ]),
      undefined,
      new Map([
        [
          'notFound',
          {
            description: 'Socket could not resolve this version.',
            title: 'Not found',
            nextStepTitle: '',
            suggestion: '',
            propLabels: new Map(),
          },
        ],
      ]),
    )
    expect(outcome.missing).toBe(1)
    expect(outcome.lines).toEqual([
      'pkg:npm/is-number@99.99.99: Not found (packages[0])\n  Reasons: Socket could not resolve this version. (low)',
    ])
  })

  test('carries a purlError frame message onto the missing line', () => {
    const outcome = formatDepscoreOutcomes(
      [{ index: 0, purl: 'pkg:npm/a@2.0.0' }],
      parsed(
        [],
        [{ _type: 'purlError', inputPurl: 'pkg:npm/a@2.0.0', error: 'nope' }],
      ),
      undefined,
    )
    expect(outcome.lines).toEqual([
      'pkg:npm/a@2.0.0: Not found (packages[0])\n  Reasons: nope',
    ])
  })

  test('still renders documents that match no request, after the requests', () => {
    const outcome = formatDepscoreOutcomes(
      [{ index: 0, purl: 'pkg:npm/a@1.0.0' }],
      parsed([scored('other', '9.9.9'), scored('a', '1.0.0')]),
      undefined,
    )
    expect(outcome.missing).toBe(0)
    expect(outcome.unmatched).toBe(1)
    expect(outcome.lines[0]).toMatch(/^pkg:npm\/a@1.0.0: /)
    expect(outcome.lines[1]).toMatch(/^pkg:npm\/other@9.9.9: /)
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
    failOrgLookup()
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
    expect(result.content[0]!.text).toMatch(
      /new@0\.0\.1: Not found \(packages\[0\]\)/,
    )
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

  test('names a missing version next to a found one, in input order', async () => {
    // Live repro: Socket omits is-number@99.99.99 from the NDJSON response.
    const upstream = nock(API)
      .post('/v0/purl', {
        components: [
          { purl: 'pkg:npm/is-number@99.99.99' },
          { purl: 'pkg:npm/is-number@7.0.0' },
        ],
      })
      .query(true)
      .reply(
        200,
        JSON.stringify({
          type: 'npm',
          name: 'is-number',
          version: '7.0.0',
          inputPurl: 'pkg:npm/is-number@7.0.0',
          score: { overall: 0.75, quality: 0.97 },
        }) + '\n',
        { 'content-type': 'application/x-ndjson' },
      )

    const result = await handleDepscore(
      [
        { depname: 'is-number', version: '99.99.99' },
        { depname: 'is-number', version: '7.0.0' },
      ],
      undefined,
      'tok',
    )

    expect(upstream.isDone()).toBe(true)
    expect(result.isError).toBeUndefined()
    expect(result.content[0]!.text).toBe(
      [
        'Dependency scores:',
        'pkg:npm/is-number@99.99.99: Not found (packages[0])',
        'pkg:npm/is-number@7.0.0: quality: 97',
        '  Report: https://socket.dev/npm/package/is-number',
        'Not found: 1 of 2 requested packages.',
      ].join('\n'),
    )
  })

  test('lists every request when none was found', async () => {
    nock(API)
      .post('/v0/purl')
      .query(true)
      .reply(200, '', { 'content-type': 'application/x-ndjson' })

    const result = await handleDepscore(
      [
        { depname: 'is-number', version: '99.99.99' },
        { ecosystem: 'pypi', depname: 'nope', version: '0.0.1' },
      ],
      undefined,
      'tok',
    )

    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toBe(
      [
        'No packages were found.',
        'pkg:npm/is-number@99.99.99: Not found (packages[0])',
        'pkg:pypi/nope@0.0.1: Not found (packages[1])',
      ].join('\n'),
    )
    // Unknown packages are the caller's outcome, not a server failure.
    expect(classifyToolFailure(result)).toBeUndefined()
  })

  test('treats synthetic notFound records like an omitted package', async () => {
    nock(API)
      .post('/v0/purl')
      .query(true)
      .reply(
        200,
        JSON.stringify({
          id: 'synthetic:notFound:1',
          type: 'npm',
          name: 'is-number',
          version: '99.99.99',
          inputPurl: 'pkg:npm/is-number@99.99.99',
          alerts: [{ type: 'notFound', severity: 'low' }],
        }) + '\n',
        { 'content-type': 'application/x-ndjson' },
      )
    nock(API).post('/v0/alert-types').reply(200, [])

    const result = await handleDepscore(
      [{ depname: 'is-number', version: '99.99.99' }],
      undefined,
      'tok',
    )

    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toBe(
      'No packages were found.\npkg:npm/is-number@99.99.99: Not found (packages[0])\n  Reasons: Reason unavailable for notFound (low)',
    )
  })

  test('warns that malformed lines may explain a missing request', async () => {
    nock(API)
      .post('/v0/purl')
      .query(true)
      .reply(
        200,
        [
          JSON.stringify({
            type: 'npm',
            name: 'a',
            version: '1.0.0',
            score: { overall: 0.9 },
          }),
          '{ truncated',
        ].join('\n'),
        { 'content-type': 'application/x-ndjson' },
      )

    const result = await handleDepscore(
      [
        { depname: 'a', version: '1.0.0' },
        { depname: 'b', version: '2.0.0' },
      ],
      undefined,
      'tok',
    )

    expect(result.isError).toBeUndefined()
    expect(result.content[0]!.text).toContain(
      'pkg:npm/b@2.0.0: Not found (packages[1])',
    )
    expect(result.content[0]!.text).toContain(
      'Note: 1 response line(s) could not be parsed',
    )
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

  test('marks control frames plus malformed lines as an upstream failure', async () => {
    nock(API)
      .post('/v0/purl')
      .query(true)
      .reply(200, '{"_type":"summary"}\n{ truncated\n', {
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

const SCORED_EXPRESS = JSON.stringify({
  inputPurl: 'pkg:npm/express@4.18.2',
  type: 'npm',
  name: 'express',
  version: '4.18.2',
  score: { overall: 0.9, supplyChain: 0.97 },
})

const DEFAULT_ORG_QUERY = {
  alerts: 'true',
  compact: 'false',
  fixable: 'false',
  licenseattrib: 'false',
  licensedetails: 'false',
}

describe('org-scoped endpoint', () => {
  beforeEach(() => {
    nock.disableNetConnect()
  })

  afterEach(() => {
    nock.cleanAll()
    nock.enableNetConnect()
  })

  test('posts to the org route for an explicit org_slug, without an org lookup', async () => {
    const lookup = orgLookup(['other-org'])
    const purl = nock(API)
      .matchHeader('authorization', 'Bearer tok')
      .post('/v0/orgs/my-org/purl', {
        components: [{ purl: 'pkg:npm/express@4.18.2' }],
      })
      .query(DEFAULT_ORG_QUERY)
      .reply(200, SCORED_EXPRESS, { 'content-type': 'application/x-ndjson' })

    const result = await defineDepscoreTool().handler(
      {
        packages: [{ depname: 'express', version: '4.18.2' }],
        org_slug: 'my-org',
      },
      { accessToken: 'tok' },
    )
    expect(purl.isDone()).toBe(true)
    expect(lookup.isDone()).toBe(false)
    expect(result.isError).toBeUndefined()
    expect(result.content[0]!.text).toMatch(/express@4\.18\.2: supplyChain: 97/)
  })

  test('sends label and actions as the labels and actions query params', async () => {
    const purl = nock(API)
      .post('/v0/orgs/my-org/purl')
      .query({
        ...DEFAULT_ORG_QUERY,
        labels: 'production',
        actions: 'error,warn',
      })
      .reply(200, SCORED_EXPRESS, { 'content-type': 'application/x-ndjson' })

    await defineDepscoreTool().handler(
      {
        packages: [{ depname: 'express', version: '4.18.2' }],
        org_slug: 'my-org',
        label: 'production',
        actions: ['error', 'warn', 'error'],
      },
      { accessToken: 'tok' },
    )
    expect(purl.isDone()).toBe(true)
  })

  test('encodes the org slug as one path segment', async () => {
    const purl = nock(API)
      .post('/v0/orgs/a%2Fb%3Fc/purl')
      .query(true)
      .reply(200, SCORED_EXPRESS, { 'content-type': 'application/x-ndjson' })

    await defineDepscoreTool().handler(
      {
        packages: [{ depname: 'express', version: '4.18.2' }],
        org_slug: 'a/b?c',
      },
      { accessToken: 'tok' },
    )
    expect(purl.isDone()).toBe(true)
  })

  test("uses the token's only organization when org_slug is omitted, and polls the same route", async () => {
    orgLookup(['solo-org'])
    const fresh = {
      inputPurl: 'pkg:npm/fresh@1.0.0',
      type: 'npm',
      name: 'fresh',
      version: '1.0.0',
      alerts: [{ type: 'pendingScan' }],
    }
    nock(API)
      .post('/v0/orgs/solo-org/purl')
      .query({ ...DEFAULT_ORG_QUERY, actions: 'error' })
      .reply(200, JSON.stringify(fresh), {
        'content-type': 'application/x-ndjson',
      })
    const poll = nock(API)
      .post('/v0/orgs/solo-org/purl', {
        components: [{ purl: 'pkg:npm/fresh@1.0.0' }],
      })
      .query({
        ...DEFAULT_ORG_QUERY,
        actions: 'error',
        poll: 'true',
        timeoutSec: '20',
      })
      .reply(
        200,
        JSON.stringify({
          ...fresh,
          alerts: [],
          score: { overall: 0.95, maintenance: 0.96 },
        }),
        { 'content-type': 'application/x-ndjson' },
      )

    const result = await handleDepscoreRequest(
      [{ depname: 'fresh', version: '1.0.0' }],
      { accessToken: 'tok', actions: ['error'] },
    )
    expect(poll.isDone()).toBe(true)
    expect(result.content[0]!.text).toMatch(/fresh@1\.0\.0: maintenance: 96/)
    expect(result.content[0]!.text).not.toContain('org_slug')
  })

  test('lists token organization slugs in sorted order', async () => {
    nock(API)
      .get('/v0/organizations')
      .reply(200, {
        organizations: {
          'org-2': {
            id: 'org-2',
            name: 'Zeta',
            slug: 'zeta',
            plan: 'enterprise',
          },
          'org-0': {
            id: 'org-0',
            name: 'Alpha',
            slug: 'alpha',
            plan: 'enterprise',
          },
          'org-1': { id: 'org-1', name: 'Mu', slug: 'mu', plan: 'enterprise' },
        },
      })

    await expect(
      listTokenOrgSlugs('tok', 'https://api.socket.dev/v0/', 'socket-mcp-test'),
    ).resolves.toEqual(['alpha', 'mu', 'zeta'])
  })

  test('keeps the legacy route for a token with several organizations, and names them', async () => {
    orgLookup(['org-a', 'org-b'])
    const legacy = nock(API)
      .post('/v0/purl')
      .query({ ...DEFAULT_ORG_QUERY, actions: 'warn' })
      .reply(200, SCORED_EXPRESS, { 'content-type': 'application/x-ndjson' })

    const result = await handleDepscoreRequest(
      [{ depname: 'express', version: '4.18.2' }],
      { accessToken: 'tok', actions: ['warn'] },
    )
    expect(legacy.isDone()).toBe(true)
    expect(result.isError).toBeUndefined()
    expect(result.content[0]!.text).toContain(
      "Note: This token belongs to 2 organizations (org-a, org-b); pass org_slug to apply a specific organization's security policy.",
    )
  })

  test('names several organizations in sorted order regardless of API response order', async () => {
    orgLookup(['zeta', 'alpha', 'mu'])
    nock(API)
      .post('/v0/purl')
      .query(true)
      .reply(200, SCORED_EXPRESS, { 'content-type': 'application/x-ndjson' })

    const result = await handleDepscoreRequest(
      [{ depname: 'express', version: '4.18.2' }],
      { accessToken: 'tok' },
    )
    expect(result.content[0]!.text).toContain(
      'This token belongs to 3 organizations (alpha, mu, zeta)',
    )
  })

  test('names the organizations even when no package was found', async () => {
    orgLookup(['org-a', 'org-b'])
    nock(API)
      .post('/v0/purl')
      .query(true)
      .reply(200, '', { 'content-type': 'application/x-ndjson' })

    const result = await handleDepscoreRequest(
      [{ depname: 'express', version: '4.18.2' }],
      { accessToken: 'tok' },
    )
    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toContain('No packages were found.')
    expect(result.content[0]!.text).toContain(
      'This token belongs to 2 organizations (org-a, org-b)',
    )
  })

  test('rejects a label it cannot place in an organization, before any lookup of packages', async () => {
    orgLookup(['org-a', 'org-b'])
    const purl = nock(API).post(/purl/).query(true).reply(200, SCORED_EXPRESS)

    const result = await handleDepscoreRequest(
      [{ depname: 'express', version: '4.18.2' }],
      { accessToken: 'tok', label: 'production' },
    )
    expect(purl.isDone()).toBe(false)
    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toBe(
      'label needs org_slug: this token belongs to 2 organizations (org-a, org-b). Pass org_slug and retry.',
    )
    expect(classifyToolOutcome(result)).toBe('invalid')
  })

  test('reports an unknown organization or label from the org route', async () => {
    nock(API)
      .post('/v0/orgs/my-org/purl')
      .query(true)
      .reply(404, '{"error":{"message":"Label not found"}}')

    const result = await handleDepscoreRequest(
      [{ depname: 'express', version: '4.18.2' }],
      { accessToken: 'tok', orgSlug: 'my-org', label: 'nope' },
    )
    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toContain('[404]')
    expect(result.content[0]!.text).toContain('Label not found')
  })

  test("shows each alert's policy action and its source", async () => {
    nock(API)
      .post('/v0/orgs/my-org/purl')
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
              type: 'policyCheckWarnAlert',
              severity: 'critical',
              action: 'warn',
              actionSource: { type: 'org-default', candidates: [] },
            },
            {
              type: 'policyCheckErrorAlert',
              severity: 'low',
              action: 'error',
              actionSource: { type: 'alert-policy', candidates: [] },
            },
          ],
        }),
        { 'content-type': 'application/json' },
      )
    nock(API).post('/v0/alert-types').reply(500)

    const result = await handleDepscoreRequest(
      [{ depname: 'example', version: '1.0.0' }],
      { accessToken: 'tok', orgSlug: 'my-org' },
    )
    expect(result.content[0]!.text).toContain(
      'Reasons: Reason unavailable for policyCheckErrorAlert (low, action: error, actionSource: alert-policy) and Reason unavailable for policyCheckWarnAlert (critical, action: warn, actionSource: org-default)',
    )
  })
})

describe('depscore target URLs', () => {
  test('keeps the configured query flags on the org route', () => {
    expect(
      buildOrgPurlUrl(
        'http://127.0.0.1:9/v0/purl?alerts=false&compact=false',
        'my-org',
        { label: 'prod' },
      ),
    ).toBe(
      'http://127.0.0.1:9/v0/orgs/my-org/purl?alerts=false&compact=false&fixable=false&licenseattrib=false&licensedetails=false&labels=prod',
    )
  })

  test('uses the default flags for a bare API origin', () => {
    expect(buildOrgPurlUrl('http://127.0.0.1:9', 'my-org', {})).toBe(
      'http://127.0.0.1:9/v0/orgs/my-org/purl?alerts=true&compact=false&fixable=false&licenseattrib=false&licensedetails=false',
    )
  })

  test('adds only actions to the legacy route', () => {
    expect(
      buildLegacyPurlUrl('https://api.socket.dev/v0/purl?alerts=true', {
        label: 'ignored',
        actions: ['error'],
      }),
    ).toBe('https://api.socket.dev/v0/purl?alerts=true&actions=error')
  })

  test('posts a bare-origin legacy lookup to /v0/purl with its own query', () => {
    // Hosted MCP's proxy rewrites a POST to `/` and drops its query.
    expect(
      withPoll(
        buildLegacyPurlUrl('http://127.0.0.1:9', { actions: ['error'] }),
      ),
    ).toBe(
      'http://127.0.0.1:9/v0/purl?alerts=true&compact=false&fixable=false&licenseattrib=false&licensedetails=false&actions=error&poll=true&timeoutSec=20',
    )
  })

  test('asks for org_slug when the org lookup failed and a label is set', async () => {
    const target = await resolveDepscoreTarget({
      apiUrl: API,
      options: { label: 'prod' },
      listOrgSlugs: async () => undefined,
    })
    expect(target.kind).toBe('invalid')
  })

  test('caps the listed organizations', () => {
    const slugs = Array.from({ length: 12 }, (_, index) => `o${index}`)
    expect(formatOrgSlugs(slugs)).toBe(
      '12 organizations (o0, o1, o2, o3, o4, o5, o6, o7, o8, o9, and 2 more)',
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
    failOrgLookup()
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

  test('adds org_slug, label and actions as optional inputs', () => {
    const { properties, required } = defineDepscoreTool().inputSchema
    expect(required).toEqual(['packages'])
    expect(Object.keys(properties!)).toEqual(
      expect.arrayContaining(['org_slug', 'label', 'actions']),
    )
    const { validateInput } = defineDepscoreTool()
    expect(
      validateInput({
        packages: [{ depname: 'x' }],
        org_slug: 'my-org',
        label: 'production',
        actions: ['error', 'warn', 'monitor', 'ignore'],
      }).valid,
    ).toBe(true)
    expect(
      validateInput({ packages: [{ depname: 'x' }], actions: ['block'] }).valid,
    ).toBe(false)
    expect(
      validateInput({ packages: [{ depname: 'x' }], org_slug: '' }).valid,
    ).toBe(false)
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
    failOrgLookup()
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
    failOrgLookup('http://localhost:8866')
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
