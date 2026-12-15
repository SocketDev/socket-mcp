import { ResponseError, SocketSdk } from '@socketsecurity/sdk'

import { UpstreamHttpError } from './tool-outcome.mts'

type AlertsListQuery = NonNullable<Parameters<SocketSdk['getOrgAlertsList']>[1]>

export interface FetchAlertsConfig {
  baseUrl: string
  orgSlug: string
  // Query parameters as the API names them, e.g. `filters.alertSeverity`,
  // `per_page`, `startAfterCursor`. Leave a key out rather than setting it to
  // undefined.
  query?: Record<string, string | number> | undefined
  userAgent?: string | undefined
  // Socket access token, sent as `Authorization: Bearer <token>`.
  authToken: string
  // Cancels the request, for example when an events stream closes.
  signal?: AbortSignal | undefined
  // Per-request timeout in milliseconds.
  timeout?: number | undefined
}

/**
 * Fetch the latest alerts for an organization via the Socket SDK's
 * `getOrgAlertsList()` (`GET /v0/orgs/{org_slug}/alerts`). Returns the parsed
 * JSON body untouched. Throws an `UpstreamHttpError` on a non-2xx response.
 */
export async function fetchAlerts(config: FetchAlertsConfig): Promise<unknown> {
  config = { __proto__: null, ...config } as typeof config
  const sdk = new SocketSdk(config.authToken, {
    authScheme: 'bearer',
    // The SDK's base URL carries the `/v0/` segment; ours is the bare origin.
    baseUrl: `${config.baseUrl.replace(/\/$/u, '')}/v0/`,
    // One attempt, as before the SDK: the agent decides whether to retry.
    retries: 0,
    ...(config.userAgent ? { userAgent: config.userAgent } : {}),
    ...(config.signal ? { signal: config.signal } : {}),
    ...(config.timeout ? { timeout: config.timeout } : {}),
  })

  let result
  try {
    result = await sdk.getOrgAlertsList(
      config.orgSlug,
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the SDK's option type lacks `filters.artifactType` and `filters.artifactName`, which the API accepts and the SDK forwards; socket-sdk-js adds them in Linear SURF-2404.
      config.query as AlertsListQuery | undefined,
    )
  } catch (e) {
    // The SDK throws on a 5xx and keeps the response on the cause.
    if (e instanceof Error && e.cause instanceof ResponseError) {
      const { response } = e.cause
      throw new UpstreamHttpError(
        response.status,
        `alerts endpoint ${response.status}: ${response.text()}`,
      )
    }
    throw e
  }
  if (!result.success) {
    if (result.status < 400) {
      throw new Error(result.error, { cause: result.cause })
    }
    throw new UpstreamHttpError(
      result.status,
      `alerts endpoint ${result.status}: ${result.error}`,
    )
  }
  return result.data
}
