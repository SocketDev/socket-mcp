/**
 * @file Socket API reads behind the `scan_summary` and `diff_scan` tools:
 *   repositories, full scans, full-scan alert counts and diff scans. Each call
 *   forwards the caller's token and throws an `UpstreamHttpError` on a non-2xx
 *   answer. The diff-scan reads go through the SDK's generic `getApi` (see
 *   `fetchDiffScan`); the full-scan alert counts live in
 *   `full-scan-alerts.mts`, which needs raw HTTP.
 */

import { ResponseError, SocketSdk } from '@socketsecurity/sdk'

import { UpstreamHttpError } from './tool-outcome.mts'

export interface ScanApiConfig {
  // The bare API origin, e.g. `https://api.socket.dev`.
  baseUrl: string
  // Socket access token, sent as `Authorization: Bearer <token>`.
  authToken: string
  userAgent?: string | undefined
  // Aborts every request of one tool call at its deadline.
  signal?: AbortSignal | undefined
}

export type DiffScanResult =
  | { status: 'ready'; data: unknown }
  | { status: 'processing'; id: string }

// List an organization's diff scans (`GET /v0/orgs/{org}/diff-scans`). The
// SDK's `listOrgDiffScans()` sends no filters, so this goes through `getApi`.
export async function fetchDiffScanList(
  config: ScanApiConfig,
  orgSlug: string,
  query: Record<string, string | number>,
): Promise<unknown> {
  const result = await getJson(
    config,
    `orgs/${encodeURIComponent(orgSlug)}/diff-scans?${new URLSearchParams(stringValues(query))}`,
    'diff-scans endpoint',
  )
  return result.data
}

// Read one diff scan (`GET /v0/orgs/{org}/diff-scans/{id}`). `cached=true`
// serves the stored result, or answers 202 at once and builds it in the
// background; without it the API can hold the request for minutes, past any
// tool deadline. The SDK's `getDiffScanById()` polls a 202 for up to five
// minutes, so this goes through `getApi` and hands the 202 back to the agent.
// Cached results ignore `omit_license_details`; callers drop license fields.
export async function fetchDiffScan(
  config: ScanApiConfig,
  orgSlug: string,
  diffScanId: string,
): Promise<DiffScanResult> {
  const result = await getJson(
    config,
    `orgs/${encodeURIComponent(orgSlug)}/diff-scans/${encodeURIComponent(diffScanId)}?cached=true&omit_unchanged=true&omit_license_details=true`,
    'diff-scan endpoint',
  )
  if (result.status === 202) {
    return { status: 'processing', id: diffScanId }
  }
  return { status: 'ready', data: result.data }
}

// The latest full scan matching the filters, or undefined when none does
// (`GET /v0/orgs/{org}/full-scans`).
export async function fetchLatestFullScanId(
  config: ScanApiConfig,
  orgSlug: string,
  filters: {
    repo: string
    workspace?: string | undefined
    branch?: string | undefined
    pull_request?: number | undefined
    commit_hash?: string | undefined
    scan_type?: string | undefined
  },
): Promise<string | undefined> {
  const { pull_request, ...rest } = filters
  const data = await callSdk('full-scans endpoint', sdk =>
    sdk.listFullScans(orgSlug, {
      ...definedValues(rest),
      ...(pull_request === undefined
        ? {}
        : { pull_request: String(pull_request) }),
      sort: 'created_at',
      direction: 'desc',
      per_page: 1,
    }),
  )(config)
  return data.results[0]?.id
}

// A full scan's metadata (`GET /v0/orgs/{org}/full-scans/{id}/metadata`).
export async function fetchFullScanMetadata(
  config: ScanApiConfig,
  orgSlug: string,
  scanId: string,
): Promise<Record<string, unknown>> {
  const data = await callSdk('full-scan metadata endpoint', sdk =>
    sdk.getFullScanMetadata(orgSlug, scanId),
  )(config)
  // The SDK types the metadata as a list item, which lacks `incomplete`.
  return { ...data }
}

// The listed fields of a record that are present, in the listed order.
export function pick(
  source: Record<string, unknown>,
  fields: readonly string[],
): Record<string, unknown> {
  const picked: Record<string, unknown> = {}
  for (const field of fields) {
    if (source[field] !== undefined) {
      picked[field] = source[field]
    }
  }
  return picked
}

// One repository (`GET /v0/orgs/{org}/repos/{repo}`).
export async function fetchRepository(
  config: ScanApiConfig,
  orgSlug: string,
  repoSlug: string,
  workspace?: string | undefined,
): Promise<{
  head_full_scan_id?: string | null | undefined
  default_branch?: string | null | undefined
  workspace?: string | undefined
}> {
  return await callSdk('repository endpoint', sdk =>
    sdk.getRepository(orgSlug, repoSlug, workspace ? { workspace } : {}),
  )(config)
}

// A page of an organization's repositories (`GET /v0/orgs/{org}/repos`).
export async function fetchRepositoryList(
  config: ScanApiConfig,
  orgSlug: string,
  query: {
    page?: number | undefined
    per_page?: number | undefined
    workspace?: string | undefined
  },
): Promise<{
  results: Array<Record<string, unknown>>
  nextPage?: number | null | undefined
}> {
  const data = await callSdk('repositories endpoint', sdk =>
    sdk.listRepositories(orgSlug, {
      ...definedValues(query),
      sort: 'updated_at',
      direction: 'desc',
    }),
  )(config)
  return {
    results: data.results.map(repo => ({ ...repo })),
    nextPage: data.nextPage,
  }
}

function createSdk(config: ScanApiConfig): SocketSdk {
  return new SocketSdk(config.authToken, {
    authScheme: 'bearer',
    // The SDK's base URL carries the `/v0/` segment; ours is the bare origin.
    baseUrl: `${config.baseUrl.replace(/\/$/u, '')}/v0/`,
    // One attempt: the agent decides whether to retry.
    retries: 0,
    ...(config.userAgent ? { userAgent: config.userAgent } : {}),
    ...(config.signal ? { signal: config.signal } : {}),
  })
}

// Run one SDK call and unwrap its result. The SDK returns a 4xx as a failed
// result and throws a 5xx with the response on the error's cause.
function callSdk<Data>(
  label: string,
  call: (
    sdk: SocketSdk,
  ) => Promise<
    | { success: true; data: Data }
    | { success: false; status: number; error: string }
  >,
): (config: ScanApiConfig) => Promise<Data> {
  return async config => {
    let result
    try {
      result = await call(createSdk(config))
    } catch (e) {
      throw toUpstreamError(e, label)
    }
    if (!result.success) {
      // Below 400: the SDK could not parse a 2xx body; not an HTTP refusal.
      if (result.status < 400) {
        throw new Error(`${label}: ${result.error}`)
      }
      throw new UpstreamHttpError(
        result.status,
        `${label} ${result.status}: ${result.error}`,
      )
    }
    return result.data
  }
}

function definedValues<T extends Record<string, unknown>>(
  value: T,
): { [K in keyof T]?: Exclude<T[K], undefined> } {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- filtering out undefined values keeps every remaining key's declared type.
  return Object.fromEntries(
    Object.entries(value).filter(([, v]) => v !== undefined),
  ) as { [K in keyof T]?: Exclude<T[K], undefined> }
}

// GET a JSON path through the SDK's `getApi`, which keeps the real status
// (a 202 included) instead of polling it.
async function getJson(
  config: ScanApiConfig,
  path: string,
  label: string,
): Promise<{ status: number; data: unknown }> {
  let result
  try {
    result = await createSdk(config).getApi<unknown>(path, {
      responseType: 'json',
      throws: false,
    })
  } catch (e) {
    throw toUpstreamError(e, label)
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- with `throws: false` getApi always returns its result envelope.
  const envelope = result as {
    success: boolean
    status: number
    data?: unknown
    error?: string | undefined
    cause?: string | undefined
  }
  if (!envelope.success) {
    // Status 0: no HTTP answer to report (an abort, or a body over the
    // SDK's 10 MiB limit). The SDK keeps the reason in `cause`.
    if (envelope.status === 0) {
      if (config.signal?.aborted) {
        throw new Error(`${label} timed out`, { cause: config.signal.reason })
      }
      const reason = envelope.cause ?? envelope.error ?? ''
      if (/exceeds maximum size/iu.test(reason)) {
        throw new Error(
          `${label}: the response is larger than the 10 MiB the Socket SDK reads. Open the diff in the Socket dashboard instead.`,
        )
      }
      // A body the SDK could not parse is quoted in `cause`; keep it out.
      throw new Error(
        `${label}: ${/json/iu.test(envelope.error ?? '') ? 'the response was not valid JSON' : reason}`,
      )
    }
    throw new UpstreamHttpError(
      envelope.status,
      `${label} ${envelope.status}: ${envelope.error}`,
    )
  }
  return { status: envelope.status, data: envelope.data }
}

function stringValues(
  query: Record<string, string | number>,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(query).map(([key, value]) => [key, String(value)]),
  )
}

// The SDK throws a 5xx with the response on the cause; keep its status.
function toUpstreamError(e: unknown, label: string): unknown {
  if (e instanceof Error && e.cause instanceof ResponseError) {
    const { response } = e.cause
    return new UpstreamHttpError(
      response.status,
      `${label} ${response.status}: ${response.text()}`,
    )
  }
  return e
}
