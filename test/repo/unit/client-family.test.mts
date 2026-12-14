import { describe, expect, test } from 'vitest'

import {
  CLIENT_FAMILIES,
  parseClientFamily,
} from '../../../lib/client-family.mts'

describe('parseClientFamily', () => {
  test.each([
    ['claude-code', undefined, 'claude-code'],
    ['Claude Code', undefined, 'claude-code'],
    ['claude-ai', undefined, 'claude-ai'],
    ['Claude Desktop', undefined, 'claude-ai'],
    ['cursor-vscode', undefined, 'cursor'],
    ['codex-mcp-client', undefined, 'codex'],
    ['gemini-cli-mcp-client', undefined, 'gemini-cli'],
    ['hermes-agent', undefined, 'hermes'],
    ['devin', undefined, 'devin'],
    ['ChatGPT', undefined, 'chatgpt'],
    ['github-copilot-cli', undefined, 'copilot'],
    ['Visual Studio Code', undefined, 'vscode'],
    ['Code - OSS', undefined, 'vscode'],
    ['windsurf', undefined, 'windsurf'],
  ] as const)('maps the client name %s to %s', (name, agent, family) => {
    expect(parseClientFamily(name, agent)).toBe(family)
  })

  test('falls back to the user agent when the name is not recognized', () => {
    expect(parseClientFamily('my-client', 'claude-code/2.1.0 (cli)')).toBe(
      'claude-code',
    )
    expect(parseClientFamily(undefined, 'Cursor/1.2 Electron/30')).toBe(
      'cursor',
    )
  })

  test('prefers the client name over the user agent', () => {
    expect(parseClientFamily('codex', 'Cursor/1.2')).toBe('codex')
  })

  test('buckets unrecognized values as other and missing ones as unknown', () => {
    expect(parseClientFamily('acme-agent', 'acme/1.0')).toBe('other')
    expect(parseClientFamily('acme-agent')).toBe('other')
    expect(parseClientFamily(undefined, undefined)).toBe('unknown')
    expect(parseClientFamily('  ', '')).toBe('unknown')
  })

  test('never returns a value outside the fixed list', () => {
    for (const input of [
      'x'.repeat(10_000),
      '\u0000',
      'Cursor\r\nclaude-code',
    ]) {
      expect(CLIENT_FAMILIES).toContain(parseClientFamily(input, input))
    }
  })

  test('does not count Responses API traffic or claude bridges as a product', () => {
    expect(parseClientFamily('openai-mcp')).toBe('other')
    expect(parseClientFamily(undefined, 'openai-mcp/1.0.0')).toBe('other')
    expect(parseClientFamily('claude-bridge')).toBe('other')
    expect(parseClientFamily('claude-mcp-proxy')).toBe('other')
  })

  test('puts claude-code ahead of the broader claude names', () => {
    expect(parseClientFamily('claude-code-desktop-bridge')).toBe('claude-code')
  })
})
