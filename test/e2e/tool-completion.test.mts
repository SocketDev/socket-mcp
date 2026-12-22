import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createServer as createNetServer } from 'node:net'
import process from 'node:process'

import {
  Client,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import { SERVER_BIN } from '../../scripts/paths.mts'

const CALLER_TOKEN = 'synthetic_e2e_completion_token'
const SCORED = JSON.stringify({
  type: 'npm',
  name: 'lodash',
  version: '4.17.21',
  score: { overall: 0.82, supplyChain: 0.99, quality: 0.83 },
})

let failNextPurl = false
function serveFixtureApi(
  request: IncomingMessage,
  response: ServerResponse,
): void {
  request.resume()
  if (request.url?.startsWith('/v0/alert-types')) {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end('[]')
    return
  }
  // depscore looks up the token's organizations first; an empty list keeps
  // the legacy /v0/purl route.
  if (request.url?.startsWith('/v0/organizations')) {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end('{"organizations":{}}')
    return
  }
  if (failNextPurl) {
    failNextPurl = false
    response.writeHead(502)
    response.end('bad gateway')
    return
  }
  response.writeHead(200, { 'content-type': 'application/x-ndjson' })
  response.end(`${SCORED}\n`)
}

const fixtureApi = createServer(serveFixtureApi)
const messages: unknown[] = []
let child: ChildProcess | undefined
let endpoint = ''

async function freePort(): Promise<number> {
  const server = createNetServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  await new Promise<void>(resolve => server.close(() => resolve()))
  if (!address || typeof address === 'string') {
    throw new TypeError('no port')
  }
  return address.port
}

async function waitFor<T>(read: () => T | undefined): Promise<T> {
  const deadline = Date.now() + 10_000
  for (;;) {
    const value = read()
    if (value !== undefined) {
      return value
    }
    if (Date.now() > deadline) {
      throw new Error('timed out waiting for the server')
    }
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}

async function connectClient(
  headers: Record<string, string> = {},
): Promise<Client> {
  const client = new Client(
    { name: 'completion-e2e', version: '1.0.0' },
    { capabilities: {} },
  )
  await client.connect(
    new StreamableHTTPClientTransport(new URL(endpoint), {
      requestInit: {
        headers: { authorization: `Bearer ${CALLER_TOKEN}`, ...headers },
      },
    }),
  )
  return client
}

describe('built server in HTTP mode as an IPC child', () => {
  beforeAll(async () => {
    fixtureApi.listen(0, '127.0.0.1')
    await once(fixtureApi, 'listening')
    const apiAddress = fixtureApi.address()
    if (!apiAddress || typeof apiAddress === 'string') {
      throw new TypeError('fixture API did not bind')
    }
    const port = await freePort()
    endpoint = `http://127.0.0.1:${port}/`
    child = spawn(process.execPath, [SERVER_BIN, '--http'], {
      env: {
        PATH: process.env['PATH'] ?? '',
        MCP_PORT: String(port),
        SOCKET_API_BASE_URL: `http://127.0.0.1:${apiAddress.port}/v0/purl`,
        SOCKET_API_TOKEN: 'synthetic_operator_key',
        SOCKET_MCP_TOOL_COMPLETION_IPC: '1',
        SOCKET_MCP_AUDIT_SINK: 'stderr',
      },
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    })
    child.on('message', message => messages.push(message))
    const deadline = Date.now() + 20_000
    for (;;) {
      const healthy = await fetch(`${endpoint}health`).then(
        response => response.ok,
        () => false,
      )
      if (healthy) {
        break
      }
      if (Date.now() > deadline || child.exitCode !== null) {
        throw new Error('built server did not become healthy')
      }
      await new Promise(resolve => setTimeout(resolve, 50))
    }
  }, 30_000)

  afterAll(async () => {
    if (child && child.exitCode === null) {
      const exited = once(child, 'exit')
      child.kill('SIGTERM')
      await exited
    }
    await new Promise<void>(resolve => fixtureApi.close(() => resolve()))
  })

  test('a real MCP client call yields one bounded completion per tools/call', async () => {
    const client = await connectClient({ 'x-socket-mcp-traffic': 'probe' })
    try {
      const tools = await client.listTools()
      expect(tools.tools.some(tool => tool.name === 'depscore')).toBe(true)
      expect(messages).toHaveLength(0)

      const ok = await client.callTool({
        name: 'depscore',
        arguments: {
          packages: [
            { depname: 'lodash', ecosystem: 'npm', version: '4.17.21' },
          ],
        },
      })
      expect(ok.isError).toBeFalsy()
      const first = await waitFor(() => messages[0])
      expect(first).toMatchObject({
        type: 'socket-mcp.tool_call.completed',
        version: 1,
        tool: 'depscore',
        outcome: 'success',
        cause: 'none',
        credential: 'api_key',
        traffic: 'probe',
      })

      failNextPurl = true
      const failed = await client.callTool({
        name: 'depscore',
        arguments: {
          packages: [
            { depname: 'lodash', ecosystem: 'npm', version: '4.17.21' },
          ],
        },
      })
      expect(failed.isError).toBe(true)
      const second = await waitFor(() => messages[1])
      expect(second).toMatchObject({
        outcome: 'failure',
        cause: 'upstream_5xx',
      })
      expect(messages).toHaveLength(2)
      expect(JSON.stringify(messages)).not.toContain(CALLER_TOKEN)
      expect(first).not.toHaveProperty('callId')
      expect(first).not.toHaveProperty('resources')
    } finally {
      await client.close()
    }
  })

  test('a host call id is echoed with the JSON-RPC id and the resources', async () => {
    const callId = '0b6f1d2e-4c3a-4f5e-9a8b-7c6d5e4f3a2b'
    const client = await connectClient({ 'x-socket-mcp-call-id': callId })
    try {
      const before = messages.length
      await client.callTool({
        name: 'depscore',
        arguments: {
          packages: [
            { depname: 'lodash', ecosystem: 'npm', version: '4.17.21' },
          ],
        },
      })
      const message = await waitFor(() => messages[before])
      expect(message).toMatchObject({
        type: 'socket-mcp.tool_call.completed',
        version: 1,
        outcome: 'success',
        callId,
        requestId: expect.any(Number),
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
      expect(JSON.stringify(message)).not.toContain(CALLER_TOKEN)
    } finally {
      await client.close()
    }
  })
})
