/**
 * @file Code Mode: two tools that let the model write JavaScript against the
 *   whole Socket API instead of calling one curated tool per endpoint.
 *   `search` runs the code over the public OpenAPI spec; `execute` runs it with
 *   a `request()` function the host implements. Both run in the QuickJS
 *   sandbox, so the caller's token and the network stay on the host, and the
 *   host answers only GET requests under the API's `/v0` base. Off unless
 *   SOCKET_MCP_CODE_MODE is set, and stdio only.
 */

import { Type } from '@sinclair/typebox'

import { isPlainObject } from '@socketsecurity/lib-stable/objects/predicates'

import { runInSandbox } from './codemode-sandbox.mts'
import { SOCKET_API_BASE_URL } from './server.mts'
import type { ToolCallResult, ValidatedToolSpec } from './tool-types.mts'
import { defineToolSchema } from './tool-validation.mts'
import { resolveMcpUserAgent } from './user-agent.mts'

const MEMORY_LIMIT_BYTES = 64 * 1024 * 1024
// Search only reads the spec, so it gets a tight CPU budget. Execute waits on
// the network, so its budget covers several sequential round trips.
const SEARCH_TIMEOUT_MS = 5_000
const EXECUTE_TIMEOUT_MS = 30_000
const MAX_REQUESTS_PER_EXECUTE = 50
const SPEC_FETCH_TIMEOUT_MS = 15_000
// About 6,000 tokens. Longer results are cut, with a note telling the model
// to return less.
const MAX_RESULT_CHARS = 24_000

const codeSchema = defineToolSchema(
  Type.Object(
    {
      code: Type.String({
        minLength: 1,
        description: 'An async arrow function, e.g. `async () => { ... }`.',
      }),
    },
    { additionalProperties: false },
  ),
)

// Defines `spec()` in the guest. $refs are resolved inside the sandbox, once
// per run, into shared objects: the fully expanded tree of the real spec is
// about 11 MB of JSON, the raw spec under 1 MB. A ref met again while it is
// still being resolved becomes `{ $circular: ref }`.
const SEARCH_PRELUDE = `
const __resolveRefs = root => {
  const cache = new Map()
  const active = new Set()
  const walk = node => {
    if (Array.isArray(node)) return node.map(walk)
    if (node === null || typeof node !== 'object') return node
    const ref = node.$ref
    if (typeof ref === 'string' && ref.startsWith('#/')) {
      if (cache.has(ref)) return cache.get(ref)
      if (active.has(ref)) return { $circular: ref }
      active.add(ref)
      let target = root
      for (const part of ref.slice(2).split('/')) {
        target = target?.[part.replaceAll('~1', '/').replaceAll('~0', '~')]
      }
      const resolved = walk(target)
      active.delete(ref)
      cache.set(ref, resolved)
      return resolved
    }
    const out = {}
    for (const key of Object.keys(node)) out[key] = walk(node[key])
    return out
  }
  return walk(root)
}
let __spec
const spec = async () => (__spec ??= __resolveRefs(await __openapi()))
`

let openApiSpec: Promise<unknown> | undefined

export function defineSearchTool(): ValidatedToolSpec {
  return {
    name: 'search',
    title: 'Search the Socket API spec',
    description: `Search the Socket API's OpenAPI 3 spec by writing JavaScript. Use it to find the endpoint, parameters and response shape before calling \`execute\`.

Your code is an async arrow function run in a sandbox with no network. \`await spec()\` returns the spec with every $ref resolved inline. Paths are relative to the /v0 base. Return only what you need.

async () => {
  const s = await spec()
  return Object.entries(s.paths).flatMap(([path, ops]) =>
    Object.entries(ops)
      .filter(([method, op]) => method === 'get' && /alert/i.test(path + op.summary))
      .map(([, op]) => ({ path, summary: op.summary, params: op.parameters?.map(p => p.name) })))
}`,
    ...codeSchema,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    },
    async handler(args) {
      return toToolResult(
        await runInSandbox(String(args['code']), {
          hostFunctions: { __openapi: loadOpenApiSpec },
          memoryLimitBytes: MEMORY_LIMIT_BYTES,
          prelude: SEARCH_PRELUDE,
          timeoutMs: SEARCH_TIMEOUT_MS,
        }),
      )
    },
  }
}

export function defineExecuteTool(): ValidatedToolSpec {
  return {
    name: 'execute',
    title: 'Call the Socket API',
    description: `Call the Socket API by writing JavaScript. Find endpoints with \`search\` first.

Your code is an async arrow function run in a sandbox with no network. It can call:
  request({ path: string, query?: Record<string, string | number | boolean> }): Promise<any>
\`path\` is relative to /v0, e.g. "/organizations". Only GET is allowed. The response body is returned (parsed when JSON); a non-2xx status throws. Up to ${MAX_REQUESTS_PER_EXECUTE} requests per call. Combine calls and return only what you need.

async () => {
  const { organizations } = await request({ path: '/organizations' })
  const slug = Object.values(organizations)[0].slug
  return request({ path: \`/orgs/\${slug}/alerts\`, query: { per_page: 5 } })
}`,
    ...codeSchema,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: true,
    },
    async handler(args, extra) {
      const signal = AbortSignal.timeout(EXECUTE_TIMEOUT_MS)
      let requests = 0
      return toToolResult(
        await runInSandbox(String(args['code']), {
          hostFunctions: {
            request(options) {
              requests += 1
              if (requests > MAX_REQUESTS_PER_EXECUTE) {
                throw new Error(
                  `At most ${MAX_REQUESTS_PER_EXECUTE} requests per execute call`,
                )
              }
              return requestSocketApi(options, {
                accessToken: extra.accessToken,
                signal,
                userAgent: resolveMcpUserAgent(extra.userAgent),
              })
            },
          },
          memoryLimitBytes: MEMORY_LIMIT_BYTES,
          timeoutMs: EXECUTE_TIMEOUT_MS,
        }),
        extra.accessToken,
      )
    },
  }
}

// The public spec, fetched once per process. A failed fetch is not cached, so
// the next search retries it.
function loadOpenApiSpec(): Promise<unknown> {
  openApiSpec ??= (async () => {
    const res = await fetch(`${apiV0Base()}/openapi`, {
      headers: { accept: 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(SPEC_FETCH_TIMEOUT_MS),
    })
    if (!res.ok) {
      throw new Error(`Fetching the Socket OpenAPI spec failed: ${res.status}`)
    }
    return res.json()
  })()
  openApiSpec.catch(() => {
    openApiSpec = undefined
  })
  return openApiSpec
}

/**
 * The host side of the guest's `request()`. Everything the guest controls is
 * checked here: the method must be GET, and the path must resolve under the
 * API's `/v0` base on the API's own origin. The token is added here and never
 * enters the sandbox; redirects are refused so it cannot follow one elsewhere.
 */
async function requestSocketApi(
  options: unknown,
  config: {
    readonly accessToken: string
    readonly signal?: AbortSignal | undefined
    readonly userAgent: string
  },
): Promise<unknown> {
  if (!isPlainObject(options)) {
    throw new TypeError('request() takes an options object: { path, query }')
  }
  const method = options['method'] ?? 'GET'
  if (typeof method !== 'string' || method.toUpperCase() !== 'GET') {
    throw new Error(
      `Only GET requests are allowed; ${String(method)} was refused`,
    )
  }
  const path = options['path']
  if (typeof path !== 'string' || !path.startsWith('/')) {
    throw new TypeError('path must be a string starting with "/"')
  }
  // Encoded dots and slashes would survive URL parsing and could be decoded
  // by a proxy in front of the API, past the /v0 check below. Query strings
  // go through `query`.
  if (/%2e|%2f|%5c|[?#\\]/iu.test(path)) {
    throw new Error('path must not contain ?, #, \\ or encoded . / \\')
  }
  const base = new URL(apiV0Base())
  const url = new URL(base.href + path)
  if (
    url.origin !== base.origin ||
    !url.pathname.startsWith(`${base.pathname}/`)
  ) {
    throw new Error(`path must stay under ${base.pathname}`)
  }
  const query = options['query'] ?? {}
  if (!isPlainObject(query)) {
    throw new TypeError('query must be an object')
  }
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== null) {
      url.searchParams.append(key, String(value))
    }
  }
  const res = await fetch(url, {
    headers: {
      accept: 'application/json',
      authorization: `Bearer ${config.accessToken}`,
      'user-agent': config.userAgent,
    },
    redirect: 'error',
    signal: config.signal ?? null,
  })
  const text = await res.text()
  if (!res.ok) {
    throw new Error(
      `GET ${url.pathname}${url.search} returned ${res.status}: ${text.slice(0, 500)}`,
    )
  }
  const contentType = res.headers.get('content-type') ?? ''
  return /^application\/json\b/iu.test(contentType) ? JSON.parse(text) : text
}

function apiV0Base(): string {
  return `${SOCKET_API_BASE_URL.replace(/\/+$/u, '')}/v0`
}

// `secret` is the caller's token. The sandbox never sees it, but an API
// response could echo it back, so it is cut from whatever goes to the model.
function toToolResult(
  result: Awaited<ReturnType<typeof runInSandbox>>,
  secret?: string | undefined,
): ToolCallResult {
  const redact = (text: string): string =>
    secret ? text.replaceAll(secret, '[redacted token]') : text
  if (!result.ok) {
    return {
      __proto__: null,
      content: [{ type: 'text', text: redact(result.error) }],
      isError: true,
    }
  }
  const value = redact(result.value)
  const text =
    value.length > MAX_RESULT_CHARS
      ? `${value.slice(0, MAX_RESULT_CHARS)}\n[truncated: ${value.length} chars; return less data]`
      : value
  return { __proto__: null, content: [{ type: 'text', text }] }
}
