import { constants as bufferConstants } from 'node:buffer'

import { fetchBlob as fetchSdkBlob } from '@socketsecurity/sdk'
import type { BlobResult } from '@socketsecurity/sdk'

import { UpstreamHttpError } from './tool-outcome.mts'

export type { BlobResult }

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

// The SDK reports a non-2xx blob response only in its error message.
const BLOB_STATUS_PATTERN = /^blob fetch (\d{3}) for /u

/**
 * Fetch a content-addressed blob from socketusercontent.com (or a compatible
 * host) through the Socket SDK's `fetchBlob()`, which handles single (`Q`) and
 * chunked (`S`) hashes, the `maxBytes` cap, and binary detection.
 *
 * This wrapper keeps three behaviors the SDK call does not have on its own:
 *
 * - An empty hash is refused before any request.
 * - A non-2xx response throws an `UpstreamHttpError` carrying the status, so the
 *   tool outcome tells a 404 from a 5xx.
 * - Whole responses are read and then truncated, as before: the SDK otherwise
 *   rejects a single response larger than `maxBytes` (min 1 MB) outright, and
 *   skips its content-hash check, which the old client never ran.
 */
export async function fetchBlob(
  hash: string,
  config: FetchBlobConfig,
): Promise<BlobResult> {
  // `hash` is user-supplied (the package_file_contents MCP arg). An empty
  // string would issue a doomed fetch of `/blob/`; reject it up front.
  config = { __proto__: null, ...config } as typeof config
  if (!hash) {
    throw new Error('fetchBlob requires a non-empty blob hash')
  }
  try {
    return await fetchSdkBlob(hash, {
      ...config,
      maxResponseBytes: bufferConstants.MAX_LENGTH,
      verifyHash: false,
    })
  } catch (e) {
    const status =
      e instanceof Error ? BLOB_STATUS_PATTERN.exec(e.message)?.[1] : undefined
    if (status !== undefined && e instanceof Error) {
      throw new UpstreamHttpError(Number(status), e.message)
    }
    throw e
  }
}
