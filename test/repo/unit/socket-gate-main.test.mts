/**
 * @file The socket-gate hook's event-to-decision contract, driven in-process.
 *   `runHook` takes the descriptor to read the event from, the `fetch` the
 *   MCP round trip goes through, and the sign-in lookup, so a case hands over
 *   a scratch file and stubs instead of a pipe, the network and a saved
 *   sign-in. Nothing here leaves the process.
 */

import { closeSync, mkdtempSync, openSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'

import { safeDelete } from '@socketsecurity/lib-stable/fs/safe'
import { afterAll, afterEach, describe, expect, test, vi } from 'vitest'

import {
  main,
  readHookEvent,
  runHook,
} from '../../../hooks/socket-gate/index.mts'
import type {
  GateCredentials,
  GateCredentialsResolver,
} from '../../../hooks/socket-gate/index.mts'

const scratchDir = mkdtempSync(path.join(os.tmpdir(), 'socket-gate-'))

const CREDENTIALS: GateCredentials = {
  endpoint: 'https://mcp.example.test/',
  accessToken: 'test-access-token',
}

let nextFile = 0

afterAll(async () => {
  await safeDelete(scratchDir)
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

// A read-only descriptor onto a scratch file holding `contents`.
function eventFd(contents: string): number {
  nextFile += 1
  const file = path.join(scratchDir, `event-${nextFile}.json`)
  writeFileSync(file, contents)
  return openSync(file, 'r')
}

// A write-only descriptor — `readFileSync` on it fails, which is the
// "stdin is not readable" case.
function unreadableFd(): number {
  nextFile += 1
  return openSync(path.join(scratchDir, `unreadable-${nextFile}`), 'w')
}

function bashEvent(toolInput: unknown): string {
  return JSON.stringify({
    session_id: 's',
    tool_name: 'Bash',
    tool_input: toolInput,
  })
}

// Answers each depscore call with the score `scores` gives the package, or
// with `failure` when the package has none.
function scoreFetch(
  scores: Record<string, number>,
  failure: () => Response = () => new Response('', { status: 503 }),
): typeof fetch {
  return async (_input, init) => {
    const depname = /"depname":"([^"]+)"/.exec(String(init?.body))?.[1] ?? ''
    const score = scores[depname]
    if (score === undefined) {
      return failure()
    }
    return Response.json({
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [{ type: 'text', text: `${depname}: supplyChain: ${score}` }],
      },
    })
  }
}

function unusedFetch(): Promise<Response> {
  throw new Error('the hook must decide before any request')
}

function signedIn(): GateCredentialsResolver {
  return async () => CREDENTIALS
}

interface HookRun {
  output: Record<string, unknown> | undefined
  stderr: string
}

// Run one event to completion and read back what the hook wrote to each
// stream. stdout carries the decision (empty for no decision); stderr
// carries diagnostics.
async function drive(
  fd: number,
  fetchImpl: typeof fetch = unusedFetch,
  resolveCredentials: GateCredentialsResolver = signedIn(),
): Promise<HookRun> {
  const stdout = vi
    .spyOn(process.stdout, 'write')
    .mockImplementation(() => true)
  const stderr = vi
    .spyOn(process.stderr, 'write')
    .mockImplementation(() => true)
  try {
    await runHook(fd, fetchImpl, resolveCredentials)
  } finally {
    closeSync(fd)
  }
  const written = stdout.mock.calls.map(call => String(call[0])).join('')
  return {
    output: written ? JSON.parse(written) : undefined,
    stderr: stderr.mock.calls.map(call => String(call[0])).join(''),
  }
}

function denyReason(run: HookRun): string {
  const decision: unknown = run.output?.['hookSpecificOutput']
  expect(decision).toMatchObject({ permissionDecision: 'deny' })
  return String(Reflect.get(Object(decision), 'permissionDecisionReason'))
}

describe('readHookEvent', () => {
  test('reads the event off the descriptor', () => {
    const fd = eventFd('{"tool_name":"Bash"}')
    try {
      expect(readHookEvent(fd)).toBe('{"tool_name":"Bash"}')
    } finally {
      closeSync(fd)
    }
  })

  test('reads an unreadable descriptor as an empty event', () => {
    const fd = unreadableFd()
    try {
      expect(readHookEvent(fd)).toBe('')
    } finally {
      closeSync(fd)
    }
  })
})

describe('events the hook leaves to Claude Code', () => {
  test.each([
    ['an empty event', ''],
    ['an event that is not JSON', 'this is not json'],
    [
      'a tool that is not Bash',
      JSON.stringify({ session_id: 's', tool_name: 'Read', tool_input: {} }),
    ],
    ['a Bash event with no command', bashEvent({ description: 'none' })],
    ['a Bash event with no tool_input', JSON.stringify({ tool_name: 'Bash' })],
    ['a command that is not a string', bashEvent({ command: 42 })],
    ['a command that installs nothing', bashEvent({ command: 'git status' })],
    ['an install from a local path', bashEvent({ command: 'npm i ./pkg' })],
  ])('%s gets no decision', async (_label, event) => {
    const run = await drive(eventFd(event))
    expect(run.output).toBeUndefined()
  })

  test('an unreadable event descriptor gets no decision', async () => {
    const run = await drive(unreadableFd())
    expect(run.output).toBeUndefined()
  })

  test('an install that passes the check gets no decision', async () => {
    const run = await drive(
      eventFd(bashEvent({ command: 'pip install requests' })),
      scoreFetch({ requests: 91 }),
    )
    expect(run.output).toBeUndefined()
    expect(run.stderr).toBe('')
  })

  test('reads the string form of tool_input', async () => {
    const run = await drive(
      eventFd(bashEvent('npm install left-pad')),
      scoreFetch({ 'left-pad': 5 }),
    )
    expect(denyReason(run)).toContain('"left-pad"')
  })
})

describe('socket-gate denials', () => {
  test('denies a flag-first install of a low-scoring package', async () => {
    const run = await drive(
      eventFd(bashEvent({ command: 'npm install --save-dev browserlist' })),
      scoreFetch({ browserlist: 15 }),
    )
    expect(denyReason(run)).toBe(
      'Socket blocked "browserlist" (npm): supply chain score is 15 (threshold 20).\n\nReview: https://socket.dev/npm/package/browserlist',
    )
  })

  test('denies a multi-package install when a later package scores low', async () => {
    const run = await drive(
      eventFd(bashEvent({ command: 'npm install lodash browserlist@0.0.1' })),
      scoreFetch({ lodash: 97, browserlist: 15 }),
    )
    expect(denyReason(run)).toContain('"browserlist@0.0.1"')
  })

  test('denies a low score even when another package could not be checked', async () => {
    const run = await drive(
      eventFd(bashEvent({ command: 'npm install ghost browserlist' })),
      scoreFetch({ browserlist: 15 }),
    )
    const reason = denyReason(run)
    expect(reason).toContain('"browserlist"')
    expect(reason).toContain('Also not checked: ghost.')
  })
})

describe('when a package cannot be checked', () => {
  test('denies when no sign-in is saved', async () => {
    const run = await drive(
      eventFd(bashEvent({ command: 'cargo add serde' })),
      unusedFetch,
      async () => undefined,
    )
    expect(denyReason(run)).toContain(
      'could not check serde with Socket, so the install is blocked: no Socket MCP sign-in is saved. Run `socket-mcp login`.',
    )
    expect(run.stderr).toContain('socket-gate could not check serde')
  })

  test('denies when the saved sign-in cannot be read', async () => {
    const run = await drive(
      eventFd(bashEvent({ command: 'cargo add serde' })),
      unusedFetch,
      async () => {
        throw new Error('Saved session is corrupt.')
      },
    )
    expect(denyReason(run)).toContain('Saved session is corrupt.')
  })

  test('denies when the server rejects the token', async () => {
    const run = await drive(
      eventFd(bashEvent({ command: 'gem install rails' })),
      scoreFetch({}, () => new Response('', { status: 401 })),
    )
    expect(denyReason(run)).toContain(
      'Socket MCP rejected the saved sign-in (HTTP 401)',
    )
  })

  test('denies when the request fails', async () => {
    const run = await drive(
      eventFd(bashEvent({ command: 'go get github.com/pkg/errors' })),
      () => Promise.reject(new Error('stubbed transport failure')),
    )
    expect(denyReason(run)).toContain('stubbed transport failure')
  })

  test('denies when the shell expands a package name', async () => {
    const run = await drive(
      eventFd(bashEvent({ command: 'npm install $(echo browserlist)' })),
    )
    expect(denyReason(run)).toContain('the shell expands the package name')
  })

  test('still blocks a low score when another name is unknown and failures are allowed', async () => {
    vi.stubEnv('SOCKET_GATE_ON_FAILURE', 'allow')
    const run = await drive(
      eventFd(bashEvent({ command: 'npm install $PKG browserlist' })),
      scoreFetch({ browserlist: 15 }),
    )
    const reason = denyReason(run)
    expect(reason).toContain('"browserlist"')
    expect(reason).toContain('Also not checked: $PKG.')
  })

  test('warns only about the unknown name when the other package passes', async () => {
    vi.stubEnv('SOCKET_GATE_ON_FAILURE', 'allow')
    const run = await drive(
      eventFd(bashEvent({ command: 'npm install lodash $PKG' })),
      scoreFetch({ lodash: 97 }),
    )
    expect(run.output?.['systemMessage']).toContain(
      'could not check $PKG: the shell expands',
    )
    expect(run.output?.['systemMessage']).not.toContain('lodash')
  })

  test('warns without deciding when SOCKET_GATE_ON_FAILURE=allow', async () => {
    vi.stubEnv('SOCKET_GATE_ON_FAILURE', 'allow')
    const run = await drive(
      eventFd(bashEvent({ command: 'cargo add serde' })),
      unusedFetch,
      async () => undefined,
    )
    expect(run.output).toEqual({
      systemMessage:
        'socket-gate could not check serde: no Socket MCP sign-in is saved. Run `socket-mcp login`. Not blocked because SOCKET_GATE_ON_FAILURE=allow.',
    })
  })
})

describe('runHook on an event main cannot handle', () => {
  // `JSON.parse('null')` is valid JSON that is not an object, so reading
  // `tool_name` off it throws past every try/catch inside main.
  test('main rejects on a null event', async () => {
    const fd = eventFd('null')
    try {
      await expect(main(fd, unusedFetch, signedIn())).rejects.toThrow(TypeError)
    } finally {
      closeSync(fd)
    }
  })

  test('runHook turns that rejection into no decision', async () => {
    const run = await drive(eventFd('null'))
    expect(run.output).toBeUndefined()
  })
})
