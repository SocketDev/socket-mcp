import crypto from 'node:crypto'
import { writeSync } from 'node:fs'

import { CLIENT_INFO_META_KEY, Server } from '@modelcontextprotocol/server'
import type {
  McpRequestContext,
  ServerContext,
} from '@modelcontextprotocol/server'
import { isPlainObject } from '@socketsecurity/lib-stable/objects/predicates'

import { getSocketApiUrl } from './env.mts'
import {
  reportToolCall,
  resolveFailureCause,
  resolveMcpClient,
  traceToolCall,
} from './error-reporting.mts'
import { registerEventHandlers } from './events.mts'
import { readClientSource } from './client-source.mts'
import type { ClientSource } from './client-source.mts'
import { isOauthEnabled } from './oauth-config.mts'
import {
  PROMPTS_LIST_CACHE_TTL_MS,
  registerPromptHandlers,
} from './prompts.mts'
import { registerResourceHandlers } from './resources.mts'
import { registerSkillHandlers } from './skills.mts'
import {
  buildToolAuditEvent,
  normalizeClient,
  normalizeRequestId,
} from './tool-audit-event.mts'
import type { ToolAuditClientInput } from './tool-audit-event.mts'
import type {
  ToolAuditEventV1,
  ToolAuditIdentity,
  ToolAuditOutcome,
} from './tool-audit-event.mts'
import { tokenIdentity } from './tool-audit.mts'
import { defineAlertsTool } from './tool-alerts.mts'
import { defineExecuteTool, defineSearchTool } from './tool-codemode.mts'
import { defineDependencySearchTool } from './tool-dependency-search.mts'
import { defineLicenseCheckTool } from './tool-license-check.mts'
import { defineDepscoreTool } from './tool-depscore.mts'
import { defineDiffScanTool } from './tool-diff-scan.mts'
import { definePackageAlertsTool } from './tool-package-alerts.mts'
import {
  definePackageFileContentsTool,
  definePackageFileGrepTool,
  definePackageFilesTool,
} from './tool-package-files.mts'
import { definePackageCompareTool } from './tool-package-compare.mts'
import { defineOrganizationsTool } from './tool-organizations.mts'
import { defineScanSummaryTool } from './tool-scan-summary.mts'
import { defineThreatFeedTool } from './tool-threat-feed.mts'
import { defineFixSuggestionsTool } from './tool-fix-suggestions.mts'
import { withToolLogging } from './tool-logging.mts'
import type { ToolHandler } from './tool-logging.mts'
import { emitToolAuditEvent } from './tool-audit-sink.mts'
import {
  buildToolCompletionEvent,
  emitToolCompletionEvent,
  TOOL_COMPLETION_CALL_ID_HEADER,
  TOOL_COMPLETION_TRAFFIC_HEADER,
} from './tool-completion.mts'
import type { ToolCompletionCredential } from './tool-completion.mts'
import { classifyToolOutcome, markToolOutcome } from './tool-outcome.mts'
import { formatToolValidationFailure } from './tool-validation.mts'
import type {
  JsonValue,
  ToolAnnotations,
  ToolContentBlock,
  ToolHandlerExtra,
  ToolInputSchema,
  ToolSpec,
  ValidatedToolSpec,
} from './tool-types.mts'
import { buildMcpUserAgent } from './user-agent.mts'
import { VERSION } from './version.mts'

// One entry in the `tools/list` payload — the wire shape clients read.
export interface ToolListEntry {
  annotations?: ToolAnnotations | undefined
  description: string
  inputSchema: ToolInputSchema
  name: string
  title: string
}

export interface ToolErrorResult {
  [key: string]: unknown
  content: Array<{ type: 'text'; text: string }>
  isError: true
}

export interface ToolOkResult {
  [key: string]: unknown
  content: ToolContentBlock[]
}

// Base URL for the org-scoped Socket REST API (alerts, organizations,
// threat-feed, file-list). Shared by every tool module so the fallback lives
// in one place.
export const SOCKET_API_BASE_URL = getSocketApiUrl() || 'https://api.socket.dev'

// The auth-missing message `tools/call` returns when no caller token is
// available. Every tool needs one, so the dispatcher answers it before any
// handler runs.
export const AUTH_REQUIRED_MSG =
  'Authentication is required. Run `socket-mcp login` for local stdio, or send your Socket API token as an `Authorization: Bearer <token>` header (or connect through OAuth) in HTTP mode.'

// Boot-time static API key. In stdio mode this is the local user's credential
// (a saved OAuth token or SOCKET_API_TOKEN), so it is safe to use for any tool.
// In HTTP mode it is the deploy operator's token, shared across every caller —
// `staticApiKeyShared` records that distinction so no tool ever acts on the
// operator's credential for a caller who sent none.
let staticApiKey: string = ''
let staticApiKeyShared = false

// `tools/list` is a cacheable result on the 2026-07-28 revision: the SDK
// stamps `ttlMs`/`cacheScope` onto the wire response from this hint. The tool
// set only changes when a new socket-mcp ships and is identical for every
// caller, so a one-hour shared-cache lifetime is safe.
const TOOLS_LIST_CACHE_TTL_MS = 60 * 60 * 1000

export type ToolAuditTransport = 'stdio' | 'http' | 'anonymous'

export interface ToolSetOptions {
  // Add the Code Mode `search` and `execute` tools after the curated ones.
  readonly codeMode?: boolean | undefined
}

// The "auth missing" tool result `tools/call` answers when no caller token
// resolves.
export function authRequiredResult(): ToolErrorResult {
  return markToolOutcome(errorResult(AUTH_REQUIRED_MSG), 'denied')
}

/**
 * Build the canonical set of tool specs. Each tool ships its own
 * `define*Tool()` factory so the data + handler stay co-located; this function
 * just collects them and hands each schema through `toPlainSchemaSpec`. Order
 * here is the order clients see in `tools/list`.
 */
export function buildToolSpecs(
  options?: ToolSetOptions | undefined,
): ValidatedToolSpec[] {
  return [
    defineDepscoreTool(),
    definePackageAlertsTool(),
    defineOrganizationsTool(),
    defineAlertsTool(),
    defineThreatFeedTool(),
    defineScanSummaryTool(),
    defineDiffScanTool(),
    defineDependencySearchTool(),
    defineLicenseCheckTool(),
    defineFixSuggestionsTool(),
    definePackageFilesTool(),
    definePackageFileContentsTool(),
    definePackageFileGrepTool(),
    definePackageCompareTool(),
    ...(options?.codeMode ? [defineSearchTool(), defineExecuteTool()] : []),
  ].map(toPlainSchemaSpec)
}

/**
 * Build a configured low-level `Server` instance with every Socket tool
 * registered. Both serving entries take this as their factory and own the
 * lifetime of what it returns — `serveStdio` closes its discarded
 * `server/discover` probe instance and `createMcpHandler` closes the instance
 * it built after each HTTP exchange — so every call must hand back a fresh
 * `Server`.
 *
 * The low-level `Server` accepts raw JSON Schema in `Tool.inputSchema`, which
 * is exactly what TypeBox's `Type.Object({...})` produces, and `tools/list`
 * results are not re-parsed on the way out. Calls are checked against each
 * original TypeBox schema before its handler runs.
 */
export function createConfiguredServer(
  requestContext?: McpRequestContext | undefined,
  transport: ToolAuditTransport = 'anonymous',
  toolSet?: ToolSetOptions | undefined,
): Server {
  const buildAuditSnapshot = (
    eventId: string,
    identity: ToolAuditIdentity,
    tool: string,
    outcome: ToolAuditOutcome,
    args: unknown,
    options?:
      | {
          readonly client?: ToolAuditClientInput | undefined
          readonly inputValidated?: boolean | undefined
          readonly requestId?: string | number | undefined
        }
      | undefined,
  ): ToolAuditEventV1 | undefined => {
    try {
      return buildToolAuditEvent(
        eventId,
        '1970-01-01T00:00:00.000Z',
        identity,
        tool,
        outcome,
        args,
        options,
      )
    } catch {
      reportToolAuditFailure('mcp audit event construction failed\n')
      return undefined
    }
  }
  const specs = buildToolSpecs(toolSet)
  const specsByName = new Map(specs.map(spec => [spec.name, spec]))
  const userAgent = getMcpRequestUserAgent(requestContext)
  const handlers = new Map<string, ToolHandler>(
    specs.map(spec => [
      spec.name,
      withToolLogging(spec.name, spec.handler.bind(spec)),
    ]),
  )

  const server = new Server(
    { name: 'socket', version: VERSION },
    {
      capabilities: { tools: {} },
      cacheHints: {
        'tools/list': {
          ttlMs: TOOLS_LIST_CACHE_TTL_MS,
          cacheScope: 'public',
        },
        'prompts/list': {
          ttlMs: PROMPTS_LIST_CACHE_TTL_MS,
          cacheScope: 'public',
        },
      },
    },
  )

  registerEventHandlers(server, { userAgent })
  registerSkillHandlers(server)
  registerResourceHandlers(server, { userAgent })
  registerPromptHandlers(server)

  server.setRequestHandler('tools/list', () => ({
    __proto__: null,
    tools: specs.map(toToolListEntry),
  }))

  server.setRequestHandler('tools/call', (request, ctx) => {
    const { name } = request.params
    const tool = specsByName.has(name) ? name : 'unknown'
    // A 2026-07-28 request carries its client in the envelope. A long-lived
    // server (stdio) keeps the one its `initialize` announced instead.
    const clientInfo = readEnvelopeClientInfo(ctx) ?? server.getClientVersion()
    const clientUserAgent =
      requestContext?.requestInfo?.headers.get('user-agent') ?? undefined
    const auditClient = toAuditClientInput(
      clientInfo,
      clientUserAgent,
      ctx.http?.authInfo?.clientId,
      readClientSource(requestContext?.requestInfo),
    )
    let outcome: ToolAuditOutcome = 'failure'
    return traceToolCall(
      {
        client: resolveMcpClient(clientInfo, clientUserAgent),
        tool,
        transport,
      },
      handle,
      () => outcome !== 'success',
    )

    async function handle() {
      const startedAt = performance.now()
      const eventId = crypto.randomUUID()
      const requestId = ctx.mcpReq.id
      const identity = resolveToolAuditIdentity(
        transport,
        ctx.http?.authInfo?.token,
      )
      let inputValidated = false
      let auditSnapshot: ToolAuditEventV1 | undefined
      let handlerResult: object | undefined
      let threw = false
      let thrownError: unknown
      try {
        const spec = specsByName.get(name)
        const handler = handlers.get(name)
        const args = request.params.arguments ?? {}
        if (!spec || !handler) {
          outcome = 'unknown'
          auditSnapshot = buildAuditSnapshot(
            eventId,
            identity,
            name,
            outcome,
            args,
            { client: auditClient, requestId },
          )
          return errorResult(`Unknown tool: ${name}`)
        }
        const validation = spec.validateInput(args)
        if (!validation.valid) {
          outcome = 'invalid'
          auditSnapshot = buildAuditSnapshot(
            eventId,
            identity,
            name,
            outcome,
            args,
            { client: auditClient, requestId },
          )
          return errorResult(formatToolValidationFailure(validation))
        }
        inputValidated = true
        auditSnapshot = buildAuditSnapshot(
          eventId,
          identity,
          name,
          'failure',
          args,
          { client: auditClient, inputValidated, requestId },
        )
        // Every tool needs the caller's own token. There is no anonymous
        // path: without one, no handler runs and nothing reaches upstream.
        const accessToken = resolveAuthToken(ctx.http?.authInfo?.token)
        if (!accessToken) {
          const denied = authRequiredResult()
          handlerResult = denied
          outcome = classifyToolOutcome(denied)
          return denied
        }
        const result = await handler(
          args,
          toToolHandlerExtra(accessToken, userAgent, ctx.mcpReq.signal),
        )
        handlerResult = result
        outcome = classifyToolOutcome(result)
        return result
      } catch (error) {
        threw = true
        thrownError = error
        throw error
      } finally {
        let completedEvent: ToolAuditEventV1 | undefined
        try {
          const snapshot =
            auditSnapshot ??
            buildAuditSnapshot(
              eventId,
              identity,
              name,
              outcome,
              {},
              { client: auditClient, requestId },
            )
          if (snapshot === undefined) {
            reportToolAuditFailure('mcp audit event construction failed\n')
          } else {
            const timestamp = new Date().toISOString()
            completedEvent =
              outcome === 'invalid' || outcome === 'unknown'
                ? {
                    ...snapshot,
                    outcome,
                    timestamp,
                    resources: [],
                    truncated: {
                      ...snapshot.truncated,
                      resources:
                        snapshot.truncated.resources ||
                        snapshot.resources.length > 0,
                    },
                  }
                : { ...snapshot, outcome, timestamp }
            emitToolAuditEvent(completedEvent)
          }
        } catch {
          reportToolAuditFailure('mcp audit event construction failed\n')
        }
        // A no-op unless HTTP-mode error reporting is on. It reads the outcome
        // and identity computed above rather than deriving its own.
        reportToolCall({
          clientInfo,
          error: thrownError,
          identity,
          outcome,
          result: handlerResult,
          threw,
          tool,
          transport,
          userAgent: clientUserAgent,
        })
        emitToolCompletionEvent(
          buildToolCompletionEvent({
            audit: {
              requestId: completedEvent
                ? completedEvent.requestId
                : normalizeRequestId(requestId).value,
              resources: completedEvent?.resources ?? [],
              // Without an audit event the resources are unknown, not none.
              resourcesTruncated: completedEvent?.truncated.resources ?? true,
            },
            callIdHeader: requestContext?.requestInfo?.headers.get(
              TOOL_COMPLETION_CALL_ID_HEADER,
            ),
            cause: resolveFailureCause(threw, handlerResult),
            client: normalizeClient(auditClient),
            credential: resolveToolCompletionCredential(
              transport,
              ctx.http?.authInfo?.token,
            ),
            durationMs: performance.now() - startedAt,
            outcome,
            registered: specsByName.has(name),
            tool: name,
            trafficHeader: requestContext?.requestInfo?.headers.get(
              TOOL_COMPLETION_TRAFFIC_HEADER,
            ),
          }),
        )
      }
    }
  })

  return server
}

export function errorResult(text: string): ToolErrorResult {
  return {
    __proto__: null,
    content: [{ type: 'text', text }],
    isError: true,
  }
}

// The MCP user agent for one request, carrying the HTTP client's own
// User-Agent when there is one.
export function getMcpRequestUserAgent(
  ctx?: McpRequestContext | undefined,
): string {
  return buildMcpUserAgent(
    ctx?.requestInfo?.headers.get('user-agent') ?? undefined,
  )
}

export function getStaticApiKey(): string {
  return staticApiKey
}

export function isJsonObject(
  value: unknown,
): value is Record<string, JsonValue> {
  return isPlainObject(value) && Object.values(value).every(isJsonValue)
}

export function isJsonValue(value: unknown): value is JsonValue {
  if (
    value === null ||
    typeof value === 'string' ||
    (typeof value === 'number' && Number.isFinite(value)) ||
    typeof value === 'boolean'
  ) {
    return true
  }
  if (Array.isArray(value)) {
    return value.every(isJsonValue)
  }
  return isJsonObject(value)
}

export function isToolInputSchema(value: unknown): value is ToolInputSchema {
  if (!isPlainObject(value) || value['type'] !== 'object') {
    return false
  }
  if (
    'properties' in value &&
    value['properties'] !== undefined &&
    !isJsonObject(value['properties'])
  ) {
    return false
  }
  if (
    'required' in value &&
    value['required'] !== undefined &&
    (!Array.isArray(value['required']) ||
      !value['required'].every(item => typeof item === 'string'))
  ) {
    return false
  }
  return true
}

// The `clientInfo` a 2026-07-28 request carries in its `_meta` envelope. A
// 2025-era request has no envelope: on the stateless legacy leg `initialize`
// is its own exchange, so the per-request `Server` never sees the client's
// name and this answers undefined.
export function readEnvelopeClientInfo(ctx: ServerContext): unknown {
  const envelope: unknown = ctx.mcpReq.envelope
  return typeof envelope === 'object' && envelope !== null
    ? Reflect.get(envelope, CLIENT_INFO_META_KEY)
    : undefined
}

// The client a tool call names, for the audit event: the envelope's
// clientInfo name and version when it carries them, and the request's
// User-Agent. `buildToolAuditEvent` buckets and bounds both.
function toAuditClientInput(
  clientInfo: unknown,
  userAgent: string | undefined,
  clientId: string | undefined,
  source: ClientSource | undefined,
): ToolAuditClientInput {
  const name =
    typeof clientInfo === 'object' && clientInfo !== null
      ? Reflect.get(clientInfo, 'name')
      : undefined
  const version =
    typeof clientInfo === 'object' && clientInfo !== null
      ? Reflect.get(clientInfo, 'version')
      : undefined
  return {
    clientId,
    name: typeof name === 'string' ? name : undefined,
    source,
    userAgent,
    version: typeof version === 'string' ? version : undefined,
  }
}

export function reportToolAuditFailure(message: string): void {
  try {
    writeSync(2, message)
  } catch {
    return
  }
}

// Resolve the access token a tool call runs with. The per-request token always
// wins. The static key is an acceptable fallback only when it is the local
// user's own token (stdio mode); in HTTP mode it belongs to the deploy
// operator, so using it would let an anonymous caller act as the operator.
// Returns undefined in that case, and `tools/call` answers AUTH_REQUIRED.
export function resolveAuthToken(
  authInfoToken: string | undefined,
): string | undefined {
  if (authInfoToken) {
    return authInfoToken
  }
  if (!staticApiKeyShared && staticApiKey) {
    return staticApiKey
  }
  return undefined
}

// The credential a tool call ran with. An HTTP token is an OAuth access
// token when this server verifies tokens with an issuer, and a Socket API key
// otherwise.
export function resolveToolCompletionCredential(
  transport: ToolAuditTransport,
  authInfoToken: string | undefined,
): ToolCompletionCredential {
  if (transport === 'stdio') {
    return 'operator'
  }
  if (transport !== 'http' || !authInfoToken) {
    return 'none'
  }
  return isOauthEnabled() ? 'oauth' : 'api_key'
}

export function resolveToolAuditIdentity(
  transport: ToolAuditTransport,
  authInfoToken: string | undefined,
): ToolAuditIdentity {
  if (transport === 'stdio') {
    return { kind: 'operator' }
  }
  if (transport === 'http' && authInfoToken) {
    return { kind: 'bearer', tokenHash: tokenIdentity(authInfoToken) }
  }
  return { kind: 'anonymous' }
}

// Set the static API key. Called once during boot from index.mts. `shared`
// marks the key as a deploy-operator key (HTTP mode) rather than the local
// user's own (stdio mode). Subsequent calls overwrite — only the most recent
// value is used.
export function setStaticApiKey(
  value: string,
  options?: { shared?: boolean | undefined } | undefined,
): void {
  const opts = { __proto__: null, ...options } as {
    shared?: boolean | undefined
  }
  staticApiKey = value
  staticApiKeyShared = opts.shared ?? false
}

/**
 * Return the spec with its `inputSchema` deep-copied into a plain JSON-Schema
 * object. TypeBox's `Type.*` constructors hang symbol-keyed metadata —
 * `Symbol(TypeBox.Kind)`, `Symbol(TypeBox.Optional)` — off every schema node
 * they build, and a symbol key is not JSON Schema. Serializing transports
 * (stdio, Streamable HTTP) drop those symbols on the way out, but a transport
 * that hands objects over by reference passes them straight to the consumer,
 * where a result validator rejects the payload. Copying here makes a spec
 * structurally what it claims to be: raw JSON Schema, safe for any consumer.
 *
 * The JSON round trip is the copy: every schema node holds only strings,
 * numbers, booleans, arrays and plain objects — no `undefined` values, no
 * `Date`/`Map`/`Set` — so the result is byte-identical to what a serializing
 * transport already writes.
 */
export function toPlainSchemaSpec(spec: ValidatedToolSpec): ValidatedToolSpec {
  const inputSchema: unknown = JSON.parse(JSON.stringify(spec.inputSchema))
  if (!isToolInputSchema(inputSchema)) {
    throw new Error('Tool input schema did not serialize as an object schema')
  }
  return { ...spec, inputSchema }
}

// The per-call context a tool handler receives: the token `tools/call`
// resolved for this caller, the MCP user agent, and the request's cancel
// signal.
export function toToolHandlerExtra(
  accessToken: string,
  userAgent = buildMcpUserAgent(),
  signal?: AbortSignal | undefined,
): ToolHandlerExtra {
  return { accessToken, userAgent, ...(signal ? { signal } : {}) }
}

/**
 * Render one spec as its `tools/list` entry. `annotations` is optional on
 * `ToolSpec`, so a tool that declares none is published without the key rather
 * than with an empty object — clients treat a present-but-empty `annotations`
 * as a set of explicit hints.
 */
export function toToolListEntry(spec: ToolSpec): ToolListEntry {
  return {
    name: spec.name,
    title: spec.title,
    description: spec.description,
    inputSchema: spec.inputSchema,
    ...(spec.annotations ? { annotations: spec.annotations } : {}),
  }
}
