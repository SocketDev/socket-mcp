/**
 * @file The `tools/list` entry shape. `annotations` is optional on `ToolSpec`,
 *   so both the annotated and the un-annotated rendering are asserted here —
 *   every shipping tool sets annotations today, and the extension point has to
 *   keep working for one that does not.
 */

import { describe, expect, test } from 'vitest'

import { buildToolSpecs, toToolListEntry } from '../../../lib/server.mts'
import type { ToolSpec } from '../../../lib/tool-types.mts'

function bareSpec(overrides?: Partial<ToolSpec> | undefined): ToolSpec {
  return {
    name: 'example',
    title: 'Example Tool',
    description: 'An example.',
    inputSchema: { type: 'object' },
    handler: () => ({ content: [{ type: 'text', text: 'ok' }] }),
    ...overrides,
  }
}

describe('toToolListEntry', () => {
  test('publishes annotations when the spec declares them', () => {
    const entry = toToolListEntry(
      bareSpec({ annotations: { readOnlyHint: true } }),
    )
    expect(entry).toEqual({
      name: 'example',
      title: 'Example Tool',
      description: 'An example.',
      inputSchema: { type: 'object' },
      annotations: { readOnlyHint: true },
    })
  })

  test('omits the key entirely for a spec with no annotations', () => {
    const entry = toToolListEntry(bareSpec())
    expect(entry).toEqual({
      name: 'example',
      title: 'Example Tool',
      description: 'An example.',
      inputSchema: { type: 'object' },
    })
    expect('annotations' in entry).toBe(false)
  })
})

describe('the shipped tool set', () => {
  test('every tool declares its read-only, non-destructive, idempotent and world hints', () => {
    const entries = buildToolSpecs().map(toToolListEntry)
    const openWorldByName = Object.fromEntries(
      entries.map(entry => [entry.name, entry.annotations?.openWorldHint]),
    )
    expect(openWorldByName).toEqual({
      depscore: true,
      package_alerts: true,
      organizations: false,
      alerts: false,
      threat_feed: true,
      scan_summary: false,
      diff_scan: false,
      dependency_search: false,
      license_check: true,
      fix_suggestions: false,
      package_files: true,
      package_file_contents: true,
      package_file_grep: true,
      package_compare: true,
    })
    expect(entries.map(entry => entry.name)).toEqual([
      'depscore',
      'package_alerts',
      'organizations',
      'alerts',
      'threat_feed',
      'scan_summary',
      'diff_scan',
      'dependency_search',
      'license_check',
      'fix_suggestions',
      'package_files',
      'package_file_contents',
      'package_file_grep',
      'package_compare',
    ])
    for (let i = 0, { length } = entries; i < length; i += 1) {
      const entry = entries[i]!
      if (entry.name === 'fix_suggestions') {
        // Starting a computation creates server-side state and spends quota,
        // so it is not read-only, but it never changes the project.
        expect(entry.annotations).toEqual({
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        })
        continue
      }
      expect(entry.annotations).toEqual({
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: openWorldByName[entry.name],
      })
    }
  })
})
