import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import process from 'node:process'

import { toNodeHandler } from '@modelcontextprotocol/node'
import { createMcpHandler } from '@modelcontextprotocol/server'
import nock from 'nock'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

import { routeRequest } from '../../../lib/http-server.mts'
import {
  createConfiguredServer,
  setStaticApiKey,
} from '../../../lib/server.mts'
import {
  buildToolCompletionEvent,
  emitToolCompletionEvent,
  TOOL_COMPLETION_IPC_ENV,
} from '../../../lib/tool-completion.mts'
import type { ToolCompletionInput } from '../../../lib/tool-completion.mts'

const API = 'https://api.socket.dev'
const MODERN_PROTOCOL_VERSION = '2026-07-28'
const MODERN_META = {
  'io.modelcontextprotocol/clientCapabilities': {},
  'io.modelcontextprotocol/clientInfo': {
    name: 'completion-test',
    version: '1',
  },
  'io.modelcontextprotocol/protocolVersion': MODERN_PROTOCOL_VERSION,
}
const CALLER_TOKEN = 'synthetic_completion_caller_token'
const ARGUMENT_CANARY = 'synthetic_completion_argument_canary'
const EVENT_KEYS = [
  'cause',
  'credential',
  'durationMs',
  'family',
  'outcome',
  'source',
  'tool',
  'traffic',
  'type',
  'version',
]

const originalEnv = process.env[TOOL_COMPLETION_IPC_ENV]
const originalSend = process.send
const originalConnected = Object.getOwnPropertyDescriptor(process, 'connected')
let sent: unknown[] = []
let tempDirectory = ''
let httpServer: Server | undefined
let endpoint = ''

function installChannel(): void {
  sent = []
  process.env[TOOL_COMPLETION_IPC_ENV] = '1'
  process.send = ((message: unknown, ...rest: unknown[]) => {
    sent.push(message)
    const callback = rest.find(item => typeof item === 'function')
    if (typeof callback === 'function') {
      callback(null)
    }
    return true
  }) as NonNullable<typeof process.send>
  Object.defineProperty(process, 'connected', {
    configurable: true,
    value: true,
  })
}

function restoreChannel(): void {
  if (originalEnv === undefined) {
    delete process.env[TOOL_COMPLETION_IPC_ENV]
  } else {
    process.env[TOOL_COMPLETION_IPC_ENV] = originalEnv
  }
  if (originalSend) {
    process.send = originalSend
  } else {
    Reflect.deleteProperty(process, 'send')
  }
  if (originalConnected) {
    Object.defineProperty(process, 'connected', originalConnected)
  } else {
    Reflect.deleteProperty(process, 'connected')
  }
}

beforeEach(async () => {
  tempDirectory = mkdtempSync(path.join(tmpdir(), 'mcp-completion-'))
  vi.stubEnv('SOCKET_MCP_AUDIT_LOG', path.join(tempDirectory, 'audit.jsonl'))
  vi.stubEnv('SOCKET_MCP_AUDIT_SINK', 'jsonl')
  installChannel()
  setStaticApiKey('synthetic_shared_operator_key', { shared: true })
  const mcpHandler = toNodeHandler(
    createMcpHandler(context => createConfiguredServer(context, 'http')),
  )
  let port = 0
  httpServer = createServer((request, response) => {
    void routeRequest(mcpHandler, request, response, port)
  })
  const activeServer = httpServer
  await new Promise<void>((resolve, reject) => {
    activeServer.once('error', reject)
    activeServer.listen(0, '127.0.0.1', () => {
      activeServer.off('error', reject)
      resolve()
    })
  })
  const address = activeServer.address()
  port = typeof address === 'object' && address !== null ? address.port : 0
  endpoint = `http://127.0.0.1:${port}/`
  nock.disableNetConnect()
  nock.enableNetConnect(/^127\.0\.0\.1(?::\d+)?$/u)
})

afterEach(async () => {
  nock.cleanAll()
  nock.enableNetConnect()
  if (httpServer) {
    const activeServer = httpServer
    activeServer.closeAllConnections()
    await new Promise<void>(resolve => activeServer.close(() => resolve()))
    httpServer = undefined
  }
  setStaticApiKey('')
  restoreChannel()
  vi.unstubAllEnvs()
  rmSync(tempDirectory, { recursive: true, force: true })
})

async function callTool(
  name: string,
  args: Record<string, unknown>,
  headers: Record<string, string> = {},
  id: string | number = 1,
): Promise<{ isError?: boolean; content?: Array<{ text?: string }> }> {
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${CALLER_TOKEN}`,
      'content-type': 'application/json',
      'mcp-method': 'tools/call',
      'mcp-name': name,
      'mcp-protocol-version': MODERN_PROTOCOL_VERSION,
      ...headers,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name, arguments: args, _meta: MODERN_META },
    }),
  })
  expect(response.status).toBe(200)
  const body: unknown = await response.json()
  const result = (body as { result?: unknown }).result
  return result as { isError?: boolean; content?: Array<{ text?: string }> }
}

function onlyEvent(
  keys: readonly string[] = EVENT_KEYS,
): Record<string, unknown> {
  expect(sent).toHaveLength(1)
  const [event] = sent
  expect(Object.keys(event as object).sort()).toEqual(keys)
  const encoded = JSON.stringify(event)
  expect(encoded).not.toContain(CALLER_TOKEN)
  expect(encoded).not.toContain(ARGUMENT_CANARY)
  expect(encoded).not.toContain('sha256:')
  return event as Record<string, unknown>
}

const CALL_ID = '3f2b8c1e-9d4a-4e6b-8f1c-2a7d5e9b0c13'
const CALL_ID_HEADERS = { 'x-socket-mcp-call-id': CALL_ID }
const CALL_ID_EVENT_KEYS = [
  ...EVENT_KEYS,
  'callId',
  'requestId',
  'resources',
  'resourcesTruncated',
].sort()

const depscoreArgs = {
  packages: [{ depname: 'lodash', ecosystem: 'npm', version: '4.17.21' }],
}

describe('tool completion events over real HTTP dispatch', () => {
  test('a scored depscore call completes as success on the API-key path', async () => {
    nock(API)
      .post('/v0/purl')
      .query(true)
      .reply(
        200,
        `${JSON.stringify({
          type: 'npm',
          name: 'lodash',
          version: '4.17.21',
          score: { overall: 0.8, supplyChain: 0.9, quality: 0.8 },
        })}\n`,
        { 'content-type': 'application/x-ndjson' },
      )
    nock(API).post('/v0/alert-types').query(true).reply(200, [])

    const result = await callTool('depscore', depscoreArgs, {
      'x-socket-mcp-traffic': 'probe',
    })

    expect(result.isError).toBeUndefined()
    const event = onlyEvent()
    expect(event).toMatchObject({
      type: 'socket-mcp.tool_call.completed',
      version: 1,
      tool: 'depscore',
      outcome: 'success',
      cause: 'none',
      credential: 'api_key',
      traffic: 'probe',
    })
    expect(event['durationMs']).toBeTypeOf('number')
    expect(event['durationMs']).toBeGreaterThanOrEqual(0)
    // The test client is not a known one, and sent no plugin marker.
    expect(event).toMatchObject({ family: 'other', source: 'none' })
  })

  test('carries the client family and the plugin source as bounded values', async () => {
    nock(API).post('/v0/purl').query(true).reply(503, 'unavailable')

    await callTool('depscore', depscoreArgs, {
      'user-agent': 'claude-code/2.1.0',
      'x-socket-source': 'cursor/1.2.0',
    })

    // The name is unknown, so the User-Agent decides the family; the source is
    // the plugin the request named, never its version.
    expect(onlyEvent()).toMatchObject({
      family: 'claude-code',
      source: 'cursor',
    })
  })

  test('an upstream 5xx surfaces as a failure inside an HTTP 200', async () => {
    nock(API).post('/v0/purl').query(true).reply(503, 'unavailable')

    const result = await callTool('depscore', depscoreArgs)

    expect(result.isError).toBe(true)
    expect(onlyEvent()).toMatchObject({
      tool: 'depscore',
      outcome: 'failure',
      cause: 'upstream_5xx',
      traffic: 'user',
    })
  })

  test('an upstream 401 is a denied call', async () => {
    nock(API).post('/v0/purl').query(true).reply(401, 'nope')

    await callTool('depscore', depscoreArgs)

    expect(onlyEvent()).toMatchObject({
      outcome: 'denied',
      cause: 'upstream_denied',
    })
  })

  test('invalid input and unknown tools still complete exactly once', async () => {
    await callTool('alerts', { unexpected: { canary: ARGUMENT_CANARY } })
    expect(onlyEvent()).toMatchObject({ tool: 'alerts', outcome: 'invalid' })

    sent = []
    await callTool(ARGUMENT_CANARY, {})
    expect(onlyEvent()).toMatchObject({
      tool: 'other',
      outcome: 'unknown',
      cause: 'none',
    })
  })

  test('a client-sent traffic value other than probe reads as user', async () => {
    await callTool(
      'alerts',
      { unexpected: true },
      { 'x-socket-mcp-traffic': `probe-${ARGUMENT_CANARY}` },
    )
    expect(onlyEvent()).toMatchObject({ traffic: 'user' })
  })

  test('a host call id echoes the JSON-RPC id and the audited resources', async () => {
    nock(API).post('/v0/purl').query(true).reply(503, 'unavailable')

    await callTool('depscore', depscoreArgs, CALL_ID_HEADERS, 'rpc-7')

    expect(onlyEvent(CALL_ID_EVENT_KEYS)).toMatchObject({
      callId: CALL_ID,
      requestId: 'rpc-7',
      outcome: 'failure',
      resources: [
        {
          kind: 'package',
          ecosystem: 'npm',
          name: 'lodash',
          version: '4.17.21',
        },
      ],
      resourcesTruncated: false,
    })
  })

  test('keeps a JSON-RPC id of 0', async () => {
    await callTool('alerts', { org_slug: 'example-org' }, CALL_ID_HEADERS, 0)

    expect(onlyEvent(CALL_ID_EVENT_KEYS)).toMatchObject({
      callId: CALL_ID,
      requestId: 0,
      resources: [{ kind: 'organization', orgSlug: 'example-org' }],
    })
  })

  test('drops a JSON-RPC id longer than the audit event keeps', async () => {
    await callTool(
      'alerts',
      { unexpected: true },
      CALL_ID_HEADERS,
      'x'.repeat(129),
    )

    const keys = CALL_ID_EVENT_KEYS.filter(key => key !== 'requestId')
    expect(onlyEvent(keys)).toMatchObject({ callId: CALL_ID })
  })

  test('an invalid-input call echoes no resources', async () => {
    await callTool(
      'alerts',
      { org_slug: 'example-org', unexpected: { canary: ARGUMENT_CANARY } },
      CALL_ID_HEADERS,
    )

    expect(onlyEvent(CALL_ID_EVENT_KEYS)).toMatchObject({
      callId: CALL_ID,
      requestId: 1,
      outcome: 'invalid',
      resources: [],
      resourcesTruncated: false,
    })
  })

  test.each([
    ['an uppercase UUID', CALL_ID.toUpperCase()],
    ['a braced UUID', `{${CALL_ID}}`],
    ['a non-UUID', ARGUMENT_CANARY],
    ['an empty value', ''],
  ])(
    '%s as the call id leaves the message unchanged',
    async (_label, value) => {
      await callTool(
        'alerts',
        { unexpected: true },
        { 'x-socket-mcp-call-id': value },
      )

      expect(onlyEvent()).toMatchObject({ tool: 'alerts', outcome: 'invalid' })
    },
  )

  async function postBatch(protocolVersion: string, meta?: object) {
    return fetch(endpoint, {
      method: 'POST',
      headers: {
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${CALLER_TOKEN}`,
        'content-type': 'application/json',
        'mcp-protocol-version': protocolVersion,
        ...CALL_ID_HEADERS,
      },
      body: JSON.stringify(
        [1, 2].map(id => ({
          jsonrpc: '2.0',
          id,
          method: 'tools/call',
          params: {
            name: 'alerts',
            arguments: { unexpected: true },
            ...(meta === undefined ? {} : { _meta: meta }),
          },
        })),
      ),
    })
  }

  test('each call in a legacy JSON-RPC batch carries the same call id', async () => {
    const response = await postBatch('2025-03-26')

    expect(response.status).toBe(200)
    await response.text()
    expect(sent).toHaveLength(2)
    expect(sent).toMatchObject([
      { callId: CALL_ID, requestId: 1 },
      { callId: CALL_ID, requestId: 2 },
    ])
  })

  test('a 2026-07-28 batch is refused before any tool runs', async () => {
    const response = await postBatch(MODERN_PROTOCOL_VERSION, MODERN_META)

    expect(response.status).toBe(400)
    await response.text()
    expect(sent).toHaveLength(0)
  })

  test('sends nothing without the opt-in variable', async () => {
    delete process.env[TOOL_COMPLETION_IPC_ENV]
    await callTool('alerts', { unexpected: true })
    expect(sent).toHaveLength(0)
  })
})

describe('tool completion event construction', () => {
  test('bounds every field it carries', () => {
    expect(
      buildToolCompletionEvent({
        cause: undefined,
        credential: 'oauth',
        durationMs: Number.NaN,
        outcome: 'success',
        registered: false,
        tool: ARGUMENT_CANARY,
        trafficHeader: ' PROBE ',
      }),
    ).toEqual({
      type: 'socket-mcp.tool_call.completed',
      version: 1,
      cause: 'none',
      credential: 'oauth',
      durationMs: 0,
      family: 'unknown',
      outcome: 'success',
      source: 'none',
      tool: 'other',
      traffic: 'probe',
    })
    expect(
      buildToolCompletionEvent({
        cause: 'timeout',
        credential: 'api_key',
        durationMs: 12.6,
        outcome: 'failure',
        registered: true,
        tool: 'depscore',
        trafficHeader: null,
      }),
    ).toMatchObject({ durationMs: 13, traffic: 'user', cause: 'timeout' })
  })

  test('adds the audit fields only with a valid call id', () => {
    const base: ToolCompletionInput = {
      audit: {
        requestId: 0,
        resources: [{ kind: 'organization', orgSlug: 'example-org' }],
        resourcesTruncated: false,
      },
      cause: undefined,
      credential: 'oauth',
      durationMs: 1,
      outcome: 'success',
      registered: true,
      tool: 'alerts',
      trafficHeader: null,
    }
    for (const header of [undefined, null, '', ` ${CALL_ID}`, `${CALL_ID}\n`]) {
      expect(
        Object.keys(
          buildToolCompletionEvent({ ...base, callIdHeader: header }),
        ).sort(),
      ).toEqual(EVENT_KEYS)
    }
    expect(
      buildToolCompletionEvent({ ...base, callIdHeader: CALL_ID }),
    ).toMatchObject({
      callId: CALL_ID,
      requestId: 0,
      resources: [{ kind: 'organization', orgSlug: 'example-org' }],
      resourcesTruncated: false,
    })
    // Without an audit record the resources are unknown, so marked truncated.
    expect(
      buildToolCompletionEvent({
        ...base,
        audit: undefined,
        callIdHeader: CALL_ID,
      }),
    ).toEqual(
      expect.objectContaining({ resources: [], resourcesTruncated: true }),
    )
    expect(
      buildToolCompletionEvent({
        ...base,
        audit: undefined,
        callIdHeader: CALL_ID,
      }),
    ).not.toHaveProperty('requestId')
  })

  test('a send that throws never reaches the caller', () => {
    process.send = (() => {
      throw new Error('channel closed')
    }) as NonNullable<typeof process.send>
    expect(() =>
      emitToolCompletionEvent(
        buildToolCompletionEvent({
          cause: undefined,
          credential: 'api_key',
          durationMs: 1,
          outcome: 'success',
          registered: true,
          tool: 'depscore',
          trafficHeader: undefined,
        }),
      ),
    ).not.toThrow()
  })
})
