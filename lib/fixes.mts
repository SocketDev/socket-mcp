/**
 * @file Fix computations through the Socket SDK: start one
 *   (`POST /v0/orgs/{org_slug}/fixes/computations`, 10 quota units) and read
 *   one back (`GET /v0/orgs/{org_slug}/fixes/computations/{id}`, no quota).
 *   The deprecated synchronous `GET /v0/orgs/{org_slug}/fixes` is never used.
 */

import { ResponseError, SocketSdk } from '@socketsecurity/sdk'
import type {
  OrgFixComputationData,
  OrgFixesOptions,
  StartOrgFixComputationData,
} from '@socketsecurity/sdk'

import { UpstreamHttpError } from './tool-outcome.mts'

export interface FixesClientConfig {
  baseUrl: string
  // Socket access token, sent as `Authorization: Bearer <token>`.
  authToken: string
  userAgent?: string | undefined
  // Cancels the request: the caller's deadline or a cancelled tool call.
  signal?: AbortSignal | undefined
  // Per-request timeout in milliseconds. The SDK raises anything under five
  // seconds to five seconds.
  timeout?: number | undefined
}

/**
 * Start a fix computation. Answers 202 with the computation's id; an
 * identical pending or running computation answers with its existing id.
 * Throws an `UpstreamHttpError` on a non-2xx response, including the 429 an
 * organization gets past its active-computation limit or its quota.
 */
export async function startFixComputation(
  config: FixesClientConfig,
  orgSlug: string,
  options: OrgFixesOptions,
): Promise<StartOrgFixComputationData> {
  const sdk = createSdk(config)
  return unwrap(
    'fix computation start',
    await callSdk('fix computation start', () =>
      sdk.startOrgFixComputation(orgSlug, options),
    ),
  )
}

/**
 * Read a fix computation's status and, once it succeeded, its result.
 * Throws an `UpstreamHttpError` on a non-2xx response.
 */
export async function getFixComputation(
  config: FixesClientConfig,
  orgSlug: string,
  computationId: string,
): Promise<OrgFixComputationData> {
  const sdk = createSdk(config)
  return unwrap(
    'fix computation status',
    await callSdk('fix computation status', () =>
      sdk.getOrgFixComputation(orgSlug, computationId),
    ),
  )
}

function createSdk(config: FixesClientConfig): SocketSdk {
  return new SocketSdk(config.authToken, {
    authScheme: 'bearer',
    // The SDK's base URL carries the `/v0/` segment; ours is the bare origin.
    baseUrl: `${config.baseUrl.replace(/\/$/u, '')}/v0/`,
    // One attempt per request. A retried start could spend another 10 quota
    // units, and the SDK would wait out a quota 429's Retry-After past the
    // tool's time budget. The tool's own polling loop does the retrying.
    retries: 0,
    ...(config.userAgent ? { userAgent: config.userAgent } : {}),
    ...(config.signal ? { signal: config.signal } : {}),
    ...(config.timeout ? { timeout: config.timeout } : {}),
  })
}

// The SDK throws on a 5xx and keeps the response on the cause.
async function callSdk<T>(label: string, call: () => Promise<T>): Promise<T> {
  try {
    return await call()
  } catch (e) {
    if (e instanceof Error && e.cause instanceof ResponseError) {
      const { response } = e.cause
      throw new UpstreamHttpError(
        response.status,
        `${label} ${response.status}: ${truncate(response.text())}`,
      )
    }
    throw e
  }
}

// A 5xx body can be a whole HTML error page; the tool text needs only its
// start.
const MAX_ERROR_BODY_LENGTH = 500

function truncate(text: string): string {
  return text.length > MAX_ERROR_BODY_LENGTH
    ? `${text.slice(0, MAX_ERROR_BODY_LENGTH)}…`
    : text
}

function unwrap<T>(
  label: string,
  result:
    | { success: true; data: T }
    | { success: false; status: number; error: string; cause?: unknown },
): T {
  if (result.success) {
    return result.data
  }
  if (result.status < 400) {
    throw new Error(result.error, { cause: result.cause })
  }
  throw new UpstreamHttpError(
    result.status,
    `${label} ${result.status}: ${result.error}`,
  )
}
