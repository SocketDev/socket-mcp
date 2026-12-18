import type { SocketSdk } from '@socketsecurity/sdk'

import { createToolSdk, unwrapSdkServerError } from './socket-sdk.mts'
import { UpstreamHttpError } from './tool-outcome.mts'

export type AlertsListQuery = NonNullable<
  Parameters<SocketSdk['getOrgAlertsList']>[1]
>

export interface FetchAlertsConfig {
  baseUrl: string
  orgSlug: string
  // Query parameters as the API names them, e.g. `filters.alertSeverity`,
  // `per_page`, `startAfterCursor`. Leave a key out rather than setting it to
  // undefined.
  query?: AlertsListQuery | undefined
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
  const sdk = createToolSdk(config)

  let result
  try {
    result = await sdk.getOrgAlertsList(config.orgSlug, config.query)
  } catch (e) {
    throw unwrapSdkServerError(e, 'alerts endpoint')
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
