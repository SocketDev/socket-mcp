import { Type } from '@sinclair/typebox'

import { errorMessage } from '@socketsecurity/lib/errors/message'
import { isPlainObject } from '@socketsecurity/lib-stable/objects/predicates'

import { logger } from './logger.mts'
import { fetchDiffScan, fetchDiffScanList, pick } from './scans.mts'
import type { ScanApiConfig } from './scans.mts'
import { SOCKET_API_BASE_URL } from './server.mts'
import { scopeHint } from './tool-scopes.mts'
import type { ToolCallResult, ValidatedToolSpec } from './tool-types.mts'
import { resolveMcpUserAgent } from './user-agent.mts'
import { defineToolSchema } from './tool-validation.mts'
import { markToolOutcome, markUpstreamHttpOutcome } from './tool-outcome.mts'

export interface DiffScanArgs {
  org_slug: string
  diff_scan_id?: string | undefined
  repository_id?: string | undefined
  before_full_scan_id?: string | undefined
  after_full_scan_id?: string | undefined
  per_page?: number | undefined
  cursor?: string | undefined
}

// Under hosted MCP's 35-second budget for a POST.
const DIFF_SCAN_DEADLINE_MS = 28_000
// Artifacts listed per change group, and alerts listed per artifact. Counts
// stay exact; `truncated` says a list was cut.
const MAX_ARTIFACTS_PER_GROUP = 100
const MAX_ALERTS_PER_ARTIFACT = 20
const ARTIFACT_GROUPS = ['added', 'removed', 'updated', 'replaced'] as const

const SCAN_REF_FIELDS = [
  'id',
  'repository_slug',
  'branch',
  'commit_hash',
  'pull_request',
] as const

const LIST_FIELDS = [
  'id',
  'repository_id',
  'before_full_scan_id',
  'after_full_scan_id',
  'description',
  'created_at',
  'html_url',
  'has_cached_result',
] as const

const diffScanSchema = defineToolSchema(
  Type.Object(
    {
      org_slug: Type.String({
        description:
          'Organization slug, e.g. "my-org" (use the `organizations` tool to discover this)',
      }),
      diff_scan_id: Type.Optional(
        Type.String({
          minLength: 1,
          description:
            'Diff scan to read. Without it the tool lists diff scans instead.',
        }),
      ),
      repository_id: Type.Optional(
        Type.String({
          minLength: 1,
          description:
            'List only diff scans of this repository ID (the `id` from `scan_summary`)',
        }),
      ),
      before_full_scan_id: Type.Optional(
        Type.String({
          minLength: 1,
          description: 'List only diff scans with this base full scan',
        }),
      ),
      after_full_scan_id: Type.Optional(
        Type.String({
          minLength: 1,
          description: 'List only diff scans with this head full scan',
        }),
      ),
      per_page: Type.Optional(
        Type.Integer({
          minimum: 1,
          maximum: 100,
          description: 'Diff scans per page (default 20, max 100)',
        }),
      ),
      cursor: Type.Optional(
        Type.String({
          description:
            'Pagination cursor — the `endCursor` from a previous list response',
        }),
      ),
    },
    { additionalProperties: false },
  ),
)

export function defineDiffScanTool(): ValidatedToolSpec {
  return {
    name: 'diff_scan',
    title: 'Diff Scan Tool',
    description:
      'Read Socket diff scans, which compare two full scans of a repository (for example a pull request against its base), with the `diff_scan` tool. Requires `org_slug` — call the `organizations` tool first if you don\'t have it. Without `diff_scan_id` it lists diff scans, filtered by `repository_id`, `before_full_scan_id` or `after_full_scan_id`, newest first; pass the previous response\'s `endCursor` as `cursor` for the next page. With `diff_scan_id` it returns the packages added, removed, updated and replaced, each with its alerts (alerts ignored by policy are left out), up to 100 per group with exact counts. It reads only stored results: a diff with none returns `status: "not_cached"`. Read-only: it never creates or computes diff scans.',
    ...diffScanSchema,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    },
    async handler(rawArgs, extra) {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- MCP SDK hands tool args over as an untyped record; the tool's inputSchema constrains the shape and the handler validates fields at runtime.
      const args = rawArgs as unknown as DiffScanArgs
      logger.info({ tool: 'diff_scan' }, 'tool invoked')
      const config: ScanApiConfig = {
        baseUrl: SOCKET_API_BASE_URL,
        authToken: extra.accessToken,
        userAgent: resolveMcpUserAgent(extra.userAgent),
        signal: AbortSignal.timeout(DIFF_SCAN_DEADLINE_MS),
      }
      const listOnly = (
        [
          'repository_id',
          'before_full_scan_id',
          'after_full_scan_id',
          'per_page',
          'cursor',
        ] as const
      ).filter(name => args[name] !== undefined)
      if (args.diff_scan_id && listOnly.length) {
        return markToolOutcome(
          {
            __proto__: null,
            content: [
              {
                type: 'text',
                text: `Invalid tool arguments: diff_scan_id reads one diff scan; drop ${listOnly.join(', ')}.`,
              },
            ],
            isError: true,
          } satisfies ToolCallResult,
          'invalid',
        )
      }
      try {
        const data = args.diff_scan_id
          ? await readDiffScan(config, args.org_slug, args.diff_scan_id)
          : await listDiffScans(config, args)
        return {
          __proto__: null,
          content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
        }
      } catch (e) {
        const errorMsg = `Error fetching diff scans for ${args.org_slug}: ${errorMessage(e)}${scopeHint(e, 'diff_scan')}`
        logger.error({ tool: 'diff_scan' }, 'upstream request failed')
        return markUpstreamHttpOutcome(
          {
            __proto__: null,
            content: [{ type: 'text', text: errorMsg }],
            isError: true,
          } satisfies ToolCallResult,
          e,
        )
      }
    },
  }
}

// Reduce one diff artifact to its package identity and visible alerts.
export function compactDiffArtifact(
  artifact: unknown,
): Record<string, unknown> {
  const source = isPlainObject(artifact) ? artifact : {}
  const alerts = (Array.isArray(source['alerts']) ? source['alerts'] : [])
    .filter(isPlainObject)
    .filter(alert => alert['action'] !== 'ignore')
  return {
    ...pick(source, ['type', 'namespace', 'name', 'version']),
    alerts: alerts
      .slice(0, MAX_ALERTS_PER_ARTIFACT)
      .map(alert => pick(alert, ['type', 'severity', 'action'])),
    ...(alerts.length > MAX_ALERTS_PER_ARTIFACT
      ? { alerts_total: alerts.length }
      : {}),
  }
}

async function listDiffScans(
  config: ScanApiConfig,
  args: DiffScanArgs,
): Promise<Record<string, unknown>> {
  const data = await fetchDiffScanList(config, args.org_slug, {
    ...(args.repository_id ? { repository_id: args.repository_id } : {}),
    ...(args.before_full_scan_id
      ? { before_full_scan_id: args.before_full_scan_id }
      : {}),
    ...(args.after_full_scan_id
      ? { after_full_scan_id: args.after_full_scan_id }
      : {}),
    per_page: args.per_page ?? 20,
    ...(args.cursor ? { startAfterCursor: args.cursor } : {}),
  })
  const body = isPlainObject(data) ? data : {}
  const results = Array.isArray(body['results']) ? body['results'] : []
  return {
    results: results
      .filter(isPlainObject)
      .map(result => pick(result, LIST_FIELDS)),
    endCursor: body['endCursor'] ?? null,
  }
}

async function readDiffScan(
  config: ScanApiConfig,
  orgSlug: string,
  diffScanId: string,
): Promise<Record<string, unknown>> {
  const result = await fetchDiffScan(config, orgSlug, diffScanId)
  if (result.status === 'not_cached') {
    return {
      status: 'not_cached',
      id: result.id,
      message:
        'Socket has no stored result for this diff scan, and this read-only tool does not start one.',
    }
  }
  // A 200 without artifacts is not an empty diff: say so rather than report
  // zero changes.
  const diff = isPlainObject(result.data) ? result.data['diff_scan'] : undefined
  if (!isPlainObject(diff) || !isPlainObject(diff['artifacts'])) {
    throw new Error('Diff scan response is missing its artifacts.')
  }
  const artifacts = diff['artifacts']
  const counts: Record<string, number> = {}
  const groups: Record<string, unknown[]> = {}
  let truncated = false
  for (const group of ARTIFACT_GROUPS) {
    const list = Array.isArray(artifacts[group]) ? artifacts[group] : []
    counts[group] = list.length
    groups[group] = list
      .slice(0, MAX_ARTIFACTS_PER_GROUP)
      .map(compactDiffArtifact)
    truncated ||= list.length > MAX_ARTIFACTS_PER_GROUP
  }
  return {
    status: 'ready',
    ...pick(diff, ['id', 'repository_id', 'description', 'html_url']),
    before_full_scan: isPlainObject(diff['before_full_scan'])
      ? pick(diff['before_full_scan'], SCAN_REF_FIELDS)
      : null,
    after_full_scan: isPlainObject(diff['after_full_scan'])
      ? pick(diff['after_full_scan'], SCAN_REF_FIELDS)
      : null,
    incomplete: diff['incomplete'] ?? false,
    counts,
    truncated,
    artifacts: groups,
  }
}
