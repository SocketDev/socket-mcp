import { Type } from '@sinclair/typebox'

import { errorMessage } from '@socketsecurity/lib/errors/message'

import { logger } from './logger.mts'
import { SOCKET_API_BASE_URL } from './server.mts'
import { fetchThreatFeed } from './threat-feed.mts'
import type { ValidatedToolSpec } from './tool-types.mts'
import { resolveMcpUserAgent } from './user-agent.mts'
import { defineToolSchema } from './tool-validation.mts'
import { markUpstreamHttpOutcome, UpstreamHttpError } from './tool-outcome.mts'

// Optional keys are absent, never undefined: the handler forwards them to the
// API as query parameters, where undefined would arrive as the string
// "undefined".
export interface ThreatFeedArgs {
  org_slug: string
  filter?: string
  ecosystem?: string
  name?: string
  version?: string
  is_human_reviewed?: boolean
  sort?: 'id' | 'created_at' | 'updated_at'
  direction?: 'asc' | 'desc'
  updated_after?: string
  created_after?: string
  per_page?: number
  cursor?: string
}

const threatFeedSchema = defineToolSchema(
  Type.Object(
    {
      org_slug: Type.String({
        description:
          'Organization slug, e.g. "my-org" (use the `organizations` tool to discover this)',
      }),
      filter: Type.Optional(
        Type.String({
          description:
            'Threat category filter (default `mal`). Supported values: `mal` (malware, including possible malware), `vuln` (vulnerability), `typo` (typosquat, including possible typosquat), `anom` (anomaly), `spy` (telemetry), `obf` (obfuscated code), `dual` (dual-use tool), `joke` (protestware or joke package), `tp` (all confirmed true positives), `fp` (false positive), `u` (unreviewed), `c` (classified)',
        }),
      ),
      ecosystem: Type.Optional(
        Type.String({
          description:
            'Ecosystem filter, e.g. npm, pypi, gem, maven, golang, nuget, cargo, chrome, openvsx, vscode, huggingface',
        }),
      ),
      name: Type.Optional(
        Type.String({ description: 'Filter by package name' }),
      ),
      version: Type.Optional(
        Type.String({ description: 'Filter by package version' }),
      ),
      is_human_reviewed: Type.Optional(
        Type.Boolean({
          description: 'Only return human-reviewed items (default false)',
        }),
      ),
      sort: Type.Optional(
        Type.Union(
          [
            Type.Literal('id'),
            Type.Literal('created_at'),
            Type.Literal('updated_at'),
          ],
          { description: 'Sort field (default `updated_at`)' },
        ),
      ),
      direction: Type.Optional(
        Type.Union([Type.Literal('asc'), Type.Literal('desc')], {
          description: 'Sort direction (default `desc`)',
        }),
      ),
      updated_after: Type.Optional(
        Type.String({
          description: 'ISO timestamp; only return items updated after this',
        }),
      ),
      created_after: Type.Optional(
        Type.String({
          description: 'ISO timestamp; only return items created after this',
        }),
      ),
      per_page: Type.Optional(
        Type.Integer({
          minimum: 1,
          maximum: 100,
          description: 'Results per page (default 30, max 100)',
        }),
      ),
      cursor: Type.Optional(
        Type.String({
          description:
            'Pagination cursor — the `endCursor` from a previous response',
        }),
      ),
    },
    { additionalProperties: false },
  ),
)

export function defineThreatFeedTool(): ValidatedToolSpec {
  return {
    name: 'threat_feed',
    title: 'Threat Feed Tool',
    description:
      "Look up items in the Socket organization threat feed with the `threat_feed` tool. Requires `org_slug` — call the `organizations` tool first if you don't have it. Returns recently flagged packages (malware, typosquats, obfuscated code, etc.) along with an `endCursor` for pagination. Use `filter` to narrow the threat category (default `mal` for malware), `ecosystem` to scope to a registry, or `name`/`version` to look up a specific package. Pass the previous response's `endCursor` as `cursor` to fetch the next page.",
    ...threatFeedSchema,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: true,
    },
    async handler(rawArgs, extra) {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- MCP SDK hands tool args over as an untyped record; the tool's inputSchema constrains the shape and the handler validates fields at runtime.
      const args = rawArgs as unknown as ThreatFeedArgs
      logger.info({ tool: 'threat_feed' }, 'tool invoked')
      // The tool's argument names are the API's query names, except `cursor`.
      const { org_slug, cursor, ...query } = args
      try {
        const data = await fetchThreatFeed({
          baseUrl: SOCKET_API_BASE_URL,
          orgSlug: org_slug,
          userAgent: resolveMcpUserAgent(extra.userAgent),
          authToken: extra.accessToken,
          query: cursor ? { ...query, startAfterCursor: cursor } : query,
        })
        return {
          __proto__: null,
          content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
        }
      } catch (e) {
        // Socket returns 403 with details.code threat_feed_not_entitled when
        // the org lacks Threat Feed. That is an entitlement denial, not a
        // missing OAuth scope and not a service error.
        const errorMsg =
          e instanceof UpstreamHttpError &&
          e.status === 403 &&
          e.message.includes('threat_feed_not_entitled')
            ? `Organization ${args.org_slug} does not have Threat Feed enabled. Select an organization with Threat Feed enabled, or ask an organization admin about access.`
            : `Error fetching threat feed for ${args.org_slug}: ${errorMessage(e)}`
        logger.error({ tool: 'threat_feed' }, 'upstream request failed')
        return markUpstreamHttpOutcome(
          {
            __proto__: null,
            content: [{ type: 'text', text: errorMsg }],
            isError: true,
          },
          e,
        )
      }
    },
  }
}
