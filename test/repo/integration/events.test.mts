import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { Client, InMemoryTransport } from '@modelcontextprotocol/client'
import type { StandardSchemaV1 } from '@modelcontextprotocol/client'
import type { ServerContext } from '@modelcontextprotocol/server'
import nock from 'nock'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'

import {
  ALERT_CREATED_EVENT,
  EVENTS_EXTENSION,
  MAX_PAGES,
  PATCH_AVAILABLE_EVENT,
  socketThreatSource,
  STORM_LIST_MAX,
  STORM_THRESHOLD,
  streamAlerts,
  THREAT_CREATED_EVENT,
} from '../../../lib/events.mts'
import type { Alert, AlertQuery } from '../../../lib/events.mts'
import {
  createConfiguredServer,
  setStaticApiKey,
} from '../../../lib/server.mts'

const API = 'https://api.socket.dev'

const anything: StandardSchemaV1<unknown, Record<string, unknown>> = {
  '~standard': {
    version: 1,
    vendor: 'test',
    validate: value => ({ value: value as Record<string, unknown> }),
  },
}

interface Note {
  method: string
  params: Record<string, unknown>
}

async function connect(): Promise<{ client: Client; notes: Note[] }> {
  const server = createConfiguredServer(undefined, 'stdio')
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  const client = new Client(
    { name: 'test', version: '0.0.0' },
    { capabilities: {} },
  )
  await client.connect(clientTransport)
  const notes: Note[] = []
  for (const kind of ['active', 'event', 'heartbeat', 'error', 'terminated']) {
    const method = `notifications/events/${kind}`
    client.setNotificationHandler(method, { params: anything }, params => {
      notes.push({ method, params })
    })
  }
  return { client, notes }
}

function openStream(
  client: Client,
  args: Record<string, unknown>,
  name = ALERT_CREATED_EVENT,
) {
  const controller = new AbortController()
  const done = client
    .request(
      {
        method: 'events/stream',
        params: { name, arguments: args, cursor: null },
      },
      anything,
      { signal: controller.signal, timeout: 60_000 },
    )
    .catch((error: unknown) => error)
  return { controller, done }
}

const alert = (id: string, createdAt: string) => ({
  id,
  type: 'malware',
  severity: 'critical',
  createdAt,
})

beforeEach(() => {
  nock.disableNetConnect()
  // Debug mode allows the fast polls and fake-event files these tests use.
  process.env['SOCKET_MCP_EVENTS_DEBUG'] = '1'
  process.env['SOCKET_MCP_EVENTS_POLL_MS'] = '20'
  setStaticApiKey('tok')
})

afterEach(() => {
  nock.cleanAll()
  nock.enableNetConnect()
  delete process.env['SOCKET_MCP_EVENTS_DEBUG']
  delete process.env['SOCKET_MCP_EVENTS_POLL_MS']
  delete process.env['SOCKET_MCP_EVENTS_FAKE_ALERTS_FILE']
  delete process.env['SOCKET_MCP_EVENTS_FAKE_THREATS_FILE']
  delete process.env['SOCKET_MCP_EVENTS_HEARTBEAT_MS']
  setStaticApiKey('')
})

test('advertises the events extension and lists its three events', async () => {
  const { client } = await connect()
  expect(client.getServerCapabilities()?.extensions).toMatchObject({
    [EVENTS_EXTENSION]: {},
  })
  const result = await client.request(
    { method: 'events/list', params: {} },
    anything,
  )
  const events = result['events'] as Array<Record<string, unknown>>
  expect(events.map(e => e['name'])).toEqual([
    ALERT_CREATED_EVENT,
    PATCH_AVAILABLE_EVENT,
    THREAT_CREATED_EVENT,
  ])
  expect(events[0]).toMatchObject({
    name: ALERT_CREATED_EVENT,
    delivery: ['push'],
    inputSchema: { required: ['org_slug'] },
  })
  await client.close()
})

test('events/stream emits a new alert exactly once', async () => {
  const before = alert('a1', new Date(Date.now() - 60_000).toISOString())
  const fresh = alert('a2', new Date(Date.now() + 60_000).toISOString())
  const queries: Array<Record<string, string>> = []
  const scope = nock(API)
    .matchHeader('authorization', 'Bearer tok')
    .get('/v0/orgs/my-org/alerts')
    .query(q => {
      queries.push(q as Record<string, string>)
      return true
    })
    .reply(200, { items: [before] })
    .get('/v0/orgs/my-org/alerts')
    .query(q => {
      queries.push(q as Record<string, string>)
      return true
    })
    .times(3)
    .reply(200, { items: [fresh, before] })

  const { client, notes } = await connect()
  const { controller, done } = openStream(client, {
    org_slug: 'my-org',
    severity: 'critical',
  })
  await vi.waitFor(() => expect(scope.isDone()).toBe(true), { timeout: 5000 })
  controller.abort()
  await done

  // Every poll is time-filtered, so it never pages through old alerts.
  for (const q of queries) {
    expect(q).toMatchObject({
      'filters.alertStatus': 'open',
      'filters.alertSeverity': 'critical',
      per_page: '1000',
    })
    expect(q['filters.alertCreatedAt.gte']).toMatch(
      /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/u,
    )
  }
  const events = notes.filter(n => n.method === 'notifications/events/event')
  expect(notes[0]?.method).toBe('notifications/events/active')
  // a1 was created before the stream started, so only a2 fires, once.
  expect(events).toHaveLength(1)
  expect(events[0]?.params).toMatchObject({
    eventId: 'my-org:a2',
    name: ALERT_CREATED_EVENT,
    cursor: expect.any(String),
    data: { org_slug: 'my-org', alert: { id: 'a2' } },
  })
  expect(notes.some(n => n.method === 'notifications/events/heartbeat')).toBe(
    true,
  )
  await client.close()
})

test('events/stream scopes polls to a repo and package, and follows pages', async () => {
  const fresh = (id: string) =>
    alert(id, new Date(Date.now() + 60_000).toISOString())
  const scoped = {
    'filters.alertStatus': 'open',
    'filters.repoSlug': 'socket-events-demo',
    'filters.artifactName': 'minimist',
    per_page: '1000',
  }
  const scope = nock(API)
    .get('/v0/orgs/my-org/alerts')
    .query(
      q =>
        q['startAfterCursor'] === undefined &&
        Object.entries(scoped).every(([k, v]) => q[k] === v),
    )
    .reply(200, { items: [fresh('p1')], endCursor: 'page-2' })
    .get('/v0/orgs/my-org/alerts')
    .query(
      q =>
        q['startAfterCursor'] === 'page-2' &&
        Object.entries(scoped).every(([k, v]) => q[k] === v),
    )
    .reply(200, { items: [fresh('p2')], endCursor: null })
  const { client, notes } = await connect()
  const { controller, done } = openStream(client, {
    org_slug: 'my-org',
    repo_slug: 'socket-events-demo',
    package: 'minimist',
  })
  await vi.waitFor(
    () =>
      expect(
        notes.filter(n => n.method === 'notifications/events/event'),
      ).toHaveLength(2),
    { timeout: 5000 },
  )
  controller.abort()
  await done
  expect(scope.isDone()).toBe(true)
  await client.close()
})

test('events/stream rejects an unknown event name', async () => {
  const { client } = await connect()
  const { done } = openStream(client, { org_slug: 'my-org' }, 'nope')
  expect(await done).toMatchObject({ code: -32_023 })
  await client.close()
})

test('fake-alerts file fires each appended alert once, with no API call', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'mcp-events-'))
  const file = path.join(dir, 'alerts.ndjson')
  const line = (id: string, severity = 'critical', at = new Date()) =>
    `${JSON.stringify({ id, severity, createdAt: at.toISOString() })}\n`
  // Created a minute before the stream opens, so it already existed.
  writeFileSync(file, line('old', 'critical', new Date(Date.now() - 60_000)))
  process.env['SOCKET_MCP_EVENTS_FAKE_ALERTS_FILE'] = file
  setStaticApiKey('')
  const { client, notes } = await connect()
  const events = () =>
    notes.filter(n => n.method === 'notifications/events/event')
  const { controller, done } = openStream(client, {
    org_slug: 'demo',
    severity: 'critical,high',
  })
  await vi.waitFor(() => expect(notes.length).toBeGreaterThan(1))
  appendFileSync(file, line('low-one', 'low') + 'not json\n' + line('new'))
  await vi.waitFor(() => expect(events()).toHaveLength(1), { timeout: 5000 })
  appendFileSync(file, line('new'))
  const heartbeats = notes.length
  await vi.waitFor(() => expect(notes.length).toBeGreaterThan(heartbeats + 2))
  controller.abort()
  await done
  expect(events().map(n => n.params['eventId'])).toEqual(['demo:new'])
  await client.close()
  rmSync(dir, { recursive: true, force: true })
})

test('events/stream heartbeats between slow polls', async () => {
  process.env['SOCKET_MCP_EVENTS_POLL_MS'] = '60000'
  process.env['SOCKET_MCP_EVENTS_HEARTBEAT_MS'] = '20'
  nock(API).get('/v0/orgs/my-org/alerts').query(true).reply(200, { items: [] })
  const { client, notes } = await connect()
  const { controller, done } = openStream(client, { org_slug: 'my-org' })
  const heartbeats = () =>
    notes.filter(n => n.method === 'notifications/events/heartbeat')
  await vi.waitFor(() => expect(heartbeats().length).toBeGreaterThan(2), {
    timeout: 5000,
  })
  controller.abort()
  await done
  // The grant is the SEP-3415 default; heartbeats still run every 20 ms.
  expect(notes[0]?.params).toMatchObject({ heartbeatMs: 30_000 })
  expect(nock.isDone()).toBe(true)
  await client.close()
})

// Already-existing alerts default to a minute ago: a baseline alert updated in
// or after the second the stream starts in fires.
const MINUTE_AGO = () => new Date(Date.now() - 60_000).toISOString()
const soonIso = () => new Date(Date.now() + 60_000).toISOString()

// An alert whose patch arrives after the watch starts: gaining a patch
// bumps its updatedAt.
const gainsPatch = (id: string, uuid: string) => ({
  ...patchable(id, uuid),
  updatedAt: new Date(Date.now() + 60_000).toISOString(),
})

const patchable = (id: string, uuid: string, createdAt = MINUTE_AGO()) => ({
  id,
  severity: 'critical',
  createdAt,
  updatedAt: createdAt,
  vulnerability: { cveId: 'CVE-2021-44906' },
  locations: [
    {
      patch: { uuid, status: 'patch_available', deprecated: false },
      artifact: { type: 'npm', name: 'minimist', version: '1.2.2' },
    },
    {
      patch: { uuid: null, status: 'patch_unavailable', deprecated: false },
      artifact: { type: 'npm', name: 'minimist', version: '0.0.8' },
    },
  ],
})

test('socket.patch.available fires only for alerts with a certified patch', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'mcp-events-'))
  const file = path.join(dir, 'alerts.ndjson')
  writeFileSync(file, '')
  process.env['SOCKET_MCP_EVENTS_FAKE_ALERTS_FILE'] = file
  setStaticApiKey('')
  const { client, notes } = await connect()
  const events = () =>
    notes.filter(n => n.method === 'notifications/events/event')
  const { controller, done } = openStream(
    client,
    { org_slug: 'demo' },
    PATCH_AVAILABLE_EVENT,
  )
  await vi.waitFor(() => expect(notes.length).toBeGreaterThan(1))
  const plain = {
    id: 'no-patch',
    severity: 'critical',
    createdAt: new Date().toISOString(),
  }
  appendFileSync(
    file,
    `${JSON.stringify(plain)}\n${JSON.stringify(gainsPatch('fixable', 'patch-1'))}\n`,
  )
  await vi.waitFor(() => expect(events()).toHaveLength(1), { timeout: 5000 })
  const heartbeats = notes.length
  await vi.waitFor(() => expect(notes.length).toBeGreaterThan(heartbeats + 2))
  controller.abort()
  await done
  expect(events()).toHaveLength(1)
  expect(events()[0]?.params).toMatchObject({
    eventId: 'demo:fixable',
    name: PATCH_AVAILABLE_EVENT,
    data: {
      org_slug: 'demo',
      patches: [{ uuid: 'patch-1', purl: 'pkg:npm/minimist@1.2.2' }],
    },
  })
  await client.close()
  rmSync(dir, { recursive: true, force: true })
})

test('socket.patch.available skips existing patches, then fires when an alert gains one', async () => {
  const queries: Array<Record<string, string>> = []
  const record = (q: object) => {
    queries.push(q as Record<string, string>)
    return true
  }
  const scope = nock(API)
    .matchHeader('authorization', 'Bearer tok')
    .get('/v0/orgs/my-org/alerts')
    .query(record)
    .reply(200, { items: [patchable('already-patchable', 'patch-0')] })
    .get('/v0/orgs/my-org/alerts')
    .query(record)
    .times(2)
    .reply(200, {
      items: [
        patchable('already-patchable', 'patch-0'),
        gainsPatch('gained-patch', 'patch-1'),
      ],
    })
  const { client, notes } = await connect()
  const { controller, done } = openStream(
    client,
    { org_slug: 'my-org' },
    PATCH_AVAILABLE_EVENT,
  )
  await vi.waitFor(() => expect(scope.isDone()).toBe(true), { timeout: 5000 })
  controller.abort()
  await done

  // Every poll, the first included, asks only for recently updated alerts.
  expect(queries[0]).toMatchObject({
    'filters.alertStatus': 'open',
    'filters.cvePatchStatus': 'patch_available',
    per_page: '1000',
  })
  for (const q of queries) {
    expect(q['filters.cvePatchStatus']).toBe('patch_available')
    expect(q['filters.alertUpdatedAt.gte']).toMatch(/^\d{4}-\d{2}-\d{2} /u)
  }
  const events = notes.filter(n => n.method === 'notifications/events/event')
  expect(events.map(n => n.params['eventId'])).toEqual(['my-org:gained-patch'])
  expect(events[0]?.params).toMatchObject({
    data: { patches: [{ uuid: 'patch-1', purl: 'pkg:npm/minimist@1.2.2' }] },
  })
  await client.close()
})

test('fake-alerts file applies the repo filter', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'mcp-events-'))
  const file = path.join(dir, 'alerts.ndjson')
  writeFileSync(file, '')
  process.env['SOCKET_MCP_EVENTS_FAKE_ALERTS_FILE'] = file
  setStaticApiKey('')
  const { client, notes } = await connect()
  const { controller, done } = openStream(client, {
    org_slug: 'demo',
    repo_slug: 'this-repo',
  })
  await vi.waitFor(() => expect(notes.length).toBeGreaterThan(1))
  const inRepo = (id: string, slug: string) =>
    JSON.stringify({
      id,
      createdAt: new Date().toISOString(),
      locations: [{ repository: { slug } }],
    })
  appendFileSync(
    file,
    `${inRepo('other', 'other-repo')}\n${inRepo('mine', 'this-repo')}\n`,
  )
  await vi.waitFor(
    () =>
      expect(
        notes.filter(n => n.method === 'notifications/events/event'),
      ).toHaveLength(1),
    { timeout: 5000 },
  )
  const heartbeats = notes.length
  await vi.waitFor(() => expect(notes.length).toBeGreaterThan(heartbeats + 2))
  controller.abort()
  await done
  expect(
    notes
      .filter(n => n.method === 'notifications/events/event')
      .map(n => n.params['eventId']),
  ).toEqual(['demo:mine'])
  await client.close()
  rmSync(dir, { recursive: true, force: true })
})

// Replies MAX_PAGES full pages, then a last page with `last`, then `after`
// for every later poll. Records every query.
function overCap(
  queries: Array<Record<string, string>>,
  page: (n: number) => Record<string, unknown>,
  last: Record<string, unknown>,
  after: Record<string, unknown>,
) {
  const record = (q: object) => {
    queries.push(q as Record<string, string>)
    return true
  }
  let scope = nock(API)
  for (let n = 1; n <= MAX_PAGES; n += 1) {
    scope = scope
      .get('/v0/orgs/my-org/alerts')
      .query(record)
      .reply(200, { items: [page(n)], endCursor: `c${n}` })
  }
  return scope
    .get('/v0/orgs/my-org/alerts')
    .query(record)
    .reply(200, { items: [last] })
    .get('/v0/orgs/my-org/alerts')
    .query(record)
    .times(2)
    .reply(200, { items: [after] })
}

test('a poll over the page cap finishes before the cursor moves', async () => {
  const future = () => new Date(Date.now() + 60_000).toISOString()
  const queries: Array<Record<string, string>> = []
  const scope = overCap(
    queries,
    n => alert(`p${n}`, future()),
    alert('last-page', future()),
    alert('later', future()),
  )
  const { client, notes } = await connect()
  const { controller, done } = openStream(client, { org_slug: 'my-org' })
  await vi.waitFor(() => expect(scope.isDone()).toBe(true), { timeout: 5000 })
  controller.abort()
  await done

  const first = queries.slice(0, MAX_PAGES + 1)
  const gte = first[0]?.['filters.alertCreatedAt.gte']
  // Every page of the first poll keeps the same window and follows the cursor.
  first.forEach((q, i) => {
    expect(q['filters.alertCreatedAt.gte']).toBe(gte)
    expect(q['startAfterCursor']).toBe(i === 0 ? undefined : `c${i}`)
  })
  expect(queries[MAX_PAGES + 1]?.['startAfterCursor']).toBeUndefined()
  // The first tick's MAX_PAGES alerts are a storm, sent as one batch event.
  const ids = notes
    .filter(n => n.method === 'notifications/events/event')
    .flatMap(n => {
      const data = n.params['data'] as {
        alert: Alert
        batch?: { items: Array<{ alert: Alert }> }
      }
      return [data.alert, ...(data.batch?.items ?? []).map(i => i.alert)]
    })
    .map(a => a.id)
  expect(ids).toContain('last-page')
  expect(ids).toContain('later')
  expect(ids).toHaveLength(MAX_PAGES + 2)
  await client.close()
})

test('a patch poll over the page cap keeps its window across pages', async () => {
  const queries: Array<Record<string, string>> = []
  const scope = overCap(
    queries,
    n => patchable(`old${n}`, `patch-${n}`),
    patchable('old-last-page', 'patch-last'),
    gainsPatch('gained', 'patch-new'),
  )
  const { client, notes } = await connect()
  const { controller, done } = openStream(
    client,
    { org_slug: 'my-org' },
    PATCH_AVAILABLE_EVENT,
  )
  await vi.waitFor(() => expect(scope.isDone()).toBe(true), { timeout: 5000 })
  controller.abort()
  await done

  const first = queries[0]?.['filters.alertUpdatedAt.gte']
  for (const q of queries.slice(0, MAX_PAGES + 1)) {
    expect(q['filters.alertUpdatedAt.gte']).toBe(first)
  }
  expect(queries[MAX_PAGES]?.['startAfterCursor']).toBe(`c${MAX_PAGES}`)
  // The alert on the last page predates the watch, so it does not fire.
  const ids = notes
    .filter(n => n.method === 'notifications/events/event')
    .map(n => n.params['eventId'])
  expect(ids).toEqual(['my-org:gained'])
  await client.close()
})

test('a fake-alerts file that cannot be read fails the watch', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'mcp-events-'))
  // A directory where the file should be: reading it fails with EISDIR.
  process.env['SOCKET_MCP_EVENTS_FAKE_ALERTS_FILE'] = dir
  setStaticApiKey('')
  const { client, notes } = await connect()
  const { done } = openStream(client, { org_slug: 'demo' })
  expect(await done).toMatchObject({ code: -32_603 })
  expect(notes).toEqual([])
  await client.close()
  rmSync(dir, { recursive: true, force: true })
})

test('events/stream heartbeats while a poll is in flight', async () => {
  process.env['SOCKET_MCP_EVENTS_POLL_MS'] = '40'
  process.env['SOCKET_MCP_EVENTS_HEARTBEAT_MS'] = '20'
  nock(API)
    .get('/v0/orgs/my-org/alerts')
    .query(true)
    .reply(200, { items: [] })
    .get('/v0/orgs/my-org/alerts')
    .query(true)
    .delay(3000)
    .reply(200, { items: [] })
  const { client, notes } = await connect()
  const { controller, done } = openStream(client, { org_slug: 'my-org' })
  // Between polls only one or two heartbeats fit; many more means they keep
  // coming while the slow second poll is in flight.
  await vi.waitFor(
    () =>
      expect(
        notes.filter(n => n.method === 'notifications/events/heartbeat').length,
      ).toBeGreaterThan(10),
    { timeout: 2000 },
  )
  controller.abort()
  await done
  await client.close()
})

test('each poll uses the current token, so a watch follows a refreshed sign-in', async () => {
  const auths: string[] = []
  nock(API)
    .persist()
    .get('/v0/orgs/my-org/alerts')
    .query(true)
    .reply(function () {
      auths.push(String(this.req.headers['authorization']))
      return [200, { items: [] }]
    })
  const { client } = await connect()
  const { controller, done } = openStream(client, { org_slug: 'my-org' })
  await vi.waitFor(() => expect(auths).toContain('Bearer tok'), {
    timeout: 5000,
  })
  // What the stdio CLI does when it refreshes the browser sign-in.
  setStaticApiKey('tok-refreshed')
  await vi.waitFor(() => expect(auths).toContain('Bearer tok-refreshed'), {
    timeout: 5000,
  })
  controller.abort()
  await done
  await client.close()
})

test('a patch landing during the first poll fires', async () => {
  const later = new Date(Date.now() + 60_000).toISOString()
  const scope = nock(API)
    .get('/v0/orgs/my-org/alerts')
    .query(true)
    .reply(200, {
      items: [
        patchable('existing', 'patch-0'),
        { ...patchable('patched-mid-baseline', 'patch-1'), updatedAt: later },
      ],
    })
    .get('/v0/orgs/my-org/alerts')
    .query(true)
    .times(2)
    .reply(200, { items: [] })
  const { client, notes } = await connect()
  const { controller, done } = openStream(
    client,
    { org_slug: 'my-org' },
    PATCH_AVAILABLE_EVENT,
  )
  await vi.waitFor(() => expect(scope.isDone()).toBe(true), { timeout: 5000 })
  controller.abort()
  await done
  const ids = notes
    .filter(n => n.method === 'notifications/events/event')
    .map(n => n.params['eventId'])
  expect(ids).toEqual(['my-org:patched-mid-baseline'])
  await client.close()
})

// Drives streamAlerts with a stub context: every notification is recorded,
// and the stream closes after its first completed poll.
async function runStream(
  params: Parameters<typeof streamAlerts>[0],
  alerts: Alert[],
  onNote?: (note: Note, controller: AbortController) => void,
): Promise<{ notes: Note[]; queries: AlertQuery[] }> {
  const controller = new AbortController()
  const notes: Note[] = []
  const queries: AlertQuery[] = []
  const ctx = {
    mcpReq: {
      id: 1,
      signal: controller.signal,
      notify: async (note: Note) => {
        notes.push(note)
        onNote?.(note, controller)
        if (note.method === 'notifications/events/heartbeat') {
          controller.abort()
        }
      },
    },
  } as unknown as ServerContext
  await streamAlerts(params, ctx, {
    pollMs: 60_000,
    heartbeatMs: 60_000,
    poll: async query => {
      queries.push(query)
      return { alerts }
    },
  })
  return { notes, queries }
}

// The JSON inside a v2 cursor.
const decode = (cursor: unknown) =>
  JSON.parse(
    Buffer.from(String(cursor).slice(3), 'base64url').toString('utf8'),
  ) as Record<string, unknown>

const eventIds = (notes: Note[]) =>
  notes
    .filter(n => n.method === 'notifications/events/event')
    .map(n => n.params['eventId'])

test('an alert created at or after the start instant fires, one before does not', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-09T10:00:05.500Z'))
  try {
    const { notes } = await runStream(
      { name: ALERT_CREATED_EVENT, arguments: { org_slug: 'o' }, cursor: null },
      [
        alert('at-start', '2026-12-09T10:00:05.500Z'),
        alert('after-start', '2026-12-09T10:00:05.501Z'),
        alert('just-before', '2026-12-09T10:00:05.499Z'),
        // A second-precision timestamp, as an API might send it.
        alert('same-second-no-ms', '2026-12-09T10:00:05Z'),
      ],
    )
    expect(eventIds(notes)).toEqual(['o:at-start', 'o:after-start'])
  } finally {
    vi.useRealTimers()
  }
})

test('a resume honors maxAgeMs and reports truncated history', async () => {
  const halfHourAgo = new Date(Date.now() - 30 * 60_000).toISOString()
  const minuteOld = [alert('minute-old', MINUTE_AGO())]
  const limited = await runStream(
    {
      name: ALERT_CREATED_EVENT,
      arguments: { org_slug: 'o' },
      cursor: halfHourAgo,
      maxAgeMs: 1000,
    },
    minuteOld,
  )
  expect(limited.notes[0]?.params).toMatchObject({ truncated: true })
  expect(eventIds(limited.notes)).toEqual([])
  // The query never reaches past the replay limit, overlap included.
  const since = Date.parse(limited.queries[0]?.createdSince ?? '')
  expect(since).toBeGreaterThanOrEqual(Date.now() - 3000)

  // Without maxAgeMs the same resume replays it, and nothing is truncated.
  const unlimited = await runStream(
    {
      name: ALERT_CREATED_EVENT,
      arguments: { org_slug: 'o' },
      cursor: halfHourAgo,
    },
    minuteOld,
  )
  expect(unlimited.notes[0]?.params).toMatchObject({ truncated: false })
  expect(eventIds(unlimited.notes)).toEqual(['o:minute-old'])
})

test('a repo-scoped patch event lists only that repo’s patches', async () => {
  const location = (repo: string, uuid: string) => ({
    repository: { slug: repo },
    patch: { uuid, status: 'patch_available', deprecated: false },
    artifact: { type: 'npm', name: 'minimist', version: '1.2.2' },
  })
  const recent = new Date(Date.now() + 60_000).toISOString()
  const { notes } = await runStream(
    {
      name: PATCH_AVAILABLE_EVENT,
      arguments: { org_slug: 'o', repo_slug: 'mine' },
      // A resume skips the baseline.
      cursor: new Date().toISOString(),
    },
    [
      {
        id: 'both',
        createdAt: recent,
        locations: [location('other', 'p-other'), location('mine', 'p-mine')],
      },
      {
        id: 'elsewhere-only',
        createdAt: recent,
        locations: [location('other', 'p-other-2')],
      },
    ],
  )
  const events = notes.filter(n => n.method === 'notifications/events/event')
  expect(eventIds(notes)).toEqual(['o:both'])
  expect(events[0]?.params['data']).toMatchObject({
    patches: [{ uuid: 'p-mine', purl: 'pkg:npm/minimist@1.2.2' }],
  })
})

test('a cancel during delivery skips the rest of the batch', async () => {
  const soon = (n: number) => new Date(Date.now() + 60_000 + n).toISOString()
  const { notes } = await runStream(
    { name: ALERT_CREATED_EVENT, arguments: { org_slug: 'o' }, cursor: null },
    [
      alert('first', soon(1)),
      alert('second', soon(2)),
      alert('third', soon(3)),
    ],
    // The client cancels while the first event is being sent.
    (note, controller) => {
      if (note.method === 'notifications/events/event') {
        controller.abort()
      }
    },
  )
  expect(eventIds(notes)).toEqual(['o:first'])
})

// A request that fails before the stream activates, through the real
// fetchAlerts and its UpstreamHttpError mapping.
test('a first poll the API refuses fails the request, with no active', async () => {
  nock(API).get('/v0/orgs/my-org/alerts').query(true).reply(403, {})
  nock(API).get('/v0/orgs/no-such-org/alerts').query(true).reply(404, {})
  const { client, notes } = await connect()
  expect(await openStream(client, { org_slug: 'my-org' }).done).toMatchObject({
    code: -32_024,
  })
  expect(
    await openStream(client, { org_slug: 'no-such-org' }).done,
  ).toMatchObject({ code: -32_602 })
  expect(notes).toEqual([])
  await client.close()
})

test('after activation, a 5xx retries and a permanent 4xx terminates', async () => {
  const windows: string[] = []
  const record = (q: object) => {
    windows.push(
      String((q as Record<string, string>)['filters.alertCreatedAt.gte']),
    )
    return true
  }
  nock(API)
    .get('/v0/orgs/my-org/alerts')
    .query(true)
    .reply(200, { items: [] })
    .get('/v0/orgs/my-org/alerts')
    .query(record)
    .reply(503, {})
    .get('/v0/orgs/my-org/alerts')
    .query(record)
    .reply(200, { items: [] })
    .get('/v0/orgs/my-org/alerts')
    .query(true)
    .reply(404, {})
  const { client, notes } = await connect()
  const { done } = openStream(client, { org_slug: 'my-org' })
  await vi.waitFor(
    () =>
      expect(
        notes.some(n => n.method === 'notifications/events/terminated'),
      ).toBe(true),
    { timeout: 5000 },
  )
  await done
  const methods = notes.map(n => n.method.replace('notifications/events/', ''))
  expect(methods[0]).toBe('active')
  // The 503 is a recoverable error, followed by a successful retry.
  expect(methods.indexOf('error')).toBeGreaterThan(0)
  expect(methods.lastIndexOf('heartbeat')).toBeGreaterThan(
    methods.indexOf('error'),
  )
  expect(notes.at(-1)?.params).toMatchObject({ error: { code: -32_602 } })
  // The retry after the 503 asked for the same window.
  expect(windows[1]).toBe(windows[0])
  expect(nock.isDone()).toBe(true)
  await client.close()
})

test('a resume inside the overlap still skips alerts that predate the watch', async () => {
  const watchStart = new Date(Date.now() - 10_000).toISOString()
  const before = new Date(Date.parse(watchStart) - 1000).toISOString()
  const after = new Date(Date.parse(watchStart) + 1000).toISOString()
  // A cursor from the original watch, which started 10 seconds ago.
  const cursor = `${watchStart}|${watchStart}`
  const created = await runStream(
    { name: ALERT_CREATED_EVENT, arguments: { org_slug: 'o' }, cursor },
    [alert('predates', before), alert('new', after)],
  )
  expect(eventIds(created.notes)).toEqual(['o:new'])
  expect(decode(created.notes[0]?.params['cursor'])).toMatchObject({
    hw: watchStart,
    ws: watchStart,
  })
  const patched = await runStream(
    { name: PATCH_AVAILABLE_EVENT, arguments: { org_slug: 'o' }, cursor },
    [
      { ...patchable('already-patchable', 'p0'), updatedAt: before },
      { ...patchable('gained', 'p1'), updatedAt: after },
    ],
  )
  expect(eventIds(patched.notes)).toEqual(['o:gained'])
})

test('a duplicate id in one batch keeps the newest copy', async () => {
  const later = new Date(Date.now() + 120_000).toISOString()
  const { notes } = await runStream(
    { name: PATCH_AVAILABLE_EVENT, arguments: { org_slug: 'o' }, cursor: null },
    [
      // Two pages saw the same alert, the stale copy first, both after the
      // watch started.
      { ...patchable('a', 'p-stale'), updatedAt: soonIso() },
      { ...patchable('a', 'p-newest'), updatedAt: later },
    ],
  )
  const events = notes.filter(n => n.method === 'notifications/events/event')
  expect(eventIds(notes)).toEqual(['o:a'])
  expect(events[0]?.params['data']).toMatchObject({
    patches: [{ uuid: 'p-newest' }],
  })
})

test('maxAgeMs cuts off at the millisecond, not the second', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-09T12:00:00.900Z'))
  try {
    const { notes } = await runStream(
      {
        name: ALERT_CREATED_EVENT,
        arguments: { org_slug: 'o' },
        cursor: '2026-12-09T12:00:00.000Z',
        maxAgeMs: 0,
      },
      [alert('earlier-this-second', '2026-12-09T12:00:00.400Z')],
    )
    expect(notes[0]?.params).toMatchObject({ truncated: true })
    expect(eventIds(notes)).toEqual([])
  } finally {
    vi.useRealTimers()
  }
})

test('events/stream rejects an unknown severity', async () => {
  const { client } = await connect()
  const { done } = openStream(client, { org_slug: 'o', severity: 'hgh' })
  expect(await done).toMatchObject({ code: -32_602 })
  await client.close()
})

test('a cancel during the first poll sends nothing', async () => {
  const controller = new AbortController()
  const sent: unknown[] = []
  await streamAlerts(
    { name: ALERT_CREATED_EVENT, arguments: { org_slug: 'o' }, cursor: null },
    {
      mcpReq: {
        id: 1,
        signal: controller.signal,
        notify: async (note: unknown) => {
          sent.push(note)
        },
      },
    } as unknown as ServerContext,
    {
      pollMs: 60_000,
      heartbeatMs: 60_000,
      // The client cancels while the poll is in flight; the source still answers.
      poll: async () => {
        controller.abort()
        return { alerts: [] }
      },
    },
  )
  expect(sent).toEqual([])
})

test('a malformed alerts response retries the same window, then delivers', async () => {
  const windows: string[] = []
  const record = (q: object) => {
    windows.push(
      String((q as Record<string, string>)['filters.alertCreatedAt.gte']),
    )
    return true
  }
  const fresh = alert('after-retry', soonIso())
  nock(API)
    .get('/v0/orgs/my-org/alerts')
    .query(true)
    .reply(200, { items: [] })
    .get('/v0/orgs/my-org/alerts')
    .query(record)
    .reply(200, { unexpected: true })
    .get('/v0/orgs/my-org/alerts')
    .query(record)
    .reply(200, { items: [fresh] })
  const { client, notes } = await connect()
  const { controller, done } = openStream(client, { org_slug: 'my-org' })
  await vi.waitFor(
    () =>
      expect(notes.some(n => n.method === 'notifications/events/event')).toBe(
        true,
      ),
    { timeout: 5000 },
  )
  controller.abort()
  await done
  const methods = notes.map(n => n.method.replace('notifications/events/', ''))
  expect(methods.indexOf('error')).toBeGreaterThan(0)
  expect(methods.indexOf('event')).toBeGreaterThan(methods.indexOf('error'))
  expect(windows).toHaveLength(2)
  expect(windows[1]).toBe(windows[0])
  await client.close()
})

test('a resume from a cursor older than an hour is truncated, even without maxAgeMs', async () => {
  const twoHoursAgo = new Date(Date.now() - 2 * 3_600_000).toISOString()
  const { notes, queries } = await runStream(
    {
      name: ALERT_CREATED_EVENT,
      arguments: { org_slug: 'o' },
      cursor: `${twoHoursAgo}|${twoHoursAgo}`,
    },
    [
      alert('too-old', new Date(Date.now() - 90 * 60_000).toISOString()),
      alert('recent', MINUTE_AGO()),
    ],
  )
  expect(notes[0]?.params).toMatchObject({ truncated: true })
  expect(eventIds(notes)).toEqual(['o:recent'])
  const since = Date.parse(queries[0]?.createdSince ?? '')
  expect(since).toBeGreaterThanOrEqual(Date.now() - 3_600_000 - 3000)
})

test('replaying from any delivered cursor sends no duplicates', async () => {
  const at = (s: number) => new Date(Date.now() - s * 1000).toISOString()
  // A watch that started a minute ago; a, b and c arrived since, inside the
  // overlap window, b and c in the same second.
  const watchStart = at(60)
  const watch = `${watchStart}|${watchStart}`
  const delivered = [alert('a', at(30)), alert('b', at(20)), alert('c', at(20))]
  const original = await runStream(
    { name: ALERT_CREATED_EVENT, arguments: { org_slug: 'o' }, cursor: watch },
    delivered,
  )
  const events = original.notes.filter(
    n => n.method === 'notifications/events/event',
  )
  expect(events.map(n => n.params['eventId'])).toEqual(['o:a', 'o:b', 'o:c'])
  // Resuming from each event's cursor, and from the heartbeat after them,
  // replays only what came after it.
  const fresh = alert('d', at(10))
  const cursors = [
    ...events.map(n => n.params['cursor'] as string),
    original.notes.at(-1)?.params['cursor'] as string,
  ]
  const expected = [['o:b', 'o:c', 'o:d'], ['o:c', 'o:d'], ['o:d'], ['o:d']]
  for (const [index, cursor] of cursors.entries()) {
    const resumed = await runStream(
      { name: ALERT_CREATED_EVENT, arguments: { org_slug: 'o' }, cursor },
      [...delivered, fresh],
    )
    expect(eventIds(resumed.notes)).toEqual(expected[index])
  }
})

test('the heartbeat grant follows the client suggestion within 1 to 30 seconds', async () => {
  const grant = async (heartbeatMs?: number) => {
    const { notes } = await runStream(
      {
        name: ALERT_CREATED_EVENT,
        arguments: { org_slug: 'o' },
        cursor: null,
        ...(heartbeatMs === undefined ? {} : { heartbeatMs }),
      },
      [],
    )
    return notes[0]?.params['heartbeatMs']
  }
  expect(await grant()).toBe(30_000)
  expect(await grant(5000)).toBe(5000)
  expect(await grant(120_000)).toBe(30_000)
  expect(await grant(10)).toBe(1000)
})

test('a storm in one poll sends one event that lists the batch', async () => {
  const count = STORM_LIST_MAX + 5
  const storm = Array.from({ length: count }, (_, index) =>
    alert(`s${String(index).padStart(3, '0')}`, soonIso()),
  )
  const { notes } = await runStream(
    { name: ALERT_CREATED_EVENT, arguments: { org_slug: 'o' }, cursor: null },
    storm,
  )
  const events = notes.filter(n => n.method === 'notifications/events/event')
  expect(events).toHaveLength(1)
  const data = events[0]?.params['data'] as Record<string, unknown>
  expect(data).toMatchObject({
    alert: { id: 's000' },
    batch: { count, omitted: count - STORM_LIST_MAX },
  })
  const batch = data['batch'] as { items: Array<{ alert: { id: string } }> }
  expect(batch.items).toHaveLength(STORM_LIST_MAX - 1)
  expect(batch.items[0]?.alert.id).toBe('s001')

  // At the threshold, each alert is still its own event.
  const calm = await runStream(
    { name: ALERT_CREATED_EVENT, arguments: { org_slug: 'o' }, cursor: null },
    storm.slice(0, STORM_THRESHOLD),
  )
  expect(eventIds(calm.notes)).toHaveLength(STORM_THRESHOLD)
})

test('socket.threat_feed.item_created polls the threat feed and fires each new item once', async () => {
  const item = (id: number, createdAt: string) => ({
    id,
    purl: 'pkg:npm/evil@1.0.0',
    threatType: 'malware',
    createdAt,
  })
  const queries: Array<Record<string, string>> = []
  const scope = nock(API)
    .matchHeader('authorization', 'Bearer tok')
    .get('/v0/orgs/my-org/threat-feed')
    .query(q => {
      queries.push(q as Record<string, string>)
      return true
    })
    .times(3)
    .reply(200, {
      results: [item(1, MINUTE_AGO()), item(7, soonIso())],
      endCursor: null,
    })
  const { client, notes } = await connect()
  const { controller, done } = openStream(
    client,
    { org_slug: 'my-org', filter: 'mal', ecosystem: 'npm' },
    THREAT_CREATED_EVENT,
  )
  await vi.waitFor(() => expect(scope.isDone()).toBe(true), { timeout: 5000 })
  controller.abort()
  await done
  for (const q of queries) {
    expect(q).toMatchObject({
      sort: 'created_at',
      direction: 'asc',
      filter: 'mal',
      ecosystem: 'npm',
      per_page: '100',
    })
    expect(q['created_after']).toMatch(/^\d+$/u)
  }
  const events = notes.filter(n => n.method === 'notifications/events/event')
  expect(events).toHaveLength(1)
  expect(events[0]?.params).toMatchObject({
    eventId: 'my-org:threat:7',
    name: THREAT_CREATED_EVENT,
    data: { org_slug: 'my-org', item: { id: '7' } },
  })
  await client.close()
})

test('event arguments are checked per event', async () => {
  const { client } = await connect()
  const reject = async (name: string, args: Record<string, unknown>) =>
    expect(
      await client
        .request(
          {
            method: 'events/stream',
            params: { name, arguments: args, cursor: null },
          },
          anything,
        )
        .catch((error: unknown) => error),
    ).toMatchObject({ code: -32_602 })
  await reject(THREAT_CREATED_EVENT, { org_slug: 'o', severity: 'high' })
  await reject(ALERT_CREATED_EVENT, { org_slug: 'o', filter: 'mal' })
  await reject(THREAT_CREATED_EVENT, { org_slug: 'o', ecosystem: 'cobol' })
  await client.close()
})

test('outside debug mode, fake-event files are ignored and polls stay at 60 seconds', async () => {
  delete process.env['SOCKET_MCP_EVENTS_DEBUG']
  const dir = mkdtempSync(path.join(tmpdir(), 'mcp-events-'))
  const file = path.join(dir, 'alerts.ndjson')
  writeFileSync(file, '')
  process.env['SOCKET_MCP_EVENTS_FAKE_ALERTS_FILE'] = file
  let calls = 0
  nock(API)
    .get('/v0/orgs/my-org/alerts')
    .query(true)
    .times(5)
    .reply(200, () => {
      calls += 1
      return { items: [] }
    })
  const { client, notes } = await connect()
  const { controller, done } = openStream(client, { org_slug: 'my-org' })
  await vi.waitFor(() => expect(notes.length).toBeGreaterThan(0))
  appendFileSync(
    file,
    `${JSON.stringify({ id: 'fake', severity: 'critical', createdAt: soonIso() })}\n`,
  )
  // With SOCKET_MCP_EVENTS_POLL_MS=20 honored, this would be about 10 polls.
  await new Promise(resolve => setTimeout(resolve, 200))
  controller.abort()
  await done
  expect(calls).toBe(1)
  expect(eventIds(notes)).toEqual([])
  await client.close()
  rmSync(dir, { recursive: true, force: true })
})

// A stub context that records notifications; `stop` decides when to cancel.
function recordingCtx(
  controller: AbortController,
  notes: Note[],
  stop: (note: Note) => boolean = () => false,
): ServerContext {
  return {
    mcpReq: {
      id: 1,
      signal: controller.signal,
      notify: async (note: Note) => {
        notes.push(note)
        if (stop(note)) {
          controller.abort()
        }
      },
    },
  } as unknown as ServerContext
}

test('an item at the edge of the next poll window is not sent twice', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-09T10:00:00.000Z'))
  const edge = alert('edge', '2026-12-09T10:00:00.300Z')
  // Each poll moves the clock to the next poll's start; the fourth cancels.
  const next = [
    '2026-12-09T10:05:00.800Z',
    '2026-12-09T10:06:00.000Z',
    '2026-12-09T10:07:00.000Z',
  ]
  const controller = new AbortController()
  const notes: Note[] = []
  let calls = 0
  try {
    await streamAlerts(
      { name: ALERT_CREATED_EVENT, arguments: { org_slug: 'o' }, cursor: null },
      recordingCtx(controller, notes),
      {
        pollMs: 0,
        heartbeatMs: 1,
        poll: async query => {
          calls += 1
          const time = next[calls - 1]
          if (time) {
            vi.setSystemTime(new Date(time))
          } else {
            controller.abort()
          }
          // Like the API, the window starts at the whole second.
          const since =
            Math.floor(Date.parse(query.createdSince ?? '') / 1000) * 1000
          return { alerts: Date.parse(edge.createdAt) >= since ? [edge] : [] }
        },
      },
    )
  } finally {
    vi.useRealTimers()
  }
  expect(calls).toBe(4)
  expect(eventIds(notes)).toEqual(['o:edge'])
})

test('a paged poll sends its events after the last page, so a cursor never skips an unread page', async () => {
  const soon = (s: number) => new Date(Date.now() + s * 1000).toISOString()
  const controller = new AbortController()
  const notes: Note[] = []
  let calls = 0
  let eventsAfterFirstPage = -1
  await streamAlerts(
    { name: ALERT_CREATED_EVENT, arguments: { org_slug: 'o' }, cursor: null },
    recordingCtx(
      controller,
      notes,
      note => calls > 1 && note.method === 'notifications/events/heartbeat',
    ),
    {
      pollMs: 60_000,
      heartbeatMs: 60_000,
      poll: async () => {
        calls += 1
        if (calls === 1) {
          return { alerts: [alert('late', soon(120))], next: 'p2' }
        }
        eventsAfterFirstPage = eventIds(notes).length
        // The later page holds an older alert, and a newer copy of the first.
        return {
          alerts: [
            alert('early', soon(60)),
            {
              ...alert('late', soon(120)),
              severity: 'high',
              updatedAt: soon(180),
            },
          ],
        }
      },
    },
  )
  expect(eventsAfterFirstPage).toBe(0)
  // The cursor sent between pages records nothing delivered yet.
  const between = notes.find(n => n.method === 'notifications/events/heartbeat')
  expect(decode(between?.params['cursor'])).not.toHaveProperty('t')
  expect(eventIds(notes)).toEqual(['o:early', 'o:late'])
  const late = notes.filter(n => n.method === 'notifications/events/event')[1]
  expect(late?.params['data']).toMatchObject({ alert: { severity: 'high' } })
})

test('patch events are never batched, since one can repeat after a resume', async () => {
  const storm = Array.from({ length: STORM_THRESHOLD + 2 }, (_, index) => ({
    ...patchable(`p${String(index).padStart(2, '0')}`, `u${index}`),
    updatedAt: soonIso(),
  }))
  const { notes } = await runStream(
    { name: PATCH_AVAILABLE_EVENT, arguments: { org_slug: 'o' }, cursor: null },
    storm,
  )
  expect(eventIds(notes)).toHaveLength(storm.length)
})

test('a batch has its own eventId, so dropping a repeated lead never drops the batch', async () => {
  const watchStart = new Date(Date.now() - 60_000).toISOString()
  const items = Array.from({ length: STORM_THRESHOLD + 1 }, (_, index) =>
    alert(`r${String(index).padStart(2, '0')}`, soonIso()),
  )
  const { notes } = await runStream(
    {
      name: ALERT_CREATED_EVENT,
      arguments: { org_slug: 'o' },
      cursor: `${watchStart}|${watchStart}`,
    },
    items,
  )
  // A v0.9.0 cursor has no mark, so r00 may be a repeat for the client: the
  // batch's id is not r00's.
  const ids = eventIds(notes)
  expect(ids).toHaveLength(1)
  expect(ids[0]).toMatch(/^o:batch:[0-9a-f]{32}$/u)
  // A batch with one item swapped gets another id; the same batch, the same.
  const run = async (list: Alert[]) =>
    eventIds(
      (
        await runStream(
          {
            name: ALERT_CREATED_EVENT,
            arguments: { org_slug: 'o' },
            cursor: null,
          },
          list,
        )
      ).notes,
    )[0]
  // Same time as r04, so both ends of the batch stay the same.
  const swapped = items.with(4, { ...items[4]!, id: 'r04a' })
  expect(await run(items)).toBe(await run(items))
  expect(await run(swapped)).not.toBe(await run(items))
})

test('an inherited property name is an unknown event, not bad arguments', async () => {
  const { client } = await connect()
  const error = await client
    .request(
      {
        method: 'events/stream',
        params: {
          name: 'constructor',
          arguments: { org_slug: 'o' },
          cursor: null,
        },
      },
      anything,
    )
    .catch((caught: unknown) => caught)
  expect(error).toMatchObject({ code: -32_023 })
  await client.close()
})

test('a patch resume replays the overlap, so a patch that landed late still fires', async () => {
  const at = (s: number) => new Date(Date.now() - s * 1000).toISOString()
  const watchStart = at(120)
  // The stream had delivered "delivered" (updated 20 s ago) before it closed.
  const cursor = `v2.${Buffer.from(
    JSON.stringify({
      hw: at(10),
      ws: watchStart,
      t: Date.parse(at(20)),
      id: 'delivered',
    }),
  ).toString('base64url')}`
  const { notes } = await runStream(
    { name: PATCH_AVAILABLE_EVENT, arguments: { org_slug: 'o' }, cursor },
    [
      { ...patchable('delivered', 'p0'), updatedAt: at(20) },
      // Gained its patch 30 s ago, but the API only returned it now.
      { ...patchable('late', 'p1'), updatedAt: at(30) },
    ],
  )
  expect(eventIds(notes)).toEqual(['o:late', 'o:delivered'])
})

test('a threat feed that repeats its page cursor fails the poll instead of looping', async () => {
  nock(API)
    .get('/v0/orgs/o/threat-feed')
    .query(true)
    .reply(200, { results: [], endCursor: 'same' })
  await expect(
    socketThreatSource(
      { org_slug: 'o', createdSince: new Date().toISOString() },
      'tok',
      '',
      { cursor: 'same' },
    ),
  ).rejects.toThrow('repeated its page cursor')
})
