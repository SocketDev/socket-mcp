/**
 * @file Serving across replicas behind a load balancer with no session
 *   affinity: two independent `node:http` servers wired the way
 *   `startHttpServer` wires one. A handshake on one replica must not be needed
 *   by the next request on the other, with and without OAuth.
 */
import { createServer } from 'node:http'
import type { Server } from 'node:http'

import { toNodeHandler } from '@modelcontextprotocol/node'
import { createMcpHandler } from '@modelcontextprotocol/server'
import { httpRequest } from '@socketsecurity/lib-stable/http-request/request'
import type { HttpResponse } from '@socketsecurity/lib-stable/http-request/response-types'
import nock from 'nock'
import { afterEach, describe, expect, test, vi } from 'vitest'

const LEGACY_PROTOCOL_VERSION = '2025-06-18'
const ISSUER = 'https://issuer.example.test'

interface Replica {
  readonly endpoint: string
  readonly server: Server
}

const replicas: Replica[] = []

// Load the server modules fresh so OAuth settings stubbed into the env are
// read at module init, then start one replica on an ephemeral port.
async function startReplica(): Promise<Replica> {
  const { routeRequest } = await import('../../../lib/http-server.mts')
  const { createConfiguredServer } = await import('../../../lib/server.mts')
  const mcpHandler = toNodeHandler(createMcpHandler(createConfiguredServer))
  let port = 0
  const server = createServer((req, res) => {
    void routeRequest(mcpHandler, req, res, port)
  })
  await new Promise<void>(resolve => {
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  port = typeof address === 'object' && address !== null ? address.port : 0
  const replica = { endpoint: `http://127.0.0.1:${port}/`, server }
  replicas.push(replica)
  return replica
}

async function post(
  replica: Replica,
  body: unknown,
  headers?: Record<string, string> | undefined,
): Promise<HttpResponse> {
  return await httpRequest(replica.endpoint, {
    method: 'POST',
    headers: {
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      ...headers,
    },
    body: JSON.stringify(body),
  })
}

function initializeBody() {
  return {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: LEGACY_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'replica-probe', version: '0.0.0' },
    },
  }
}

function depscoreCallBody() {
  return {
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: {
      name: 'depscore',
      arguments: {
        packages: [{ ecosystem: 'npm', depname: 'express', version: '4.18.2' }],
      },
    },
  }
}

// The SSE-framed legacy response carries the JSON-RPC message on a `data:`
// line.
function parseSseData(text: string): unknown {
  const line = text.split(/\r?\n/).find(l => l.startsWith('data: '))
  if (!line) {
    throw new Error(`No SSE data frame in response: ${text}`)
  }
  return JSON.parse(line.slice('data: '.length))
}

// Expect one depscore lookup at the Socket API, sent with `token`.
function mockDepscoreUpstream(token: string): nock.Scope {
  return nock('https://api.socket.dev')
    .post('/v0/purl')
    .query(true)
    .matchHeader('authorization', `Bearer ${token}`)
    .reply(
      200,
      `${JSON.stringify({
        type: 'npm',
        name: 'express',
        version: '4.18.2',
        score: { overall: 0.8, supplyChain: 0.9 },
      })}\n`,
    )
}

const RESOURCE_SCOPES =
  'packages:list alerts:list threat-feed:list dependencies:list'
// What a sign-in granted before dependencies:list was advertised.
const LEGACY_SCOPES = 'packages:list alerts:list threat-feed:list'

function stubOAuthEnv(): void {
  vi.stubEnv('SOCKET_OAUTH_REQUIRED_SCOPES', RESOURCE_SCOPES)
  vi.stubEnv('SOCKET_OAUTH_ISSUER', ISSUER)
  vi.stubEnv('SOCKET_OAUTH_INTROSPECTION_CLIENT_ID', 'introspection-client')
  vi.stubEnv('SOCKET_OAUTH_INTROSPECTION_CLIENT_SECRET', 'introspection-secret')
}

function mockIssuer(): void {
  nock('https://issuer.example.test')
    .persist()
    .get('/.well-known/oauth-authorization-server')
    .reply(200, {
      issuer: ISSUER,
      authorization_endpoint: `${ISSUER}/authorize`,
      token_endpoint: `${ISSUER}/token`,
      introspection_endpoint: `${ISSUER}/introspect`,
    })
}

afterEach(async () => {
  for (const { server } of replicas.splice(0)) {
    server.closeAllConnections()
    await new Promise<void>(resolve => {
      server.close(() => resolve())
    })
  }
  nock.cleanAll()
  vi.unstubAllEnvs()
  vi.resetModules()
})

describe('serving across replicas without session affinity', () => {
  test('a tools/call on one replica needs no handshake from another', async () => {
    vi.resetModules()
    const first = await startReplica()
    const second = await startReplica()
    const upstream = mockDepscoreUpstream('replica-api-token')

    const init = await post(first, initializeBody(), {
      authorization: 'Bearer replica-api-token',
    })
    expect(init.status).toBe(200)
    expect(init.headers['mcp-session-id']).toBeUndefined()

    const call = await post(second, depscoreCallBody(), {
      authorization: 'Bearer replica-api-token',
    })
    expect(call.status).toBe(200)
    expect(parseSseData(call.text())).toMatchObject({
      id: 2,
      result: {
        content: [
          { type: 'text', text: expect.stringContaining('express') },
          {
            type: 'resource_link',
            uri: 'socket://package/npm/express@4.18.2',
          },
        ],
      },
    })
    expect(upstream.isDone()).toBe(true)
  })

  test('a session id from an earlier deployment does not reject the call', async () => {
    vi.resetModules()
    const replica = await startReplica()
    const upstream = mockDepscoreUpstream('replica-api-token')

    const call = await post(replica, depscoreCallBody(), {
      authorization: 'Bearer replica-api-token',
      'mcp-session-id': 'session-from-old-deployment',
    })
    expect(call.status).toBe(200)
    expect(call.text()).not.toContain('No valid session')
    expect(upstream.isDone()).toBe(true)
  })
})

describe('the OAuth resource-server flow across replicas', () => {
  test('an anonymous initialize is challenged toward the published metadata', async () => {
    stubOAuthEnv()
    vi.resetModules()
    mockIssuer()
    const { setOauthEnabled } = await import('../../../lib/oauth.mts')
    expect(setOauthEnabled()).toEqual({ issuer: ISSUER })
    const replica = await startReplica()

    const init = await post(replica, initializeBody())
    expect(init.status).toBe(401)
    const metadataUrl = `${replica.endpoint}.well-known/oauth-protected-resource`
    // The bare RFC 6750 §3.1 form on the connect handshake: no error code,
    // just where to discover the authorization server and the resource's own
    // scopes, so a client never falls back to the issuer's full scope list.
    expect(init.headers['www-authenticate']).toBe(
      `Bearer resource_metadata="${metadataUrl}", scope="${RESOURCE_SCOPES}"`,
    )

    const metadata = await httpRequest(metadataUrl)
    expect(metadata.status).toBe(200)
    expect(metadata.json()).toMatchObject({
      resource: replica.endpoint,
      authorization_servers: [ISSUER],
      scopes_supported: RESOURCE_SCOPES.split(' '),
    })
  })

  test('an anonymous tools/list is challenged the same way', async () => {
    stubOAuthEnv()
    vi.resetModules()
    mockIssuer()
    const { setOauthEnabled } = await import('../../../lib/oauth.mts')
    setOauthEnabled()
    const replica = await startReplica()

    const list = await post(replica, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/list',
    })
    expect(list.status).toBe(401)
    expect(list.headers['www-authenticate']).toBe(
      `Bearer resource_metadata="${replica.endpoint}.well-known/oauth-protected-resource", scope="${RESOURCE_SCOPES}"`,
    )
  })

  test('an anonymous depscore call is challenged, not scored', async () => {
    stubOAuthEnv()
    vi.resetModules()
    mockIssuer()
    const { setOauthEnabled } = await import('../../../lib/oauth.mts')
    setOauthEnabled()
    const replica = await startReplica()

    const call = await post(replica, depscoreCallBody())
    expect(call.status).toBe(401)
    expect(call.json()).toMatchObject({
      error: 'invalid_request',
      error_description: 'Missing Authorization header',
    })
  })

  test('an OAuth token initializes on one replica and scores on another', async () => {
    stubOAuthEnv()
    vi.resetModules()
    mockIssuer()
    const { setOauthEnabled } = await import('../../../lib/oauth.mts')
    setOauthEnabled()
    const first = await startReplica()
    const second = await startReplica()
    const introspection = nock('https://issuer.example.test')
      .post('/introspect')
      .twice()
      .reply(200, {
        active: true,
        aud: [first.endpoint, second.endpoint],
        client_id: 'chat-client',
        scope: RESOURCE_SCOPES,
      })
    const upstream = mockDepscoreUpstream('oauth-access-token')
    const auth = { authorization: 'Bearer oauth-access-token' }

    const init = await post(first, initializeBody(), auth)
    expect(init.status).toBe(200)

    const call = await post(second, depscoreCallBody(), auth)
    expect(call.status).toBe(200)
    expect(parseSseData(call.text())).toMatchObject({
      id: 2,
      result: {
        content: [
          { type: 'text', text: expect.stringContaining('express') },
          {
            type: 'resource_link',
            uri: 'socket://package/npm/express@4.18.2',
          },
        ],
      },
    })
    expect(introspection.isDone()).toBe(true)
    expect(upstream.isDone()).toBe(true)
  })
})

describe('per-tool scope checks for OAuth tokens (SURF-2301)', () => {
  const NARROW_TOKEN = 'threat-feed-only-token'
  const FULL_TOKEN = 'all-scopes-token'
  const LEGACY_TOKEN = 'legacy-scopes-token'

  function toolCallBody(id: number, name: string, args: object) {
    return {
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name, arguments: args },
    }
  }

  function challengeFor(replica: Replica, missing: string, scope: string) {
    return `Bearer error="insufficient_scope", error_description="Missing required scopes: ${missing}", resource_metadata="${replica.endpoint}.well-known/oauth-protected-resource", scope="${scope}"`
  }

  // Start an OAuth-enabled replica whose issuer answers introspection by
  // token: the narrow token holds only threat-feed:list, the legacy token the
  // three scopes granted before dependencies:list, the full token every
  // resource scope, and anything else is inactive.
  async function startOAuthReplica(): Promise<Replica> {
    stubOAuthEnv()
    vi.resetModules()
    mockIssuer()
    const { setOauthEnabled } = await import('../../../lib/oauth.mts')
    setOauthEnabled()
    const replica = await startReplica()
    nock(ISSUER)
      .persist()
      .post('/introspect')
      .reply((_uri, body) => {
        const token = new URLSearchParams(String(body)).get('token')
        const scopes =
          token === NARROW_TOKEN
            ? 'threat-feed:list'
            : token === FULL_TOKEN
              ? RESOURCE_SCOPES
              : token === LEGACY_TOKEN
                ? LEGACY_SCOPES
                : undefined
        if (token === 'expired-token') {
          return [
            200,
            {
              active: true,
              aud: replica.endpoint,
              client_id: 'chat-client',
              exp: 1_000_000_000,
              scope: RESOURCE_SCOPES,
            },
          ]
        }
        return [
          200,
          scopes === undefined
            ? { active: false }
            : {
                active: true,
                aud: replica.endpoint,
                client_id: 'chat-client',
                scope: scopes,
              },
        ]
      })
    return replica
  }

  test('a threat-feed:list token can initialize and list tools', async () => {
    const replica = await startOAuthReplica()
    const auth = { authorization: `Bearer ${NARROW_TOKEN}` }

    const init = await post(replica, initializeBody(), auth)
    expect(init.status).toBe(200)
    expect(parseSseData(init.text())).toMatchObject({
      id: 1,
      result: { serverInfo: { name: 'socket' } },
    })

    const list = await post(
      replica,
      { jsonrpc: '2.0', id: 3, method: 'tools/list' },
      auth,
    )
    expect(list.status).toBe(200)
    const listed = parseSseData(list.text()) as {
      result: { tools: Array<{ name: string }> }
    }
    expect(listed.result.tools.map(tool => tool.name)).toContain('alerts')
    expect(listed.result.tools).toHaveLength(13)
  })

  test('a threat-feed:list token runs threat_feed over SSE', async () => {
    const replica = await startOAuthReplica()
    const upstream = nock('https://api.socket.dev')
      .matchHeader('authorization', `Bearer ${NARROW_TOKEN}`)
      .get('/v0/orgs/my-org/threat-feed')
      .query(true)
      .reply(200, { results: [{ id: 'feed-item' }] })

    const call = await post(
      replica,
      toolCallBody(4, 'threat_feed', { org_slug: 'my-org' }),
      { authorization: `Bearer ${NARROW_TOKEN}` },
    )
    expect(call.status).toBe(200)
    expect(call.headers['content-type']).toContain('text/event-stream')
    expect(parseSseData(call.text())).toMatchObject({
      id: 4,
      result: {
        content: [{ type: 'text', text: expect.stringContaining('feed-item') }],
      },
    })
    expect(upstream.isDone()).toBe(true)
  })

  test('a threat-feed:list token gets a 403 step-up challenge for alerts', async () => {
    const replica = await startOAuthReplica()
    const upstream = nock('https://api.socket.dev')
      .get(/.*/u)
      .reply(500, 'must not be called')

    const call = await post(
      replica,
      toolCallBody(5, 'alerts', { org_slug: 'my-org' }),
      { authorization: `Bearer ${NARROW_TOKEN}` },
    )
    expect(call.status).toBe(403)
    expect(call.headers['www-authenticate']).toBe(
      challengeFor(replica, 'alerts:list', 'alerts:list threat-feed:list'),
    )
    expect(call.json()).toEqual({
      error: 'insufficient_scope',
      error_description: 'Missing required scopes: alerts:list',
    })
    expect(upstream.isDone()).toBe(false)
  })

  test('a threat-feed:list token gets a packages:list challenge for depscore', async () => {
    const replica = await startOAuthReplica()

    const call = await post(replica, depscoreCallBody(), {
      authorization: `Bearer ${NARROW_TOKEN}`,
    })
    expect(call.status).toBe(403)
    expect(call.headers['www-authenticate']).toBe(
      challengeFor(replica, 'packages:list', 'packages:list threat-feed:list'),
    )
  })

  test('a token from before dependencies:list is challenged only for dependency_search', async () => {
    const replica = await startOAuthReplica()
    const auth = { authorization: `Bearer ${LEGACY_TOKEN}` }
    const upstream = nock('https://api.socket.dev')
      .get('/v0/orgs/my-org/threat-feed')
      .query(true)
      .reply(200, { results: [] })

    const search = await post(
      replica,
      toolCallBody(9, 'dependency_search', { purls: ['pkg:npm/lodash'] }),
      auth,
    )
    expect(search.status).toBe(403)
    expect(search.headers['www-authenticate']).toBe(
      challengeFor(replica, 'dependencies:list', RESOURCE_SCOPES),
    )

    const feed = await post(
      replica,
      toolCallBody(10, 'threat_feed', { org_slug: 'my-org' }),
      auth,
    )
    expect(feed.status).toBe(200)
    expect(upstream.isDone()).toBe(true)
  })

  test('a token with dependencies:list runs dependency_search', async () => {
    const replica = await startOAuthReplica()
    const upstream = nock('https://api.socket.dev')
      .matchHeader('authorization', `Bearer ${FULL_TOKEN}`)
      .post('/v0/dependencies/search', { purls: ['pkg:npm/lodash'] })
      .reply(200, {
        end: true,
        purlFilters: { valid: ['pkg:npm/lodash'], invalid: [] },
        rows: [{ repository: 'acme/web' }],
      })

    const call = await post(
      replica,
      toolCallBody(11, 'dependency_search', { purls: ['pkg:npm/lodash'] }),
      { authorization: `Bearer ${FULL_TOKEN}` },
    )
    expect(call.status).toBe(200)
    expect(parseSseData(call.text())).toMatchObject({
      id: 11,
      result: {
        content: [{ type: 'text', text: expect.stringContaining('acme/web') }],
      },
    })
    expect(upstream.isDone()).toBe(true)
  })

  test('a batch is challenged for every scope its calls need', async () => {
    const replica = await startOAuthReplica()

    const call = await post(
      replica,
      [
        toolCallBody(6, 'threat_feed', { org_slug: 'my-org' }),
        toolCallBody(7, 'alerts', { org_slug: 'my-org' }),
      ],
      { authorization: `Bearer ${NARROW_TOKEN}` },
    )
    expect(call.status).toBe(403)
    expect(call.headers['www-authenticate']).toBe(
      challengeFor(replica, 'alerts:list', 'alerts:list threat-feed:list'),
    )
  })

  test('a token with every resource scope runs alerts as before', async () => {
    const replica = await startOAuthReplica()
    const upstream = nock('https://api.socket.dev')
      .matchHeader('authorization', `Bearer ${FULL_TOKEN}`)
      .get('/v0/orgs/my-org/alerts')
      .query(true)
      .reply(200, { results: [{ id: 'alert-1' }] })

    const call = await post(
      replica,
      toolCallBody(8, 'alerts', { org_slug: 'my-org' }),
      { authorization: `Bearer ${FULL_TOKEN}` },
    )
    expect(call.status).toBe(200)
    expect(parseSseData(call.text())).toMatchObject({
      id: 8,
      result: {
        content: [{ type: 'text', text: expect.stringContaining('alert-1') }],
      },
    })
    expect(upstream.isDone()).toBe(true)
  })

  test('an invalid or expired token still gets 401 invalid_token', async () => {
    const replica = await startOAuthReplica()

    for (const [token, description] of [
      ['not-a-real-token', 'Invalid or expired token'],
      ['expired-token', 'Token has expired'],
    ] as const) {
      const init = await post(replica, initializeBody(), {
        authorization: `Bearer ${token}`,
      })
      expect(init.status).toBe(401)
      expect(init.headers['www-authenticate']).toBe(
        `Bearer error="invalid_token", error_description="${description}", resource_metadata="${replica.endpoint}.well-known/oauth-protected-resource", scope="${RESOURCE_SCOPES}"`,
      )
    }
  })
})
