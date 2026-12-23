// The endpoints that answer without an MCP credential, split by the trust
// stage they belong to rather than gathered behind one entry point.
//
// Two dispatchers, not one, because the stages are genuinely different.
// `/health` answers BEFORE origin validation so a container probe needs no
// origin configuration, while the metadata and challenge probes answer after
// CORS and before authentication. Collapsing them into a single dispatcher
// would either move a route across that boundary or take a stage flag, and
// the boundary is the part worth keeping legible.
//
// Each dispatcher reports whether it answered, so the caller's routing spine
// stays a list of `if (…) return` steps.
import { errorMessage } from '@socketsecurity/lib/errors/message'
import type { IncomingMessage, ServerResponse } from 'node:http'

import {
  isAppsChallengeRequest,
  writeAppsChallenge,
} from './apps-challenge.mts'
import { getRequestBaseUrl, writeJson } from './http.mts'
import { logger } from './logger.mts'
import {
  buildProtectedResourceMetadata,
  isOauthEnabled,
  isProtectedResourceMetadataPath,
  loadOAuthMetadata,
} from './oauth.mts'
import { VERSION } from './version.mts'

/**
 * Answer the unauthenticated routes that run after origin validation and CORS
 * but before authentication, and report whether the response was written.
 *
 * Both probes here are issued by a third party that holds no credential: the
 * OAuth client reading protected-resource metadata, and the OpenAI plugin
 * portal verifying domain control. Placing them behind authentication would
 * make them unanswerable.
 */
export async function dispatchPublicRoute(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  port: number,
): Promise<boolean> {
  if (
    isAppsChallengeRequest(req.method, pathname) &&
    writeAppsChallenge(res, req.method)
  ) {
    return true
  }
  return await writeOauthMetadata(
    res,
    req.method,
    pathname,
    getRequestBaseUrl(req, port),
  )
}

/**
 * Answer the routes that run before origin validation, and report whether the
 * response was written.
 *
 * Only `/health` qualifies: a Kubernetes or Docker probe reaches the server
 * without an `Origin` header and without per-deployment origin configuration,
 * so requiring either would make a healthy server look unhealthy. The handler
 * reads no request state beyond the method and path and exposes nothing an
 * unauthorized caller could not already learn from the server banner. Any
 * method other than `GET` or `HEAD` is answered `405` here, still ahead of
 * origin validation, so the path never falls through to the MCP routes.
 */
export function dispatchUnvalidatedRoute(
  res: ServerResponse,
  method: string | undefined,
  pathname: string,
): boolean {
  if (pathname !== '/health') {
    return false
  }
  if (rejectNonReadMethod(res, method)) {
    return true
  }
  writeJson(res, 200, {
    status: 'healthy',
    service: 'socket-mcp',
    version: VERSION,
    timestamp: new Date().toISOString(),
  })
  return true
}

/**
 * Answer the RFC 9728 protected-resource metadata probe, at the root path or
 * its `/mcp` path-suffixed form, and report whether the response was written.
 * Returns false on a deployment with OAuth off, or for any other path, leaving
 * the caller to continue routing. The document is read-only, so a method other
 * than `GET` or `HEAD` is answered `405` before any issuer discovery runs.
 */
export async function writeOauthMetadata(
  res: ServerResponse,
  method: string | undefined,
  pathname: string,
  baseUrl: URL,
): Promise<boolean> {
  if (!isOauthEnabled() || !isProtectedResourceMetadataPath(pathname)) {
    return false
  }
  if (rejectNonReadMethod(res, method)) {
    return true
  }
  // Discovery rejects when the issuer is unreachable or serves no usable
  // metadata. Answering from the catch keeps a down issuer from becoming an
  // unhandled rejection, which would hang the request and take the process
  // with it.
  try {
    await loadOAuthMetadata()
  } catch (error) {
    logger.error(`OAuth metadata discovery failed: ${errorMessage(error)}`)
    writeJson(res, 500, {
      error: 'server_error',
      error_description: 'OAuth metadata is unavailable',
    })
    return true
  }
  writeJson(res, 200, buildProtectedResourceMetadata(baseUrl))
  return true
}

// The read-only routes answer `GET` and `HEAD` and nothing else. Writes the
// RFC 9110 `405` with its required `Allow` header and reports true when the
// method is anything else, so a caller can `return true` straight after.
function rejectNonReadMethod(
  res: ServerResponse,
  method: string | undefined,
): boolean {
  if (method === 'GET' || method === 'HEAD') {
    return false
  }
  writeJson(
    res,
    405,
    { error: 'method_not_allowed', error_description: 'Method not allowed' },
    { Allow: 'GET, HEAD' },
  )
  return true
}
