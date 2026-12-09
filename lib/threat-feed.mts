import { ResponseError, SocketSdk } from '@socketsecurity/sdk'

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
  const sdk = new SocketSdk(config.authToken, {
    authScheme: 'bearer',
    // The SDK's base URL carries the `/v0/` segment; ours is the bare origin.
    baseUrl: `${config.baseUrl.replace(/\/$/u, '')}/v0/`,
    // One attempt, as before the SDK: the agent decides whether to retry.
    retries: 0,
    ...(config.userAgent ? { userAgent: config.userAgent } : {}),
  })

  let result
  try {
    result = await sdk.getOrgThreatFeedItems(config.orgSlug, config.query)
  } catch (e) {
    // The SDK throws on a 5xx and keeps the response on the cause.
    if (e instanceof Error && e.cause instanceof ResponseError) {
      const { response } = e.cause
      throw new UpstreamHttpError(
        response.status,
        `threat-feed endpoint ${response.status}: ${response.text()}`,
      )
    }
    throw e
  }
  if (!result.success) {
    throw new UpstreamHttpError(
      result.status,
      `threat-feed endpoint ${result.status}: ${result.error}`,
    )
  }
  return result.data
}
