import { Type } from '@sinclair/typebox'

import { PackageURL, PurlError } from '@socketregistry/packageurl-js'
import { joinAnd } from '@socketsecurity/lib-stable/arrays/join'
import { getSocketDebug } from '@socketsecurity/lib/env/socket'
import { envAsBoolean } from '@socketsecurity/lib-stable/env/boolean'
import { isObject } from '@socketsecurity/lib-stable/objects/predicates'
// The batch POST /v0/purl calls below stay on the raw client: SDK 4.5.0's
// batchPackageFetch posts to purl-api.socket.dev/batch, which drops the
// `poll` and `timeoutSec` the retry needs (SURF-2462).
import { httpRequest } from '@socketsecurity/lib/http-request/request'

import { deduplicateArtifacts } from './artifacts.mts'
import {
  DEPSCORE_ALERT_ACTIONS,
  formatOrgSlugs,
  listTokenOrgSlugs,
  resolveDepscoreTarget,
  withPoll,
} from './depscore-target.mts'
import type {
  DepscoreAlertAction,
  DepscoreTarget,
  DepscoreTargetOptions,
} from './depscore-target.mts'
import { getSocketApiUrl } from './env.mts'
import { buildSocketHeaders } from './http.mts'
import { logger } from './logger.mts'
import { packageFromPurl, packageResourceLink } from './package-resources.mts'
import type { ResourceLinkBlock } from './package-resources.mts'
import { buildPurl } from './purl.mts'
import {
  markToolOutcome,
  markUpstreamHttpOutcome,
  UpstreamHttpError,
} from './tool-outcome.mts'
import { errorResult } from './server.mts'
import type { ToolErrorResult, ToolOkResult } from './server.mts'
import { createToolSdk } from './socket-sdk.mts'
import { buildSocketReportUrl } from './socket-url.mts'
import { defineToolSchema } from './tool-validation.mts'
import type { ValidatedToolSpec } from './tool-types.mts'
import { resolveMcpUserAgent } from './user-agent.mts'

export interface DepscorePackageInput {
  ecosystem?: string | undefined
  depname: string
  version?: string | undefined
  // Internal: keep `version` as written (a resource URI names it on purpose).
  // The tool schema forbids extra keys, so a tool call never sets it.
  exactVersion?: boolean | undefined
}

export interface DepscoreAlertTypeMetadata {
  description: string
  nextStepTitle: string
  propLabels: ReadonlyMap<string, string>
  suggestion: string
  title: string
}

export interface DepscoreRequestOptions {
  // The caller's token, resolved by `tools/call`. depscore has no anonymous
  // path: it never falls back to the deployment's shared token.
  accessToken: string
  platform?: string | undefined
  userAgent?: string | undefined
  // Scores under this organization's security policy on the org-scoped
  // endpoint. Left out, depscore uses the token's only organization, or the
  // legacy /v0/purl route when it has several.
  orgSlug?: string | undefined
  // A repository label slug whose security policy applies (org route only).
  label?: string | undefined
  // Only return alerts whose policy action is one of these.
  actions?: readonly DepscoreAlertAction[] | undefined
  // Drop documents that answer no request. A resource read names one exact
  // version, so a document for any other version must not stand in for it.
  matchedOnly?: boolean | undefined
}

// Default Socket API URL. SOCKET_DEBUG=true points at localhost for local
// stack development; the default targets production. Both env vars resolved
// via shared helpers. Alert summaries list returned types and severities
// without including the full alert payload in the tool response.
const DEFAULT_SOCKET_API_URL = envAsBoolean(getSocketDebug())
  ? 'http://localhost:8866/v0/purl?alerts=true&compact=false&fixable=false&licenseattrib=false&licensedetails=false'
  : 'https://api.socket.dev/v0/purl?alerts=true&compact=false&fixable=false&licenseattrib=false&licensedetails=false'

const SOCKET_API_URL = getSocketApiUrl() || DEFAULT_SOCKET_API_URL
// `/v0/purl` with alerts on, at SOCKET_API_URL's origin. The path is explicit
// because a proxy set up for depscore may answer `/` with its own query:
// hosted MCP's compat proxy turns alerts off there.
export const SOCKET_PURL_ALERTS_URL = new URL(
  '/v0/purl?alerts=true&compact=false&fixable=false&licenseattrib=false&licensedetails=false',
  SOCKET_API_URL,
).toString()
// The SDK's base URL: the API origin plus the `/v0/` segment.
const SOCKET_SDK_BASE_URL = new URL('/v0/', SOCKET_API_URL).toString()
// The API origin the SDK calls go to; the SDK helper adds `/v0/`.
const SOCKET_API_ORIGIN = new URL(SOCKET_API_URL).origin
const MAX_ALERTS = 10
const MAX_ALERT_REASON_CHARS = 240
const MAX_ALERT_PROP_DETAILS = 2
const MAX_ALERT_PROP_VALUE_CHARS = 120
const ALERT_TYPE_METADATA_CACHE_TTL_MS = 60 * 60 * 1000
// Policy actions, most blocking first.
const ALERT_ACTION_RANK = new Map<string, number>([
  ['error', 0],
  ['warn', 1],
  ['monitor', 2],
  ['ignore', 3],
])
export const ALERT_SEVERITY_RANK: ReadonlyMap<string, number> = new Map<
  string,
  number
>([
  ['critical', 0],
  ['high', 1],
  ['middle', 2],
  ['low', 3],
])
const ALERT_TYPE_METADATA_CACHE = new Map<
  string,
  { metadata: DepscoreAlertTypeMetadata; expiresAt: number }
>()

// Single shared JSON Schema (via TypeBox) reused by both stdio and HTTP
// modes. TypeBox `Type.Object` returns native JSON Schema — the SDK ships
// it verbatim to clients as `Tool.inputSchema`.
const depscoreSchema = defineToolSchema(
  Type.Object(
    {
      packages: Type.Array(
        Type.Object(
          {
            ecosystem: Type.Optional(
              Type.String({
                description:
                  'Package ecosystem (PURL type): npm (JS/TS), pypi (Python), golang (Go), maven (Java/Scala/Kotlin), gem (Ruby), nuget (.NET), cargo (Rust), composer (PHP; "packagist" also accepted). See https://docs.socket.dev/docs/language-support',
                default: 'npm',
              }),
            ),
            depname: Type.String({ description: 'The name of the dependency' }),
            version: Type.Optional(
              Type.String({
                description:
                  "The version of the dependency, use 'unknown' if not known",
                default: 'unknown',
              }),
            ),
          },
          { additionalProperties: false },
        ),
        { description: 'Array of packages to check' },
      ),
      platform: Type.Optional(
        Type.String({
          description:
            "Optional OS-architecture hint (e.g., 'linux-x64', 'darwin-arm64', 'win32-x64'). Used to select the most relevant artifact when a package has platform-specific builds.",
        }),
      ),
      org_slug: Type.Optional(
        Type.String({
          minLength: 1,
          description:
            "Organization slug (use the `organizations` tool to discover it). Scores packages under that organization's security policy. When omitted, the token's only organization is used; with several, pass org_slug to choose one.",
        }),
      ),
      label: Type.Optional(
        Type.String({
          minLength: 1,
          description:
            "Repository label slug whose security policy to apply, e.g. 'production'. Only one label is supported. Needs an organization: pass org_slug unless the token has a single organization.",
        }),
      ),
      actions: Type.Optional(
        Type.Array(
          Type.Union(
            DEPSCORE_ALERT_ACTIONS.map(action => Type.Literal(action)),
          ),
          {
            description:
              "Only return alerts whose security policy action is one of these, e.g. ['error', 'warn'] for alerts that block or warn.",
          },
        ),
      ),
    },
    { additionalProperties: false },
  ),
)

// Convert the depscore input list into PURLs ready for the components payload,
// stripping semver range prefixes from versions.
export function buildPackageComponents(
  packages: DepscorePackageInput[],
): Array<{ purl: string }> | ToolErrorResult {
  const components: Array<{ purl: string }> = []
  for (const pkg of packages) {
    // Strip ^ and ~ range prefixes — depscore is a single-version lookup.
    const cleanedVersion = (pkg.version ?? 'unknown').replace(/[\^~]/g, '')
    const ecosystem = pkg.ecosystem ?? 'npm'
    let purl: string
    try {
      purl = buildPurl(
        ecosystem,
        pkg.depname,
        cleanedVersion,
        undefined,
        pkg.exactVersion ? { exactVersion: true } : undefined,
      )
    } catch (error) {
      if (!(error instanceof PurlError || error instanceof URIError)) {
        throw error
      }
      const reason =
        error instanceof PurlError
          ? error.message
          : 'Invalid Unicode or percent encoding in the package identifier.'
      const name = JSON.stringify(pkg.depname.slice(0, 120))
      return markToolOutcome(
        errorResult(
          `Invalid package ${name} at packages[${components.length}]. ${reason}`,
        ),
        'invalid',
      )
    }
    if (
      cleanedVersion !== '1.0.0' &&
      cleanedVersion !== 'unknown' &&
      cleanedVersion
    ) {
      logger.info({ tool: 'depscore' }, 'using explicit package version')
    }
    const component = { __proto__: null, purl }
    components.push(component)
  }
  return components
}

export function defineDepscoreTool(): ValidatedToolSpec {
  return {
    name: 'depscore',
    title: 'Dependency Score Tool',
    description:
      "Look up Socket scores when evaluating or adding dependencies. Returns available 0-100 supply chain, quality, maintenance, vulnerability, and license scores, plus report links and human-readable alert reasons. Lower scores mean higher risk. Use exact versions; ^ and ~ are stripped. Use 'unknown' to let Socket resolve a version, which may differ from the installed one. Missing scores are not a safety verdict. Each alert shows the organization's security policy action (error, warn, monitor, ignore) and where it came from; pass org_slug and label to check a specific organization's or repository label's policy.",
    ...depscoreSchema,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: true,
    },
    handler(args, extra) {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- MCP SDK hands tool args over as an untyped record; the tool's inputSchema constrains the shape and the handler validates fields at runtime.
      const packages = args['packages'] as DepscorePackageInput[]
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- MCP SDK hands tool args over as an untyped record; the tool's inputSchema constrains the shape and the handler validates fields at runtime.
      const platform = args['platform'] as string | undefined
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- MCP SDK hands tool args over as an untyped record; the tool's inputSchema constrains the shape and the handler validates fields at runtime.
      const orgSlug = args['org_slug'] as string | undefined
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- MCP SDK hands tool args over as an untyped record; the tool's inputSchema constrains the shape and the handler validates fields at runtime.
      const label = args['label'] as string | undefined
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- MCP SDK hands tool args over as an untyped record; the tool's inputSchema constrains the shape and the handler validates fields at runtime.
      const actions = args['actions'] as DepscoreAlertAction[] | undefined
      return handleDepscoreRequest(packages, {
        platform,
        accessToken: extra.accessToken,
        userAgent: extra.userAgent,
        orgSlug,
        label,
        actions,
      })
    },
  }
}

// Render `Object.entries(score)` into a human-readable "k1: v1, k2: v2"
// summary. Sub-1 floats render as percentages (0–100); values >1 render raw so
// non-percentage metrics aren't distorted.
export function formatScoreEntries(score: Record<string, unknown>): string {
  return Object.entries(score)
    .filter(([key]) => key !== 'overall' && key !== 'uuid')
    .map(([key, value]) => {
      const numValue = Number(value)
      if (!Number.isFinite(numValue)) {
        // A non-numeric score field would render the literal "NaN";
        // pass the raw value through instead (JSON-encoded when non-string
        // so objects can't collapse to "[object Object]").
        return `${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`
      }
      const displayValue = numValue <= 1 ? Math.round(numValue * 100) : numValue
      return `${key}: ${displayValue}`
    })
    .join(', ')
}

// Keep alert output bounded; the full payload can include file and props data.
export function formatAlerts(
  alerts: unknown,
  alertMetadata?: ReadonlyMap<string, DepscoreAlertTypeMetadata>,
): string {
  if (!Array.isArray(alerts)) {
    return ''
  }

  const summariesByType = new Map<
    string,
    { label: string; actionRank: number; severityRank: number }
  >()
  for (let i = 0, { length } = alerts; i < length; i += 1) {
    const alert: unknown = alerts[i]
    if (!isObject(alert)) {
      continue
    }
    const type: unknown = Reflect.get(alert, 'type')
    const severity: unknown = Reflect.get(alert, 'severity')
    if (typeof type !== 'string') {
      continue
    }
    const cleanType = type
      .replace(/[\r\n\t]+/g, ' ')
      .trim()
      .slice(0, 100)
    if (!cleanType) {
      continue
    }

    const typeMetadata = alertMetadata?.get(cleanType)
    const reason = (
      typeMetadata?.description ||
      'Reason unavailable for ' + (typeMetadata?.title || cleanType)
    )
      .replace(/[\r\n\t]+/g, ' ')
      .trim()
      .slice(0, MAX_ALERT_REASON_CHARS)
    const details: string[] = []
    const props: unknown = Reflect.get(alert, 'props')
    if (isObject(props)) {
      const propNames = Object.keys(props)
      for (let i = 0, { length } = propNames; i < length; i += 1) {
        const propName = propNames[i]!
        if (propName.toLowerCase() === 'id') {
          continue
        }
        const propValue: unknown = Reflect.get(props, propName)
        if (
          typeof propValue !== 'string' &&
          typeof propValue !== 'number' &&
          typeof propValue !== 'boolean'
        ) {
          continue
        }
        const cleanValue = String(propValue)
          .replace(/[\r\n\t]+/g, ' ')
          .trim()
          .slice(0, MAX_ALERT_PROP_VALUE_CHARS)
        if (!cleanValue) {
          continue
        }
        const propLabel =
          typeMetadata?.propLabels.get(propName) ||
          propName.replace(/[A-Z]/g, letter => ' ' + letter.toLowerCase())
        details.push(propLabel + ': ' + cleanValue)
        if (details.length >= MAX_ALERT_PROP_DETAILS) {
          break
        }
      }
    }

    const reasonWithDetails = details.length
      ? reason + ' Details: ' + joinAnd(details)
      : reason
    const cleanSeverity = cleanAlertField(severity)
    const severityRank =
      ALERT_SEVERITY_RANK.get(cleanSeverity.toLowerCase()) ??
      Number.MAX_SAFE_INTEGER
    // The organization's policy verdict for this alert, and which source
    // (e.g. an alert policy rule or the org default) decided it.
    const action = cleanAlertField(Reflect.get(alert, 'action'))
    const actionSource: unknown = Reflect.get(alert, 'actionSource')
    const actionSourceType = isObject(actionSource)
      ? cleanAlertField(Reflect.get(actionSource, 'type'))
      : ''
    const actionRank =
      ALERT_ACTION_RANK.get(action.toLowerCase()) ?? Number.MAX_SAFE_INTEGER
    const annotations = [
      cleanSeverity,
      action ? 'action: ' + action : '',
      actionSourceType ? 'actionSource: ' + actionSourceType : '',
    ].filter(Boolean)
    // Alerts of one type that the policy decided differently stay separate.
    const summaryKey = cleanType + '\0' + action + '\0' + actionSourceType
    const previous = summariesByType.get(summaryKey)
    if (!previous || severityRank < previous.severityRank) {
      summariesByType.set(summaryKey, {
        label: annotations.length
          ? reasonWithDetails + ' (' + annotations.join(', ') + ')'
          : reasonWithDetails,
        actionRank,
        severityRank,
      })
    }
  }

  // Blocking policy actions first, so the alerts that decide an install
  // survive the MAX_ALERTS cut; then by severity.
  const parts = [...summariesByType.values()]
    .sort(
      (left, right) =>
        left.actionRank - right.actionRank ||
        left.severityRank - right.severityRank,
    )
    .map(summary => summary.label)
  const shown = parts.slice(0, MAX_ALERTS)
  if (shown.length === 0) {
    return ''
  }
  const overflow = parts.length - shown.length
  return joinAnd(overflow > 0 ? shown.concat(overflow + ' more') : shown)
}

function cleanAlertField(value: unknown): string {
  return typeof value === 'string'
    ? value
        .replace(/[\r\n\t]+/g, ' ')
        .trim()
        .slice(0, 40)
    : ''
}

// Compose a "pkg:.../...@..." string + per-key score summary used by the
// depscore output. `score.overall` being defined gates whether we have real
// scores to render. The alert summary can help explain score deductions.
export function formatScoreLine(
  jsonData: Record<string, unknown>,
  alertMetadata?: ReadonlyMap<string, DepscoreAlertTypeMetadata>,
): string {
  // The API returns these purl parts as strings; anything else falls back so
  // the template can't stringify an object into "[object Object]".
  const nsRaw = jsonData['namespace']
  const ns = typeof nsRaw === 'string' && nsRaw ? `${nsRaw}/` : ''
  const typeRaw = jsonData['type']
  const type = typeof typeRaw === 'string' && typeRaw ? typeRaw : 'unknown'
  const nameRaw = jsonData['name']
  const name = typeof nameRaw === 'string' && nameRaw ? nameRaw : 'unknown'
  const versionRaw = jsonData['version']
  const version =
    typeof versionRaw === 'string' && versionRaw ? versionRaw : 'unknown'
  const purl = `pkg:${type}/${ns}${name}@${version}`
  const alertsSummary = formatAlerts(jsonData['alerts'], alertMetadata)
  const alertsLine = alertsSummary ? `\n  Reasons: ${alertsSummary}` : ''
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- JSON.parse returns any; the asserted record type is the loosest object view and every field read is type-guarded at use.
  const score = jsonData['score'] as Record<string, unknown> | undefined
  if (score && score['overall'] !== undefined) {
    const reportUrl = buildSocketReportUrl(jsonData)
    return `${purl}: ${formatScoreEntries(score)}\n  Report: ${reportUrl}${alertsLine}`
  }
  return `${purl}: No score found${alertsLine}`
}

export async function handleDepscore(
  packages: DepscorePackageInput[],
  platform: string | undefined,
  accessToken: string,
): Promise<ToolOkResult | ToolErrorResult> {
  return handleDepscoreRequest(packages, { platform, accessToken })
}

export async function handleDepscoreRequest(
  packages: DepscorePackageInput[],
  config: DepscoreRequestOptions,
): Promise<ToolOkResult | ToolErrorResult> {
  config = { __proto__: null, ...config } as DepscoreRequestOptions
  const {
    accessToken,
    matchedOnly,
    platform,
    userAgent,
    orgSlug,
    label,
    actions,
  } = config
  logger.info(
    { tool: 'depscore', packageCount: Math.min(packages.length, 10_000) },
    'request received',
  )
  const components = buildPackageComponents(packages)
  if (!Array.isArray(components)) {
    return components
  }

  const fetched = await fetchDepscoreBody(components, {
    accessToken,
    userAgent,
    target: { orgSlug, label, actions },
  })
  if ('isError' in fetched) {
    return fetched
  }
  const { parsed, target } = fetched

  try {
    const alertTypes = collectDepscoreAlertTypes(parsed.documents)
    const alertMetadata = await fetchDepscoreAlertTypeMetadata(
      alertTypes,
      accessToken,
      userAgent,
    )
    const requests = components.map((component, index) => ({
      index,
      purl: component.purl,
    }))
    const outcome = formatDepscoreOutcomes(
      requests,
      parsed,
      platform,
      alertMetadata,
      !matchedOnly,
    )
    const malformedNote = parsed.malformed
      ? `\nNote: ${parsed.malformed} response line(s) could not be parsed, so a request listed as not found may have been dropped.`
      : ''
    const orgNote =
      target.kind === 'legacy' && target.orgSlugs.length > 1
        ? `\nNote: This token belongs to ${formatOrgSlugs(target.orgSlugs)}; pass org_slug to apply a specific organization's security policy.`
        : ''

    if (outcome.missing === requests.length && !outcome.unmatched) {
      // Nothing came back for any request. That is the caller's outcome (a
      // package or version Socket does not know), not a server failure.
      logger.info({ tool: 'depscore' }, 'no packages found')
      return errorResult(
        ['No packages were found.', ...outcome.lines].join('\n') +
          malformedNote +
          orgNote,
      )
    }

    const missingNote = outcome.missing
      ? `\nNot found: ${outcome.missing} of ${requests.length} requested packages.`
      : ''
    return {
      content: [
        {
          type: 'text',
          text: `Dependency scores:\n${outcome.lines.join('\n')}${missingNote}${malformedNote}${orgNote}`,
        },
        ...outcome.links,
      ],
    }
  } catch (e) {
    logger.error({ tool: 'depscore' }, 'response parse failed')
    return markUpstreamHttpOutcome(
      errorResult('Error parsing response from Socket API'),
      e,
    )
  }
}

export interface DepscoreFetchOptions {
  accessToken: string
  userAgent?: string | undefined
  // The tool name for logs and upstream error labels.
  tool?: string | undefined
  // Which endpoint and policy to use; left out, the token's only
  // organization, or the legacy /v0/purl route when it has several.
  target?: DepscoreTargetOptions | undefined
}

export interface DepscoreFetchResult {
  parsed: DepscoreParsedBody
  target: Exclude<DepscoreTarget, { kind: 'invalid' }>
}

/**
 * Resolve the purl endpoint, POST the components with full alerts, wait once
 * for packages Socket has not scored yet, and split the body into package
 * documents and control frames. Shared by `depscore` and `package_alerts`.
 * Returns a tool error result for an invalid target, a failed request or an
 * unparseable body.
 */
export async function fetchDepscoreBody(
  components: ReadonlyArray<{ purl: string }>,
  options: DepscoreFetchOptions,
): Promise<DepscoreFetchResult | ToolErrorResult> {
  const { accessToken, userAgent } = options
  const tool = options.tool ?? 'depscore'
  const target = await resolveDepscoreTarget({
    apiUrl: SOCKET_API_URL,
    options: options.target ?? {},
    listOrgSlugs: () =>
      listTokenOrgSlugs(
        accessToken,
        SOCKET_SDK_BASE_URL,
        resolveMcpUserAgent(userAgent),
      ),
  })
  if (target.kind === 'invalid') {
    return markToolOutcome(errorResult(target.message), 'invalid')
  }
  logger.info({ tool, route: target.kind }, 'resolved endpoint')

  const batch = await requestPurlBatch(components, {
    accessToken,
    tool,
    url: target.url,
    userAgent,
  })
  if (!batch.ok) {
    return batch.error
  }
  const responseText = batch.text

  try {
    const responseIsNdjson = batch.isNdjson
    const bodyText = await pollUnscored(
      withPoll(target.url),
      responseText,
      responseIsNdjson,
      accessToken,
      userAgent,
    )
    // A body the poll changed holds one artifact per line, whatever the
    // first response's format.
    const isNdjson = responseIsNdjson || bodyText !== responseText
    const parsed = parseDepscoreBody(bodyText, isNdjson)
    if (!parsed.documents.length && parsed.malformed) {
      return markUpstreamHttpOutcome(
        errorResult('No valid JSON objects found in NDJSON response'),
        new Error(`${tool} response had no parseable documents`),
      )
    }
    return { parsed, target }
  } catch (e) {
    logger.error({ tool }, 'response parse failed')
    return markUpstreamHttpOutcome(
      errorResult('Error parsing response from Socket API'),
      e,
    )
  }
}

export type PurlBatchResponse =
  | {
      ok: true
      // The raw response body: NDJSON, or a single JSON document.
      text: string
      isNdjson: boolean
    }
  | { ok: false; error: ToolErrorResult }

// One `POST /v0/purl` call for the given components, with the 401, 403 and
// other non-200 answers turned into tool errors named after `tool`. Shared by
// depscore and package_compare.
export async function requestPurlBatch(
  components: ReadonlyArray<{ purl: string }>,
  options: {
    accessToken: string
    tool: string
    // Defaults to depscore's configured endpoint.
    url?: string | undefined
    userAgent?: string | undefined
  },
): Promise<PurlBatchResponse> {
  const { accessToken, tool, url = SOCKET_API_URL, userAgent } = options
  let response
  try {
    response = await httpRequest(url, {
      method: 'POST',
      headers: buildSocketHeaders(accessToken, userAgent),
      body: JSON.stringify({ components }),
    })
  } catch (e) {
    logger.error({ tool }, 'upstream request failed')
    return failedBatch(errorResult('Error connecting to Socket API'), e)
  }

  const responseText = response.text()

  if (response.status === 401) {
    const errorMsg = `Socket authentication failed [401]. Re-authenticate and retry. ${responseText}`
    logger.error({ tool, status: 401 }, 'upstream request denied')
    return failedBatch(
      errorResult(errorMsg),
      new UpstreamHttpError(401, `${tool} endpoint 401`),
    )
  }

  if (response.status === 403) {
    const errorMsg = `Socket denied access [403]. Re-authenticate with the correct organization or repository permissions and retry. ${responseText}`
    logger.error({ tool, status: 403 }, 'upstream request denied')
    return failedBatch(
      errorResult(errorMsg),
      new UpstreamHttpError(403, `${tool} endpoint 403`),
    )
  }

  if (response.status !== 200) {
    const errorMsg = `Error processing packages: [${response.status}] ${responseText}`
    logger.error({ tool, status: response.status }, 'upstream request failed')
    return failedBatch(
      errorResult(errorMsg),
      new UpstreamHttpError(
        response.status,
        `${tool} endpoint ${response.status}`,
      ),
    )
  }

  const contentType = response.headers['content-type'] || ''
  return {
    ok: true,
    text: responseText,
    isNdjson: contentType.includes('x-ndjson'),
  }
}

function failedBatch(
  result: ToolErrorResult,
  cause: unknown,
): PurlBatchResponse {
  return { ok: false, error: markUpstreamHttpOutcome(result, cause) }
}

function hasOverallScore(doc: unknown): boolean {
  const score: unknown = isObject(doc) ? Reflect.get(doc, 'score') : undefined
  return isObject(score) && Reflect.get(score, 'overall') !== undefined
}

function parseArtifact(line: string): object | undefined {
  let doc: unknown
  try {
    doc = JSON.parse(line)
  } catch {
    return undefined
  }
  return isObject(doc) && !Reflect.get(doc, '_type') ? doc : undefined
}

function inputPurlOf(doc: object | undefined): string | undefined {
  const inputPurl: unknown = doc ? Reflect.get(doc, 'inputPurl') : undefined
  return typeof inputPurl === 'string' ? inputPurl : undefined
}

// Wait for the packages the first lookup left unscored. Only those are
// polled: poll=true answers pendingScan for many already-scored packages
// while Socket re-analyzes them. Within a package a scored artifact always
// replaces its unscored siblings, so deduplication never picks one of them.
async function pollUnscored(
  pollUrl: string,
  responseText: string,
  isNdjson: boolean,
  accessToken: string,
  userAgent: string | undefined,
): Promise<string> {
  const lines = isNdjson ? responseText.split(/\r?\n/) : [responseText]
  const unscored = new Set<string>()
  const scored = new Map<string, string[]>()
  for (let i = 0, { length } = lines; i < length; i += 1) {
    const doc = parseArtifact(lines[i]!)
    const inputPurl = inputPurlOf(doc)
    if (inputPurl !== undefined) {
      if (hasOverallScore(doc)) {
        scored.set(inputPurl, [])
      } else {
        unscored.add(inputPurl)
      }
    }
  }
  if (!unscored.size) {
    return responseText
  }
  const toPoll = new Set([...unscored].filter(purl => !scored.has(purl)))

  if (toPoll.size) {
    try {
      const response = await httpRequest(pollUrl, {
        method: 'POST',
        headers: buildSocketHeaders(accessToken, userAgent),
        body: JSON.stringify({
          components: [...toPoll].map(purl => ({ purl })),
        }),
      })
      if (response.status === 200) {
        const polled = response.text().split(/\r?\n/)
        for (let i = 0, { length } = polled; i < length; i += 1) {
          const doc = parseArtifact(polled[i]!)
          const inputPurl = inputPurlOf(doc)
          if (
            inputPurl !== undefined &&
            toPoll.has(inputPurl) &&
            hasOverallScore(doc)
          ) {
            const replacements = scored.get(inputPurl) ?? []
            replacements.push(polled[i]!.trim())
            scored.set(inputPurl, replacements)
          }
        }
      }
    } catch {
      logger.warn({ tool: 'depscore' }, 'poll for unscored packages failed')
    }
  }

  const result: string[] = []
  for (let i = 0, { length } = lines; i < length; i += 1) {
    const doc = parseArtifact(lines[i]!)
    const inputPurl = inputPurlOf(doc)
    const replacements =
      inputPurl !== undefined && !hasOverallScore(doc)
        ? scored.get(inputPurl)
        : undefined
    if (!replacements) {
      result.push(lines[i]!)
      continue
    }
    // The first unscored artifact of a package takes the poll's scored ones;
    // its other unscored artifacts are dropped.
    result.push(...replacements)
    replacements.length = 0
  }
  return result.join('\n')
}

export interface DepscoreRequest {
  // Position in the caller's `packages` array.
  index: number
  // The purl sent upstream for that entry.
  purl: string
}

export interface DepscoreParsedBody {
  // Package documents, in response order.
  documents: Array<Record<string, unknown>>
  // `_type`-tagged frames such as `purlError` and `summary`.
  controlFrames: Array<Record<string, unknown>>
  // NDJSON lines that were not a JSON object.
  malformed: number
}

export interface DepscoreOutcomes {
  // One or more lines per request in input order, then unmatched documents.
  lines: string[]
  // Requests that no document answered.
  missing: number
  // Documents that matched no request; rendered after the requests.
  unmatched: number
  // A `resource_link` to the report resource of each scored package version.
  links: ResourceLinkBlock[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// Split a /v0/purl response body into package documents and control frames.
// NDJSON is parsed line by line so one malformed line doesn't discard the
// batch; a non-NDJSON body is a single document and a parse failure throws.
export function parseDepscoreBody(
  responseText: string,
  isNdjson: boolean,
): DepscoreParsedBody {
  const parsed: DepscoreParsedBody = {
    documents: [],
    controlFrames: [],
    malformed: 0,
  }
  if (!responseText.trim()) {
    return parsed
  }
  const lines = isNdjson ? responseText.split(/\r?\n/) : [responseText]
  for (let i = 0, { length } = lines; i < length; i += 1) {
    const line = lines[i]!.trim()
    if (!line) {
      continue
    }
    let value: unknown
    try {
      value = JSON.parse(line)
    } catch (e) {
      if (!isNdjson) {
        throw e
      }
      logger.error({ tool: 'depscore' }, 'skipping malformed NDJSON line')
      parsed.malformed += 1
      continue
    }
    if (!isRecord(value)) {
      if (!isNdjson) {
        throw new Error('depscore response was not a JSON object')
      }
      parsed.malformed += 1
      continue
    }
    if (value['_type']) {
      parsed.controlFrames.push(value)
    } else {
      parsed.documents.push(value)
    }
  }
  return parsed
}

export interface PurlParts {
  type: string
  namespace: string
  name: string
  version: string | undefined
}

// Maven and Go package names are case-sensitive: `Foo` and `foo` are
// different packages, so only those keep their case.
function packagePart(type: string, value: unknown): string {
  if (typeof value !== 'string') return ''
  return type === 'maven' || type === 'golang' ? value : value.toLowerCase()
}

export function requestPurlParts(purl: string): PurlParts | undefined {
  try {
    const parsed = PackageURL.fromString(purl)
    const type = String(parsed.type ?? '').toLowerCase()
    return {
      type,
      namespace: packagePart(type, parsed.namespace),
      name: packagePart(type, parsed.name),
      version: parsed.version ?? undefined,
    }
  } catch {
    return undefined
  }
}

function documentPart(document: Record<string, unknown>, key: string): string {
  const raw = document['type']
  const type = typeof raw === 'string' ? raw.toLowerCase() : ''
  return key === 'type' ? type : packagePart(type, document[key])
}

// Find the requests a response document answers. Socket echoes the purl it was
// sent as `inputPurl`; when that is absent or normalized differently, fall back
// to the package identity.
export function matchDocumentToRequests(
  document: Record<string, unknown>,
  requests: readonly DepscoreRequest[],
  requestParts: ReadonlyArray<PurlParts | undefined>,
): number[] {
  const inputPurl = document['inputPurl']
  if (typeof inputPurl === 'string' && inputPurl) {
    const byInput = requests
      .filter(request => request.purl === inputPurl)
      .map(request => request.index)
    if (byInput.length) {
      return byInput
    }
  }
  const type = documentPart(document, 'type')
  const namespace = documentPart(document, 'namespace')
  const name = documentPart(document, 'name')
  const versionRaw = document['version']
  const version = typeof versionRaw === 'string' ? versionRaw : ''
  // A request for this exact version, or one without a version (Socket
  // resolved it). Never another concrete version: that would score a
  // version Socket left out.
  const matches: number[] = []
  for (let i = 0, { length } = requests; i < length; i += 1) {
    const parts = requestParts[i]
    if (
      parts &&
      parts.type === type &&
      parts.namespace === namespace &&
      parts.name === name &&
      (parts.version === undefined || parts.version === version)
    ) {
      matches.push(i)
    }
  }
  return matches
}

// A synthetic record Socket returns for a purl it could not resolve: no
// overall score and a `notFound` alert.
export function isNotFoundDocument(document: Record<string, unknown>): boolean {
  const score = document['score']
  if (isRecord(score) && score['overall'] !== undefined) {
    return false
  }
  const alerts = document['alerts']
  return (
    Array.isArray(alerts) &&
    alerts.some(alert => isRecord(alert) && alert['type'] === 'notFound')
  )
}

function controlFrameReason(frame: Record<string, unknown>): string {
  for (const key of ['error', 'message', 'reason']) {
    const value = frame[key]
    if (typeof value === 'string' && value.trim()) {
      return value
        .replace(/[\r\n\t]+/g, ' ')
        .trim()
        .slice(0, MAX_ALERT_REASON_CHARS)
    }
  }
  return ''
}

function formatMissingLine(request: DepscoreRequest, reason: string): string {
  const line = `${request.purl}: Not found (packages[${request.index}])`
  return reason ? `${line}\n  Reasons: ${reason}` : line
}

// Render one outcome per request, in the caller's order: the score lines of
// the documents that answer it, or an explicit "Not found" line naming the
// request. Documents that match no request still render, after the requests.
export function formatDepscoreOutcomes(
  requests: readonly DepscoreRequest[],
  parsed: DepscoreParsedBody,
  platform: string | undefined,
  alertMetadata?: ReadonlyMap<string, DepscoreAlertTypeMetadata>,
  includeUnmatched = true,
): DepscoreOutcomes {
  const requestParts = requests.map(request => requestPurlParts(request.purl))
  const documentsByRequest = requests.map(
    (): Array<Record<string, unknown>> => [],
  )
  const unmatched: Array<Record<string, unknown>> = []
  for (let i = 0, { length } = parsed.documents; i < length; i += 1) {
    const document = parsed.documents[i]!
    const matches = matchDocumentToRequests(document, requests, requestParts)
    if (!matches.length) {
      unmatched.push(document)
    }
    for (let j = 0, { length: matchCount } = matches; j < matchCount; j += 1) {
      documentsByRequest[matches[j]!]!.push(document)
    }
  }

  const frameReasons = new Map<string, string>()
  for (let i = 0, { length } = parsed.controlFrames; i < length; i += 1) {
    const frame = parsed.controlFrames[i]!
    const inputPurl = frame['inputPurl']
    if (typeof inputPurl === 'string' && !frameReasons.has(inputPurl)) {
      frameReasons.set(inputPurl, controlFrameReason(frame))
    }
  }

  const lines: string[] = []
  const links = new Map<string, ResourceLinkBlock>()
  const addLink = (document: Record<string, unknown>): void => {
    const link = documentReportLink(document, platform)
    if (link && !links.has(link.uri)) {
      links.set(link.uri, link)
    }
  }
  let missing = 0
  for (let i = 0, { length } = requests; i < length; i += 1) {
    const request = requests[i]!
    // Without the tool's extras (a resource read), a document must also name
    // the exact package and version asked for, even when it echoes the
    // request's purl.
    const wanted = includeUnmatched ? undefined : requestParts[i]
    const found = deduplicateArtifacts(
      wanted === undefined
        ? documentsByRequest[i]!
        : documentsByRequest[i]!.filter(
            d =>
              documentPart(d, 'type') === wanted.type &&
              documentPart(d, 'namespace') === wanted.namespace &&
              documentPart(d, 'name') === wanted.name &&
              d['version'] === wanted.version,
          ),
      platform,
    )
    const scored = found.filter(document => !isNotFoundDocument(document))
    if (scored.length) {
      for (let j = 0, { length: count } = scored; j < count; j += 1) {
        lines.push(formatScoreLine(scored[j]!, alertMetadata))
        addLink(scored[j]!)
      }
      continue
    }
    missing += 1
    const reason = found.length
      ? formatAlerts(found[0]!['alerts'], alertMetadata)
      : frameReasons.get(request.purl) || ''
    lines.push(formatMissingLine(request, reason))
  }

  const extras = includeUnmatched
    ? deduplicateArtifacts(unmatched, platform)
    : []
  for (let i = 0, { length } = extras; i < length; i += 1) {
    lines.push(formatScoreLine(extras[i]!, alertMetadata))
    addLink(extras[i]!)
  }
  return {
    lines,
    missing,
    unmatched: extras.length,
    links: [...links.values()],
  }
}

// The report resource for the package version a response document names,
// with the platform hint that picked its artifact.
function documentReportLink(
  document: Record<string, unknown>,
  platform: string | undefined,
): ResourceLinkBlock | undefined {
  const { type, namespace, name, version, qualifiers } = document
  if (
    typeof type !== 'string' ||
    !type ||
    typeof name !== 'string' ||
    !name ||
    typeof version !== 'string' ||
    !version
  ) {
    return undefined
  }
  let purl: string
  try {
    purl = new PackageURL(
      type,
      typeof namespace === 'string' && namespace ? namespace : undefined,
      name,
      version,
      // `repository_url` tells an openvsx extension from a Marketplace one.
      isRecord(qualifiers) ? qualifiers : undefined,
      undefined,
    ).toString()
  } catch {
    return undefined
  }
  const pkg = packageFromPurl(purl, { platform })
  return pkg ? packageResourceLink(pkg, 'report') : undefined
}

export function collectDepscoreAlertTypes(
  documents: ReadonlyArray<Record<string, unknown>>,
): string[] {
  const types = new Set<string>()
  for (let i = 0, { length } = documents; i < length; i += 1) {
    const alerts: unknown = documents[i]!['alerts']
    if (!Array.isArray(alerts)) {
      continue
    }
    for (let j = 0, { length: alertCount } = alerts; j < alertCount; j += 1) {
      const alert: unknown = alerts[j]
      if (!isObject(alert)) {
        continue
      }
      const type: unknown = Reflect.get(alert, 'type')
      if (typeof type === 'string' && type) {
        types.add(type)
      }
    }
  }
  return [...types]
}

export async function fetchDepscoreAlertTypeMetadata(
  alertTypes: string[],
  accessToken: string,
  userAgent: string | undefined,
): Promise<Map<string, DepscoreAlertTypeMetadata>> {
  const metadata = new Map<string, DepscoreAlertTypeMetadata>()
  if (!alertTypes.length) {
    return metadata
  }

  const uncachedTypes: string[] = []
  const now = Date.now()
  for (let i = 0, { length } = alertTypes; i < length; i += 1) {
    const type = alertTypes[i]!
    const cached = ALERT_TYPE_METADATA_CACHE.get(type)
    if (cached && cached.expiresAt > now) {
      metadata.set(type, cached.metadata)
    } else {
      ALERT_TYPE_METADATA_CACHE.delete(type)
      uncachedTypes.push(type)
    }
  }
  if (!uncachedTypes.length) {
    return metadata
  }

  try {
    // One attempt: alert reasons are optional, so a failure degrades the
    // output instead of delaying it.
    const sdk = createToolSdk({
      baseUrl: SOCKET_API_ORIGIN,
      authToken: accessToken,
      userAgent: resolveMcpUserAgent(userAgent),
    })
    // The SDK throws on a 5xx; the catch below handles it.
    const result = await sdk.alertTypes(uncachedTypes)
    if (!result.success) {
      logger.warn(
        { tool: 'depscore', status: result.status },
        'alert reasons unavailable',
      )
      return metadata
    }

    const parsed: unknown = result.data
    if (!Array.isArray(parsed)) {
      return metadata
    }
    for (let i = 0, { length } = parsed; i < length; i += 1) {
      const item: unknown = parsed[i]
      if (!isObject(item)) {
        continue
      }
      const type: unknown = Reflect.get(item, 'type')
      if (typeof type !== 'string') {
        continue
      }
      const description: unknown = Reflect.get(item, 'description')
      const nextStepTitle: unknown = Reflect.get(item, 'nextStepTitle')
      const suggestion: unknown = Reflect.get(item, 'suggestion')
      const title: unknown = Reflect.get(item, 'title')
      const rawPropLabels: unknown = Reflect.get(item, 'props')
      const propLabels = new Map<string, string>()
      if (isObject(rawPropLabels)) {
        const propNames = Object.keys(rawPropLabels)
        for (
          let j = 0, { length: propCount } = propNames;
          j < propCount;
          j += 1
        ) {
          const propName = propNames[j]!
          const label: unknown = Reflect.get(rawPropLabels, propName)
          if (typeof label === 'string' && label) {
            propLabels.set(propName, label)
          }
        }
      }
      const alertTypeMetadata = {
        description: typeof description === 'string' ? description : '',
        nextStepTitle: typeof nextStepTitle === 'string' ? nextStepTitle : '',
        propLabels,
        suggestion: typeof suggestion === 'string' ? suggestion : '',
        title: typeof title === 'string' ? title : '',
      }
      metadata.set(type, alertTypeMetadata)
      ALERT_TYPE_METADATA_CACHE.set(type, {
        metadata: alertTypeMetadata,
        expiresAt: now + ALERT_TYPE_METADATA_CACHE_TTL_MS,
      })
    }
  } catch {
    logger.warn({ tool: 'depscore' }, 'alert reasons unavailable')
  }
  return metadata
}
