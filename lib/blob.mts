import { errorMessage } from '@socketsecurity/lib/errors/message'
import { httpRequest } from '@socketsecurity/lib/http-request/request'

import { UpstreamHttpError } from './tool-outcome.mts'

export interface BlobResult {
  bytes: number
  contentType: string | undefined
  binary: boolean
  truncated: boolean
  text: string
  // The bytes (at most `maxBytes`) when `binary` is set, so a resource read
  // can return them as a base64 `blob`. Text blobs carry `text` instead.
  data?: Uint8Array | undefined
}

export interface FetchBlobConfig {
  baseUrl: string
  userAgent?: string | undefined
  // Extra headers merged into the outbound request. Values overwrite
  // user-agent if it's set here.
  extraHeaders?: Record<string, string> | undefined
  // Hard cap on bytes returned. Larger blobs are truncated and flagged.
  maxBytes?: number | undefined
  // Called with the resolved URL right before each request is dispatched
  // (chunked blobs fire this multiple times).
  onRequest?: ((url: string) => void) | undefined
}

const DEFAULT_MAX_BYTES = 1024 * 1024 // 1 MB

// Socket blob hashes are Q-prefixed (raw) or S-prefixed (chunked) base64url.
export const BLOB_HASH_PATTERN = /^[QS][A-Za-z0-9_-]+$/u

export class InvalidBlobHashError extends Error {
  constructor() {
    super('invalid blob hash')
    this.name = 'InvalidBlobHashError'
  }
}

export function isBlobHash(hash: string): boolean {
  return BLOB_HASH_PATTERN.test(hash)
}

export interface ChunkedManifest {
  _version?: unknown | undefined
  size?: unknown | undefined
  chunks?: unknown | undefined
  offset?: unknown | undefined
}

export interface RawFetchResult {
  bytes: Uint8Array
  contentType: string | undefined
}

export interface ChunkedFetchResult {
  // Concatenated chunk bytes, possibly less than `totalSize` when stopped
  // early at maxBytes.
  bytes: Uint8Array
  // Total file size from the manifest, regardless of how many chunks were
  // fetched.
  totalSize: number
  // True when chunks past the cap were skipped and the manifest gave no
  // size: the file is bigger than `bytes`, by an unknown amount.
  partial: boolean
}

/**
 * Fetch a content-addressed blob from socketusercontent.com (or compatible
 * host). Handles both single-blob (Q-prefixed) and chunked (S-prefixed) hashes:
 * chunked blobs are reconstructed by fetching the manifest at the Q-swapped
 * hash and then pulling each listed chunk. Returns text content when the bytes
 * decode as UTF-8 without NULs; otherwise marks the response as binary so
 * callers can refuse to ship it to an LLM. Bytes beyond `maxBytes` are
 * dropped.
 */
export async function fetchBlob(
  hash: string,
  config: FetchBlobConfig,
): Promise<BlobResult> {
  // `hash` is user-supplied (the package_file_contents MCP arg). An empty
  // string makes `hash[0]` undefined, silently selecting the raw-blob
  // branch below and issuing a doomed fetch; reject it up front instead.
  config = { __proto__: null, ...config } as typeof config
  if (!hash) {
    throw new Error('fetchBlob requires a non-empty blob hash')
  }
  if (!isBlobHash(hash)) {
    throw new InvalidBlobHashError()
  }
  const maxBytes = config.maxBytes ?? DEFAULT_MAX_BYTES

  let buf: Uint8Array
  let contentType: string | undefined
  let originalSize: number
  let partial = false

  if (hash.charCodeAt(0) === 83 /* 'S' */) {
    const chunked = await fetchChunkedBytes(hash, config, maxBytes)
    buf = chunked.bytes
    originalSize = chunked.totalSize
    partial = chunked.partial
    contentType = undefined
  } else {
    const raw = await fetchRawBytes(hash, config)
    buf = raw.bytes
    originalSize = buf.length
    contentType = raw.contentType
  }

  const truncated = originalSize > maxBytes || partial
  const bodyBytes = buf.length > maxBytes ? buf.subarray(0, maxBytes) : buf
  // The cut can split a multi-byte UTF-8 character; back off to the start of
  // it so a text file over the cap still decodes as text.
  const decoded = tryDecodeText(
    truncated ? bodyBytes.subarray(0, utf8Boundary(bodyBytes)) : bodyBytes,
  )

  return {
    bytes: originalSize,
    contentType,
    binary: decoded === undefined,
    truncated,
    text: decoded ?? '',
    // A cut binary is never served, so only a complete one keeps its bytes.
    ...(decoded === undefined && !truncated ? { data: bodyBytes } : {}),
  }
}

/**
 * Resolve an S-prefixed chunked blob: fetch the manifest at the Q-swapped hash,
 * then fetch the chunks listed in the manifest and concatenate. Honors
 * `maxBytes` by stopping at the first chunk past the cap (using the manifest's
 * `offset` array when present, otherwise running totals).
 */
export async function fetchChunkedBytes(
  sHash: string,
  config: FetchBlobConfig,
  maxBytes: number,
): Promise<ChunkedFetchResult> {
  const manifestHash = `Q${sHash.slice(1)}`
  const manifestRaw = await fetchRawBytes(manifestHash, config)

  let manifest: unknown
  try {
    manifest = JSON.parse(new TextDecoder('utf-8').decode(manifestRaw.bytes))
  } catch (e) {
    throw new Error(
      `chunked blob manifest at ${manifestHash} is not valid JSON: ${errorMessage(e)}`,
    )
  }
  if (!isChunkedManifest(manifest)) {
    throw new Error(
      `chunked blob manifest at ${manifestHash} is not a JSON object`,
    )
  }
  const rawChunks = manifest.chunks
  if (!isStringArray(rawChunks) || rawChunks.some(c => !c)) {
    throw new Error(
      `chunked blob manifest at ${manifestHash} is missing a valid 'chunks' array`,
    )
  }
  const chunks = rawChunks
  const totalSize = typeof manifest.size === 'number' ? manifest.size : -1
  // Offsets are usable only when every entry is a number AND there's one per
  // chunk. Check both together so a single non-numeric entry yields undefined
  // (skip the optimization) rather than a short, mismatched array.
  const rawOffset = manifest.offset
  const offsets =
    Array.isArray(rawOffset) &&
    rawOffset.length === chunks.length &&
    rawOffset.every(n => typeof n === 'number')
      ? rawOffset
      : undefined

  // Decide how many chunks we actually need. With offsets we can stop at the
  // first chunk whose start is at or past maxBytes; without, we fetch
  // everything and truncate after concatenation.
  let needed = chunks.length
  if (offsets) {
    needed = 0
    for (let i = 0; i < chunks.length; i += 1) {
      if (offsets[i]! >= maxBytes) {
        break
      }
      needed = i + 1
    }
  }

  const chunkBuffers = await Promise.all(
    chunks
      .slice(0, needed)
      .map(async c => (await fetchRawBytes(c, config)).bytes),
  )

  let total = 0
  for (const cb of chunkBuffers) {
    total += cb.length
  }
  const concat = new Uint8Array(total)
  let pos = 0
  for (const cb of chunkBuffers) {
    concat.set(cb, pos)
    pos += cb.length
  }

  return {
    bytes: concat,
    totalSize: totalSize >= 0 ? totalSize : total,
    partial: totalSize < 0 && needed < chunks.length,
  }
}

// Single GET against `/blob/<hash>`. No prefix logic.
export async function fetchRawBytes(
  hash: string,
  config: FetchBlobConfig,
): Promise<RawFetchResult> {
  config = { __proto__: null, ...config } as typeof config
  let encodedHash: string
  try {
    encodedHash = encodeURIComponent(hash)
  } catch (e) {
    if (e instanceof URIError) {
      throw new InvalidBlobHashError()
    }
    throw e
  }
  const url = `${config.baseUrl.replace(/\/$/u, '')}/blob/${encodedHash}`

  const headers: Record<string, string> = {}
  if (config.userAgent) {
    headers['user-agent'] = config.userAgent
  }
  if (config.extraHeaders) {
    Object.assign(headers, config.extraHeaders)
  }

  config.onRequest?.(url)
  let res
  try {
    res = await httpRequest(url, { headers })
  } catch (e) {
    throw new Error(`blob request to ${url} failed: ${errorMessage(e)}`, {
      cause: e,
    })
  }
  if (!res.ok) {
    throw new UpstreamHttpError(
      res.status,
      `blob fetch ${res.status} for ${url}: ${res.text()}`,
    )
  }

  const contentTypeHeader = res.headers['content-type']
  return {
    bytes: new Uint8Array(res.arrayBuffer()),
    contentType:
      typeof contentTypeHeader === 'string' ? contentTypeHeader : undefined,
  }
}

// The length of `bytes` without a trailing, incomplete UTF-8 sequence.
export function utf8Boundary(bytes: Uint8Array): number {
  let end = bytes.length
  // Step back over at most three continuation bytes (10xxxxxx).
  for (
    let i = 0;
    i < 3 && end > 0 && (bytes[end - 1]! & 0xc0) === 0x80;
    i += 1
  ) {
    end -= 1
  }
  // Drop the lead byte too when its sequence is cut short.
  const lead = end > 0 ? bytes[end - 1]! : 0
  const need = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1
  return need > bytes.length - end + 1 ? end - 1 : bytes.length
}

// Type guard so manifest `chunks` narrows without an unsafe cast.
export function isChunkedManifest(value: unknown): value is ChunkedManifest {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(v => typeof v === 'string')
}

/**
 * Decode bytes as UTF-8 in fatal mode to detect binary content. Returns
 * undefined if the bytes don't form valid UTF-8 or contain a NUL byte (typical
 * binary marker).
 */
export function tryDecodeText(bytes: Uint8Array): string | undefined {
  // NUL bytes inside the first 4 KB strongly suggest binary; cheap pre-check.
  const probeEnd = Math.min(bytes.length, 4096)
  for (let i = 0; i < probeEnd; i += 1) {
    if (bytes[i] === 0) {
      return undefined
    }
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return undefined
  }
}
