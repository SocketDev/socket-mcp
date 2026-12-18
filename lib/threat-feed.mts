import { createToolSdk, unwrapSdkServerError } from './socket-sdk.mts'
import { UpstreamHttpError } from './tool-outcome.mts'

export interface FetchThreatFeedConfig {
  baseUrl: string
  orgSlug: string
  // Query parameters as the API names them, e.g. `filter`, `per_page`,
  // `startAfterCursor`. Leave a key out rather than setting it to undefined.
  query?: Record<string, string | number | boolean> | undefined
  userAgent?: string | undefined
  // Socket access token, sent as `Authorization: Bearer <token>`.
  authToken: string
  // Cancels the request, for example when an events stream closes.
  signal?: AbortSignal | undefined
  // Per-request timeout in milliseconds.
  timeout?: number | undefined
}

/**
 * Fetch threat-feed items for an organization via the Socket SDK's
 * `getOrgThreatFeedItems()` (`GET /v0/orgs/{org_slug}/threat-feed`). Returns
 * the parsed JSON body untouched. Throws an `UpstreamHttpError` on a non-2xx
 * response.
 */
export async function fetchThreatFeed(
  config: FetchThreatFeedConfig,
): Promise<unknown> {
  config = { __proto__: null, ...config } as typeof config
  const sdk = createToolSdk(config)

  let result
  try {
    result = await sdk.getOrgThreatFeedItems(config.orgSlug, config.query)
  } catch (e) {
    throw unwrapSdkServerError(e, 'threat-feed endpoint')
  }
  if (!result.success) {
    if (result.status < 400) {
      throw new Error(result.error, { cause: result.cause })
    }
    throw new UpstreamHttpError(
      result.status,
      `threat-feed endpoint ${result.status}: ${result.error}`,
    )
  }
  return result.data
}
