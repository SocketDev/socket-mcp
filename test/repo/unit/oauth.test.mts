import nock from 'nock'
import type { AuthInfo } from '@modelcontextprotocol/server'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

import { getRequestBaseUrl } from '../../../lib/http.mts'
import {
  authenticateRequest,
  authorizeToolCalls,
  buildProtectedResourceMetadata,
  getProtectedResourceMetadataUrl,
  splitScopes,
  splitTokenAudience,
  verifyAccessToken,
} from '../../../lib/oauth.mts'
import type { AuthenticatedRequest } from '../../../lib/oauth.mts'
import {
  assertOAuthChallenge,
  assertOAuthError,
  issuerBaseUrl,
  makeConfig,
  makeMockResponse,
  makeRequest,
  mockDiscovery,
  mockIntrospection,
  otherResource,
  protectedResourceMetadataPath,
  resourceBaseUrl,
  resourceIdentifier,
  resourceMetadataUrl,
} from './oauth-fixtures.mts'

beforeEach(() => {
  nock.disableNetConnect()
})

afterEach(() => {
  nock.cleanAll()
  nock.enableNetConnect()
})

test('splitScopes tokenizes space-delimited scope strings', () => {
  expect(splitScopes('packages:list packages:write')).toEqual([
    'packages:list',
    'packages:write',
  ])
  expect(splitScopes('  packages:list   ')).toEqual(['packages:list'])
  expect(splitScopes('')).toEqual([])
  expect(splitScopes(undefined)).toEqual([])
  expect(splitScopes(42)).toEqual([])
})

test('splitTokenAudience reads the string and array forms of aud', () => {
  expect(splitTokenAudience(resourceIdentifier.href)).toEqual([
    resourceIdentifier.href,
  ])
  expect(splitTokenAudience([otherResource, resourceIdentifier.href])).toEqual([
    otherResource,
    resourceIdentifier.href,
  ])
  expect(splitTokenAudience([1, otherResource, ''])).toEqual([otherResource])
  expect(splitTokenAudience('   ')).toEqual([])
  expect(splitTokenAudience(undefined)).toEqual([])
  expect(splitTokenAudience({ aud: otherResource })).toEqual([])
})

test('buildProtectedResourceMetadata publishes the configured issuer', () => {
  const metadata = buildProtectedResourceMetadata(resourceBaseUrl, makeConfig())
  expect(metadata['resource']).toBe('https://resource.example.test/')
  expect(metadata['authorization_servers']).toEqual([issuerBaseUrl])
  expect(metadata['scopes_supported']).toEqual(['packages:list'])
  expect(metadata['bearer_methods_supported']).toEqual(['header'])
})

test('buildProtectedResourceMetadata drops offline_access from scopes_supported', () => {
  const metadata = buildProtectedResourceMetadata(
    resourceBaseUrl,
    makeConfig({ requiredScopes: ['offline_access', 'packages:list'] }),
  )
  expect(metadata['scopes_supported']).toEqual(['packages:list'])
})

test('getProtectedResourceMetadataUrl builds the well-known URL', () => {
  expect(getProtectedResourceMetadataUrl(resourceBaseUrl)).toBe(
    `https://resource.example.test${protectedResourceMetadataPath}`,
  )
})

test('getRequestBaseUrl ignores forwarded headers unless trustProxy', () => {
  const req = makeRequest(undefined, {
    host: 'observed.example.test:1234',
    'x-forwarded-host': 'proxy.example.com',
    'x-forwarded-proto': 'https',
  })
  expect(getRequestBaseUrl(req, 3000, false).href).toBe(
    'http://observed.example.test:1234/',
  )
  expect(getRequestBaseUrl(req, 3000, true).href).toBe(
    'https://proxy.example.com/',
  )
})

test('verifyAccessToken returns undefined for an inactive token', async () => {
  mockDiscovery()
  mockIntrospection()
  expect(
    await verifyAccessToken('inactive-token', resourceIdentifier, makeConfig()),
  ).toBe(undefined)
})

test('verifyAccessToken maps an active introspection to AuthInfo', async () => {
  mockDiscovery()
  mockIntrospection()
  const authInfo = await verifyAccessToken(
    'token-without-exp',
    resourceIdentifier,
    makeConfig(),
  )
  expect(authInfo?.clientId).toBe('oauth-test-client')
  expect(authInfo?.scopes).toEqual(['packages:list'])
  // Absent exp → non-expiring token: expiresAt left off the AuthInfo.
  expect(authInfo?.expiresAt).toBe(undefined)
  // The token named this resource, so the binding is recorded.
  expect(authInfo?.resource?.href).toBe(resourceIdentifier.href)
})

test('verifyAccessToken preserves a valid numeric exp', async () => {
  mockDiscovery()
  mockIntrospection()
  const authInfo = await verifyAccessToken(
    'token-with-valid-exp',
    resourceIdentifier,
    makeConfig(),
  )
  expect(authInfo?.expiresAt).toBe(4_102_444_800)
})

test('verifyAccessToken fails closed on a malformed exp (never-expiring guard)', async () => {
  mockDiscovery()
  mockIntrospection()
  // A present-but-unparseable exp must reject the token, not silently
  // strip the expiry and accept it as non-expiring.
  const authInfo = await verifyAccessToken(
    'token-with-malformed-exp',
    resourceIdentifier,
    makeConfig(),
  )
  expect(authInfo).toBe(undefined)
})

test('verifyAccessToken falls back to an unknown clientId for a non-string client_id', async () => {
  mockDiscovery()
  mockIntrospection()
  const authInfo = await verifyAccessToken(
    'token-with-nonstring-client-id',
    resourceIdentifier,
    makeConfig(),
  )
  expect(authInfo?.clientId).toBe('unknown')
})

test('verifyAccessToken refuses to introspect when OAuth is not enabled', async () => {
  // Discovery short-circuits on a disabled config, so there is no metadata
  // and no endpoint to send the bearer token to.
  await expect(
    verifyAccessToken(
      'token-without-exp',
      resourceIdentifier,
      makeConfig({ enabled: false }),
    ),
  ).rejects.toThrow('OAuth is not configured for this server')
})

test('verifyAccessToken surfaces a non-2xx introspection response', async () => {
  mockDiscovery()
  nock(issuerBaseUrl).post('/introspect').reply(503, 'introspection is down')
  await expect(
    verifyAccessToken('any-token', resourceIdentifier, makeConfig()),
  ).rejects.toThrow(
    'Token introspection failed with status 503: introspection is down',
  )
})

test('verifyAccessToken rejects a token minted for another resource', async () => {
  mockDiscovery()
  mockIntrospection()
  const authInfo = await verifyAccessToken(
    'token-for-another-resource',
    resourceIdentifier,
    makeConfig(),
  )
  expect(authInfo).toBe(undefined)
})

test('verifyAccessToken accepts an array aud that contains this resource', async () => {
  mockDiscovery()
  mockIntrospection()
  const authInfo = await verifyAccessToken(
    'token-with-array-aud',
    resourceIdentifier,
    makeConfig(),
  )
  expect(authInfo?.clientId).toBe('oauth-test-client')
  expect(authInfo?.resource?.href).toBe(resourceIdentifier.href)
})

test('verifyAccessToken rejects an opaque non-URL aud', async () => {
  mockDiscovery()
  mockIntrospection()
  // An audience that is not a URL can never name a URL resource identifier;
  // it must fail closed rather than throw out of the URL parser.
  const authInfo = await verifyAccessToken(
    'token-with-opaque-aud',
    resourceIdentifier,
    makeConfig(),
  )
  expect(authInfo).toBe(undefined)
})

test('verifyAccessToken rejects a missing aud', async () => {
  mockDiscovery()
  mockIntrospection()
  const authInfo = await verifyAccessToken(
    'token-without-aud',
    resourceIdentifier,
    makeConfig(),
  )
  expect(authInfo).toBe(undefined)
})

test('setOauthEnabled refuses a partial OAuth config', async () => {
  // Two of the three settings present is a misconfiguration, not an opt-in:
  // enabling on it would leave the server unable to introspect anything.
  vi.stubEnv('SOCKET_OAUTH_ISSUER', issuerBaseUrl)
  vi.stubEnv('SOCKET_OAUTH_INTROSPECTION_CLIENT_ID', 'oauth-test-client-id')
  vi.stubEnv('SOCKET_OAUTH_INTROSPECTION_CLIENT_SECRET', '')
  vi.resetModules()
  try {
    const partial = await import('../../../lib/oauth.mts')
    expect(partial.setOauthEnabled()).toBe(undefined)
    expect(partial.isOauthEnabled()).toBe(false)
  } finally {
    vi.unstubAllEnvs()
    vi.resetModules()
  }
})

test('authenticateRequest answers a missing Authorization header with a bare challenge', async () => {
  const captured = makeMockResponse()
  const result = await authenticateRequest(
    makeRequest(),
    captured.res,
    resourceBaseUrl,
    makeConfig(),
  )
  expect(result.ok).toBe(false)
  assertOAuthChallenge(
    captured,
    resourceMetadataUrl,
    'Missing Authorization header',
  )
})

test('authenticateRequest answers a non-Bearer scheme with a bare challenge', async () => {
  const captured = makeMockResponse()
  const result = await authenticateRequest(
    makeRequest('Basic abc123'),
    captured.res,
    resourceBaseUrl,
    makeConfig(),
  )
  expect(result.ok).toBe(false)
  assertOAuthChallenge(
    captured,
    resourceMetadataUrl,
    "Invalid Authorization header format, expected 'Bearer TOKEN'",
  )
})

test('authenticateRequest rejects a Bearer scheme with no token as invalid_request', async () => {
  const captured = makeMockResponse()
  const result = await authenticateRequest(
    makeRequest('Bearer'),
    captured.res,
    resourceBaseUrl,
    makeConfig(),
  )
  expect(result.ok).toBe(false)
  assertOAuthError(captured, resourceMetadataUrl, {
    status: 401,
    error: 'invalid_request',
    errorDescription:
      "Invalid Authorization header format, expected 'Bearer TOKEN'",
  })
})

test('authenticateRequest rejects extra text after the token without introspecting', async () => {
  // No discovery or introspection mock: reaching either would fail the case.
  for (const header of ['Bearer good-token extra', 'Bearer a b c']) {
    const captured = makeMockResponse()
    const result = await authenticateRequest(
      makeRequest(header),
      captured.res,
      resourceBaseUrl,
      makeConfig(),
    )
    expect(result.ok).toBe(false)
    assertOAuthError(captured, resourceMetadataUrl, {
      status: 401,
      error: 'invalid_request',
      errorDescription:
        "Invalid Authorization header format, expected 'Bearer TOKEN'",
    })
  }
})

test('authenticateRequest matches the Bearer scheme case-insensitively', async () => {
  // A lowercase scheme with no token is still a malformed Bearer request, not
  // an unsupported scheme, so it keeps its error code.
  for (const header of ['bearer', 'BEARER   ']) {
    const captured = makeMockResponse()
    const result = await authenticateRequest(
      makeRequest(header),
      captured.res,
      resourceBaseUrl,
      makeConfig(),
    )
    expect(result.ok).toBe(false)
    assertOAuthError(captured, resourceMetadataUrl, {
      status: 401,
      error: 'invalid_request',
      errorDescription:
        "Invalid Authorization header format, expected 'Bearer TOKEN'",
    })
  }

  // A lowercase scheme with a token reaches introspection.
  mockDiscovery()
  mockIntrospection()
  const captured = makeMockResponse()
  const result = await authenticateRequest(
    makeRequest('bearer inactive-token'),
    captured.res,
    resourceBaseUrl,
    makeConfig(),
  )
  expect(result.ok).toBe(false)
  assertOAuthError(captured, resourceMetadataUrl, {
    status: 401,
    error: 'invalid_token',
    errorDescription: 'Invalid or expired token',
  })
})

test('the challenge scope is the resource scopes, never offline_access', async () => {
  const captured = makeMockResponse()
  await authenticateRequest(
    makeRequest(),
    captured.res,
    resourceBaseUrl,
    makeConfig({
      requiredScopes: [
        'packages:list',
        'alerts:list',
        'threat-feed:list',
        'offline_access',
      ],
    }),
  )
  expect(captured.getHeaders()['WWW-Authenticate']).toBe(
    `Bearer resource_metadata="${resourceMetadataUrl}", scope="packages:list alerts:list threat-feed:list"`,
  )
})

test('the challenge omits scope when the resource enforces none', async () => {
  const captured = makeMockResponse()
  await authenticateRequest(
    makeRequest(),
    captured.res,
    resourceBaseUrl,
    makeConfig({ requiredScopes: [] }),
  )
  expect(captured.getHeaders()['WWW-Authenticate']).toBe(
    `Bearer resource_metadata="${resourceMetadataUrl}"`,
  )
})

test('authenticateRequest returns invalid_token for an inactive token', async () => {
  mockDiscovery()
  mockIntrospection()
  const captured = makeMockResponse()
  const result = await authenticateRequest(
    makeRequest('Bearer inactive-token'),
    captured.res,
    resourceBaseUrl,
    makeConfig(),
  )
  expect(result.ok).toBe(false)
  assertOAuthError(captured, resourceMetadataUrl, {
    status: 401,
    error: 'invalid_token',
    errorDescription: 'Invalid or expired token',
  })
})

test('authenticateRequest accepts a valid token that lacks the resource scopes', async () => {
  // Scopes are checked per tool call, so a narrower grant still connects.
  mockDiscovery()
  mockIntrospection()
  const captured = makeMockResponse()
  const req: AuthenticatedRequest = makeRequest('Bearer token-with-wrong-scope')
  const result = await authenticateRequest(
    req,
    captured.res,
    resourceBaseUrl,
    makeConfig(),
  )
  expect(result.ok).toBe(true)
  expect(captured.getStatus()).toBe(0)
  expect(req.auth?.scopes).toEqual(['packages:write'])
})

describe('authorizeToolCalls', () => {
  const allScopes = ['packages:list', 'alerts:list', 'threat-feed:list']
  const config = () => makeConfig({ requiredScopes: allScopes })
  const authInfo = (scopes: string[]): AuthInfo => ({
    token: 'narrow-token',
    clientId: 'oauth-test-client',
    scopes,
  })
  const call = (name: string, id = 1) => ({
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name, arguments: {} },
  })

  test('lets non-tool methods and scope-free tools through for any valid token', () => {
    for (const body of [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      call('organizations'),
      call('package_file_contents'),
      call('package_file_grep'),
      call('no_such_tool'),
      undefined,
    ]) {
      const captured = makeMockResponse()
      expect(
        authorizeToolCalls(
          captured.res,
          authInfo([]),
          body,
          resourceBaseUrl,
          config(),
        ),
      ).toBe(true)
      expect(captured.getStatus()).toBe(0)
    }
  })

  test('answers 403 insufficient_scope naming the scope the tool needs plus the held ones', () => {
    const captured = makeMockResponse()
    expect(
      authorizeToolCalls(
        captured.res,
        authInfo(['threat-feed:list']),
        call('alerts'),
        resourceBaseUrl,
        config(),
      ),
    ).toBe(false)
    expect(captured.getStatus()).toBe(403)
    expect(JSON.parse(captured.getBody())).toEqual({
      error: 'insufficient_scope',
      error_description: 'Missing required scopes: alerts:list',
    })
    expect(captured.getHeaders()['WWW-Authenticate']).toBe(
      `Bearer error="insufficient_scope", error_description="Missing required scopes: alerts:list", resource_metadata="${resourceMetadataUrl}", scope="alerts:list threat-feed:list"`,
    )
  })

  test('steps a baseline token up to fixes:list without dropping its scopes', () => {
    const stepUpConfig = () =>
      makeConfig({ requiredScopes: [...allScopes, 'fixes:list'] })
    const baseline = authInfo([...allScopes])
    for (const name of ['depscore', 'alerts', 'threat_feed', 'package_files']) {
      const captured = makeMockResponse()
      expect(
        authorizeToolCalls(
          captured.res,
          baseline,
          call(name),
          resourceBaseUrl,
          stepUpConfig(),
        ),
      ).toBe(true)
    }
    const captured = makeMockResponse()
    expect(
      authorizeToolCalls(
        captured.res,
        baseline,
        call('fix_suggestions'),
        resourceBaseUrl,
        stepUpConfig(),
      ),
    ).toBe(false)
    expect(captured.getStatus()).toBe(403)
    // A client that re-authorizes with exactly this scope keeps every tool.
    expect(captured.getHeaders()['WWW-Authenticate']).toBe(
      `Bearer error="insufficient_scope", error_description="Missing required scopes: fixes:list", resource_metadata="${resourceMetadataUrl}", scope="packages:list alerts:list threat-feed:list fixes:list"`,
    )
  })

  test('lets fix_suggestions through while the resource does not advertise fixes:list', () => {
    const captured = makeMockResponse()
    expect(
      authorizeToolCalls(
        captured.res,
        authInfo([...allScopes]),
        call('fix_suggestions'),
        resourceBaseUrl,
        config(),
      ),
    ).toBe(true)
    expect(captured.getStatus()).toBe(0)
  })

  test('lets a tool through when the token holds its scope', () => {
    const captured = makeMockResponse()
    expect(
      authorizeToolCalls(
        captured.res,
        authInfo(['threat-feed:list']),
        call('threat_feed'),
        resourceBaseUrl,
        config(),
      ),
    ).toBe(true)
    expect(captured.getStatus()).toBe(0)
  })

  test('challenges a batch with the full set its calls need', () => {
    const captured = makeMockResponse()
    expect(
      authorizeToolCalls(
        captured.res,
        authInfo(['threat-feed:list']),
        [call('threat_feed', 1), call('alerts', 2), call('depscore', 3)],
        resourceBaseUrl,
        config(),
      ),
    ).toBe(false)
    expect(captured.getStatus()).toBe(403)
    // RFC 6750: scope is what the request needs plus what the token holds, the
    // description only what is missing.
    expect(captured.getHeaders()['WWW-Authenticate']).toBe(
      `Bearer error="insufficient_scope", error_description="Missing required scopes: packages:list, alerts:list", resource_metadata="${resourceMetadataUrl}", scope="packages:list alerts:list threat-feed:list"`,
    )
  })

  test('enforces only the scopes the resource advertises', () => {
    const captured = makeMockResponse()
    expect(
      authorizeToolCalls(
        captured.res,
        authInfo([]),
        call('alerts'),
        resourceBaseUrl,
        makeConfig({ requiredScopes: [] }),
      ),
    ).toBe(true)
    expect(captured.getStatus()).toBe(0)
  })

  describe('once the resource advertises the scan scopes', () => {
    const scanConfig = () =>
      makeConfig({
        requiredScopes: [
          ...allScopes,
          'repo:list',
          'full-scans:list',
          'diff-scans:list',
        ],
      })
    // A token granted before the scan scopes existed. Refreshing it keeps
    // these scopes, so it stays like this until the user signs in again.
    const olderToken = () => authInfo(allScopes)

    test('an older token keeps running every tool it could before', () => {
      for (const name of [
        'alerts',
        'depscore',
        'threat_feed',
        'package_files',
      ]) {
        const captured = makeMockResponse()
        expect(
          authorizeToolCalls(
            captured.res,
            olderToken(),
            call(name),
            resourceBaseUrl,
            scanConfig(),
          ),
        ).toBe(true)
        expect(captured.getStatus()).toBe(0)
      }
    })

    test.each([
      // The challenge keeps the scopes the token already holds, so a client
      // that swaps tokens loses none of them.
      [
        'scan_summary',
        'repo:list, full-scans:list',
        'packages:list alerts:list threat-feed:list repo:list full-scans:list',
      ],
      [
        'diff_scan',
        'diff-scans:list',
        'packages:list alerts:list threat-feed:list diff-scans:list',
      ],
    ])(
      'an older token gets 403 insufficient_scope on %s only',
      (name, missing, scope) => {
        const captured = makeMockResponse()
        expect(
          authorizeToolCalls(
            captured.res,
            olderToken(),
            call(name),
            resourceBaseUrl,
            scanConfig(),
          ),
        ).toBe(false)
        expect(captured.getStatus()).toBe(403)
        expect(captured.getHeaders()['WWW-Authenticate']).toBe(
          `Bearer error="insufficient_scope", error_description="Missing required scopes: ${missing}", resource_metadata="${resourceMetadataUrl}", scope="${scope}"`,
        )
      },
    )

    test('a token holding the scan scopes runs both scan tools', () => {
      const captured = makeMockResponse()
      expect(
        authorizeToolCalls(
          captured.res,
          authInfo(['repo:list', 'full-scans:list', 'diff-scans:list']),
          [call('scan_summary', 1), call('diff_scan', 2)],
          resourceBaseUrl,
          scanConfig(),
        ),
      ).toBe(true)
      expect(captured.getStatus()).toBe(0)
    })
  })
})

test('authenticateRequest accepts an active token even without exp', async () => {
  mockDiscovery()
  mockIntrospection()
  const captured = makeMockResponse()
  const result = await authenticateRequest(
    makeRequest('Bearer token-without-exp'),
    captured.res,
    resourceBaseUrl,
    makeConfig(),
  )
  expect(result.ok).toBe(true)
  if (result.ok) {
    expect(result.authInfo.scopes).toEqual(['packages:list'])
  }
})

test('authenticateRequest rejects a token whose exp has passed', async () => {
  mockDiscovery()
  mockIntrospection()
  const captured = makeMockResponse()
  // Introspection still calls it active; the request-time expiry check is
  // what turns it away.
  const result = await authenticateRequest(
    makeRequest('Bearer token-with-past-exp'),
    captured.res,
    resourceBaseUrl,
    makeConfig(),
  )
  expect(result.ok).toBe(false)
  assertOAuthError(captured, resourceMetadataUrl, {
    status: 401,
    error: 'invalid_token',
    errorDescription: 'Token has expired',
  })
})

test('authenticateRequest 500s when introspection answers non-2xx', async () => {
  mockDiscovery()
  nock(issuerBaseUrl).post('/introspect').reply(502, 'bad gateway')
  const captured = makeMockResponse()
  const result = await authenticateRequest(
    makeRequest('Bearer any-token'),
    captured.res,
    resourceBaseUrl,
    makeConfig(),
  )
  expect(result.ok).toBe(false)
  expect(captured.getStatus()).toBe(500)
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test double / fixture cast: the mock provides only the members the code under test touches.
  const body = JSON.parse(captured.getBody()) as {
    error_description?: string | undefined
  }
  expect(body.error_description).toBe('Token verification failed')
})

test('authenticateRequest challenges a token minted for another resource', async () => {
  mockDiscovery()
  mockIntrospection()
  const captured = makeMockResponse()
  const result = await authenticateRequest(
    makeRequest('Bearer token-for-another-resource'),
    captured.res,
    resourceBaseUrl,
    makeConfig(),
  )
  expect(result.ok).toBe(false)
  assertOAuthError(captured, resourceMetadataUrl, {
    status: 401,
    error: 'invalid_token',
    errorDescription: 'Invalid or expired token',
  })
})

test('authenticateRequest 500s when introspection discovery fails', async () => {
  nock(issuerBaseUrl)
    .get('/.well-known/oauth-authorization-server')
    .reply(500, 'boom')
  const captured = makeMockResponse()
  const result = await authenticateRequest(
    makeRequest('Bearer any-token'),
    captured.res,
    resourceBaseUrl,
    makeConfig(),
  )
  expect(result.ok).toBe(false)
  expect(captured.getStatus()).toBe(500)
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test double / fixture cast: the mock provides only the members the code under test touches.
  const body = JSON.parse(captured.getBody()) as { error?: string | undefined }
  expect(body.error).toBe('server_error')
})

test('verifyAccessToken does not follow an introspection redirect', async () => {
  // SEC-976: a redirect would carry the bearer token and the introspection
  // client secret to a URL nobody vetted, so it is refused outright.
  mockDiscovery()
  nock(issuerBaseUrl)
    .post('/introspect')
    .reply(307, '', { location: 'https://issuer.example.test/elsewhere' })
  await expect(
    verifyAccessToken('any-token', resourceIdentifier, makeConfig()),
  ).rejects.toThrow(/redirects are not followed for this request/)
})

test('verifyAccessToken refuses an introspection_endpoint on an internal literal', async () => {
  nock(issuerBaseUrl)
    .get('/.well-known/oauth-authorization-server')
    .reply(200, {
      issuer: issuerBaseUrl,
      authorization_endpoint: `${issuerBaseUrl}/authorize`,
      token_endpoint: `${issuerBaseUrl}/token`,
      introspection_endpoint: 'https://[::]/introspect',
    })
  await expect(
    verifyAccessToken('any-token', resourceIdentifier, makeConfig()),
  ).rejects.toThrow(
    /introspection_endpoint resolves to a private\/loopback host and is refused \(unspecified\)/,
  )
})
