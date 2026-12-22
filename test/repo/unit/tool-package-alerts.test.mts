import nock from 'nock'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'

import {
  DEFAULT_MAX_ALERTS,
  definePackageAlertsTool,
  handlePackageAlerts,
  MAX_MAX_ALERTS,
} from '../../../lib/tool-package-alerts.mts'
import type { ToolErrorResult, ToolOkResult } from '../../../lib/server.mts'
import { classifyToolFailure } from '../../../lib/tool-outcome.mts'

const API = 'https://api.socket.dev'
const OPTIONS = { accessToken: 'tok' }

// Longer than depscore's 240-character reason cut, so a test can prove this
// tool keeps the whole text.
const LONG_DESCRIPTION =
  'A long alert description. '.repeat(20) + 'This sentence ends the text.'

function vulnerabilityAlert(index: number, severity = 'high') {
  return {
    key: `alert-key-${index}`,
    type: 'criticalCVE',
    severity,
    category: 'vulnerability',
    file: `package/lib/file-${index}.js`,
    start: 10,
    end: 20,
    props: {
      cveId: `CVE-2026-${1000 + index}`,
      ghsaId: `GHSA-aaaa-bbbb-${String(index).padStart(4, '0')}`,
      title: 'Prototype pollution',
      description: LONG_DESCRIPTION,
    },
    action: 'error',
    actionSource: {
      type: 'org-policy',
      candidates: [
        {
          type: 'org-policy',
          action: 'error',
          actionPolicyIndex: 0,
          repoLabelId: '',
        },
      ],
    },
    fix: { type: 'upgrade', description: 'Upgrade to 4.17.21' },
    patch: { uuid: 'patch-uuid', tier: 'free' },
    reachability: { type: 'reachable' },
  }
}

function packageDocument(alerts: unknown[]) {
  return {
    type: 'npm',
    name: 'fixture-pkg',
    version: '1.2.3',
    inputPurl: 'pkg:npm/fixture-pkg@1.2.3',
    score: { overall: 0.4 },
    alerts,
  }
}

function mockPurl(body: unknown) {
  return nock(API)
    .post('/v0/purl', { components: [{ purl: 'pkg:npm/fixture-pkg@1.2.3' }] })
    .query({
      alerts: 'true',
      compact: 'false',
      fixable: 'false',
      licenseattrib: 'false',
      licensedetails: 'false',
    })
    .reply(200, JSON.stringify(body), { 'content-type': 'application/json' })
}

function mockAlertTypes(types: string[], status = 200) {
  return nock(API)
    .post('/v0/alert-types', types)
    .reply(
      status,
      status === 200
        ? types.map(type => ({
            type,
            title: `${type} title`,
            description: LONG_DESCRIPTION,
            suggestion: `Fix ${type} by upgrading.`,
            emoji: '!',
            nextStepTitle: `Review ${type}`,
            props: { cveId: 'CVE', ghsaId: 'GHSA' },
          }))
        : { error: { message: 'unavailable' } },
    )
}

function parseOutput(result: ToolOkResult | ToolErrorResult) {
  const block = result.content[0]!
  if (block.type !== 'text') {
    throw new Error(`Expected a text block, got ${block.type}`)
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the tool's text block is JSON it serialized itself.
  return JSON.parse(block.text) as {
    package: string
    report: string
    totalAlerts: number
    returnedAlerts: number
    omittedAlerts?: number
    note?: string
    alerts: Array<Record<string, unknown>>
    alertTypes: Record<string, Record<string, string>>
    alertTypeMetadataUnavailable?: string[]
  }
}

describe('package_alerts schema', () => {
  const spec = definePackageAlertsTool()

  test('requires depname and version and publishes the max_alerts default', () => {
    expect(spec.inputSchema['required']).toEqual(['depname', 'version'])
    const properties = spec.inputSchema['properties'] as Record<
      string,
      Record<string, unknown>
    >
    expect(properties['max_alerts']).toMatchObject({
      type: 'integer',
      minimum: 1,
      maximum: MAX_MAX_ALERTS,
      default: DEFAULT_MAX_ALERTS,
    })
  })

  test.each([0, -1, 1.5, MAX_MAX_ALERTS + 1, '10'])(
    'rejects max_alerts %s',
    maxAlerts => {
      expect(
        spec.validateInput({
          depname: 'fixture-pkg',
          version: '1.2.3',
          max_alerts: maxAlerts,
        }),
      ).toMatchObject({ valid: false })
    },
  )

  test('accepts max_alerts at its bounds', () => {
    for (const maxAlerts of [1, MAX_MAX_ALERTS]) {
      expect(
        spec.validateInput({
          depname: 'fixture-pkg',
          version: '1.2.3',
          max_alerts: maxAlerts,
        }),
      ).toEqual({ valid: true })
    }
  })
})

describe('handlePackageAlerts', () => {
  beforeEach(() => {
    nock.disableNetConnect()
  })

  afterEach(() => {
    nock.cleanAll()
    nock.enableNetConnect()
  })

  test('returns every alert field and the alert-type metadata, untruncated', async () => {
    // Twelve alerts: more than depscore's ten-alert summary.
    const alerts = Array.from({ length: 12 }, (_, i) => vulnerabilityAlert(i))
    const purl = mockPurl(packageDocument(alerts))
    const alertTypes = mockAlertTypes(['criticalCVE'])

    const result = await handlePackageAlerts(
      { depname: 'fixture-pkg', version: '^1.2.3' },
      OPTIONS,
    )

    expect(purl.isDone()).toBe(true)
    expect(alertTypes.isDone()).toBe(true)
    expect(result.isError).toBeUndefined()
    const output = parseOutput(result)
    expect(output.package).toBe('pkg:npm/fixture-pkg@1.2.3')
    expect(output.report).toContain('fixture-pkg')
    expect(output.totalAlerts).toBe(12)
    expect(output.returnedAlerts).toBe(12)
    expect(output.omittedAlerts).toBeUndefined()
    // Each alert comes back exactly as Socket sent it.
    expect(output.alerts).toEqual(alerts)
    expect(output.alerts[0]!['props']).toMatchObject({
      cveId: 'CVE-2026-1000',
      ghsaId: 'GHSA-aaaa-bbbb-0000',
      description: LONG_DESCRIPTION,
    })
    expect(output.alertTypes).toEqual({
      criticalCVE: {
        title: 'criticalCVE title',
        description: LONG_DESCRIPTION,
        suggestion: 'Fix criticalCVE by upgrading.',
        nextStepTitle: 'Review criticalCVE',
      },
    })
    expect(LONG_DESCRIPTION.length).toBeGreaterThan(240)
  })

  test('sorts most severe first and caps the count at max_alerts', async () => {
    const low = { key: 'k-low', type: 'unmaintained', severity: 'low' }
    const critical = { key: 'k-crit', type: 'malware', severity: 'critical' }
    const middle = { key: 'k-mid', type: 'usesEval', severity: 'middle' }
    mockPurl(packageDocument([low, critical, middle]))
    mockAlertTypes(['malware', 'usesEval'])

    const result = await handlePackageAlerts(
      { depname: 'fixture-pkg', version: '1.2.3', max_alerts: 2 },
      OPTIONS,
    )

    const output = parseOutput(result)
    expect(output.alerts).toEqual([critical, middle])
    expect(output.totalAlerts).toBe(3)
    expect(output.returnedAlerts).toBe(2)
    expect(output.omittedAlerts).toBe(1)
    expect(output.note).toBe(
      'Showing 2 of 3 alerts, most severe first. The limit is 1000 per request.',
    )
    // Only the returned alerts' types are described.
    expect(Object.keys(output.alertTypes)).toEqual(['malware', 'usesEval'])
  })

  test(`returns ${DEFAULT_MAX_ALERTS} alerts by default`, async () => {
    const alerts = Array.from({ length: DEFAULT_MAX_ALERTS + 10 }, (_, i) =>
      vulnerabilityAlert(i),
    )
    mockPurl(packageDocument(alerts))
    mockAlertTypes(['criticalCVE'])

    const output = parseOutput(
      await handlePackageAlerts(
        { depname: 'fixture-pkg', version: '1.2.3' },
        OPTIONS,
      ),
    )

    expect(output.returnedAlerts).toBe(DEFAULT_MAX_ALERTS)
    expect(output.omittedAlerts).toBe(10)
  })

  test('reports a package with no alerts', async () => {
    mockPurl(packageDocument([]))

    const output = parseOutput(
      await handlePackageAlerts(
        { depname: 'fixture-pkg', version: '1.2.3' },
        OPTIONS,
      ),
    )

    expect(output).toMatchObject({
      totalAlerts: 0,
      returnedAlerts: 0,
      alerts: [],
      alertTypes: {},
    })
  })

  test('still returns the alerts when alert-type metadata fails', async () => {
    // A type no other test fetches: alert-type metadata is cached per process.
    const alert = { ...vulnerabilityAlert(0), type: 'mildCVE' }
    mockPurl(packageDocument([alert]))
    mockAlertTypes(['mildCVE'], 400)

    const result = await handlePackageAlerts(
      { depname: 'fixture-pkg', version: '1.2.3' },
      OPTIONS,
    )

    expect(result.isError).toBeUndefined()
    const output = parseOutput(result)
    expect(output.alerts).toEqual([alert])
    expect(output.alertTypes).toEqual({})
    expect(output.alertTypeMetadataUnavailable).toEqual(['mildCVE'])
  })

  test('passes on the shared fetch error with its outcome marker', async () => {
    nock(API).post('/v0/purl').query(true).reply(403, 'upstream says no')

    const result = await handlePackageAlerts(
      { depname: 'fixture-pkg', version: '1.2.3' },
      OPTIONS,
    )

    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toMatch(/denied access \[403\]/)
    expect(classifyToolFailure(result)).toMatchObject({
      cause: 'upstream_denied',
      status: 403,
    })
  })

  describe('a version with several artifacts', () => {
    const shared = { key: 'shared', type: 'malware', severity: 'critical' }
    const wheel = (release: string, own: object) => ({
      type: 'pypi',
      name: 'fixture-pkg',
      version: '1.2.3',
      release,
      inputPurl: 'pkg:pypi/fixture-pkg@1.2.3',
      score: { overall: 0.5 },
      alerts: [shared, own],
    })
    const linuxOnly = { key: 'linux', type: 'usesEval', severity: 'high' }
    const macOnly = { key: 'mac', type: 'usesEval', severity: 'low' }

    beforeEach(() => {
      nock(API)
        .post('/v0/purl')
        .query(true)
        .reply(
          200,
          [
            wheel(
              'fixture_pkg-1.2.3-py3-none-manylinux_2_17_x86_64.whl',
              linuxOnly,
            ),
            wheel('fixture_pkg-1.2.3-py3-none-macosx_11_0_arm64.whl', macOnly),
          ]
            .map(line => JSON.stringify(line))
            .join('\n'),
          { 'content-type': 'application/x-ndjson' },
        )
    })

    test('merges every artifact’s alerts, each distinct alert once', async () => {
      const result = await handlePackageAlerts(
        { ecosystem: 'pypi', depname: 'fixture-pkg', version: '1.2.3' },
        OPTIONS,
      )

      expect(result.content).toHaveLength(1)
      const output = parseOutput(result)
      expect(output.alerts).toEqual([shared, linuxOnly, macOnly])
      expect(output).toMatchObject({ totalAlerts: 3, artifacts: 2 })
    })

    test('keeps to the matching artifact when given a platform', async () => {
      const output = parseOutput(
        await handlePackageAlerts(
          {
            ecosystem: 'pypi',
            depname: 'fixture-pkg',
            version: '1.2.3',
            platform: 'darwin-arm64',
          },
          OPTIONS,
        ),
      )

      expect(output.alerts).toEqual([shared, macOnly])
      expect(output).not.toHaveProperty('artifacts')
    })
  })

  test('looks up an exact npm 1.0.0, not the latest version', async () => {
    const upstream = nock(API)
      .post('/v0/purl', { components: [{ purl: 'pkg:npm/fixture-pkg@1.0.0' }] })
      .query(true)
      .reply(
        200,
        JSON.stringify({
          type: 'npm',
          name: 'fixture-pkg',
          version: '1.0.0',
          inputPurl: 'pkg:npm/fixture-pkg@1.0.0',
          score: { overall: 0.9 },
          alerts: [],
        }),
        { 'content-type': 'application/json' },
      )

    const output = parseOutput(
      await handlePackageAlerts(
        { depname: 'fixture-pkg', version: '1.0.0' },
        OPTIONS,
      ),
    )

    expect(upstream.isDone()).toBe(true)
    expect(output.package).toBe('pkg:npm/fixture-pkg@1.0.0')
  })

  test('says when Socket has not finished scanning the version', async () => {
    const unscored = JSON.stringify({
      type: 'npm',
      name: 'fixture-pkg',
      version: '1.2.3',
      inputPurl: 'pkg:npm/fixture-pkg@1.2.3',
      score: {},
      alerts: [],
    })
    nock(API)
      .post('/v0/purl')
      .query(query => query['poll'] !== 'true')
      .reply(200, unscored, { 'content-type': 'application/json' })
    const poll = nock(API)
      .post('/v0/purl')
      .query(query => query['poll'] === 'true')
      .reply(200, unscored, { 'content-type': 'application/x-ndjson' })

    const result = await handlePackageAlerts(
      { depname: 'fixture-pkg', version: '1.2.3' },
      OPTIONS,
    )

    expect(poll.isDone()).toBe(true)
    expect(result.isError).toBeUndefined()
    expect(parseOutput(result)).toMatchObject({ scanPending: true })
  })

  test('keeps the pending note while any wheel of the release is unscored', async () => {
    // No inputPurl, so the shared poll leaves both wheels in place.
    const wheel = (release: string, score: object) => ({
      type: 'pypi',
      name: 'fixture-pkg',
      version: '1.2.3',
      release,
      score,
      alerts: [],
    })
    nock(API)
      .post('/v0/purl')
      .query(true)
      .reply(
        200,
        [
          wheel('fixture_pkg-1.2.3-py3-none-manylinux_2_17_x86_64.whl', {
            overall: 0.9,
          }),
          wheel('fixture_pkg-1.2.3-py3-none-macosx_11_0_arm64.whl', {}),
        ]
          .map(line => JSON.stringify(line))
          .join('\n'),
        { 'content-type': 'application/x-ndjson' },
      )

    const output = parseOutput(
      await handlePackageAlerts(
        { ecosystem: 'pypi', depname: 'fixture-pkg', version: '1.2.3' },
        OPTIONS,
      ),
    )

    expect(output).toMatchObject({ artifacts: 2, scanPending: true })
  })

  test('says when response lines could not be parsed', async () => {
    nock(API)
      .post('/v0/purl')
      .query(true)
      .reply(200, JSON.stringify(packageDocument([])) + '\n{not json\n', {
        'content-type': 'application/x-ndjson',
      })

    const output = parseOutput(
      await handlePackageAlerts(
        { depname: 'fixture-pkg', version: '1.2.3' },
        OPTIONS,
      ),
    )

    expect(output).toMatchObject({ malformedLines: 1 })
  })

  test('reports a package Socket does not know', async () => {
    mockPurl({
      type: 'npm',
      name: 'fixture-pkg',
      version: '1.2.3',
      inputPurl: 'pkg:npm/fixture-pkg@1.2.3',
      alerts: [{ key: 'nf', type: 'notFound', severity: 'low' }],
    })

    const result = await handlePackageAlerts(
      { depname: 'fixture-pkg', version: '1.2.3' },
      OPTIONS,
    )

    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toBe(
      'pkg:npm/fixture-pkg@1.2.3: Not found.',
    )
  })

  test('ignores documents for a different package', async () => {
    mockPurl({
      type: 'npm',
      name: 'other-pkg',
      version: '9.9.9',
      score: { overall: 0.9 },
      alerts: [{ key: 'x', type: 'malware', severity: 'critical' }],
    })

    const result = await handlePackageAlerts(
      { depname: 'fixture-pkg', version: '1.2.3' },
      OPTIONS,
    )

    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toContain('Not found')
  })

  test('rejects an invalid package identifier before calling Socket', async () => {
    const result = await handlePackageAlerts(
      { ecosystem: 'maven', depname: 'artifact', version: '1.0.0' },
      OPTIONS,
    )

    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toContain('artifact')
    expect(result.content[0]!.text).toContain('namespace')
  })

  test('the registered handler forwards the caller token and arguments', async () => {
    const purl = nock(API, {
      reqheaders: { authorization: 'Bearer caller-token' },
    })
      .post('/v0/purl', {
        components: [{ purl: 'pkg:pypi/fixture-pkg@1.2.3' }],
      })
      .query(true)
      .reply(
        200,
        JSON.stringify({
          type: 'pypi',
          name: 'fixture-pkg',
          version: '1.2.3',
          score: { overall: 0.9 },
          alerts: [],
        }),
        { 'content-type': 'application/json' },
      )

    const result = await definePackageAlertsTool().handler(
      { ecosystem: 'pypi', depname: 'fixture-pkg', version: '1.2.3' },
      { accessToken: 'caller-token', userAgent: undefined },
    )

    expect(purl.isDone()).toBe(true)
    expect(parseOutput(result)).toMatchObject({
      package: 'pkg:pypi/fixture-pkg@1.2.3',
    })
  })
})
