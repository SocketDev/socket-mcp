import { Type } from '@sinclair/typebox'
import type { TSchema } from '@sinclair/typebox'

import { errorMessage } from '@socketsecurity/lib/errors/message'
import type { AlertsListOptions } from '@socketsecurity/sdk'

import { fetchAlerts } from './alerts.mts'
import { logger } from './logger.mts'
import { SOCKET_API_BASE_URL } from './server.mts'
import type { ValidatedToolSpec } from './tool-types.mts'
import { resolveMcpUserAgent } from './user-agent.mts'
import { defineToolSchema } from './tool-validation.mts'
import { markUpstreamHttpOutcome } from './tool-outcome.mts'

// Largest page the tool asks for. The API allows 5000, but the tool returns
// each page as pretty-printed JSON, and one alert carries its locations,
// description and CVE details, so a 5000-alert page would flood the agent's
// context. 100 is the default page size and matches `threat_feed`'s cap.
const ALERTS_MAX_PER_PAGE = 100

type StringFilterKey = {
  [K in keyof AlertsListOptions]-?: NonNullable<
    AlertsListOptions[K]
  > extends string
    ? K
    : never
}[keyof AlertsListOptions]

type BooleanFilterKey = {
  [K in keyof AlertsListOptions]-?: NonNullable<
    AlertsListOptions[K]
  > extends boolean
    ? K
    : never
}[keyof AlertsListOptions]

// Tool argument → API query parameter, for comma-separated string filters.
const STRING_FILTERS = [
  ['severity', 'filters.alertSeverity'],
  ['status', 'filters.alertStatus'],
  ['category', 'filters.alertCategory'],
  ['artifact_type', 'filters.artifactType'],
  ['artifact_name', 'filters.artifactName'],
  ['alert_type', 'filters.alertType'],
  ['repo_slug', 'filters.repoSlug'],
  ['repo_full_name', 'filters.repoFullName'],
  ['repo_labels', 'filters.repoLabels'],
  ['branch', 'filters.branch'],
  ['epss', 'filters.alertEPSS'],
  ['priority', 'filters.alertPriority'],
  ['reachability', 'filters.alertReachabilityType'],
  ['reachability_analysis', 'filters.alertReachabilityAnalysisType'],
  ['fix_type', 'filters.alertFixType'],
  ['patch_status', 'filters.cvePatchStatus'],
  ['cve_id', 'filters.alertCveId'],
  ['cwe_id', 'filters.alertCweId'],
  ['action', 'filters.alertAction'],
  ['policy_rule', 'filters.alertPolicyRule'],
] as const satisfies ReadonlyArray<readonly [string, StringFilterKey]>

// Tool argument → API query parameter, for true/false filters. The API
// matches the value, so `false` is a filter too (e.g. production
// dependencies only), not "no filter".
const BOOLEAN_FILTERS = [
  ['kev', 'filters.alertKEV'],
  ['direct_dependency', 'filters.dependencyDirect'],
  ['dev_dependency', 'filters.dependencyDev'],
  ['dead_dependency', 'filters.dependencyDead'],
] as const satisfies ReadonlyArray<readonly [string, BooleanFilterKey]>

// Tool argument → API timestamp field, for date-range filters.
const DATE_FILTERS = [
  ['created_at', 'alertCreatedAt'],
  ['updated_at', 'alertUpdatedAt'],
  ['cleared_at', 'alertClearedAt'],
] as const satisfies ReadonlyArray<readonly [string, string]>

const DATE_OPERATORS = ['eq', 'lt', 'lte', 'gt', 'gte'] as const

type StringFilterArg = (typeof STRING_FILTERS)[number][0]
type BooleanFilterArg = (typeof BOOLEAN_FILTERS)[number][0]
type DateFilterArg = (typeof DATE_FILTERS)[number][0]
type DateRange = Partial<Record<(typeof DATE_OPERATORS)[number], string>>

export type AlertsArgs = {
  org_slug: string
  per_page?: number | undefined
  cursor?: string | undefined
} & Partial<Record<StringFilterArg, string>> &
  Partial<Record<BooleanFilterArg, boolean>> &
  Partial<Record<DateFilterArg, DateRange>>

// `YYYY-MM-DD` or `YYYY-MM-DD HH:MM:SS`, read as UTC by the API.
const DATE_PATTERN = '^\\d{4}-\\d{2}-\\d{2}( \\d{2}:\\d{2}:\\d{2})?$'

function dateFilter(field: string, note = ''): TSchema {
  const bound = (description: string) =>
    Type.Optional(Type.String({ pattern: DATE_PATTERN, description }))
  return Type.Optional(
    Type.Object(
      {
        eq: bound(`${field} equal to`),
        lt: bound(`${field} before`),
        lte: bound(`${field} on or before`),
        gt: bound(`${field} after`),
        gte: bound(`${field} on or after`),
      },
      {
        additionalProperties: false,
        description: `Range on when the alert was ${field.toLowerCase()}. Each bound is a UTC time as "YYYY-MM-DD HH:MM:SS" or "YYYY-MM-DD", e.g. {"gte": "2026-01-01 00:00:00"}${note}`,
      },
    ),
  )
}

const alertsSchema = defineToolSchema(
  Type.Object(
    {
      org_slug: Type.String({
        description:
          'Organization slug, e.g. "my-org" (use the `organizations` tool to discover this)',
      }),
      severity: Type.Optional(
        Type.String({
          description:
            'Comma-separated severities to include: subset of low,medium,high,critical',
        }),
      ),
      status: Type.Optional(
        Type.Union([Type.Literal('open'), Type.Literal('cleared')], {
          description: 'Filter to open or cleared alerts',
        }),
      ),
      category: Type.Optional(
        Type.String({
          description:
            'Comma-separated categories: subset of supplyChainRisk,maintenance,quality,license,vulnerability',
        }),
      ),
      artifact_type: Type.Optional(
        Type.String({
          description:
            'Comma-separated ecosystems: subset of npm,pypi,gem,maven,golang,nuget,cargo,chrome,openvsx',
        }),
      ),
      artifact_name: Type.Optional(
        Type.String({ description: 'Filter to a specific package name' }),
      ),
      alert_type: Type.Optional(
        Type.String({
          description:
            'Comma-separated Socket alert types (e.g. "usesEval,unmaintained")',
        }),
      ),
      repo_slug: Type.Optional(
        Type.String({ description: 'Comma-separated repo slugs' }),
      ),
      repo_full_name: Type.Optional(
        Type.String({
          description: 'Comma-separated repo full names, e.g. "my-org/web"',
        }),
      ),
      repo_labels: Type.Optional(
        Type.String({ description: 'Comma-separated repo labels' }),
      ),
      branch: Type.Optional(
        Type.String({ description: 'Comma-separated branch names' }),
      ),
      kev: Type.Optional(
        Type.Boolean({
          description:
            'true: only alerts whose CVE is in the Known Exploited Vulnerabilities catalog; false: only alerts without that flag, including alerts with no CVE',
        }),
      ),
      epss: Type.Optional(
        Type.String({
          description:
            'Comma-separated EPSS (exploit likelihood) levels: subset of low,medium,high,critical',
        }),
      ),
      priority: Type.Optional(
        Type.String({
          description:
            'Comma-separated Socket alert priorities: subset of low,medium,high,critical',
        }),
      ),
      reachability: Type.Optional(
        Type.String({
          description:
            'Comma-separated CVE reachability results: subset of reachable,maybe_reachable,direct_dependency,unreachable,undeterminable_reachability,missing_support,pending,error,unknown',
        }),
      ),
      reachability_analysis: Type.Optional(
        Type.String({
          description:
            'Comma-separated reachability analysis types: subset of full-scan,precomputed',
        }),
      ),
      fix_type: Type.Optional(
        Type.String({
          description:
            'Comma-separated fix types: subset of upgrade,cve,patch,remove',
        }),
      ),
      patch_status: Type.Optional(
        Type.String({
          description:
            'Comma-separated Socket patch statuses: subset of patch_unavailable,patch_available,patch_applied',
        }),
      ),
      direct_dependency: Type.Optional(
        Type.Boolean({
          description:
            'true: only direct dependencies; false: only transitive ones',
        }),
      ),
      dev_dependency: Type.Optional(
        Type.Boolean({
          description:
            'true: only development dependencies; false: only production ones',
        }),
      ),
      dead_dependency: Type.Optional(
        Type.Boolean({
          description:
            'true: only dead (unused) dependencies; false: only live ones',
        }),
      ),
      cve_id: Type.Optional(
        Type.String({
          description: 'Comma-separated CVE IDs, e.g. "CVE-2021-44228"',
        }),
      ),
      cwe_id: Type.Optional(
        Type.String({ description: 'Comma-separated CWE IDs, e.g. "CWE-79"' }),
      ),
      action: Type.Optional(
        Type.String({
          description:
            'Comma-separated policy actions: subset of error,warn,monitor,ignore',
        }),
      ),
      policy_rule: Type.Optional(
        Type.String({
          description:
            'Comma-separated policy rules as "<policy id>:<rule id>"',
        }),
      ),
      created_at: dateFilter('Created'),
      updated_at: dateFilter('Updated'),
      cleared_at: dateFilter(
        'Cleared',
        '. Pair it with status "cleared": without a status the API returns open alerts only',
      ),
      per_page: Type.Optional(
        Type.Integer({
          minimum: 1,
          maximum: ALERTS_MAX_PER_PAGE,
          description: `Results per page (default and max ${ALERTS_MAX_PER_PAGE})`,
        }),
      ),
      cursor: Type.Optional(
        Type.String({
          description:
            "Pagination cursor — the `endCursor` from a previous response's metadata",
        }),
      ),
    },
    { additionalProperties: false },
  ),
)

// Map the tool's arguments to the alerts API query.
function alertsQuery(args: AlertsArgs): AlertsListOptions {
  const query: AlertsListOptions = {}
  for (const [arg, param] of STRING_FILTERS) {
    const value = args[arg]
    if (value) {
      query[param] = value
    }
  }
  for (const [arg, param] of BOOLEAN_FILTERS) {
    const value = args[arg]
    if (typeof value === 'boolean') {
      query[param] = value
    }
  }
  for (const [arg, field] of DATE_FILTERS) {
    const range = args[arg]
    for (const op of DATE_OPERATORS) {
      const value = range?.[op]
      if (value) {
        query[`filters.${field}.${op}`] = value
      }
    }
  }
  query.per_page = args.per_page ?? ALERTS_MAX_PER_PAGE
  if (args.cursor) {
    query.startAfterCursor = args.cursor
  }
  return query
}

export function defineAlertsTool(): ValidatedToolSpec {
  return {
    name: 'alerts',
    title: 'List Alerts Tool',
    description:
      "List the latest security alerts for a Socket organization with the `alerts` tool. Requires `org_slug` — call the `organizations` tool first if you don't have it. Filters narrow the list for triage: severity, category, status, artifact type/name, alert type, repo and branch; CVE prioritization by KEV, EPSS, Socket priority, reachability, fix type and patch status; direct vs. transitive, production vs. development, and dead dependencies; CVE and CWE IDs; and created/updated/cleared time ranges. Use this to surface supply-chain, vulnerability, quality, license, and maintenance issues across the org's monitored packages. Results are paginated: pass the previous response's `endCursor` as `cursor` and keep paging until `endCursor` is null. Do not stop when `items` is empty; a page can be empty while later pages still have alerts.",
    ...alertsSchema,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    },
    async handler(rawArgs, extra) {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- MCP SDK hands tool args over as an untyped record; the tool's inputSchema constrains the shape and the handler validates fields at runtime.
      const args = rawArgs as unknown as AlertsArgs
      logger.info({ tool: 'alerts' }, 'tool invoked')
      try {
        const data = await fetchAlerts({
          baseUrl: SOCKET_API_BASE_URL,
          orgSlug: args.org_slug,
          userAgent: resolveMcpUserAgent(extra.userAgent),
          authToken: extra.accessToken,
          query: alertsQuery(args),
        })
        return {
          __proto__: null,
          content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
        }
      } catch (e) {
        const errorMsg = `Error fetching alerts for ${args.org_slug}: ${errorMessage(e)}`
        logger.error({ tool: 'alerts' }, 'upstream request failed')
        return markUpstreamHttpOutcome(
          {
            __proto__: null,
            content: [{ type: 'text', text: errorMsg }],
            isError: true,
          },
          e,
        )
      }
    },
  }
}
