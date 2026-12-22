/**
 * @file The socket-gate hook against a real sign-in-required Socket MCP HTTP
 *   server. The hook reads the sign-in `socket-mcp login` saves and calls
 *   `depscore` on the in-process server, which checks the token with the
 *   (stubbed) OAuth issuer and scores the package with the (stubbed) Socket
 *   API. A missing or rejected sign-in must block the install, never let it
 *   through.
 */
import { closeSync, mkdtempSync, openSync, writeFileSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { Server } from 'node:http'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'

import { toNodeHandler } from '@modelcontextprotocol/node'
import { createMcpHandler } from '@modelcontextprotocol/server'
import { safeDelete } from '@socketsecurity/lib-stable/fs/safe'
import nock from 'nock'
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
  vi,
} from 'vitest'

import { runHook } from '../../../hooks/socket-gate/index.mts'

const ISSUER = 'https://issuer.example.test'
const SCOPES = ['packages:list', 'alerts:list', 'threat-feed:list']

const scratchDir = mkdtempSync(path.join(os.tmpdir(), 'socket-gate-auth-'))
let nextFile = 0
let httpServer: Server | undefined
let origin = ''
let dataHome = ''

async function startSignInRequiredServer(): Promise<void> {
  vi.stubEnv('SOCKET_OAUTH_REQUIRED_SCOPES', SCOPES.join(' '))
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
  const { createConfiguredServer } = await import('../../../lib/server.mts')
  expect(setOauthEnabled()).toEqual({ issuer: ISSUER })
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
  origin = `http://127.0.0.1:${port}`
  httpServer = server
  // The hook signs in against this server instead of the hosted one.
  vi.stubEnv('SOCKET_MCP_OAUTH_BASE_URL', origin)
  vi.stubEnv('XDG_DATA_HOME', dataHome)
}

// Save a sign-in the way `socket-mcp login` does.
async function saveSignIn(accessToken: string): Promise<void> {
  const directory = path.join(dataHome, 'socket-mcp')
  await mkdir(directory, { recursive: true })
  await writeFile(
    path.join(directory, 'oauth.json'),
    JSON.stringify({
      version: 1,
      issuer: origin,
      resource: `${origin}/`,
      clientId: 'gate-test-client',
      accessToken,
      refreshToken: undefined,
      expiresAt: Date.now() + 60 * 60_000,
      scopes: SCOPES,
      tokenEndpoint: `${origin}/token`,
      revocationEndpoint: undefined,
    }),
  )
}

function introspectAs(active: boolean): nock.Scope {
  return nock(ISSUER)
    .post('/introspect')
    .reply(
      200,
      active
        ? {
            active,
            aud: `${origin}/`,
            client_id: 'gate-test-client',
            scope: SCOPES.join(' '),
          }
        : { active },
    )
}

interface HookRun {
  output: Record<string, unknown> | undefined
  reason: string
}

async function runInstall(command: string): Promise<HookRun> {
  nextFile += 1
  const file = path.join(scratchDir, `event-${nextFile}.json`)
  writeFileSync(
    file,
    JSON.stringify({
      session_id: 's',
      tool_name: 'Bash',
      tool_input: { command },
    }),
  )
  const fd = openSync(file, 'r')
  const stdout = vi
    .spyOn(process.stdout, 'write')
    .mockImplementation(() => true)
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
  try {
    await runHook(fd, fetch)
  } finally {
    closeSync(fd)
  }
  const written = stdout.mock.calls.map(call => String(call[0])).join('')
  stdout.mockRestore()
  const output: Record<string, unknown> | undefined = written
    ? JSON.parse(written)
    : undefined
  const decision: unknown = output?.['hookSpecificOutput']
  return {
    output,
    reason: String(
      decision === null || typeof decision !== 'object'
        ? ''
        : Reflect.get(decision, 'permissionDecisionReason'),
    ),
  }
}

beforeEach(() => {
  dataHome = mkdtempSync(path.join(scratchDir, 'data-'))
  nock.disableNetConnect()
  nock.enableNetConnect(/^127\.0\.0\.1(?::\d+)?$/u)
})

afterEach(async () => {
  vi.restoreAllMocks()
  if (httpServer) {
    const server = httpServer
    server.closeAllConnections()
    await new Promise<void>(resolve => {
      server.close(() => resolve())
    })
    httpServer = undefined
  }
  nock.cleanAll()
  nock.enableNetConnect()
  vi.unstubAllEnvs()
  vi.resetModules()
})

afterAll(async () => {
  await safeDelete(scratchDir)
})

describe('socket-gate against a sign-in-required server', () => {
  test('a token the server rejects with 401 blocks the install', async () => {
    await startSignInRequiredServer()
    await saveSignIn('revoked-access-token')
    const introspection = introspectAs(false)
    const socketApi = nock('https://api.socket.dev')
      .post(/.*/u)
      .query(true)
      .reply(200, '{}')

    const run = await runInstall('npm install --save-dev browserlist')

    expect(run.output).toHaveProperty(
      'hookSpecificOutput.permissionDecision',
      'deny',
    )
    expect(run.reason).toContain(
      'Socket MCP rejected the saved sign-in (HTTP 401)',
    )
    expect(introspection.isDone()).toBe(true)
    expect(socketApi.isDone()).toBe(false)
  })

  test('no saved sign-in blocks the install without a request', async () => {
    await startSignInRequiredServer()
    const introspection = nock(ISSUER).post('/introspect').reply(200, {})

    const run = await runInstall('npm install lodash browserlist@0.0.1')

    expect(run.output).toHaveProperty(
      'hookSpecificOutput.permissionDecision',
      'deny',
    )
    expect(run.reason).toContain('could not check lodash, browserlist@0.0.1')
    expect(run.reason).toContain('no Socket MCP sign-in is saved')
    expect(introspection.isDone()).toBe(false)
  })

  test('a signed-in check blocks a low-scoring package at its pinned version', async () => {
    await startSignInRequiredServer()
    await saveSignIn('gate-access-token')
    introspectAs(true)
    const socketApi = nock('https://api.socket.dev')
      .post('/v0/purl', body =>
        JSON.stringify(body).includes('pkg:npm/browserlist@0.0.1'),
      )
      .query(true)
      .matchHeader('authorization', 'Bearer gate-access-token')
      .reply(
        200,
        `${JSON.stringify({
          type: 'npm',
          name: 'browserlist',
          version: '0.0.1',
          score: { overall: 0.15, supplyChain: 0.15 },
        })}\n`,
      )

    const run = await runInstall('npm install browserlist@0.0.1')

    expect(run.reason).toBe(
      'Socket blocked "browserlist@0.0.1" (npm): supply chain score is 15 (threshold 20).\n\nReview: https://socket.dev/npm/package/browserlist',
    )
    expect(socketApi.isDone()).toBe(true)
  })

  test('a signed-in check that passes leaves the decision to Claude Code', async () => {
    await startSignInRequiredServer()
    await saveSignIn('gate-access-token')
    introspectAs(true)
    nock('https://api.socket.dev')
      .post('/v0/purl')
      .query(true)
      .reply(
        200,
        `${JSON.stringify({
          type: 'npm',
          name: 'express',
          version: '4.18.2',
          score: { overall: 0.9, supplyChain: 0.97 },
        })}\n`,
      )

    const run = await runInstall('npm install express@4.18.2')

    expect(run.output).toBeUndefined()
  })
})
