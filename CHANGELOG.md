# Changelog

All notable changes to `@socketsecurity/mcp` will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.9.0](https://github.com/SocketDev/socket-mcp/releases/tag/v0.9.0) - 2026-12-17

### Features

- **`skills`** — serve MCP Skills (`io.modelcontextprotocol/skills`) over `skills/list` and `skills/get`, with each skill's `SKILL.md` at `skill://socket/<name>/SKILL.md` through `resources/list` and `resources/read`. Two skills ship: `watch-socket-alerts` and `apply-socket-patch` (SURF-2272) (#245) (22b3d53)
- **`events`** — serve MCP Events (`io.modelcontextprotocol/events`, Beta) over `events/list` and `events/stream`: `socket.alert.created` for new alerts and `socket.patch.available` for alerts that gain a Socket Certified Patch, scoped by org and optionally repo, package and severity, polled every `SOCKET_MCP_EVENTS_POLL_MS` (default 60 s). Over HTTP, `events/stream` needs an `Mcp-Name` header matching the event name, and on OAuth deployments the `alerts:list` scope (SURF-2271) (#245) (22b3d53)
- **`telemetry`** — record the calling client in each `socket.mcp.tool_call` audit event: a bounded client family (`claude-code`, `cursor`, `codex`, …, `other`, `unknown`) plus the reported name and version (#275, #276) (d75e2ee, 5440050)
- **`telemetry`** — record which Socket plugin a request came through, from an `X-Socket-Source` header or `?source=` query parameter, as a bounded `source` and `sourceVersion` on the audit event (#279) (507806c)
- **`telemetry`** — add the bounded client `family` and plugin `source` to the `socket-mcp.tool_call.completed` IPC event, so a host can build per-agent tool metrics (#280) (1de769c)
- **`telemetry`** — echo a host-set `X-Socket-MCP-Call-Id` on the `socket-mcp.tool_call.completed` IPC event, with the JSON-RPC id and the audited resources, so a host can join each call to its outcome for audit logs (SURF-1601) (#300)

## [0.8.0](https://github.com/SocketDev/socket-mcp/releases/tag/v0.8.0) - 2026-12-16

> **⚠ BREAKING: `--http` listens on `127.0.0.1` by default.** It used to bind every IPv4 and IPv6 interface. A self-hosted HTTP server that other machines must reach, such as one in a container, now needs `--host 0.0.0.0` or `MCP_HOST=0.0.0.0`. Local stdio is unchanged (#261).

### Features

- **`http`** — report tool outcomes to a hosting process over Node IPC, opted in with `SOCKET_MCP_TOOL_COMPLETION_IPC=1`, so a host can tell a failed tool result inside HTTP 200 from a successful one (#266) (16535c6)

### Fixes

- **`http`** — **BREAKING:** bind local HTTP mode to `127.0.0.1` by default, with a new `--host <address>` flag that takes precedence over `MCP_HOST` and a warning on a non-loopback bind (SEC-974) (#261) (820f89b)
- **`oauth`** — SSRF-harden issuer discovery and token introspection requests (SEC-976) (#260) (4c3e93f)
- **`depscore`** — poll for packages Socket has not scanned yet instead of reporting them missing (SURF-2362) (#265) (1b8bca1)
- **`depscore`** — name each requested package Socket did not find (#272) (f3447a7)
- **`depscore`** — handle `validateRequiredByType` errors (DEPSCAN-4P0N) (#262) (bea8bcc)
- **`organizations`** — send the access token as Bearer auth (SURF-2403) (#268) (08bf547)
- **`threat_feed`** — page with `startAfterCursor` instead of the deprecated `page_cursor` (SURF-2363) (#264) (3782773)
- **`deps`** — update the Socket SDK to 4.5.0, which keeps SDK debug logs off the stdio stream (#273) (1ea123d)

## [0.7.0](https://github.com/SocketDev/socket-mcp/releases/tag/v0.7.0) - 2026-12-01

> **⚠ BREAKING: sign-in is required for every tool.** There is no anonymous use of the hosted server or of a self-hosted HTTP server. Every request needs the caller's own OAuth access token or Socket API token, and a request without one gets `401`. The hosted server must run with OAuth enabled (`SOCKET_OAUTH_ISSUER`, `SOCKET_OAUTH_INTROSPECTION_CLIENT_ID`, `SOCKET_OAUTH_INTROSPECTION_CLIENT_SECRET`) so clients can sign in from the `WWW-Authenticate` challenge. Local stdio is unchanged. The README and `docs/service.md` describe the sign-in flow, the scopes to request, and how each client steps up (#250, #254, #258).

### Features

- **`http`** — **BREAKING:** require a Socket API token on every request without OAuth. A self-hosted HTTP server with OAuth off answers any request without `Authorization: Bearer <token>` with `401`, `initialize` and `tools/list` included, and never uses `SOCKET_API_TOKEN` on a caller's behalf (#256) (d233883)

### Fixes

- **`auth`** — **BREAKING:** require a caller token for every tool call, including `depscore`, `package_file_contents` and `package_file_grep`. A call without one gets `AUTH_REQUIRED`, and `depscore` no longer falls back to the server's `SOCKET_API_TOKEN` (#255) (dfe8c90)
- **`http`** — check OAuth scopes per tool call, not per request. A valid token that lacks a scope can still `initialize` and list tools, and only a call to a tool that needs the missing scope gets a `403 insufficient_scope` step-up challenge (#252) (6a28245)

## [0.6.0](https://github.com/SocketDev/socket-mcp/releases/tag/v0.6.0) - 2026-11-30

### Features

- **`http`** — trace tool calls to Sentry (#246) (03f98ae)

### Fixes

- **`deps`** — update the MCP SDK, Hono and node-forge past 26 security advisories (#248) (e2cc22a)

## [0.5.0](https://github.com/SocketDev/socket-mcp/releases/tag/v0.5.0) - 2026-11-25

### Features

- **`http`** — opt-in Sentry error reporting (#243) (e19e21f)
- **`auth`** — browser OAuth login for stdio (#239) (00a0188)
- **`depscore`** — explain alert reasons (#238) (aee10e7)

## [0.4.0](https://github.com/SocketDev/socket-mcp/releases/tag/v0.4.0) - 2026-11-12

- Add validation and packaging for ChatGPT uploads (#229) (371fd53)
- Send a bare Bearer challenge when OAuth requests have no credentials (#230) (dee2454)
- Serve the OpenAI Apps domain verification challenge (#228) (dd0454f)
- Remove the retired release baseline (e1fb803)
- Run repository type checks and the package build in CI (591899f)
- Disable remote caching during npm publication (9df1d89)
- Preserve the verified trust bundle in CI setup (a1753af)

## [0.2.1](https://github.com/SocketDev/socket-mcp/releases/tag/v0.2.1) - 2026-09-17

### Fixed

- Show one Socket logo in the README and use text links for VS Code and Cursor installation.

## [0.2.0](https://github.com/SocketDev/socket-mcp/releases/tag/v0.2.0) - 2026-09-15

## [0.1.0](https://github.com/SocketDev/socket-mcp/releases/tag/v0.1.0) - 2026-09-14

### Features

- **`mcp`** — structured audit logging for MCP tool executions
- **`mcp`** — serve the stateless protocol with SDK v2

### Fixes

- **`telemetry`** — forward MCP client identity to Socket API
- **`build`** — exclude dependency documentation from bundles
- **`tooling`** — keep debug-client callbacks void
- **`tooling`** — identify the product entry point
- **`build`** — resolve the current fleet entry-point helpers
- **`oauth`** — reject expired tokens and verify reauthorization
- **`server`** — improve artifact lookup and request validation
- **`fuzz`** — find `.mts` targets and stay quiet when no targets match
- **`origin`** — trust the hosted deployment's Host over a strict Origin allowlist (#214)
- **`mcp`** — use Socket Lib's `isPlainObject` in `maskArgs`
- **`oauth`** — bind tokens to this resource server and strengthen discovery

## [0.0.20]

### Fixed

- OAuth-enabled HTTP deployments now accept `sktsec_` Socket API tokens sent
  in the `Authorization: Bearer <token>` header.

## [0.0.19]

### Features

- Organization tools now scope their results to the authenticated caller.

### Fixes

- Composer package URLs parse correctly: `packagist` is accepted as a composer
  alias, bare-name packages resolve, and the vendor namespace is split from the
  package name.
- The `depscore` tool no longer errors on packages with missing or non-numeric
  score data.
- The HTTP server limits the size of POST request bodies.
- OAuth tokens whose introspection response carries a malformed expiry are now
  rejected.

## [0.0.18]

### Fixes

- The `package_files` and `organizations` tools no longer fail with
  `Unexpected token` JSON errors against the live Socket API.

## [0.0.17]

Initial tracked release.
