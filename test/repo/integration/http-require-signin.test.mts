/**
 * @file Sign-in is required on the hosted (OAuth-enabled) HTTP transport:
 *   every MCP method a client can send without a token — the connect
 *   handshake, `tools/list`, and a `tools/call` of any tool — is answered with
 *   401 and an RFC 6750 challenge that points at the protected-resource
 *   metadata and names the resource's scopes. The MCP handler never runs and
 *   nothing reaches the Socket API or the blob host. A token carrying the
 *   three required scopes is served; one missing a scope can still connect,
 *   and only the tools that need that scope get 403.
 */
import { createServer } from 'node:http'
import type { Server } from 'node:http'

import {
  discoverOAuthProtectedResourceMetadata,
  selectResourceURL,
} from '@modelcontextprotocol/client'
import type { OAuthClientProvider } from '@modelcontextprotocol/client'
import { toNodeHandler } from '@modelcontextprotocol/node'
import { createMcpHandler } from '@modelcontextprotocol/server'
import { httpRequest } from '@socketsecurity/lib-stable/http-request/request'
import type { HttpResponse } from '@socketsecurity/lib-stable/http-request/response-types'
import nock from 'nock'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

const ISSUER = 'https://issuer.example.test'
const RESOURCE_SCOPES = 'packages:list alerts:list threat-feed:list'
const LEGACY_PROTOCOL_VERSION = '2025-06-18'
const MODERN_PROTOCOL_VERSION = '2026-07-28'
const MODERN_META = {
  'io.modelcontextprotocol/clientCapabilities': {},
  'io.modelcontextprotocol/clientInfo': { name: 'signin-probe', version: '0' },
  'io.modelcontextprotocol/protocolVersion': MODERN_PROTOCOL_VERSION,
}

let httpServer: Server | undefined
let endpoint = ''

async function startOAuthServer(): Promise<void> {
  vi.stubEnv('SOCKET_OAUTH_REQUIRED_SCOPES', RESOURCE_SCOPES)
  vi.stubEnv('SOCKET_OAUTH_ISSUER', ISSUER)
  vi.stubEnv('SOCKET_OAUTH_INTROSPECTION_CLIENT_ID', 'introspection-client')
  vi.stubEnv('SOCKET_OAUTH_INTROSPECTION_CLIENT_SECRET', 'introspection-secret')
  vi.resetModules()
  nock(ISSUER)
    .persist()
    .get('/.well-known/oauth-authorization-server')
    .reply(200, {
      issuer: ISSUER,
      authorization_endpoint: `${ISSUER}/authorize`,
      token_endpoint: `${ISSUER}/token`,
      introspection_endpoint: `${ISSUER}/introspect`,
    })
  // OAuth settings are read at module init, so load the modules fresh.
  const { setOauthEnabled } = await import('../../../lib/oauth.mts')
  const { routeRequest } = await import('../../../lib/http-server.mts')
  const { createConfiguredServer, setStaticApiKey } =
    await import('../../../lib/server.mts')
  expect(setOauthEnabled()).toEqual({ issuer: ISSUER })
  // The hosted deploy also carries its own shared Socket API token. It must
  // never be used for a caller who sent none.
  setStaticApiKey('deploy-shared-token', { shared: true })
  const mcpHandler = toNodeHandler(
    createMcpHandler(context => createConfiguredServer(context, 'http')),
  )
  let port = 0
  const server = createServer((req, res) => {
    void routeRequest(mcpHandler, req, res, port)
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  const address = server.address()
  port = typeof address === 'object' && address !== null ? address.port : 0
  endpoint = `http://127.0.0.1:${port}/`
  httpServer = server
}

async function post(
  body: unknown,
  headers?: Record<string, string> | undefined,
  path = '',
): Promise<HttpResponse> {
  return await httpRequest(`${endpoint}${path}`, {
    method: 'POST',
    headers: {
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      ...headers,
    },
    body: JSON.stringify(body),
  })
}

function expectedChallenge(): string {
  return `Bearer resource_metadata="${endpoint}.well-known/oauth-protected-resource", scope="${RESOURCE_SCOPES}"`
}

function initializeBody(protocolVersion: string) {
  return {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion,
      capabilities: {},
      clientInfo: { name: 'signin-probe', version: '0.0.0' },
    },
  }
}

function toolCallBody(
  name: string,
  args: Record<string, unknown>,
  modern = false,
) {
  return {
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: {
      name,
      arguments: args,
      ...(modern ? { _meta: MODERN_META } : {}),
    },
  }
}

function modernHeaders(method: string, name?: string): Record<string, string> {
  return {
    'mcp-protocol-version': MODERN_PROTOCOL_VERSION,
    'mcp-method': method,
    ...(name === undefined ? {} : { 'mcp-name': name }),
  }
}

const DEPSCORE_ARGS = {
  packages: [{ ecosystem: 'npm', depname: 'express', version: '4.18.2' }],
}
const CONTENTS_ARGS = { hash: 'synthetic_blob_hash' }
const GREP_ARGS = { hash: 'synthetic_blob_hash', pattern: 'require' }

beforeEach(() => {
  nock.disableNetConnect()
  nock.enableNetConnect(/^127\.0\.0\.1(?::\d+)?$/u)
})

afterEach(async () => {
  if (httpServer) {
    const server = httpServer
    server.closeAllConnections()
    await new Promise<void>(resolve => {
      server.close(() => resolve())
    })
    httpServer = undefined
  }
  const { setStaticApiKey } = await import('../../../lib/server.mts')
  setStaticApiKey('')
  nock.cleanAll()
  nock.enableNetConnect()
  vi.unstubAllEnvs()
  vi.resetModules()
})

describe('anonymous requests on the hosted transport', () => {
  test.each([
    {
      label: 'initialize without MCP-Protocol-Version',
      body: () => initializeBody(LEGACY_PROTOCOL_VERSION),
      headers: {},
    },
    {
      label: 'initialize with a 2025-06-18 MCP-Protocol-Version',
      body: () => initializeBody(LEGACY_PROTOCOL_VERSION),
      headers: { 'mcp-protocol-version': LEGACY_PROTOCOL_VERSION },
    },
    {
      label: 'initialize with a 2025-11-25 MCP-Protocol-Version',
      body: () => initializeBody('2025-11-25'),
      headers: { 'mcp-protocol-version': '2025-11-25' },
    },
    {
      label: 'tools/list without MCP-Protocol-Version',
      body: () => ({ jsonrpc: '2.0', id: 3, method: 'tools/list' }),
      headers: {},
    },
    {
      label: 'tools/list on the 2026-07-28 revision',
      body: () => ({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/list',
        params: { _meta: MODERN_META },
      }),
      headers: modernHeaders('tools/list'),
    },
    {
      label: 'tools/call depscore without MCP-Protocol-Version',
      body: () => toolCallBody('depscore', DEPSCORE_ARGS),
      headers: {},
    },
    {
      label: 'tools/call depscore on the 2026-07-28 revision',
      body: () => toolCallBody('depscore', DEPSCORE_ARGS, true),
      headers: modernHeaders('tools/call', 'depscore'),
    },
    {
      label: 'tools/call package_file_contents',
      body: () => toolCallBody('package_file_contents', CONTENTS_ARGS),
      headers: {},
    },
    {
      label: 'tools/call package_file_grep',
      body: () => toolCallBody('package_file_grep', GREP_ARGS),
      headers: {},
    },
  ])('$label gets 401 with a sign-in challenge', async ({ body, headers }) => {
    await startOAuthServer()
    // Any request that slipped past the transport would hit one of these.
    const socketApi = nock('https://api.socket.dev')
      .post('/v0/purl')
      .query(true)
      .reply(200, '{}')
    const blobHost = nock('https://socketusercontent.com')
      .get(/.*/u)
      .reply(200, 'require("x")')
    const introspection = nock(ISSUER).post('/introspect').reply(200, {})

    const res = await post(body(), headers)

    expect(res.status).toBe(401)
    expect(res.headers['www-authenticate']).toBe(expectedChallenge())
    expect(res.json()).toEqual({
      error: 'invalid_request',
      error_description: 'Missing Authorization header',
    })
    expect(socketApi.isDone()).toBe(false)
    expect(blobHost.isDone()).toBe(false)
    expect(introspection.isDone()).toBe(false)
  })

  test('a non-Bearer credential gets the same challenge', async () => {
    await startOAuthServer()
    const res = await post(initializeBody(LEGACY_PROTOCOL_VERSION), {
      authorization: 'Basic ZGVwbG95OnNoYXJlZA==',
    })
    expect(res.status).toBe(401)
    expect(res.headers['www-authenticate']).toBe(expectedChallenge())
  })

  test('the challenge leads to metadata that names the same scopes', async () => {
    await startOAuthServer()
    const res = await post(initializeBody(LEGACY_PROTOCOL_VERSION))
    const match = /resource_metadata="([^"]+)"/u.exec(
      String(res.headers['www-authenticate']),
    )
    expect(match).not.toBeNull()
    const metadata = await httpRequest(match![1]!)
    expect(metadata.status).toBe(200)
    expect(metadata.json()).toMatchObject({
      resource: endpoint,
      authorization_servers: [ISSUER],
      scopes_supported: RESOURCE_SCOPES.split(' '),
    })
  })
})

describe('signed-in requests on the hosted transport', () => {
  test('a token with all three required scopes is served with its own credential', async () => {
    await startOAuthServer()
    nock(ISSUER).post('/introspect').twice().reply(200, {
      active: true,
      aud: endpoint,
      client_id: 'chat-client',
      scope: RESOURCE_SCOPES,
    })
    const upstream = nock('https://api.socket.dev')
      .post('/v0/purl')
      .query(true)
      .matchHeader('authorization', 'Bearer caller-token')
      .reply(
        200,
        `${JSON.stringify({
          type: 'npm',
          name: 'express',
          version: '4.18.2',
          score: { overall: 0.8 },
        })}\n`,
      )
    const auth = { authorization: 'Bearer caller-token' }

    const init = await post(initializeBody(LEGACY_PROTOCOL_VERSION), auth)
    expect(init.status).toBe(200)

    const call = await post(toolCallBody('depscore', DEPSCORE_ARGS), auth)
    expect(call.status).toBe(200)
    expect(call.text()).toContain('pkg:npm/express@4.18.2')
    expect(upstream.isDone()).toBe(true)
  })

  test.each([
    [
      'alerts:list threat-feed:list',
      'depscore',
      DEPSCORE_ARGS,
      'packages:list',
    ],
    [
      'packages:list threat-feed:list',
      'alerts',
      { org_slug: 'my-org' },
      'alerts:list',
    ],
    [
      'packages:list alerts:list',
      'threat_feed',
      { org_slug: 'my-org' },
      'threat-feed:list',
    ],
  ] as const)(
    'a token with only "%s" connects, and %s gets 403 insufficient_scope',
    async (granted, tool, args, missing) => {
      await startOAuthServer()
      nock(ISSUER).post('/introspect').twice().reply(200, {
        active: true,
        aud: endpoint,
        client_id: 'chat-client',
        scope: granted,
      })
      const upstream = nock('https://api.socket.dev')
        .get(/.*/u)
        .reply(200, '{}')
        .post(/.*/u)
        .query(true)
        .reply(200, '{}')
      const auth = { authorization: 'Bearer narrow-token' }

      // Scopes are checked per tool call, so the handshake still succeeds.
      const init = await post(initializeBody(LEGACY_PROTOCOL_VERSION), auth)
      expect(init.status).toBe(200)

      const res = await post(toolCallBody(tool, args), auth)
      expect(res.status).toBe(403)
      const challenge = String(res.headers['www-authenticate'])
      expect(challenge).toMatch(/error="insufficient_scope"/u)
      // The scope keeps what the token holds and adds what the tool needs, so
      // a client that asks for exactly this set still gets the base scopes.
      expect(challenge).toContain(`scope="${RESOURCE_SCOPES}"`)
      expect(challenge).toContain(
        `resource_metadata="${endpoint}.well-known/oauth-protected-resource"`,
      )
      expect(res.json()).toMatchObject({
        error: 'insufficient_scope',
        error_description: `Missing required scopes: ${missing}`,
      })
      // Neither the GET nor the POST interceptor was used.
      expect(upstream.pendingMocks()).toHaveLength(2)
    },
  )
})

describe('the /mcp alias on the hosted transport', () => {
  test.each([
    '.well-known/oauth-protected-resource',
    '.well-known/oauth-protected-resource/mcp',
    '.well-known/oauth-protected-resource/mcp/',
  ])('%s serves the one canonical metadata document', async path => {
    await startOAuthServer()
    const res = await httpRequest(`${endpoint}${path}`)
    expect(res.status).toBe(200)
    expect(res.json()).toEqual({
      resource: endpoint,
      authorization_servers: [ISSUER],
      scopes_supported: RESOURCE_SCOPES.split(' '),
      bearer_methods_supported: ['header'],
      resource_name: 'Socket MCP Server',
    })
  })

  test('the SDK client discovers the path-suffixed metadata for /mcp and accepts the root resource', async () => {
    await startOAuthServer()
    const serverUrl = new URL(`${endpoint}mcp`)
    const fetched: string[] = []
    const recordingFetch: typeof fetch = async (input, init) => {
      fetched.push(String(input))
      return await fetch(input, init)
    }

    const metadata = await discoverOAuthProtectedResourceMetadata(
      serverUrl,
      undefined,
      recordingFetch,
    )

    // RFC 9728 §3.1: a client registered at `/mcp` asks for the suffixed
    // document first. It is answered directly, with no root fallback.
    expect(fetched).toEqual([
      `${endpoint}.well-known/oauth-protected-resource/mcp`,
    ])
    expect(metadata.resource).toBe(endpoint)
    // The root covers `/mcp` by path prefix, so the client requests the
    // root as its RFC 8707 resource: the exact value the issuer matches.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test double / fixture cast: selectResourceURL reads only the optional validateResourceURL hook.
    const provider = {} as unknown as OAuthClientProvider
    const resource = await selectResourceURL(serverUrl, provider, metadata)
    expect(resource?.href).toBe(endpoint)
  })

  test.each(['mcp', 'mcp/'])(
    'an anonymous initialize on /%s is challenged with the root metadata URL',
    async path => {
      await startOAuthServer()
      const res = await post(
        initializeBody(LEGACY_PROTOCOL_VERSION),
        undefined,
        path,
      )
      expect(res.status).toBe(401)
      expect(res.headers['www-authenticate']).toBe(expectedChallenge())
    },
  )

  test.each(['mcp', 'mcp/'])(
    'a token issued for the root resource is served on /%s',
    async path => {
      await startOAuthServer()
      nock(ISSUER).post('/introspect').twice().reply(200, {
        active: true,
        aud: endpoint,
        client_id: 'chat-client',
        scope: RESOURCE_SCOPES,
      })
      const upstream = nock('https://api.socket.dev')
        .post('/v0/purl')
        .query(true)
        .matchHeader('authorization', 'Bearer caller-token')
        .reply(
          200,
          `${JSON.stringify({
            type: 'npm',
            name: 'express',
            version: '4.18.2',
            score: { overall: 0.8 },
          })}\n`,
        )
      const auth = { authorization: 'Bearer caller-token' }

      const init = await post(
        initializeBody(LEGACY_PROTOCOL_VERSION),
        auth,
        path,
      )
      expect(init.status).toBe(200)

      const call = await post(
        toolCallBody('depscore', DEPSCORE_ARGS),
        auth,
        path,
      )
      expect(call.status).toBe(200)
      expect(call.text()).toContain('pkg:npm/express@4.18.2')
      expect(upstream.isDone()).toBe(true)
    },
  )
})
