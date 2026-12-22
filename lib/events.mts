/**
 * @file MCP Events (SEP-3415, `io.modelcontextprotocol/events`, Beta) for the
 *   local stdio and `--http` server. Three event types,
 *   `socket.alert.created`, `socket.patch.available` and
 *   `socket.threat_feed.item_created`, delivered by push only:
 *   `events/stream` polls the org alerts (or threat feed) API with the
 *   caller's own token, asking only for items created (or, for patches,
 *   updated) since the previous poll, and emits each item it has not emitted
 *   before.
 *   The TypeScript SDK has no events support yet
 *   (modelcontextprotocol/typescript-sdk#3209), so the two methods are plain
 *   custom request handlers. Swap them for the SDK's API once it lands.
 */
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'

import {
  ProtocolError,
  SUBSCRIPTION_ID_META_KEY,
} from '@modelcontextprotocol/server'
import type {
  Server,
  ServerContext,
  StandardSchemaV1,
} from '@modelcontextprotocol/server'
import { isPlainObject } from '@socketsecurity/lib-stable/objects/predicates'

import { fetchAlerts } from './alerts.mts'
import { envBool, envInt, envString } from './env.mts'
import { logger } from './logger.mts'
import {
  AUTH_REQUIRED_MSG,
  resolveAuthToken,
  SOCKET_API_BASE_URL,
} from './server.mts'
import { fetchThreatFeed } from './threat-feed.mts'
import { UpstreamHttpError } from './tool-outcome.mts'

export const EVENTS_EXTENSION = 'io.modelcontextprotocol/events'
export const ALERT_CREATED_EVENT = 'socket.alert.created'
export const PATCH_AVAILABLE_EVENT = 'socket.patch.available'
export const THREAT_CREATED_EVENT = 'socket.threat_feed.item_created'

// Spec error codes (SEP-3415).
const NOT_FOUND = -32_023
const FORBIDDEN = -32_024
// The SDK's HeaderMismatch code, which it answers for a missing or wrong
// `Mcp-Name` on the methods it knows (SEP-2243).
const HEADER_MISMATCH = -32_020
const INVALID_PARAMS = -32_602

const SEVERITIES = ['low', 'medium', 'high', 'critical']
// The threat feed API's `filter` and `ecosystem` values.
const THREAT_FILTERS = [
  'u',
  'c',
  'fp',
  'tp',
  'mal',
  'vuln',
  'anom',
  'joke',
  'spy',
  'typo',
  'obf',
  'dual',
]
const ECOSYSTEMS = [
  'github',
  'cargo',
  'composer',
  'chrome',
  'firefox-extension',
  'edge-extension',
  'golang',
  'huggingface',
  'maven',
  'npm',
  'nuget',
  'vscode',
  'vscode-extension',
  'pypi',
  'gem',
  'swift',
]

// Live polls never run more often than this, outside debug mode.
export const MIN_POLL_MS = 60_000
// The heartbeat grant on `active`: the client's suggestion, clamped to this
// range, or the SEP-3415 default of 30 seconds.
const MIN_HEARTBEAT_GRANT_MS = 1000
export const MAX_HEARTBEAT_GRANT_MS = 30_000
// A resume never replays more than this, whatever `maxAgeMs` asks for.
export const MAX_REPLAY_MS = 60 * 60 * 1000
// A poll that finds more new items than this sends them as one event, so a
// storm wakes the agent once. The event lists up to STORM_LIST_MAX of them.
export const STORM_THRESHOLD = 10
export const STORM_LIST_MAX = 50

// Each poll looks back this far past the previous one, so an alert that is
// indexed a little after its timestamp is still found. Re-found alerts are
// deduped by id within a stream, and by eventId in the client after a resume.
export const POLL_OVERLAP_MS = 5 * 60 * 1000
// The alerts API allows up to 5000 per page and the threat feed up to 100; a
// time-filtered poll rarely needs more than one page.
const PAGE_SIZE = 1000
const THREAT_PAGE_SIZE = 100
// Pages fetched per tick. A poll with more pages continues on the next tick
// from the page cursor, with the same time window, before the stream cursor
// moves, so heartbeats keep flowing and no page is skipped.
export const MAX_PAGES = 20
// Per-request timeout for the alerts API. A timeout is a recoverable error,
// and the next tick retries the same page and window.
const REQUEST_TIMEOUT_MS = 30_000

const ALERT_ARGS = ['org_slug', 'severity', 'repo_slug', 'package'] as const
const THREAT_ARGS = ['org_slug', 'filter', 'ecosystem'] as const

const ALERT_INPUT_SCHEMA = {
  type: 'object',
  properties: {
    org_slug: {
      type: 'string',
      description: 'Organization slug, e.g. "my-org"',
    },
    severity: {
      type: 'string',
      description:
        'Comma-separated severities to include: subset of low,medium,high,critical',
    },
    repo_slug: {
      type: 'string',
      description:
        'Comma-separated Socket repo slugs to watch, usually the repository name. Omit to watch every repo in the org',
    },
    package: {
      type: 'string',
      description: 'Only alerts for this package name, e.g. "minimist"',
    },
  },
  required: ['org_slug'],
  additionalProperties: false,
}

const THREAT_INPUT_SCHEMA = {
  type: 'object',
  properties: {
    org_slug: {
      type: 'string',
      description: 'Organization slug, e.g. "my-org"',
    },
    filter: {
      type: 'string',
      enum: THREAT_FILTERS,
      description:
        'Threat class, as the threat feed API names it. Defaults to `mal` (malware and possible malware)',
    },
    ecosystem: {
      type: 'string',
      enum: ECOSYSTEMS,
      description: 'Only threats in this ecosystem, e.g. "npm"',
    },
  },
  required: ['org_slug'],
  additionalProperties: false,
}

// Present only when one poll found more than STORM_THRESHOLD new items: the
// event then stands for all of them.
const BATCH_PROPERTY = {
  batch: {
    type: 'object',
    description: `Set when one poll found more than ${STORM_THRESHOLD} new items. The event's own item is the first; \`items\` lists the next ones (same shape as this event's data, without org_slug), up to ${STORM_LIST_MAX} in all`,
    properties: {
      count: {
        type: 'integer',
        description: 'How many items this event stands for',
      },
      items: { type: 'array', items: { type: 'object' } },
      omitted: {
        type: 'integer',
        description: 'Items counted but not listed',
      },
    },
    required: ['count', 'items', 'omitted'],
  },
}

const ALERT_PAYLOAD_PROPERTIES = {
  org_slug: { type: 'string' },
  alert: {
    type: 'object',
    description: 'The alert as returned by GET /v0/orgs/{org}/alerts',
  },
  ...BATCH_PROPERTY,
}

const ALERT_CREATED_DEFINITION = {
  name: ALERT_CREATED_EVENT,
  description:
    'A new Socket alert appeared in an organization you can access, optionally limited to some repos, a package, or severities. Polls the org alerts API with your own token and fires once per new alert.',
  delivery: ['push'],
  inputSchema: ALERT_INPUT_SCHEMA,
  payloadSchema: {
    type: 'object',
    properties: ALERT_PAYLOAD_PROPERTIES,
    required: ['org_slug', 'alert'],
  },
}

const PATCH_AVAILABLE_DEFINITION = {
  name: PATCH_AVAILABLE_EVENT,
  description:
    'A Socket Certified Patch became available for a CVE alert in an organization you can access: a new alert that has one, or an existing alert that just gained one. A certified patch backports the fix into the exact version in use, so nothing is upgraded. Apply one with `socket-patch get <uuid>` from the project root. Fires once per alert.',
  delivery: ['push'],
  inputSchema: ALERT_INPUT_SCHEMA,
  payloadSchema: {
    type: 'object',
    properties: {
      ...ALERT_PAYLOAD_PROPERTIES,
      patches: {
        type: 'array',
        description: 'The certified patches available for this alert',
        items: {
          type: 'object',
          properties: {
            uuid: {
              type: 'string',
              description: 'Patch id, for `socket-patch get <uuid>`',
            },
            purl: { type: 'string', description: 'The patched package' },
          },
          required: ['uuid'],
        },
      },
    },
    required: ['org_slug', 'alert', 'patches'],
  },
}

const THREAT_CREATED_DEFINITION = {
  name: THREAT_CREATED_EVENT,
  description:
    "A new item appeared in the Socket threat feed (malicious or suspicious packages found across public registries), optionally limited to a threat class or ecosystem. Polls the org threat feed API with your own token and fires once per new item. Needs the organization's Threat Feed add-on.",
  delivery: ['push'],
  inputSchema: THREAT_INPUT_SCHEMA,
  payloadSchema: {
    type: 'object',
    properties: {
      org_slug: { type: 'string' },
      item: {
        type: 'object',
        description: 'The threat as returned by GET /v0/orgs/{org}/threat-feed',
      },
      ...BATCH_PROPERTY,
    },
    required: ['org_slug', 'item'],
  },
}

const EVENT_DEFINITIONS = [
  ALERT_CREATED_DEFINITION,
  PATCH_AVAILABLE_DEFINITION,
  THREAT_CREATED_DEFINITION,
]

// The arguments each event accepts.
const EVENT_ARGS: Record<string, readonly string[]> = {
  [ALERT_CREATED_EVENT]: ALERT_ARGS,
  [PATCH_AVAILABLE_EVENT]: ALERT_ARGS,
  [THREAT_CREATED_EVENT]: THREAT_ARGS,
}

export interface EventArgs {
  org_slug: string
  severity?: string | undefined
  repo_slug?: string | undefined
  package?: string | undefined
  filter?: string | undefined
  ecosystem?: string | undefined
}

// What a source fetches: the event's arguments, whether only alerts with an
// available certified patch count, and an optional time window (ISO 8601).
export type AlertQuery = EventArgs & {
  patchOnly?: boolean | undefined
  createdSince?: string | undefined
  updatedSince?: string | undefined
}

interface StreamParams {
  name: string
  arguments: EventArgs
  cursor: string | null
  // How far back a resume may replay, in milliseconds (SEP-3415).
  maxAgeMs?: number | undefined
  // The client's suggested heartbeat interval (SEP-3415).
  heartbeatMs?: number | undefined
}

export type Alert = Record<string, unknown> & { id: string }

export interface AlertBatch {
  alerts: Alert[]
  // Page cursor to continue the same query from; absent on the last page.
  next?: string | undefined
}

export type AlertSource = (
  query: AlertQuery,
  token: string,
  userAgent: string,
  page?: { cursor?: string | undefined; signal?: AbortSignal | undefined },
) => Promise<AlertBatch>

export interface EventsOptions {
  // Poll interval for `events/stream`.
  pollMs?: number | undefined
  // Heartbeat interval, capped at the poll interval and at the grant.
  heartbeatMs?: number | undefined
  source?: AlertSource | undefined
  userAgent?: string | undefined
}

// Pass-through Standard Schema: the SDK only needs a validator object for a
// custom method, and these params are checked by hand below.
function passthrough<T>(
  parse: (value: unknown) => T,
): StandardSchemaV1<unknown, T> {
  return {
    '~standard': {
      version: 1,
      vendor: 'socket-mcp',
      validate(value) {
        try {
          return { value: parse(value) }
        } catch (error) {
          return { issues: [{ message: (error as Error).message }] }
        }
      },
    },
  }
}

// The highest (time, id) delivered so far, in epoch milliseconds.
interface Mark {
  t: number
  id: string
}

interface Cursor {
  // Start time of the last completed poll.
  highWater: string
  // Start time of the original watch.
  watchStart?: string | undefined
  // Every item at or below this was delivered before the cursor was taken.
  mark?: Mark | undefined
}

/**
 * The cursor is opaque to clients: `v2.` and base64url JSON of the high-water
 * mark, the original watch start, and the highest (time, id) delivered. The
 * watch start lets a resume keep skipping items that already existed when the
 * user subscribed; the mark lets it skip items already delivered, so replaying
 * from any cursor sends no duplicates.
 */
function encodeCursor(cursor: Cursor): string {
  const { highWater: hw, watchStart: ws, mark } = cursor
  const json = JSON.stringify({
    hw,
    ws,
    ...(mark ? { t: mark.t, id: mark.id } : {}),
  })
  return `v2.${Buffer.from(json).toString('base64url')}`
}

const isTime = (value: unknown): value is string =>
  typeof value === 'string' && !Number.isNaN(Date.parse(value))

function decodeCursor(cursor: string): Cursor | undefined {
  if (cursor.startsWith('v2.')) {
    let value: unknown
    try {
      value = JSON.parse(
        Buffer.from(cursor.slice(3), 'base64url').toString('utf8'),
      )
    } catch {
      return undefined
    }
    if (!isPlainObject(value) || !isTime(value['hw'])) {
      return undefined
    }
    const { hw, ws, t, id } = value
    if (ws !== undefined && !isTime(ws)) {
      return undefined
    }
    const hasMark = typeof t === 'number' && typeof id === 'string'
    return {
      highWater: hw,
      ...(ws === undefined ? {} : { watchStart: ws }),
      ...(hasMark ? { mark: { t, id } } : {}),
    }
  }
  // v0.9.0 cursors: `highWater|watchStart`, or a bare high-water mark.
  const [highWater = '', watchStart, extra] = cursor.split('|')
  if (extra !== undefined || !isTime(highWater)) {
    return undefined
  }
  if (watchStart !== undefined && !isTime(watchStart)) {
    return undefined
  }
  return { highWater, ...(watchStart === undefined ? {} : { watchStart }) }
}

// Order by time, then id, so items in the same second have a fixed order.
function compareMark(a: Mark, b: Mark): number {
  return a.t - b.t || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
}

export function parseStreamParams(value: unknown): StreamParams {
  const params = isPlainObject(value) ? value : {}
  const name = params['name']
  if (typeof name !== 'string') {
    throw new Error('name must be a string')
  }
  const argNames = Object.hasOwn(EVENT_ARGS, name)
    ? EVENT_ARGS[name]
    : undefined
  if (!argNames) {
    // The handler answers an unknown event with -32023.
    return { name, arguments: { org_slug: '' }, cursor: null }
  }
  const raw = isPlainObject(params['arguments']) ? params['arguments'] : {}
  const extra = Object.keys(raw).filter(key => !argNames.includes(key))
  if (extra.length > 0) {
    throw new Error(`unknown arguments: ${extra.join(', ')}`)
  }
  const args: Partial<Record<keyof EventArgs, string>> = {}
  for (const key of argNames as Array<keyof EventArgs>) {
    const arg = raw[key]
    if (arg !== undefined && typeof arg !== 'string') {
      throw new Error(`arguments.${key} must be a string`)
    }
    if (arg) {
      args[key] = arg
    }
  }
  const orgSlug = args.org_slug
  if (!orgSlug) {
    throw new Error('arguments.org_slug must be a non-empty string')
  }
  const badSeverity = splitList(args.severity)?.find(
    item => !SEVERITIES.includes(item),
  )
  if (badSeverity !== undefined) {
    throw new Error(
      `arguments.severity must list ${SEVERITIES.join(', ')}, not "${badSeverity}"`,
    )
  }
  for (const [key, allowed] of [
    ['filter', THREAT_FILTERS],
    ['ecosystem', ECOSYSTEMS],
  ] as const) {
    const arg = args[key]
    if (arg !== undefined && !allowed.includes(arg)) {
      throw new Error(`arguments.${key} must be one of ${allowed.join(', ')}`)
    }
  }
  const cursor = params['cursor']
  if (cursor !== undefined && cursor !== null) {
    if (typeof cursor !== 'string' || !decodeCursor(cursor)) {
      throw new Error('cursor must be a cursor from this server, or null')
    }
  }
  const maxAgeMs = params['maxAgeMs']
  if (
    maxAgeMs !== undefined &&
    (typeof maxAgeMs !== 'number' || !Number.isFinite(maxAgeMs) || maxAgeMs < 0)
  ) {
    throw new Error('maxAgeMs must be a non-negative number')
  }
  const heartbeatMs = params['heartbeatMs']
  if (
    heartbeatMs !== undefined &&
    (typeof heartbeatMs !== 'number' ||
      !Number.isFinite(heartbeatMs) ||
      heartbeatMs <= 0)
  ) {
    throw new Error('heartbeatMs must be a positive number')
  }
  return {
    name,
    arguments: { ...args, org_slug: orgSlug },
    cursor: cursor ?? null,
    ...(maxAgeMs === undefined ? {} : { maxAgeMs }),
    ...(heartbeatMs === undefined ? {} : { heartbeatMs }),
  }
}

function timeOf(alert: Alert, field: 'createdAt' | 'updatedAt'): string {
  const value = alert[field] ?? alert['createdAt']
  return typeof value === 'string' ? value : ''
}

// An alert time in epoch milliseconds, NaN when missing or unparsable.
// Compared as numbers: API and demo timestamps differ in precision and format,
// so string order is not time order.
function timeMs(alert: Alert, field: 'createdAt' | 'updatedAt'): number {
  return Date.parse(timeOf(alert, field))
}

// Round down to the whole second, the precision of the API's time filters.
function floorSecond(ms: number): number {
  return Math.floor(ms / 1000) * 1000
}

// The API filters on "YYYY-MM-DD HH:MM:SS" in UTC.
function apiTime(iso: string): string {
  return new Date(iso).toISOString().replace('T', ' ').slice(0, 19)
}

/**
 * Live source: open alerts for the org, matching the query, up to MAX_PAGES
 * pages from `page.cursor`. A time window keeps each poll small, because the
 * endpoint's order is not by time, so a single page could miss new alerts.
 * When more pages remain, the batch carries the cursor to continue from.
 */
export const socketAlertSource: AlertSource = async (
  query,
  token,
  userAgent,
  page = {},
) => {
  const alerts: Alert[] = []
  let cursor = page.cursor
  for (let count = 0; count < MAX_PAGES; count += 1) {
    const body = await fetchAlerts({
      baseUrl: SOCKET_API_BASE_URL,
      orgSlug: query.org_slug,
      authToken: token,
      userAgent,
      timeout: REQUEST_TIMEOUT_MS,
      ...(page.signal ? { signal: page.signal } : {}),
      query: {
        'filters.alertStatus': 'open',
        per_page: PAGE_SIZE,
        ...(query.severity ? { 'filters.alertSeverity': query.severity } : {}),
        ...(query.repo_slug ? { 'filters.repoSlug': query.repo_slug } : {}),
        ...(query.package ? { 'filters.artifactName': query.package } : {}),
        ...(query.patchOnly
          ? { 'filters.cvePatchStatus': 'patch_available' }
          : {}),
        ...(query.createdSince
          ? { 'filters.alertCreatedAt.gte': apiTime(query.createdSince) }
          : {}),
        ...(query.updatedSince
          ? { 'filters.alertUpdatedAt.gte': apiTime(query.updatedSince) }
          : {}),
        ...(cursor ? { startAfterCursor: cursor } : {}),
      },
    })
    const record = isPlainObject(body) ? body : {}
    const items = record['items'] ?? record['results']
    // A success without an alert list is not an empty poll: treating it as one
    // would move the cursor past alerts never delivered. Fail it, so the
    // stream retries the same window.
    if (!Array.isArray(items)) {
      throw new Error(
        'The Socket Alerts API did not return an alert list. Retry if the watch did not start.',
      )
    }
    alerts.push(...toAlerts(items))
    const next = record['endCursor']
    if (typeof next !== 'string' || !next) {
      return { alerts }
    }
    // A repeated cursor would fetch the same page forever and never deliver
    // the held events: fail the poll, so the stream reports it and retries.
    if (next === cursor) {
      throw new Error('The Socket Alerts API repeated its page cursor.')
    }
    cursor = next
  }
  logger.info(
    { org: query.org_slug, pages: MAX_PAGES },
    'alerts poll continues on the next tick',
  )
  return { alerts, next: cursor }
}

/**
 * Live source for `socket.threat_feed.item_created`: threat feed items created
 * after `query.createdSince`, oldest first, up to MAX_PAGES pages from
 * `page.cursor`. `created_after` is in whole seconds and exclusive, so the
 * window starts a second early; the stream dedupes the overlap.
 */
export const socketThreatSource: AlertSource = async (
  query,
  token,
  userAgent,
  page = {},
) => {
  const items: Alert[] = []
  const since = query.createdSince ? Date.parse(query.createdSince) : 0
  let cursor = page.cursor
  for (let count = 0; count < MAX_PAGES; count += 1) {
    const body = await fetchThreatFeed({
      baseUrl: SOCKET_API_BASE_URL,
      orgSlug: query.org_slug,
      authToken: token,
      userAgent,
      timeout: REQUEST_TIMEOUT_MS,
      ...(page.signal ? { signal: page.signal } : {}),
      query: {
        per_page: THREAT_PAGE_SIZE,
        sort: 'created_at',
        direction: 'asc',
        created_after: String(Math.max(0, Math.floor(since / 1000) - 1)),
        ...(query.filter ? { filter: query.filter } : {}),
        ...(query.ecosystem ? { ecosystem: query.ecosystem } : {}),
        ...(cursor ? { startAfterCursor: cursor } : {}),
      },
    })
    const record = isPlainObject(body) ? body : {}
    const results = record['results']
    if (!Array.isArray(results)) {
      throw new Error(
        'The Socket threat feed API did not return a list. Retry if the watch did not start.',
      )
    }
    items.push(...toAlerts(results))
    const next = record['endCursor'] ?? record['nextPageCursor']
    if (typeof next !== 'string' || !next) {
      return { alerts: items }
    }
    if (next === cursor) {
      throw new Error('The Socket threat feed API repeated its page cursor.')
    }
    cursor = next
  }
  logger.info(
    { org: query.org_slug, pages: MAX_PAGES },
    'threat feed poll continues on the next tick',
  )
  return { alerts: items, next: cursor }
}

// Keep objects that carry an `id` (or `key`), with the id as a string.
function toAlerts(items: unknown[]): Alert[] {
  return items.flatMap(item => {
    if (!isPlainObject(item)) {
      return []
    }
    const id = item['id'] ?? item['key']
    return typeof id === 'string' || typeof id === 'number'
      ? [{ ...item, id: String(id) }]
      : []
  })
}

function alertLocations(alert: Alert): Array<Record<string, unknown>> {
  const locations = Array.isArray(alert['locations']) ? alert['locations'] : []
  return locations.filter(isPlainObject)
}

function splitList(value: string | undefined): string[] | undefined {
  return value?.split(',').map(item => item.trim())
}

function locationRepo(location: Record<string, unknown>): string | undefined {
  const repo = isPlainObject(location['repository'])
    ? location['repository']['slug']
    : undefined
  return typeof repo === 'string' ? repo : undefined
}

/**
 * The certified patches an alert can use: its locations whose patch status is
 * `patch_available`, one entry per patch uuid. With `repoSlug` (comma
 * separated), only locations in those repos count: the API filters which
 * alerts match a repo, but returns every location of each alert, including
 * other repos the caller can see.
 */
export function availablePatches(
  alert: Alert,
  repoSlug?: string | undefined,
): Array<{ uuid: string; purl?: string }> {
  const repos = splitList(repoSlug)
  const patches = new Map<string, { uuid: string; purl?: string }>()
  for (const location of alertLocations(alert)) {
    if (!isPlainObject(location['patch'])) {
      continue
    }
    const repo = locationRepo(location)
    if (repos && !(repo && repos.includes(repo))) {
      continue
    }
    const { uuid, status } = location['patch']
    if (typeof uuid !== 'string' || status !== 'patch_available') {
      continue
    }
    const artifact = isPlainObject(location['artifact'])
      ? location['artifact']
      : {}
    const { type, namespace, name, version } = artifact
    const purl =
      typeof type === 'string' && typeof name === 'string'
        ? `pkg:${type}/${typeof namespace === 'string' && namespace ? `${namespace}/` : ''}${name}${typeof version === 'string' ? `@${version}` : ''}`
        : undefined
    patches.set(uuid, { uuid, ...(purl ? { purl } : {}) })
  }
  return [...patches.values()]
}

// The same filters the API applies, for alerts from the demo file.
function matchesQuery(alert: Alert, query: AlertQuery): boolean {
  const severities = splitList(query.severity)
  if (severities && !severities.includes(String(alert['severity'] ?? ''))) {
    return false
  }
  const locations = alertLocations(alert)
  const repos = splitList(query.repo_slug)
  if (
    repos &&
    !locations.some(location => {
      const repo = locationRepo(location)
      return repo !== undefined && repos.includes(repo)
    })
  ) {
    return false
  }
  if (
    query.package &&
    !locations.some(
      location =>
        isPlainObject(location['artifact']) &&
        location['artifact']['name'] === query.package,
    )
  ) {
    return false
  }
  if (query.patchOnly && availablePatches(alert).length === 0) {
    return false
  }
  // Like the API, the window starts at the whole second.
  const since = (iso: string | undefined) =>
    iso === undefined ? undefined : floorSecond(Date.parse(iso))
  const createdSince = since(query.createdSince)
  if (
    createdSince !== undefined &&
    !(timeMs(alert, 'createdAt') >= createdSince)
  ) {
    return false
  }
  const updatedSince = since(query.updatedSince)
  if (
    updatedSince !== undefined &&
    !(timeMs(alert, 'updatedAt') >= updatedSince)
  ) {
    return false
  }
  return true
}

/**
 * Debug source (SOCKET_MCP_EVENTS_FAKE_ALERTS_FILE or
 * SOCKET_MCP_EVENTS_FAKE_THREATS_FILE, honored only with
 * SOCKET_MCP_EVENTS_DEBUG=1): no network and no token. Each poll reads items
 * from a local NDJSON file, one object per line, and applies the alert
 * filters the API applies (threat `filter` and `ecosystem` are not applied).
 * Give each line a current `createdAt` so it counts as new.
 */
export function fileAlertSource(file: string): AlertSource {
  return async query => {
    let text = ''
    try {
      text = await readFile(file, 'utf8')
    } catch (error) {
      // Only a missing file means no alerts yet. Other errors go to tick(),
      // which reports them and retries the same window.
      if (
        !(error instanceof Error && 'code' in error && error.code === 'ENOENT')
      ) {
        throw error
      }
    }
    const parsed = text.split('\n').flatMap(line => {
      try {
        return line.trim() ? [JSON.parse(line) as unknown] : []
      } catch {
        return []
      }
    })
    return {
      alerts: toAlerts(parsed).filter(alert => matchesQuery(alert, query)),
    }
  }
}

/**
 * Advertise the extension and register `events/list` and `events/stream` on
 * a configured server. The capability rides on both `initialize` and
 * `server/discover`, since the SDK reads both from `getCapabilities()`.
 */
export function registerEventHandlers(
  server: Server,
  options: EventsOptions = {},
): void {
  // Debug mode unlocks polls faster than MIN_POLL_MS and the fake-event files,
  // the demo's trigger. Without it, both are ignored.
  const debug = envBool('SOCKET_MCP_EVENTS_DEBUG')
  const envPollMs = envInt('SOCKET_MCP_EVENTS_POLL_MS') ?? MIN_POLL_MS
  const pollMs =
    options.pollMs ?? (debug ? envPollMs : Math.max(MIN_POLL_MS, envPollMs))
  // Clients drop a quiet stream fast (OpenCode 2.4 after 30s, whatever we
  // grant), so heartbeats run on their own short clock, not the poll's.
  const heartbeatMs = Math.min(
    pollMs,
    options.heartbeatMs ?? envInt('SOCKET_MCP_EVENTS_HEARTBEAT_MS') ?? 10_000,
  )
  const fakeFile = (key: string) => {
    const file = envString(key)
    if (file !== undefined && !debug) {
      logger.warn({ key }, 'ignored without SOCKET_MCP_EVENTS_DEBUG=1')
      return undefined
    }
    return file
  }
  const fakeAlerts = fakeFile('SOCKET_MCP_EVENTS_FAKE_ALERTS_FILE')
  const fakeThreats = fakeFile('SOCKET_MCP_EVENTS_FAKE_THREATS_FILE')
  const sourceFor = (name: string): { source: AlertSource; fake: boolean } => {
    const file = name === THREAT_CREATED_EVENT ? fakeThreats : fakeAlerts
    if (options.source) {
      return { source: options.source, fake: false }
    }
    if (file !== undefined) {
      return { source: fileAlertSource(file), fake: true }
    }
    return {
      source:
        name === THREAT_CREATED_EVENT ? socketThreatSource : socketAlertSource,
      fake: false,
    }
  }
  const userAgent = options.userAgent ?? ''

  server.registerCapabilities({ extensions: { [EVENTS_EXTENSION]: {} } })

  server.setRequestHandler(
    'events/list',
    { params: passthrough(value => value) },
    () => ({ events: EVENT_DEFINITIONS, resultType: 'complete' }),
  )

  server.setRequestHandler(
    'events/stream',
    { params: passthrough(parseStreamParams) },
    async (params, ctx) => {
      if (!EVENT_DEFINITIONS.some(event => event.name === params.name)) {
        throw new ProtocolError(NOT_FOUND, `Unknown event: ${params.name}`, {
          kind: 'event',
        })
      }
      const { source, fake } = sourceFor(params.name)
      const token = resolveAuthToken(ctx.http?.authInfo?.token)
      if (!token && !fake) {
        throw new ProtocolError(FORBIDDEN, AUTH_REQUIRED_MSG)
      }
      return streamAlerts(params, ctx, {
        pollMs,
        heartbeatMs,
        // Resolved on every poll, not once: in stdio the CLI refreshes its
        // sign-in in the background, and a long watch must follow it.
        poll: (query, page) =>
          source(
            query,
            resolveAuthToken(ctx.http?.authInfo?.token) ?? '',
            userAgent,
            page,
          ),
      })
    },
  )
}

// `Mcp-Name` value encoding from SEP-2243: plain, or `=?base64?<value>?=`.
function decodeMcpName(header: string): string | undefined {
  const match = /^=\?base64\?([A-Za-z0-9+/]*={0,2})\?=$/u.exec(header)
  if (!match) {
    return header
  }
  const bytes = Buffer.from(match[1] ?? '', 'base64')
  return bytes.toString('base64') === match[1]
    ? bytes.toString('utf8')
    : undefined
}

/**
 * SEP-3415: over Streamable HTTP, `events/stream` must carry an `Mcp-Name`
 * header equal to `params.name`, and a missing or different one is an HTTP
 * 400 with -32020. The SDK checks `Mcp-Name` only for the core methods it
 * knows, and an error thrown from a handler is answered in-band with HTTP 200,
 * so the HTTP server calls this on the parsed body before dispatch. It
 * applies to every protocol revision. Returns the rejection, or undefined.
 */
export function mcpNameRejection(
  body: unknown,
  header: string | undefined,
): { id: unknown; code: number; message: string } | undefined {
  for (const message of Array.isArray(body) ? body : [body]) {
    if (!isPlainObject(message) || message['method'] !== 'events/stream') {
      continue
    }
    const params = isPlainObject(message['params']) ? message['params'] : {}
    const name = params['name']
    if (typeof name !== 'string') {
      // Malformed params are the handler's to reject.
      continue
    }
    const id = message['id'] ?? null
    if (header === undefined) {
      return {
        id,
        code: HEADER_MISMATCH,
        message: `the body carries params.name="${name}" but the required Mcp-Name header is absent`,
      }
    }
    const value = decodeMcpName(header.trim())
    if (value !== name) {
      return {
        id,
        code: HEADER_MISMATCH,
        message: `the body carries params.name="${name}" but the Mcp-Name header names "${value ?? header}"`,
      }
    }
  }
  return undefined
}

/**
 * Run one push subscription until the client cancels it.
 *
 * - `socket.alert.created` asks for alerts created since the previous poll (minus
 *   the overlap) and never emits one created before the stream started, unless
 *   the client resumed from a cursor. One created at or after the start instant
 *   fires. `socket.threat_feed.item_created` does the same with threat feed
 *   items.
 * - `socket.patch.available` asks for patchable alerts updated since the previous
 *   poll, which catches an existing alert that just gained a patch, and fires
 *   one updated after the stream started. With `repo_slug`, `patches` lists
 *   only that repo's locations, and an alert with none there does not fire.
 * - `active` grants the client's suggested `heartbeatMs`, clamped to 1-30 seconds
 *   (30 by default). Heartbeats run at least that often, and more often when
 *   `opts.heartbeatMs` is shorter.
 * - A resume never replays anything older than `maxAgeMs` or MAX_REPLAY_MS (1h),
 *   whichever is shorter, and reports `truncated: true` on `active` when the
 *   cursor was older.
 * - The cursor carries the original watch start, so a resume applies the same
 *   start-instant rule and never fires an item that predates the watch. It also
 *   carries the highest (time, id) delivered, and a resume skips every item at
 *   or below it, so replaying from any cursor of a created-time event sends no
 *   duplicates. An item indexed late, after the disconnect, with a time at or
 *   below that mark is the one thing a resume can miss. The patch event's time
 *   is `updatedAt`, which moves, so its resume skips no mark: it replays the
 *   overlap, as in v0.9.0, and clients dedupe repeats on `eventId`.
 * - A poll that finds more than STORM_THRESHOLD new items sends one event for all
 *   of them, with a `batch` summary, so a storm wakes the agent once. Patch
 *   events are never batched.
 * - `active` is sent once the first poll succeeds; until then nothing is sent. A
 *   first poll that fails fails the request itself: 401/403 with -32024,
 *   another permanent 4xx with -32602, anything else with -32603. Later, a
 *   401/403 or permanent 4xx sends `terminated`; a timeout, 408, 429, 5xx or
 *   network error sends a recoverable `error` and retries the same window.
 *
 * A poll with more than MAX_PAGES pages finishes over several ticks: each one
 * continues from the page cursor with the same time window, and the poll's
 * events go out, and the cursor moves, only after the last page.
 */
export async function streamAlerts(
  params: StreamParams,
  ctx: ServerContext,
  opts: {
    pollMs: number
    heartbeatMs: number
    poll: (
      query: AlertQuery,
      page: { cursor?: string | undefined; signal: AbortSignal },
    ) => Promise<AlertBatch>
  },
): Promise<{ resultType: 'complete'; _meta: Record<string, unknown> }> {
  const { signal } = ctx.mcpReq
  const meta = { [SUBSCRIPTION_ID_META_KEY]: ctx.mcpReq.id }
  const send = (method: string, body: Record<string, unknown>) =>
    ctx.mcpReq.notify({
      method: `notifications/events/${method}`,
      params: { ...body, _meta: meta },
    })
  const patchEvent = params.name === PATCH_AVAILABLE_EVENT
  const threatEvent = params.name === THREAT_CREATED_EVENT
  const timeField = patchEvent ? 'updatedAt' : 'createdAt'
  const grant = Math.min(
    MAX_HEARTBEAT_GRANT_MS,
    Math.max(
      MIN_HEARTBEAT_GRANT_MS,
      params.heartbeatMs ?? MAX_HEARTBEAT_GRANT_MS,
    ),
  )
  const heartbeatMs = Math.min(grant, opts.heartbeatMs)
  const startedAt = new Date().toISOString()
  const startMs = Date.parse(startedAt)
  const resumedFrom =
    params.cursor === null ? undefined : decodeCursor(params.cursor)
  // The watch this stream continues: a resume keeps the original start. A
  // cursor without one (from an older server) skips the start-instant rule.
  const watchStart = resumedFrom ? resumedFrom.watchStart : startedAt
  const watchStartMs =
    watchStart === undefined ? Number.NEGATIVE_INFINITY : Date.parse(watchStart)
  // The oldest time a resume may replay: `maxAgeMs` (SEP-3415), capped by our
  // own ceiling, which SEP-3415 lets a server apply with `truncated: true`.
  const replayFloor = resumedFrom
    ? startMs - Math.min(params.maxAgeMs ?? MAX_REPLAY_MS, MAX_REPLAY_MS)
    : Number.NEGATIVE_INFINITY
  const truncated =
    resumedFrom !== undefined && Date.parse(resumedFrom.highWater) < replayFloor
  let highWater = truncated
    ? new Date(replayFloor).toISOString()
    : (resumedFrom?.highWater ?? startedAt)
  // Items at or below the resume mark were delivered before this stream.
  const resumeMark = resumedFrom?.mark
  let mark = resumeMark
  const cursorOf = () => encodeCursor({ highWater, watchStart, mark })
  const markOf = (item: Alert): Mark => ({
    t: timeMs(item, timeField) || 0,
    id: item.id,
  })
  // Ids emitted in this stream, with their time, for dedupe across the
  // overlap.
  const seen = new Map<string, number>()
  // New items of a poll whose pages are not all in yet.
  let held = new Map<string, Alert>()
  // A poll that has more pages: its window, start time and page cursor.
  let pending: {
    query: AlertQuery
    pollStart: string
    page: string
  } | null = null

  // `active` goes out only after the first poll succeeds, so a watch the API
  // refuses fails the request itself. Nothing is sent after `terminated`.
  let activated = false
  let closed = false
  const activate = async () => {
    if (!activated && !signal.aborted) {
      activated = true
      logger.info({ event: params.name }, 'events stream opened')
      await send('active', {
        cursor: cursorOf(),
        truncated,
        heartbeatMs: grant,
      })
    }
  }
  const notify = async (method: string, body: Record<string, unknown>) => {
    if (activated && !closed && !signal.aborted) {
      await send(method, body)
    }
  }

  // An item that predates the watch never fires: created before its start
  // instant, or (patch event) last updated at or before it.
  const predatesWatch = (alert: Alert) =>
    watchStartMs !== Number.NEGATIVE_INFINITY &&
    (patchEvent
      ? !(timeMs(alert, 'updatedAt') > watchStartMs)
      : !(timeMs(alert, 'createdAt') >= watchStartMs))

  const eventIdOf = (item: Alert) =>
    threatEvent
      ? `${params.arguments.org_slug}:threat:${item.id}`
      : `${params.arguments.org_slug}:${item.id}`

  // One event for a group of items: the first is the event's own, and a group
  // of more than one adds the `batch` summary.
  const deliver = async (
    group: Array<{ item: Alert; payload: Record<string, unknown> }>,
    pollStart: string,
  ) => {
    for (const { item } of group) {
      const itemMark = markOf(item)
      if (!mark || compareMark(itemMark, mark) > 0) {
        mark = itemMark
      }
    }
    const [lead, ...rest] = group
    if (!lead) {
      return
    }
    const listed = rest.slice(0, STORM_LIST_MAX - 1).map(entry => entry.payload)
    await notify('event', {
      // A batch gets its own id, a hash of every item's id in order, so a
      // client that drops a repeat of the lead item (a resume from a v0.9.0
      // cursor replays the overlap) never drops the items with it, and only
      // an identical batch shares its id.
      eventId:
        rest.length > 0
          ? `${params.arguments.org_slug}:batch:${createHash('sha256')
              .update(JSON.stringify(group.map(entry => entry.item.id)))
              .digest('hex')
              .slice(0, 32)}`
          : eventIdOf(lead.item),
      name: params.name,
      timestamp: timeOf(lead.item, timeField) || pollStart,
      data: {
        org_slug: params.arguments.org_slug,
        ...lead.payload,
        ...(rest.length > 0
          ? {
              batch: {
                count: group.length,
                items: listed,
                omitted: rest.length - listed.length,
              },
            }
          : {}),
      },
      cursor: cursorOf(),
    })
  }

  // 'more' means the current poll has pages left.
  const tick = async (): Promise<'closed' | 'done' | 'more'> => {
    let query: AlertQuery
    let pollStart: string
    if (pending) {
      ;({ query, pollStart } = pending)
    } else {
      pollStart = new Date().toISOString()
      // The overlap never reaches past what a resume may replay.
      const since = new Date(
        Math.max(Date.parse(highWater) - POLL_OVERLAP_MS, replayFloor),
      ).toISOString()
      query = {
        ...params.arguments,
        patchOnly: patchEvent,
        ...(patchEvent ? { updatedSince: since } : { createdSince: since }),
      }
    }
    // A long poll must not starve heartbeats: clients drop a quiet stream.
    // The interval restarts here, so beat now too, or the gap since the last
    // beat could pass the grant.
    await notify('heartbeat', { cursor: cursorOf() })
    const beat = setInterval(() => {
      void notify('heartbeat', { cursor: cursorOf() }).catch(() => {})
    }, heartbeatMs)
    let batch: AlertBatch
    try {
      batch = await opts.poll(query, {
        ...(pending ? { cursor: pending.page } : {}),
        signal,
      })
    } catch (error) {
      if (signal.aborted) {
        return 'closed'
      }
      const status = error instanceof UpstreamHttpError ? error.status : 0
      const denied = status === 401 || status === 403
      // 408 and 429 are worth retrying; any other 4xx will fail the same way.
      const permanent =
        status >= 400 && status < 500 && status !== 408 && status !== 429
      const code = denied ? FORBIDDEN : permanent ? INVALID_PARAMS : -32_603
      const reason = (error as Error).message
      if (!activated) {
        throw new ProtocolError(
          code,
          `The ${threatEvent ? 'threat feed' : 'alerts'} API did not answer the watch: ${reason}`,
        )
      }
      const payload = {
        error: { code, message: 'UpstreamError', data: { reason } },
      }
      if (denied || permanent) {
        // Closed before the send, so no heartbeat can follow `terminated`.
        clearInterval(beat)
        closed = true
        await send('terminated', payload)
        return 'closed'
      }
      // Keep `pending` and `highWater`: the next tick retries the same window.
      await notify('error', payload)
      return 'done'
    } finally {
      clearInterval(beat)
    }
    await activate()
    // A poll's pages can return the same id twice, for example when results
    // shift between pages: keep the newest copy, ranked by its last update.
    const rank = (alert: Alert) => {
      const ms = timeMs(alert, 'updatedAt')
      return Number.isNaN(ms) ? Number.NEGATIVE_INFINITY : ms
    }
    for (const alert of batch.alerts) {
      const kept = held.get(alert.id)
      if (!kept || rank(alert) > rank(kept)) {
        held.set(alert.id, alert)
      }
    }
    if (batch.next) {
      pending = { query, pollStart, page: batch.next }
      await notify('heartbeat', { cursor: cursorOf() })
      return 'more'
    }
    // Select and deliver only once the poll's last page is in: pages are not
    // in time order, so a mark taken earlier could skip an older item on a
    // later page after a resume.
    const ordered = [...held.values()].toSorted((a, b) =>
      compareMark(markOf(a), markOf(b)),
    )
    held = new Map()
    const ready: Array<{ item: Alert; payload: Record<string, unknown> }> = []
    for (const alert of ordered) {
      if (seen.has(alert.id) || predatesWatch(alert)) {
        continue
      }
      if (timeMs(alert, timeField) < replayFloor) {
        continue
      }
      // Delivered before the resume. Not for the patch event: its time is
      // `updatedAt`, so an alert that gained a patch late can sort below the
      // mark without having been delivered. It replays the overlap instead.
      if (
        !patchEvent &&
        resumeMark &&
        compareMark(markOf(alert), resumeMark) <= 0
      ) {
        continue
      }
      // Only the watched repo's patches count, so an alert patchable only
      // elsewhere stays unseen and can still fire once it gains one here.
      const patches = patchEvent
        ? availablePatches(alert, params.arguments.repo_slug)
        : []
      if (patchEvent && patches.length === 0) {
        continue
      }
      seen.set(alert.id, timeMs(alert, timeField))
      ready.push({
        item: alert,
        payload: threatEvent
          ? { item: alert }
          : { alert, ...(patchEvent ? { patches } : {}) },
      })
    }
    // A patch event can repeat after a resume (see above), and a client that
    // drops the repeat must not drop new alerts folded into it, so patch
    // events are never batched.
    const groups =
      !patchEvent && ready.length > STORM_THRESHOLD
        ? [ready]
        : ready.map(entry => [entry])
    for (const group of groups) {
      // A cancel can arrive while an earlier event was being sent; skip the
      // rest of the batch.
      if (signal.aborted) {
        return 'closed'
      }
      await deliver(group, pollStart)
    }
    pending = null
    highWater = pollStart
    // A creation time never changes, so an id older than the next window
    // cannot come back: forget it. The window starts at the whole second, a
    // second earlier for the threat feed, so keep a margin past it. A patch
    // event's alert can come back when updated again, so its ids stay for the
    // whole stream.
    if (!patchEvent) {
      const floor = floorSecond(Date.parse(highWater) - POLL_OVERLAP_MS) - 2000
      for (const [id, ms] of seen) {
        if (ms < floor) {
          seen.delete(id)
        }
      }
    }
    await notify('heartbeat', { cursor: cursorOf() })
    return 'done'
  }

  let state = await tick()
  let lastPoll = Date.now()
  while (state !== 'closed' && !signal.aborted) {
    // Pages left: continue right away instead of waiting a full interval.
    const untilPoll =
      state === 'more' ? 0 : Math.max(0, lastPoll + opts.pollMs - Date.now())
    try {
      await sleep(Math.min(heartbeatMs, untilPoll), undefined, { signal })
    } catch {
      break
    }
    if (state === 'more' || Date.now() >= lastPoll + opts.pollMs) {
      lastPoll = Date.now()
      state = await tick()
    } else {
      await notify('heartbeat', { cursor: cursorOf() })
    }
  }
  logger.info({ event: params.name }, 'events stream closed')
  return { resultType: 'complete', _meta: meta }
}
