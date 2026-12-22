import { Type } from '@sinclair/typebox'

import { PurlError } from '@socketregistry/packageurl-js'
import { isObject } from '@socketsecurity/lib-stable/objects/predicates'

import { artifactGroupKey, deduplicateArtifacts } from './artifacts.mts'
import { logger } from './logger.mts'
import { buildPurl } from './purl.mts'
import { errorResult } from './server.mts'
import type { ToolErrorResult, ToolOkResult } from './server.mts'
import { buildSocketReportUrl } from './socket-url.mts'
import {
  ALERT_SEVERITY_RANK,
  collectDepscoreAlertTypes,
  fetchDepscoreAlertTypeMetadata,
  fetchDepscoreBody,
  isNotFoundDocument,
  matchDocumentToRequests,
  requestPurlParts,
} from './tool-depscore.mts'
import type { DepscoreAlertTypeMetadata } from './tool-depscore.mts'
import { markToolOutcome } from './tool-outcome.mts'
import type { ValidatedToolSpec } from './tool-types.mts'
import { defineToolSchema } from './tool-validation.mts'

// Default and ceiling for `max_alerts`. Alerts are never shortened; only
// their count is capped, so the default keeps a heavily flagged package's
// response to a few thousand tokens while the caller can ask for more.
export const DEFAULT_MAX_ALERTS = 50
export const MAX_MAX_ALERTS = 1000

export interface PackageAlertsArgs {
  ecosystem?: string | undefined
  depname: string
  version: string
  platform?: string | undefined
  max_alerts?: number | undefined
}

export interface PackageAlertsRequestOptions {
  accessToken: string
  userAgent?: string | undefined
}

const packageAlertsSchema = defineToolSchema(
  Type.Object(
    {
      ecosystem: Type.Optional(
        Type.String({
          description:
            'Package ecosystem (PURL type): npm, pypi, golang, maven, gem, nuget, cargo, composer. See https://docs.socket.dev/docs/language-support',
          default: 'npm',
        }),
      ),
      depname: Type.String({
        description:
          'Package name (e.g. `lodash`, `@babel/core`, `org.springframework:spring-core`)',
      }),
      version: Type.String({
        description:
          "Exact package version; ^ and ~ are stripped. Use 'unknown' to let Socket resolve one.",
      }),
      platform: Type.Optional(
        Type.String({
          description:
            "Optional OS-architecture hint (e.g. 'linux-x64', 'darwin-arm64') to pick the matching artifact when a package has platform-specific builds.",
        }),
      ),
      max_alerts: Type.Optional(
        Type.Integer({
          minimum: 1,
          maximum: MAX_MAX_ALERTS,
          default: DEFAULT_MAX_ALERTS,
          description: `Most alerts to return, most severe first (default ${DEFAULT_MAX_ALERTS}, max ${MAX_MAX_ALERTS}). Returned alerts are never shortened.`,
        }),
      ),
    },
    { additionalProperties: false },
  ),
)

export function definePackageAlertsTool(): ValidatedToolSpec {
  return {
    name: 'package_alerts',
    title: 'Package Alerts Tool',
    description:
      "Explain why Socket flags one package version. Returns every alert in full, most severe first: type, severity, category, file, props (including cveId and ghsaId), action and actionSource, fix, patch, and reachability, plus each alert type's title, description, suggestion, and next step. Use it after depscore shows a low score or alert reasons you need in detail.",
    ...packageAlertsSchema,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: true,
    },
    handler(args, extra) {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- MCP SDK hands tool args over as an untyped record; the tool's inputSchema constrains the shape.
      const input = args as unknown as PackageAlertsArgs
      return handlePackageAlerts(input, {
        accessToken: extra.accessToken,
        userAgent: extra.userAgent,
      })
    },
  }
}

function severityRank(alert: object): number {
  const severity: unknown = Reflect.get(alert, 'severity')
  return typeof severity === 'string'
    ? (ALERT_SEVERITY_RANK.get(severity.toLowerCase()) ??
        Number.MAX_SAFE_INTEGER)
    : Number.MAX_SAFE_INTEGER
}

// An artifact's alerts, most severe first (stable within a severity), and the
// first `maxAlerts` of them.
export function selectAlerts(
  document: Record<string, unknown>,
  maxAlerts: number,
): { alerts: object[]; shown: object[] } {
  const rawAlerts = document['alerts']
  const alerts = (Array.isArray(rawAlerts) ? rawAlerts : [])
    .filter((alert: unknown): alert is object => isObject(alert))
    .map((alert, index) => ({ alert, index, rank: severityRank(alert) }))
    .sort((left, right) => left.rank - right.rank || left.index - right.index)
    .map(entry => entry.alert)
  return { alerts, shown: alerts.slice(0, maxAlerts) }
}

export interface PackageAlertsContext {
  // How many artifacts of the version (PyPI wheels, say) the alerts were
  // merged from.
  artifactCount?: number | undefined
  // Response lines that could not be parsed, so alerts may be missing.
  malformedLines?: number | undefined
  // Socket had not finished scanning the version, even after one poll.
  scanPending?: boolean | undefined
}

/**
 * Render one artifact's alerts as JSON: every alert untouched, sorted most
 * severe first and capped at `maxAlerts`, with the alert-type metadata listed
 * once per type rather than repeated on every alert.
 */
export function formatPackageAlerts(
  document: Record<string, unknown>,
  maxAlerts: number,
  alertMetadata: ReadonlyMap<string, DepscoreAlertTypeMetadata>,
  context?: PackageAlertsContext | undefined,
): Record<string, unknown> {
  const {
    artifactCount = 1,
    malformedLines = 0,
    scanPending = false,
  } = {
    __proto__: null,
    ...context,
  } as PackageAlertsContext
  const { alerts, shown } = selectAlerts(document, maxAlerts)

  const alertTypes: Record<string, unknown> = {}
  const missingAlertTypes: string[] = []
  for (let i = 0, { length } = shown; i < length; i += 1) {
    const type: unknown = Reflect.get(shown[i]!, 'type')
    if (typeof type !== 'string' || !type || Object.hasOwn(alertTypes, type)) {
      continue
    }
    const metadata = alertMetadata.get(type)
    if (!metadata) {
      if (!missingAlertTypes.includes(type)) {
        missingAlertTypes.push(type)
      }
      continue
    }
    alertTypes[type] = {
      title: metadata.title,
      description: metadata.description,
      suggestion: metadata.suggestion,
      nextStepTitle: metadata.nextStepTitle,
    }
  }

  const ns =
    typeof document['namespace'] === 'string' && document['namespace']
      ? `${document['namespace']}/`
      : ''
  const part = (key: string): string => {
    const value = document[key]
    return typeof value === 'string' && value ? value : 'unknown'
  }
  const omitted = alerts.length - shown.length
  return {
    package: `pkg:${part('type')}/${ns}${part('name')}@${part('version')}`,
    report: buildSocketReportUrl(document),
    totalAlerts: alerts.length,
    returnedAlerts: shown.length,
    ...(omitted > 0
      ? {
          omittedAlerts: omitted,
          note: `${omitted} less severe alert(s) left out; call again with a higher max_alerts (up to ${MAX_MAX_ALERTS}) to see them.`,
        }
      : {}),
    ...(artifactCount > 1 ? { artifacts: artifactCount } : {}),
    ...(scanPending
      ? {
          scanPending: true,
          scanPendingNote:
            'Socket has not finished scanning this version, so these alerts may be incomplete. Try again later.',
        }
      : {}),
    ...(malformedLines > 0
      ? {
          malformedLines,
          malformedNote: `${malformedLines} response line(s) could not be parsed, so alerts may be missing.`,
        }
      : {}),
    alerts: shown,
    alertTypes,
    ...(missingAlertTypes.length
      ? { alertTypeMetadataUnavailable: missingAlertTypes }
      : {}),
  }
}

function hasOverallScore(document: Record<string, unknown>): boolean {
  const score = document['score']
  return isObject(score) && Reflect.get(score, 'overall') !== undefined
}

export async function handlePackageAlerts(
  args: PackageAlertsArgs,
  options: PackageAlertsRequestOptions,
): Promise<ToolOkResult | ToolErrorResult> {
  const { accessToken, userAgent } = options
  const maxAlerts = args.max_alerts ?? DEFAULT_MAX_ALERTS
  logger.info({ tool: 'package_alerts' }, 'request received')

  // depscore is a single-version lookup and so is this: strip ^ and ~.
  const version = args.version.replace(/[\^~]/g, '')
  let purl: string
  try {
    // `version` is documented as exact here, so 1.0.0 is a real version,
    // not the model placeholder depscore drops.
    purl = buildPurl(
      args.ecosystem ?? 'npm',
      args.depname,
      version,
      undefined,
      {
        // `unknown` still lets Socket resolve the version.
        exactVersion: Boolean(version) && version !== 'unknown',
      },
    )
  } catch (error) {
    if (!(error instanceof PurlError || error instanceof URIError)) {
      throw error
    }
    const reason =
      error instanceof PurlError
        ? error.message
        : 'Invalid Unicode or percent encoding in the package identifier.'
    return markToolOutcome(
      errorResult(
        `Invalid package ${JSON.stringify(args.depname.slice(0, 120))}. ${reason}`,
      ),
      'invalid',
    )
  }

  const fetched = await fetchDepscoreBody([{ purl }], {
    accessToken,
    userAgent,
    tool: 'package_alerts',
  })
  if ('isError' in fetched) {
    return fetched
  }

  // Socket may answer with more than the requested package; keep the
  // documents that answer this request.
  const request = { index: 0, purl }
  const requestParts = [requestPurlParts(purl)]
  const { parsed } = fetched
  const documents = parsed.documents.filter(
    document =>
      matchDocumentToRequests(document, [request], requestParts).length > 0,
  )
  const scored = documents.filter(document => !isNotFoundDocument(document))
  if (!scored.length) {
    logger.info({ tool: 'package_alerts' }, 'package not found')
    return errorResult(
      `${purl}: Not found.` +
        (parsed.malformed
          ? ` ${parsed.malformed} response line(s) could not be parsed, so the package may have been dropped.`
          : ''),
    )
  }
  // One result per package version. With a platform hint, the alerts of the
  // artifact that matches it; otherwise those of every artifact (PyPI wheels,
  // say), each distinct alert once.
  const groups = new Map<string, Array<Record<string, unknown>>>()
  for (let i = 0, { length } = scored; i < length; i += 1) {
    const key = artifactGroupKey(scored[i]!)
    const group = groups.get(key) ?? []
    group.push(scored[i]!)
    groups.set(key, group)
  }
  const found: Array<{
    document: Record<string, unknown>
    count: number
    pending: boolean
  }> = []
  // oxlint-disable-next-line socket/prefer-cached-for-loop -- Map iterator
  for (const group of groups.values()) {
    const picked = args.platform
      ? deduplicateArtifacts(group, args.platform)
      : group
    const seen = new Set<string>()
    const alerts: unknown[] = []
    for (let i = 0, { length } = picked; i < length; i += 1) {
      const raw = picked[i]!['alerts']
      for (const alert of Array.isArray(raw) ? raw : []) {
        const id = JSON.stringify(alert)
        if (!seen.has(id)) {
          seen.add(id)
          alerts.push(alert)
        }
      }
    }
    found.push({
      document: { ...picked[0]!, alerts },
      count: picked.length,
      pending: !picked.every(hasOverallScore),
    })
  }

  // Describe only the alert types the response will show.
  const alertMetadata = await fetchDepscoreAlertTypeMetadata(
    collectDepscoreAlertTypes(
      found.map(({ document }) => ({
        alerts: selectAlerts(document, maxAlerts).shown,
      })),
    ),
    accessToken,
    userAgent,
  )
  return {
    content: found.map(({ document, count, pending }) => ({
      type: 'text' as const,
      text: JSON.stringify(
        formatPackageAlerts(document, maxAlerts, alertMetadata, {
          artifactCount: count,
          malformedLines: parsed.malformed,
          scanPending: pending,
        }),
        null,
        2,
      ),
    })),
  }
}
