/**
 * @file `startHttpServer` boot coverage. The function owns the wiring — build
 *   the MCP handler, create the server, route through `routeRequest`, listen —
 *   but hands back no handle, so `node:http` is mocked purely to capture the
 *   created server and close it afterwards. Everything the cases assert goes
 *   over a real loopback socket.
 */

import { once } from 'node:events'
import type { Server } from 'node:http'

import { httpRequest } from '@socketsecurity/lib-stable/http-request/request'
import { afterEach, expect, test, vi } from 'vitest'

import {
  formatConnectUrl,
  isLoopbackHost,
  startHttpServer,
} from '../../../lib/http-server.mts'
import { logger } from '../../../lib/logger.mts'

const { createdServers } = vi.hoisted(() => ({
  createdServers: [] as Server[],
}))

vi.mock(import('node:http'), async importOriginal => {
  const actual = await importOriginal()
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- node:http's createServer is overloaded, so the pass-through wrapper is retyped back to the original signature.
  const capturingCreateServer = ((...args: unknown[]) => {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- same overload pass-through: the arguments are forwarded verbatim.
    const create = actual.createServer as unknown as (
      ...forwarded: unknown[]
    ) => Server
    const server = create(...args)
    createdServers.push(server)
    return server
  }) as unknown as typeof actual.createServer
  return { ...actual, default: actual, createServer: capturingCreateServer }
})

// Boot the server the way production does and wait for the socket to be up.
async function bootServer(): Promise<number> {
  return (await bootServerAddress()).port
}

async function bootServerAddress(
  host?: string,
): Promise<{ address: string; port: number }> {
  startHttpServer(0, host)
  const server = createdServers.at(-1)!
  await once(server, 'listening')
  const address = server.address()
  if (typeof address !== 'object' || address === null) {
    throw new Error('Expected a listening TCP server')
  }
  return address
}

afterEach(async () => {
  const pending = createdServers.splice(0, createdServers.length)
  await Promise.allSettled(
    pending.map(async server => {
      server.closeAllConnections()
      await new Promise<void>(resolve => {
        server.close(() => resolve())
      })
    }),
  )
})

test('startHttpServer serves /health on its assigned port', async () => {
  const port = await bootServer()

  const res = await httpRequest(`http://127.0.0.1:${port}/health`)
  expect(res.status).toBe(200)
  expect(res.json()).toMatchObject({ service: 'socket-mcp', status: 'healthy' })
})

test('startHttpServer wires the MCP handler onto the listening server', async () => {
  const port = await bootServer()

  const res = await httpRequest(`http://127.0.0.1:${port}/`, {
    method: 'POST',
    headers: {
      accept: 'application/json, text/event-stream',
      authorization: 'Bearer start-http-server-token',
      'content-type': 'application/json',
      'mcp-method': 'tools/list',
      'mcp-protocol-version': '2026-07-28',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      params: {
        _meta: {
          'io.modelcontextprotocol/clientCapabilities': {},
          'io.modelcontextprotocol/clientInfo': {
            name: 'start-http-server',
            version: '0.0.0',
          },
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        },
      },
    }),
  })
  expect(res.status).toBe(200)
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the wire response is untyped JSON; the field read on the next line is asserted immediately.
  const message = res.json() as { result: { tools: Array<{ name: string }> } }
  expect(message.result.tools.map(tool => tool.name)).toContain('depscore')
})

test('startHttpServer binds only the given host when one is passed', async () => {
  const { address, port } = await bootServerAddress('127.0.0.1')
  expect(address).toBe('127.0.0.1')

  const res = await httpRequest(`http://127.0.0.1:${port}/health`)
  expect(res.status).toBe(200)
})

test('startHttpServer binds loopback when no host is passed', async () => {
  const { address } = await bootServerAddress()
  expect(address).toBe('127.0.0.1')
})

test('startHttpServer binds every interface when 0.0.0.0 is passed, with a warning', async () => {
  const warn = vi.spyOn(logger, 'warn').mockImplementation(() => logger)
  try {
    const { address, port } = await bootServerAddress('0.0.0.0')
    expect(address).toBe('0.0.0.0')
    expect(String(warn.mock.calls[0]?.[0])).toContain(
      'accepts connections from other machines',
    )

    const res = await httpRequest(`http://127.0.0.1:${port}/health`)
    expect(res.status).toBe(200)
  } finally {
    warn.mockRestore()
  }
})

test('isLoopbackHost accepts only loopback addresses', () => {
  for (const host of [
    'localhost',
    '127.0.0.1',
    '127.1.2.3',
    '::1',
    '[::1]',
    '::ffff:127.0.0.1',
  ]) {
    expect(isLoopbackHost(host)).toBe(true)
  }
  for (const host of [
    '0.0.0.0',
    '::',
    '10.0.0.5',
    '192.168.1.2',
    'example.com',
  ]) {
    expect(isLoopbackHost(host)).toBe(false)
  }
})

test('formatConnectUrl prints a reachable URL for the bind address', () => {
  expect(formatConnectUrl('127.0.0.1', 3000)).toBe('http://127.0.0.1:3000/')
  expect(formatConnectUrl('0.0.0.0', 3000)).toBe('http://localhost:3000/')
  expect(formatConnectUrl('::', 3000)).toBe('http://localhost:3000/')
  expect(formatConnectUrl('::1', 3000)).toBe('http://[::1]:3000/')
})
