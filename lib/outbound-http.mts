/**
 * @file SSRF-safe outbound HTTP for URLs an operator or an OAuth issuer
 *   supplies (discovery and token introspection). `assertSafeHttpUrl` vets the
 *   URL text; this module vets where it actually connects. Every connection
 *   resolves the hostname once, refuses it if ANY answer is not a public
 *   address, and connects only to the answers it just vetted, so DNS
 *   rebinding cannot swap in an internal address between check and use.
 *   Redirects are re-checked hop by hop, or refused.
 */

import dns from 'node:dns'
import http from 'node:http'
import https from 'node:https'
import type { LookupAddress, LookupOptions } from 'node:dns'
import type { IncomingHttpHeaders } from 'node:http'

import { assertSafeHttpUrl } from './http.mts'
import {
  classifyAddress,
  isLocalhostName,
  isLoopbackAddress,
} from './outbound-address.mts'
import { buildMcpUserAgent } from './user-agent.mts'

const DEFAULT_TIMEOUT_MS = 30_000
const DEFAULT_MAX_RESPONSE_BYTES = 1024 * 1024
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])

// Resolve a hostname to every address it answers with. Injectable so tests
// never touch real DNS.
export type HostResolver = (hostname: string) => Promise<LookupAddress[]>

type LookupCallback = (
  error: NodeJS.ErrnoException | null,
  address: string | LookupAddress[],
  family?: number | undefined,
) => void

export interface SafeHttpRequestOptions {
  // Names the setting the URL came from, for error messages.
  label: string
  // Local-stack development only: allow `localhost` / 127.0.0.1 / ::1 over
  // either scheme (see assertSafeHttpUrl).
  allowLocalhost?: boolean | undefined
  body?: string | undefined
  headers?: Record<string, string> | undefined
  // Redirects to follow, each re-checked like the first URL. 0 (the default)
  // refuses any redirect.
  maxRedirects?: number | undefined
  maxResponseBytes?: number | undefined
  method?: string | undefined
  resolver?: HostResolver | undefined
  timeoutMs?: number | undefined
}

export interface SafeHttpResponse {
  headers: IncomingHttpHeaders
  ok: boolean
  status: number
  // The URL that produced this response, after any redirects.
  url: string
  text(): string
}

export const defaultHostResolver: HostResolver = hostname =>
  dns.promises.lookup(hostname, { all: true })

/**
 * A `net` lookup function that resolves through `resolver`, refuses the host
 * when any answer is not a public address, and hands the socket only the
 * answers it vetted. `allowLoopback` (local development) additionally accepts
 * loopback answers, and only those.
 */
export function createSafeLookup(config: {
  label: string
  resolver?: HostResolver | undefined
  allowLoopback?: boolean | undefined
}) {
  const { allowLoopback = false, label } = config
  const resolver = config.resolver ?? defaultHostResolver
  return function safeLookup(
    hostname: string,
    options: LookupOptions,
    callback: LookupCallback,
  ): void {
    resolvePublicAddresses(hostname, label, resolver, allowLoopback).then(
      addresses => {
        const usable = options.family
          ? addresses.filter(a => a.family === options.family)
          : addresses
        if (usable.length === 0) {
          const error: NodeJS.ErrnoException = new Error(
            `${label} host ${hostname} has no IPv${options.family} address`,
          )
          error.code = 'ENOTFOUND'
          callback(error, '')
        } else if (options.all) {
          callback(null, usable)
        } else {
          callback(null, usable[0]!.address, usable[0]!.family)
        }
      },
      (error: NodeJS.ErrnoException) => callback(error, ''),
    )
  }
}

/**
 * Resolve `hostname` and return its answers only if every one of them is a
 * public address. One private answer refuses the whole host: a resolver may
 * hand the answers to the socket in any order.
 */
export async function resolvePublicAddresses(
  hostname: string,
  label: string,
  resolver: HostResolver = defaultHostResolver,
  allowLoopback = false,
): Promise<LookupAddress[]> {
  const answers = await resolver(hostname)
  if (answers.length === 0) {
    throw new Error(`${label} host ${hostname} did not resolve to any address`)
  }
  for (let i = 0, { length } = answers; i < length; i += 1) {
    const { address } = answers[i]!
    if (allowLoopback && isLoopbackAddress(address)) {
      continue
    }
    const reason = classifyAddress(address)
    if (reason) {
      throw new Error(
        `${label} resolves to a private/loopback host and is refused (${reason}): ${hostname} -> ${address}`,
      )
    }
  }
  return answers
}

/**
 * Send one request to an operator/issuer-supplied URL with the SSRF guard
 * applied at every step: the URL is vetted, the connection is pinned to vetted
 * addresses, and each redirect target goes through the same checks (or is
 * refused when `maxRedirects` is 0). Credentials in `headers` are dropped on a
 * cross-origin redirect.
 */
export async function safeHttpRequest(
  rawUrl: string,
  options: SafeHttpRequestOptions,
): Promise<SafeHttpResponse> {
  const { allowLocalhost = false, label, maxRedirects = 0, resolver } = options
  let method = (options.method ?? 'GET').toUpperCase()
  let body = options.body
  let headers: Record<string, string> = { ...options.headers }
  let url = assertSafeHttpUrl(rawUrl, label, allowLocalhost)

  for (let hop = 0; ; hop += 1) {
    const response = await requestOnce(url, {
      allowLocalhost,
      body,
      headers,
      label,
      maxResponseBytes: options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES,
      method,
      resolver,
      timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    })
    const location = response.headers.location
    if (!REDIRECT_STATUSES.has(response.status) || !location) {
      return response
    }
    if (hop >= maxRedirects) {
      throw new Error(
        maxRedirects === 0
          ? `${label} answered HTTP ${response.status} redirecting to ${location}; redirects are not followed for this request. Fix: point it at the final URL.`
          : `${label} redirected more than ${maxRedirects} times; last hop pointed at ${location}`,
      )
    }
    const next = assertSafeHttpUrl(
      new URL(location, url).href,
      `${label} redirect target`,
      allowLocalhost,
    )
    if (next.origin !== url.origin) {
      headers = withoutCredentials(headers)
    }
    if (
      response.status === 303 ||
      ((response.status === 301 || response.status === 302) &&
        method === 'POST')
    ) {
      method = 'GET'
      body = undefined
      headers = withoutBodyHeaders(headers)
    }
    url = next
  }
}

function requestOnce(
  url: URL,
  config: {
    allowLocalhost: boolean
    body: string | undefined
    headers: Record<string, string>
    label: string
    maxResponseBytes: number
    method: string
    resolver: HostResolver | undefined
    timeoutMs: number
  },
): Promise<SafeHttpResponse> {
  const headers: Record<string, string> = {
    'user-agent': buildMcpUserAgent(),
    ...config.headers,
  }
  if (config.body !== undefined) {
    headers['content-length'] = String(Buffer.byteLength(config.body))
  }
  const lookup = createSafeLookup({
    label: config.label,
    resolver: config.resolver,
    allowLoopback: config.allowLocalhost && isLocalhostName(url.hostname),
  })
  const transport = url.protocol === 'https:' ? https : http

  // A hard deadline for the whole attempt, lookup included. The socket
  // `timeout` below only measures inactivity, so a server that trickles a
  // byte at a time could otherwise hold the request open indefinitely.
  const deadline = AbortSignal.timeout(config.timeoutMs)

  return new Promise<SafeHttpResponse>((resolve, reject) => {
    const fail = (error: Error) => {
      reject(
        error.name === 'AbortError' && deadline.aborted
          ? new Error(
              `${config.label} did not complete within ${config.timeoutMs}ms`,
              { cause: error },
            )
          : error,
      )
    }
    const req = transport.request(
      url,
      {
        method: config.method,
        headers,
        // A fresh socket per request: a pooled socket would skip the lookup.
        agent: false,
        lookup,
        signal: deadline,
        timeout: config.timeoutMs,
      },
      res => {
        const chunks: Buffer[] = []
        let received = 0
        res.on('data', (chunk: Buffer) => {
          received += chunk.length
          if (received > config.maxResponseBytes) {
            req.destroy(
              new Error(
                `${config.label} response exceeded ${config.maxResponseBytes} bytes`,
              ),
            )
            return
          }
          chunks.push(chunk)
        })
        res.on('error', fail)
        res.on('end', () => {
          const status = res.statusCode ?? 0
          const text = Buffer.concat(chunks).toString('utf8')
          resolve({
            headers: res.headers,
            ok: status >= 200 && status < 300,
            status,
            url: url.href,
            text: () => text,
          })
        })
      },
    )
    req.on('timeout', () => {
      req.destroy(
        new Error(`${config.label} timed out after ${config.timeoutMs}ms`),
      )
    })
    req.on('error', fail)
    req.end(config.body)
  })
}

function withoutBodyHeaders(
  headers: Record<string, string>,
): Record<string, string> {
  const kept: Record<string, string> = {}
  for (const key of Object.keys(headers)) {
    const lower = key.toLowerCase()
    if (lower !== 'content-type' && lower !== 'content-length') {
      kept[key] = headers[key]!
    }
  }
  return kept
}

function withoutCredentials(
  headers: Record<string, string>,
): Record<string, string> {
  const kept: Record<string, string> = {}
  for (const key of Object.keys(headers)) {
    const lower = key.toLowerCase()
    if (lower !== 'authorization' && lower !== 'cookie') {
      kept[key] = headers[key]!
    }
  }
  return kept
}
