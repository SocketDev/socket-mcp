/**
 * @file The OAuth scopes each tool needs on the caller's token, and the reader
 *   that finds the `tools/call` requests in a JSON-RPC body. The HTTP transport
 *   checks these before the MCP handler runs, so a token missing a tool's scope
 *   gets an HTTP 403 `insufficient_scope` challenge naming that scope, while
 *   `initialize`, `tools/list` and tools that need no scope still work.
 */

import { isPlainObject } from '@socketsecurity/lib-stable/objects/predicates'

import { UpstreamHttpError } from './tool-outcome.mts'

// Each entry names the Socket API scope the tool's upstream endpoint enforces
// on the token the tool forwards:
// - depscore and package_files call `/v0/purl` and `/v0/purl/file-list`, which
//   need `packages:list`. Every tool sends the caller's own token; there is no
//   shared-key fallback.
// - organizations calls `/v0/organizations`, which takes any valid token.
// - package_file_contents and package_file_grep read public blobs: the
//   dispatcher still requires a caller token, but no scope.
// - scan_summary calls `/v0/orgs/{org}/repos` (`repo:list`) and the full-scan
//   list, metadata and result (`full-scans:list`). It counts alerts from the
//   scan result, so it needs no `alerts:list`.
// - diff_scan calls `/v0/orgs/{org}/diff-scans`, which needs
//   `diff-scans:list`.
export const TOOL_REQUIRED_SCOPES: ReadonlyMap<string, readonly string[]> =
  new Map([
    ['alerts', ['alerts:list']],
    ['depscore', ['packages:list']],
    ['diff_scan', ['diff-scans:list']],
    ['organizations', []],
    ['package_file_contents', []],
    ['package_file_grep', []],
    ['package_files', ['packages:list']],
    ['scan_summary', ['repo:list', 'full-scans:list']],
    ['threat_feed', ['threat-feed:list']],
  ])

// The tool names a JSON-RPC body calls, for a single request or a batch.
// Anything that is not a `tools/call` with a string `params.name` is skipped:
// the MCP handler answers malformed requests itself.
export function getToolCallNames(body: unknown): string[] {
  const messages = Array.isArray(body) ? body : [body]
  const names: string[] = []
  for (const message of messages) {
    if (!isPlainObject(message) || message['method'] !== 'tools/call') {
      continue
    }
    const params = message['params']
    const name = isPlainObject(params) ? params['name'] : undefined
    if (typeof name === 'string') {
      names.push(name)
    }
  }
  return names
}

// Non-tool methods that read through a tool's upstream endpoint: an events
// stream polls the alerts list with the caller's token.
const METHOD_REQUIRED_SCOPES: ReadonlyMap<string, readonly string[]> = new Map([
  ['events/stream', ['alerts:list']],
])

// The scopes a body's tool calls need, limited to `enforcedScopes` (the scopes
// this resource advertises). A deployment that advertises no scopes enforces
// none, so its tokens keep working whatever they carry. Unknown tool names
// need nothing here; the MCP handler answers them as unknown tools.
export function getRequiredToolScopes(
  body: unknown,
  enforcedScopes: readonly string[],
): string[] {
  const required = new Set<string>()
  for (const name of getToolCallNames(body)) {
    for (const scope of TOOL_REQUIRED_SCOPES.get(name) ?? []) {
      required.add(scope)
    }
  }
  for (const message of Array.isArray(body) ? body : [body]) {
    const method = isPlainObject(message) ? message['method'] : undefined
    for (const scope of typeof method === 'string'
      ? (METHOD_REQUIRED_SCOPES.get(method) ?? [])
      : []) {
      required.add(scope)
    }
  }
  // Listed in the resource's own order, so a batch's challenge is stable.
  return enforcedScopes.filter(scope => required.has(scope))
}

// A suffix for a tool's error message when Socket refused the call with 403.
// On a deployment that does not enforce a tool's scopes (or before it
// advertises new ones), the token reaches Socket without them, and the agent
// should know which scopes to sign in again for.
export function scopeHint(error: unknown, toolName: string): string {
  const scopes = TOOL_REQUIRED_SCOPES.get(toolName) ?? []
  if (
    !(error instanceof UpstreamHttpError) ||
    error.status !== 403 ||
    scopes.length === 0
  ) {
    return ''
  }
  return ` This tool needs the ${scopes.map(scope => `\`${scope}\``).join(' and ')} scope${scopes.length > 1 ? 's' : ''} on your Socket token; use a token or sign-in that grants ${scopes.length > 1 ? 'them' : 'it'}.`
}
