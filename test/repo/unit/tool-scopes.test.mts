import { expect, test } from 'vitest'

import { buildToolSpecs } from '../../../lib/server.mts'
import {
  getRequiredToolScopes,
  getToolCallNames,
  scopeHint,
  TOOL_REQUIRED_SCOPES,
} from '../../../lib/tool-scopes.mts'
import { UpstreamHttpError } from '../../../lib/tool-outcome.mts'

const RESOURCE_SCOPES = [
  'packages:list',
  'alerts:list',
  'threat-feed:list',
  'repo:list',
  'full-scans:list',
  'diff-scans:list',
  'dependencies:list',
  'license-policy:read',
  'fixes:list',
]

function call(name: unknown) {
  return { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name } }
}

test('every registered tool declares its scopes', () => {
  // A new tool must say what it needs, or it would run with any valid token.
  expect([...TOOL_REQUIRED_SCOPES.keys()].sort()).toEqual(
    buildToolSpecs()
      .map(spec => spec.name)
      .sort(),
  )
})

test('every declared scope is one the resource fixture advertises', () => {
  for (const scopes of TOOL_REQUIRED_SCOPES.values()) {
    for (const scope of scopes) {
      expect(RESOURCE_SCOPES).toContain(scope)
    }
  }
})

test('the tool scope map matches the Socket API endpoints', () => {
  expect(Object.fromEntries(TOOL_REQUIRED_SCOPES)).toEqual({
    alerts: ['alerts:list'],
    dependency_search: ['dependencies:list'],
    depscore: ['packages:list'],
    diff_scan: ['diff-scans:list'],
    license_check: ['packages:list', 'license-policy:read'],
    fix_suggestions: ['fixes:list'],
    organizations: [],
    package_alerts: ['packages:list'],
    package_compare: ['packages:list'],
    package_file_contents: [],
    package_file_grep: [],
    package_files: ['packages:list'],
    scan_summary: ['repo:list', 'full-scans:list'],
    threat_feed: ['threat-feed:list'],
  })
})

test('getToolCallNames reads single and batched tools/call requests', () => {
  expect(getToolCallNames(call('alerts'))).toEqual(['alerts'])
  expect(
    getToolCallNames([
      call('alerts'),
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      call('threat_feed'),
    ]),
  ).toEqual(['alerts', 'threat_feed'])
})

test('getToolCallNames skips anything that is not a named tools/call', () => {
  expect(getToolCallNames(undefined)).toEqual([])
  expect(getToolCallNames(null)).toEqual([])
  expect(getToolCallNames('tools/call')).toEqual([])
  expect(getToolCallNames({ method: 'initialize' })).toEqual([])
  expect(getToolCallNames({ method: 'tools/call' })).toEqual([])
  expect(getToolCallNames({ method: 'tools/call', params: [] })).toEqual([])
  expect(getToolCallNames(call(42))).toEqual([])
  // Batches are one level deep in JSON-RPC; a nested array is not a request.
  expect(getToolCallNames([[call('alerts')]])).toEqual([])
})

test('getRequiredToolScopes unions a batch in the resource order', () => {
  expect(
    getRequiredToolScopes(
      [
        call('diff_scan'),
        call('scan_summary'),
        call('dependency_search'),
        call('fix_suggestions'),
        call('license_check'),
        call('threat_feed'),
        call('alerts'),
        call('depscore'),
        call('alerts'),
      ],
      RESOURCE_SCOPES,
    ),
  ).toEqual(RESOURCE_SCOPES)
  expect(getRequiredToolScopes(call('organizations'), RESOURCE_SCOPES)).toEqual(
    [],
  )
  expect(getRequiredToolScopes(call('unknown_tool'), RESOURCE_SCOPES)).toEqual(
    [],
  )
})

test('an events stream needs the alerts scope it polls with', () => {
  expect(
    getRequiredToolScopes(
      { jsonrpc: '2.0', id: 1, method: 'events/stream', params: {} },
      RESOURCE_SCOPES,
    ),
  ).toEqual(['alerts:list'])
})

test('a threat feed events stream needs the threat feed scope instead', () => {
  expect(
    getRequiredToolScopes(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'events/stream',
        params: { name: 'socket.threat_feed.item_created' },
      },
      RESOURCE_SCOPES,
    ),
  ).toEqual(['threat-feed:list'])
})

test('a package resource read needs packages:list, a skill read nothing', () => {
  const read = (uri: string) => ({
    jsonrpc: '2.0',
    id: 1,
    method: 'resources/read',
    params: { uri },
  })
  expect(
    getRequiredToolScopes(
      read('socket://package/npm/left-pad@1.3.0/files'),
      RESOURCE_SCOPES,
    ),
  ).toEqual(['packages:list'])
  expect(
    getRequiredToolScopes(
      read('skill://socket/watch-socket-alerts/SKILL.md'),
      RESOURCE_SCOPES,
    ),
  ).toEqual([])
})

test('getRequiredToolScopes enforces only advertised scopes', () => {
  expect(getRequiredToolScopes(call('alerts'), ['packages:list'])).toEqual([])
  expect(getRequiredToolScopes(call('depscore'), ['packages:list'])).toEqual([
    'packages:list',
  ])
  expect(getRequiredToolScopes(call('alerts'), [])).toEqual([])
  // Until a deployment advertises license-policy:read, license_check is held
  // only to packages:list, so existing tokens are not challenged for it.
  expect(
    getRequiredToolScopes(call('license_check'), [
      'packages:list',
      'alerts:list',
      'threat-feed:list',
    ]),
  ).toEqual(['packages:list'])
})

test('scan tools need nothing until the resource advertises their scopes', () => {
  // A deployment still advertising the original three scopes lets the scan
  // tools through; Socket then answers for the token itself.
  const original = ['packages:list', 'alerts:list', 'threat-feed:list']
  expect(getRequiredToolScopes(call('scan_summary'), original)).toEqual([])
  expect(getRequiredToolScopes(call('diff_scan'), original)).toEqual([])
  expect(getRequiredToolScopes(call('scan_summary'), RESOURCE_SCOPES)).toEqual([
    'repo:list',
    'full-scans:list',
  ])
})

test("scopeHint names a tool's scopes only for a Socket 403", () => {
  expect(scopeHint(new UpstreamHttpError(403, 'denied'), 'diff_scan')).toBe(
    ' This tool needs the `diff-scans:list` scope on your Socket token; use a token or sign-in that grants it.',
  )
  expect(scopeHint(new UpstreamHttpError(401, 'expired'), 'diff_scan')).toBe('')
  expect(scopeHint(new Error('boom'), 'diff_scan')).toBe('')
  expect(scopeHint(new UpstreamHttpError(403, 'denied'), 'organizations')).toBe(
    '',
  )
})
