import { ResponseError, SocketSdk } from '@socketsecurity/sdk'

import { InvalidSdkTokenError, UpstreamHttpError } from './tool-outcome.mts'

export interface ToolSdkConfig {
  // The bare API origin, e.g. `https://api.socket.dev`. A trailing slash is
  // fine.
  baseUrl: string
  // Socket access token: an API key (stdio) or an OAuth access token (hosted).
  authToken: string
  userAgent?: string | undefined
  // Cancels the request, for example when an events stream closes.
  signal?: AbortSignal | undefined
  // Per-request timeout in milliseconds.
  timeout?: number | undefined
}

/**
 * Build the per-call SocketSdk a tool uses to reach the Socket API.
 *
 * - `authScheme: 'bearer'`: the SDK defaults to Basic, and OAuth access tokens
 *   are accepted only as Bearer.
 * - `baseUrl` gets the `/v0/` segment the SDK expects; ours is the bare origin.
 * - `retries: 0`: one attempt, so the agent decides whether to retry.
 */
export function createToolSdk(config: ToolSdkConfig): SocketSdk {
  config = { __proto__: null, ...config } as typeof config
  return createSocketSdk(config.authToken, {
    authScheme: 'bearer',
    baseUrl: `${config.baseUrl.replace(/\/$/u, '')}/v0/`,
    retries: 0,
    ...(config.userAgent ? { userAgent: config.userAgent } : {}),
    ...(config.signal ? { signal: config.signal } : {}),
    ...(config.timeout ? { timeout: config.timeout } : {}),
  })
}

// `@socketsecurity/sdk`'s `validateSdkApiToken` throws TypeError or Error on a
// malformed token (newlines, the retired public credential, a non-string).
// Wrap those so tool handlers can classify the call as denied.
export function createSocketSdk(
  apiToken: string,
  options: ConstructorParameters<typeof SocketSdk>[1],
): SocketSdk {
  try {
    return new SocketSdk(apiToken, options)
  } catch (error) {
    if (isSdkApiTokenError(error)) {
      throw new InvalidSdkTokenError(error)
    }
    throw error
  }
}

function isSdkApiTokenError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false
  }
  const { message } = error
  return (
    message.includes('"apiToken"') ||
    message.includes('retired public Socket API credential')
  )
}

/**
 * The SDK throws on a 5xx and keeps the response on the error's cause. Turn
 * that into an `UpstreamHttpError` labelled like the endpoint's other failures;
 * return any other error unchanged.
 */
export function unwrapSdkServerError(error: unknown, label: string): unknown {
  if (error instanceof Error && error.cause instanceof ResponseError) {
    const { response } = error.cause
    return new UpstreamHttpError(
      response.status,
      `${label} ${response.status}: ${response.text()}`,
    )
  }
  return error
}
