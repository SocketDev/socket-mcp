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
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args, _meta: MODERN_META },
    }),
  })
  expect(response.status).toBe(200)
  const body: unknown = await response.json()
  const result = (body as { result?: unknown }).result
  return result as { isError?: boolean; content?: Array<{ text?: string }> }
}

function onlyEvent(): Record<string, unknown> {
  expect(sent).toHaveLength(1)
  const [event] = sent
  expect(Object.keys(event as object).sort()).toEqual(EVENT_KEYS)
  const encoded = JSON.stringify(event)
  expect(encoded).not.toContain(CALLER_TOKEN)
  expect(encoded).not.toContain(ARGUMENT_CANARY)
  expect(encoded).not.toContain('sha256:')
  return event as Record<string, unknown>
}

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
