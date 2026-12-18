/**
 * @file Opt-in tool-call completion events for a hosting parent process. When
 *   this server runs as a Node child process with an IPC channel and
 *   SOCKET_MCP_TOOL_COMPLETION_IPC is set, every dispatched `tools/call` sends
 *   the parent exactly one bounded message: the tool, its outcome, the failure
 *   cause, the credential path, the host-assigned traffic class, the client
 *   family, the plugin source and the duration. It never carries arguments,
 *   results, tokens, identity hashes or any other request text, so a host can
 *   turn it straight into metrics. The one exception is a request on which the
 *   host set a valid `x-socket-mcp-call-id`: that message also echoes the call
 *   id, the JSON-RPC id and the validated resources the audit event records, so
 *   the host can join it to its own request for an audit log. A tool error
 *   returned inside a 200 response is visible here, where the transport cannot
 *   see it. Without the channel or the variable this module sends nothing.
 */

import process from 'node:process'

import { envBool } from './env.mts'
import type { ClientFamily } from './client-family.mts'
import type { FailureCause } from './error-reporting.mts'
import type {
  ToolAuditClient,
  ToolAuditOutcome,
  ToolAuditResource,
} from './tool-audit-event.mts'

export const TOOL_COMPLETION_IPC_ENV = 'SOCKET_MCP_TOOL_COMPLETION_IPC'

// The host sets this request header to `probe` on its own synthetic checks
// and strips any value a public client sent. Anything else reads as `user`.
export const TOOL_COMPLETION_TRAFFIC_HEADER = 'x-socket-mcp-traffic'

// The host strips any value a public client sent and sets its own lowercase
// UUID per request. Any other value counts as absent, so the message stays in
// its metrics-only shape.
export const TOOL_COMPLETION_CALL_ID_HEADER = 'x-socket-mcp-call-id'

const CALL_ID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u

export const TOOL_COMPLETION_EVENT_TYPE = 'socket-mcp.tool_call.completed'

// `operator` is the local stdio user; `none` is an HTTP call without a token,
// which the dispatcher refuses before any tool runs.
export type ToolCompletionCredential = 'api_key' | 'none' | 'oauth' | 'operator'

export type ToolCompletionTraffic = 'probe' | 'user'

export interface ToolCompletionEventV1 {
  readonly type: typeof TOOL_COMPLETION_EVENT_TYPE
  readonly version: 1
  readonly cause: FailureCause | 'none'
  readonly credential: ToolCompletionCredential
  readonly durationMs: number
  // The calling client, bucketed into the fixed `ClientFamily` list, so it is
  // safe as a metrics label. `unknown` when the request named no client.
  readonly family: ClientFamily
  readonly outcome: ToolAuditOutcome
  // The Socket plugin the request says it came through, from the same list,
  // or `none` for traffic with no marker.
  readonly source: ClientFamily | 'none'
  // A registered tool name, or `other` for a name this server does not serve.
  readonly tool: string
  readonly traffic: ToolCompletionTraffic
  // The fields below appear only when the request carried a valid call id.
  readonly callId?: string | undefined
  // The JSON-RPC id, normalized as the audit event's `requestId` is.
  readonly requestId?: string | number | undefined
  // The audit event's validated resources, empty for invalid or unknown calls.
  readonly resources?: readonly ToolAuditResource[] | undefined
  readonly resourcesTruncated?: boolean | undefined
}

// What the audit event recorded for the call, echoed only with a call id.
export interface ToolCompletionAudit {
  readonly requestId: string | number | undefined
  readonly resources: readonly ToolAuditResource[]
  readonly resourcesTruncated: boolean
}

export interface ToolCompletionInput {
  readonly audit?: ToolCompletionAudit | undefined
  readonly callIdHeader?: string | null | undefined
  // The normalized client of the request (`normalizeClient`), when it has one.
  readonly client?: ToolAuditClient | undefined
  readonly cause: FailureCause | undefined
  readonly credential: ToolCompletionCredential
  readonly durationMs: number
  readonly outcome: ToolAuditOutcome
  readonly registered: boolean
  readonly tool: string
  readonly trafficHeader: string | null | undefined
}

export function buildToolCompletionEvent(
  input: ToolCompletionInput,
): ToolCompletionEventV1 {
  const callId = parseToolCompletionCallId(input.callIdHeader)
  const audit = input.audit
  return {
    type: TOOL_COMPLETION_EVENT_TYPE,
    version: 1,
    cause: input.cause ?? 'none',
    credential: input.credential,
    durationMs: Number.isFinite(input.durationMs)
      ? Math.max(0, Math.round(input.durationMs))
      : 0,
    family: input.client?.family ?? 'unknown',
    outcome: input.outcome,
    source: input.client?.source ?? 'none',
    tool: input.registered ? input.tool : 'other',
    traffic:
      input.trafficHeader?.trim().toLowerCase() === 'probe' ? 'probe' : 'user',
    ...(callId === undefined
      ? {}
      : {
          callId,
          ...(audit?.requestId === undefined
            ? {}
            : { requestId: audit.requestId }),
          resources: audit?.resources ?? [],
          resourcesTruncated: audit?.resourcesTruncated ?? true,
        }),
  }
}

function parseToolCompletionCallId(
  header: string | null | undefined,
): string | undefined {
  return typeof header === 'string' && CALL_ID_RE.test(header)
    ? header
    : undefined
}

export function isToolCompletionChannelEnabled(): boolean {
  return (
    envBool(TOOL_COMPLETION_IPC_ENV) &&
    typeof process.send === 'function' &&
    process.connected
  )
}

// Send one event to the parent. Never throws and never waits: a closed or
// failing channel drops the event rather than touching the tool call.
export function emitToolCompletionEvent(event: ToolCompletionEventV1): void {
  sendHostedEvent(event)
}

export function emitOAuthResourceRejection(
  reason: 'missing_audience' | 'resource_mismatch',
): void {
  sendHostedEvent({
    type: 'socket-mcp.oauth.resource_rejected',
    version: 1,
    reason,
  })
}

function sendHostedEvent(
  event:
    | ToolCompletionEventV1
    | {
        readonly type: 'socket-mcp.oauth.resource_rejected'
        readonly version: 1
        readonly reason: 'missing_audience' | 'resource_mismatch'
      },
): void {
  if (!isToolCompletionChannelEnabled()) {
    return
  }
  try {
    process.send?.(event, undefined, undefined, ignoreSendError)
  } catch {
    // The channel closed between the check and the send.
  }
}

// An idle IPC channel would otherwise keep this process alive after the HTTP
// server closes, so the parent's stop signal is what ends it.
export function releaseToolCompletionChannel(): void {
  if (envBool(TOOL_COMPLETION_IPC_ENV)) {
    process.channel?.unref()
  }
}

function ignoreSendError(): void {}
