/**
 * @file RouteRequest behavior on an OAuth-ENABLED deployment: the RFC 9728
 *   protected-resource metadata endpoint, and the bearer pipeline standing
 *   between a request and the MCP handler. OAuth settings are read at module
 *   init, so each case stubs the env and re-imports the module pair.
 */

import nock from 'nock'
import { afterEach, describe, expect, test, vi } from 'vitest'

import {
  bodyReq,
  makeRes,
  plainReq,
  recordingMcpHandler,
} from './http-server-fixtures.mts'

describe('routeRequest with OAuth enabled', () => {
  test('an OAuth-enabled server challenges a sktsec_ token instead of trusting the prefix', async () => {
    const issuer = 'https://issuer.example.test'
    vi.stubEnv('SOCKET_OAUTH_ISSUER', issuer)
    vi.stubEnv('SOCKET_OAUTH_INTROSPECTION_CLIENT_ID', 'introspection-client')
    vi.stubEnv(
      'SOCKET_OAUTH_INTROSPECTION_CLIENT_SECRET',
      'introspection-secret',
    )
    vi.resetModules()
    nock.disableNetConnect()
    try {
      // OAuth config is read at module init, so the enabled server needs a
      // freshly-evaluated module pair.
      const oauth = await import('../../../lib/oauth.mts')
      const server = await import('../../../lib/http-server.mts')
      expect(oauth.setOauthEnabled()).toEqual({ issuer })

      nock(issuer)
        .get('/.well-known/oauth-authorization-server')
        .reply(200, {
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          introspection_endpoint: `${issuer}/introspect`,
        })
      nock(issuer).post('/introspect').reply(200, { active: false })

      const { captured, res } = makeRes()
      const { calls, handler } = recordingMcpHandler()
      await server.routeRequest(
        handler,
        bodyReq('{"jsonrpc":"2.0","method":"tools/list","id":1}', {
          headers: { authorization: 'Bearer sktsec_zzzz' },
        }),
        res,
        3000,
      )

      // The prefix buys nothing: the token went through introspection and
      // came back inactive, so the caller gets a challenge, not a 200.
      expect(captured.statusCode).toBe(401)
      expect(captured.headers['WWW-Authenticate']).toMatch(
        /error="invalid_token"/,
      )
      expect(calls).toHaveLength(0)
    } finally {
      nock.cleanAll()
      nock.enableNetConnect()
      vi.unstubAllEnvs()
      vi.resetModules()
    }
  })

  test('an unreachable issuer answers 500 instead of taking the process down', async () => {
    const issuer = 'https://issuer.example.test'
    vi.stubEnv('SOCKET_OAUTH_ISSUER', issuer)
    vi.stubEnv('SOCKET_OAUTH_INTROSPECTION_CLIENT_ID', 'introspection-client')
    vi.stubEnv(
      'SOCKET_OAUTH_INTROSPECTION_CLIENT_SECRET',
      'introspection-secret',
    )
    vi.resetModules()
    nock.disableNetConnect()
    try {
      const oauth = await import('../../../lib/oauth.mts')
      const server = await import('../../../lib/http-server.mts')
      expect(oauth.setOauthEnabled()).toEqual({ issuer })
      // Every discovery candidate fails, so loadOAuthMetadata rejects rather
      // than resolving undefined.
      nock(issuer)
        .get(/\.well-known/u)
        .times(3)
        .reply(500)

      const { captured, res } = makeRes()
      const { calls, handler } = recordingMcpHandler()
      await expect(
        server.routeRequest(
          handler,
          plainReq({
            url: '/.well-known/oauth-protected-resource',
            method: 'GET',
            headers: { host: 'localhost:3000' },
          }),
          res,
          3000,
        ),
      ).resolves.toBeUndefined()

      expect(captured.statusCode).toBe(500)
      expect(JSON.parse(captured.body!)).toEqual({
        error: 'server_error',
        error_description: 'OAuth metadata is unavailable',
      })
      expect(calls).toHaveLength(0)
    } finally {
      nock.cleanAll()
      nock.enableNetConnect()
      vi.unstubAllEnvs()
      vi.resetModules()
    }
  })

  test('an OAuth-enabled server publishes RFC 9728 protected-resource metadata', async () => {
    const issuer = 'https://issuer.example.test'
    vi.stubEnv('SOCKET_OAUTH_ISSUER', issuer)
    vi.stubEnv('SOCKET_OAUTH_INTROSPECTION_CLIENT_ID', 'introspection-client')
    vi.stubEnv(
      'SOCKET_OAUTH_INTROSPECTION_CLIENT_SECRET',
      'introspection-secret',
    )
    vi.resetModules()
    nock.disableNetConnect()
    try {
      const oauth = await import('../../../lib/oauth.mts')
      const server = await import('../../../lib/http-server.mts')
      expect(oauth.setOauthEnabled()).toEqual({ issuer })
      nock(issuer)
        .get('/.well-known/oauth-authorization-server')
        .reply(200, {
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          introspection_endpoint: `${issuer}/introspect`,
        })

      const { captured, res } = makeRes()
      const { calls, handler } = recordingMcpHandler()
      await server.routeRequest(
        handler,
        plainReq({
          url: '/.well-known/oauth-protected-resource',
          method: 'GET',
          headers: { host: 'localhost:3000' },
        }),
        res,
        3000,
      )

      expect(captured.statusCode).toBe(200)
      // The published `resource` is the request's own base URL, so the
      // audience clients request is exactly the one introspection checks.
      expect(JSON.parse(captured.body!)).toEqual({
        resource: 'http://localhost:3000/',
        authorization_servers: [issuer],
        scopes_supported: [],
        bearer_methods_supported: ['header'],
        resource_name: 'Socket MCP Server',
      })
      // The metadata endpoint answers on its own; nothing reaches MCP.
      expect(calls).toHaveLength(0)
    } finally {
      nock.cleanAll()
      nock.enableNetConnect()
      vi.unstubAllEnvs()
      vi.resetModules()
    }
  })

  test('an OAuth-enabled server dispatches a request whose token passes introspection', async () => {
    const issuer = 'https://issuer.example.test'
    vi.stubEnv('SOCKET_OAUTH_ISSUER', issuer)
    vi.stubEnv('SOCKET_OAUTH_INTROSPECTION_CLIENT_ID', 'introspection-client')
    vi.stubEnv(
      'SOCKET_OAUTH_INTROSPECTION_CLIENT_SECRET',
      'introspection-secret',
    )
    vi.resetModules()
    nock.disableNetConnect()
    try {
      const oauth = await import('../../../lib/oauth.mts')
      const server = await import('../../../lib/http-server.mts')
      expect(oauth.setOauthEnabled()).toEqual({ issuer })
      nock(issuer)
        .get('/.well-known/oauth-authorization-server')
        .reply(200, {
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          introspection_endpoint: `${issuer}/introspect`,
        })
      nock(issuer).post('/introspect').reply(200, {
        active: true,
        aud: 'http://localhost:3000/',
        client_id: 'downstream-client',
        scope: 'packages:list',
      })

      const { res } = makeRes()
      const { calls, handler } = recordingMcpHandler()
      await server.routeRequest(
        handler,
        bodyReq('{"jsonrpc":"2.0","method":"tools/list","id":1}', {
          headers: { authorization: 'Bearer good-token' },
        }),
        res,
        3000,
      )

      // The introspected AuthInfo — not the raw header — is what the tool
      // layer sees.
      expect(calls).toHaveLength(1)
      expect(calls[0]!.auth?.token).toBe('good-token')
    } finally {
      nock.cleanAll()
      nock.enableNetConnect()
      vi.unstubAllEnvs()
      vi.resetModules()
    }
  })
})

describe('routeRequest /mcp aliases with OAuth enabled', () => {
  const issuer = 'https://issuer.example.test'

  async function loadOAuthServer() {
    // The hosted deploy sits behind a proxy, so the published resource comes
    // from the forwarded scheme and host.
    vi.stubEnv('TRUST_PROXY', 'true')
    vi.stubEnv('SOCKET_OAUTH_ISSUER', issuer)
    vi.stubEnv('SOCKET_OAUTH_INTROSPECTION_CLIENT_ID', 'introspection-client')
    vi.stubEnv(
      'SOCKET_OAUTH_INTROSPECTION_CLIENT_SECRET',
      'introspection-secret',
    )
    vi.resetModules()
    nock.disableNetConnect()
    const oauth = await import('../../../lib/oauth.mts')
    const server = await import('../../../lib/http-server.mts')
    expect(oauth.setOauthEnabled()).toEqual({ issuer })
    nock(issuer)
      .persist()
      .get('/.well-known/oauth-authorization-server')
      .reply(200, {
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        introspection_endpoint: `${issuer}/introspect`,
      })
    return { oauth, server }
  }

  afterEach(() => {
    nock.cleanAll()
    nock.enableNetConnect()
    vi.unstubAllEnvs()
    vi.resetModules()
  })

  test.each([
    '/.well-known/oauth-protected-resource',
    '/.well-known/oauth-protected-resource/mcp',
    '/.well-known/oauth-protected-resource/mcp/',
  ])(
    '%s publishes the canonical document naming the origin root',
    async url => {
      const { server } = await loadOAuthServer()
      const { captured, res } = makeRes()
      const { calls, handler } = recordingMcpHandler()
      await server.routeRequest(
        handler,
        plainReq({
          url,
          method: 'GET',
          headers: {
            host: 'mcp.socket.dev',
            'x-forwarded-host': 'mcp.socket.dev',
            'x-forwarded-proto': 'https',
          },
        }),
        res,
        3000,
      )

      expect(captured.statusCode).toBe(200)
      // Every alias answers with the one canonical resource. The issuer
      // exact-matches the token audience against the origin root, so
      // advertising `…/mcp` here would make every token fail introspection.
      expect(JSON.parse(captured.body!)).toEqual({
        resource: 'https://mcp.socket.dev/',
        authorization_servers: [issuer],
        scopes_supported: [],
        bearer_methods_supported: ['header'],
        resource_name: 'Socket MCP Server',
      })
      expect(calls).toHaveLength(0)
    },
  )

  test.each([
    '/.well-known/oauth-protected-resource/mcpx',
    '/.well-known/oauth-protected-resource/mcp/tools',
    '/.well-known/oauth-protected-resource/other',
    '/.well-known/oauth-protected-resource/',
  ])('%s is not a metadata alias and answers 404', async url => {
    const { server } = await loadOAuthServer()
    const { captured, res } = makeRes()
    const { calls, handler } = recordingMcpHandler()
    await server.routeRequest(
      handler,
      plainReq({ url, method: 'GET', headers: { host: 'localhost:3000' } }),
      res,
      3000,
    )
    expect(captured.statusCode).toBe(404)
    expect(calls).toHaveLength(0)
  })

  test.each(['/mcp', '/mcp/'])(
    'an anonymous request to %s gets the challenge pointing at the root metadata',
    async url => {
      const { server } = await loadOAuthServer()
      const { captured, res } = makeRes()
      const { calls, handler } = recordingMcpHandler()
      await server.routeRequest(
        handler,
        bodyReq('{"jsonrpc":"2.0","method":"tools/list","id":1}', { url }),
        res,
        3000,
      )
      expect(captured.statusCode).toBe(401)
      expect(captured.headers['WWW-Authenticate']).toBe(
        'Bearer resource_metadata="http://localhost:3000/.well-known/oauth-protected-resource"',
      )
      expect(calls).toHaveLength(0)
    },
  )

  test.each(['/mcp', '/mcp/'])(
    'a token issued for the origin root is served on %s',
    async url => {
      const { server } = await loadOAuthServer()
      nock(issuer).post('/introspect').reply(200, {
        active: true,
        aud: 'http://localhost:3000/',
        client_id: 'downstream-client',
        scope: 'packages:list',
      })
      const { res } = makeRes()
      const { calls, handler } = recordingMcpHandler()
      await server.routeRequest(
        handler,
        bodyReq('{"jsonrpc":"2.0","method":"tools/list","id":1}', {
          url,
          headers: { authorization: 'Bearer good-token' },
        }),
        res,
        3000,
      )
      expect(calls).toHaveLength(1)
      expect(calls[0]!.url).toBe(url)
      expect(calls[0]!.auth?.token).toBe('good-token')
    },
  )
})
