/**
 * @file The request-time OAuth surface: the bearer-token pipeline incoming MCP
 *   requests run through, RFC 7662 introspection with RFC 8707 audience
 *   validation, and the RFC 9728 protected-resource metadata this server
 *   publishes. Settings live in `oauth-config.mts`, discovery in
 *   `oauth-discovery.mts`.
 */

import {
  checkResourceAllowed,
  resourceUrlFromServerUrl,
} from '@modelcontextprotocol/server'
import type { AuthInfo } from '@modelcontextprotocol/server'
import { errorMessage } from '@socketsecurity/lib/errors/message'
import type { IncomingMessage, ServerResponse } from 'node:http'

import { reportServerError } from './error-reporting.mts'
import {
  getRequestHeaderValue,
  parseJsonObject,
  writeJson,
  writeOAuthChallenge,
  writeOAuthError,
} from './http.mts'
import { logger } from './logger.mts'
import {
  ALLOW_LOCAL_OAUTH,
  buildOAuthScopeParameter,
  buildResourceScopes,
  defaultOAuthConfig,
  splitScopes,
} from './oauth-config.mts'
import type { OAuthConfig } from './oauth-config.mts'
import { loadOAuthMetadata } from './oauth-discovery.mts'
import { safeHttpRequest } from './outbound-http.mts'
import { emitOAuthResourceRejection } from './tool-completion.mts'
import { getRequiredToolScopes } from './tool-scopes.mts'

export {
  buildOAuthScopeParameter,
  buildResourceScopes,
  hasAnyOAuthConfig,
  isOauthEnabled,
  resolveOAuthConfig,
  setOauthEnabled,
  SOCKET_OAUTH_REQUIRED_SCOPES,
  splitScopes,
} from './oauth-config.mts'
export type {
  OAuthAuthorizationServerMetadata,
  OAuthConfig,
} from './oauth-config.mts'
export {
  buildOAuthWellKnownUrls,
  fetchOAuthMetadataDocument,
  loadOAuthMetadata,
  validateOAuthMetadataFields,
} from './oauth-discovery.mts'

// The MCP Node adapter reads `{ auth?: AuthInfo }` off the request (no
// `| undefined`). Adding `| undefined` would satisfy our internal
// `optional-explicit-undefined` lint rule but break the structural
// match required by the SDK under `exactOptionalPropertyTypes: true`.
// Third-party shape wins.
// oxlint-disable-next-line socket/optional-explicit-undefined -- must match @modelcontextprotocol/node's AuthInfo container shape.
export type AuthenticatedRequest = IncomingMessage & { auth?: AuthInfo }

export const OAUTH_PROTECTED_RESOURCE_METADATA_PATH =
  '/.well-known/oauth-protected-resource'

// The paths that serve the protected-resource metadata. RFC 9728 §3.1 has a
// client that registered `https://host/mcp` probe the path-suffixed
// `/.well-known/oauth-protected-resource/mcp` first, so the `/mcp` alias of
// the MCP endpoint gets its suffixed form too. Every path answers with the
// same document: the canonical resource stays the origin root, because the
// issuer matches the token audience against exactly that URL. That knowingly
// departs from RFC 9728 §3.3, which wants `resource` to equal `…/mcp` here.
// The MCP TypeScript SDK accepts the root because it covers `/mcp` by path
// prefix; a client that insists on an exact match should be pointed at `/`,
// which the README documents.
const OAUTH_PROTECTED_RESOURCE_METADATA_PATHS: ReadonlySet<string> = new Set([
  OAUTH_PROTECTED_RESOURCE_METADATA_PATH,
  `${OAUTH_PROTECTED_RESOURCE_METADATA_PATH}/mcp`,
  `${OAUTH_PROTECTED_RESOURCE_METADATA_PATH}/mcp/`,
])

// Whether `pathname` serves the protected-resource metadata document.
export function isProtectedResourceMetadataPath(pathname: string): boolean {
  return OAUTH_PROTECTED_RESOURCE_METADATA_PATHS.has(pathname)
}

// Run the bearer-token validation pipeline for incoming MCP requests:
// presence check → format check → introspection → audience → expiry. Each
// failure step emits the matching RFC 6750 / RFC 7662 error. Scope checks run
// per tool call in `authorizeToolCalls`.
export async function authenticateRequest(
  req: AuthenticatedRequest,
  res: ServerResponse,
  baseUrl: URL,
  options: OAuthConfig = defaultOAuthConfig,
): Promise<{ ok: false } | { ok: true; authInfo: AuthInfo }> {
  // Both values derive from the same request base URL that
  // `buildProtectedResourceMetadata` publishes from, so the audience this
  // request is checked against is exactly the `resource` clients discover.
  const resourceMetadataUrl = getProtectedResourceMetadataUrl(baseUrl)
  const resourceIdentifier = getOAuthResourceIdentifier(baseUrl)
  const scope = buildOAuthScopeParameter(options)

  // No credentials, or credentials in a scheme this resource does not take,
  // get the bare RFC 6750 §3.1 challenge. This runs for every MCP method —
  // initialize and tools/list included — so a client learns it must sign in
  // during the connect handshake, not only at its first tools/call.
  const authHeader = getRequestHeaderValue(req.headers.authorization).trim()
  if (!authHeader) {
    writeOAuthChallenge(
      res,
      'Missing Authorization header',
      resourceMetadataUrl,
      scope,
    )
    return { ok: false }
  }

  // `authHeader` is trimmed and non-empty, so splitting on whitespace always
  // yields a non-empty first element.
  const { 0: type, 1: token, 2: extra } = authHeader.split(/\s+/u)
  if (type!.toLowerCase() !== 'bearer') {
    writeOAuthChallenge(
      res,
      "Invalid Authorization header format, expected 'Bearer TOKEN'",
      resourceMetadataUrl,
      scope,
    )
    return { ok: false }
  }
  // Exactly one credential may follow the scheme: extra text after the token
  // is malformed, not ignored.
  if (!token || extra !== undefined) {
    writeOAuthError(
      res,
      401,
      'invalid_request',
      "Invalid Authorization header format, expected 'Bearer TOKEN'",
      resourceMetadataUrl,
      scope,
    )
    return { ok: false }
  }

  let authInfo: AuthInfo | undefined
  try {
    authInfo = await verifyAccessToken(token, resourceIdentifier, options)
  } catch (e) {
    logger.error(`Token verification failed: ${errorMessage(e)}`)
    reportServerError(e, { source: 'oauth_verify' })
    writeJson(res, 500, {
      error: 'server_error',
      error_description: 'Token verification failed',
    })
    return { ok: false }
  }

  if (!authInfo) {
    writeOAuthError(
      res,
      401,
      'invalid_token',
      'Invalid or expired token',
      resourceMetadataUrl,
      scope,
    )
    return { ok: false }
  }

  if (
    typeof authInfo.expiresAt === 'number' &&
    authInfo.expiresAt <= Date.now() / 1000
  ) {
    writeOAuthError(
      res,
      401,
      'invalid_token',
      'Token has expired',
      resourceMetadataUrl,
      scope,
    )
    return { ok: false }
  }

  // Scopes are not checked here. A valid token may hold any subset of the
  // resource's scopes and still run initialize, tools/list and the tools that
  // need none; `authorizeToolCalls` checks each tool's scopes once the body
  // is read.
  req.auth = authInfo
  return {
    ok: true,
    authInfo,
  }
}

// Check a parsed JSON-RPC body's tool calls against the token's scopes, before
// the MCP handler runs and before any response header or SSE stream starts.
// A token missing a scope gets an RFC 6750 §3.1 HTTP 403 `insufficient_scope`
// challenge, which is what starts step-up authorization in MCP clients; a
// JSON-RPC error inside a 200 would not. `scope` names every scope the calls
// need plus the advertised scopes the token already holds, so a client that
// asks for exactly that set (VS Code does) keeps what it had. A token that
// already holds an issuer's base set therefore passes that issuer's sign-in
// check on step-up; an older, narrower grant still needs a fresh sign-in. A
// batch is answered as one: if any call in it lacks a scope, the whole batch
// gets the 403.
//
// `baseUrl` must be the one `authenticateRequest` checked the token's audience
// against. A host spoofed through X-Forwarded-Host never gets this far with a
// valid token, so the challenge's resource_metadata names the real resource.
// Returns false after writing the 403.
export function authorizeToolCalls(
  res: ServerResponse,
  authInfo: AuthInfo,
  body: unknown,
  baseUrl: URL,
  options: OAuthConfig = defaultOAuthConfig,
): boolean {
  const resourceScopes = buildResourceScopes(options)
  const requiredScopes = getRequiredToolScopes(body, resourceScopes)
  const missingScopes = requiredScopes.filter(
    required => !authInfo.scopes.includes(required),
  )
  if (missingScopes.length === 0) {
    return true
  }
  writeOAuthError(
    res,
    403,
    'insufficient_scope',
    `Missing required scopes: ${missingScopes.join(', ')}`,
    getProtectedResourceMetadataUrl(baseUrl),
    resourceScopes
      .filter(
        scope =>
          requiredScopes.includes(scope) || authInfo.scopes.includes(scope),
      )
      .join(' '),
  )
  return false
}

// RFC 9728 protected-resource metadata. `authorization_servers` publishes the
// CONFIGURED issuer: discovery has already refused any document whose own
// `issuer` differs, so config and document agree and sourcing from config
// makes that invariant plain. `bearer_methods_supported` names only `header`
// because the Authorization header is the sole form this server reads.
export function buildProtectedResourceMetadata(
  baseUrl: URL,
  options: OAuthConfig = defaultOAuthConfig,
): Record<string, unknown> {
  return {
    resource: getOAuthResourceIdentifier(baseUrl).href,
    authorization_servers: [options.issuer],
    scopes_supported: buildResourceScopes(options),
    bearer_methods_supported: ['header'],
    resource_name: 'Socket MCP Server',
  }
}

// The RFC 8707 resource identifier this server answers for. Derived from the
// request's base URL so it matches the `resource` value
// `buildProtectedResourceMetadata` publishes — the audience check and the
// published identifier cannot drift because they call the same function.
export function getOAuthResourceIdentifier(baseUrl: URL): URL {
  return resourceUrlFromServerUrl(new URL('/', baseUrl))
}

// URL clients should hit (advertised in WWW-Authenticate) to learn the
// resource metadata.
export function getProtectedResourceMetadataUrl(baseUrl: URL): string {
  return new URL(OAUTH_PROTECTED_RESOURCE_METADATA_PATH, baseUrl).href
}

// Whether one `aud` entry names this resource server. An audience that is not
// a URL at all can never match a URL resource identifier, so an unparseable
// value fails closed rather than throwing.
export function isOAuthAudienceAllowed(
  audience: string,
  resourceIdentifier: URL,
): boolean {
  try {
    return checkResourceAllowed({
      requestedResource: audience,
      configuredResource: resourceIdentifier,
    })
  } catch {
    return false
  }
}

// Read the RFC 7662 `aud` claim, which is a single string or an array of
// strings, into a list of non-empty audience values.
export function splitTokenAudience(audience: unknown): string[] {
  if (typeof audience === 'string') {
    return audience.trim() ? [audience] : []
  }
  if (Array.isArray(audience)) {
    return audience.filter(
      (value): value is string =>
        typeof value === 'string' && Boolean(value.trim()),
    )
  }
  return []
}

// RFC 7662 token introspection — POST the bearer token to the upstream
// introspection endpoint using HTTP Basic auth for the introspection
// client. Returns AuthInfo on `active:true` whose audience names
// `resourceIdentifier`, undefined on anything else.
export async function verifyAccessToken(
  token: string,
  resourceIdentifier: URL,
  options: OAuthConfig = defaultOAuthConfig,
): Promise<AuthInfo | undefined> {
  const oauthMetadata = await loadOAuthMetadata(options)
  if (!oauthMetadata) {
    throw new Error('OAuth is not configured for this server')
  }

  // The introspection endpoint comes from the issuer's metadata response — a
  // malicious/MITM'd issuer could point it at an internal host. SSRF-guard it
  // before sending the bearer token there: the URL, the address it resolves
  // to (pinned for the connection), and no redirects, since a redirect would
  // carry the token and the client secret somewhere unvetted.
  const response = await safeHttpRequest(oauthMetadata.introspection_endpoint, {
    label: 'OAuth introspection_endpoint',
    allowLocalhost: ALLOW_LOCAL_OAUTH,
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      authorization: `Basic ${Buffer.from(`${options.introspectionClientId}:${options.introspectionClientSecret}`).toString('base64')}`,
    },
    body: new URLSearchParams({ token }).toString(),
  })
  const responseText = response.text()

  if (!response.ok) {
    throw new Error(
      `Token introspection failed with status ${response.status}: ${responseText}`,
    )
  }

  const introspection = parseJsonObject(responseText, 'Token introspection')
  if (!introspection['active']) {
    return undefined
  }

  // RFC 8707 §2 / MCP: an active token must name this resource as an audience.
  const audiences = splitTokenAudience(introspection['aud'])
  if (audiences.length === 0) {
    emitOAuthResourceRejection('missing_audience')
    logger.warn(
      `Rejected an active token carrying no usable "aud" claim. Where: introspection of a request for ${resourceIdentifier.href}. Saw no audience, wanted one naming this resource. Fix: authorize again with resource=${resourceIdentifier.href}.`,
    )
    return undefined
  } else if (
    !audiences.some(audience =>
      isOAuthAudienceAllowed(audience, resourceIdentifier),
    )
  ) {
    emitOAuthResourceRejection('resource_mismatch')
    logger.warn(
      `Rejected a token minted for another resource. Where: introspection of a request for ${resourceIdentifier.href}. Saw aud=[${audiences.join(', ')}], wanted ${resourceIdentifier.href}. Fix: request the token with resource=${resourceIdentifier.href}.`,
    )
    return undefined
  }

  // Resolve the token's expiry from the introspection `exp` claim. A
  // genuinely absent `exp` means a non-expiring token, left off the
  // returned AuthInfo. But a PRESENT-yet-malformed `exp` — a string that
  // doesn't parse, an object, NaN — must fail CLOSED: silently dropping it
  // would treat the token as never-expiring, so a buggy/compromised
  // introspection endpoint could hand out tokens that never age out.
  const rawExp = introspection['exp']
  let expiresAt: number | undefined
  if (rawExp !== undefined && rawExp !== null) {
    const parsed = typeof rawExp === 'number' ? rawExp : Number(rawExp)
    if (!Number.isFinite(parsed)) {
      return undefined
    }
    expiresAt = parsed
  }

  return {
    token,
    clientId:
      typeof introspection['client_id'] === 'string'
        ? introspection['client_id']
        : 'unknown',
    scopes: splitScopes(introspection['scope']),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    resource: resourceIdentifier,
    extra: introspection,
  }
}
