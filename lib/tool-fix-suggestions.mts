/**
 * @file The `fix_suggestions` tool: starts a Socket fix computation for a
 *   repository, full scan or manifest tarball, polls it within a time budget,
 *   and returns which upgrades fix each vulnerability. A computation that
 *   outlives the budget comes back as its id, and a later call with that
 *   `computation_id` resumes it with GETs only, which cost no quota.
 */

import { setTimeout as sleep } from 'node:timers/promises'

import { Type } from '@sinclair/typebox'
import type {
  FixAdvisoryDetails,
  FixComputationStatus,
  FixDetail,
  OrgFixComputationData,
  OrgFixesData,
  OrgFixesOptions,
  OrgFixesTarget,
  PackageFix,
  VulnerableFixArtifact,
} from '@socketsecurity/sdk'

import { errorMessage } from '@socketsecurity/lib/errors/message'

import { getFixComputation, startFixComputation } from './fixes.mts'
import type { FixesClientConfig } from './fixes.mts'
import { logger } from './logger.mts'
import { SOCKET_API_BASE_URL } from './server.mts'
import { markUpstreamHttpOutcome, UpstreamHttpError } from './tool-outcome.mts'
import type {
  ToolCallResult,
  ToolValidationIssue,
  ValidatedToolSpec,
} from './tool-types.mts'
import { defineToolSchema } from './tool-validation.mts'
import { resolveMcpUserAgent } from './user-agent.mts'

// Hosted MCP gives a tool call 35 seconds before it answers with an error,
// and that error would lose the computation id. 25 seconds leaves room for
// the start request and the last status read.
export const MAX_WAIT_SECONDS = 25
export const DEFAULT_WAIT_SECONDS = 20
// Waits between status reads, in milliseconds. The last one repeats.
const POLL_DELAYS_MS = [1000, 2000, 3000, 5000]
// The time a status read needs. The loop starts no wait that would leave less
// than this before the deadline.
const STATUS_READ_RESERVE_MS = 3000
// Every request is cut off this long after the wait ends, and never sooner
// than MIN_REQUEST_BUDGET_MS after the call starts, so a short wait still
// gives the start request time to answer.
const MIN_REQUEST_BUDGET_MS = 10_000
// Results list at most this many vulnerabilities; the rest are counted.
export const MAX_LISTED_VULNERABILITIES = 50
const MAX_ADVISORY_DESCRIPTION_LENGTH = 300
const MAX_VULNERABILITY_IDS = 100

const TARGET_FIELDS = ['repo_slug', 'full_scan_id', 'tar_hash'] as const
const START_FIELDS = [
  ...TARGET_FIELDS,
  'vulnerability_ids',
  'allow_major_updates',
  'minimum_release_age',
  'include_details',
  'include_responsible_direct_dependencies',
] as const

const fixSuggestionsSchema = defineToolSchema(
  Type.Object(
    {
      org_slug: Type.String({
        minLength: 1,
        description:
          'Organization slug, e.g. "my-org" (use the `organizations` tool to discover this)',
      }),
      repo_slug: Type.Optional(
        Type.String({
          minLength: 1,
          description:
            'Repository to fix, e.g. "my-repo" or "my-github-org/my-repo". Uses the latest scan on the default branch. The usual target.',
        }),
      ),
      full_scan_id: Type.Optional(
        Type.String({
          minLength: 1,
          description: 'ID of the full scan to fix, instead of repo_slug.',
        }),
      ),
      tar_hash: Type.Optional(
        Type.String({
          minLength: 1,
          description:
            'Hash of a manifest tarball uploaded to Socket, instead of repo_slug.',
        }),
      ),
      vulnerability_ids: Type.Optional(
        Type.Array(
          Type.String({
            pattern: '^(?:GHSA(?:-[0-9A-Za-z]{4}){3}|CVE-\\d{4}-\\d{4,}|\\*)$',
          }),
          {
            minItems: 1,
            maxItems: MAX_VULNERABILITY_IDS,
            description:
              'GHSA or CVE IDs to fix, e.g. ["GHSA-xxxx-xxxx-xxxx", "CVE-2024-12345"], or ["*"] for every vulnerability. Required when starting a computation.',
          },
        ),
      ),
      allow_major_updates: Type.Optional(
        Type.Boolean({
          description:
            'Allow fixes that need a major version upgrade (default false).',
        }),
      ),
      minimum_release_age: Type.Optional(
        Type.String({
          minLength: 1,
          maxLength: 16,
          description:
            'Only suggest versions released at least this long ago, e.g. "1h", "2d", "1w".',
        }),
      ),
      include_details: Type.Optional(
        Type.Boolean({
          description: 'Include advisory details for each vulnerability.',
        }),
      ),
      include_responsible_direct_dependencies: Type.Optional(
        Type.Boolean({
          description:
            'Include the direct dependencies that pull in each vulnerable package and the versions that fix them.',
        }),
      ),
      computation_id: Type.Optional(
        Type.String({
          minLength: 1,
          maxLength: 64,
          description:
            'Resume a computation an earlier call returned. Pass only org_slug, computation_id and optionally wait_seconds. Resuming costs no quota.',
        }),
      ),
      wait_seconds: Type.Optional(
        Type.Integer({
          minimum: 0,
          maximum: MAX_WAIT_SECONDS,
          description: `Seconds to wait for the result before returning the computation id (default ${DEFAULT_WAIT_SECONDS}, max ${MAX_WAIT_SECONDS}).`,
        }),
      ),
    },
    { additionalProperties: false },
  ),
  validateFixSuggestionsArgs,
)

export interface FixSuggestionsArgs {
  org_slug: string
  repo_slug?: string | undefined
  full_scan_id?: string | undefined
  tar_hash?: string | undefined
  vulnerability_ids?: string[] | undefined
  allow_major_updates?: boolean | undefined
  minimum_release_age?: string | undefined
  include_details?: boolean | undefined
  include_responsible_direct_dependencies?: boolean | undefined
  computation_id?: string | undefined
  wait_seconds?: number | undefined
}

// Seams for tests: the clock, the wait between status reads, and the API.
export interface FixSuggestionsToolOptions {
  baseUrl?: string | undefined
  now?: (() => number) | undefined
  sleep?: ((ms: number, signal: AbortSignal) => Promise<void>) | undefined
}

export function defineFixSuggestionsTool(
  options?: FixSuggestionsToolOptions | undefined,
): ValidatedToolSpec {
  const opts = { __proto__: null, ...options } as FixSuggestionsToolOptions
  const now = opts.now ?? Date.now
  const wait =
    opts.sleep ??
    ((ms: number, signal: AbortSignal) =>
      sleep(ms, undefined, { signal }).then(() => undefined))
  return {
    name: 'fix_suggestions',
    title: 'Fix Suggestions Tool',
    description:
      "Find the package upgrades that fix known vulnerabilities in a Socket-scanned project with the `fix_suggestions` tool. Requires `org_slug` (call `organizations` first if you don't have it), exactly one of `repo_slug`, `full_scan_id` or `tar_hash`, and `vulnerability_ids` (GHSA/CVE IDs, or [\"*\"] for all). For each vulnerability it returns fixFound, partialFixFound, noFixAvailable, fixNotApplicable or errorComputingFix, with the fixes (purl, fixedVersion, manifestFiles, updateType) and the reasons a package can't be fixed. Starting a computation costs 10 Socket API quota units and an organization can run at most 10 at once. If the result isn't ready within `wait_seconds`, the tool returns a `computation_id`: call it again with only `org_slug` and that `computation_id` to resume, which costs no quota. The tool only reads the project; it changes no files.",
    ...fixSuggestionsSchema,
    annotations: {
      // Starting a computation creates server-side state and spends quota,
      // but never changes the project, and a repeated start of a running
      // computation joins it.
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    async handler(rawArgs, extra) {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- MCP SDK hands tool args over as an untyped record; validateInput has already checked it against the schema and validateFixSuggestionsArgs.
      const args = rawArgs as unknown as FixSuggestionsArgs
      logger.info({ tool: 'fix_suggestions' }, 'tool invoked')
      const waitMs = (args.wait_seconds ?? DEFAULT_WAIT_SECONDS) * 1000
      const deadline = now() + waitMs
      // Cuts off a request still running past the deadline (plus the time a
      // status read needs), or when the client cancels the call.
      const requestBudgetMs = Math.max(
        waitMs + STATUS_READ_RESERVE_MS,
        MIN_REQUEST_BUDGET_MS,
      )
      const budgetSignal = AbortSignal.timeout(requestBudgetMs)
      const signal = extra.signal
        ? AbortSignal.any([extra.signal, budgetSignal])
        : budgetSignal
      const client: FixesClientConfig = {
        baseUrl: opts.baseUrl ?? SOCKET_API_BASE_URL,
        authToken: extra.accessToken,
        userAgent: resolveMcpUserAgent(extra.userAgent),
        signal,
        timeout: requestBudgetMs,
      }
      const orgSlug = args.org_slug

      let computationId = args.computation_id
      let status: FixComputationStatus | undefined
      let computation: OrgFixComputationData | undefined
      const resuming = computationId !== undefined
      try {
        if (computationId === undefined) {
          const started = await startFixComputation(
            client,
            orgSlug,
            toStartOptions(args),
          )
          computationId = started.id
          status = started.status
          if (isTerminal(status)) {
            // A finished computation's result comes from the status read.
            computation = await getFixComputation(
              client,
              orgSlug,
              computationId,
            )
            status = computation.status
          }
        } else {
          computation = await getFixComputation(client, orgSlug, computationId)
          status = computation.status
        }
      } catch (e) {
        return upstreamError(
          e,
          orgSlug,
          computationId,
          resuming ? 'resume' : 'start',
        )
      }

      for (let attempt = 0; !isTerminal(status); attempt += 1) {
        const delay =
          POLL_DELAYS_MS[Math.min(attempt, POLL_DELAYS_MS.length - 1)] ?? 0
        if (
          signal.aborted ||
          now() + delay + STATUS_READ_RESERVE_MS > deadline
        ) {
          break
        }
        try {
          await wait(delay, signal)
          computation = await getFixComputation(client, orgSlug, computationId)
          status = computation.status
        } catch (e) {
          // A status read that fails after the start still leaves a
          // computation running upstream. 4xx answers are about this
          // computation; anything else ends the wait and hands back the id.
          if (
            e instanceof UpstreamHttpError &&
            e.status >= 400 &&
            e.status < 500 &&
            e.status !== 429
          ) {
            return upstreamError(e, orgSlug, computationId, 'resume')
          }
          logger.warn(
            { tool: 'fix_suggestions' },
            'status read interrupted; returning computation id',
          )
          break
        }
      }

      if (status === 'succeeded') {
        return textResult(
          formatSucceeded(
            computationId,
            computation?.result ?? { fixDetails: {} },
          ),
        )
      }
      if (status === 'failed') {
        return {
          __proto__: null,
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  computation_id: computationId,
                  status,
                  failure_reason: computation?.failureReason,
                  failure_detail: computation?.failureDetail,
                  message:
                    'The fix computation failed. Start a new one with the same inputs (costs 10 quota units).',
                },
                null,
                2,
              ),
            },
          ],
          isError: true,
        }
      }
      return textResult({
        computation_id: computationId,
        status,
        ...(computation?.createdAt
          ? { created_at: computation.createdAt }
          : {}),
        message: `Still computing. Call fix_suggestions again with org_slug "${orgSlug}" and computation_id "${computationId}" to get the result; resuming costs no quota.`,
      })
    },
  }
}

export function validateFixSuggestionsArgs(
  args: Omit<FixSuggestionsArgs, 'org_slug'> & { org_slug: string },
): ToolValidationIssue[] {
  const issues: ToolValidationIssue[] = []
  if (args.computation_id !== undefined) {
    for (const field of START_FIELDS) {
      if (args[field] !== undefined) {
        issues.push({
          path: `/${field}`,
          reason: 'not allowed with computation_id',
        })
      }
    }
    return issues
  }
  const targets = TARGET_FIELDS.filter(field => args[field] !== undefined)
  if (targets.length === 0) {
    issues.push({
      path: '/repo_slug',
      reason: 'one of repo_slug, full_scan_id or tar_hash is required',
    })
  } else if (targets.length > 1) {
    for (const field of targets.slice(1)) {
      issues.push({
        path: `/${field}`,
        reason: `only one of repo_slug, full_scan_id or tar_hash is allowed`,
      })
    }
  }
  const ids = args.vulnerability_ids
  if (ids === undefined) {
    issues.push({ path: '/vulnerability_ids', reason: 'required field' })
  } else if (ids.includes('*') && ids.length > 1) {
    issues.push({
      path: '/vulnerability_ids',
      reason: '"*" must be the only entry',
    })
  }
  return issues
}

// The SDK options for a start. `allow_major_updates` is always sent: the API
// marks it required, and an explicit `false` keeps major upgrades opt-in.
function toStartOptions(args: FixSuggestionsArgs): OrgFixesOptions {
  // validateFixSuggestionsArgs guarantees exactly one target.
  const target: OrgFixesTarget =
    args.repo_slug !== undefined
      ? { repo_slug: args.repo_slug }
      : args.full_scan_id !== undefined
        ? { full_scan_id: args.full_scan_id }
        : { tar_hash: args.tar_hash ?? '' }
  return {
    ...target,
    vulnerability_ids: (args.vulnerability_ids ?? []).join(','),
    allow_major_updates: args.allow_major_updates ?? false,
    ...(args.minimum_release_age !== undefined
      ? { minimum_release_age: args.minimum_release_age }
      : {}),
    ...(args.include_details !== undefined
      ? { include_details: args.include_details }
      : {}),
    ...(args.include_responsible_direct_dependencies !== undefined
      ? {
          include_responsible_direct_dependencies:
            args.include_responsible_direct_dependencies,
        }
      : {}),
  }
}

function isTerminal(status: FixComputationStatus | undefined): boolean {
  return status === 'succeeded' || status === 'failed'
}

function textResult(value: unknown): ToolCallResult {
  return {
    __proto__: null,
    content: [{ type: 'text', text: JSON.stringify(value, null, 2) }],
  } as ToolCallResult
}

type FixType = FixDetail['type']

// A compact view of a finished computation: counts per result type, then one
// entry per vulnerability with the fields an agent acts on. Byte offsets,
// ancestor trees and dependency chains stay out.
export function formatSucceeded(
  computationId: string,
  result: OrgFixesData,
): Record<string, unknown> {
  const entries = Object.entries(result.fixDetails)
  const summary: Partial<Record<FixType, number>> = {}
  for (const [, detail] of entries) {
    summary[detail.type] = (summary[detail.type] ?? 0) + 1
  }
  const listed = entries.slice(0, MAX_LISTED_VULNERABILITIES)
  return {
    computation_id: computationId,
    status: 'succeeded',
    summary,
    vulnerabilities: listed.map(([id, detail]) => formatDetail(id, detail)),
    ...(entries.length > listed.length
      ? {
          truncated: {
            shown: listed.length,
            total: entries.length,
            message:
              'Pass specific vulnerability_ids to see the vulnerabilities left out.',
          },
        }
      : {}),
  }
}

function formatDetail(id: string, detail: FixDetail): Record<string, unknown> {
  const { value } = detail
  const base: Record<string, unknown> = {
    id,
    type: detail.type,
    ghsa: value.ghsa,
    cve: value.cve,
    ...(value.advisoryDetails
      ? { advisory: formatAdvisory(value.advisoryDetails) }
      : {}),
  }
  switch (value.type) {
    case 'fixFound':
      return {
        ...base,
        fixes: value.fixDetails.fixes.map(formatFix),
        ...responsibleDirectDependencies(
          value.fixDetails.responsibleDirectDependencies,
        ),
      }
    case 'partialFixFound':
      return {
        ...base,
        fixes: value.fixDetails.fixes.map(formatFix),
        unfixable: value.fixDetails.unfixablePurls.map(formatVulnerable),
        ...responsibleDirectDependencies(
          value.fixDetails.responsibleDirectDependencies,
        ),
      }
    case 'noFixAvailable':
    case 'fixNotApplicable':
      return {
        ...base,
        vulnerable: value.vulnerableArtifacts.map(formatVulnerable),
      }
    case 'errorComputingFix':
      return { ...base, message: value.message }
    default:
      return base
  }
}

function formatFix(fix: PackageFix): Record<string, unknown> {
  return {
    purl: fix.purl,
    fixedVersion: fix.fixedVersion,
    updateType: fix.updateType,
    manifestFiles: fix.manifestFiles,
    direct: fix.direct,
    dev: fix.dev,
  }
}

function formatVulnerable(
  artifact: VulnerableFixArtifact,
): Record<string, unknown> {
  return {
    purl: artifact.purl,
    manifestFiles: artifact.manifestFiles,
    ...(artifact.reasons?.length ? { reasons: artifact.reasons } : {}),
    ...(artifact.withheldFix ? { withheldFix: artifact.withheldFix } : {}),
  }
}

function formatAdvisory(details: FixAdvisoryDetails): Record<string, unknown> {
  const description = details.description ?? undefined
  return {
    ...(details.title ? { title: details.title } : {}),
    ...(details.severity ? { severity: details.severity } : {}),
    ...(details.kev !== undefined ? { kev: details.kev } : {}),
    ...(typeof details.epss === 'number' ? { epss: details.epss } : {}),
    ...(details.cwes?.length ? { cwes: details.cwes } : {}),
    ...(description
      ? {
          description:
            description.length > MAX_ADVISORY_DESCRIPTION_LENGTH
              ? `${description.slice(0, MAX_ADVISORY_DESCRIPTION_LENGTH)}…`
              : description,
        }
      : {}),
  }
}

function responsibleDirectDependencies(
  value: unknown,
): Record<string, unknown> {
  return value ? { responsibleDirectDependencies: value } : {}
}

// Turn an upstream failure into an error result that says what to do next.
function upstreamError(
  error: unknown,
  orgSlug: string,
  computationId: string | undefined,
  phase: 'start' | 'resume',
): ToolCallResult {
  const detail = errorMessage(error)
  let text: string
  if (error instanceof UpstreamHttpError && error.status === 429) {
    if (phase === 'resume') {
      text = `Socket rate-limited the status read for fix computation ${computationId}. Wait a moment, then call fix_suggestions again with org_slug "${orgSlug}" and computation_id "${computationId}". (${detail})`
    } else if (/pending or running|active/iu.test(detail)) {
      text = `Organization "${orgSlug}" already has the maximum of 10 fix computations pending or running. Wait for one to finish, or resume one you started with its computation_id (resuming costs no quota), then try again. (${detail})`
    } else {
      text = `Socket API quota for organization "${orgSlug}" is too low to start a fix computation, which costs 10 units. Wait for the quota to refill, then try again. (${detail})`
    }
  } else if (error instanceof UpstreamHttpError && error.status === 403) {
    text = `Socket refused the fix computation for organization "${orgSlug}". The token needs the \`fixes:list\` scope and access to the repository; if you signed in with OAuth, sign in again to grant \`fixes:list\`. Organizations that limit OAuth tokens to granted repositories don't accept tar_hash. (${detail})`
  } else if (
    error instanceof UpstreamHttpError &&
    error.status === 404 &&
    phase === 'resume'
  ) {
    text = `No fix computation "${computationId}" in organization "${orgSlug}". Start a new one with the target and vulnerability_ids. (${detail})`
  } else {
    text =
      phase === 'start'
        ? `Error starting a fix computation for ${orgSlug}: ${detail}`
        : `Error reading fix computation ${computationId} for ${orgSlug}: ${detail}`
  }
  logger.error({ tool: 'fix_suggestions' }, 'upstream request failed')
  return markUpstreamHttpOutcome(
    { __proto__: null, content: [{ type: 'text', text }], isError: true },
    error,
  )
}
