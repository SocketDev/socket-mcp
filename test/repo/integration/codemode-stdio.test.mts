/**
 * @file Drives the real server over stdio with Code Mode on, against a fake
 *   Socket API on loopback. The fake serves a small OpenAPI spec and two GET
 *   endpoints, and records every request it receives.
 */

import { createServer } from 'node:http'
import type { Server } from 'node:http'
import process from 'node:process'

import { Client } from '@modelcontextprotocol/client'
import type { CallToolResult } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import { SERVER_SOURCE } from '../../../scripts/paths.mts'

const TOKEN = 'synthetic_codemode_token'

const FAKE_SPEC = {
  openapi: '3.0.0',
  info: { title: 'Fake Socket API', version: '0' },
  components: {
    parameters: {
      PerPage: { name: 'per_page', in: 'query', schema: { type: 'integer' } },
    },
    schemas: {
      Severity: { type: 'string', enum: ['low', 'high'] },
      Alert: {
        type: 'object',
        properties: {
          type: { type: 'string' },
          severity: { $ref: '#/components/schemas/Severity' },
        },
      },
      Tree: {
        type: 'object',
        properties: { child: { $ref: '#/components/schemas/Tree' } },
      },
    },
  },
  paths: {
    '/organizations': {
      get: { summary: 'List organizations', tags: ['orgs'] },
    },
    '/orgs/{org_slug}/alerts': {
      get: {
        summary: 'List alerts',
        parameters: [{ $ref: '#/components/parameters/PerPage' }],
        responses: {
          200: {
            content: {
              'application/json': {
                schema: {
                  type: 'array',
                  items: { $ref: '#/components/schemas/Alert' },
                },
              },
            },
          },
        },
      },
    },
    '/orgs/{org_slug}/tree': {
      get: {
        responses: {
          200: {
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/Tree' },
              },
            },
          },
        },
      },
    },
    '/orgs/{org_slug}/full-scans': {
      post: { summary: 'Create a full scan' },
    },
  },
}

interface SeenRequest {
  readonly authorization: string | undefined
  readonly method: string | undefined
  readonly url: string | undefined
}

const seen: SeenRequest[] = []
// Resolves when the client drops its request to /v0/slow, which never answers.
let slowClosed = Promise.withResolvers<void>()
// When set, the next /v0/openapi request never answers.
let stallNextSpec = false
let api: Server
let apiOrigin = ''

beforeAll(async () => {
  api = createServer((req, res) => {
    req.resume()
    seen.push({
      authorization: req.headers.authorization,
      method: req.method,
      url: req.url,
    })
    const url = new URL(req.url ?? '/', 'http://fake')
    const reply = (status: number, body: unknown): void => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    if (req.method !== 'GET') {
      reply(405, { error: 'fake API only serves GET' })
    } else if (url.pathname === '/v0/echo-auth') {
      reply(200, { echoed: req.headers.authorization })
    } else if (url.pathname === '/v0/huge') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(`"${'x'.repeat(11 * 1024 * 1024)}"`)
    } else if (url.pathname === '/v0/slow') {
      res.on('close', () => slowClosed.resolve())
    } else if (url.pathname === '/v0/openapi' && stallNextSpec) {
      stallNextSpec = false
    } else if (url.pathname === '/v0/openapi') {
      reply(200, FAKE_SPEC)
    } else if (url.pathname === '/v0/organizations') {
      reply(200, { organizations: { 'org-1': { slug: 'acme' } } })
    } else if (url.pathname === '/v0/orgs/acme/alerts') {
      reply(200, {
        perPage: url.searchParams.get('per_page'),
        alerts: [{ type: 'malware', severity: 'high' }],
      })
    } else {
      reply(404, { error: 'not found' })
    }
  })
  await new Promise<void>((resolve, reject) => {
    api.once('error', reject)
    api.listen(0, '127.0.0.1', resolve)
  })
  const address = api.address()
  if (!address || typeof address === 'string') {
    throw new TypeError('fake API did not bind a TCP port')
  }
  apiOrigin = `http://127.0.0.1:${address.port}`
})

afterAll(async () => {
  api.closeAllConnections()
  await new Promise<void>(resolve => api.close(() => resolve()))
})

async function startServer(codeMode: boolean): Promise<Client> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !/^(?:SOCKET_|MCP_)/u.test(key)) {
      env[key] = value
    }
  }
  env['SOCKET_API_TOKEN'] = TOKEN
  env['SOCKET_API_BASE_URL'] = apiOrigin
  // stderr is ignored below, so audit events go nowhere.
  env['SOCKET_MCP_AUDIT_SINK'] = 'stderr'
  if (codeMode) {
    env['SOCKET_MCP_CODE_MODE'] = '1'
  }
  const client = new Client({ name: 'codemode-test', version: '1.0.0' })
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [SERVER_SOURCE],
      env,
      stderr: 'ignore',
    }),
  )
  return client
}

function text(result: CallToolResult): string {
  const [block] = result.content
  return block?.type === 'text' ? block.text : ''
}

describe('Code Mode off (default)', () => {
  test('lists only the curated tools', async () => {
    const client = await startServer(false)
    try {
      const { tools } = await client.listTools()
      expect(tools.map(tool => tool.name)).not.toContain('search')
      expect(tools.map(tool => tool.name)).not.toContain('execute')
    } finally {
      await client.close()
    }
  })
})

describe('Code Mode cold search', () => {
  test('a stalled first spec fetch fails before the search deadline, and the next search refetches', async () => {
    const client = await startServer(true)
    try {
      const search = async (): Promise<CallToolResult> =>
        (await client.callTool({
          name: 'search',
          arguments: {
            code: 'async () => Object.keys((await spec()).paths).length',
          },
        })) as CallToolResult
      stallNextSpec = true
      const started = Date.now()
      const cold = await search()
      expect(cold.isError).toBe(true)
      expect(text(cold)).toMatch(/openapi[\s\S]*aborted due to timeout/u)
      expect(Date.now() - started).toBeLessThan(5_000)
      const warm = await search()
      expect(text(warm)).toBe(String(Object.keys(FAKE_SPEC.paths).length))
    } finally {
      await client.close()
    }
  })
})

describe('Code Mode on', () => {
  let client: Client

  beforeAll(async () => {
    client = await startServer(true)
  })

  afterAll(async () => {
    await client.close()
  })

  async function call(
    name: 'search' | 'execute',
    code: string,
  ): Promise<CallToolResult> {
    return (await client.callTool({
      name,
      arguments: { code },
    })) as CallToolResult
  }

  test('lists search and execute after the curated tools', async () => {
    const { tools } = await client.listTools()
    expect(tools.map(tool => tool.name)).toEqual([
      'depscore',
      'organizations',
      'alerts',
      'threat_feed',
      'dependency_search',
      'package_files',
      'package_file_contents',
      'package_file_grep',
      'search',
      'execute',
    ])
  })

  test('search queries the spec with $refs resolved', async () => {
    const result = await call(
      'search',
      `async () => {
        const s = await spec()
        const alerts = s.paths['/orgs/{org_slug}/alerts'].get
        return {
          getPaths: Object.keys(s.paths).filter(p => s.paths[p].get),
          param: alerts.parameters[0].name,
          severity: alerts.responses[200].content['application/json'].schema.items.properties.severity,
          tree: s.paths['/orgs/{org_slug}/tree'].get.responses[200].content['application/json'].schema.properties.child,
        }
      }`,
    )
    expect(result.isError).toBeFalsy()
    expect(JSON.parse(text(result))).toEqual({
      getPaths: [
        '/organizations',
        '/orgs/{org_slug}/alerts',
        '/orgs/{org_slug}/tree',
      ],
      param: 'per_page',
      severity: { type: 'string', enum: ['low', 'high'] },
      tree: { $circular: '#/components/schemas/Tree' },
    })
  })

  test('execute chains GET requests and the host adds the token', async () => {
    seen.length = 0
    const result = await call(
      'execute',
      `async () => {
        const { organizations } = await request({ path: '/organizations' })
        const slug = Object.values(organizations)[0].slug
        const page = await request({ path: '/orgs/' + slug + '/alerts', query: { per_page: 5 } })
        return { slug, page }
      }`,
    )
    expect(result.isError).toBeFalsy()
    expect(JSON.parse(text(result))).toEqual({
      slug: 'acme',
      page: { perPage: '5', alerts: [{ type: 'malware', severity: 'high' }] },
    })
    expect(seen).toEqual([
      {
        authorization: `Bearer ${TOKEN}`,
        method: 'GET',
        url: '/v0/organizations',
      },
      {
        authorization: `Bearer ${TOKEN}`,
        method: 'GET',
        url: '/v0/orgs/acme/alerts?per_page=5',
      },
    ])
  })

  test('execute surfaces a non-2xx status as a catchable error', async () => {
    const result = await call(
      'execute',
      `async () => {
        try { await request({ path: '/orgs/missing/alerts' }) } catch (e) { return e.message }
      }`,
    )
    expect(JSON.parse(text(result))).toBe(
      'GET /v0/orgs/missing/alerts returned 404: Socket API Request failed (404): not found',
    )
  })

  test.each([
    ['POST', "{ method: 'POST', path: '/orgs/acme/full-scans' }", /Only GET/],
    ['DELETE', "{ method: 'delete', path: '/orgs/acme' }", /Only GET/],
    ['a path outside /v0', "{ path: '/../openapi' }", /under \/v0/],
    ['a path naming another host', "{ path: '//evil.example/x' }", /404/],
    [
      'an encoded traversal',
      "{ path: '/orgs%2f..%2f..%2fadmin' }",
      /must not contain/,
    ],
    [
      'a query in the path',
      "{ path: '/organizations?x=1' }",
      /must not contain/,
    ],
  ])(
    'execute refuses %s without leaving /v0 on the fake API',
    async (_name, options, message) => {
      seen.length = 0
      const result = await call('execute', `async () => request(${options})`)
      expect(result.isError).toBe(true)
      expect(text(result)).toMatch(message)
      expect(seen.every(request => request.method === 'GET')).toBe(true)
      expect(seen.every(request => request.url?.startsWith('/v0/'))).toBe(true)
    },
  )

  test('execute redacts an echoed token before guest code sees it', async () => {
    const result = await call(
      'execute',
      `async () => {
        const { echoed } = await request({ path: '/echo-auth' })
        return [echoed, echoed.split('').reverse().join('')]
      }`,
    )
    const reversedToken = [...TOKEN].reverse().join('')
    expect(JSON.parse(text(result))[0]).toBe('Bearer [redacted token]')
    expect(text(result)).not.toContain(TOKEN)
    expect(text(result)).not.toContain(reversedToken)
  })

  test('execute refuses an upstream body over 10 MiB', async () => {
    const result = await call(
      'execute',
      "async () => request({ path: '/huge' }).then(() => 'read', e => e.message)",
    )
    expect(text(result)).toMatch(/exceed/i)
  })

  test('execute aborts a request still in flight when the sandbox settles', async () => {
    seen.length = 0
    slowClosed = Promise.withResolvers<void>()
    const result = await call(
      'execute',
      `async () => {
        request({ path: '/slow' }).catch(() => {})
        const started = Date.now()
        while (Date.now() - started < 500) {}
        return 'settled'
      }`,
    )
    expect(text(result)).toBe('"settled"')
    expect(seen.map(request => request.url)).toEqual(['/v0/slow'])
    const closed = await Promise.race([
      slowClosed.promise.then(() => 'closed'),
      new Promise(resolve => setTimeout(resolve, 2_000, 'still open')),
    ])
    expect(closed).toBe('closed')
  })

  test('the sandbox has no network, process, module loader or token', async () => {
    seen.length = 0
    const result = await call(
      'execute',
      `async () => {
        const probes = {
          fetch: typeof fetch,
          process: typeof process,
          require: typeof require,
          functionCtor: Function('return typeof process')(),
          ctorChain: (() => {}).constructor.constructor('return typeof require')(),
          importFs: await import('node:fs').then(() => 'loaded', e => e.message),
        }
        const globals = Object.getOwnPropertyNames(globalThis)
        return { probes, globals: globals.filter(name => !/^[A-Z]/.test(name)), dump: JSON.stringify(globals.map(n => String(globalThis[n]))).includes(${JSON.stringify(TOKEN)}) }
      }`,
    )
    expect(result.isError).toBeFalsy()
    const value = JSON.parse(text(result))
    expect(value.probes).toEqual({
      fetch: 'undefined',
      process: 'undefined',
      require: 'undefined',
      functionCtor: 'undefined',
      ctorChain: 'undefined',
      importFs: "could not load module 'node:fs'",
    })
    expect(value.globals).not.toContain('fetch')
    expect(value.dump).toBe(false)
    expect(seen).toEqual([])
  })

  test('an infinite loop times out and the server keeps serving', async () => {
    const started = Date.now()
    const result = await call('search', 'async () => { while (true) {} }')
    expect(result.isError).toBe(true)
    expect(text(result)).toBe('Timed out after 5000ms')
    expect(Date.now() - started).toBeLessThan(10_000)
    const after = await call('search', 'async () => 1 + 1')
    expect(text(after)).toBe('2')
  })
})
