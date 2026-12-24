/**
 * Socket-gate — Claude Code PreToolUse hook (source for the bundled
 * socket-gate.cjs).
 *
 * Intercepts package install commands across npm, PyPI, Cargo, RubyGems, Go,
 * and NuGet, and checks every package the command installs, at the version it
 * pins, with the Socket MCP `depscore` tool. Denies the install when a
 * package's supply chain score is below 20 (known malware, typosquats,
 * high-risk supply chain signals).
 *
 * The check uses the saved `socket-mcp login` sign-in. When a package cannot
 * be checked (no sign-in, a rejected token, a network error, an unreadable
 * result) the install is denied, unless SOCKET_GATE_ON_FAILURE=allow.
 *
 * The hook never approves a command: a command it does not deny goes on to
 * Claude Code's normal permission check.
 *
 * This source imports @socketsecurity/lib-stable and the socket-mcp sign-in
 * code; rolldown inlines them into the bundled socket-gate.cjs so the
 * copied-out hook stays self-contained (a Claude Code hook has no
 * package.json and no node_modules — it can only run what is physically
 * present in the file).
 */

import { readFileSync } from 'node:fs'
import { argv } from 'node:process'
import { fileURLToPath } from 'node:url'

import { errorMessage } from '@socketsecurity/lib-stable/errors/message'
import { Logger } from '@socketsecurity/lib-stable/logger/logger'

import { envString } from '../../lib/env.mts'
import {
  getLocalOAuthResource,
  resolveLocalOAuthSession,
} from '../../lib/local-oauth.mts'
import { readInstallCommand } from './install-command.mts'
import type { InstallPackage } from './install-command.mts'

const SUPPLY_CHAIN_THRESHOLD = 20
const REQUEST_TIMEOUT_MS = 10_000
const MCP_PROTOCOL_VERSION = '2025-06-18'
const ON_FAILURE_ENV = 'SOCKET_GATE_ON_FAILURE'
let hookLogger: Logger | undefined

export interface HookInput {
  session_id: string
  tool_name: string
  tool_input: Record<string, unknown> | string
}

export interface GateCredentials {
  // The Socket MCP endpoint the access token was issued for.
  endpoint: string
  accessToken: string
}

export type GateCredentialsResolver = () => Promise<GateCredentials | undefined>

export type PackageCheck =
  | { decision: 'allow' }
  | { decision: 'deny'; reason: string }

function displayPackage(target: InstallPackage): string {
  return target.version ? `${target.name}@${target.version}` : target.name
}

// The JSON-RPC response to request `id`, read from a JSON body or from the
// `data:` lines of a server-sent event stream.
async function readRpcResponse(
  response: Response,
  id: number,
): Promise<Record<string, unknown>> {
  const body = await response.text()
  const contentType = response.headers.get('content-type') ?? ''
  const messages = contentType.includes('text/event-stream')
    ? body
        .split(/\r?\n\r?\n/)
        .map(event =>
          event
            .split(/\r?\n/)
            .filter(line => line.startsWith('data:'))
            .map(line => line.slice(5).trimStart())
            .join('\n'),
        )
        .filter(Boolean)
    : [body]
  for (const message of messages) {
    let parsed: unknown
    try {
      parsed = JSON.parse(message)
    } catch {
      continue
    }
    if (
      parsed !== null &&
      typeof parsed === 'object' &&
      Reflect.get(parsed, 'id') === id
    ) {
      return Object.fromEntries(Object.entries(parsed))
    }
  }
  throw new Error('Socket MCP sent no readable depscore response')
}

function resultText(result: object): string {
  const content: unknown = Reflect.get(result, 'content')
  if (!Array.isArray(content)) {
    return ''
  }
  const texts: string[] = []
  for (const block of content) {
    const text: unknown =
      block !== null && typeof block === 'object'
        ? Reflect.get(block, 'text')
        : undefined
    if (typeof text === 'string') {
      texts.push(text)
    }
  }
  return texts.join('\n')
}

export async function checkPackage(
  target: InstallPackage,
  credentials: GateCredentials,
  fetchImpl: typeof fetch = fetch,
): Promise<PackageCheck> {
  const response = await fetchImpl(credentials.endpoint, {
    method: 'POST',
    redirect: 'error',
    headers: {
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${credentials.accessToken}`,
      'Content-Type': 'application/json',
      'MCP-Protocol-Version': MCP_PROTOCOL_VERSION,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'depscore',
        arguments: {
          packages: [
            {
              ecosystem: target.ecosystem,
              depname: target.name,
              version: target.version ?? 'unknown',
            },
          ],
        },
      },
    }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  })

  if (response.status === 401 || response.status === 403) {
    await response.body?.cancel()
    throw new Error(
      `Socket MCP rejected the saved sign-in (HTTP ${response.status}). Run \`socket-mcp login\` again`,
    )
  }
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error(`Socket MCP depscore returned HTTP ${response.status}`)
  }

  const payload = await readRpcResponse(response, 1)
  const result: unknown = payload['result']
  if (result === null || typeof result !== 'object') {
    throw new Error('Socket MCP returned no depscore result')
  }
  const text = resultText(result)
  if (Reflect.get(result, 'isError') === true) {
    throw new Error(
      `Socket could not score ${displayPackage(target)}: ${text.split('\n')[0] || 'tool error'}`,
    )
  }

  const score = parseSupplyChainScore(text)
  if (score === undefined) {
    throw new Error(
      `Socket returned no supply chain score for ${displayPackage(target)}`,
    )
  }

  if (score < SUPPLY_CHAIN_THRESHOLD) {
    return {
      decision: 'deny',
      reason: `Socket blocked "${displayPackage(target)}" (${target.ecosystem}): supply chain score is ${score} (threshold ${SUPPLY_CHAIN_THRESHOLD}).\n\nReview: https://socket.dev/${target.ecosystem}/package/${target.name}`,
    }
  }
  return { decision: 'allow' }
}

export function getHookLogger(): Logger {
  hookLogger ??= new Logger({ stdout: process.stdout, stderr: process.stderr })
  return hookLogger
}

export function getGateFailureMode(): 'allow' | 'deny' {
  return envString(ON_FAILURE_ENV)?.toLowerCase() === 'allow' ? 'allow' : 'deny'
}

export function outputDeny(reason: string): void {
  const payload = JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
  })
  getHookLogger().stdout.write(payload)
}

// An empty stdout leaves the decision to Claude Code's permission settings.
export function outputNoDecision(): void {}

export function outputWarning(message: string): void {
  getHookLogger().stdout.write(JSON.stringify({ systemMessage: message }))
}

// The lowest supply chain score in a depscore result. A package with several
// artifacts has one score line for each.
export function parseSupplyChainScore(text: string): number | undefined {
  let lowest: number | undefined
  for (const match of text.matchAll(/\bsupplyChain:\s*([^,\s]*)/gi)) {
    const raw = match[1]!
    if (!/^\d+(?:\.\d+)?$/u.test(raw)) {
      return undefined
    }
    const score = Number(raw)
    if (score > 100) {
      return undefined
    }
    lowest = Math.min(lowest ?? score, score)
  }
  return lowest
}

// Read the hook event JSON off a file descriptor. An unreadable descriptor
// reads as an empty event.
export function readHookEvent(fd: number): string {
  try {
    return readFileSync(fd, 'utf-8')
  } catch {
    return ''
  }
}

export function reportCheckFailure(packages: string, cause: string): void {
  const logger = getHookLogger()
  if (getGateFailureMode() === 'allow') {
    const message = `socket-gate could not check ${packages}: ${cause}. Not blocked because ${ON_FAILURE_ENV}=allow.`
    logger.error(message)
    outputWarning(message)
    return
  }
  logger.error(`socket-gate could not check ${packages}: ${cause}`)
  outputDeny(
    `socket-gate could not check ${packages} with Socket, so the install is blocked: ${cause}.\n\nTo let installs run when the check fails, set ${ON_FAILURE_ENV}=allow.`,
  )
}

export async function resolveSavedCredentials(): Promise<
  GateCredentials | undefined
> {
  const session = await resolveLocalOAuthSession()
  return session
    ? { endpoint: getLocalOAuthResource(), accessToken: session.accessToken }
    : undefined
}

// Run one hook event to completion. An event `main` cannot handle (valid
// JSON that is not an object, a stdout write error) gets no decision, so the
// command goes on to Claude Code's normal permission check.
export function runHook(
  fd: number,
  fetchImpl: typeof fetch,
  resolveCredentials: GateCredentialsResolver = resolveSavedCredentials,
): Promise<void> {
  return main(fd, fetchImpl, resolveCredentials).catch(() => {
    outputNoDecision()
  })
}

/**
 * Answer one hook event: read it off `fd`, decide, and write the decision to
 * stdout. `fd` is 0 in production — the descriptor is a parameter so a test
 * can hand over a file instead of the process stdin — `fetchImpl` is the
 * global `fetch`, and `resolveCredentials` reads the saved sign-in.
 */
export async function main(
  fd: number,
  fetchImpl: typeof fetch,
  resolveCredentials: GateCredentialsResolver = resolveSavedCredentials,
): Promise<void> {
  const raw = readHookEvent(fd)
  if (!raw.trim()) {
    outputNoDecision()
    return
  }

  let input: HookInput
  try {
    input = JSON.parse(raw)
  } catch {
    outputNoDecision()
    return
  }

  if (input.tool_name !== 'Bash') {
    outputNoDecision()
    return
  }

  const rawCommand =
    typeof input.tool_input === 'string'
      ? input.tool_input
      : input.tool_input?.['command']
  const command = typeof rawCommand === 'string' ? rawCommand : ''
  const { packages, unreadable } = readInstallCommand(command)
  const causes = new Set<string>()
  if (unreadable.length) {
    const cause =
      'the shell expands the package name, so it is not known before the install runs'
    if (!packages.length || getGateFailureMode() === 'deny') {
      reportCheckFailure(unreadable.join(', '), cause)
      return
    }
    // A failed check may be allowed. A known low score must still block.
    causes.add(cause)
  }
  if (!packages.length) {
    outputNoDecision()
    return
  }

  const names = packages.map(displayPackage).concat(unreadable).join(', ')
  let credentials: GateCredentials | undefined
  try {
    credentials = await resolveCredentials()
  } catch (e) {
    reportCheckFailure(names, errorMessage(e))
    return
  }
  if (!credentials) {
    reportCheckFailure(
      names,
      'no Socket MCP sign-in is saved. Run `socket-mcp login`',
    )
    return
  }

  const signedIn = credentials
  const results = await Promise.allSettled(
    packages.map(target => checkPackage(target, signedIn, fetchImpl)),
  )
  const denials: string[] = []
  const failed = [...unreadable]
  for (let i = 0, { length } = results; i < length; i += 1) {
    const result = results[i]!
    if (result.status === 'rejected') {
      failed.push(displayPackage(packages[i]!))
      causes.add(errorMessage(result.reason))
    } else if (result.value.decision === 'deny') {
      denials.push(result.value.reason)
    }
  }

  if (denials.length) {
    const unchecked = failed.length
      ? `\n\nAlso not checked: ${failed.join(', ')}.`
      : ''
    outputDeny(`${denials.join('\n\n')}${unchecked}`)
  } else if (failed.length) {
    reportCheckFailure(failed.join(', '), Array.from(causes).join('; '))
  } else {
    outputNoDecision()
  }
}

const isMainModule =
  argv[1] !== undefined && fileURLToPath(import.meta.url) === argv[1]

if (isMainModule) {
  // fd 0 is the hook event Claude Code pipes in on stdin.
  void runHook(0, fetch)
}
