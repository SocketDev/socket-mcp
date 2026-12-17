import { ResponseError, SocketSdk } from '@socketsecurity/sdk'

import { UpstreamHttpError } from './tool-outcome.mts'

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
  return new SocketSdk(config.authToken, {
    authScheme: 'bearer',
    baseUrl: `${config.baseUrl.replace(/\/$/u, '')}/v0/`,
    retries: 0,
    ...(config.userAgent ? { userAgent: config.userAgent } : {}),
    ...(config.signal ? { signal: config.signal } : {}),
    ...(config.timeout ? { timeout: config.timeout } : {}),
  })
}

/**
 * The SDK throws on a 5xx and keeps the response on the error's cause. Turn
 * that into an `UpstreamHttpError` labelled like the endpoint's other failures;
 * return any other error unchanged.
 */
export function unwrapSdkServerError(
  error: unknown,
  label: string,
  // Appended after the status, e.g. ` for <url>`.
  detail = '',
): unknown {
  if (error instanceof Error && error.cause instanceof ResponseError) {
    const { response } = error.cause
    return new UpstreamHttpError(
      response.status,
      `${label} ${response.status}${detail}: ${response.text()}`,
    )
  }
  return error
}
