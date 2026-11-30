import { httpRequest } from '@socketsecurity/lib/http-request/request'

import { buildJsonApiHeaders } from './http.mts'
import { UpstreamHttpError } from './tool-outcome.mts'

export interface AlertsFilters {
  // Comma-separated subset of: low,medium,high,critical
  severity?: string | undefined
  // Single value: open | cleared
  status?: 'open' | 'cleared' | undefined
  // Comma-separated subset of: supplyChainRisk,maintenance,quality,license,vulnerability
  category?: string | undefined
  // Comma-separated ecosystems: npm,pypi,gem,maven,golang,nuget,cargo,chrome,openvsx
  artifactType?: string | undefined
  // Single package name to filter to
  artifactName?: string | undefined
  // Comma-separated Socket alert types (e.g. "usesEval,unmaintained")
  alertType?: string | undefined
  // Comma-separated repo slugs
  repoSlug?: string | undefined
  // Comma-separated subset of: patch_unavailable,patch_available,patch_applied
  patchStatus?: string | undefined
  // Only alerts created or updated at or after this time, as
  // "YYYY-MM-DD HH:MM:SS" in UTC.
  createdAtGte?: string | undefined
  updatedAtGte?: string | undefined
  // 1..5000. The API caps at 5000 and defaults to 1000.
  perPage?: number | undefined
  // Pagination cursor from a previous response's endCursor
  cursor?: string | undefined
}

export interface FetchAlertsConfig {
  baseUrl: string
  orgSlug: string
  filters?: AlertsFilters | undefined
  userAgent?: string | undefined
  // Socket access token, sent as `Authorization: Bearer <token>` when set.
  authToken?: string | undefined
  extraHeaders?: Record<string, string> | undefined
  // Cancels the request, for example when an events stream closes.
  signal?: AbortSignal | undefined
  // Per-request timeout in milliseconds.
  timeout?: number | undefined
}

/**
 * Map the curated `AlertsFilters` shape to the API's flat `filters.*` query
 * params. Only set values are included — undefined keys are skipped.
 */
export function buildAlertsQuery(
  filters: AlertsFilters | undefined,
  perPageFallback?: number | undefined,
): URLSearchParams {
  const params = new URLSearchParams()
  const f = filters ?? {}
  if (f.severity) {
    params.set('filters.alertSeverity', f.severity)
  }
  if (f.status) {
    params.set('filters.alertStatus', f.status)
  }
  if (f.category) {
    params.set('filters.alertCategory', f.category)
  }
  if (f.artifactType) {
    params.set('filters.artifactType', f.artifactType)
  }
  if (f.artifactName) {
    params.set('filters.artifactName', f.artifactName)
  }
  if (f.alertType) {
    params.set('filters.alertType', f.alertType)
  }
  if (f.repoSlug) {
    params.set('filters.repoSlug', f.repoSlug)
  }
  if (f.patchStatus) {
    params.set('filters.cvePatchStatus', f.patchStatus)
  }
  if (f.createdAtGte) {
    params.set('filters.alertCreatedAt.gte', f.createdAtGte)
  }
  if (f.updatedAtGte) {
    params.set('filters.alertUpdatedAt.gte', f.updatedAtGte)
  }
  const perPage = f.perPage ?? perPageFallback
  if (typeof perPage === 'number') {
    params.set('per_page', String(perPage))
  }
  if (f.cursor) {
    params.set('startAfterCursor', f.cursor)
  }
  return params
}

/**
 * Fetch the latest alerts for an organization from `GET
 * /v0/orgs/{org_slug}/alerts`. Returns the parsed JSON body untouched.
 */
export async function fetchAlerts(config: FetchAlertsConfig): Promise<unknown> {
  config = { __proto__: null, ...config } as typeof config
  const baseUrl = config.baseUrl.replace(/\/$/u, '')
  const qs = buildAlertsQuery(config.filters).toString()
  const url = `${baseUrl}/v0/orgs/${encodeURIComponent(config.orgSlug)}/alerts${qs ? `?${qs}` : ''}`

  const res = await httpRequest(url, {
    headers: buildJsonApiHeaders(config),
    ...(config.signal ? { signal: config.signal } : {}),
    ...(config.timeout ? { timeout: config.timeout } : {}),
  })
  if (!res.ok) {
    throw new UpstreamHttpError(
      res.status,
      `alerts endpoint ${res.status}: ${res.text()}`,
    )
  }
  return res.json()
}
