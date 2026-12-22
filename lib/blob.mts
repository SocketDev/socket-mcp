import crypto from 'node:crypto'

import { errorMessage } from '@socketsecurity/lib/errors/message'
import { httpRequest } from '@socketsecurity/lib/http-request/request'

import { UpstreamHttpError } from './tool-outcome.mts'

export interface BlobResult {
  bytes: number
  // The last chunk was skipped and the manifest gave no total size.
  sizeIsLowerBound?: boolean | undefined
  contentType: string | undefined
  binary: boolean
  truncated: boolean
  text: string
  // The bytes (at most `maxBytes`) when `binary` is set, so a resource read
  // can return them as a base64 `blob`. Text blobs carry `text` instead.
  data?: Uint8Array | undefined
}

export function formatBlobSize(blob: BlobResult): string {
  return `${blob.sizeIsLowerBound ? 'at least ' : ''}${blob.bytes} bytes`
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

export class InvalidBlobHashError extends Error {
  constructor() {
    super('invalid blob hash')
    this.name = 'InvalidBlobHashError'
  }
}

export interface ChunkedManifest {
  _version?: unknown | undefined
  size?: unknown | undefined
  chunks?: unknown | undefined
  offset?: unknown | undefined
}

export interface ValidChunkedManifest {
  size: number | undefined
  chunks: string[]
  offset: number[]
}

export interface RawFetchResult {
  bytes: Uint8Array
  contentType: string | undefined
}

export interface ChunkedFetchResult {
  // Bytes of the chunks needed to cover maxBytes, possibly fewer than
  // `totalSize`.
  bytes: Uint8Array
  // Total file size, or the last known offset for a partial result.
  totalSize: number
  // True when chunks past the cap were skipped and the manifest gave no
  // size: the file is bigger than `bytes`, by an unknown amount.
  partial: boolean
}

const DEFAULT_MAX_BYTES = 1024 * 1024 // 1 MB

// Socket blob hashes: a 'Q' (single blob) or 'S' (chunked file) prefix plus
// base64url(sha256(bytes)) without padding. An 'S' hash's manifest lives at
// the 'Q'-swapped hash.
const BLOB_HASH_RE = /^[QS][A-Za-z0-9_-]{43}$/u
const CHUNK_HASH_RE = /^Q[A-Za-z0-9_-]{43}$/u

const CHUNKED_MANIFEST_VERSION = '2'

// Socket's chunker cuts chunks at 1 MiB at most, so a single-chunk file
// never exceeds it; the extra headroom keeps older, larger single blobs
// readable (truncated) while still bounding what one request can buffer.
const MAX_SINGLE_BLOB_RESPONSE_BYTES = 8 * 1024 * 1024
const MAX_MANIFEST_RESPONSE_BYTES = 1024 * 1024
const MAX_CHUNK_BYTES = 1024 * 1024
const MAX_MANIFEST_CHUNKS = 16_384
const MAX_CHUNKED_BLOB_BYTES = 4 * 1024 * 1024 * 1024
// Socket's chunker keeps every chunk but the last at 64 KiB or more; a
// quarter of that leaves slack while capping requests per read.
const MIN_EXPECTED_CHUNK_BYTES = 16 * 1024
const CHUNK_FETCH_CONCURRENCY = 4

export function isBlobHash(hash: string): boolean {
  return BLOB_HASH_RE.test(hash)
}

/**
 * Fetch a content-addressed blob from socketusercontent.com (or compatible
 * host). Handles both single-blob (Q-prefixed) and chunked (S-prefixed) hashes:
 * chunked blobs are reconstructed by fetching the manifest at the Q-swapped
 * hash and then pulling only the chunks needed to cover `maxBytes`. Every
 * response is size-capped and checked against its content hash. Returns text
 * content when the bytes decode as UTF-8 without NULs; otherwise marks the
 * response as binary so callers can refuse to ship it to an LLM. Bytes beyond
 * `maxBytes` are dropped.
 */
export async function fetchBlob(
  hash: string,
  config: FetchBlobConfig,
): Promise<BlobResult> {
  config = { __proto__: null, ...config } as typeof config
  if (!hash) {
    throw new Error('fetchBlob requires a non-empty blob hash')
  }
  if (!isBlobHash(hash)) {
    throw new InvalidBlobHashError()
  }
  const maxBytes = config.maxBytes ?? DEFAULT_MAX_BYTES
  if (
    !Number.isSafeInteger(maxBytes) ||
    maxBytes < 0 ||
    maxBytes > MAX_SINGLE_BLOB_RESPONSE_BYTES
  ) {
    throw new RangeError('Invalid blob maxBytes')
  }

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
    const raw = await fetchRawBytes(
      hash,
      config,
      MAX_SINGLE_BLOB_RESPONSE_BYTES,
    )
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
    ...(partial ? { sizeIsLowerBound: true } : {}),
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
 * validate it, then fetch (with bounded concurrency) only the chunks whose
 * start offset falls below `maxBytes`, writing each straight into place.
 */
export async function fetchChunkedBytes(
  sHash: string,
  config: FetchBlobConfig,
  maxBytes: number,
): Promise<ChunkedFetchResult> {
  const manifestHash = `Q${sHash.slice(1)}`
  const manifestRaw = await fetchRawBytes(
    manifestHash,
    config,
    MAX_MANIFEST_RESPONSE_BYTES,
  )

  let parsed: unknown
  try {
    parsed = JSON.parse(new TextDecoder('utf-8').decode(manifestRaw.bytes))
  } catch (e) {
    throw new Error(
      `chunked blob manifest at ${manifestHash} is not valid JSON: ${errorMessage(e)}`,
    )
  }
  const manifest = parseChunkedManifest(parsed, manifestHash)
  const { chunks, offset, size } = manifest

  let needed = 0
  while (needed < chunks.length && offset[needed]! < maxBytes) {
    needed += 1
  }
  const maxFetchedChunks = Math.ceil(maxBytes / MIN_EXPECTED_CHUNK_BYTES) + 1
  if (needed > maxFetchedChunks) {
    throw new Error(
      `chunked blob manifest at ${manifestHash} needs ${needed} chunks to cover ${maxBytes} bytes (limit ${maxFetchedChunks})`,
    )
  }

  // Without a size, only the last chunk has an unknown span. Reserve at
  // most one chunk for it and trim the result to the received bytes.
  const lastStart = offset.at(-1) ?? 0
  const end =
    offset[needed] ??
    size ??
    Math.min(lastStart + MAX_CHUNK_BYTES, MAX_CHUNKED_BLOB_BYTES)
  let received = end
  const out = new Uint8Array(end)
  let next = 0
  let failed = false
  const worker = async (): Promise<void> => {
    while (!failed && next < needed) {
      const index = next
      next += 1
      const start = offset[index]!
      const limit = offset[index + 1] ?? size
      const length = (limit ?? end) - start
      try {
        const { bytes } = await fetchRawBytes(chunks[index]!, config, length)
        if (limit === undefined) {
          received = start + bytes.length
        } else if (bytes.length !== length) {
          throw new Error(
            `chunk ${index} of ${sHash} is ${bytes.length} bytes; manifest says ${length}`,
          )
        }
        out.set(bytes, start)
      } catch (e) {
        failed = true
        throw e
      }
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(CHUNK_FETCH_CONCURRENCY, needed) }, worker),
  )

  return {
    bytes: out.subarray(0, received),
    totalSize: size ?? Math.max(lastStart, received),
    partial: size === undefined && needed < chunks.length,
  }
}

/**
 * Validate a decoded chunked-blob manifest against Socket's version 2 format:
 * Q-hash chunks, a matching offset per chunk starting at 0 and strictly
 * increasing, no chunk over MAX_CHUNK_BYTES, and bounded chunk count and size.
 */
export function parseChunkedManifest(
  value: unknown,
  manifestHash: string,
): ValidChunkedManifest {
  const fail = (reason: string): never => {
    throw new Error(`chunked blob manifest at ${manifestHash} ${reason}`)
  }
  if (!isChunkedManifest(value)) {
    return fail('is not a JSON object')
  }
  if (value._version !== CHUNKED_MANIFEST_VERSION) {
    return fail(`has unsupported version ${String(value._version)}`)
  }
  const { chunks, offset, size } = value
  if (!isStringArray(chunks) || chunks.some(c => !CHUNK_HASH_RE.test(c))) {
    return fail("is missing a valid 'chunks' array")
  }
  if (chunks.length > MAX_MANIFEST_CHUNKS) {
    return fail(`lists ${chunks.length} chunks (limit ${MAX_MANIFEST_CHUNKS})`)
  }
  if (
    size !== undefined &&
    (typeof size !== 'number' ||
      !Number.isSafeInteger(size) ||
      size < 0 ||
      size > MAX_CHUNKED_BLOB_BYTES)
  ) {
    return fail("has an invalid 'size'")
  }
  if (!isSafeIntegerArray(offset) || offset.length !== chunks.length) {
    return fail("has an 'offset' array that does not match its chunks")
  }
  const offsets = offset
  if (offsets.length === 0) {
    if (size !== 0) {
      return fail("has no chunks but a non-zero 'size'")
    }
    return { chunks, offset: offsets, size }
  }
  if (offsets[0] !== 0) {
    return fail("has an 'offset' array that does not start at 0")
  }
  for (let i = 0; i < offsets.length; i += 1) {
    const start = offsets[i]!
    const end = i + 1 < offsets.length ? offsets[i + 1]! : size
    if (
      start >= MAX_CHUNKED_BLOB_BYTES ||
      (end !== undefined && (end <= start || end - start > MAX_CHUNK_BYTES))
    ) {
      return fail(`has an invalid chunk span at index ${i}`)
    }
  }
  return { chunks, offset: offsets, size }
}

// Single GET against `/blob/<hash>`, capped at `maxResponseSize` bytes and
// verified against the hash it was fetched by.
export async function fetchRawBytes(
  hash: string,
  config: FetchBlobConfig,
  maxResponseSize: number,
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
    res = await httpRequest(url, {
      headers,
      maxResponseSize,
      followRedirects: false,
    })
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

  const bytes = new Uint8Array(res.arrayBuffer())
  verifyBlobHash(hash, bytes)

  const contentTypeHeader = res.headers['content-type']
  return {
    bytes,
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

/**
 * Throw unless `bytes` hash to `hash`. Q and S hashes share the same digest
 * body (sha256, base64url), so only the prefix is skipped.
 */
export function verifyBlobHash(hash: string, bytes: Uint8Array): void {
  const actual = crypto.hash('sha256', bytes, 'base64url')
  if (actual !== hash.slice(1)) {
    throw new Error(
      `blob integrity check failed for ${hash}: content hashes to Q${actual}`,
    )
  }
}

// Type guard so manifest `chunks` narrows without an unsafe cast.
export function isChunkedManifest(value: unknown): value is ChunkedManifest {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(v => typeof v === 'string')
}

export function isSafeIntegerArray(value: unknown): value is number[] {
  return Array.isArray(value) && value.every(v => Number.isSafeInteger(v))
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
