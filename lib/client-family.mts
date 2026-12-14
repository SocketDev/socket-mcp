/**
 * Bucket an MCP client into a small fixed set of families so usage can be
 * counted by which AI tool is calling, without putting free-form client
 * strings into metrics labels or audit events.
 *
 * Input is the client's self-reported MCP name (`clientInfo.name`) and,
 * failing that, its HTTP `User-Agent`. Both are spoofable. The family is for
 * attribution and analytics only, never for a security decision.
 *
 * Patterns are matched against a lowercased value, most specific first, and
 * anything unrecognized is `other`. A request that carried neither value is
 * `unknown`. To add a client, add a family here and a pattern for it, and
 * keep the list short: it is a label value.
 */

export const CLIENT_FAMILIES = Object.freeze([
  'chatgpt',
  'claude-ai',
  'claude-code',
  'codex',
  'copilot',
  'cursor',
  'devin',
  'gemini-cli',
  'hermes',
  'vscode',
  'windsurf',
  'other',
  'unknown',
] as const)

export type ClientFamily = (typeof CLIENT_FAMILIES)[number]

type Matchable = Exclude<ClientFamily, 'other' | 'unknown'>

// Order matters: the first match wins, so `claude-code` and `copilot` come
// before the broader names they could be mistaken for.
const CLIENT_PATTERNS: ReadonlyArray<readonly [Matchable, RegExp]> =
  Object.freeze([
    ['claude-code', /claude[-_ ]?code/],
    // Claude.ai on the web and the Claude desktop app both announce
    // `claude-ai`, so this is the Claude app, not only the desktop one. A
    // third-party `claude-*` bridge is not matched.
    ['claude-ai', /^claude[-_ ]?ai(?:[/ -]|$)|^claude[-_ ]?desktop(?:[/ -]|$)/],
    ['cursor', /cursor/],
    ['windsurf', /windsurf|codeium/],
    ['codex', /codex/],
    ['gemini-cli', /gemini/],
    ['hermes', /hermes/],
    ['devin', /devin|cognition/],
    // `openai-mcp` is also the User-Agent of the Responses API, so it is not
    // matched here: it would count API traffic as ChatGPT.
    ['chatgpt', /chatgpt/],
    ['copilot', /copilot/],
    ['vscode', /vscode|visual studio code|code\s*[-_]?\s*oss/],
  ])

function matchFamily(value: string | undefined): Matchable | undefined {
  if (value === undefined) {
    return undefined
  }
  const text = value.trim().toLowerCase()
  if (text.length === 0) {
    return undefined
  }
  for (const [family, pattern] of CLIENT_PATTERNS) {
    if (pattern.test(text)) {
      return family
    }
  }
  return undefined
}

export function parseClientFamily(
  clientName?: string | undefined,
  userAgent?: string | undefined,
): ClientFamily {
  const fromName = matchFamily(clientName)
  if (fromName !== undefined) {
    return fromName
  }
  const fromAgent = matchFamily(userAgent)
  if (fromAgent !== undefined) {
    return fromAgent
  }
  const hasName = clientName !== undefined && clientName.trim().length > 0
  const hasAgent = userAgent !== undefined && userAgent.trim().length > 0
  return hasName || hasAgent ? 'other' : 'unknown'
}
