/**
 * @file CLI startup decisions. `runSocketMcpCli` takes every environment read
 *   and every effect as a dependency, so each case builds the deps it needs
 *   and asserts the exit code plus which transport was handed off to. No
 *   process env is mutated and no transport is really started.
 */

import { describe, expect, test, vi } from 'vitest'

import {
  createSocketMcpCliDeps,
  HTTP_API_TOKEN_AUTH_MSG,
  INCOMPLETE_OAUTH_CONFIG_MSG,
  logStdioTransportError,
  MISSING_HOST_VALUE_MSG,
  parseHostFlag,
  reportSocketMcpStartupFailure,
  runSocketMcpCli,
} from '../../../lib/cli.mts'
import type { SocketMcpCliDeps } from '../../../lib/cli.mts'
import type { ErrorReportingConfig } from '../../../lib/error-reporting.mts'
import { logger } from '../../../lib/logger.mts'

// What startup did with the deps it was handed.
interface Recorded {
  errorReporting: ErrorReportingConfig[]
  httpHosts: Array<string | undefined>
  httpPorts: number[]
  prompted: number
  staticKeys: Array<{ key: string; shared: boolean | undefined }>
  stdioStarts: number
}

// Build a recording deps bag. Overrides replace individual fields so a case
// only states what it cares about.
function recordingDeps(overrides?: Partial<SocketMcpCliDeps> | undefined): {
  deps: SocketMcpCliDeps
  recorded: Recorded
} {
  const recorded: Recorded = {
    errorReporting: [],
    httpHosts: [],
    httpPorts: [],
    prompted: 0,
    staticKeys: [],
    stdioStarts: 0,
  }
  const base: SocketMcpCliDeps = {
    anyOAuthConfig: false,
    apiToken: 'static-token',
    argv: ['node', 'socket-mcp'],
    codeMode: false,
    envHttpMode: false,
    host: undefined,
    loadOAuthMetadata: () => Promise.resolve({}),
    port: 3000,
    promptForApiKey: () => {
      recorded.prompted += 1
      return Promise.resolve('prompted-token')
    },
    serveStdio: () => {
      recorded.stdioStarts += 1
      return { close: () => Promise.resolve() }
    },
    sentryDsn: undefined,
    sentryEnvironment: undefined,
    sentryTracesSampleRate: 0,
    setOauthEnabled: () => undefined,
    setStaticApiKey: (value, options) => {
      recorded.staticKeys.push({ key: value, shared: options?.shared })
    },
    startErrorReporting: config => {
      recorded.errorReporting.push(config)
      return Promise.resolve()
    },
    startHttpServer: (port, host) => {
      recorded.httpPorts.push(port)
      recorded.httpHosts.push(host)
    },
  }
  return { deps: { ...base, ...overrides }, recorded }
}

// Silence the logger for a case and hand back everything it was told.
function captureErrors(): { read: () => string; restore: () => void } {
  const spy = vi.spyOn(logger, 'error').mockImplementation(() => logger)
  return {
    read: () => spy.mock.calls.map(call => String(call[0])).join('\n'),
    restore: () => spy.mockRestore(),
  }
}

describe('createSocketMcpCliDeps', () => {
  test('snapshots the real environment and wires the real effects', () => {
    const deps = createSocketMcpCliDeps()
    expect(typeof deps.anyOAuthConfig).toBe('boolean')
    expect(['string', 'undefined']).toContain(typeof deps.apiToken)
    expect(typeof deps.envHttpMode).toBe('boolean')
    expect(deps.argv).toBe(process.argv)
    expect(deps.port).toBeGreaterThan(0)
    for (const name of [
      'loadOAuthMetadata',
      'promptForApiKey',
      'serveStdio',
      'setOauthEnabled',
      'setStaticApiKey',
      'startErrorReporting',
      'startHttpServer',
    ] as const) {
      expect(typeof deps[name]).toBe('function')
    }
  })
})

describe('error reporting', () => {
  test('stays off in HTTP mode when no DSN is set', async () => {
    const { deps, recorded } = recordingDeps({ envHttpMode: true })
    await expect(runSocketMcpCli(deps)).resolves.toBe(0)
    expect(recorded.httpPorts).toEqual([3000])
    expect(recorded.errorReporting).toEqual([])
  })

  test('starts before the HTTP server listens when a DSN is set', async () => {
    const order: string[] = []
    const { deps } = recordingDeps({
      envHttpMode: true,
      sentryDsn: 'https://public@sentry.invalid/1',
      sentryEnvironment: 'staging',
      startErrorReporting: config => {
        order.push(`reporting:${config.mode}:${config.environment}`)
        return Promise.resolve()
      },
      startHttpServer: () => {
        order.push('http')
      },
    })
    await expect(runSocketMcpCli(deps)).resolves.toBe(0)
    expect(order).toEqual(['reporting:http:staging', 'http'])
  })

  test('never starts in stdio mode, even with a DSN', async () => {
    const { deps, recorded } = recordingDeps({
      sentryDsn: 'https://public@sentry.invalid/1',
    })
    await expect(runSocketMcpCli(deps)).resolves.toBe(0)
    expect(recorded.stdioStarts).toBe(1)
    expect(recorded.errorReporting).toEqual([])
  })
})

describe('transport selection', () => {
  test('serves stdio by default', async () => {
    const { deps, recorded } = recordingDeps()
    await expect(runSocketMcpCli(deps)).resolves.toBe(0)
    expect(recorded.stdioStarts).toBe(1)
    expect(recorded.httpPorts).toEqual([])
    // The stdio static key is the local user's own token, so it stays usable
    // by every tool.
    expect(recorded.staticKeys).toEqual([
      { key: 'static-token', shared: false },
    ])
  })

  test('retries a failed local OAuth refresh', async () => {
    vi.useFakeTimers()
    let refreshCalls = 0
    const { deps, recorded } = recordingDeps({
      apiToken: undefined,
      resolveLocalOAuthSession: () =>
        Promise.resolve({ accessToken: 'oauth-token', expiresAt: Date.now() }),
      refreshLocalOAuthSession: () => {
        refreshCalls += 1
        return refreshCalls === 1
          ? Promise.reject(new Error('temporary network error'))
          : Promise.resolve({
              accessToken: 'refreshed-token',
              expiresAt: Date.now() + 60_000,
            })
      },
    })
    try {
      await expect(runSocketMcpCli(deps)).resolves.toBe(0)
      await vi.advanceTimersByTimeAsync(1_000)
      expect(refreshCalls).toBe(1)
      await vi.advanceTimersByTimeAsync(30_000)
      expect(refreshCalls).toBe(2)
      expect(recorded.staticKeys).toEqual([
        { key: 'oauth-token', shared: false },
        { key: 'refreshed-token', shared: false },
      ])
    } finally {
      vi.useRealTimers()
    }
  })

  test('serves HTTP when MCP_HTTP_MODE is set', async () => {
    const { deps, recorded } = recordingDeps({
      envHttpMode: true,
      port: 4242,
    })
    await expect(runSocketMcpCli(deps)).resolves.toBe(0)
    expect(recorded.httpPorts).toEqual([4242])
    expect(recorded.stdioStarts).toBe(0)
    // The HTTP static key belongs to the deploy operator, so per-tenant tools
    // must not fall back to it.
    expect(recorded.staticKeys).toEqual([{ key: 'static-token', shared: true }])
  })

  test('serves HTTP when --http is passed', async () => {
    const { deps, recorded } = recordingDeps({
      argv: ['node', 'socket-mcp', '--http'],
      port: 8080,
    })
    await expect(runSocketMcpCli(deps)).resolves.toBe(0)
    expect(recorded.httpPorts).toEqual([8080])
  })

  test('binds loopback when neither MCP_HOST nor --host is set', async () => {
    const { deps, recorded } = recordingDeps({ envHttpMode: true })
    await expect(runSocketMcpCli(deps)).resolves.toBe(0)
    expect(recorded.httpHosts).toEqual(['127.0.0.1'])
  })

  test('passes MCP_HOST through as the bind address', async () => {
    const { deps, recorded } = recordingDeps({
      envHttpMode: true,
      host: '0.0.0.0',
    })
    await expect(runSocketMcpCli(deps)).resolves.toBe(0)
    expect(recorded.httpHosts).toEqual(['0.0.0.0'])
  })

  test('--host overrides MCP_HOST', async () => {
    const { deps, recorded } = recordingDeps({
      argv: ['node', 'socket-mcp', '--http', '--host', '0.0.0.0'],
      host: '127.0.0.2',
    })
    await expect(runSocketMcpCli(deps)).resolves.toBe(0)
    expect(recorded.httpHosts).toEqual(['0.0.0.0'])
  })

  test('accepts --host=<address>', async () => {
    const { deps, recorded } = recordingDeps({
      argv: ['node', 'socket-mcp', '--http', '--host=::'],
    })
    await expect(runSocketMcpCli(deps)).resolves.toBe(0)
    expect(recorded.httpHosts).toEqual(['::'])
  })

  test('refuses --host without an address and exits 1', async () => {
    const { deps, recorded } = recordingDeps({
      argv: ['node', 'socket-mcp', '--http', '--host'],
    })
    const errors = captureErrors()
    try {
      await expect(runSocketMcpCli(deps)).resolves.toBe(1)
      expect(errors.read()).toContain(MISSING_HOST_VALUE_MSG)
      expect(recorded.httpHosts).toEqual([])
    } finally {
      errors.restore()
    }
  })

  test('reports the failure and exits 1 when the stdio transport throws', async () => {
    const { deps } = recordingDeps({
      serveStdio: () => {
        throw new Error('stdin is gone')
      },
    })
    const errors = captureErrors()
    try {
      await expect(runSocketMcpCli(deps)).resolves.toBe(1)
      expect(errors.read()).toContain(
        'Failed to start Socket MCP server: stdin is gone',
      )
    } finally {
      errors.restore()
    }
  })
})

describe('auth preconditions', () => {
  test('refuses HTTP mode with a partial OAuth configuration', async () => {
    const { deps, recorded } = recordingDeps({
      anyOAuthConfig: true,
      envHttpMode: true,
      setOauthEnabled: () => undefined,
    })
    const errors = captureErrors()
    try {
      await expect(runSocketMcpCli(deps)).resolves.toBe(1)
      expect(errors.read()).toContain(INCOMPLETE_OAUTH_CONFIG_MSG)
      expect(recorded.httpPorts).toEqual([])
      expect(recorded.staticKeys).toEqual([])
    } finally {
      errors.restore()
    }
  })

  test('refuses stdio mode when no token alias is set', async () => {
    const { deps, recorded } = recordingDeps({ apiToken: undefined })
    const errors = captureErrors()
    try {
      await expect(runSocketMcpCli(deps)).resolves.toBe(1)
      expect(errors.read()).toContain(
        'No local sign-in is available. Run `socket-mcp login`',
      )
      expect(recorded.stdioStarts).toBe(0)
    } finally {
      errors.restore()
    }
  })

  test('prompts for a token in HTTP mode when none is set', async () => {
    const { deps, recorded } = recordingDeps({
      apiToken: '',
      envHttpMode: true,
    })
    const errors = captureErrors()
    try {
      await expect(runSocketMcpCli(deps)).resolves.toBe(0)
      expect(recorded.prompted).toBe(1)
      expect(recorded.staticKeys).toEqual([
        { key: 'prompted-token', shared: true },
      ])
    } finally {
      errors.restore()
    }
  })

  test('skips the token prompt when OAuth is serving the auth', async () => {
    const { deps, recorded } = recordingDeps({
      anyOAuthConfig: true,
      apiToken: '',
      envHttpMode: true,
      setOauthEnabled: () => ({ issuer: 'https://issuer.example.test' }),
    })
    await expect(runSocketMcpCli(deps)).resolves.toBe(0)
    expect(recorded.prompted).toBe(0)
    expect(recorded.staticKeys).toEqual([{ key: '', shared: true }])
    expect(recorded.httpPorts).toEqual([3000])
  })

  test('tells the operator how clients authenticate when HTTP runs without OAuth', async () => {
    const info = vi.spyOn(logger, 'info').mockImplementation(() => logger)
    try {
      const { deps } = recordingDeps({ envHttpMode: true })
      await expect(runSocketMcpCli(deps)).resolves.toBe(0)
      expect(info).toHaveBeenCalledWith(HTTP_API_TOKEN_AUTH_MSG)
    } finally {
      info.mockRestore()
    }
    expect(HTTP_API_TOKEN_AUTH_MSG).toContain("'Authorization: Bearer <token>'")
    expect(HTTP_API_TOKEN_AUTH_MSG).toContain('401')
    expect(HTTP_API_TOKEN_AUTH_MSG).toContain('SOCKET_OAUTH_ISSUER')
  })

  test('skips the API-token auth message when OAuth is serving the auth', async () => {
    const info = vi.spyOn(logger, 'info').mockImplementation(() => logger)
    try {
      const { deps } = recordingDeps({
        anyOAuthConfig: true,
        envHttpMode: true,
        setOauthEnabled: () => ({ issuer: 'https://issuer.example.test' }),
      })
      await expect(runSocketMcpCli(deps)).resolves.toBe(0)
      expect(info).not.toHaveBeenCalledWith(HTTP_API_TOKEN_AUTH_MSG)
    } finally {
      info.mockRestore()
    }
  })

  test('exits 1 when OAuth metadata discovery fails', async () => {
    const { deps, recorded } = recordingDeps({
      anyOAuthConfig: true,
      envHttpMode: true,
      loadOAuthMetadata: () => Promise.reject(new Error('issuer unreachable')),
      setOauthEnabled: () => ({ issuer: 'https://issuer.example.test' }),
    })
    const errors = captureErrors()
    try {
      await expect(runSocketMcpCli(deps)).resolves.toBe(1)
      expect(errors.read()).toContain(
        'Failed to initialize OAuth metadata: issuer unreachable',
      )
      expect(recorded.httpPorts).toEqual([])
    } finally {
      errors.restore()
    }
  })
})

describe('logStdioTransportError', () => {
  test('reports a transport error through the logger', () => {
    const errors = captureErrors()
    try {
      logStdioTransportError(new Error('framing error'))
      expect(errors.read()).toBe('Socket MCP stdio error: framing error')
    } finally {
      errors.restore()
    }
  })
})

describe('reportSocketMcpStartupFailure', () => {
  test('reports the failure and marks the process as failed', () => {
    const errors = captureErrors()
    const priorExitCode = process.exitCode
    try {
      reportSocketMcpStartupFailure(new Error('deps blew up'))
      expect(errors.read()).toBe('Socket MCP startup failed: deps blew up')
      expect(process.exitCode).toBe(1)
    } finally {
      process.exitCode = priorExitCode
      errors.restore()
    }
  })
})

describe('parseHostFlag', () => {
  test('answers undefined when the flag is absent', () => {
    expect(parseHostFlag(['node', 'socket-mcp', '--http'])).toBeUndefined()
  })

  test('reads the separate and = forms', () => {
    expect(parseHostFlag(['--host', '0.0.0.0'])).toBe('0.0.0.0')
    expect(parseHostFlag(['--host=::1'])).toBe('::1')
  })

  test('answers null when the value is missing', () => {
    expect(parseHostFlag(['--host'])).toBeNull()
    expect(parseHostFlag(['--host='])).toBeNull()
    expect(parseHostFlag(['--host', '--http'])).toBeNull()
  })
})
