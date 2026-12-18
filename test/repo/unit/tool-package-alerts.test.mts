import nock from 'nock'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'

import {
  DEFAULT_MAX_ALERTS,
  definePackageAlertsTool,
  handlePackageAlerts,
  MAX_MAX_ALERTS,
} from '../../../lib/tool-package-alerts.mts'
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

function parseOutput(result: { content: Array<{ text: string }> }) {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the tool's text block is JSON it serialized itself.
  return JSON.parse(result.content[0]!.text) as {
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
    expect(output.note).toContain('max_alerts')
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

  test.each([
    {
      status: 401,
      pattern: /authentication failed \[401\]/,
      cause: 'upstream_denied',
    },
    {
      status: 403,
      pattern: /denied access \[403\]/,
      cause: 'upstream_denied',
    },
    { status: 500, pattern: /\[500\]/, cause: 'upstream_5xx' },
  ])(
    'surfaces an upstream $status as a tool error',
    async ({ status, pattern, cause }) => {
      nock(API).post('/v0/purl').query(true).reply(status, 'upstream says no')

      const result = await handlePackageAlerts(
        { depname: 'fixture-pkg', version: '1.2.3' },
        OPTIONS,
      )

      expect(result.isError).toBe(true)
      expect(result.content[0]!.text).toMatch(pattern)
      expect(classifyToolFailure(result)).toMatchObject({ cause, status })
    },
  )

  test('reports a connection failure', async () => {
    nock(API).post('/v0/purl').query(true).replyWithError('socket hang up')

    const result = await handlePackageAlerts(
      { depname: 'fixture-pkg', version: '1.2.3' },
      OPTIONS,
    )

    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toBe('Error connecting to Socket API')
  })

  test('reports an unparseable body', async () => {
    nock(API)
      .post('/v0/purl')
      .query(true)
      .reply(200, '{not json', { 'content-type': 'application/json' })

    const result = await handlePackageAlerts(
      { depname: 'fixture-pkg', version: '1.2.3' },
      OPTIONS,
    )

    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toBe(
      'Error parsing response from Socket API',
    )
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

  test('passes on the reason from a purlError frame', async () => {
    nock(API)
      .post('/v0/purl')
      .query(true)
      .reply(
        200,
        JSON.stringify({
          _type: 'purlError',
          inputPurl: 'pkg:npm/fixture-pkg@1.2.3',
          error: 'Package version not found',
        }) + '\n',
        { 'content-type': 'application/x-ndjson' },
      )

    const result = await handlePackageAlerts(
      { depname: 'fixture-pkg', version: '1.2.3' },
      OPTIONS,
    )

    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toBe(
      'pkg:npm/fixture-pkg@1.2.3: Not found. Package version not found',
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
