/**
 * @file Package files and reports as MCP resources. Three URI templates
 *   address a pinned package version:
 *
 *   - `socket://package/{ecosystem}/{name}@{version}`: the depscore report
 *   - `…/files`: the file listing, as JSON
 *   - `…/files/{path}`: one file, as `text` or a base64 `blob` `name` and `path`
 *     may be percent-encoded or carry raw `/`. Qualifiers the templates can't
 *     express ride in the query: `?artifact_id=…&platform=…`. A file is read by
 *     its path in that version's listing, never by a bare blob hash, so a read
 *     can only return a file the package publishes.
 */
import { PackageURL, PurlError } from '@socketregistry/packageurl-js'
import { errorMessage } from '@socketsecurity/lib/errors/message'
import { normalizePath } from '@socketsecurity/lib/paths/normalize'
import {
  ProtocolError,
  ProtocolErrorCode,
  ResourceNotFoundError,
} from '@modelcontextprotocol/server'
import type { ReadResourceResult } from '@modelcontextprotocol/server'

import { getOrFetchBlob } from './blob-cache.mts'
import { formatBlobSize } from './blob.mts'
import type { BlobResult } from './blob.mts'
import { getSocketInternalUserAgent } from './env.mts'
import { fetchFileList } from './files.mts'
import type { FileListResult } from './files.mts'
import { debug } from './logger.mts'
import { buildPurl } from './purl.mts'
import { SOCKET_API_BASE_URL } from './server.mts'
import { handleDepscoreRequest } from './tool-depscore.mts'
import { classifyToolFailure, UpstreamHttpError } from './tool-outcome.mts'
import { prependMcpUserAgent } from './user-agent.mts'

export const PACKAGE_URI_PREFIX = 'socket://package/'

// A pinned version's files never change, and every caller sees the same
// bytes. A report changes as Socket rescans, and its alerts follow the
// caller's organization policy, so only the caller's own client may cache it.
const FILES_CACHE = {
  ttlMs: 24 * 60 * 60 * 1000,
  cacheScope: 'public' as const,
}
const REPORT_CACHE = { ttlMs: 60 * 60 * 1000, cacheScope: 'private' as const }
// A version Socket hasn't scored yet: ask again on the next read.
const UNSCORED_REPORT_CACHE = { ttlMs: 0, cacheScope: 'private' as const }

// Exact SemVer 2.0: core, then optional prerelease (no leading zeros in a
// numeric part) and build parts.
const NPM_EXACT_VERSION =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u
const MAX_NAME_CHARS = 512
const MAX_VERSION_CHARS = 256
const MAX_PATH_CHARS = 4096
const INTERNAL_USER_AGENT = getSocketInternalUserAgent()

export const PACKAGE_RESOURCE_TEMPLATES = [
  {
    uriTemplate: 'socket://package/{ecosystem}/{name}@{version}',
    name: 'package-report',
    title: 'Socket package report',
    description:
      'Socket scores, alert reasons and report link for one pinned package version: the same data as the `depscore` tool. Add `?platform=<os-arch>` to prefer a platform build.',
    mimeType: 'text/plain',
  },
  {
    uriTemplate: 'socket://package/{ecosystem}/{name}@{version}/files',
    name: 'package-files',
    title: 'Socket package file listing',
    description:
      'Every file a pinned package version publishes, as JSON: path, size, blob hash, and the resource URI that reads it. Add `?artifact_id=…` or `?platform=…` for ecosystems that ship several artifacts per version.',
    mimeType: 'application/json',
  },
  {
    uriTemplate: 'socket://package/{ecosystem}/{name}@{version}/files/{path}',
    name: 'package-file',
    title: 'Socket package file',
    description:
      'One file from a pinned package version, by its path in the listing. Text comes back as `text`, binaries as a base64 `blob`, each with its real MIME type. Files over 1 MB are cut at 1 MB.',
  },
]

export interface PackageCoordinates {
  ecosystem: string
  name: string
  version: string
  artifactId?: string | undefined
  platform?: string | undefined
}

export type PackageResourceRef =
  | { kind: 'report'; pkg: PackageCoordinates }
  | { kind: 'files'; pkg: PackageCoordinates }
  | { kind: 'file'; pkg: PackageCoordinates; path: string }

export interface PackageReadContext {
  accessToken: string
  userAgent?: string | undefined
}

export interface ResourceLinkBlock {
  type: 'resource_link'
  uri: string
  name: string
  title?: string | undefined
  mimeType?: string | undefined
}

const MIME_BY_EXTENSION = new Map<string, string>([
  ['cjs', 'text/javascript'],
  ['css', 'text/css'],
  ['csv', 'text/csv'],
  ['cts', 'text/typescript'],
  ['gif', 'image/gif'],
  ['gz', 'application/gzip'],
  ['htm', 'text/html'],
  ['html', 'text/html'],
  ['ico', 'image/vnd.microsoft.icon'],
  ['jpeg', 'image/jpeg'],
  ['jpg', 'image/jpeg'],
  ['js', 'text/javascript'],
  ['json', 'application/json'],
  ['jsx', 'text/javascript'],
  ['map', 'application/json'],
  ['md', 'text/markdown'],
  ['mjs', 'text/javascript'],
  ['mts', 'text/typescript'],
  ['pdf', 'application/pdf'],
  ['png', 'image/png'],
  ['py', 'text/x-python'],
  ['rb', 'text/x-ruby'],
  ['rs', 'text/x-rust'],
  ['sh', 'text/x-shellscript'],
  ['svg', 'image/svg+xml'],
  ['tgz', 'application/gzip'],
  ['toml', 'application/toml'],
  ['ts', 'text/typescript'],
  ['tsx', 'text/typescript'],
  ['txt', 'text/plain'],
  ['wasm', 'application/wasm'],
  ['webp', 'image/webp'],
  ['xml', 'application/xml'],
  ['yaml', 'application/yaml'],
  ['yml', 'application/yaml'],
  ['zip', 'application/zip'],
])

function encodePath(path: string): string {
  return path.split('/').map(encodeURIComponent).join('/')
}

function invalid(uri: string, reason: string): ResourceNotFoundError {
  return new ResourceNotFoundError(uri, `Invalid resource URI: ${reason}`)
}

function decode(uri: string, value: string, what: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    throw invalid(uri, `${what} is not valid percent-encoding`)
  }
}

// Control characters never belong in a package name, version or path.
// oxlint-disable-next-line no-control-regex -- the class is the point.
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/u

/**
 * The URI of a package resource. `path` is a file's path in the listing.
 */
export function packageResourceUri(
  pkg: PackageCoordinates,
  kind: PackageResourceRef['kind'],
  path?: string | undefined,
): string {
  let uri = `${PACKAGE_URI_PREFIX}${encodeURIComponent(pkg.ecosystem)}/${encodeURIComponent(pkg.name)}@${encodeURIComponent(pkg.version)}`
  if (kind !== 'report') {
    uri += '/files'
  }
  if (kind === 'file' && path) {
    uri += `/${encodePath(path)}`
  }
  const query = new URLSearchParams()
  if (pkg.artifactId) {
    query.set('artifact_id', pkg.artifactId)
  }
  if (pkg.platform) {
    query.set('platform', pkg.platform)
  }
  const search = query.toString()
  return search ? `${uri}?${search}` : uri
}

/**
 * Parse a `socket://package/…` URI. Returns undefined for any other scheme,
 * and throws `ResourceNotFoundError` (-32602) for a malformed package URI.
 */
export function parsePackageResourceUri(
  uri: string,
): PackageResourceRef | undefined {
  if (!uri.startsWith(PACKAGE_URI_PREFIX)) {
    return undefined
  }
  if (uri.includes('#')) {
    throw invalid(uri, 'fragments are not supported')
  }
  const queryAt = uri.indexOf('?')
  const rest = uri.slice(
    PACKAGE_URI_PREFIX.length,
    queryAt < 0 ? undefined : queryAt,
  )
  const query = new URLSearchParams(queryAt < 0 ? '' : uri.slice(queryAt + 1))
  for (const key of query.keys()) {
    if (key !== 'artifact_id' && key !== 'platform') {
      throw invalid(uri, `unknown query parameter ${JSON.stringify(key)}`)
    }
  }

  const ecosystemEnd = rest.indexOf('/')
  if (ecosystemEnd <= 0) {
    throw invalid(uri, 'expected socket://package/{ecosystem}/{name}@{version}')
  }
  const ecosystem = decode(uri, rest.slice(0, ecosystemEnd), 'ecosystem')
  if (!/^[a-z][a-z0-9.+-]{0,31}$/iu.test(ecosystem)) {
    throw invalid(uri, 'unsupported ecosystem')
  }

  // The version starts at the first `@` that doesn't open a path segment, so
  // a raw npm scope (`@babel/core@7.0.0`) still parses.
  let at = -1
  for (let i = ecosystemEnd + 2; i < rest.length; i += 1) {
    if (rest[i] === '@' && rest[i - 1] !== '/') {
      at = i
      break
    }
  }
  if (at < 0) {
    throw invalid(uri, 'expected {name}@{version}')
  }
  const versionEnd = rest.indexOf('/', at)
  const name = decode(uri, rest.slice(ecosystemEnd + 1, at), 'name')
  const version = decode(
    uri,
    rest.slice(at + 1, versionEnd < 0 ? undefined : versionEnd),
    'version',
  )
  if (!name || name.length > MAX_NAME_CHARS || CONTROL_CHARS.test(name)) {
    throw invalid(uri, 'invalid package name')
  }
  if (
    !version ||
    version.length > MAX_VERSION_CHARS ||
    version.toLowerCase() === 'unknown' ||
    version.toLowerCase() === 'latest' ||
    !/^[^\s^~*<>|=,]+$/u.test(version) ||
    // npm treats anything but exact SemVer as a dist-tag, which resolves to a
    // moving release.
    (ecosystem.toLowerCase() === 'npm' && !NPM_EXACT_VERSION.test(version)) ||
    CONTROL_CHARS.test(version)
  ) {
    throw invalid(uri, 'the version must be one exact version')
  }

  const artifactId = query.get('artifact_id') || undefined
  const platform = query.get('platform') || undefined
  const pkg: PackageCoordinates = {
    ecosystem: ecosystem.toLowerCase(),
    name,
    version,
    ...(artifactId ? { artifactId } : {}),
    ...(platform ? { platform } : {}),
  }
  // Reject what Socket couldn't name before anything goes upstream.
  packagePurl(uri, pkg)

  const tail = versionEnd < 0 ? '' : rest.slice(versionEnd)
  if (tail === '') {
    if (artifactId) {
      throw invalid(uri, 'artifact_id applies only to file resources')
    }
    return { kind: 'report', pkg }
  }
  if (tail === '/files') {
    return { kind: 'files', pkg }
  }
  if (!tail.startsWith('/files/')) {
    throw invalid(uri, 'expected /files or /files/{path} after the version')
  }
  return {
    kind: 'file',
    pkg,
    path: validateFilePath(uri, decode(uri, tail.slice(7), 'path')),
  }
}

function validateFilePath(uri: string, path: string): string {
  if (
    !path ||
    path.length > MAX_PATH_CHARS ||
    CONTROL_CHARS.test(path) ||
    path.includes('\\') ||
    path.startsWith('/')
  ) {
    throw invalid(uri, 'invalid file path')
  }
  const segments = path.split('/')
  if (segments.some(s => s === '' || s === '.' || s === '..')) {
    throw invalid(uri, 'invalid file path')
  }
  return path
}

// The listing's paths, keyed the way a resource URI names them.
export function listedFilePath(path: string): string {
  return normalizePath(path).replace(/^(?:\.\/|\/)+/u, '')
}

/**
 * The exact purl a resource names. Unlike the tools, a resource keeps every
 * version as written: `1.0.0` is a real version here, not a model default.
 */
export function packagePurl(uri: string, pkg: PackageCoordinates): string {
  const qualifiers: Record<string, string> = {}
  if (pkg.artifactId) {
    qualifiers['artifact_id'] = pkg.artifactId
  }
  if (pkg.platform) {
    qualifiers['platform'] = pkg.platform
  }
  try {
    return buildPurl(
      pkg.ecosystem,
      pkg.name,
      pkg.version,
      Object.keys(qualifiers).length ? qualifiers : undefined,
      { exactVersion: true },
    )
  } catch (e) {
    if (e instanceof PurlError || e instanceof URIError) {
      throw invalid(uri, e instanceof PurlError ? e.message : 'invalid name')
    }
    throw e
  }
}

/**
 * The package a purl names, when it names one exact version. Undefined for a
 * versionless purl (a tool call that let Socket pick the version).
 */
export function packageFromPurl(
  purl: string,
  extra?: { artifactId?: string | undefined; platform?: string | undefined },
): PackageCoordinates | undefined {
  let parsed: PackageURL
  try {
    parsed = PackageURL.fromString(purl)
  } catch {
    return undefined
  }
  if (!parsed.version) {
    return undefined
  }
  const separator = parsed.type === 'maven' ? ':' : '/'
  // `buildPurl` writes openvsx as `vscode` plus this repository qualifier.
  const openVsx =
    parsed.type === 'vscode' &&
    parsed.qualifiers?.['repository_url'] === 'https://open-vsx.org'
  return {
    ecosystem: openVsx ? 'openvsx' : String(parsed.type),
    name: parsed.namespace
      ? `${parsed.namespace}${separator}${parsed.name}`
      : String(parsed.name),
    version: String(parsed.version),
    ...(extra?.artifactId ? { artifactId: extra.artifactId } : {}),
    ...(extra?.platform ? { platform: extra.platform } : {}),
  }
}

/**
 * A `resource_link` to a package resource, or undefined when this server
 * would reject the URI (a dist-tag, say), so a tool never links a dead end.
 */
export function packageResourceLink(
  pkg: PackageCoordinates,
  kind: 'report' | 'files',
): ResourceLinkBlock | undefined {
  const uri = packageResourceUri(pkg, kind)
  try {
    parsePackageResourceUri(uri)
  } catch {
    return undefined
  }
  return {
    type: 'resource_link',
    uri,
    name: `${pkg.name}@${pkg.version}${kind === 'files' ? ' files' : ''}`,
    mimeType: kind === 'files' ? 'application/json' : 'text/plain',
  }
}

// npm publishes one artifact per version. A `platform` qualifier makes Socket
// answer 400, so refuse it here before any file-list request.
function rejectNpmPlatform(purl: string): void {
  let parsed: PackageURL
  try {
    parsed = PackageURL.fromString(purl)
  } catch {
    return
  }
  if (parsed.type === 'npm' && parsed.qualifiers?.['platform']) {
    throw new PurlError(
      'npm packages do not support the platform qualifier; omit platform',
    )
  }
}

/**
 * The file listing for a purl. `package_files` and the `…/files` resources
 * both read through here.
 */
export async function readPackageFileList(
  purl: string,
  ctx: PackageReadContext,
): Promise<FileListResult> {
  rejectNpmPlatform(purl)
  return fetchFileList(purl, {
    baseUrl: SOCKET_API_BASE_URL,
    includeHashes: true,
    userAgent: prependMcpUserAgent(INTERNAL_USER_AGENT, ctx.userAgent),
    authToken: ctx.accessToken,
    onRequest: () => debug({ resource: 'package_files' }, 'request'),
  })
}

/**
 * One file's bytes, capped at 1 MB, by its blob hash. `package_file_contents`
 * and the `…/files/{path}` resources both read through here.
 */
export function readPackageBlob(hash: string): Promise<BlobResult> {
  return getOrFetchBlob(hash)
}

export function fileMimeType(path: string, blob: BlobResult): string {
  const base = path.slice(path.lastIndexOf('/') + 1)
  const dot = base.lastIndexOf('.')
  const known =
    dot > 0 ? MIME_BY_EXTENSION.get(base.slice(dot + 1).toLowerCase()) : ''
  if (known) {
    return known
  }
  const upstream = blob.contentType?.split(';')[0]?.trim().toLowerCase()
  if (
    upstream &&
    upstream !== 'application/octet-stream' &&
    upstream !== 'binary/octet-stream'
  ) {
    return upstream
  }
  return blob.binary ? 'application/octet-stream' : 'text/plain'
}

// Map an upstream failure to a protocol error: a missing package is a
// resource miss (-32602), anything else a server error.
function upstreamError(uri: string, error: unknown): ProtocolError {
  if (error instanceof UpstreamHttpError) {
    // 400 is Socket refusing the purl itself (an ecosystem it doesn't know).
    if (error.status === 404 || error.status === 400) {
      return new ResourceNotFoundError(uri, `Resource not found: ${uri}`)
    }
    if (error.status === 401 || error.status === 403) {
      return new ProtocolError(
        ProtocolErrorCode.InvalidRequest,
        `Socket denied access [${error.status}]. Re-authenticate and retry.`,
      )
    }
    return new ProtocolError(
      ProtocolErrorCode.InternalError,
      `Socket API returned ${error.status} for ${uri}`,
    )
  }
  return new ProtocolError(
    ProtocolErrorCode.InternalError,
    `Error reading ${uri}: ${errorMessage(error)}`,
  )
}

/**
 * Read one package resource. Every package resource needs the caller's own
 * token, the same as the tools.
 */
export async function readPackageResource(
  uri: string,
  ref: PackageResourceRef,
  ctx: PackageReadContext,
): Promise<ReadResourceResult> {
  if (ref.kind === 'report') {
    return readReport(uri, ref.pkg, ctx)
  }
  const purl = packagePurl(uri, ref.pkg)
  let listing: FileListResult
  try {
    listing = await readPackageFileList(purl, ctx)
  } catch (e) {
    if (e instanceof PurlError) {
      throw invalid(uri, e.message)
    }
    throw upstreamError(uri, e)
  }
  const files = listing.files.filter(f => f.type === 'file')

  if (ref.kind === 'files') {
    if (!files.length) {
      throw new ResourceNotFoundError(uri, `No files found for ${purl}`)
    }
    const body = {
      purl,
      fileCount: listing.fileCount,
      totalBytes: listing.totalBytes,
      files: files.map(f => {
        const path = listedFilePath(f.path)
        return {
          path,
          ...(f.size === undefined ? {} : { size: f.size }),
          ...(f.hash === undefined ? {} : { hash: f.hash }),
          uri: packageResourceUri(ref.pkg, 'file', path),
        }
      }),
    }
    return {
      contents: [
        { uri, mimeType: 'application/json', text: JSON.stringify(body) },
      ],
      ...FILES_CACHE,
    }
  }

  const entry = files.find(f => listedFilePath(f.path) === ref.path)
  if (!entry?.hash) {
    throw new ResourceNotFoundError(uri, `Resource not found: ${uri}`)
  }
  let blob: BlobResult
  try {
    blob = await readPackageBlob(entry.hash)
  } catch (e) {
    throw upstreamError(uri, e)
  }
  const mimeType = fileMimeType(ref.path, blob)
  if (blob.binary && blob.truncated) {
    // A cut binary is corrupt, so refuse it rather than serve part of it.
    throw new ProtocolError(
      ProtocolErrorCode.InvalidRequest,
      `${ref.path} is ${formatBlobSize(blob)}; binary files over 1 MB are not served`,
    )
  }
  const meta = blob.truncated
    ? {
        _meta: {
          'dev.socket/truncated': true,
          'dev.socket/size': blob.bytes,
          ...(blob.sizeIsLowerBound
            ? { 'dev.socket/sizeIsLowerBound': true }
            : {}),
        },
      }
    : {}
  const content = blob.binary
    ? { uri, mimeType, blob: Buffer.from(blob.data ?? []).toString('base64') }
    : { uri, mimeType, text: blob.text }
  return { contents: [{ ...content, ...meta }], ...FILES_CACHE }
}

async function readReport(
  uri: string,
  pkg: PackageCoordinates,
  ctx: PackageReadContext,
): Promise<ReadResourceResult> {
  const result = await handleDepscoreRequest(
    [
      {
        ecosystem: pkg.ecosystem,
        depname: pkg.name,
        version: pkg.version,
        exactVersion: true,
      },
    ],
    {
      accessToken: ctx.accessToken,
      platform: pkg.platform,
      userAgent: ctx.userAgent,
      matchedOnly: true,
    },
  )
  const first = result.content[0]
  const text = first?.type === 'text' ? first.text : ''
  if (result.isError) {
    // Every upstream failure carries a typed failure; the one unmarked error
    // is depscore finding no package.
    const failure = classifyToolFailure(result)
    if (failure) {
      throw upstreamError(
        uri,
        failure.status === undefined
          ? failure.error
          : new UpstreamHttpError(failure.status, text),
      )
    }
    throw new ResourceNotFoundError(uri, `Resource not found: ${uri}`)
  }
  return {
    contents: [{ uri, mimeType: 'text/plain', text }],
    ...(text.includes(': No score found')
      ? UNSCORED_REPORT_CACHE
      : REPORT_CACHE),
  }
}
