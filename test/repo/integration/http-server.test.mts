/**
 * @file The HTTP transport's wire contract, driven against a real
 *   `node:http` server wired the way `startHttpServer` wires one. The
 *   2026-07-28 revision serves statelessly — no `initialize` handshake, no
 *   `Mcp-Session-Id` — while the 2025-era handshake keeps working through the
 *   handler's legacy fallback.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import process from 'node:process'

import {
  Client,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client'
import { toNodeHandler } from '@modelcontextprotocol/node'
import { createMcpHandler } from '@modelcontextprotocol/server'
import { httpRequest } from '@socketsecurity/lib-stable/http-request/request'
import type { HttpResponse } from '@socketsecurity/lib-stable/http-request/response-types'
import nock from 'nock'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'

import { routeRequest } from '../../../lib/http-server.mts'
import { createConfiguredServer } from '../../../lib/server.mts'
import { VERSION } from '../../../lib/version.mts'

const MODERN_PROTOCOL_VERSION = '2026-07-28'
const LEGACY_PROTOCOL_VERSION = '2025-06-18'
const MAX_POST_BODY_BYTES = 4 * 1024 * 1024
const ORIGINAL_AUDIT_PATH = process.env['SOCKET_MCP_AUDIT_LOG']
const ORIGINAL_AUDIT_SINK = process.env['SOCKET_MCP_AUDIT_SINK']

// The per-request `_meta` envelope every 2026-07-28 request carries. Paired
// with the `Mcp-Method` header, it is what routes a request to modern serving.
const MODERN_META = {
  'io.modelcontextprotocol/clientCapabilities': {},
  'io.modelcontextprotocol/clientInfo': { name: 'contract', version: '0.0.0' },
  'io.modelcontextprotocol/protocolVersion': MODERN_PROTOCOL_VERSION,
}

// The caller's own Socket API token. With OAuth off, every MCP request must
// carry one; a request without it gets 401 before reaching the MCP handler.
const CLIENT_AUTH = { authorization: 'Bearer contract-test-token' }

let httpServer: Server
let endpoint: string
let auditTempDirectory = ''

// The slice of a `tools/list` wire response these cases read.
interface WireToolsListMessage {
  result: {
    cacheScope?: string | undefined
    tools: Array<{ name: string }>
    ttlMs?: number | undefined
  }
}

// The SSE-framed response body carries the JSON-RPC message on a `data:`
// line. Legacy serving always frames this way — the 2025 `enableJsonResponse`
// knob has no equivalent on the handler's legacy fallback leg.
function parseSseData(text: string): unknown {
  const line = text.split(/\r?\n/).find(l => l.startsWith('data: '))
  if (!line) {
    throw new Error(`No SSE data frame in response: ${text}`)
  }
  return JSON.parse(line.slice('data: '.length))
}

async function postJson(
  body: unknown,
  headers?: Record<string, string> | undefined,
): Promise<HttpResponse> {
  return await httpRequest(endpoint, {
    method: 'POST',
    headers: {
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      ...CLIENT_AUTH,
      ...headers,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
}

async function postModern(
  method: string,
  params?: Record<string, unknown> | undefined,
  extraHeaders?: Record<string, string> | undefined,
): Promise<HttpResponse> {
  return await postJson(
    {
      jsonrpc: '2.0',
      id: 1,
      method,
      params: { ...params, _meta: MODERN_META },
    },
    {
      'mcp-method': method,
      'mcp-protocol-version': MODERN_PROTOCOL_VERSION,
      ...extraHeaders,
    },
  )
}

beforeEach(async () => {
  auditTempDirectory = mkdtempSync(path.join(tmpdir(), 'mcp-http-test-'))
  process.env['SOCKET_MCP_AUDIT_LOG'] = path.join(
    auditTempDirectory,
    'audit.jsonl',
  )
  process.env['SOCKET_MCP_AUDIT_SINK'] = 'jsonl'
  // One handler for the server, exactly as startHttpServer builds it.
  const mcpHandler = toNodeHandler(createMcpHandler(createConfiguredServer))
  let port = 0
  httpServer = createServer((req, res) => {
    void routeRequest(mcpHandler, req, res, port)
  })
  await new Promise<void>(resolve => {
    httpServer.listen(0, '127.0.0.1', resolve)
  })
  const address = httpServer.address()
  port = typeof address === 'object' && address !== null ? address.port : 0
  endpoint = `http://127.0.0.1:${port}/`
})

afterEach(async () => {
  nock.cleanAll()
  httpServer.closeAllConnections()
  await new Promise<void>(resolve => {
    httpServer.close(() => resolve())
  })
  if (ORIGINAL_AUDIT_PATH === undefined) {
    delete process.env['SOCKET_MCP_AUDIT_LOG']
  } else {
    process.env['SOCKET_MCP_AUDIT_LOG'] = ORIGINAL_AUDIT_PATH
  }
  if (ORIGINAL_AUDIT_SINK === undefined) {
    delete process.env['SOCKET_MCP_AUDIT_SINK']
  } else {
    process.env['SOCKET_MCP_AUDIT_SINK'] = ORIGINAL_AUDIT_SINK
  }
  if (auditTempDirectory) {
    rmSync(auditTempDirectory, { recursive: true, force: true })
    auditTempDirectory = ''
  }
})

describe('sign-in with OAuth off', () => {
  test.each([
    {
      label: 'a legacy initialize without MCP-Protocol-Version',
      body: {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: LEGACY_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'contract', version: '0.0.0' },
        },
      },
      headers: {},
    },
    {
      label: 'a legacy initialize with MCP-Protocol-Version',
      body: {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: LEGACY_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'contract', version: '0.0.0' },
        },
      },
      headers: { 'mcp-protocol-version': LEGACY_PROTOCOL_VERSION },
    },
    {
      label: 'a 2026-07-28 tools/list',
      body: {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
        params: { _meta: MODERN_META },
      },
      headers: {
        'mcp-method': 'tools/list',
        'mcp-protocol-version': MODERN_PROTOCOL_VERSION,
      },
    },
    {
      label: 'a depscore tools/call',
      body: {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'depscore',
          arguments: { packages: [{ depname: 'express', version: '4.18.2' }] },
        },
      },
      headers: {},
    },
  ])('$label without a token gets 401', async ({ body, headers }) => {
    const res = await httpRequest(endpoint, {
      method: 'POST',
      headers: {
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
        ...headers,
      },
      body: JSON.stringify(body),
    })
    expect(res.status).toBe(401)
    expect(res.headers['www-authenticate']).toBe('Bearer')
    expect(res.json()).toEqual({
      error: 'invalid_request',
      error_description:
        "Missing Socket API token. Send your own Socket API token as 'Authorization: Bearer <token>'.",
    })
  })

  test('a Bearer header with extra text after the token gets the same 401', async () => {
    const res = await postJson(
      { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      { authorization: 'Bearer contract-test-token extra' },
    )
    expect(res.status).toBe(401)
    expect(res.headers['www-authenticate']).toBe('Bearer')
    expect(res.json()).toMatchObject({ error: 'invalid_request' })
  })

  test('a non-Bearer credential gets the same 401', async () => {
    const res = await postJson(
      { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      { authorization: 'Basic ZGVwbG95OnNoYXJlZA==' },
    )
    expect(res.status).toBe(401)
    expect(res.headers['www-authenticate']).toBe('Bearer')
  })
})

describe('stateless serving', () => {
  test('forwards the MCP client user agent to the Socket API', async () => {
    const clientUserAgent = 'mcp-client/1.2.3'
    const expectedUserAgent = `socket-mcp/${VERSION} node/${process.version} ${process.platform}/${process.arch} ${clientUserAgent}`
    const socketApi = nock('https://api.socket.dev')
      .get('/v0/organizations')
      .matchHeader('user-agent', value => value.endsWith(expectedUserAgent))
      .reply(200, { organizations: {} })

    const res = await postModern(
      'tools/call',
      { name: 'organizations', arguments: {} },
      {
        authorization: 'Bearer tok',
        'mcp-name': 'organizations',
        'user-agent': clientUserAgent,
      },
    )

    expect(res.status).toBe(200)
    expect(res.json()).toMatchObject({
      id: 1,
      jsonrpc: '2.0',
      result: {
        content: [{ type: 'text' }],
      },
    })
    expect(socketApi.isDone()).toBe(true)
  })

  test('answers tools/call with no prior initialize and no session id', async () => {
    const res = await postModern(
      'tools/call',
      { name: 'organizations', arguments: {} },
      { 'mcp-name': 'organizations' },
    )
    expect(res.status).toBe(200)
    expect(res.headers['mcp-session-id']).toBeUndefined()
    // No token is configured, so the tool answers with its structured
    // AUTH_REQUIRED result — the point is that the call was served at all.
    expect(res.json()).toMatchObject({
      id: 1,
      jsonrpc: '2.0',
      result: { isError: true },
    })
  })

  test('answers tools/list with no prior initialize and no session id', async () => {
    const res = await postModern('tools/list')
    expect(res.status).toBe(200)
    expect(res.headers['mcp-session-id']).toBeUndefined()
    const message = res.json<WireToolsListMessage>()
    expect(message.result.tools.map(t => t.name)).toContain('depscore')
  })

  test('stamps the configured cache metadata onto a 2026-era tools/list', async () => {
    const message = (
      await postModern('tools/list')
    ).json<WireToolsListMessage>()
    expect(message.result.ttlMs).toBe(3_600_000)
    expect(message.result.cacheScope).toBe('public')
  })

  test('a modern client lists tools and reads the cache metadata', async () => {
    const client = new Client(
      { name: 'modern', version: '0.0.0' },
      { versionNegotiation: { mode: { pin: MODERN_PROTOCOL_VERSION } } },
    )
    const transport = new StreamableHTTPClientTransport(new URL(endpoint), {
      requestInit: { headers: CLIENT_AUTH },
    })
    try {
      await client.connect(transport)
      const listed = await client.listTools()
      expect(listed.tools.map(t => t.name)).toContain('depscore')
      expect(listed['ttlMs']).toBe(3_600_000)
      expect(listed['cacheScope']).toBe('public')
    } finally {
      await client.close()
    }
  })

  test('a modern client dispatches tools/call', async () => {
    const client = new Client(
      { name: 'modern-call', version: '0.0.0' },
      { versionNegotiation: { mode: { pin: MODERN_PROTOCOL_VERSION } } },
    )
    const transport = new StreamableHTTPClientTransport(new URL(endpoint), {
      requestInit: { headers: CLIENT_AUTH },
    })
    try {
      await client.connect(transport)
      const result = await client.callTool({
        name: 'does-not-exist',
        arguments: {},
      })
      expect(result.isError).toBe(true)
      const { 0: block } = result.content
      expect(block?.type === 'text' && block.text).toMatch(
        /Unknown tool: does-not-exist/,
      )
    } finally {
      await client.close()
    }
  })
})

describe('2025-era compatibility', () => {
  test('answers a legacy initialize handshake, SSE-framed', async () => {
    const res = await postJson({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: LEGACY_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'legacy', version: '0.0.0' },
      },
    })
    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toMatch(/text\/event-stream/)
    expect(res.headers['mcp-session-id']).toBeUndefined()
    expect(parseSseData(res.text())).toMatchObject({
      id: 1,
      result: {
        protocolVersion: LEGACY_PROTOCOL_VERSION,
        serverInfo: { name: 'socket' },
      },
    })
  })

  test('serves a bare tools/list with no handshake at all', async () => {
    const res = await postJson({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
    expect(res.status).toBe(200)
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the SSE frame is untyped JSON; the fields read on the next line are asserted immediately.
    const message = parseSseData(res.text()) as WireToolsListMessage
    expect(message.result.tools.map(t => t.name)).toContain('depscore')
  })

  test('a legacy client completes the handshake and lists tools', async () => {
    const client = new Client({ name: 'legacy', version: '0.0.0' })
    const transport = new StreamableHTTPClientTransport(new URL(endpoint), {
      requestInit: { headers: CLIENT_AUTH },
    })
    try {
      await client.connect(transport)
      const { tools } = await client.listTools()
      expect(tools.map(t => t.name)).toContain('depscore')
    } finally {
      await client.close()
    }
  })
})

describe('the /mcp alias', () => {
  test.each(['mcp', 'mcp/'])(
    'serves a stateless tools/list on /%s',
    async suffix => {
      const res = await httpRequest(`${endpoint}${suffix}`, {
        method: 'POST',
        headers: {
          accept: 'application/json, text/event-stream',
          'content-type': 'application/json',
          'mcp-method': 'tools/list',
          'mcp-protocol-version': MODERN_PROTOCOL_VERSION,
          ...CLIENT_AUTH,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/list',
          params: { _meta: MODERN_META },
        }),
      })
      expect(res.status).toBe(200)
      const message = res.json<WireToolsListMessage>()
      expect(message.result.tools.map(t => t.name)).toContain('depscore')
    },
  )

  test.each(['mcp', 'mcp/'])(
    'answers a legacy initialize handshake on /%s',
    async suffix => {
      const res = await httpRequest(`${endpoint}${suffix}`, {
        method: 'POST',
        headers: {
          accept: 'application/json, text/event-stream',
          'content-type': 'application/json',
          ...CLIENT_AUTH,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: LEGACY_PROTOCOL_VERSION,
            capabilities: {},
            clientInfo: { name: 'contract', version: '0.0.0' },
          },
        }),
      })
      expect(res.status).toBe(200)
      expect(parseSseData(res.text())).toMatchObject({
        id: 1,
        result: { protocolVersion: LEGACY_PROTOCOL_VERSION },
      })
    },
  )

  test.each(['GET', 'DELETE'])(
    'hands %s on /mcp to the MCP handler, which answers its native 405',
    async method => {
      const res = await httpRequest(`${endpoint}mcp`, {
        method,
        headers: { accept: 'text/event-stream', ...CLIENT_AUTH },
      })
      expect(res.status).toBe(405)
      expect(res.json()).toMatchObject({
        error: { code: -32_000, message: 'Method not allowed.' },
      })
    },
  )

  test('a modern SDK client registered at /mcp lists tools', async () => {
    const client = new Client(
      { name: 'alias', version: '0.0.0' },
      { versionNegotiation: { mode: { pin: MODERN_PROTOCOL_VERSION } } },
    )
    const transport = new StreamableHTTPClientTransport(
      new URL(`${endpoint}mcp`),
      { requestInit: { headers: CLIENT_AUTH } },
    )
    try {
      await client.connect(transport)
      const listed = await client.listTools()
      expect(listed.tools.map(t => t.name)).toContain('depscore')
    } finally {
      await client.close()
    }
  })

  test('a 2025-era SDK client registered at /mcp/ completes the handshake', async () => {
    const client = new Client({ name: 'alias-legacy', version: '0.0.0' })
    const transport = new StreamableHTTPClientTransport(
      new URL(`${endpoint}mcp/`),
      { requestInit: { headers: CLIENT_AUTH } },
    )
    try {
      await client.connect(transport)
      const listed = await client.listTools()
      expect(listed.tools.map(t => t.name)).toContain('depscore')
    } finally {
      await client.close()
    }
  })

  test('/mcp without a token gets the same 401 as the root path', async () => {
    const res = await httpRequest(`${endpoint}mcp`, {
      method: 'POST',
      headers: {
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    })
    expect(res.status).toBe(401)
    expect(res.headers['www-authenticate']).toBe('Bearer')
  })

  test.each(['mcp/tools', 'mcpx', 'api/mcp'])(
    'answers 404 on /%s',
    async suffix => {
      const res = await httpRequest(`${endpoint}${suffix}`, {
        method: 'POST',
        headers: {
          accept: 'application/json, text/event-stream',
          'content-type': 'application/json',
          ...CLIENT_AUTH,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      })
      expect(res.status).toBe(404)
    },
  )
})

describe('error and limit handling', () => {
  test('answers malformed JSON with 400 and JSON-RPC -32700', async () => {
    const res = await postJson('not json at all')
    expect(res.status).toBe(400)
    expect(res.json()).toMatchObject({
      jsonrpc: '2.0',
      error: { code: -32_700, message: 'Parse error' },
    })
  })

  test('answers a GET with the adapter native 405', async () => {
    const res = await httpRequest(endpoint, {
      headers: { accept: 'text/event-stream', ...CLIENT_AUTH },
    })
    expect(res.status).toBe(405)
    expect(res.json()).toMatchObject({
      error: { code: -32_000, message: 'Method not allowed.' },
    })
  })

  test('answers a session-teardown request with the adapter native 405', async () => {
    const res = await httpRequest(endpoint, {
      method: 'DELETE',
      headers: CLIENT_AUTH,
    })
    expect(res.status).toBe(405)
    expect(res.json()).toMatchObject({
      error: { code: -32_000, message: 'Method not allowed.' },
    })
  })

  test('answers a non-MCP method with our own 405', async () => {
    const res = await httpRequest(endpoint, {
      method: 'PUT',
      headers: CLIENT_AUTH,
    })
    expect(res.status).toBe(405)
    expect(res.text()).toBe('Method not allowed')
  })

  test('answers a body over the 4 MB cap with a deliverable 413', async () => {
    // The oversized upload stops being read at the cap, but the socket stays
    // alive until the response has flushed, so the client reads the 413
    // instead of a socket error.
    const res = await postJson('a'.repeat(MAX_POST_BODY_BYTES + 1))
    expect(res.status).toBe(413)
    expect(res.json()).toMatchObject({
      jsonrpc: '2.0',
      error: { code: -32_600, message: 'Request body too large' },
    })
    expect((await postModern('tools/list')).status).toBe(200)
  })

  test('answers /health without an Origin header', async () => {
    const res = await httpRequest(`${endpoint}health`)
    expect(res.status).toBe(200)
    expect(res.json()).toMatchObject({
      service: 'socket-mcp',
      status: 'healthy',
    })
  })
})

describe('events/stream standard headers', () => {
  // An unknown event name keeps each case short: the header check runs first,
  // and a stream that passes it is answered -32023 instead of staying open.
  const streamParams = {
    name: 'no.such.event',
    arguments: { org_slug: 'my-org' },
    cursor: null,
  }

  test('rejects events/stream without the Mcp-Name header', async () => {
    const res = await postModern('events/stream', streamParams)
    expect(res.status).toBe(400)
    expect(res.json()).toMatchObject({
      error: {
        code: -32_020,
        message: expect.stringContaining('Mcp-Name header is absent'),
      },
    })
  })

  test('rejects events/stream whose Mcp-Name differs from params.name', async () => {
    const res = await postModern('events/stream', streamParams, {
      'mcp-name': 'socket.alert.created',
    })
    expect(res.status).toBe(400)
    expect(res.json()).toMatchObject({ error: { code: -32_020 } })
  })

  test('serves events/stream when Mcp-Name matches, plain or Base64', async () => {
    const plain = await postModern('events/stream', streamParams, {
      'mcp-name': 'no.such.event',
    })
    expect(plain.json()).toMatchObject({ error: { code: -32_023 } })
    const encoded = Buffer.from('no.such.event').toString('base64')
    const sentinel = await postModern('events/stream', streamParams, {
      'mcp-name': `=?base64?${encoded}?=`,
    })
    expect(sentinel.json()).toMatchObject({ error: { code: -32_023 } })
  })

  test('events/list carries resultType complete on the wire', async () => {
    const res = await postModern('events/list')
    expect(res.json()).toMatchObject({ result: { resultType: 'complete' } })
  })

  test('requires Mcp-Name on a 2025-era events/stream too', async () => {
    const legacy = (headers?: Record<string, string>) =>
      postJson(
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'events/stream',
          params: streamParams,
        },
        { 'mcp-protocol-version': LEGACY_PROTOCOL_VERSION, ...headers },
      )
    const missing = await legacy()
    expect(missing.status).toBe(400)
    expect(missing.json()).toMatchObject({ error: { code: -32_020 } })
    expect(
      parseSseData((await legacy({ 'mcp-name': 'no.such.event' })).text()),
    ).toMatchObject({ error: { code: -32_023 } })
  })
})
