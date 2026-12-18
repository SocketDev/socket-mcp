import { Type } from '@sinclair/typebox'

import { errorMessage } from '@socketsecurity/lib/errors/message'

import {
  fetchLicenseMetadata,
  fetchLicensePolicyViolations,
  fetchOrgLicensePolicy,
} from './license-policy.mts'
import type {
  LicensePolicyBody,
  LicensePolicyClientConfig,
} from './license-policy.mts'
import { logger } from './logger.mts'
import { SOCKET_API_BASE_URL } from './server.mts'
import type { ValidatedToolSpec } from './tool-types.mts'
import { resolveMcpUserAgent } from './user-agent.mts'
import { defineToolSchema } from './tool-validation.mts'
import {
  markToolOutcome,
  markUpstreamHttpOutcome,
  UpstreamHttpError,
} from './tool-outcome.mts'

// `POST /v0/license-metadata` takes at most 100 items.
const MAX_METADATA_LICENSES = 100

export interface LicenseCheckArgs {
  purls: string[]
  allow?: string[] | undefined
  warn?: string[] | undefined
  org_slug?: string | undefined
  toplevel_only?: boolean | undefined
  apply_to_unidentified?: boolean | undefined
  resolve_licenses?: boolean | undefined
}

const policyListDescription = (verb: string) =>
  `Licenses to ${verb}: SPDX IDs (e.g. "MIT"), license classes (e.g. "permissive", "copyleft", "weak copyleft", "public domain"), or PURLs with globs (e.g. "pkg:npm/lodash?version_glob=4.*")`

const licenseCheckSchema = defineToolSchema(
  Type.Object(
    {
      purls: Type.Array(Type.String({ minLength: 1 }), {
        minItems: 1,
        maxItems: 1000,
        description:
          'Package URLs to check, e.g. ["pkg:npm/lodash@4.17.21", "pkg:pypi/requests@2.32.3"]. Pass every package in one call.',
      }),
      allow: Type.Optional(
        Type.Array(Type.String({ minLength: 1 }), {
          description: policyListDescription('allow'),
        }),
      ),
      warn: Type.Optional(
        Type.Array(Type.String({ minLength: 1 }), {
          description: `${policyListDescription('warn on')}. License data found in neither \`allow\` nor \`warn\` is a violation.`,
        }),
      ),
      org_slug: Type.Optional(
        Type.String({
          minLength: 1,
          description:
            "Start from this organization's license policy (use the `organizations` tool to discover it). `allow` and `warn` add to the org's lists.",
        }),
      ),
      toplevel_only: Type.Optional(
        Type.Boolean({
          description:
            'Only check top-level license data: registry metadata, LICENSE files, and the manifest files nearest the package root',
        }),
      ),
      apply_to_unidentified: Type.Optional(
        Type.Boolean({
          description:
            'Also report license data Socket found but could not identify as a known license',
        }),
      ),
      resolve_licenses: Type.Optional(
        Type.Boolean({
          description:
            'Look up the name and license classes of each license in the findings (1 extra quota unit)',
        }),
      ),
    },
    { additionalProperties: false },
  ),
)

// Keep each non-blank value once, in first-seen order. The API drops blank
// entries, so counting them would let an empty policy through.
function unique(values: Iterable<string>): string[] {
  return [...new Set(values)].filter(value => value.trim())
}

// The policy to send: the org's stored lists when `org_slug` is given, plus
// the caller's own entries. An option flag the caller sets wins over the
// org's; one left unset keeps the org's setting.
async function buildPolicy(
  args: LicenseCheckArgs,
  client: LicensePolicyClientConfig,
): Promise<LicensePolicyBody> {
  const stored = args.org_slug
    ? await fetchOrgLicensePolicy(client, args.org_slug)
    : undefined
  const options = new Set(stored?.options ?? [])
  for (const [option, value] of [
    ['toplevelOnly', args.toplevel_only],
    ['applyToUnidentified', args.apply_to_unidentified],
  ] as const) {
    if (value === true) {
      options.add(option)
    } else if (value === false) {
      options.delete(option)
    }
  }
  return {
    allow: unique([...(stored?.allow ?? []), ...(args.allow ?? [])]),
    warn: unique([...(stored?.warn ?? []), ...(args.warn ?? [])]),
    ...(stored?.monitor?.length ? { monitor: unique(stored.monitor) } : {}),
    options: [...options],
  }
}

export function defineLicenseCheckTool(): ValidatedToolSpec {
  return {
    name: 'license_check',
    title: 'License Check Tool',
    description:
      'Check whether packages comply with a license policy with the `license_check` tool: "can I use this dependency, license-wise?". Pass the packages as `purls` and the policy as `allow` and `warn` lists of SPDX IDs, license classes such as `permissive` or `copyleft`, or PURL globs. Or pass `org_slug` to start from that organization\'s license policy. License data matching neither list is a violation. Returns one row per package, in no set order, each listing its findings with `level` (`violation`, `warning` or `monitor`), the license, why it failed, and the file it came from; an empty row means the package is fully allowed. Each call costs 100 quota units however many packages it checks, so put every package in one call; never call it once per package. Beta endpoint.',
    ...licenseCheckSchema,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: true,
    },
    async handler(rawArgs, extra) {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- MCP SDK hands tool args over as an untyped record; the tool's inputSchema constrains the shape and the handler validates fields at runtime.
      const args = rawArgs as unknown as LicenseCheckArgs
      logger.info({ tool: 'license_check' }, 'tool invoked')
      const invalid = (text: string) =>
        markToolOutcome(
          {
            __proto__: null,
            content: [{ type: 'text' as const, text }],
            isError: true,
          },
          'invalid',
        )
      if (
        !unique([...(args.allow ?? []), ...(args.warn ?? [])]).length &&
        !args.org_slug
      ) {
        return invalid(
          'Pass a license policy: `allow` or `warn` entries, or an `org_slug` whose license policy to use.',
        )
      }
      const client: LicensePolicyClientConfig = {
        baseUrl: SOCKET_API_BASE_URL,
        userAgent: resolveMcpUserAgent(extra.userAgent),
        authToken: extra.accessToken,
      }
      try {
        const policy = await buildPolicy(args, client)
        // The API skips an empty policy and reports no findings, which would
        // read as "everything allowed".
        if (
          !policy.allow.length &&
          !policy.warn.length &&
          !policy.monitor?.length
        ) {
          return invalid(
            `The license policy of ${args.org_slug} is empty. Pass \`allow\` or \`warn\` entries.`,
          )
        }
        const results = await fetchLicensePolicyViolations(
          client,
          args.purls,
          policy,
        )
        const output: Record<string, unknown> = { policy, results }
        // The API sends no row for a package it could not resolve, so a short
        // result must not read as "everything allowed".
        const unchecked = args.purls.length - results.length
        if (unchecked > 0) {
          output['uncheckedPackages'] = unchecked
          output['warning'] =
            `${unchecked} of ${args.purls.length} packages returned no license data and were not checked. The response does not say which ones.`
        }
        if (args.resolve_licenses) {
          const found = unique(
            results.flat().map(finding => finding.spdxAtomOrExtraData),
          )
          const licenses = found.slice(0, MAX_METADATA_LICENSES)
          if (found.length > licenses.length) {
            output['licensesOmitted'] = found.length - licenses.length
          }
          if (licenses.length) {
            try {
              output['licenses'] = await fetchLicenseMetadata(client, licenses)
            } catch (e) {
              // The lookup fails as a whole when any finding is not a known
              // license; the findings still stand without it.
              output['licensesError'] = errorMessage(e)
            }
          }
        }
        return {
          __proto__: null,
          content: [{ type: 'text', text: JSON.stringify(output, null, 2) }],
        }
      } catch (e) {
        let errorMsg = `Error checking licenses: ${errorMessage(e)}`
        if (e instanceof UpstreamHttpError && e.status === 403) {
          errorMsg +=
            '\nIf your sign-in predates license_check, it lacks the license-policy:read scope: run `socket-mcp login` again (stdio) or re-authenticate your MCP client.'
        }
        logger.error({ tool: 'license_check' }, 'upstream request failed')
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
