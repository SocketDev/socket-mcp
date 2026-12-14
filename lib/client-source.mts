/**
 * Which Socket plugin a request came through, as the plugin says so itself.
 *
 * A plugin adds a marker to its MCP server entry, either the header
 * `X-Socket-Source` or the query parameter `source`, shaped
 * `<plugin>[/<version>]`, such as `cursor/1.2.0`. That separates traffic from
 * an installed plugin from traffic of a hand-configured server, which the MCP
 * client name alone cannot do. The marker is spoofable and is for analytics,
 * never for access decisions.
 *
 * The plugin must be on the fixed list below; any other value is `other`, so
 * the field stays safe as a metrics label. The version is kept only when it
 * looks like one.
 */

export const SOURCE_HEADER = 'x-socket-source'
export const SOURCE_QUERY_PARAM = 'source'

export const CLIENT_SOURCE_PLUGINS = Object.freeze([
  'chatgpt',
  'claude',
  'codex',
  'cursor',
  'devin',
  'gemini',
  'hermes',
  'other',
] as const)

export type ClientSourcePlugin = (typeof CLIENT_SOURCE_PLUGINS)[number]

export interface ClientSource {
  readonly plugin: ClientSourcePlugin
  readonly version?: string | undefined
}

const KNOWN_PLUGINS: ReadonlySet<string> = new Set(
  CLIENT_SOURCE_PLUGINS.filter(plugin => plugin !== 'other'),
)

const VERSION_PATTERN = /^[0-9][0-9A-Za-z.+-]{0,31}$/u

// Read the marker from a request: the header wins over the query parameter.
// Answers undefined when the request carries neither, which is the normal
// case for traffic that did not come through a plugin.
export function readClientSource(
  request: Pick<Request, 'headers' | 'url'> | undefined,
): ClientSource | undefined {
  if (request === undefined) {
    return undefined
  }
  let raw = request.headers.get(SOURCE_HEADER) ?? undefined
  if (raw === undefined) {
    try {
      raw =
        new URL(request.url, 'http://localhost').searchParams.get(
          SOURCE_QUERY_PARAM,
        ) ?? undefined
    } catch {
      raw = undefined
    }
  }
  return parseClientSource(raw)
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
  return {
    plugin: KNOWN_PLUGINS.has(name) ? (name as ClientSourcePlugin) : 'other',
    // The version is only meaningful next to a plugin we recognize.
    version:
      KNOWN_PLUGINS.has(name) &&
      version !== undefined &&
      VERSION_PATTERN.test(version)
        ? version
        : undefined,
  }
}
