/**
 * @file Internal types shared by every Socket tool module. The low-level
 *   `Server` lets each tool declare its input schema as raw JSON Schema, and
 *   TypeBox's `Type.*` constructors return JSON Schema directly, so a tool's
 *   schema reaches clients as plain JSON Schema while its original TypeBox
 *   schema validates each call. Every type here is structural, with no MCP SDK
 *   import, so the interface is portable across SDK majors. Every `tool-*.ts`
 *   module exports a `define*Tool(): ToolSpec`. The server consumes the array
 *   via `server.mts` and dispatches `tools/list` + `tools/call` requests by
 *   name.
 */

/**
 * Any value JSON can carry. `null` appears because JSON Schema uses it — a
 * `default: null`, a `null` entry in an `enum` — so the type has to admit it
 * even though socket-mcp code prefers `undefined`.
 */
// JSON member names are arbitrary strings; values follow the recursive JSON type.
export interface JsonObject {
  [key: string]: JsonValue
}

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | JsonObject

/**
 * MCP `Tool.inputSchema` shape: a JSON Schema object with `type: 'object'`, an
 * optional `properties` map and an optional `required` string array, plus any
 * further JSON Schema keywords a tool wants to set. Defined structurally so the
 * interface stays SDK-free; it is checked against the SDK's own
 * `Tool['inputSchema']` at the `tools/list` registration site in `server.mts`.
 */
export interface ToolInputSchema {
  type: 'object'
  properties?: JsonObject | undefined
  required?: string[] | undefined
  [key: string]: unknown
}

/**
 * Tool annotations forwarded to clients.
 */
export interface ToolAnnotations {
  readOnlyHint?: boolean | undefined
  destructiveHint?: boolean | undefined
  idempotentHint?: boolean | undefined
  openWorldHint?: boolean | undefined
  title?: string | undefined
  [key: string]: unknown
}

/**
 * Per-request context the handler receives. `accessToken` is the token
 * `tools/call` resolved for this caller — the request's bearer in HTTP mode,
 * the local user's own credential in stdio mode. A call with no token never
 * reaches a handler, so every tool can rely on it. The `unknown` extras come
 * from the SDK's pre-built `CallToolRequestSchema` and aren't read by
 * socket-mcp tools today.
 */
export interface ToolHandlerExtra {
  accessToken: string
  userAgent?: string | undefined
  // Aborts when the client cancels the call, so a long-running tool can stop
  // its upstream work.
  signal?: AbortSignal | undefined
  [key: string]: unknown
}

/**
 * One block of a tool result: text, or a `resource_link` to one of this
 * server's resources.
 */
export type ToolContentBlock =
  | { type: 'text'; text: string }
  | {
      type: 'resource_link'
      uri: string
      name: string
      title?: string | undefined
      mimeType?: string | undefined
      // Never set: callers can read `content[i].text` without narrowing.
      text?: never
    }

/**
 * What a tool handler returns. Mirrors the MCP `CallToolResult` shape —
 * `content` is an array of structured content blocks, `isError` marks a
 * structured error response so the client knows to surface it (vs a happy
 * result that just happens to describe an error condition). Optional extra
 * keys pass through.
 */
export interface ToolCallResult {
  content: ToolContentBlock[]
  isError?: boolean | undefined
  [key: string]: unknown
}

export interface ToolValidationIssue {
  readonly path: string
  readonly reason: string
}

export type ToolValidationResult =
  | { readonly valid: true }
  | {
      readonly valid: false
      readonly issues: readonly ToolValidationIssue[]
    }

export type ToolInputValidator = (value: unknown) => ToolValidationResult

/**
 * One tool's full specification. `define*Tool()` returns one of these; the
 * server collects them into a name → spec map and dispatches `tools/call` by
 * name lookup.
 */
export interface ToolSpec {
  readonly name: string
  readonly title: string
  readonly description: string
  readonly inputSchema: ToolInputSchema
  readonly annotations?: ToolAnnotations | undefined
  readonly handler: (
    args: Record<string, unknown>,
    extra: ToolHandlerExtra,
  ) => Promise<ToolCallResult> | ToolCallResult
}

export interface ValidatedToolSpec extends ToolSpec {
  readonly validateInput: ToolInputValidator
}
