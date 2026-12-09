/**
 * @file The SSRF guard for issuer-supplied URLs: address classification, the
 *   URL check, the resolve-and-pin lookup, and redirect handling. Every
 *   resolver is a stub, so no test touches real DNS; the only sockets opened
 *   are to a local server this file starts, and the refusal tests assert that
 *   server never sees a connection.
 */

import { createServer } from 'node:http'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'

import { afterEach, describe, expect, test } from 'vitest'

import { assertSafeHttpUrl } from '../../../lib/http.mts'
import {
  classifyAddress,
  isLocalhostName,
} from '../../../lib/outbound-address.mts'
import {
  createSafeLookup,
  resolvePublicAddresses,
  safeHttpRequest,
} from '../../../lib/outbound-http.mts'
import type { HostResolver } from '../../../lib/outbound-http.mts'

// A resolver backed by a fixed table; counts calls per hostname.
function stubResolver(table: Record<string, string[]>): HostResolver & {
  calls: string[]
} {
  const calls: string[] = []
  const resolver = async (hostname: string) => {
    calls.push(hostname)
    const answers = table[hostname]
    if (!answers) {
      throw Object.assign(new Error(`stub: no answer for ${hostname}`), {
        code: 'ENOTFOUND',
      })
    }
    return answers.map(address => ({
      address,
      family: address.includes(':') ? 6 : 4,
    }))
  }
  return Object.assign(resolver, { calls })
}

type Handler = Parameters<typeof createServer>[1]

const servers: Server[] = []

// Start a local HTTP server and count the TCP connections it accepts.
async function startServer(
  handler: NonNullable<Handler>,
): Promise<{ port: number; connections: () => number }> {
  const server = createServer(handler)
  let connections = 0
  server.on('connection', () => {
    connections += 1
  })
  servers.push(server)
  // Reject on a bind failure (EADDRINUSE, EACCES) instead of hanging until
  // the test timeout, and drop the listener once the bind succeeds.
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- listen(0, host) always yields an AddressInfo, never a pipe path.
  const { port } = server.address() as AddressInfo
  return { port, connections: () => connections }
}

afterEach(async () => {
  await Promise.all(
    servers
      .splice(0)
      .map(server => new Promise(resolve => server.close(resolve))),
  )
})

describe('classifyAddress', () => {
  test.each([
    ['127.0.0.1', 'loopback'],
    ['127.255.0.9', 'loopback'],
    ['169.254.169.254', 'link-local'],
    ['0.0.0.0', 'unspecified'],
    ['0.1.2.3', 'unspecified'],
    ['100.64.0.1', 'carrier-grade NAT'],
    ['100.127.255.254', 'carrier-grade NAT'],
    ['10.0.0.5', 'private'],
    ['172.16.0.1', 'private'],
    ['172.31.255.255', 'private'],
    ['192.168.1.1', 'private'],
    ['192.0.2.10', 'documentation'],
    ['224.0.0.1', 'multicast'],
    ['255.255.255.255', 'reserved'],
    ['::', 'unspecified'],
    ['[::]', 'unspecified'],
    ['::1', 'loopback'],
    ['::ffff:127.0.0.1', 'IPv4-mapped loopback'],
    ['::ffff:7f00:1', 'IPv4-mapped loopback'],
    ['::ffff:169.254.169.254', 'IPv4-mapped link-local'],
    ['::127.0.0.1', 'IPv4-compatible loopback'],
    ['::1.1.1.1', 'IPv4-compatible IPv6'],
    ['fc00::1', 'unique local'],
    ['fd12:3456::1', 'unique local'],
    ['fe80::1', 'link-local'],
    ['ff02::1', 'multicast'],
    ['64:ff9b::a9fe:a9fe', 'not global unicast'],
    ['2001:db8::1', 'documentation'],
    ['2001::1', 'IETF protocol assignments'],
    ['2002:7f00:1::', '6to4'],
    ['not-an-ip', 'not an IP address'],
  ])('refuses %s (%s)', (address, reason) => {
    expect(classifyAddress(address)).toContain(reason)
  })

  test.each([
    '1.1.1.1',
    '8.8.8.8',
    '100.63.255.255',
    '100.128.0.1',
    '172.32.0.1',
    '::ffff:1.1.1.1',
    '2606:4700:4700::1111',
  ])('accepts public %s', address => {
    expect(classifyAddress(address)).toBeUndefined()
  })
})

describe('isLocalhostName', () => {
  test.each(['localhost', 'LOCALHOST', 'localhost.', 'foo.localhost'])(
    '%s is localhost',
    host => {
      expect(isLocalhostName(host)).toBe(true)
    },
  )

  test.each(['localhost.example.com', 'notlocalhost', 'example.com'])(
    '%s is not localhost',
    host => {
      expect(isLocalhostName(host)).toBe(false)
    },
  )
})

describe('assertSafeHttpUrl on literal hosts', () => {
  test.each([
    'https://127.0.0.1/x',
    'https://169.254.169.254/latest/meta-data',
    'https://0.1.2.3/x',
    'https://100.64.0.1/x',
    'https://10.1.2.3/x',
    'https://172.20.0.1/x',
    'https://192.168.0.10/x',
    'https://[::]/x',
    'https://[::1]/x',
    'https://[::ffff:127.0.0.1]/x',
    'https://[::ffff:169.254.169.254]/x',
    'https://[fd00::1]/x',
    'https://[fe80::1]/x',
    // WHATWG URL folds these IPv4 spellings to 127.0.0.1.
    'https://2130706433/x',
    'https://0x7f.1/x',
    'https://localhost/x',
    'https://localhost./x',
    'https://foo.localhost/x',
  ])('refuses %s', raw => {
    expect(() => assertSafeHttpUrl(raw, 'issuer')).toThrow(
      /private\/loopback host and is refused/,
    )
  })

  test('accepts a public https URL and a public IP literal', () => {
    expect(assertSafeHttpUrl('https://issuer.example.com/', 'x').hostname).toBe(
      'issuer.example.com',
    )
    expect(assertSafeHttpUrl('https://1.1.1.1/', 'x').hostname).toBe('1.1.1.1')
  })

  test('allowLocalhost still refuses non-loopback private literals', () => {
    expect(() =>
      assertSafeHttpUrl('http://169.254.169.254/', 'x', true),
    ).toThrow(/link-local/)
    expect(() => assertSafeHttpUrl('http://[::]/', 'x', true)).toThrow(
      /unspecified/,
    )
  })
})

describe('resolvePublicAddresses', () => {
  const resolver = stubResolver({
    'localtest.me': ['127.0.0.1'],
    'app.127.0.0.1.nip.io': ['127.0.0.1'],
    'metadata.example.test': ['169.254.169.254'],
    'mixed.example.test': ['1.1.1.1', '10.0.0.7'],
    'mixed6.example.test': ['2606:4700:4700::1111', 'fd00::5'],
    'mapped.example.test': ['::ffff:127.0.0.1'],
    'public.example.test': ['1.1.1.1', '2606:4700:4700::1111'],
    localhost: ['127.0.0.1', '::1'],
    'evil.localhost': ['10.0.0.9'],
  })

  test.each([
    ['localtest.me', /loopback.*127\.0\.0\.1/],
    ['app.127.0.0.1.nip.io', /loopback/],
    ['metadata.example.test', /link-local/],
    ['mixed.example.test', /private.*10\.0\.0\.7/],
    ['mixed6.example.test', /unique local.*fd00::5/],
    ['mapped.example.test', /IPv4-mapped loopback/],
  ])('refuses %s', async (hostname, message) => {
    await expect(
      resolvePublicAddresses(hostname, 'issuer', resolver),
    ).rejects.toThrow(message)
  })

  test('accepts a host whose every answer is public', async () => {
    await expect(
      resolvePublicAddresses('public.example.test', 'issuer', resolver),
    ).resolves.toEqual([
      { address: '1.1.1.1', family: 4 },
      { address: '2606:4700:4700::1111', family: 6 },
    ])
  })

  test('allowLoopback admits loopback answers and nothing else', async () => {
    await expect(
      resolvePublicAddresses('localhost', 'issuer', resolver, true),
    ).resolves.toHaveLength(2)
    await expect(
      resolvePublicAddresses('evil.localhost', 'issuer', resolver, true),
    ).rejects.toThrow(/private/)
  })

  test('refuses a host with no answers', async () => {
    await expect(
      resolvePublicAddresses('empty.example.test', 'issuer', async () => []),
    ).rejects.toThrow(/did not resolve to any address/)
  })
})

describe('createSafeLookup', () => {
  const resolver = stubResolver({
    'public.example.test': ['1.1.1.1', '2606:4700:4700::1111'],
    'localtest.me': ['127.0.0.1'],
  })
  const lookup = createSafeLookup({ label: 'issuer', resolver })

  function run(
    hostname: string,
    options: { all?: boolean; family?: number | undefined },
  ) {
    return new Promise<{
      error: Error | null
      address: unknown
      family?: number | undefined
    }>(resolve => {
      lookup(hostname, options, (error, address, family) =>
        resolve({ error, address, family }),
      )
    })
  }

  test('hands back the vetted answers in both callback shapes', async () => {
    expect(await run('public.example.test', { all: true })).toMatchObject({
      error: null,
      address: [
        { address: '1.1.1.1', family: 4 },
        { address: '2606:4700:4700::1111', family: 6 },
      ],
    })
    expect(await run('public.example.test', { family: 6 })).toMatchObject({
      error: null,
      address: '2606:4700:4700::1111',
      family: 6,
    })
  })

  test('fails the connection for a host that resolves to loopback', async () => {
    const { error } = await run('localtest.me', { all: true })
    expect(error?.message).toMatch(/private\/loopback.*localtest\.me -> 127/)
  })
})

describe('safeHttpRequest', () => {
  test('never connects to a hostname that resolves to loopback', async () => {
    const server = await startServer((_req, res) => res.end('reached'))
    const resolver = stubResolver({ 'localtest.me': ['127.0.0.1'] })
    await expect(
      safeHttpRequest(`https://localtest.me:${server.port}/introspect`, {
        label: 'OAuth introspection_endpoint',
        method: 'POST',
        body: 'token=secret',
        resolver,
      }),
    ).rejects.toThrow(/private\/loopback host and is refused \(loopback\)/)
    expect(resolver.calls).toEqual(['localtest.me'])
    expect(server.connections()).toBe(0)
  })

  test('never connects when one answer of several is private', async () => {
    const server = await startServer((_req, res) => res.end('reached'))
    const resolver = stubResolver({
      'mixed.example.test': ['1.1.1.1', '127.0.0.1'],
    })
    await expect(
      safeHttpRequest(`https://mixed.example.test:${server.port}/`, {
        label: 'issuer',
        resolver,
      }),
    ).rejects.toThrow(/refused \(loopback\)/)
    expect(server.connections()).toBe(0)
  })

  test('connects to the address the resolver vetted (local dev gate)', async () => {
    const server = await startServer((req, res) => {
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ method: req.method, path: req.url }))
    })
    const resolver = stubResolver({ localhost: ['127.0.0.1'] })
    const response = await safeHttpRequest(
      `http://localhost:${server.port}/meta`,
      { label: 'issuer', allowLocalhost: true, resolver },
    )
    expect(response.ok).toBe(true)
    expect(JSON.parse(response.text())).toEqual({
      method: 'GET',
      path: '/meta',
    })
    expect(resolver.calls).toEqual(['localhost'])
  })

  test('the local dev gate does not admit localhost resolving elsewhere', async () => {
    const resolver = stubResolver({ localhost: ['10.0.0.1'] })
    await expect(
      safeHttpRequest('http://localhost:9/', {
        label: 'issuer',
        allowLocalhost: true,
        resolver,
      }),
    ).rejects.toThrow(/refused \(private/)
  })

  test('refuses a redirect to a link-local literal without following it', async () => {
    const server = await startServer((_req, res) => {
      res.writeHead(302, {
        location: 'http://169.254.169.254/latest/meta-data/',
      })
      res.end()
    })
    await expect(
      safeHttpRequest(`http://localhost:${server.port}/.well-known/x`, {
        label: 'issuer',
        allowLocalhost: true,
        maxRedirects: 5,
        resolver: stubResolver({ localhost: ['127.0.0.1'] }),
      }),
    ).rejects.toThrow(/redirect target resolves to a private\/loopback host/)
  })

  test('refuses a redirect to a hostname that resolves internally', async () => {
    const internal = await startServer((_req, res) => res.end('internal'))
    const front = await startServer((_req, res) => {
      res.writeHead(307, {
        location: `https://internal.example.test:${internal.port}/admin`,
      })
      res.end()
    })
    const resolver = stubResolver({
      localhost: ['127.0.0.1'],
      'internal.example.test': ['10.20.30.40'],
    })
    await expect(
      safeHttpRequest(`http://localhost:${front.port}/`, {
        label: 'issuer',
        allowLocalhost: true,
        maxRedirects: 5,
        resolver,
      }),
    ).rejects.toThrow(/refused \(private \(RFC 1918\)\).*10\.20\.30\.40/)
    expect(resolver.calls).toEqual(['localhost', 'internal.example.test'])
    expect(internal.connections()).toBe(0)
  })

  test('refuses any redirect when maxRedirects is 0', async () => {
    const server = await startServer((_req, res) => {
      res.writeHead(307, { location: '/elsewhere' })
      res.end()
    })
    await expect(
      safeHttpRequest(`http://localhost:${server.port}/introspect`, {
        label: 'OAuth introspection_endpoint',
        allowLocalhost: true,
        method: 'POST',
        body: 'token=t',
        resolver: stubResolver({ localhost: ['127.0.0.1'] }),
      }),
    ).rejects.toThrow(/redirects are not followed for this request/)
  })

  test('follows a vetted redirect and drops credentials across origins', async () => {
    const seen: Array<string | undefined> = []
    const target = await startServer((req, res) => {
      seen.push(req.headers.authorization)
      res.end('{}')
    })
    const front = await startServer((req, res) => {
      seen.push(req.headers.authorization)
      res.writeHead(302, {
        location: `http://localhost:${target.port}/final`,
      })
      res.end()
    })
    const response = await safeHttpRequest(`http://localhost:${front.port}/`, {
      label: 'issuer',
      allowLocalhost: true,
      maxRedirects: 1,
      headers: { authorization: 'Basic c2VjcmV0' },
      resolver: stubResolver({ localhost: ['127.0.0.1'] }),
    })
    expect(response.ok).toBe(true)
    expect(response.url).toBe(`http://localhost:${target.port}/final`)
    expect(seen).toEqual(['Basic c2VjcmV0', undefined])
  })

  test('aborts at the deadline while the lookup is still stalled', async () => {
    // The socket timeout never starts until a socket connects, so a resolver
    // that never answers is caught only by the request deadline.
    const stalled: HostResolver = () => new Promise(() => {})
    const started = Date.now()
    await expect(
      safeHttpRequest('https://stalled.example.test/', {
        label: 'issuer',
        resolver: stalled,
        timeoutMs: 100,
      }),
    ).rejects.toThrow(/issuer (did not complete within|timed out after) 100ms/)
    expect(Date.now() - started).toBeLessThan(5_000)
  })

  test('aborts at the deadline while a slow server keeps the socket busy', async () => {
    // One byte every 20ms keeps the socket's idle timer from ever firing; only
    // the whole-request deadline ends this.
    const server = await startServer((_req, res) => {
      res.writeHead(200)
      const drip = setInterval(() => res.write('.'), 20)
      res.on('close', () => clearInterval(drip))
    })
    await expect(
      safeHttpRequest(`http://localhost:${server.port}/`, {
        label: 'issuer',
        allowLocalhost: true,
        resolver: stubResolver({ localhost: ['127.0.0.1'] }),
        timeoutMs: 150,
      }),
    ).rejects.toThrow(/issuer did not complete within 150ms/)
  })
})
