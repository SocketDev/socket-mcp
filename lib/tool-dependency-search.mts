import { Type } from '@sinclair/typebox'

import { errorMessage } from '@socketsecurity/lib/errors/message'

import { searchDependencies } from './dependency-search.mts'
import { logger } from './logger.mts'
import { SOCKET_API_BASE_URL } from './server.mts'
import type { ValidatedToolSpec } from './tool-types.mts'
import { resolveMcpUserAgent } from './user-agent.mts'
import { defineToolSchema } from './tool-validation.mts'
import { markUpstreamHttpOutcome } from './tool-outcome.mts'

export interface DependencySearchArgs {
  purls: string[]
  limit?: number | undefined
  offset?: number | undefined
}

const dependencySearchSchema = defineToolSchema(
  Type.Object(
    {
      purls: Type.Array(Type.String({ minLength: 1 }), {
        minItems: 1,
        maxItems: 100,
        description:
          'Package URLs to look for, e.g. ["pkg:npm/lodash@4.17.21", "pkg:pypi/requests"]. Leave the version off to match every version. The response lists unparseable entries under `purlFilters.invalid`.',
      }),
      limit: Type.Optional(
        Type.Integer({
          minimum: 1,
          maximum: 100,
          description: 'Rows per page (default 50, max 100)',
        }),
      ),
      offset: Type.Optional(
        Type.Integer({
          minimum: 0,
          description:
            'Rows to skip, for paging (default 0). Add `limit` while `end` is false.',
        }),
      ),
    },
    { additionalProperties: false },
  ),
)

export function defineDependencySearchTool(): ValidatedToolSpec {
  return {
    name: 'dependency_search',
    title: 'Dependency Search Tool',
    description:
      'Find where your Socket organization uses specific packages with the `dependency_search` tool: the "am I affected?" check after a `threat_feed` hit, a malware report or a vulnerability disclosure. Pass package URLs (PURLs) in `purls`. Searches the organization your sign-in or API token belongs to. Each row names a package (`type`, `namespace`, `name`, `version`, `release`) and where it is used (`repository`, `branch`, `workspace`), and `direct` says whether that repository depends on it directly or through another package. `purlFilters.invalid` lists PURLs the API could not parse. Results are paged: while `end` is false, call again with `offset` raised by `limit`.',
    ...dependencySearchSchema,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    },
    async handler(rawArgs, extra) {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- MCP SDK hands tool args over as an untyped record; the tool's inputSchema constrains the shape and the handler validates fields at runtime.
      const args = rawArgs as unknown as DependencySearchArgs
      logger.info({ tool: 'dependency_search' }, 'tool invoked')
      try {
        const data = await searchDependencies({
          baseUrl: SOCKET_API_BASE_URL,
          userAgent: resolveMcpUserAgent(extra.userAgent),
          authToken: extra.accessToken,
          body: {
            purls: args.purls,
            ...(args.limit === undefined ? {} : { limit: args.limit }),
            ...(args.offset === undefined ? {} : { offset: args.offset }),
          },
        })
        return {
          __proto__: null,
          content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
        }
      } catch (e) {
        const errorMsg = `Error searching dependencies: ${errorMessage(e)}`
        logger.error({ tool: 'dependency_search' }, 'upstream request failed')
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
