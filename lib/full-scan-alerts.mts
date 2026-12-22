/**
 * @file Alert counts for the `scan_summary` tool, read from a full scan's
 *   NDJSON result. Raw HTTP: the SDK's `streamFullScan()` takes no query
 *   parameters, so it can neither ask for the stored result only
 *   (`if_cached=true`, which answers 404 for a scan not built yet instead of
 *   queueing a build or holding the request for minutes) nor leave out license
 *   details. The body can be very large: it is read line by line and never
 *   returned.
 */

import { createInterface } from 'node:readline'

import { httpRequest } from '@socketsecurity/lib/http-request/request'
import { isPlainObject } from '@socketsecurity/lib-stable/objects/predicates'

import { isNotCached } from './scans.mts'
import type { ScanApiConfig } from './scans.mts'
import { UpstreamHttpError } from './tool-outcome.mts'

// A scan's alert counts, from the visible (non-ignored) alerts on each
// artifact of the stored scan result.
export interface AlertCounts {
  artifacts: number
  alerts: number
  by_severity: Record<string, number>
  by_action: Record<string, number>
}

export type AlertCountsResult =
  | { ok: true; counts: AlertCounts }
  | { ok: false; reason: string }

// Stop reading a full-scan stream past this many characters (about as many
// bytes): the counts would take
// longer than the tool's deadline anyway.
const MAX_STREAM_CHARS = 256 * 1024 * 1024

/**
 * Count the alerts on a full scan by reading its NDJSON result line by line
 * (`GET /v0/orgs/{org}/full-scans/{id}`), without buffering the body. Asks for
 * the stored result only (`if_cached=true`), without license details: a scan
 * whose result is not stored answers 404, reported as unavailable, and the
 * read never queues a build. Alerts whose
 * action is `ignore` (muted by the org's policy) are left out.
 */
export async function fetchFullScanAlertCounts(
  config: ScanApiConfig,
  orgSlug: string,
  scanId: string,
): Promise<AlertCountsResult> {
  const url = new URL(
    `/v0/orgs/${encodeURIComponent(orgSlug)}/full-scans/${encodeURIComponent(scanId)}`,
    config.baseUrl,
  )
  url.searchParams.set('if_cached', 'true')
  url.searchParams.set('include_license_details', 'false')
  const response = await httpRequest(url.toString(), {
    headers: {
      Authorization: `Bearer ${config.authToken}`,
      ...(config.userAgent ? { 'User-Agent': config.userAgent } : {}),
    },
    ...(config.signal ? { signal: config.signal } : {}),
    stream: true,
  })
  const stream = response.rawResponse
  if (!stream) {
    throw new Error('full-scan endpoint returned no response stream')
  }
  try {
    if (!response.ok) {
      const error = new UpstreamHttpError(
        response.status,
        `full-scan endpoint ${response.status}: ${await readText(stream)}`,
      )
      if (isNotCached(error)) {
        return { ok: false, reason: 'Socket has not stored this scan’s result' }
      }
      throw error
    }
    const counts: AlertCounts = {
      artifacts: 0,
      alerts: 0,
      by_severity: { critical: 0, high: 0, middle: 0, low: 0 },
      by_action: {},
    }
    let chars = 0
    for await (const line of createInterface({
      input: stream,
      crlfDelay: Infinity,
    })) {
      chars += line.length + 1
      if (chars > MAX_STREAM_CHARS) {
        return { ok: false, reason: 'scan result is too large to summarize' }
      }
      if (!line.trim()) {
        continue
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(line)
      } catch {
        // JSON.parse quotes the line; keep scan content out of the result.
        return { ok: false, reason: 'scan result has a malformed line' }
      }
      countArtifactAlerts(counts, parsed)
    }
    // An abort or a dropped connection ends the stream without an error;
    // partial counts must not pass for the scan's.
    config.signal?.throwIfAborted()
    if (!stream.complete) {
      return { ok: false, reason: 'scan result stream ended early' }
    }
    return { ok: true, counts }
  } finally {
    stream.destroy()
  }
}

// Count one NDJSON line. Lines that are not artifacts (a trailing `scores`
// event, or anything without an alerts list) count nothing.
function countArtifactAlerts(counts: AlertCounts, line: unknown): void {
  if (!isPlainObject(line) || '_type' in line) {
    return
  }
  counts.artifacts += 1
  const alerts = Array.isArray(line['alerts']) ? line['alerts'] : []
  for (const alert of alerts) {
    if (!isPlainObject(alert)) {
      continue
    }
    const action =
      typeof alert['action'] === 'string' && alert['action']
        ? alert['action']
        : 'unknown'
    if (action === 'ignore') {
      continue
    }
    counts.alerts += 1
    counts.by_action[action] = (counts.by_action[action] ?? 0) + 1
    if (typeof alert['severity'] === 'string') {
      counts.by_severity[alert['severity']] =
        (counts.by_severity[alert['severity']] ?? 0) + 1
    }
  }
}

async function readText(stream: AsyncIterable<unknown>): Promise<string> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of stream) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
    chunks.push(buffer)
    size += buffer.length
    if (size > 4096) {
      break
    }
  }
  return Buffer.concat(chunks).toString('utf8').slice(0, 4096)
}
