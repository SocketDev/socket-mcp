/**
 * @file CLI startup: pick the transport, satisfy the auth preconditions, and
 *   hand off to the serving entry. Every environment read and every effect is a
 *   field on `SocketMcpCliDeps`, so `runSocketMcpCli` is a decision over values
 *   a test supplies while `createSocketMcpCliDeps` snapshots the real ones for
 *   `index.mts`. Diagnostics go through `logger` to stderr — stdio mode gives
 *   stdout to the MCP protocol.
 */

import { serveStdio } from '@modelcontextprotocol/server/stdio'

import { errorMessage } from '@socketsecurity/lib/errors/message'

import {
  DEFAULT_MCP_HOST,
  getMcpHttpMode,
  getMcpHost,
  getMcpPort,
  getSocketApiToken,
  getSocketMcpCodeMode,
  getSocketMcpSentryDsn,
  getSocketMcpSentryEnvironment,
  getSocketMcpSentryTracesSampleRate,
} from './env.mts'
import { startErrorReporting } from './error-reporting.mts'
import { getApiKeyInteractively } from './http.mts'
import { startHttpServer } from './http-server.mts'
import { logger } from './logger.mts'
import { hasAnyOAuthConfig, setOauthEnabled } from './oauth.mts'
import { loadOAuthMetadata } from './oauth-discovery.mts'
import {
  refreshLocalOAuthSession,
  resolveLocalOAuthSession,
} from './local-oauth.mts'
import type { LocalOAuthSession } from './local-oauth.mts'
import { createConfiguredServer, setStaticApiKey } from './server.mts'
import { VERSION } from './version.mts'

/**
 * Everything startup reads from the environment or acts on the world with.
 * The values are snapshots taken before the run; the functions are the real
 * implementations `createSocketMcpCliDeps` wires in.
 */
export interface SocketMcpCliDeps {
  // True when any of the three OAuth settings is present, so a partial
  // configuration is refused instead of silently serving unauthenticated.
  readonly anyOAuthConfig: boolean
  // The resolved Socket API token, or undefined when no alias is set.
  readonly apiToken: string | undefined
  readonly argv: readonly string[]
  // SOCKET_MCP_CODE_MODE: serve the Code Mode tools too. Stdio only.
  readonly codeMode: boolean
  readonly envHttpMode: boolean
  // MCP_HOST, undefined when unset. `--host` overrides it; with neither, HTTP
  // mode binds `DEFAULT_MCP_HOST` (loopback).
  readonly host: string | undefined
  readonly loadOAuthMetadata: () => Promise<unknown>
  readonly port: number
  readonly promptForApiKey: () => Promise<string>
  readonly refreshLocalOAuthSession?: () => Promise<LocalOAuthSession>
  readonly resolveLocalOAuthSession?: () => Promise<
    LocalOAuthSession | undefined
  >
  // SOCKET_MCP_SENTRY_DSN, SOCKET_MCP_SENTRY_ENVIRONMENT and
  // SOCKET_MCP_SENTRY_TRACES_SAMPLE_RATE. HTTP mode turns error reporting on
  // only when the DSN is set; stdio mode ignores all three.
  readonly sentryDsn: string | undefined
  readonly sentryEnvironment: string | undefined
  readonly sentryTracesSampleRate: number
  readonly serveStdio: typeof serveStdio
  readonly setOauthEnabled: () => { issuer: string } | undefined
  readonly setStaticApiKey: typeof setStaticApiKey
  readonly startErrorReporting: typeof startErrorReporting
  readonly startHttpServer: typeof startHttpServer
}

export const INCOMPLETE_OAUTH_CONFIG_MSG =
  'Incomplete OAuth configuration for HTTP mode. Set SOCKET_OAUTH_ISSUER, SOCKET_OAUTH_INTROSPECTION_CLIENT_ID, and SOCKET_OAUTH_INTROSPECTION_CLIENT_SECRET together.'

// Logged when HTTP mode starts with OAuth off: every MCP request must carry
// the caller's own Socket API token, so say how a client authenticates and
// how to switch the deployment to OAuth instead.
export const HTTP_API_TOKEN_AUTH_MSG =
  "OAuth is off: every MCP request must send the caller's own Socket API token as 'Authorization: Bearer <token>'. Requests without one get 401. SOCKET_API_TOKEN is never used on a caller's behalf. To sign clients in with OAuth instead, set SOCKET_OAUTH_ISSUER, SOCKET_OAUTH_INTROSPECTION_CLIENT_ID and SOCKET_OAUTH_INTROSPECTION_CLIENT_SECRET."

// Snapshot the real environment and wire the real effects. Reading the env
// here rather than inside `runSocketMcpCli` is what lets a test drive startup
// without touching `process.env`.
export function createSocketMcpCliDeps(): SocketMcpCliDeps {
  return {
    anyOAuthConfig: hasAnyOAuthConfig,
    apiToken: getSocketApiToken(),
    argv: process.argv,
    codeMode: getSocketMcpCodeMode(),
    envHttpMode: getMcpHttpMode(),
    host: getMcpHost(),
    loadOAuthMetadata,
    port: getMcpPort(),
    promptForApiKey: getApiKeyInteractively,
    refreshLocalOAuthSession,
    resolveLocalOAuthSession,
    sentryDsn: getSocketMcpSentryDsn(),
    sentryEnvironment: getSocketMcpSentryEnvironment(),
    sentryTracesSampleRate: getSocketMcpSentryTracesSampleRate(),
    serveStdio,
    setOauthEnabled,
    setStaticApiKey,
    startErrorReporting,
    startHttpServer,
  }
}

export const CODE_MODE_STDIO_ONLY_MSG =
  'SOCKET_MCP_CODE_MODE is ignored in HTTP mode: the Code Mode tools are stdio only.'

export const MISSING_HOST_VALUE_MSG =
  '--host needs an address, for example `--host 0.0.0.0` to listen on every interface.'

/**
 * Read `--host <address>` or `--host=<address>` from argv. Answers undefined
 * when the flag is absent and null when it is present without a value.
 */
export function parseHostFlag(
  argv: readonly string[],
): string | null | undefined {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!
    if (arg === '--host') {
      const value = argv[i + 1]
      return value === undefined || value === '' || value.startsWith('--')
        ? null
        : value
    }
    if (arg.startsWith('--host=')) {
      const value = arg.slice('--host='.length)
      return value === '' ? null : value
    }
  }
  return undefined
}

// The stdio transport's `onerror` sink.
export function logStdioTransportError(error: unknown): void {
  logger.error(`Socket MCP stdio error: ${errorMessage(error)}`)
}

// Last-resort report for a startup rejection. `runSocketMcpCli` answers an
// exit code for every failure it decides on, so this covers what it cannot:
// a throw from building the dependency snapshot, or from the interactive
// token prompt.
export function reportSocketMcpStartupFailure(error: unknown): void {
  logger.error(`Socket MCP startup failed: ${errorMessage(error)}`)
  process.exitCode = 1
}

function scheduleLocalOAuthRefresh(
  session: LocalOAuthSession,
  deps: SocketMcpCliDeps,
  retryDelayMs?: number,
): void {
  const refresh = deps.refreshLocalOAuthSession
  if (!refresh) {
    return
  }
  const delay =
    retryDelayMs ?? Math.max(1_000, session.expiresAt - Date.now() - 20_000)
  const timer = setTimeout(() => {
    void refresh()
      .then(next => {
        deps.setStaticApiKey(next.accessToken, { shared: false })
        scheduleLocalOAuthRefresh(next, deps)
      })
      .catch(error => {
        logger.error(
          `Failed to refresh the Socket MCP browser sign-in: ${errorMessage(error)}. Run \`socket-mcp login\` again.`,
        )
        scheduleLocalOAuthRefresh(session, deps, 30_000)
      })
  }, delay)
  timer.unref()
}

/**
 * Run CLI startup and answer the process exit code — 0 when a transport is
 * serving, 1 when a precondition refused. The caller owns `process.exitCode`
 * so this stays a plain function a test can call.
 */
export async function runSocketMcpCli(deps: SocketMcpCliDeps): Promise<number> {
  // MCP_HTTP_MODE is the env-driven default; the `--http` CLI flag overrides
  // it.
  const useHttp = deps.envHttpMode || deps.argv.includes('--http')

  // `--host` beats MCP_HOST; with neither, HTTP mode binds loopback only.
  const hostFlag = parseHostFlag(deps.argv)
  if (useHttp && hostFlag === null) {
    logger.error(MISSING_HOST_VALUE_MSG)
    return 1
  }
  const httpHost = hostFlag ?? deps.host ?? DEFAULT_MCP_HOST

  // OAuth is an HTTP-mode-only posture, so a truthy result also means
  // `useHttp`.
  const oauthResult = useHttp ? deps.setOauthEnabled() : undefined

  if (useHttp && deps.anyOAuthConfig && !oauthResult) {
    logger.error(INCOMPLETE_OAUTH_CONFIG_MSG)
    return 1
  }

  let localOAuthSession: LocalOAuthSession | undefined
  if (!useHttp && !deps.apiToken && deps.resolveLocalOAuthSession) {
    try {
      localOAuthSession = await deps.resolveLocalOAuthSession()
    } catch (e) {
      logger.error(
        `Failed to load the Socket MCP browser sign-in: ${errorMessage(e)}`,
      )
      return 1
    }
  }

  if (!useHttp && deps.apiToken) {
    logger.warn(
      'Using a raw API token for local stdio is discouraged. Run `socket-mcp login` and unset the token environment variable to use browser OAuth.',
    )
  }

  let apiKey = deps.apiToken ?? localOAuthSession?.accessToken ?? ''

  if (!apiKey && !oauthResult) {
    if (useHttp) {
      logger.error('SOCKET_API_TOKEN environment variable is not set')
      apiKey = await deps.promptForApiKey()
    } else {
      logger.error(
        'No local sign-in is available. Run `socket-mcp login` to sign in with your browser, or set SOCKET_API_TOKEN as a discouraged fallback.',
      )
      return 1
    }
  }

  // `shared` marks the static key as a deploy-operator key in HTTP mode, so
  // per-tenant tools refuse to fall back to it and use the caller's
  // per-request token instead. In stdio mode the static key is the local
  // user's own token, so it stays usable everywhere.
  deps.setStaticApiKey(apiKey, { shared: useHttp })

  if (oauthResult) {
    try {
      await deps.loadOAuthMetadata()
      logger.info(
        `Enabled OAuth-backed MCP auth with issuer ${oauthResult.issuer}`,
      )
    } catch (e) {
      logger.error(`Failed to initialize OAuth metadata: ${errorMessage(e)}`)
      return 1
    }
  }

  if (useHttp) {
    // Opt-in and HTTP-only: without a DSN nothing is loaded. A DSN that fails
    // to start reporting is logged and the server starts anyway.
    if (deps.sentryDsn) {
      await deps.startErrorReporting({
        dsn: deps.sentryDsn,
        environment: deps.sentryEnvironment,
        mode: 'http',
        tracesSampleRate: deps.sentryTracesSampleRate,
      })
    }
    if (!oauthResult) {
      logger.info(HTTP_API_TOKEN_AUTH_MSG)
    }
    if (deps.codeMode) {
      logger.warn(CODE_MODE_STDIO_ONLY_MSG)
    }
    deps.startHttpServer(deps.port, httpHost)
    return 0
  }

  logger.info('Starting in stdio mode')
  if (localOAuthSession) {
    scheduleLocalOAuthRefresh(localOAuthSession, deps)
  }
  try {
    // serveStdio owns the transport and calls the factory per connection —
    // including the discarded `server/discover` probe — so it takes
    // `createConfiguredServer` itself, not one instance. Its default
    // `legacy` posture serves 2025-era clients alongside 2026-era ones.
    deps.serveStdio(
      requestContext =>
        createConfiguredServer(requestContext, 'stdio', {
          codeMode: deps.codeMode,
        }),
      { onerror: logStdioTransportError },
    )
    logger.info(`Socket MCP server version ${VERSION} started successfully`)
  } catch (e) {
    logger.error(`Failed to start Socket MCP server: ${errorMessage(e)}`)
    return 1
  }
  return 0
}
