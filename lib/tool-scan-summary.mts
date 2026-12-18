import { Type } from '@sinclair/typebox'

import { errorMessage } from '@socketsecurity/lib/errors/message'

import { logger } from './logger.mts'
import { fetchFullScanAlertCounts } from './full-scan-alerts.mts'
import {
  fetchFullScanMetadata,
  fetchLatestFullScanId,
  fetchRepository,
  fetchRepositoryList,
  pick,
} from './scans.mts'
import type { ScanApiConfig } from './scans.mts'
import { SOCKET_API_BASE_URL } from './server.mts'
import { scopeHint } from './tool-scopes.mts'
import type { ToolCallResult, ValidatedToolSpec } from './tool-types.mts'
import { resolveMcpUserAgent } from './user-agent.mts'
import { defineToolSchema } from './tool-validation.mts'
import { markUpstreamHttpOutcome } from './tool-outcome.mts'

export interface ScanSummaryArgs {
  org_slug: string
  repo_slug?: string | undefined
  workspace?: string | undefined
  branch?: string | undefined
  pull_request?: number | undefined
  commit_hash?: string | undefined
  scan_type?: string | undefined
  full_scan_id?: string | undefined
  include_alert_counts?: boolean | undefined
  page?: number | undefined
  per_page?: number | undefined
}

// One deadline for every upstream call of a tool call, under hosted MCP's
// 35-second budget for a POST. Alert counts are best effort inside it.
const SCAN_SUMMARY_DEADLINE_MS = 28_000

// The metadata fields worth an agent's context; the rest are URLs and CI
// details it can follow from `html_report_url`.
const SCAN_FIELDS = [
  'id',
  'repository_slug',
  'workspace',
  'branch',
  'commit_hash',
  'pull_request',
  'scan_type',
  'scan_state',
  'incomplete',
  'html_report_url',
  'created_at',
] as const

const REPO_FIELDS = [
  'id',
  'slug',
  'workspace',
  'name',
  'default_branch',
  'head_full_scan_id',
  'updated_at',
] as const

const scanSummarySchema = defineToolSchema(
  Type.Object(
    {
      org_slug: Type.String({
        description:
          'Organization slug, e.g. "my-org" (use the `organizations` tool to discover this)',
      }),
      repo_slug: Type.Optional(
        Type.String({
          description:
            "Repository slug. Without it (and without `full_scan_id`) the tool lists the org's repositories instead.",
        }),
      ),
      workspace: Type.Optional(
        Type.String({
          description:
            'Workspace of the repository, when the org has the same slug in several workspaces',
        }),
      ),
      branch: Type.Optional(
        Type.String({ description: 'Latest scan on this branch' }),
      ),
      pull_request: Type.Optional(
        Type.Integer({
          minimum: 0,
          description: 'Latest scan for this pull request number',
        }),
      ),
      commit_hash: Type.Optional(
        Type.String({ description: 'Latest scan of this commit' }),
      ),
      scan_type: Type.Optional(
        Type.String({
          description:
            'Scan type filter, e.g. socket, socket_tier1, socket_basics',
        }),
      ),
      full_scan_id: Type.Optional(
        Type.String({
          description: 'Summarize this full scan directly',
        }),
      ),
      include_alert_counts: Type.Optional(
        Type.Boolean({
          description:
            "Count the scan's alerts by severity and action (default true). Set false for metadata only, which is faster.",
        }),
      ),
      page: Type.Optional(
        Type.Integer({
          minimum: 1,
          description: 'Repository list page (when listing repositories)',
        }),
      ),
      per_page: Type.Optional(
        Type.Integer({
          minimum: 1,
          maximum: 100,
          description:
            'Repositories per page (default 30, max 100; when listing repositories)',
        }),
      ),
    },
    { additionalProperties: false },
  ),
)

export function defineScanSummaryTool(): ValidatedToolSpec {
  return {
    name: 'scan_summary',
    title: 'Scan Summary Tool',
    description:
      "Summarize the latest Socket full scan of a repository with the `scan_summary` tool. Requires `org_slug` — call the `organizations` tool first if you don't have it. Without `repo_slug` it lists the org's repositories (slug, default branch, head scan). With `repo_slug` it finds the repository's head scan, or the latest scan matching `branch`, `pull_request`, `commit_hash` or `scan_type`; pass `full_scan_id` to summarize one scan. Returns the scan's branch, commit, pull request, state, `incomplete` flag and report URL, plus alert counts by severity and action from the stored scan result (alerts ignored by policy are not counted). Counts describe that scan, not the dashboard's live alert list; use the `alerts` tool for individual alerts.",
    ...scanSummarySchema,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    },
    async handler(rawArgs, extra) {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- MCP SDK hands tool args over as an untyped record; the tool's inputSchema constrains the shape and the handler validates fields at runtime.
      const args = rawArgs as unknown as ScanSummaryArgs
      logger.info({ tool: 'scan_summary' }, 'tool invoked')
      const config: ScanApiConfig = {
        baseUrl: SOCKET_API_BASE_URL,
        authToken: extra.accessToken,
        userAgent: resolveMcpUserAgent(extra.userAgent),
        signal: AbortSignal.timeout(SCAN_SUMMARY_DEADLINE_MS),
      }
      try {
        const data = await summarize(config, args)
        return {
          __proto__: null,
          content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
        }
      } catch (e) {
        const errorMsg = `Error summarizing scans for ${args.org_slug}: ${errorMessage(e)}${scopeHint(e, 'scan_summary')}`
        logger.error({ tool: 'scan_summary' }, 'upstream request failed')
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

async function summarize(
  config: ScanApiConfig,
  args: ScanSummaryArgs,
): Promise<Record<string, unknown>> {
  const org = args.org_slug
  if (!args.repo_slug && !args.full_scan_id) {
    const list = await fetchRepositoryList(config, org, {
      page: args.page,
      per_page: args.per_page,
      workspace: args.workspace,
    })
    return {
      repositories: list.results.map(repo => pick(repo, REPO_FIELDS)),
      nextPage: list.nextPage ?? null,
    }
  }

  const scanId = args.full_scan_id ?? (await findScanId(config, args))
  if (!scanId) {
    return {
      scan: null,
      message: 'No full scan matches these filters.',
    }
  }
  const metadata = await fetchFullScanMetadata(config, org, scanId)
  const summary: Record<string, unknown> = { scan: pick(metadata, SCAN_FIELDS) }
  if (args.include_alert_counts !== false) {
    try {
      const counts = await fetchFullScanAlertCounts(config, org, scanId)
      if (counts.ok) {
        summary['alert_counts'] = counts.counts
      } else {
        summary['alert_counts'] = null
        summary['alert_counts_unavailable'] = counts.reason
      }
    } catch (e) {
      // The metadata stands on its own; say why the counts are missing.
      summary['alert_counts'] = null
      summary['alert_counts_unavailable'] = config.signal?.aborted
        ? 'timed out counting alerts; retry with include_alert_counts=false for metadata only'
        : errorMessage(e)
    }
  }
  return summary
}

// With only a repository, its head scan (the default branch's latest);
// with any filter, the latest scan matching it.
async function findScanId(
  config: ScanApiConfig,
  args: ScanSummaryArgs,
): Promise<string | undefined> {
  // Callers check repo_slug before getting here.
  const repo = args.repo_slug ?? ''
  const filtered =
    args.branch !== undefined ||
    args.pull_request !== undefined ||
    args.commit_hash !== undefined ||
    args.scan_type !== undefined
  if (!filtered) {
    const repository = await fetchRepository(
      config,
      args.org_slug,
      repo,
      args.workspace,
    )
    if (repository.head_full_scan_id) {
      return repository.head_full_scan_id
    }
  }
  return await fetchLatestFullScanId(config, args.org_slug, {
    repo,
    workspace: args.workspace,
    branch: args.branch,
    pull_request: args.pull_request,
    commit_hash: args.commit_hash,
    scan_type: args.scan_type,
  })
}
