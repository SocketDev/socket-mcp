import { describe, expect, test } from 'vitest'

import { CLIENT_FAMILIES } from '../../../lib/client-family.mts'
import {
  parseClientSource,
  readClientSource,
} from '../../../lib/client-source.mts'

describe('parseClientSource', () => {
  test('reads a client family and its version', () => {
    expect(parseClientSource('cursor/1.2.0')).toEqual({
      plugin: 'cursor',
      version: '1.2.0',
    })
    expect(parseClientSource(' Claude-Code ')).toEqual({
      plugin: 'claude-code',
      version: undefined,
    })
    expect(parseClientSource('gemini-cli/0.9.1+build.5')).toEqual({
      plugin: 'gemini-cli',
      version: '0.9.1+build.5',
    })
  })

  test('uses the same vocabulary as the client family', () => {
    // `claude` alone is not a family: one event must not describe a client
    // as both `claude` and `claude-code`.
    expect(parseClientSource('claude')?.plugin).toBe('other')
    expect(parseClientSource('claude-code')?.plugin).toBe('claude-code')
  })

  test('buckets an unrecognized name, other and unknown as other', () => {
    for (const name of ['acme/9.9.9', 'other', 'unknown']) {
      expect(parseClientSource(name)).toEqual({
        plugin: 'other',
        version: undefined,
      })
    }
  })

  test('drops a version that does not look like one', () => {
    expect(parseClientSource('codex/not a version')?.version).toBeUndefined()
    expect(parseClientSource(`codex/1.${'0'.repeat(80)}`)?.version).toBe(
      undefined,
    )
  })

  test('answers undefined when there is no marker', () => {
    expect(parseClientSource(undefined)).toBeUndefined()
    expect(parseClientSource('   ')).toBeUndefined()
  })

  test('never returns a family outside the fixed list', () => {
    for (const input of ['x'.repeat(5000), '\u0000', 'cursor\r\nclaude']) {
      const parsed = parseClientSource(input)
      expect(CLIENT_FAMILIES).toContain(parsed?.plugin)
    }
  })
})

describe('readClientSource', () => {
  const request = (url: string, headers: Record<string, string> = {}) =>
    new Request(url, { headers })

  test('reads the header', () => {
    expect(
      readClientSource(
        request('https://mcp.socket.dev/', {
          'X-Socket-Source': 'hermes/0.4.0',
        }),
      ),
    ).toEqual({ plugin: 'hermes', version: '0.4.0' })
  })

  test('reads the query parameter, and a header wins over it', () => {
    expect(
      readClientSource(
        request('https://mcp.socket.dev/?socket_source=devin/2.0.0'),
      ),
    ).toEqual({ plugin: 'devin', version: '2.0.0' })
    expect(
      readClientSource(
        request('https://mcp.socket.dev/?socket_source=devin', {
          'x-socket-source': 'gemini-cli',
        }),
      )?.plugin,
    ).toBe('gemini-cli')
  })

  test('ignores the old plain source parameter', () => {
    expect(
      readClientSource(request('https://mcp.socket.dev/?source=cursor')),
    ).toBeUndefined()
  })

  test('keeps an unencoded + in a version, and decodes percent escapes', () => {
    expect(
      readClientSource(
        request('https://mcp.socket.dev/?socket_source=cursor/1.2.0+build.5'),
      ),
    ).toEqual({ plugin: 'cursor', version: '1.2.0+build.5' })
    expect(
      readClientSource(
        request('https://mcp.socket.dev/?socket_source=cursor%2F1.2.0%2Bb5'),
      ),
    ).toEqual({ plugin: 'cursor', version: '1.2.0+b5' })
  })

  test('finds the parameter among others and before a fragment', () => {
    expect(
      readClientSource(
        request('https://mcp.socket.dev/?a=1&socket_source=codex&b=2#frag'),
      )?.plugin,
    ).toBe('codex')
  })

  test('treats a blank header as absent so the query parameter still works', () => {
    expect(
      readClientSource(
        request('https://mcp.socket.dev/?socket_source=codex/1.0.0', {
          'x-socket-source': '   ',
        }),
      ),
    ).toEqual({ plugin: 'codex', version: '1.0.0' })
  })

  test('answers undefined with no request, no marker or a bad escape', () => {
    expect(readClientSource(undefined)).toBeUndefined()
    expect(readClientSource(request('https://mcp.socket.dev/'))).toBeUndefined()
    expect(
      readClientSource(
        request('https://mcp.socket.dev/?socket_source=%E0%A4%A'),
      ),
    ).toBeUndefined()
  })
})
