#!/usr/bin/env node
/**
 * @file Run the official MCP conformance suite (@modelcontextprotocol/conformance)
 *   against the built server in HTTP mode on localhost. The server gets a
 *   dummy Socket API token: no conformance scenario reaches the Socket API, and
 *   nothing leaves the machine. Known failures live in
 *   `.config/repo/conformance-baseline.yaml`, so the run fails only on a
 *   regression or a stale baseline entry. Results land in `.cache/conformance`.
 *   The server serves no anonymous requests and the conformance client sends
 *   no credentials, so the suite talks to a loopback proxy that adds a dummy
 *   caller token and forwards everything else unchanged.
 *   Usage: pnpm run conformance [-- <extra conformance CLI flags>]
 */

import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { existsSync, rmSync } from 'node:fs'
import {
  request as httpRequest,
  createServer as createHttpServer,
} from 'node:http'
import type { Server } from 'node:http'
import { createServer } from 'node:net'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { getDefaultLogger } from '@socketsecurity/lib-stable/logger/default'

import { REPO_ROOT, SERVER_BIN } from './paths.mts'

const logger = getDefaultLogger()

export const BASELINE_PATH = path.join(
  REPO_ROOT,
  '.config',
  'repo',
  'conformance-baseline.yaml',
)
export const OUTPUT_DIR = path.join(REPO_ROOT, '.cache', 'conformance')

// The newest dated revision conformance 0.1.16 knows. Scenario filtering is
// cumulative, so this also runs the 2025-06-18 scenarios.
export const SPEC_VERSION = '2025-11-25'

const CONFORMANCE_BIN = path.join(
  REPO_ROOT,
  'node_modules',
  '@modelcontextprotocol',
  'conformance',
  'dist',
  'index.js',
)

const READY_TIMEOUT_MS = 15_000

// The caller token the proxy adds. The server only checks that a request
// carries one; no conformance scenario reaches the Socket API.
const CLIENT_TOKEN = 'conformance-dummy-client-token'

// Ask the OS for a free port, then release it for the server to bind.
async function findFreePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const probe = createServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address()
      const port = typeof address === 'object' && address ? address.port : 0
      probe.close(() => resolve(port))
    })
  })
}

// The server's environment: the caller's, minus anything Socket- or
// Sentry-specific, so a developer's real token or DSN never reaches it.
function serverEnv(port: number): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (!/^(?:SOCKET_|SENTRY_|MCP_)/u.test(key)) {
      env[key] = value
    }
  }
  return {
    ...env,
    MCP_HOST: '127.0.0.1',
    MCP_HTTP_MODE: 'true',
    MCP_PORT: String(port),
    SOCKET_API_TOKEN: 'conformance-dummy-token',
  }
}

async function waitForHealthy(
  baseUrl: string,
  server: ChildProcess,
): Promise<void> {
  const deadline = Date.now() + READY_TIMEOUT_MS
  while (Date.now() < deadline) {
    if (server.exitCode !== null) {
      throw new Error(`Server exited early with code ${server.exitCode}`)
    }
    try {
      // oxlint-disable-next-line no-await-in-loop -- polling is sequential by design
      const res = await fetch(new URL('/health', baseUrl), {
        signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())),
      })
      if (res.ok) {
        return
      }
    } catch {
      // Not listening yet.
    }
    // oxlint-disable-next-line no-await-in-loop -- polling is sequential by design
    await delay(200)
  }
  throw new Error(`Server not healthy after ${READY_TIMEOUT_MS} ms`)
}

// A loopback proxy in front of the server that adds `Authorization: Bearer
// <dummy>` to each request and forwards the method, path, headers and body,
// streaming the response back. A Host or Origin naming the proxy itself is
// rewritten to name the server, as if the client had connected directly; any
// other value passes through untouched, so the DNS-rebinding scenario's
// foreign Host and Origin still reach the server's own check.
async function startAuthProxy(serverPort: number): Promise<Server> {
  let proxyAuthority = ''
  const serverAuthority = `127.0.0.1:${serverPort}`
  const retarget = (value: string | undefined): string | undefined =>
    value?.replace(proxyAuthority, serverAuthority)
  const proxy = createHttpServer((req, res) => {
    const headers = {
      ...req.headers,
      authorization: `Bearer ${CLIENT_TOKEN}`,
    }
    const host = retarget(req.headers.host)
    if (host !== undefined) {
      headers.host = host
    }
    const origin = retarget(req.headers.origin)
    if (origin !== undefined) {
      headers.origin = origin
    }
    const upstream = httpRequest(
      {
        host: '127.0.0.1',
        port: serverPort,
        method: req.method,
        path: req.url,
        headers,
      },
      upstreamRes => {
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers)
        upstreamRes.pipe(res)
      },
    )
    upstream.on('error', () => {
      if (!res.headersSent) {
        res.writeHead(502)
      }
      res.end()
    })
    req.pipe(upstream)
  })
  await new Promise<void>((resolve, reject) => {
    proxy.once('error', reject)
    proxy.listen(0, '127.0.0.1', () => {
      proxy.off('error', reject)
      const address = proxy.address()
      proxyAuthority = `127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`
      resolve()
    })
  })
  return proxy
}

async function runConformance(
  baseUrl: string,
  extraArgs: readonly string[],
): Promise<number> {
  const args = [
    CONFORMANCE_BIN,
    'server',
    '--url',
    baseUrl,
    '--spec-version',
    SPEC_VERSION,
    '--expected-failures',
    BASELINE_PATH,
    '-o',
    OUTPUT_DIR,
    ...extraArgs,
  ]
  const child = spawn(process.execPath, args, {
    cwd: REPO_ROOT,
    stdio: 'inherit',
  })
  return await new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', code => resolve(code ?? 1))
  })
}

export async function main(extraArgs: readonly string[]): Promise<number> {
  if (!existsSync(SERVER_BIN)) {
    logger.fail(`${SERVER_BIN} is missing. Run \`pnpm run build\` first.`)
    return 1
  }
  if (!existsSync(CONFORMANCE_BIN)) {
    logger.fail(
      '@modelcontextprotocol/conformance is not installed. Run `pnpm install`.',
    )
    return 1
  }
  rmSync(OUTPUT_DIR, { force: true, recursive: true })

  const port = await findFreePort()
  const baseUrl = `http://127.0.0.1:${port}/`
  const server = spawn(process.execPath, [SERVER_BIN], {
    cwd: REPO_ROOT,
    env: serverEnv(port),
    stdio: ['ignore', 'inherit', 'inherit'],
  })
  let proxy: Server | undefined
  try {
    await waitForHealthy(baseUrl, server)
    proxy = await startAuthProxy(port)
    const address = proxy.address()
    const proxyPort = typeof address === 'object' && address ? address.port : 0
    const proxyUrl = `http://127.0.0.1:${proxyPort}/`
    logger.log(
      `Running MCP conformance (spec ${SPEC_VERSION}) on ${proxyUrl} (adds a caller token, forwards to ${baseUrl})`,
    )
    return await runConformance(proxyUrl, extraArgs)
  } catch (error) {
    logger.fail(error instanceof Error ? error.message : String(error))
    return 1
  } finally {
    proxy?.closeAllConnections()
    proxy?.close()
    server.kill()
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  const extraArgs = process.argv.slice(2).filter(arg => arg !== '--')
  process.exitCode = await main(extraArgs)
}
