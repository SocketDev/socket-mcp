/**
 * Which Socket plugin a request came through, as the plugin says so itself.
 *
 * A plugin adds a marker to its MCP server entry, either the header
 * `X-Socket-Source` or the query parameter `socket_source`, shaped
 * `<family>[/<version>]`, such as `cursor/1.2.0` or `claude-code/1.0.0`. That
 * separates traffic from an installed plugin from traffic of a hand-configured
 * server, which the MCP client name alone cannot do. The marker is spoofable
 * and is for analytics, never for access decisions.
 *
 * The family is a `ClientFamily`, the same list `parseClientFamily` returns
 * for the client name, so one event never describes the same client with two
 * vocabularies. A name outside that list is `other`, which keeps the field
 * safe as a metrics label. The version is kept only when it looks like one,
 * and is for reading single events, not for grouping.
 */

import { CLIENT_FAMILIES } from './client-family.mts'
import type { ClientFamily } from './client-family.mts'

export const SOURCE_HEADER = 'x-socket-source'
export const SOURCE_QUERY_PARAM = 'socket_source'

export interface ClientSource {
  readonly plugin: ClientFamily
  readonly version?: string | undefined
}

// `other` and `unknown` are not plugins a marker can name: an unrecognized
// name becomes `other`, and a missing marker is no source at all.
const KNOWN_FAMILIES: ReadonlySet<string> = new Set(
  CLIENT_FAMILIES.filter(family => family !== 'other' && family !== 'unknown'),
)

const VERSION_PATTERN = /^[0-9][0-9A-Za-z.+-]{0,31}$/u

// Read the marker from a request: a non-blank header wins over the query
// parameter. Answers undefined when the request carries neither, which is the
// normal case for traffic that did not come through a plugin.
export function readClientSource(
  request: Pick<Request, 'headers' | 'url'> | undefined,
): ClientSource | undefined {
  if (request === undefined) {
    return undefined
  }
  const header = request.headers.get(SOURCE_HEADER)?.trim()
  if (header) {
    return parseClientSource(header)
  }
  return parseClientSource(readQueryValue(request.url, SOURCE_QUERY_PARAM))
}

// Read one query parameter without form decoding. `URLSearchParams` turns an
// unencoded `+` into a space, which would cut the build metadata off a
// version such as `1.2.0+build.5`, so the value is split and percent-decoded
// by hand and a `+` stays a `+`.
function readQueryValue(url: string, name: string): string | undefined {
  const queryStart = url.indexOf('?')
  if (queryStart === -1) {
    return undefined
  }
  const hashStart = url.indexOf('#', queryStart)
  const query = url.slice(
    queryStart + 1,
    hashStart === -1 ? undefined : hashStart,
  )
  for (const pair of query.split('&')) {
    const equals = pair.indexOf('=')
    if (equals === -1 || pair.slice(0, equals) !== name) {
      continue
    }
    try {
      return decodeURIComponent(pair.slice(equals + 1))
    } catch {
      return undefined
    }
  }
  return undefined
}

export function parseClientSource(
  value: string | undefined,
): ClientSource | undefined {
  const text = value?.trim().toLowerCase()
  if (text === undefined || text.length === 0) {
    return undefined
  }
  const slash = text.indexOf('/')
  const name = slash === -1 ? text : text.slice(0, slash)
  const version = slash === -1 ? undefined : text.slice(slash + 1)
  const known = KNOWN_FAMILIES.has(name)
  return {
    plugin: known ? (name as ClientFamily) : 'other',
    // The version is only meaningful next to a family we recognize.
    version:
      known && version !== undefined && VERSION_PATTERN.test(version)
        ? version
        : undefined,
  }
}
