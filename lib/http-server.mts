// HTTP transport module: request routing, the post-body size guard, and the
// per-request auth handoff — the cohesive request path that reads
// top-to-bottom. Origin/CORS/Accept-header validation lives in
// http-origin.mts, and the endpoints that answer without an MCP credential
// live in http-public-routes.mts.
import { toNodeHandler } from '@modelcontextprotocol/node'
import type { NodeMcpRequestHandler } from '@modelcontextprotocol/node'
import {
  createMcpHandler,
  MissingRequiredClientCapabilityError,
  UnsupportedProtocolVersionError,
} from '@modelcontextprotocol/server'
import { errorMessage } from '@socketsecurity/lib/errors/message'
import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isIPv4, isIPv6 } from 'node:net'
import { DEFAULT_MCP_HOST } from './env.mts'
import { reportServerError } from './error-reporting.mts'
import { mcpNameRejection } from './events.mts'
import type { ServerErrorReport } from './error-reporting.mts'
import { createConfiguredServer } from './server.mts'
import { releaseToolCompletionChannel } from './tool-completion.mts'
import {
  getRequestBaseUrl,
  getRequestHeaderValue,
  writeJson,
  writeOAuthChallenge,
} from './http.mts'
import {
  patchAcceptHeader,
  validateOriginAndHost,
  writeCorsHeaders,
} from './http-origin.mts'
import {
  dispatchPublicRoute,
  dispatchUnvalidatedRoute,
} from './http-public-routes.mts'
import { logger } from './logger.mts'
import {
  authenticateRequest,
  authorizeToolCalls,
  isOauthEnabled,
} from './oauth.mts'
import type { AuthenticatedRequest } from './oauth.mts'
import { VERSION } from './version.mts'

// Cap the buffered request body. readPostBody accumulates the whole body
// in memory before JSON.parse, so an unbounded body is a single-request
// heap-exhaustion DoS — reachable on the HTTP transport before auth. 4 MB
// is far above any legitimate MCP JSON-RPC frame.
const MAX_POST_BODY_BYTES = 4 * 1024 * 1024

// The paths the MCP endpoint answers on. `/` is canonical; `/mcp` is the path
// many clients register by habit, so it is served too rather than answered
// with a 404. Both share one handler, one auth pipeline and one canonical
// OAuth resource (the origin root).
const MCP_ENDPOINT_PATHS: ReadonlySet<string> = new Set(['/', '/mcp', '/mcp/'])

// Thrown by readPostBody when the body exceeds MAX_POST_BODY_BYTES, so the
// caller can answer 413 instead of a generic 500.
export class PayloadTooLargeError extends Error {
  constructor(limitBytes: number) {
    super(`Request body exceeds the ${limitBytes}-byte limit`)
    this.name = 'PayloadTooLargeError'
  }
}

// The 401 description a non-OAuth deployment answers when a request carries
// no usable Socket API token.
export const API_TOKEN_REQUIRED_MSG =
  "Missing Socket API token. Send your own Socket API token as 'Authorization: Bearer <token>'."

// Non-OAuth HTTP mode: forward a client-supplied Socket API key (sent as
// `Authorization: Bearer <token>`) to the tool layer via `req.auth`, so tools
// act on the caller's behalf. Answers whether a token was applied; a missing
// or malformed header leaves `req.auth` unset, and `routeRequest` refuses the
// request. The deploy's static key is never used on a caller's behalf.
export function applyClientApiKey(req: AuthenticatedRequest): boolean {
  const authHeader = getRequestHeaderValue(req.headers.authorization).trim()
  if (!authHeader) {
    return false
  }
  // `authHeader` is trimmed and non-empty, so splitting on whitespace always
  // yields a non-empty first element. Exactly one credential may follow the
  // scheme: extra text after the token is malformed, not ignored.
  const { 0: type, 1: token, 2: extra } = authHeader.split(/\s+/u)
  if (type!.toLowerCase() !== 'bearer' || !token || extra !== undefined) {
    return false
  }
  req.auth = { token, clientId: 'socket-api-key', scopes: [] }
  return true
}

// Build one request's last-resort rejection handler. A `routeRequest`
// rejection would otherwise be unhandled, which hangs the client and ends the
// process under Node's default rejection policy — one request must never take
// the server down. Once headers are out the status is already committed, so
// the only move left is closing the response.
export function createRouteFailureHandler(
  res: ServerResponse,
  req?: AuthenticatedRequest | undefined,
): (error: unknown) => void {
  return error => {
    logger.error(`Unhandled request failure: ${errorMessage(error)}`)
    reportServerError(error, {
      source: 'http_route',
      ...requestReportContext(req),
    })
    if (!res.headersSent) {
      writeJson(res, 500, {
        jsonrpc: '2.0',
        error: { code: -32_603, message: 'Internal server error' },
        id: undefined,
      })
      return
    }
    res.end()
  }
}

// The Node adapter's `onerror` sink. Reached when the adapter itself fails
// around an exchange — a mid-response socket abort, a transport-level write
// error — rather than inside a tool.
export function handleMcpAdapterError(error: unknown): void {
  logger.error(`MCP adapter failed: ${errorMessage(error)}`)
  reportServerError(error, { source: 'mcp_adapter' })
}

// The MCP handler's `onerror` sink. Reached when serving one exchange throws
// past the per-request handling in `handleMcpRequest`, and also when the
// handler turns a request away for the client's own mistake, which is logged
// but not reported.
export function handleMcpHandlerError(error: unknown): void {
  logger.error(`MCP request failed: ${errorMessage(error)}`)
  if (!isMcpClientRejection(error)) {
    reportServerError(error, { source: 'mcp_handler' })
  }
}

// Hand one request to the MCP handler. The adapter reads the request stream
// itself and enforces no size limit of its own, so a body-bearing method is
// buffered here under MAX_POST_BODY_BYTES and handed over pre-parsed — with a
// parsed body the adapter reads nothing from `req`. Per-request auth rides on
// `req.auth`, which the adapter forwards to handlers as `ctx.http.authInfo`.
// `authorizeBody` sees the parsed body before the adapter does, while no
// header has gone out, and returns false once it has written its own answer.
export async function handleMcpRequest(
  mcpHandler: NodeMcpRequestHandler,
  req: IncomingMessage,
  res: ServerResponse,
  authorizeBody?: ((body: unknown) => boolean) | undefined,
): Promise<void> {
  let parsedBody: unknown
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    let body: string
    try {
      body = await readPostBody(req)
    } catch (error) {
      if (error instanceof PayloadTooLargeError) {
        logger.error(error.message)
        if (!res.headersSent) {
          // The client is still uploading, so the rest of the body would
          // arrive with nobody reading it. Announce the close, write the 413,
          // and only then drop the request stream — destroying it any earlier
          // kills the socket before the status reaches the client.
          writeJson(
            res,
            413,
            {
              jsonrpc: '2.0',
              error: { code: -32_600, message: 'Request body too large' },
              id: undefined,
            },
            { Connection: 'close' },
          )
          res.on('finish', () => {
            req.destroy()
          })
        }
        return
      }
      logger.error(`Error reading request body: ${errorMessage(error)}`)
      reportServerError(error, {
        source: 'http_body',
        ...requestReportContext(req),
      })
      if (!res.headersSent) {
        writeJson(res, 500, {
          jsonrpc: '2.0',
          error: { code: -32_603, message: 'Internal server error' },
          id: undefined,
        })
      }
      return
    }
    if (body) {
      try {
        parsedBody = JSON.parse(body)
      } catch (error) {
        logger.error(`Malformed JSON in request body: ${errorMessage(error)}`)
        writeJson(res, 400, {
          jsonrpc: '2.0',
          error: { code: -32_700, message: 'Parse error' },
          id: undefined,
        })
        return
      }
    }
  }
  // `events/stream` needs a matching Mcp-Name, answered with HTTP 400 like
  // the SDK's own standard-header checks; a handler can only answer in-band.
  const nameHeader = req.headers?.['mcp-name']
  const nameRejection = mcpNameRejection(
    parsedBody,
    Array.isArray(nameHeader) ? nameHeader.join(',') : nameHeader,
  )
  if (nameRejection) {
    writeJson(res, 400, {
      jsonrpc: '2.0',
      error: { code: nameRejection.code, message: nameRejection.message },
      id: nameRejection.id,
    })
    return
  }
  if (authorizeBody && !authorizeBody(parsedBody)) {
    return
  }
  // The adapter's request shape types `method` and `url` as plain optional
  // strings while @types/node types them `string | undefined`, which
  // `exactOptionalPropertyTypes` refuses. Node always sets both on a server
  // request, so re-state them rather than widen the adapter's contract.
  const mcpReq = Object.assign(req, {
    method: req.method ?? 'GET',
    url: req.url ?? '/',
  })
  try {
    await mcpHandler(mcpReq, res, parsedBody)
  } catch (error) {
    logger.error(
      `Error processing ${req.method} request: ${errorMessage(error)}`,
    )
    reportServerError(error, {
      source: 'mcp_request',
      ...requestReportContext(req),
    })
    if (!res.headersSent) {
      writeJson(res, 500, {
        jsonrpc: '2.0',
        error: { code: -32_603, message: 'Internal server error' },
        id: undefined,
      })
    }
  }
}

// The MCP handler hands its `onerror` the requests it rejects for the
// client's own mistake — an unsupported protocol revision, missing client
// capabilities, a wrong Content-Type, headers that contradict the body —
// alongside real serving failures. Only the latter are worth an event.
export function isMcpClientRejection(error: unknown): boolean {
  return (
    error instanceof UnsupportedProtocolVersionError ||
    error instanceof MissingRequiredClientCapabilityError ||
    (error instanceof Error &&
      /^(?:Rejected |Unsupported Media Type\b)/u.test(error.message))
  )
}

// Read and buffer the POST body to a string, capped at MAX_POST_BODY_BYTES.
// Async iteration is modern stream consumption — equivalent to 'data' +
// 'end' without the callback wiring. The running byte count is measured on
// the raw chunks (Buffer.byteLength for the string case) so multibyte
// payloads can't slip past a char-length check; exceeding the cap stops the
// read and throws PayloadTooLargeError before more memory is committed.
//
// `destroyOnReturn: false` keeps the socket alive when the loop breaks early.
// Node's default async iterator destroys the stream on `break`, which tears
// down the connection before the caller can write its 413 — the client would
// see a socket error instead of the status. The caller owns the teardown and
// destroys the request once the response has flushed.
export async function readPostBody(req: IncomingMessage): Promise<string> {
  let body = ''
  let bytes = 0
  let overLimit = false
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length
    if (bytes > MAX_POST_BODY_BYTES) {
      overLimit = true
      break
    }
    body += typeof chunk === 'string' ? chunk : chunk.toString()
  }
  if (overLimit) {
    throw new PayloadTooLargeError(MAX_POST_BODY_BYTES)
  }
  return body
}

// What an error report may say about the request it came from: whether a
// caller token was attached and the client's User-Agent, which the reporter
// reduces to a product name.
function requestReportContext(
  req: AuthenticatedRequest | undefined,
): Omit<ServerErrorReport, 'source'> {
  if (!req) {
    return {}
  }
  const userAgent = getRequestHeaderValue(req.headers['user-agent'])
  return {
    hasBearer: Boolean(req.auth?.token),
    ...(userAgent ? { userAgent } : {}),
  }
}

// Routes a single request: health endpoint, origin validation, OAuth
// metadata exposure, then dispatch to the MCP handler.
export async function routeRequest(
  mcpHandler: NodeMcpRequestHandler,
  req: IncomingMessage,
  res: ServerResponse,
  port: number,
): Promise<void> {
  let url: URL
  try {
    url = new URL(req.url!, `http://localhost:${port}`)
  } catch (error) {
    logger.warn(`Invalid URL in request: ${req.url} - ${errorMessage(error)}`)
    writeJson(res, 400, {
      jsonrpc: '2.0',
      error: { code: -32_000, message: 'Bad Request: Invalid URL' },
      id: undefined,
    })
    return
  }

  // Answers before origin validation so a container probe succeeds without
  // per-deployment origin configuration.
  if (dispatchUnvalidatedRoute(res, req.method, url.pathname)) {
    return
  }

  const origin = getRequestHeaderValue(req.headers.origin).trim()
  const host = getRequestHeaderValue(req.headers.host).trim()

  if (!validateOriginAndHost(origin, host, port)) {
    logger.warn(
      `Rejected request from invalid origin: ${origin || 'missing'} (host: ${host})`,
    )
    writeJson(res, 403, {
      jsonrpc: '2.0',
      error: { code: -32_000, message: 'Forbidden: Invalid origin' },
      id: undefined,
    })
    return
  }

  writeCorsHeaders(res, origin)

  if (req.method === 'OPTIONS') {
    res.writeHead(200)
    res.end()
    return
  }

  // Answers after CORS and before authentication: both probes are issued by a
  // third party that holds no credential.
  if (await dispatchPublicRoute(req, res, url.pathname, port)) {
    return
  }

  if (!MCP_ENDPOINT_PATHS.has(url.pathname)) {
    res.writeHead(404)
    res.end('Not found')
    return
  }

  patchAcceptHeader(req)

  // Every MCP request needs the caller's own credential; there is no
  // anonymous mode. On an OAuth-enabled deployment, OAuth is the only way in:
  // every Bearer token goes through introspection, expiry and audience
  // checks, and each tool call is then checked against the token's scopes. A
  // token prefix is not authentication, so a raw Socket API key is accepted
  // only when OAuth is off — and then a request without one gets the same
  // bare 401 Bearer challenge, for every MCP method.
  let authorizeBody: ((body: unknown) => boolean) | undefined
  if (isOauthEnabled()) {
    const baseUrl = getRequestBaseUrl(req, port)
    const authResult = await authenticateRequest(req, res, baseUrl)
    if (!authResult.ok) {
      return
    }
    const { authInfo } = authResult
    authorizeBody = body => authorizeToolCalls(res, authInfo, body, baseUrl)
  } else if (!applyClientApiKey(req)) {
    writeOAuthChallenge(res, API_TOKEN_REQUIRED_MSG)
    return
  }

  // GET and DELETE reach the MCP handler too: it answers the 2025-era session
  // operations with its own 405 rather than a hand-rolled session table.
  if (
    req.method === 'DELETE' ||
    req.method === 'GET' ||
    req.method === 'POST'
  ) {
    await handleMcpRequest(mcpHandler, req, res, authorizeBody)
  } else {
    res.writeHead(405)
    res.end('Method not allowed')
  }
}

// True when `host` only accepts connections from this machine: `localhost`,
// any 127.0.0.0/8 address, or ::1 (including its IPv4-mapped form).
export function isLoopbackHost(host: string): boolean {
  const bare = host.replace(/^\[(.*)\]$/, '$1').toLowerCase()
  if (bare === 'localhost') {
    return true
  }
  if (isIPv4(bare)) {
    return bare.startsWith('127.')
  }
  if (isIPv6(bare)) {
    if (bare === '::1' || bare === '0:0:0:0:0:0:0:1') {
      return true
    }
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(bare)
    return mapped !== null && mapped[1]!.startsWith('127.')
  }
  return false
}

// The URL to print in the start banner. A wildcard bind is reachable on
// localhost; any other address is printed as bound, with IPv6 bracketed.
export function formatConnectUrl(host: string, port: number): string {
  if (host === '0.0.0.0' || host === '::' || host === '[::]') {
    return `http://localhost:${port}/`
  }
  const bare = host.replace(/^\[(.*)\]$/, '$1')
  return isIPv6(bare) ? `http://[${bare}]:${port}/` : `http://${bare}:${port}/`
}

// Boot the HTTP MCP server: build the MCP handler, create the Node HTTP
// server, route requests through `routeRequest`, listen on `host` (loopback
// unless the operator opted in to another address), and log the start banner.
export function startHttpServer(
  port: number,
  host: string = DEFAULT_MCP_HOST,
): void {
  logger.info(`Starting HTTP server on ${host} port ${port}`)
  releaseToolCompletionChannel()
  if (!isLoopbackHost(host)) {
    logger.warn(
      `Binding the HTTP server to ${host}, which accepts connections from other machines. Unset MCP_HOST and drop --host to listen on ${DEFAULT_MCP_HOST} only.`,
    )
  }

  // One handler for the process. It calls `createConfiguredServer` per
  // exchange and closes the instance afterwards, so the factory — not a
  // shared instance — is what gets passed in. Leaving `legacy` unset keeps
  // its default stateless serving, so 2025-era clients are served alongside
  // 2026-era ones.
  const mcpHandler = toNodeHandler(
    createMcpHandler(
      requestContext => createConfiguredServer(requestContext, 'http'),
      {
        onerror: handleMcpHandlerError,
      },
    ),
    { onerror: handleMcpAdapterError },
  )

  let listeningPort = port
  const httpServer = createServer((req, res) => {
    routeRequest(mcpHandler, req, res, listeningPort).catch(
      createRouteFailureHandler(res, req),
    )
  })

  const onListening = () => {
    const address = httpServer.address()
    if (typeof address === 'object' && address !== null) {
      listeningPort = address.port
    }
    logger.info(
      `Socket MCP HTTP server version ${VERSION} started successfully on port ${listeningPort}`,
    )
    logger.info(`Connect to: ${formatConnectUrl(host, listeningPort)}`)
  }
  httpServer.listen(port, host, onListening)
}
