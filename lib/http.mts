import { isIP } from 'node:net'
import readline from 'node:readline'
import type { IncomingMessage, ServerResponse } from 'node:http'

import { errorMessage } from '@socketsecurity/lib/errors/message'

import { getTrustProxy } from './env.mts'
import { logger } from './logger.mts'
import { classifyAddress, isLocalhostName } from './outbound-address.mts'
import { buildMcpUserAgent } from './user-agent.mts'

// Trust forwarded headers only when an operator has explicitly opted in by
// setting TRUST_PROXY=true. Without this gate, any client could spoof
// X-Forwarded-Host / X-Forwarded-Proto and influence OAuth metadata URLs.
// Resolved via the shared helper so the env-var name + parse
// semantics stay consistent across the application.
export const TRUST_PROXY: boolean = getTrustProxy()

/**
 * SSRF + transport guard for operator/issuer-supplied URLs (the OAuth issuer +
 * the introspection endpoint advertised in its metadata). Rejects non-HTTP(S)
 * schemes, IP literals outside public unicast (loopback, private, link-local,
 * CGNAT, multicast, reserved, IPv4-mapped forms of those), `localhost` and
 * `*.localhost`, and cleartext `http:` on a public host — those URLs carry the
 * caller's bearer token and this server's introspection client secret, so a
 * malicious or MITM'd OAuth server must not be able to pivot into internal
 * services (cloud metadata, redis, etc) or read those credentials off the wire.
 * `allowLocalhost` opens the gate for `localhost`/127.0.0.1, over either
 * scheme, in local-stack development only.
 *
 * This checks the URL only. A hostname can still resolve to an internal
 * address, so send the request with `safeHttpRequest` (outbound-http.mts),
 * which vets and pins the resolved address and re-checks every redirect.
 */
export function assertSafeHttpUrl(
  rawUrl: string,
  label: string,
  allowLocalhost = false,
): URL {
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    throw new Error(`${label} is not a valid URL: ${rawUrl}`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`${label} must be http(s): ${rawUrl}`)
  }
  const host = url.hostname.toLowerCase().replace(/\.$/u, '')
  const address = host.replace(/^\[|\]$/gu, '')
  const isLocal =
    isLocalhostName(host) || address === '127.0.0.1' || address === '::1'
  if (isLocal && allowLocalhost) {
    return url
  }
  // An IP literal is judged here once and for all; a hostname is judged again
  // on every connection, against what it resolves to (see outbound-http.mts).
  const reason = isLocalhostName(host)
    ? 'localhost'
    : isIP(address)
      ? classifyAddress(address)
      : undefined
  if (reason) {
    throw new Error(
      `${label} resolves to a private/loopback host and is refused (${reason}): ${rawUrl}`,
    )
  }
  if (url.protocol !== 'https:') {
    throw new Error(
      `${label} must use https on a public host. Saw ${url.protocol}// in ${rawUrl}, wanted https://. Fix: point it at an https URL, or run the local stack on localhost with SOCKET_DEBUG=true.`,
    )
  }
  return url
}

// Assemble a `Bearer` WWW-Authenticate value from the leading auth-params,
// then the RFC 9728 resource_metadata URL and the RFC 6750 scope list.
export function buildBearerChallenge(
  parts: string[],
  resourceMetadataUrl: string | undefined,
  scope: string | undefined,
): string {
  const params = [...parts]
  if (resourceMetadataUrl) {
    params.push(`resource_metadata="${resourceMetadataUrl}"`)
  }
  if (scope) {
    params.push(`scope="${scope}"`)
  }
  return params.length > 0 ? `Bearer ${params.join(', ')}` : 'Bearer'
}

// Build request headers for the JSON REST endpoints (alerts, organizations,
// threat-feed, file-list): `accept: application/json` plus optional user-agent,
// bearer token, and caller extra headers. Shared so the four data modules
// don't each re-spell the same header-assembly block.
export function buildJsonApiHeaders(config: {
  userAgent?: string | undefined
  authToken?: string | undefined
  extraHeaders?: Record<string, string> | undefined
}): Record<string, string> {
  config = { __proto__: null, ...config } as typeof config
  const headers: Record<string, string> = { accept: 'application/json' }
  if (config.userAgent) {
    headers['user-agent'] = config.userAgent
  }
  if (config.authToken) {
    headers['authorization'] = `Bearer ${config.authToken}`
  }
  if (config.extraHeaders) {
    Object.assign(headers, config.extraHeaders)
  }
  return headers
}

// Build the Socket API request headers carrying the optional bearer token.
// The Accept header pins NDJSON so the depscore handler can stream rows
// instead of buffering a full JSON document.
export function buildSocketHeaders(
  accessToken?: string | undefined,
  userAgent = buildMcpUserAgent(),
): Record<string, string> {
  return {
    'user-agent': userAgent,
    accept: 'application/x-ndjson',
    'content-type': 'application/json',
    ...(accessToken ? { authorization: `Bearer ${accessToken}` } : {}),
  }
}

// Prompt for a Socket API token interactively. Only viable in HTTP mode —
// stdio mode's stdin is the MCP protocol channel.
export async function getApiKeyInteractively(): Promise<string> {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stderr,
  })

  const apiKey = await new Promise<string>(resolve => {
    rl.question(
      'Please enter your Socket API key: ',
      (answer: string | PromiseLike<string>) => {
        rl.close()
        resolve(answer)
      },
    )
  })

  if (!apiKey) {
    logger.error('No API key provided')
    process.exit(1)
  }

  return apiKey
}

// Comma-separated forwarded headers (e.g. X-Forwarded-For) list multiple
// hops; the originating client is the first entry.
export function getForwardedHeaderValue(
  header: string | string[] | undefined,
): string {
  return getRequestHeaderValue(header).split(',', 1)[0]?.trim() || ''
}

// Compose the public base URL of the incoming request. When TRUST_PROXY
// is enabled, X-Forwarded-Host / X-Forwarded-Proto override the request's
// observed host and protocol; otherwise they are ignored to prevent
// spoofing.
export function getRequestBaseUrl(
  req: IncomingMessage,
  fallbackPort: number,
  trustProxy: boolean = TRUST_PROXY,
): URL {
  const forwardedProto = trustProxy
    ? getForwardedHeaderValue(req.headers['x-forwarded-proto']).toLowerCase()
    : ''
  const forwardedHostRaw = trustProxy
    ? getForwardedHeaderValue(req.headers['x-forwarded-host'])
    : ''
  // Even under TRUST_PROXY, only accept a bare host[:port] from
  // X-Forwarded-Host — reject anything carrying a scheme, userinfo, path, or
  // multiple comma-joined hosts, so a poisoned header can't smuggle a
  // different origin into the OAuth metadata URLs.
  const forwardedHost = /^[a-z0-9.-]+(?::\d+)?$/iu.test(forwardedHostRaw)
    ? forwardedHostRaw
    : ''
  const host =
    forwardedHost ||
    getRequestHeaderValue(req.headers.host).trim() ||
    `localhost:${fallbackPort}`
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Node's TLSSocket adds `encrypted`; probing it through a structural cast is the standard HTTPS detection.
  const socketWithTls = req.socket as { encrypted?: boolean | undefined }
  const protocol =
    forwardedProto === 'http' || forwardedProto === 'https'
      ? forwardedProto
      : socketWithTls.encrypted
        ? 'https'
        : 'http'

  return new URL(`${protocol}://${host}/`)
}

// Pull a single value out of a header that Node represents as
// string | string[] | undefined. Node yields an array for duplicated
// headers; we take the first.
export function getRequestHeaderValue(
  header: string | string[] | undefined,
): string {
  if (Array.isArray(header)) {
    return header[0] || ''
  }

  return header || ''
}

// HTTPS anywhere, or cleartext HTTP to this machine only (local test servers).
export function isSecureOrLoopback(url: URL): boolean {
  return (
    url.protocol === 'https:' ||
    (url.protocol === 'http:' && isLoopbackHost(url.hostname))
  )
}

// Parse a response body that must be a JSON object — not an array, not a
// primitive. Throws a contextual error pointing at the upstream caller.
export function parseJsonObject(
  responseText: string,
  context: string,
): Record<string, unknown> {
  try {
    const parsed = JSON.parse(responseText)

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('expected a JSON object')
    }

    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- JSON.parse returns any; the asserted record type is the loosest object view and every field read is type-guarded at use.
    return parsed as Record<string, unknown>
  } catch (error) {
    throw new Error(`${context} returned invalid JSON: ${errorMessage(error)}`)
  }
}

// Helper for emitting JSON HTTP responses with a consistent Content-Type
// and optional extra headers (used by writeOAuthError to attach
// WWW-Authenticate).
export function writeJson(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json',
    ...headers,
  })
  res.end(JSON.stringify(body))
}

// RFC 6750 §3.1: when a request carries no usable credentials at all — no
// Authorization header, or a scheme other than Bearer — the challenge SHOULD
// NOT carry an error code. The bare `Bearer resource_metadata=…, scope=…`
// form is the MCP authorization spec's "authentication required" signal:
// clients that only start sign-in for a challenge on the connect handshake
// (initialize / tools/list) key on exactly this. The JSON body still names the
// problem for a human reading the response.
export function writeOAuthChallenge(
  res: ServerResponse,
  message: string,
  resourceMetadataUrl?: string | undefined,
  scope?: string | undefined,
): void {
  writeJson(
    res,
    401,
    {
      error: 'invalid_request',
      error_description: message,
    },
    {
      'WWW-Authenticate': buildBearerChallenge([], resourceMetadataUrl, scope),
    },
  )
}

// RFC 6750 §3 OAuth error responses: the JSON body carries
// error / error_description and the WWW-Authenticate header signals the
// realm, the optional resource_metadata URL for discovery, and the optional
// `scope` parameter. `scope` is a space-delimited list of scopes: on a 401 it
// is every scope the resource advertises, and on an `insufficient_scope` 403
// it is every scope the called tools need plus the advertised scopes the token
// already holds, which tells the client what to ask for in a step-up
// authorization request.
export function writeOAuthError(
  res: ServerResponse,
  statusCode: number,
  errorCode: string,
  message: string,
  resourceMetadataUrl?: string | undefined,
  scope?: string | undefined,
): void {
  writeJson(
    res,
    statusCode,
    {
      error: errorCode,
      error_description: message,
    },
    {
      'WWW-Authenticate': buildBearerChallenge(
        [`error="${errorCode}"`, `error_description="${message}"`],
        resourceMetadataUrl,
        scope,
      ),
    },
  )
}

function isLoopbackHost(hostname: string): boolean {
  if (isLocalhostName(hostname)) {
    return true
  }
  const host = hostname.toLowerCase().replace(/\.$/u, '')
  const address = host.replace(/^\[|\]$/gu, '')
  if (isIP(address) === 4) {
    return Number.parseInt(address.split('.')[0]!, 10) === 127
  }
  return address === '::1'
}
