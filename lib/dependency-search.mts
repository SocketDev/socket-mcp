import { createToolSdk, unwrapSdkServerError } from './socket-sdk.mts'
import { UpstreamHttpError } from './tool-outcome.mts'

export interface SearchDependenciesConfig {
  baseUrl: string
  // The JSON body as the API names it. Leave a key out rather than setting it
  // to undefined.
  body: { purls: string[]; limit?: number; offset?: number }
  userAgent?: string | undefined
  // Socket access token, sent as `Authorization: Bearer <token>`. The API
  // searches the organization this token belongs to.
  authToken: string
}

/**
 * Find where the token's organization uses the given packages via the Socket
 * SDK's `searchDependencies()` (`POST /v0/dependencies/search`). Returns the
 * parsed JSON body untouched. Throws an `UpstreamHttpError` on a non-2xx
 * response.
 */
export async function searchDependencies(
  config: SearchDependenciesConfig,
): Promise<unknown> {
  config = { __proto__: null, ...config } as typeof config
  const sdk = createToolSdk(config)

  let result
  try {
    result = await sdk.searchDependencies(config.body)
  } catch (e) {
    throw unwrapSdkServerError(e, 'dependencies search endpoint')
  }
  if (!result.success) {
    if (result.status < 400) {
      throw new Error(result.error, { cause: result.cause })
    }
    throw new UpstreamHttpError(
      result.status,
      `dependencies search endpoint ${result.status}: ${result.error}`,
    )
  }
  return result.data
}
