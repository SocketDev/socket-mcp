/**
 * @file The `package_compare` tool. Socket has no compare, versions or
 *   alternatives endpoint, so the comparison is computed here over one batched
 *   `POST /v0/purl` call: score components side by side, alert types side by
 *   side, and the alerts each candidate adds, drops or makes worse relative to
 *   the first PURL (the baseline). With `fileDiff`, the `package_files` trees
 *   of exactly two PURLs are diffed too. The caller supplies every candidate;
 *   the tool never suggests alternatives.
 */

import { Type } from '@sinclair/typebox'

import { PackageURL } from '@socketregistry/packageurl-js'
import { ResponseError, SocketSdk } from '@socketsecurity/sdk'
import { errorMessage } from '@socketsecurity/lib/errors/message'
import { isObject } from '@socketsecurity/lib-stable/objects/predicates'

import { deduplicateArtifacts } from './artifacts.mts'
import { extractFileList, formatSize } from './files.mts'
import type { FileListEntry, RawFileListResponse } from './files.mts'
import { logger } from './logger.mts'
import { errorResult } from './server.mts'
import type { ToolErrorResult, ToolOkResult } from './server.mts'
import { buildSocketReportUrl } from './socket-url.mts'
import {
  isNotFoundDocument,
  matchDocumentToRequests,
  parseDepscoreBody,
  requestPurlBatch,
  requestPurlParts,
  SOCKET_PURL_ALERTS_URL,
} from './tool-depscore.mts'
import type { DepscoreRequest } from './tool-depscore.mts'
import {
  markToolOutcome,
  markUpstreamHttpOutcome,
  UpstreamHttpError,
} from './tool-outcome.mts'
import type { ValidatedToolSpec } from './tool-types.mts'
import { defineToolSchema } from './tool-validation.mts'
import { resolveMcpUserAgent } from './user-agent.mts'

// Token-cost caps. Every PURL adds a table column, every alert type a row,
// and a file diff can list thousands of paths.
export const MAX_COMPARE_PURLS = 10
export const MAX_ALERT_ROWS = 25
export const MAX_ALERT_CHANGES = 15
export const MAX_FILE_DIFF_LINES = 100
const MAX_PURL_CHARS = 2048

const SEVERITY_RANK = new Map<string, number>([
  ['critical', 0],
  ['high', 1],
  ['middle', 2],
  ['medium', 2],
  ['low', 3],
])
const UNKNOWN_SEVERITY_RANK = Number.MAX_SAFE_INTEGER

export interface PackageCompareArgs {
  purls: string[]
  fileDiff?: boolean | undefined
}

const packageCompareSchema = defineToolSchema(
  Type.Object(
    {
      purls: Type.Array(Type.String({ maxLength: MAX_PURL_CHARS }), {
        minItems: 2,
        maxItems: MAX_COMPARE_PURLS,
        description: `2-${MAX_COMPARE_PURLS} package URLs to compare, e.g. ["pkg:npm/express@4.21.2", "pkg:npm/express@5.1.0"] for two versions or ["pkg:npm/axios@1.7.9", "pkg:npm/got@14.4.5"] for alternatives. The first is the baseline the others are diffed against. Include versions; a PURL without one lets Socket pick a version.`,
      }),
      fileDiff: Type.Optional(
        Type.Boolean({
          description:
            'Also diff the published file trees (added, removed, changed files). Needs exactly two PURLs with versions. Default: false.',
        }),
      ),
    },
    { additionalProperties: false },
  ),
)

export function definePackageCompareTool(): ValidatedToolSpec {
  return {
    name: 'package_compare',
    title: 'Package Compare Tool',
    description:
      'Compare 2-10 packages side by side with Socket: versions of one package ("what changed between 4.x and 5.x?") or alternative packages ("pick between A and B"). Takes package URLs; the first is the baseline. Returns 0-100 score components per package, alerts per package (vulnerabilities by advisory id), and the alerts each other package adds (new), drops (removed) or raises in severity (worse) relative to the baseline. Set `fileDiff` with exactly two PURLs to also list files added, removed or changed between them. Supply the candidates yourself; this tool does not suggest alternatives.',
    ...packageCompareSchema,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: true,
    },
    handler(rawArgs, extra) {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- MCP SDK hands tool args over as an untyped record; the tool's inputSchema constrains the shape and the handler validates fields at runtime.
      const args = rawArgs as unknown as PackageCompareArgs
      return handlePackageCompare(args, {
        accessToken: extra.accessToken,
        userAgent: extra.userAgent,
      })
    },
  }
}

export interface PackageCompareOptions {
  accessToken: string
  userAgent?: string | undefined
}

interface PackageColumn {
  label: string
  purl: string
  // The deduplicated artifact Socket returned, or undefined when not found.
  document: Record<string, unknown> | undefined
  // Found but not scored yet: its alerts may be incomplete.
  pending: boolean
}

function isScored(document: Record<string, unknown>): boolean {
  const score = document['score']
  return isObject(score) && Reflect.get(score, 'overall') !== undefined
}

export async function handlePackageCompare(
  args: PackageCompareArgs,
  options: PackageCompareOptions,
): Promise<ToolOkResult | ToolErrorResult> {
  const { accessToken, userAgent } = options
  const purls = args.purls.map(purl => purl.trim())
  logger.info(
    { tool: 'package_compare', packageCount: purls.length },
    'request received',
  )
  for (let i = 0, { length } = purls; i < length; i += 1) {
    try {
      PackageURL.fromString(purls[i]!)
    } catch (e) {
      return markToolOutcome(
        errorResult(
          `Invalid package URL at purls[${i}]: ${JSON.stringify(purls[i]!.slice(0, 120))}. ${errorMessage(e)}`,
        ),
        'invalid',
      )
    }
  }
  if (args.fileDiff && purls.length !== 2) {
    return markToolOutcome(
      errorResult(
        `fileDiff compares exactly two PURLs; got ${purls.length}. Drop fileDiff or pass two PURLs.`,
      ),
      'invalid',
    )
  }

  const [batch, fileDiff] = await Promise.all([
    requestPurlBatch(
      purls.map(purl => ({ purl })),
      {
        accessToken,
        tool: 'package_compare',
        url: SOCKET_PURL_ALERTS_URL,
        userAgent,
      },
    ),
    args.fileDiff
      ? diffFileLists(purls[0]!, purls[1]!, accessToken, userAgent)
      : undefined,
  ])
  if (!batch.ok) {
    return batch.error
  }

  let parsed
  try {
    parsed = parseDepscoreBody(batch.text, batch.isNdjson)
  } catch (e) {
    logger.error({ tool: 'package_compare' }, 'response parse failed')
    return markUpstreamHttpOutcome(
      errorResult('Error parsing response from Socket API'),
      e,
    )
  }

  if (!parsed.documents.length && parsed.malformed) {
    return markUpstreamHttpOutcome(
      errorResult('No valid JSON objects found in NDJSON response'),
      new Error('package_compare response had no parseable documents'),
    )
  }
  const malformedNote = parsed.malformed
    ? `Note: ${parsed.malformed} response line(s) could not be parsed, so a package listed as not found may have been dropped.`
    : ''

  const columns = matchColumns(purls, parsed.documents)
  if (columns.every(column => !column.document)) {
    return errorResult(
      `No packages were found: ${purls.join(', ')}. Check the names and versions.${malformedNote ? `\n${malformedNote}` : ''}`,
    )
  }

  const sections = [
    formatPackageLegend(columns),
    formatScoreTable(columns),
    formatAlertTable(columns),
    formatAlertChanges(columns),
  ]
  if (fileDiff !== undefined) {
    sections.push(fileDiff)
  }
  sections.push(malformedNote)
  return {
    content: [{ type: 'text', text: sections.filter(Boolean).join('\n\n') }],
  }
}

// One column per requested PURL, in the caller's order. Each takes the
// artifact Socket returned for it, deduplicated to one per package version.
function matchColumns(
  purls: readonly string[],
  documents: ReadonlyArray<Record<string, unknown>>,
): PackageColumn[] {
  const requests: DepscoreRequest[] = purls.map((purl, index) => ({
    index,
    purl,
  }))
  const requestParts = purls.map(requestPurlParts)
  const byRequest = purls.map((): Array<Record<string, unknown>> => [])
  for (let i = 0, { length } = documents; i < length; i += 1) {
    const document = documents[i]!
    let matches = matchDocumentToRequests(document, requests, requestParts)
    // Without an `inputPurl`, a document can match a versionless request and
    // a request for its exact version. The exact request owns it, so the
    // versionless column keeps the version Socket resolved for it.
    if (matches.length > 1) {
      const exact = matches.filter(
        index =>
          requestParts[index]?.version !== undefined &&
          requestParts[index]?.version === document['version'],
      )
      if (exact.length) {
        matches = exact
      }
    }
    for (let j = 0, { length: count } = matches; j < count; j += 1) {
      byRequest[matches[j]!]!.push(document)
    }
  }
  return purls.map((purl, index) => {
    // Prefer a scored artifact: a PyPI sdist can come back unscored next to
    // its scored wheels, and dedupe would otherwise pick the sdist.
    const found = byRequest[index]!.filter(doc => !isNotFoundDocument(doc))
    const scored = found.filter(doc => isScored(doc))
    const document = deduplicateArtifacts(scored.length ? scored : found)[0]
    return {
      label: `[${index + 1}]`,
      purl,
      document,
      pending: document !== undefined && !isScored(document),
    }
  })
}

function resolvedPurl(document: Record<string, unknown>): string {
  const part = (key: string): string => {
    const value = document[key]
    return typeof value === 'string' ? value : ''
  }
  const namespace = part('namespace')
  return `pkg:${part('type') || 'unknown'}/${namespace ? namespace + '/' : ''}${part('name') || 'unknown'}@${part('version') || 'unknown'}`
}

export function formatPackageLegend(columns: readonly PackageColumn[]): string {
  const lines = ['Packages (first is the baseline):']
  for (let i = 0, { length } = columns; i < length; i += 1) {
    const { document, label, pending, purl } = columns[i]!
    if (!document) {
      lines.push(`${label} ${purl}: Not found`)
      continue
    }
    if (pending) {
      lines.push(
        `${label} ${purl}: Scan pending, no score yet. Its alerts may be incomplete; retry later.`,
      )
      continue
    }
    const resolved = resolvedPurl(document)
    // Name the artifact when a version ships several (PyPI sdist and wheels),
    // since columns can be represented by different artifact kinds.
    const release = document['release']
    const artifact =
      typeof release === 'string' && release
        ? ` [artifact ${cleanText(release, 120)}]`
        : ''
    const shown =
      (resolved === purl ? purl : `${purl} (resolved ${resolved})`) + artifact
    lines.push(`${label} ${shown}  Report: ${buildSocketReportUrl(document)}`)
  }
  return lines.join('\n')
}

function scoreOf(column: PackageColumn): Record<string, unknown> | undefined {
  const score = column.document?.['score']
  return isObject(score) ? (score as Record<string, unknown>) : undefined
}

// Socket scores are 0-1 fractions; show them as 0-100 like depscore does.
function scoreValue(value: unknown): number | undefined {
  const number = typeof value === 'number' ? value : Number(value)
  if (value === null || value === undefined || !Number.isFinite(number)) {
    return undefined
  }
  return number <= 1 ? Math.round(number * 100) : number
}

export function formatScoreTable(columns: readonly PackageColumn[]): string {
  const keys: string[] = ['overall']
  for (let i = 0, { length } = columns; i < length; i += 1) {
    for (const key of Object.keys(scoreOf(columns[i]!) ?? {})) {
      if (key !== 'uuid' && !keys.includes(key)) {
        keys.push(key)
      }
    }
  }
  if (columns.every(column => !scoreOf(column))) {
    return 'Scores: none of the packages has a Socket score yet.'
  }
  const baseline = scoreOf(columns[0]!)
  const lines = [
    'Scores (0-100, lower is riskier; change vs baseline in parentheses):',
    `| score | ${columns.map(column => column.label).join(' | ')} |`,
    `|---|${columns.map(() => '---').join('|')}|`,
  ]
  for (const key of keys) {
    const base = scoreValue(baseline?.[key])
    const cells = columns.map((column, index) => {
      const value = scoreValue(scoreOf(column)?.[key])
      if (value === undefined) {
        return '-'
      }
      if (index === 0 || base === undefined || value === base) {
        return String(value)
      }
      const delta = value - base
      return `${value} (${delta > 0 ? '+' : ''}${delta})`
    })
    lines.push(`| ${key} | ${cells.join(' | ')} |`)
  }
  return lines.join('\n')
}

function cleanText(value: string, max: number): string {
  return value
    .replace(/[\r\n\t|]+/g, ' ')
    .trim()
    .slice(0, max)
}

// The worst severity of each alert a package carries, keyed by alert type,
// or by type and advisory id for vulnerability alerts.
export function alertSeverities(
  document: Record<string, unknown> | undefined,
): Map<string, string> {
  const severities = new Map<string, string>()
  const alerts = document?.['alerts']
  if (!Array.isArray(alerts)) {
    return severities
  }
  for (let i = 0, { length } = alerts; i < length; i += 1) {
    const alert: unknown = alerts[i]
    if (!isObject(alert)) {
      continue
    }
    const rawType: unknown = Reflect.get(alert, 'type')
    const rawSeverity: unknown = Reflect.get(alert, 'severity')
    if (typeof rawType !== 'string') {
      continue
    }
    const type = cleanText(rawType, 100)
    if (!type || type === 'notFound') {
      continue
    }
    // Key vulnerability alerts by their GHSA or CVE id alone. Many advisories
    // share a type, and Socket picks the type from the severity (`mildCVE`,
    // `mediumCVE`, `cve`, `criticalCVE`), so a re-rated advisory changes type
    // but must compare as worse, not as removed plus new.
    const props: unknown = Reflect.get(alert, 'props')
    const advisoryId: unknown = isObject(props)
      ? Reflect.get(props, 'ghsaId') || Reflect.get(props, 'cveId')
      : undefined
    const key =
      typeof advisoryId === 'string' && advisoryId
        ? cleanText(advisoryId, 60)
        : type
    const severity =
      typeof rawSeverity === 'string' ? cleanText(rawSeverity, 40) : ''
    const previous = severities.get(key)
    if (previous === undefined || rankOf(severity) < rankOf(previous)) {
      severities.set(key, severity)
    }
  }
  return severities
}

function rankOf(severity: string): number {
  return SEVERITY_RANK.get(severity.toLowerCase()) ?? UNKNOWN_SEVERITY_RANK
}

function severityLabel(severity: string): string {
  return severity || 'unknown'
}

export function formatAlertTable(columns: readonly PackageColumn[]): string {
  // A pending scan's alerts may be incomplete, so they stay out of the table.
  const perColumn = columns.map(column =>
    column.pending
      ? new Map<string, string>()
      : alertSeverities(column.document),
  )
  if (columns.every(column => !column.document || column.pending)) {
    return 'Alerts: unavailable, every found package has a pending scan.'
  }
  const worst = new Map<string, number>()
  for (const severities of perColumn) {
    for (const [type, severity] of severities) {
      worst.set(type, Math.min(worst.get(type) ?? Infinity, rankOf(severity)))
    }
  }
  if (!worst.size) {
    return columns.some(column => column.pending)
      ? 'Alerts: the completed scans have no alerts; pending scans are unavailable.'
      : 'Alerts: none of the found packages has alerts.'
  }
  const types = [...worst.keys()].sort(
    (left, right) =>
      worst.get(left)! - worst.get(right)! || left.localeCompare(right),
  )
  const shown = types.slice(0, MAX_ALERT_ROWS)
  const lines = [
    'Alerts (worst severity; vulnerabilities by GHSA or CVE id; - = absent):',
    `| alert | ${columns.map(column => column.label).join(' | ')} |`,
    `|---|${columns.map(() => '---').join('|')}|`,
  ]
  for (const type of shown) {
    const cells = columns.map((column, index) => {
      if (!column.document) {
        return 'n/a'
      }
      if (column.pending) {
        return 'pending'
      }
      const severity = perColumn[index]!.get(type)
      return severity === undefined ? '-' : severityLabel(severity)
    })
    lines.push(`| ${type} | ${cells.join(' | ')} |`)
  }
  if (types.length > shown.length) {
    lines.push(
      `${types.length - shown.length} more alert(s) not shown, the least severe ones.`,
    )
  }
  return lines.join('\n')
}

export interface AlertChanges {
  added: Array<{ type: string; severity: string }>
  removed: Array<{ type: string; severity: string }>
  worse: Array<{ type: string; from: string; to: string }>
}

// The alert types `candidate` adds, drops, or carries at a higher severity
// than `baseline`. Sorted most severe first so a capped list keeps the worst.
export function diffAlerts(
  baseline: ReadonlyMap<string, string>,
  candidate: ReadonlyMap<string, string>,
): AlertChanges {
  const changes: AlertChanges = { added: [], removed: [], worse: [] }
  for (const [type, severity] of candidate) {
    const before = baseline.get(type)
    if (before === undefined) {
      changes.added.push({ type, severity })
    } else if (
      rankOf(before) !== UNKNOWN_SEVERITY_RANK &&
      rankOf(severity) < rankOf(before)
    ) {
      changes.worse.push({ type, from: before, to: severity })
    }
  }
  for (const [type, severity] of baseline) {
    if (!candidate.has(type)) {
      changes.removed.push({ type, severity })
    }
  }
  const bySeverity = (
    left: { type: string; severity: string },
    right: { type: string; severity: string },
  ): number =>
    rankOf(left.severity) - rankOf(right.severity) ||
    left.type.localeCompare(right.type)
  changes.added.sort(bySeverity)
  changes.removed.sort(bySeverity)
  changes.worse.sort(
    (left, right) =>
      rankOf(left.to) - rankOf(right.to) || left.type.localeCompare(right.type),
  )
  return changes
}

function capList(items: string[]): string {
  const shown = items.slice(0, MAX_ALERT_CHANGES)
  const overflow = items.length - shown.length
  return shown.join(', ') + (overflow > 0 ? `, and ${overflow} more` : '')
}

export function formatAlertChanges(columns: readonly PackageColumn[]): string {
  const [baselineColumn, ...candidates] = columns
  if (!baselineColumn!.document) {
    return `Alert changes: unavailable, the baseline ${baselineColumn!.label} was not found.`
  }
  if (baselineColumn!.pending) {
    return `Alert changes: unavailable, the baseline ${baselineColumn!.label} scan is pending.`
  }
  const baseline = alertSeverities(baselineColumn!.document)
  const lines = [`Alert changes vs baseline ${baselineColumn!.label}:`]
  for (const column of candidates) {
    if (!column.document) {
      lines.push(`${column.label}: not found`)
      continue
    }
    if (column.pending) {
      lines.push(`${column.label}: unavailable, scan pending`)
      continue
    }
    const changes = diffAlerts(baseline, alertSeverities(column.document))
    const parts: string[] = []
    if (changes.added.length) {
      parts.push(
        `  New: ${capList(changes.added.map(a => `${a.type} (${severityLabel(a.severity)})`))}`,
      )
    }
    if (changes.worse.length) {
      parts.push(
        `  Worse: ${capList(changes.worse.map(a => `${a.type} (${severityLabel(a.from)} -> ${severityLabel(a.to)})`))}`,
      )
    }
    if (changes.removed.length) {
      parts.push(
        `  Removed: ${capList(changes.removed.map(a => `${a.type} (${severityLabel(a.severity)})`))}`,
      )
    }
    lines.push(
      parts.length
        ? `${column.label}:\n${parts.join('\n')}`
        : `${column.label}: no new, removed or worse alerts`,
    )
  }
  return lines.join('\n')
}

export interface FileDiff {
  added: FileListEntry[]
  removed: FileListEntry[]
  changed: Array<{ before: FileListEntry; after: FileListEntry }>
  unchanged: number
}

// Files only; a changed file differs in hash, or in size when either side
// has no hash.
export function diffFileEntries(
  before: readonly FileListEntry[],
  after: readonly FileListEntry[],
): FileDiff {
  const beforeFiles = new Map(
    before.filter(entry => entry.type === 'file').map(e => [e.path, e]),
  )
  const afterFiles = new Map(
    after.filter(entry => entry.type === 'file').map(e => [e.path, e]),
  )
  const diff: FileDiff = { added: [], removed: [], changed: [], unchanged: 0 }
  for (const [path, entry] of afterFiles) {
    const previous = beforeFiles.get(path)
    if (!previous) {
      diff.added.push(entry)
    } else if (
      previous.hash && entry.hash
        ? previous.hash !== entry.hash
        : previous.size !== entry.size
    ) {
      diff.changed.push({ before: previous, after: entry })
    } else {
      diff.unchanged += 1
    }
  }
  for (const [path, entry] of beforeFiles) {
    if (!afterFiles.has(path)) {
      diff.removed.push(entry)
    }
  }
  const byPath = (left: { path: string }, right: { path: string }): number =>
    left.path.localeCompare(right.path)
  diff.added.sort(byPath)
  diff.removed.sort(byPath)
  diff.changed.sort((left, right) => byPath(left.after, right.after))
  return diff
}

function sizeOf(entry: FileListEntry): string {
  return entry.size === undefined ? '?' : formatSize(entry.size)
}

export function formatFileDiff(diff: FileDiff): string {
  const header = `File diff [1] -> [2]: ${diff.added.length} added, ${diff.removed.length} removed, ${diff.changed.length} changed, ${diff.unchanged} unchanged`
  const lines = [
    ...diff.added.map(entry => `+ ${entry.path}  ${sizeOf(entry)}`),
    ...diff.changed.map(
      ({ after, before }) =>
        `~ ${after.path}  ${sizeOf(before)} -> ${sizeOf(after)}`,
    ),
    ...diff.removed.map(entry => `- ${entry.path}  ${sizeOf(entry)}`),
  ]
  const shown = lines.slice(0, MAX_FILE_DIFF_LINES)
  if (lines.length > shown.length) {
    shown.push(
      `${lines.length - shown.length} more changed path(s) not shown. Use package_files on each version for the full trees.`,
    )
  }
  return shown.length ? `${header}\n${shown.join('\n')}` : header
}

async function diffFileLists(
  beforePurl: string,
  afterPurl: string,
  accessToken: string,
  userAgent: string | undefined,
): Promise<string> {
  try {
    const sdk = new SocketSdk(accessToken, {
      authScheme: 'bearer',
      // The batch request's host, so a debug or proxy setup sends both calls
      // to the same API.
      baseUrl: new URL('/v0/', SOCKET_PURL_ALERTS_URL).toString(),
      // One attempt: the agent decides whether to retry.
      retries: 0,
      userAgent: resolveMcpUserAgent(userAgent),
    })
    const [before, after] = await Promise.all([
      fetchFiles(sdk, beforePurl),
      fetchFiles(sdk, afterPurl),
    ])
    return formatFileDiff(diffFileEntries(before, after))
  } catch (e) {
    logger.warn({ tool: 'package_compare' }, 'file diff unavailable')
    return `File diff: unavailable. ${cleanText(errorMessage(e), 300)}`
  }
}

// `/v0/purl/file-list/{purl}` is undocumented, so a failure here degrades the
// file diff instead of failing the comparison.
async function fetchFiles(
  sdk: SocketSdk,
  purl: string,
): Promise<FileListEntry[]> {
  let result
  try {
    result = await sdk.getPurlFileList(purl)
  } catch (e) {
    // The SDK throws on a 5xx and keeps the response on the cause.
    if (e instanceof Error && e.cause instanceof ResponseError) {
      throw new UpstreamHttpError(
        e.cause.response.status,
        `file list for ${purl} failed [${e.cause.response.status}]`,
      )
    }
    throw e
  }
  if (!result.success) {
    throw new UpstreamHttpError(
      result.status,
      `file list for ${purl} failed [${result.status}]: ${result.error}`,
    )
  }
  return extractFileList(result.data as RawFileListResponse, {
    includeHashes: true,
  })
}
