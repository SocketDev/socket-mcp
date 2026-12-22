import { Type } from '@sinclair/typebox'

import { PurlError } from '@socketregistry/packageurl-js'
import { errorMessage } from '@socketsecurity/lib/errors/message'

import { formatBlobSize, InvalidBlobHashError, isBlobHash } from './blob.mts'
import { logger } from './logger.mts'
import {
  packageFromPurl,
  packageResourceLink,
  readPackageBlob,
  readPackageFileList,
} from './package-resources.mts'
import { buildPurl } from './purl.mts'
import type { ValidatedToolSpec } from './tool-types.mts'
import { markToolOutcome, markUpstreamHttpOutcome } from './tool-outcome.mts'
import { defineToolSchema } from './tool-validation.mts'

export interface PackageFilesArgs {
  ecosystem?: string | undefined
  depname: string
  version: string
  artifactId?: string | undefined
  platform?: string | undefined
}

export interface PackageFileContentsArgs {
  hash: string
  path?: string | undefined
}

export interface PackageFileGrepArgs {
  hash: string
  pattern: string
  caseInsensitive?: boolean | undefined
  contextLines?: number | undefined
  maxMatches?: number | undefined
  path?: string | undefined
}

const packageFilesSchema = defineToolSchema(
  Type.Object(
    {
      ecosystem: Type.Optional(
        Type.String({
          description:
            'Package ecosystem (e.g., npm, pypi, gem, cargo, maven, golang, nuget, chrome, openvsx)',
          default: 'npm',
        }),
      ),
      depname: Type.String({
        description:
          'Package name (e.g., "lodash", "@babel/core", "org.springframework:spring-core", "meta/pyrefly" for openvsx)',
      }),
      version: Type.String({ description: 'Package version' }),
      artifactId: Type.Optional(
        Type.String({
          description:
            'Per-version artifact disambiguator (e.g. PyPI filename, Maven artifact id, NuGet asset). Required when an ecosystem ships multiple artifacts per version.',
        }),
      ),
      platform: Type.Optional(
        Type.String({
          description:
            "Platform qualifier for ecosystems with per-OS/arch artifacts (e.g. openvsx: 'linux-x64', 'darwin-arm64', 'win32-x64').",
        }),
      ),
    },
    { additionalProperties: false },
  ),
)

const packageFileContentsSchema = defineToolSchema(
  Type.Object(
    {
      hash: Type.String({
        description:
          'Blob hash exactly as shown by `package_files` (the token printed after each file size)',
      }),
      path: Type.Optional(
        Type.String({
          description:
            'Optional file path for display only; does not affect the lookup',
        }),
      ),
    },
    { additionalProperties: false },
  ),
)

const packageFileGrepSchema = defineToolSchema(
  Type.Object(
    {
      hash: Type.String({
        description:
          'Blob hash exactly as shown by `package_files` (the token printed after each file size)',
      }),
      pattern: Type.String({
        description:
          'JavaScript regular expression. Plain literal strings work too. Anchors and character classes are supported.',
      }),
      caseInsensitive: Type.Optional(
        Type.Boolean({
          description: 'Match case-insensitively (default: false)',
        }),
      ),
      contextLines: Type.Optional(
        Type.Integer({
          minimum: 0,
          maximum: 5,
          description:
            'Lines of context to show before and after each match (0-5, default: 0)',
        }),
      ),
      maxMatches: Type.Optional(
        Type.Integer({
          minimum: 1,
          maximum: 500,
          description:
            'Cap on number of matching lines returned (default: 100, max: 500)',
        }),
      ),
      path: Type.Optional(
        Type.String({
          description:
            'Optional file path for display only; does not affect the lookup',
        }),
      ),
    },
    { additionalProperties: false },
  ),
)

export function buildPurlForFiles(
  ecosystem: string,
  depname: string,
  version: string,
  artifactId?: string | undefined,
  platform?: string | undefined,
): string {
  const qualifiers: Record<string, string> = {}
  if (artifactId) {
    qualifiers['artifact_id'] = artifactId
  }
  if (platform) {
    qualifiers['platform'] = platform
  }
  return buildPurl(
    ecosystem,
    depname,
    version,
    Object.keys(qualifiers).length ? qualifiers : undefined,
  )
}

export function definePackageFileContentsTool(): ValidatedToolSpec {
  return {
    name: 'package_file_contents',
    title: 'Package File Contents Tool',
    description:
      'Deprecated: read the `socket://package/{ecosystem}/{name}@{version}/files/{path}` resource instead. Read a single file from a package using the `package_file_contents` tool from Socket. Pass the `hash` printed next to each entry in `package_files` output. Returns up to 1 MB of UTF-8 text; binary files return metadata only.',
    ...packageFileContentsSchema,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: true,
    },
    async handler(rawArgs) {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- MCP SDK hands tool args over as an untyped record; the tool's inputSchema constrains the shape and the handler validates fields at runtime.
      const args = rawArgs as unknown as PackageFileContentsArgs
      const { hash, path } = args
      const label = path ?? hash
      logger.info({ tool: 'package_file_contents' }, 'tool invoked')
      try {
        if (!isBlobHash(hash)) {
          return invalidBlobHashResult(hash)
        }
        const blob = await readPackageBlob(hash)
        if (blob.binary) {
          return {
            __proto__: null,
            content: [
              {
                type: 'text',
                text: `${label} appears to be binary (${formatBlobSize(blob)}, content-type: ${blob.contentType ?? 'unknown'}). Refusing to return binary contents.`,
              },
            ],
          }
        }
        const truncationNote = blob.truncated
          ? `\n\n[truncated — file is ${formatBlobSize(blob)}, returning first 1 MB]`
          : ''
        const header = `${label} (${formatBlobSize(blob)})`
        return {
          __proto__: null,
          content: [
            {
              type: 'text',
              text: `${header}\n\n${blob.text}${truncationNote}`,
            },
          ],
        }
      } catch (e) {
        if (e instanceof URIError || e instanceof InvalidBlobHashError) {
          return invalidBlobHashResult(hash)
        }
        const errorMsg = `Error fetching blob ${hash}: ${errorMessage(e)}`
        logger.error({ tool: 'package_file_contents' }, 'tool failed')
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

export function definePackageFileGrepTool(): ValidatedToolSpec {
  return {
    name: 'package_file_grep',
    title: 'Package File Grep Tool',
    description:
      'Search a single file from a package for lines matching a JavaScript regular expression. Pass the `hash` printed next to each entry in `package_files` output. The file is fetched from Socket once per session and cached, so repeated greps on the same hash skip the network. Returns matching lines with line numbers (grep -n style); binary files are refused. Useful for locating a specific symbol, import, or string inside a dependency without dumping the whole file.',
    ...packageFileGrepSchema,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: true,
    },
    async handler(rawArgs) {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- MCP SDK hands tool args over as an untyped record; the tool's inputSchema constrains the shape and the handler validates fields at runtime.
      const args = rawArgs as unknown as PackageFileGrepArgs
      const { hash, pattern, caseInsensitive, contextLines, maxMatches, path } =
        args
      const label = path ?? hash
      const cap = maxMatches ?? 100
      const ctx = contextLines ?? 0
      logger.info({ tool: 'package_file_grep' }, 'tool invoked')
      let re: RegExp
      try {
        re = new RegExp(pattern, caseInsensitive ? 'i' : '')
      } catch (e) {
        const errorMsg = `Invalid regular expression: ${errorMessage(e)}`
        return markToolOutcome(
          {
            __proto__: null,
            content: [{ type: 'text', text: errorMsg }],
            isError: true,
          },
          'invalid',
        )
      }
      try {
        if (!isBlobHash(hash)) {
          return invalidBlobHashResult(hash, 'grepping')
        }
        const blob = await readPackageBlob(hash)
        if (blob.binary) {
          return {
            __proto__: null,
            content: [
              {
                type: 'text',
                text: `${label} appears to be binary (${formatBlobSize(blob)}, content-type: ${blob.contentType ?? 'unknown'}). Refusing to grep binary contents.`,
              },
            ],
            isError: true,
          }
        }
        const lines = blob.text.split(/\r?\n/)
        const matchIndexes = findPackageFileMatches(lines, re, cap)
        if (matchIndexes.length === 0) {
          return {
            __proto__: null,
            content: [
              {
                type: 'text',
                text: `${label}: no matches for /${pattern}/${caseInsensitive ? 'i' : ''}`,
              },
            ],
          }
        }
        const out = formatPackageFileMatches(lines, matchIndexes, ctx)
        const truncationNote = blob.truncated
          ? `\n[note: file is ${formatBlobSize(blob)}; searched only the first 1 MB]`
          : ''
        const capNote =
          matchIndexes.length >= cap
            ? `\n[note: stopped at maxMatches=${cap}; more matches may exist]`
            : ''
        const header = `${label} — ${matchIndexes.length} match${matchIndexes.length === 1 ? '' : 'es'} for /${pattern}/${caseInsensitive ? 'i' : ''}`
        return {
          __proto__: null,
          content: [
            {
              type: 'text',
              text: `${header}\n${out.join('\n')}${truncationNote}${capNote}`,
            },
          ],
        }
      } catch (e) {
        if (e instanceof URIError || e instanceof InvalidBlobHashError) {
          return invalidBlobHashResult(hash, 'grepping')
        }
        const errorMsg = `Error grepping blob ${hash}: ${errorMessage(e)}`
        logger.error({ tool: 'package_file_grep' }, 'tool failed')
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

export function definePackageFilesTool(): ValidatedToolSpec {
  return {
    name: 'package_files',
    title: 'Package File List Tool',
    description:
      "Deprecated: read the `socket://package/{ecosystem}/{name}@{version}/files` resource instead. List the files published in a package using the `package_files` tool from Socket. Returns a tree of file paths, each with its size and blob hash, for any package on a supported ecosystem (npm, pypi, gem, cargo, maven, golang, nuget, chrome, openvsx). Useful for inspecting what a dependency ships before installing it. After calling this, pass a file's `hash` to `package_file_contents` to read that file, or to `package_file_grep` to search it for a pattern.",
    ...packageFilesSchema,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: true,
    },
    async handler(rawArgs, extra) {
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- MCP SDK hands tool args over as an untyped record; the tool's inputSchema constrains the shape and the handler validates fields at runtime.
      const args = rawArgs as unknown as PackageFilesArgs
      const { ecosystem, depname, version, artifactId, platform } = args
      logger.info({ tool: 'package_files' }, 'tool invoked')
      let purlWithQualifiers = ''
      try {
        purlWithQualifiers = buildPurlForFiles(
          ecosystem ?? 'npm',
          depname,
          version,
          artifactId,
          platform,
        )
        const result = await readPackageFileList(purlWithQualifiers, {
          accessToken: extra.accessToken,
          userAgent: extra.userAgent,
        })
        if (result.fileCount === 0) {
          return {
            __proto__: null,
            content: [
              { type: 'text', text: `No files found for ${result.purl}` },
            ],
          }
        }
        const sizeKb = (result.totalBytes / 1024).toFixed(1)
        const header = `${result.purl} — ${result.fileCount} files, ${sizeKb} KB`
        // A versionless lookup (Socket picked the version) has no pinned
        // resource to link to.
        const pkg = packageFromPurl(purlWithQualifiers, {
          artifactId,
          platform,
        })
        const link = pkg ? packageResourceLink(pkg, 'files') : undefined
        return {
          __proto__: null,
          content: [
            { type: 'text', text: `${header}\n${result.tree}` },
            ...(link ? [link] : []),
          ],
        }
      } catch (e) {
        if (e instanceof PurlError || e instanceof URIError) {
          const reason =
            e instanceof PurlError
              ? e.message
              : 'Invalid Unicode or percent encoding in the package identifier.'
          return markToolOutcome(
            {
              __proto__: null,
              content: [
                {
                  type: 'text',
                  text: `Invalid package identifier. ${reason}`,
                },
              ],
              isError: true,
            },
            'invalid',
          )
        }
        const errorMsg = `Error fetching file list for ${purlWithQualifiers}: ${errorMessage(e)}`
        logger.error({ tool: 'package_files' }, 'tool failed')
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

function invalidBlobHashResult(
  hash: string,
  action: 'fetching' | 'grepping' = 'fetching',
) {
  return markToolOutcome(
    {
      __proto__: null,
      content: [
        {
          type: 'text' as const,
          text: `Error ${action} blob ${hash}: invalid blob hash`,
        },
      ],
      isError: true,
    },
    'invalid',
  )
}

export function findPackageFileMatches(
  lines: string[],
  pattern: RegExp,
  cap: number,
): number[] {
  const matches: number[] = []
  for (let index = 0; index < lines.length; index += 1) {
    if (pattern.test(lines[index]!)) {
      matches.push(index)
      if (matches.length >= cap) {
        break
      }
    }
  }
  return matches
}

export function formatPackageFileMatches(
  lines: string[],
  matchIndexes: number[],
  contextLines: number,
): string[] {
  const lineWidth = String(lines.length).length
  const formatLine = (index: number, separator: ':' | '-'): string =>
    `${String(index + 1).padStart(lineWidth, ' ')}${separator} ${lines[index]}`
  const output: string[] = []
  let lastPrinted = -1
  for (let match = 0; match < matchIndexes.length; match += 1) {
    const matchIndex = matchIndexes[match]!
    const start = Math.max(0, matchIndex - contextLines)
    const end = Math.min(lines.length - 1, matchIndex + contextLines)
    if (contextLines > 0 && lastPrinted >= 0 && start > lastPrinted + 1) {
      output.push('--')
    }
    for (
      let index = Math.max(start, lastPrinted + 1);
      index <= end;
      index += 1
    ) {
      output.push(formatLine(index, index === matchIndex ? ':' : '-'))
    }
    lastPrinted = end
  }
  return output
}
