/**
 * @file Which Socket endpoint a depscore lookup posts to. `POST /v0/purl` is
 *   deprecated (since 2026-01-05) in favor of the org-scoped
 *   `POST /v0/orgs/{org_slug}/purl`, which also takes a repository `labels`
 *   query param. depscore uses the org route whenever it knows the org: the
 *   caller's `org_slug`, or else the token's only organization. A token with
 *   several organizations, or an org lookup that fails, keeps the legacy route,
 *   which scores under the token's own organization as before.
 */

import { isObject } from '@socketsecurity/lib-stable/objects/predicates'

import { createSocketSdk } from './socket-sdk.mts'

export const DEPSCORE_ALERT_ACTIONS = [
  'error',
  'warn',
  'monitor',
  'ignore',
] as const

export type DepscoreAlertAction = (typeof DEPSCORE_ALERT_ACTIONS)[number]

export interface DepscoreTargetOptions {
  orgSlug?: string | undefined
  label?: string | undefined
  actions?: readonly DepscoreAlertAction[] | undefined
}

export type DepscoreTarget =
  | { kind: 'org'; url: string }
  // `orgSlugs` lists the token's organizations when there were several, so the
  // response can tell the agent to pick one.
  | { kind: 'legacy'; url: string; orgSlugs: string[] }
  | { kind: 'invalid'; message: string }

// The query flags depscore has always sent to /v0/purl. A configured API URL's
// own query overrides them.
const DEFAULT_PURL_QUERY: ReadonlyArray<[string, string]> = [
  ['alerts', 'true'],
  ['compact', 'false'],
  ['fixable', 'false'],
  ['licenseattrib', 'false'],
  ['licensedetails', 'false'],
]

const MAX_LISTED_ORG_SLUGS = 10

function setFilters(url: URL, options: DepscoreTargetOptions): void {
  if (options.actions?.length) {
    url.searchParams.set('actions', [...new Set(options.actions)].join(','))
  }
}

// The configured /v0/purl URL, plus the `actions` filter. A bare API origin
// gets `/v0/purl` and depscore's default flags: hosted MCP's proxy rewrites a
// POST to `/` into its own /v0/purl query, which would drop `actions`, `poll`
// and `timeoutSec`.
export function buildLegacyPurlUrl(
  apiUrl: string,
  options: DepscoreTargetOptions,
): string {
  const url = new URL(apiUrl)
  if (url.pathname === '/') {
    url.pathname = '/v0/purl'
    for (const [key, value] of DEFAULT_PURL_QUERY) {
      if (!url.searchParams.has(key)) {
        url.searchParams.set(key, value)
      }
    }
  }
  setFilters(url, options)
  return url.toString()
}

// `/v0/orgs/{org_slug}/purl` on the configured API origin, with the configured
// URL's query flags (or depscore's defaults), `labels` and `actions`.
export function buildOrgPurlUrl(
  apiUrl: string,
  orgSlug: string,
  options: DepscoreTargetOptions,
): string {
  const configured = new URL(apiUrl)
  const url = new URL(
    `/v0/orgs/${encodeURIComponent(orgSlug)}/purl`,
    configured.origin,
  )
  for (const [key, value] of DEFAULT_PURL_QUERY) {
    url.searchParams.set(key, value)
  }
  for (const [key, value] of configured.searchParams) {
    url.searchParams.set(key, value)
  }
  if (options.label) {
    url.searchParams.set('labels', options.label)
  }
  setFilters(url, options)
  return url.toString()
}

// `poll` waits for packages Socket hasn't scanned yet; `timeoutSec` stays
// under httpRequest's 30s default timeout.
export function withPoll(url: string): string {
  const pollUrl = new URL(url)
  pollUrl.searchParams.set('poll', 'true')
  pollUrl.searchParams.set('timeoutSec', '20')
  return pollUrl.toString()
}

// The slugs of the organizations the token belongs to, or undefined when the
// lookup fails. One attempt: a failure keeps the legacy route instead of
// delaying the lookup.
export async function listTokenOrgSlugs(
  accessToken: string,
  sdkBaseUrl: string,
  userAgent: string,
): Promise<string[] | undefined> {
  try {
    const sdk = createSocketSdk(accessToken, {
      authScheme: 'bearer',
      baseUrl: sdkBaseUrl,
      retries: 0,
      userAgent,
    })
    const result = await sdk.listOrganizations()
    if (!result.success) {
      return undefined
    }
    const data: unknown = result.data
    const organizations: unknown = isObject(data)
      ? Reflect.get(data, 'organizations')
      : undefined
    if (!isObject(organizations)) {
      return undefined
    }
    const slugs = new Set<string>()
    for (const org of Object.values(organizations)) {
      const slug: unknown = isObject(org) ? Reflect.get(org, 'slug') : undefined
      if (typeof slug === 'string' && slug) {
        slugs.add(slug)
      }
    }
    return [...slugs].sort()
  } catch {
    return undefined
  }
}

export interface ResolveDepscoreTargetConfig {
  apiUrl: string
  options: DepscoreTargetOptions
  // Called only when the caller left out `org_slug`.
  listOrgSlugs: () => Promise<string[] | undefined>
}

export async function resolveDepscoreTarget(
  config: ResolveDepscoreTargetConfig,
): Promise<DepscoreTarget> {
  const { apiUrl, options } = config
  if (options.orgSlug) {
    return {
      kind: 'org',
      url: buildOrgPurlUrl(apiUrl, options.orgSlug, options),
    }
  }
  const slugs = await config.listOrgSlugs()
  if (slugs?.length === 1) {
    return {
      kind: 'org',
      url: buildOrgPurlUrl(apiUrl, slugs[0]!, options),
    }
  }
  const orgSlugs = slugs ?? []
  if (options.label) {
    // Labels exist only on the org route.
    return {
      kind: 'invalid',
      message: orgSlugs.length
        ? `label needs org_slug: this token belongs to ${formatOrgSlugs(orgSlugs)}. Pass org_slug and retry.`
        : 'label needs org_slug: the token’s organization could not be determined. Pass org_slug (see the organizations tool) and retry.',
    }
  }
  return {
    kind: 'legacy',
    url: buildLegacyPurlUrl(apiUrl, options),
    orgSlugs,
  }
}

export function formatOrgSlugs(slugs: readonly string[]): string {
  const shown = slugs.slice(0, MAX_LISTED_ORG_SLUGS).join(', ')
  const more =
    slugs.length > MAX_LISTED_ORG_SLUGS
      ? `, and ${slugs.length - MAX_LISTED_ORG_SLUGS} more`
      : ''
  return `${slugs.length} organizations (${shown}${more})`
}
