import { describe, expect, test } from 'vitest'

import {
  CLIENT_SOURCE_PLUGINS,
  parseClientSource,
  readClientSource,
} from '../../../lib/client-source.mts'

describe('parseClientSource', () => {
  test('reads a plugin and its version', () => {
    expect(parseClientSource('cursor/1.2.0')).toEqual({
      plugin: 'cursor',
      version: '1.2.0',
    })
    expect(parseClientSource(' Claude ')).toEqual({
      plugin: 'claude',
      version: undefined,
    })
  })

  test('buckets an unrecognized plugin as other and drops its version', () => {
    expect(parseClientSource('acme/9.9.9')).toEqual({
      plugin: 'other',
      version: undefined,
    })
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

  test('never returns a plugin outside the fixed list', () => {
    for (const input of ['x'.repeat(5000), '\u0000', 'cursor\r\nclaude']) {
      const parsed = parseClientSource(input)
      expect(parsed && CLIENT_SOURCE_PLUGINS).toContain(parsed?.plugin)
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

  test('reads the query parameter, and the header wins over it', () => {
    expect(
      readClientSource(request('https://mcp.socket.dev/?source=devin/2.0.0')),
    ).toEqual({ plugin: 'devin', version: '2.0.0' })
    expect(
      readClientSource(
        request('https://mcp.socket.dev/?source=devin', {
          'x-socket-source': 'gemini',
        }),
      )?.plugin,
    ).toBe('gemini')
  })

  test('answers undefined with no request or no marker', () => {
    expect(readClientSource(undefined)).toBeUndefined()
    expect(readClientSource(request('https://mcp.socket.dev/'))).toBeUndefined()
  })
})
