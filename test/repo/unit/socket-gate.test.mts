import process from 'node:process'

import { afterEach, describe, expect, test, vi } from 'vitest'

import {
  checkPackage,
  getGateFailureMode,
  outputDeny,
  outputWarning,
  parseSupplyChainScore,
} from '../../../hooks/socket-gate/index.mts'
import type { GateCredentials } from '../../../hooks/socket-gate/index.mts'
import {
  readInstallCommand,
  splitShellCommands,
} from '../../../hooks/socket-gate/install-command.mts'
import type { InstallPackage } from '../../../hooks/socket-gate/install-command.mts'

const CREDENTIALS: GateCredentials = {
  endpoint: 'https://mcp.example.test/',
  accessToken: 'test-access-token',
}

const EXPRESS: InstallPackage = {
  ecosystem: 'npm',
  name: 'express',
  version: '4.18.2',
}

interface RecordedRequest {
  url: string
  headers: Headers
  redirect: string | undefined
  body: unknown
}

// A fetch that answers every request with `response()` and records what the
// hook sent.
function recordingFetch(
  response: () => Response,
  requests: RecordedRequest[] = [],
): typeof fetch {
  return async (input, init) => {
    requests.push({
      url: String(input),
      redirect: init?.redirect,
      headers: new Headers(init?.headers),
      body: JSON.parse(String(init?.body)),
    })
    return response()
  }
}

function depscoreResponse(text: string, isError = false): Response {
  return Response.json({
    jsonrpc: '2.0',
    id: 1,
    result: { content: [{ type: 'text', text }], isError },
  })
}

function packagesOf(command: string): InstallPackage[] {
  return readInstallCommand(command).packages
}

describe('splitShellCommands', () => {
  test('splits commands on shell operators and keeps quoted words whole', () => {
    expect(
      splitShellCommands(
        `cd app && npm i "left pad" 'it''s' a\\ b; echo done | cat`,
      ),
    ).toEqual([
      ['cd', 'app'],
      ['npm', 'i', 'left pad', 'its', 'a b'],
      ['echo', 'done'],
      ['cat'],
    ])
  })

  test('ignores shell comments and preserves quoted hash signs', () => {
    expect(
      splitShellCommands(
        '# npm install unused\nnpm i chalk # note\necho "#1" ref#2',
      ),
    ).toEqual([
      ['npm', 'i', 'chalk'],
      ['echo', '#1', 'ref#2'],
    ])
  })

  test('drops redirections and their targets', () => {
    expect(splitShellCommands('npm i chalk 2>&1 > out.log &> all.log')).toEqual(
      [['npm', 'i', 'chalk']],
    )
  })
})

describe('readInstallCommand', () => {
  test('reads every package of a multi-package install', () => {
    expect(packagesOf('npm install lodash browserlist@0.0.1')).toEqual([
      { ecosystem: 'npm', name: 'lodash', version: undefined },
      { ecosystem: 'npm', name: 'browserlist', version: '0.0.1' },
    ])
  })

  test.each(['NPM', 'NpM.CmD', '/bin/NPM.EXE'])(
    'recognizes %s without changing the package name',
    tool => {
      expect(packagesOf(`${tool} install MyPackage`)).toEqual([
        { ecosystem: 'npm', name: 'MyPackage', version: undefined },
      ])
    },
  )

  test.each(['+nightly', '+1.80.0'])(
    'checks installs with the %s Cargo toolchain',
    toolchain => {
      expect(
        packagesOf(`cargo ${toolchain} install ripgrep --version 14.1.0`),
      ).toEqual([{ ecosystem: 'cargo', name: 'ripgrep', version: '14.1.0' }])
    },
  )

  test('reads packages after flags', () => {
    expect(packagesOf('npm install --save-dev browserlist')).toEqual([
      { ecosystem: 'npm', name: 'browserlist', version: undefined },
    ])
    expect(packagesOf('npm --prefix app install -w web -D chalk')).toEqual([
      { ecosystem: 'npm', name: 'chalk', version: undefined },
    ])
  })

  test('keeps only exact npm versions and follows aliases', () => {
    expect(
      packagesOf(
        'pnpm add "@types/node@20.1.0" left-pad@^1.3.0 react@latest alias@npm:real-pkg@2.0.0',
      ),
    ).toEqual([
      { ecosystem: 'npm', name: '@types/node', version: '20.1.0' },
      { ecosystem: 'npm', name: 'left-pad', version: undefined },
      { ecosystem: 'npm', name: 'react', version: undefined },
      { ecosystem: 'npm', name: 'real-pkg', version: '2.0.0' },
    ])
  })

  test('skips paths, URLs, git sources and archives', () => {
    expect(
      packagesOf(
        'npm i ./local ../x /abs ~/y owner/repo github:owner/repo https://example.test/a.tgz git+ssh://git@example.test/r.git pkg.tgz',
      ),
    ).toEqual([])
  })

  test('returns words the shell expands as unreadable', () => {
    expect(readInstallCommand('npm install "$PKG" `name`')).toEqual({
      packages: [],
      unreadable: ['$PKG', '`name`'],
    })
  })

  test('reads every install in a compound command', () => {
    expect(
      packagesOf('cd app && sudo yarn add vue; FOO=1 bun add zod | tee log'),
    ).toEqual([
      { ecosystem: 'npm', name: 'vue', version: undefined },
      { ecosystem: 'npm', name: 'zod', version: undefined },
    ])
  })

  test('reads PyPI requirements', () => {
    expect(
      packagesOf(
        'python3 -m pip install -r req.txt -e . --index-url https://pypi.example.test "requests[socks]==2.31.0" flask>=2.0 pandas===2.0.0',
      ),
    ).toEqual([
      { ecosystem: 'pypi', name: 'requests', version: '2.31.0' },
      { ecosystem: 'pypi', name: 'flask', version: undefined },
      { ecosystem: 'pypi', name: 'pandas', version: '2.0.0' },
    ])
    expect(packagesOf('pip3 install "pandas===2.0.0"')).toEqual([
      { ecosystem: 'pypi', name: 'pandas', version: '2.0.0' },
    ])
    expect(
      packagesOf('uv pip install httpx && uv add --group dev pytest'),
    ).toEqual([
      { ecosystem: 'pypi', name: 'httpx', version: undefined },
      { ecosystem: 'pypi', name: 'pytest', version: undefined },
    ])
    expect(packagesOf('poetry add -G dev pydantic==2.7.1')).toEqual([
      { ecosystem: 'pypi', name: 'pydantic', version: '2.7.1' },
    ])
    expect(packagesOf('pipenv install django')).toEqual([
      { ecosystem: 'pypi', name: 'django', version: undefined },
    ])
  })

  test('reads Cargo, RubyGems, Go and NuGet installs with their versions', () => {
    expect(
      packagesOf(
        'cargo install ripgrep --version 14.1.0 && cargo add serde@1.0.200 tokio@1',
      ),
    ).toEqual([
      { ecosystem: 'cargo', name: 'ripgrep', version: '14.1.0' },
      { ecosystem: 'cargo', name: 'serde', version: '1.0.200' },
      { ecosystem: 'cargo', name: 'tokio', version: undefined },
    ])
    expect(
      packagesOf('gem install rails:7.0.0 && bundle add rspec -v 3.13.0'),
    ).toEqual([
      { ecosystem: 'gem', name: 'rails', version: '7.0.0' },
      { ecosystem: 'gem', name: 'rspec', version: '3.13.0' },
    ])
    expect(
      packagesOf(
        'go install golang.org/x/tools/cmd/goimports@v0.20.0 github.com/charmbracelet/gum@latest ./...',
      ),
    ).toEqual([
      {
        ecosystem: 'golang',
        name: 'golang.org/x/tools/cmd/goimports',
        version: 'v0.20.0',
      },
      {
        ecosystem: 'golang',
        name: 'github.com/charmbracelet/gum',
        version: undefined,
      },
    ])
    expect(
      packagesOf(
        'dotnet add App.csproj package Newtonsoft.Json --version 13.0.3 && nuget install Serilog -Version 3.1.1',
      ),
    ).toEqual([
      { ecosystem: 'nuget', name: 'Newtonsoft.Json', version: '13.0.3' },
      { ecosystem: 'nuget', name: 'Serilog', version: '3.1.1' },
    ])
  })

  test('reads nothing from commands that name no package', () => {
    for (const command of [
      'ls -la',
      'npm install',
      'npm ci',
      'npm run install',
      'pip install',
      'pip install -r requirements.txt',
      'cargo build',
      'bundle install',
      'go mod tidy',
      'npm install @1.2.3',
    ]) {
      expect(readInstallCommand(command)).toEqual({
        packages: [],
        unreadable: [],
      })
    }
  })

  test('checks a repeated package once', () => {
    expect(packagesOf('npm i chalk && npm i chalk')).toHaveLength(1)
  })
})

describe('parseSupplyChainScore', () => {
  test.each(['101', '99oops', '-3', '1.2.3', ''])(
    'rejects a malformed score %s even alongside a valid one',
    raw => {
      expect(
        parseSupplyChainScore(`supplyChain: 90, supplyChain: ${raw}`),
      ).toBeUndefined()
    },
  )

  test('parses the lowest supplyChain field', () => {
    expect(parseSupplyChainScore('supplyChain: 75')).toBe(75)
    expect(parseSupplyChainScore('supplyChain: 0')).toBe(0)
    expect(parseSupplyChainScore('supplyChain: 15.5')).toBe(15.5)
    expect(
      parseSupplyChainScore('a: supplyChain: 90\nb: supplyChain: 12'),
    ).toBe(12)
    expect(parseSupplyChainScore('no score here')).toBe(undefined)
  })
})

describe('checkPackage', () => {
  test('sends the saved token and the pinned version to the signed-in endpoint', async () => {
    const requests: RecordedRequest[] = []
    const result = await checkPackage(
      EXPRESS,
      CREDENTIALS,
      recordingFetch(
        () => depscoreResponse('pkg:npm/express@4.18.2: supplyChain: 97'),
        requests,
      ),
    )
    expect(result).toEqual({ decision: 'allow' })
    expect(requests).toHaveLength(1)
    expect(requests[0]!.url).toBe(CREDENTIALS.endpoint)
    expect(requests[0]!.redirect).toBe('error')
    expect(requests[0]!.headers.get('authorization')).toBe(
      'Bearer test-access-token',
    )
    expect(requests[0]!.body).toMatchObject({
      method: 'tools/call',
      params: {
        name: 'depscore',
        arguments: {
          packages: [
            { ecosystem: 'npm', depname: 'express', version: '4.18.2' },
          ],
        },
      },
    })
  })

  test('asks for the unknown version when none is pinned', async () => {
    const requests: RecordedRequest[] = []
    await checkPackage(
      { ecosystem: 'pypi', name: 'requests', version: undefined },
      CREDENTIALS,
      recordingFetch(() => depscoreResponse('supplyChain: 90'), requests),
    )
    expect(requests[0]!.body).toMatchObject({
      params: {
        arguments: {
          packages: [
            { ecosystem: 'pypi', depname: 'requests', version: 'unknown' },
          ],
        },
      },
    })
  })

  test('denies a low-scoring package and explains why', async () => {
    const result = await checkPackage(
      { ecosystem: 'npm', name: 'browserlist', version: '0.0.1' },
      CREDENTIALS,
      recordingFetch(() => depscoreResponse('supplyChain: 15')),
    )
    expect(result).toEqual({
      decision: 'deny',
      reason:
        'Socket blocked "browserlist@0.0.1" (npm): supply chain score is 15 (threshold 20).\n\nReview: https://socket.dev/npm/package/browserlist',
    })
  })

  test('reads a result sent as a server-sent event stream', async () => {
    const message = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      result: { content: [{ type: 'text', text: 'supplyChain: 3' }] },
    })
    const result = await checkPackage(
      EXPRESS,
      CREDENTIALS,
      recordingFetch(
        () =>
          new Response(`event: message\ndata: ${message}\n\n`, {
            headers: { 'content-type': 'text/event-stream' },
          }),
      ),
    )
    expect(result.decision).toBe('deny')
  })

  test.each([401, 403])('throws a sign-in error on HTTP %i', async status => {
    await expect(
      checkPackage(
        EXPRESS,
        CREDENTIALS,
        recordingFetch(() => new Response('', { status })),
      ),
    ).rejects.toThrow(`rejected the saved sign-in (HTTP ${status})`)
  })

  test('throws on any other failed response', async () => {
    await expect(
      checkPackage(
        EXPRESS,
        CREDENTIALS,
        recordingFetch(() => new Response('', { status: 503 })),
      ),
    ).rejects.toThrow('Socket MCP depscore returned HTTP 503')
  })

  test('throws when the tool reports an error', async () => {
    await expect(
      checkPackage(
        EXPRESS,
        CREDENTIALS,
        recordingFetch(() => depscoreResponse('No packages were found.', true)),
      ),
    ).rejects.toThrow(
      'Socket could not score express@4.18.2: No packages were found.',
    )
  })

  test('throws when the result carries no score', async () => {
    await expect(
      checkPackage(
        EXPRESS,
        CREDENTIALS,
        recordingFetch(() =>
          depscoreResponse('pkg:npm/express@4.18.2: No score found'),
        ),
      ),
    ).rejects.toThrow(
      'Socket returned no supply chain score for express@4.18.2',
    )
  })

  test('throws when the response is not a JSON-RPC answer', async () => {
    await expect(
      checkPackage(
        EXPRESS,
        CREDENTIALS,
        recordingFetch(() => new Response('<html></html>')),
      ),
    ).rejects.toThrow('Socket MCP sent no readable depscore response')
    await expect(
      checkPackage(
        EXPRESS,
        CREDENTIALS,
        recordingFetch(() => Response.json({ jsonrpc: '2.0', id: 1 })),
      ),
    ).rejects.toThrow('Socket MCP returned no depscore result')
  })
})

describe('getGateFailureMode', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  test('denies unless SOCKET_GATE_ON_FAILURE=allow', () => {
    vi.stubEnv('SOCKET_GATE_ON_FAILURE', '')
    expect(getGateFailureMode()).toBe('deny')
    vi.stubEnv('SOCKET_GATE_ON_FAILURE', 'open')
    expect(getGateFailureMode()).toBe('deny')
    vi.stubEnv('SOCKET_GATE_ON_FAILURE', 'ALLOW')
    expect(getGateFailureMode()).toBe('allow')
  })
})

describe('hook decision output', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  function captureStdout(): string[] {
    const written: string[] = []
    vi.spyOn(process.stdout, 'write').mockImplementation(chunk => {
      written.push(String(chunk))
      return true
    })
    return written
  }

  test('outputDeny carries the reason the harness shows the user', () => {
    const out = captureStdout()
    outputDeny('blocked because reasons')
    expect(JSON.parse(out[0]!)).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: 'blocked because reasons',
      },
    })
  })

  test('outputWarning shows a message without making a decision', () => {
    const out = captureStdout()
    outputWarning('not checked')
    expect(JSON.parse(out[0]!)).toEqual({ systemMessage: 'not checked' })
  })
})
