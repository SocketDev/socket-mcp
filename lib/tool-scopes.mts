/**
 * @file The OAuth scopes each tool needs on the caller's token, and the reader
 *   that finds the `tools/call` requests in a JSON-RPC body. The HTTP transport
 *   checks these before the MCP handler runs, so a token missing a tool's scope
 *   gets an HTTP 403 `insufficient_scope` challenge asking for that scope,
 *   while `initialize`, `tools/list` and tools that need no scope still work.
 */

import { isPlainObject } from '@socketsecurity/lib-stable/objects/predicates'

import { UpstreamHttpError } from './tool-outcome.mts'

// Each entry names the Socket API scope the tool's upstream endpoint enforces
// on the token the tool forwards:
// - depscore, package_alerts and package_files call `/v0/orgs/{org_slug}/purl` (or the legacy
//   `/v0/purl`) and `/v0/purl/file-list`, and package_compare calls `/v0/purl`
//   and `/v0/purl/file-list`; all need `packages:list`. Every tool sends the caller's own token; there is no
//   shared-key fallback.
// - dependency_search calls `/v0/dependencies/search`, which needs
//   `dependencies:list`.
// - license_check calls `/v0/license-policy`, which needs `packages:list` and
//   `license-policy:read`, and, given an org, the org's license-policy view,
//   which needs `license-policy:read`.
// - fix_suggestions starts and reads fix computations under
//   `/v0/orgs/{org}/fixes/computations`, which need `fixes:list`. A token
//   issued before the resource advertised that scope keeps every other tool
//   and gets the step-up challenge on this one only.
// - organizations calls `/v0/organizations`, which takes any valid token.
// - package_file_contents and package_file_grep read public blobs: the
//   dispatcher still requires a caller token, but no scope.
// - scan_summary calls `/v0/orgs/{org}/repos` (`repo:list`) and the full-scan
//   list, metadata and result (`full-scans:list`). It counts alerts from the
//   scan result, so it needs no `alerts:list`.
// - diff_scan calls `/v0/orgs/{org}/diff-scans`, which needs
//   `diff-scans:list`.
// A `resources/read` of a `socket://package/` URI needs `packages:list` too
// (see `getRequiredToolScopes`).
export const TOOL_REQUIRED_SCOPES: ReadonlyMap<string, readonly string[]> =
  new Map([
    ['alerts', ['alerts:list']],
    ['dependency_search', ['dependencies:list']],
    ['depscore', ['packages:list']],
    ['diff_scan', ['diff-scans:list']],
    ['license_check', ['packages:list', 'license-policy:read']],
    ['fix_suggestions', ['fixes:list']],
    ['organizations', []],
    ['package_alerts', ['packages:list']],
    ['package_file_contents', []],
    ['package_compare', ['packages:list']],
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

// An events stream polls an upstream endpoint with the caller's token: the
// threat feed for `socket.threat_feed.item_created` (THREAT_CREATED_EVENT in
// events.mts), the alerts list for every other event.
function eventsStreamScopes(message: Record<string, unknown>): string[] {
  const params = message['params']
  const name = isPlainObject(params) ? params['name'] : undefined
  return name === 'socket.threat_feed.item_created'
    ? ['threat-feed:list']
    : ['alerts:list']
}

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
    if (isPlainObject(message) && message['method'] === 'events/stream') {
      for (const scope of eventsStreamScopes(message)) {
        required.add(scope)
      }
    }
    // A package resource reads `/v0/purl` or `/v0/purl/file-list`, the same
    // endpoints as depscore and package_files. Skill files need no scope.
    const method = isPlainObject(message) ? message['method'] : undefined
    const params = isPlainObject(message) ? message['params'] : undefined
    const uri = isPlainObject(params) ? params['uri'] : undefined
    if (
      method === 'resources/read' &&
      typeof uri === 'string' &&
      uri.startsWith('socket://package/')
    ) {
      required.add('packages:list')
    }
  }
  // Listed in the resource's own order, so a batch's challenge is stable.
  return enforcedScopes.filter(scope => required.has(scope))
}

// A suffix for a tool's error message when Socket refused the call with 403.
// On a deployment that does not enforce a tool's scopes (or before it
// advertises new ones), the token reaches Socket without them, and the agent
// should know which scopes the token is missing.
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
