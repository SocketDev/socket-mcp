import { errorMessage } from '@socketsecurity/lib/errors/message'
import { normalizePath } from '@socketsecurity/lib/paths/normalize'

import { createToolSdk, unwrapSdkServerError } from './socket-sdk.mts'
import { UpstreamHttpError } from './tool-outcome.mts'

// SDK 4.6.1 defaults getPurlFileList to 10 MiB. Large packages exceed that;
// 64 MiB matches the SDK's documented example for very large listings.
const FILE_LIST_MAX_RESPONSE_SIZE = 64 * 1024 * 1024

export function buildTree(entries: FileListEntry[]): TreeNode {
  const root: TreeNode = { name: '', isFile: false, children: new Map() }
  for (let e = 0, { length } = entries; e < length; e += 1) {
    const entry = entries[e]!
    const parts = normalizePath(entry.path).split('/').filter(Boolean)
    if (!parts.length) {
      continue
    }
    let cur = root
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i]!
      let next = cur.children.get(part)
      if (!next) {
        next = { name: part, isFile: false, children: new Map() }
        cur.children.set(part, next)
      }
      const isLeaf = i === parts.length - 1
      if (isLeaf && entry.type === 'file') {
        next.isFile = true
        if (entry.size !== undefined) {
          next.size = entry.size
        }
        if (entry.hash !== undefined) {
          next.hash = entry.hash
        }
      }
      cur = next
    }
  }
  return root
}

export interface FileListEntry {
  path: string
  type: 'file' | 'dir'
  size?: number | undefined
  hash?: string | undefined
}

export interface FileListResult {
  purl: string
  fileCount: number
  totalBytes: number
  files: FileListEntry[]
  tree: string
}

export interface FetchFileListConfig {
  baseUrl: string
  includeHashes?: boolean | undefined
  userAgent?: string | undefined
  // Socket access token, sent as `Authorization: Bearer <token>`.
  authToken: string
  // Called with the resolved URL right before the request is dispatched.
  onRequest?: ((url: string) => void) | undefined
}

export interface RawFileEntry {
  // oxlint-disable-next-line typescript/no-redundant-type-constituents -- repository optional type convention: the explicit | undefined on an optional is intentional, not redundant.
  path?: unknown | undefined
  // oxlint-disable-next-line typescript/no-redundant-type-constituents -- repository optional type convention: the explicit | undefined on an optional is intentional, not redundant.
  type?: unknown | undefined
  // oxlint-disable-next-line typescript/no-redundant-type-constituents -- repository optional type convention: the explicit | undefined on an optional is intentional, not redundant.
  size?: unknown | undefined
  // oxlint-disable-next-line typescript/no-redundant-type-constituents -- repository optional type convention: the explicit | undefined on an optional is intentional, not redundant.
  hash?: unknown | undefined
}

export interface RawFileListResponse {
  files?: RawFileEntry[] | undefined
}

export interface TreeNode {
  name: string
  isFile: boolean
  size?: number | undefined
  hash?: string | undefined
  children: Map<string, TreeNode>
}

/**
 * Normalize the raw `files` array into a sorted, typed list. Hashes are dropped
 * unless `includeHashes` is set.
 */
export function extractFileList(
  response: RawFileListResponse,
  options: { includeHashes?: boolean | undefined } = {},
): FileListEntry[] {
  const raw = response.files ?? []
  const entries: FileListEntry[] = []
  for (let i = 0, { length } = raw; i < length; i += 1) {
    const item = raw[i]!
    if (!item || typeof item.path !== 'string' || !item.path) {
      continue
    }
    const type: 'file' | 'dir' = item.type === 'dir' ? 'dir' : 'file'
    const entry: FileListEntry = { path: item.path, type }
    if (typeof item.size === 'number') {
      entry.size = item.size
    }
    if (options.includeHashes && typeof item.hash === 'string') {
      entry.hash = item.hash
    }
    entries.push(entry)
  }
  entries.sort((a, b) => a.path.localeCompare(b.path))
  return entries
}

/**
 * Fetch the file manifest for a PURL via the Socket SDK's `getPurlFileList()`
 * (`GET /v0/purl/file-list/{purl}`). The full PURL string is URL-encoded into
 * the path. Throws an `UpstreamHttpError` on a non-2xx response with the
 * upstream status and error.
 */
export async function fetchFileList(
  purlStr: string,
  config: FetchFileListConfig,
): Promise<FileListResult> {
  config = { __proto__: null, ...config } as typeof config
  const baseUrl = config.baseUrl.replace(/\/$/u, '')
  const url = `${baseUrl}/v0/purl/file-list/${encodeURIComponent(purlStr)}`
  const sdk = createToolSdk(config)

  config.onRequest?.(url)
  let result
  try {
    result = await sdk.getPurlFileList(purlStr, {
      maxResponseSize: FILE_LIST_MAX_RESPONSE_SIZE,
    })
  } catch (e) {
    const error = unwrapSdkServerError(e, 'file-list endpoint')
    if (error instanceof UpstreamHttpError) {
      throw error
    }
    throw new Error(`file-list request to ${url} failed: ${errorMessage(e)}`, {
      cause: e,
    })
  }
  if (!result.success) {
    // Invalid JSON on a 200 (and other sub-300 SDK failures) stay Errors.
    // 3xx is a non-2xx answer and must keep its status as UpstreamHttpError.
    if (result.status < 300) {
      throw new Error(
        `file-list request to ${url} failed: ${result.error}${
          result.cause ? ` (${result.cause})` : ''
        }`,
      )
    }
    throw new UpstreamHttpError(
      result.status,
      `file-list endpoint ${result.status} for ${url}: ${result.error}`,
    )
  }

  const includeHashes = config.includeHashes === true
  const files = extractFileList(
    result.data,
    includeHashes ? { includeHashes: true } : {},
  )
  const fileEntries = files.filter(f => f.type === 'file')
  const totalBytes = fileEntries.reduce((sum, f) => sum + (f.size ?? 0), 0)
  const tree = renderTree(files, { showSize: true, showHash: includeHashes })

  return {
    purl: purlStr,
    fileCount: fileEntries.length,
    totalBytes,
    files,
    tree,
  }
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes}B`
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)}K`
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)}M`
}

/**
 * Render a sorted list of file entries as an indented tree using box-drawing
 * characters. Directories sort before files; siblings sort alphabetically.
 * Files include size and (optionally) hash inline.
 */
export function renderTree(
  entries: FileListEntry[],
  options: {
    showSize?: boolean | undefined
    showHash?: boolean | undefined
  } = {},
): string {
  const showSize = options.showSize !== false
  const showHash = options.showHash === true
  const root = buildTree(entries)
  const lines: string[] = []

  const walk = (node: TreeNode, prefix: string): void => {
    const kids = Array.from(node.children.values()).toSorted((a, b) => {
      if (a.isFile !== b.isFile) {
        return a.isFile ? 1 : -1
      }
      return a.name.localeCompare(b.name)
    })
    for (let i = 0; i < kids.length; i += 1) {
      const kid = kids[i]!
      const last = i === kids.length - 1
      const branch = last ? '└── ' : '├── '
      const cont = last ? '    ' : '│   '
      let line = prefix + branch + kid.name
      if (kid.isFile) {
        const meta: string[] = []
        if (showSize && kid.size !== undefined) {
          meta.push(formatSize(kid.size))
        }
        if (showHash && kid.hash) {
          meta.push(kid.hash)
        }
        if (meta.length) {
          line += `  ${meta.join('  ')}`
        }
      } else {
        line += '/'
      }
      lines.push(line)
      // A degenerate listing can name a path as both a file and a parent
      // (e.g. `a` and `a/b`); still walk the children so no leaf is dropped.
      if (kid.children.size > 0) {
        walk(kid, prefix + cont)
      }
    }
  }

  walk(root, '')
  return lines.join('\n')
}
