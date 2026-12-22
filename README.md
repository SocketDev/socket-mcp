# Socket MCP Server

<a href="https://socket.dev/npm/package/@socketsecurity/mcp"><img src="https://badge.socket.dev/npm/package/@socketsecurity/mcp" alt="Socket Badge" height="20"></a>
<picture><img src="https://raw.githubusercontent.com/SocketDev/socket-mcp/v0.9.0/assets/repo/coverage.svg?v=d3f1fd881dda" height="20" alt="Coverage" /></picture>

[![Follow @SocketSecurity](https://img.shields.io/twitter/follow/SocketSecurity?style=social)](https://twitter.com/SocketSecurity)
[![Follow @socket.dev on Bluesky](https://img.shields.io/badge/Follow-@socket.dev-1DA1F2?style=social&logo=bluesky)](https://bsky.app/profile/socket.dev)

Socket MCP lets AI assistants query Socket's dependency security scores and metadata through the Model Context Protocol (MCP).
Use it to score a package, audit a `package.json`, or identify risky dependencies in a conversation.
Connect your MCP client to the hosted server at `https://mcp.socket.dev/` and authenticate through OAuth, or run the npm package yourself.

## ✨ Features

- 🔍 **Dependency Security Scanning** - Get comprehensive security scores for npm, PyPI, cargo, Maven, NuGet, RubyGems, Go Modules, and more ([supported ecosystems](https://docs.socket.dev/docs/language-support))
- 🌐 **Public Hosted Service** - Use our public server at `https://mcp.socket.dev/` and sign in through your MCP client's OAuth flow
- 🚀 **Multiple Deployment Options** - Run locally via stdio, HTTP, or use our service
- 🤖 **AI Assistant Integration** - Connect from MCP-compatible clients; OAuth behavior varies by client
- 📊 **Batch Processing** - Check multiple dependencies in a single request
- 🔒 **OAuth Sign-In** - Public server authenticates through your MCP client's OAuth flow; no API key to copy or manage

🛠️ This project is in early development and rapidly evolving.

## Install

### Option 1: Use the public Socket MCP server (recommended)

Connect to `https://mcp.socket.dev/` and sign in with Socket OAuth. You do not need an API key. See [Compatibility](#compatibility).

> [!NOTE]
> **Since 0.7.0**, every tool needs sign-in, including package scoring and package file reads, and the hosted server has no anonymous mode. A client that connects without signing in gets HTTP `401` on its first request, before any tool is listed. The `WWW-Authenticate` header points to the server's OAuth metadata and names the scopes the server advertises. Clients that support MCP authorization start sign-in from that response. Others need an explicit sign-in step.

> [!NOTE]
> **`dependency_search` needs a new scope, `dependencies:list`.** A sign-in made before the hosted server advertised it lacks that scope: other tools keep working with that token, and `dependency_search` answers `403 insufficient_scope`. Clients that step up ask you to approve the extra scope. Clients that don't, such as Codex and Claude Code, need you to clear the saved sign-in and authorize again (see [Sign-in and scope step-up by client](#sign-in-and-scope-step-up-by-client)). For the local stdio server, update to this version and run `socket-mcp login` again; until then `dependency_search` returns the API's `403` error.
>
> **`license_check` needs `license-policy:read`.** The hosted server doesn't request that scope yet, so until it does, `license_check` returns the API's `403` error. Once it does, sign-ins from before then get `403 insufficient_scope` on `license_check` only, and clients that don't step up need a fresh sign-in.

- [Install in VS Code](https://vscode.dev/redirect/mcp/install?name=socket-mcp&config=%7B%22url%22%3A%22https%3A%2F%2Fmcp.socket.dev%2F%22%2C%22type%22%3A%22http%22%7D)
- [Install in Cursor](https://cursor.com/install-mcp?name=socket-mcp&config=eyJ0eXBlIjoiaHR0cCIsInVybCI6Imh0dHBzOi8vbWNwLnNvY2tldC5kZXYvIn0%3D)

<details><summary><b>Manual install - Claude Desktop / Claude Code</b></summary>

Add the hosted server through Claude's [custom connector settings](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp). The Developer configuration file is for local servers.

1. Open Customize > Connectors in Claude.
2. Select **Add custom connector** and enter `https://mcp.socket.dev/` as the server URL. On Team and Enterprise plans, an organization owner adds the connector through Organization settings > Connectors first.
3. Select **Connect** and complete the Socket authorization flow when prompted.
4. Enable the connector for your conversation, then ask Claude "Check the security score for express version 4.18.2".

For Claude Code, add the server:

```sh
claude mcp add --transport http socket-mcp https://mcp.socket.dev/
```

Then run `/mcp`, select `socket-mcp`, choose **Authenticate** (or **Re-authenticate**, if shown), and approve access in your browser. An "authenticated" status before sign-in does not mean organization tools are ready.

</details>

<details><summary><b>Manual install - Codex CLI</b></summary>

Add the server:

```sh
codex mcp add socket-mcp --url https://mcp.socket.dev/
```

Codex starts sign-in during this command and asks for the scopes the server advertises. You may see an `invalid_scope` page before Codex automatically retries with the MCP read permissions. Complete the browser authorization on the retry.

Don't pin `scopes` in `~/.codex/config.toml` or pass `--scopes` to `codex mcp login`. A pinned list overrides discovery, and Codex doesn't step up when the server answers `403 insufficient_scope`, so a token missing a scope stays stuck (see [openai/codex#20518](https://github.com/openai/codex/issues/20518) and [this production case](https://github.com/openai/codex/issues/20518#issuecomment-7201895143)). If you must pin, list every scope, and update the list whenever Socket MCP adds a scope:

```toml
[mcp_servers.socket-mcp]
url = "https://mcp.socket.dev/"
scopes = [
  "packages:list",
  "alerts:list",
  "threat-feed:list",
  "dependencies:list",
]
```

If Codex reports `403 insufficient_scope`, the saved token is missing a scope. There are two common causes:

- A pinned `scopes` list that leaves a scope out.
- An older sign-in. Some earlier sign-ins granted only `packages:list`, and sign-ins before `dependency_search` shipped lack `dependencies:list`. Refreshing a token keeps the scopes it was first granted, so the token stays short of the newer scopes and the tools that need them keep failing.

Signing in again doesn't fix this while Codex holds the old token. Clear it first, remove any pinned `scopes` line, then sign in:

```sh
codex mcp logout socket-mcp
# If present, delete `scopes = [...]` under [mcp_servers.socket-mcp] in ~/.codex/config.toml
codex mcp login socket-mcp
```

Complete the browser authorization when it opens.

With dynamic client registration, each sign-in creates a new OAuth client with Socket.

</details>

<details><summary><b>Manual install - VS Code</b></summary>

```sh
# For VS Code with GitHub Copilot
code --add-mcp '{"name":"socket-mcp","type":"http","url":"https://mcp.socket.dev/"}'
```

Or add to `.vscode/mcp.json`:

```json
{
  "servers": {
    "socket-mcp": {
      "type": "http",
      "url": "https://mcp.socket.dev/"
    }
  }
}
```

</details>

<details><summary><b>Manual install - Cursor</b></summary>

`Cursor Settings` → `MCP` → `Add new MCP Server`. Name `socket-mcp`, `http` type, URL `https://mcp.socket.dev/`.

```json
{
  "mcpServers": {
    "socket-mcp": {
      "type": "http",
      "url": "https://mcp.socket.dev/"
    }
  }
}
```

</details>

<details><summary><b>Manual install - Windsurf</b></summary>

Windsurf does not support `http` type MCP servers. Use the stdio configuration in Option 2 below, or the `serverUrl` form:

```json
{
  "mcpServers": {
    "socket-mcp": {
      "serverUrl": "https://mcp.socket.dev/"
    }
  }
}
```

</details>

<details><summary><b>Manual install - Factory</b></summary>

[Factory](https://factory.ai) is an AI-powered software engineering platform. Install the Socket MCP server with the Factory CLI:

```bash
droid mcp add socket https://mcp.socket.dev/ --type http
```

To self-host with an API key instead, see Option 2 below and register the stdio command with `droid mcp add`.

Alternatively, type `/mcp` within the Factory droid to manage MCP servers from an interactive UI. Learn more in the [Factory MCP documentation](https://docs.factory.com/harness/mcp).

</details>

### Clients that need a local bridge

Prefer your client's native remote HTTP connection to `https://mcp.socket.dev/` when available. For clients that only launch local stdio servers, install `mcp-remote` 0.8.3:

```bash
pnpm add --global mcp-remote@0.8.3
```

Add this local server configuration to your MCP client:

```json
{
  "mcpServers": {
    "socket": {
      "command": "mcp-remote",
      "args": ["https://mcp.socket.dev/"]
    }
  }
}
```

The bridge runs on your computer and receives OAuth redirects at `http://localhost:<port>/oauth/callback`. Keep it running while you authorize. Version 0.3.3 introduced the [mid-session authorization fix](https://github.com/punkpeye/mcp-remote/pull/340); the forwarding and reauthorization retry paths were verified against the published 0.8.3 package. A later [production browser run with 0.8.7](docs/hosted-oauth.md) verified sign-in, saved credentials, proactive refresh, cancellation recovery, and isolated grant revocation.

Reuse saved authorization while it remains valid. If a browser reports connection refused at the localhost callback, check the bridge's version and process. The callback listener belongs to the bridge; changing the hosted MCP URL does not start it.

### Option 2: Self-host the Socket MCP server

See the [self-hosted server instructions](docs/commands.md#self-hosted-server) for installation, stdio and HTTP setup, environment variables, and OAuth configuration.

HTTP mode listens on `127.0.0.1` only. To accept connections from other machines, pass `--host 0.0.0.0` or set `MCP_HOST=0.0.0.0`, and enable OAuth first if other people will connect.

> [!WARNING]
> **Since 0.7.0, self-hosted HTTP clients must authenticate every MCP request.** With OAuth off, configure each client to send its own Socket API token as `Authorization: Bearer <token>`, starting with `initialize`. Requests without it return `401`, even when the server has `SOCKET_API_TOKEN` set. Local stdio setup is unchanged.

> [!IMPORTANT]
> **A shared or hosted deployment must enable OAuth.** Set `SOCKET_OAUTH_ISSUER`, `SOCKET_OAUTH_INTROSPECTION_CLIENT_ID` and `SOCKET_OAUTH_INTROSPECTION_CLIENT_SECRET` together. Clients then sign in through their MCP client's OAuth flow, and an anonymous request gets `401` with a `WWW-Authenticate` challenge that points at the server's OAuth metadata. Without OAuth, the server runs in raw API-token mode and offers no sign-in. The public server at `https://mcp.socket.dev/` runs with OAuth enabled.

## Usage

Once installed, ask your AI assistant questions like:

- "Check the security score for express version 4.18.2"
- "Analyze the security of my package.json dependencies"
- "What are the vulnerability scores for react, lodash, and axios?"

### Documentation

- [Service and tool reference](docs/service.md) lists every tool, input, result, authentication rule, and HTTP behavior.
- [Server commands and workflows](docs/commands.md) covers local launch, self-hosting, environment variables, and the optional Claude Code hook.

### Tools exposed

The complete tool roster, schemas, parameters, and result examples are in the [service reference](docs/service.md#tools-exposed).

<details><summary>Tool quick links</summary>

#### depscore

See [depscore](docs/service.md#depscore).

#### package_alerts

See [package_alerts](docs/service.md#package_alerts).

#### organizations

See [organizations](docs/service.md#organizations).

#### alerts

See [alerts](docs/service.md#alerts).

#### threat_feed

See [threat_feed](docs/service.md#threat_feed).

#### scan_summary

See [scan_summary](docs/service.md#scan_summary).

#### diff_scan

See [diff_scan](docs/service.md#diff_scan).

#### dependency_search

See [dependency_search](docs/service.md#dependency_search).

#### license_check

See [license_check](docs/service.md#license_check).

#### fix_suggestions

See [fix_suggestions](docs/service.md#fix_suggestions).

#### package_files

Deprecated in favor of the `…/files` resource below. See [package_files](docs/service.md#package_files).

#### package_compare

See [package_compare](docs/service.md#package_compare).

#### package_file_contents

Deprecated in favor of the `…/files/{path}` resource below. See [package_file_contents](docs/service.md#package_file_contents).

#### package_file_grep

See [package_file_grep](docs/service.md#package_file_grep).

</details>

### Resources

Pinned package versions are also MCP resources, listed by `resources/templates/list`:

| URI template                                                 | Contents                                                              |
| ------------------------------------------------------------ | --------------------------------------------------------------------- |
| `socket://package/{ecosystem}/{name}@{version}`              | The package report: the same data as `depscore`                       |
| `socket://package/{ecosystem}/{name}@{version}/files`        | The file listing as JSON, with each file's resource URI               |
| `socket://package/{ecosystem}/{name}@{version}/files/{path}` | One file: `text`, or a base64 `blob` for binaries, with its MIME type |

Reads need the same credential and OAuth scope (`packages:list`) as `depscore` and `package_files`, and carry cache hints: file listings and files are `public` for 24 hours; a report is `private` for an hour (its alerts follow the caller's organization policy), and not cached while Socket hasn't scored the version yet. `depscore` and `package_files` return `resource_link` blocks to them. An unknown or malformed URI answers `-32602`.

### Authentication

See the [authentication reference](docs/service.md#authentication-for-organization-scoped-tools) for local tokens, per-request HTTP credentials, and hosted OAuth.

### Worked example: organization details and alerts

See the [organization and alerts example](docs/service.md#worked-example-organization-details-and-alerts).

### MCP Events and Skills: new-alert notifications (Beta)

The local stdio and `--http` servers implement the [MCP Events extension](https://modelcontextprotocol.io/extensions/events/overview) (`io.modelcontextprotocol/events`, SEP-3415). They offer three events. All take `org_slug`. The two alert events also take optional `repo_slug` (comma-separated Socket repo slugs; without it the watch covers every repo in the org), `package`, and comma-separated `severity` filters. The threat event takes optional `filter` (threat class, default `mal`) and `ecosystem`.

| Event                             | Fires when                                                                                                                          | `data`                                                               |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| `socket.alert.created`            | A new alert appears in the org                                                                                                      | `org_slug`, `alert`                                                  |
| `socket.patch.available`          | A new CVE alert has a [Socket Certified Patch](https://docs.socket.dev/docs/sca-patches) (`filters.cvePatchStatus=patch_available`) | `org_slug`, `alert`, `patches[]` with each patch's `uuid` and `purl` |
| `socket.threat_feed.item_created` | A new item appears in the Socket threat feed (needs the Threat Feed add-on)                                                         | `org_slug`, `item`                                                   |

With push delivery (`events/stream`), the server polls `GET /v0/orgs/{org_slug}/alerts` (or, for the threat event, `GET /v0/orgs/{org_slug}/threat-feed` with `created_after`) with your own token, at most once a minute. Each poll asks only for items created since the previous one (for `socket.patch.available`, patchable alerts updated since then), follows every page, and emits each item once. Items that existed before the watch started don't fire; for the patch event, an existing alert that gains a patch does. Polls read open alerts, so an alert created and cleared between two polls, or a patch that becomes available and is applied between them, is never seen. A threat first classified as something else and reclassified later never fires for `filter: mal`, since its creation time is older than the window. Each poll is one API request per page (10 quota units for alerts, 1 for the threat feed). Over HTTP, `events/stream` requires an `Mcp-Name` header equal to the event name, and on OAuth deployments the `alerts:list` scope (`threat-feed:list` for the threat event).

- **Heartbeats:** `notifications/events/active` grants the client's suggested `heartbeatMs`, clamped to 1-30 seconds, and 30 seconds when it suggests none. Heartbeats run every `SOCKET_MCP_EVENTS_HEARTBEAT_MS` (10 seconds), and never less often than granted.
- **Resume:** for `socket.alert.created` and `socket.threat_feed.item_created`, a resume from any cursor this version delivered sends no duplicates: the cursor records the newest item delivered, and the resume skips everything at or before it. An item indexed late, after the disconnect, with an older timestamp than that is the one thing a resume can miss. `socket.patch.available` tracks `updatedAt`, which moves, so its resume replays the 5 minutes before the cursor instead, as in v0.9.0: dedupe its repeats on `eventId`. The first resume from a v0.9.0 cursor, which has no mark, can repeat items from the 5 minutes before it, inside a batch too: dedupe those on `alert.id`. A resume replays at most an hour, less when `maxAgeMs` asks for less, and sets `truncated: true` when its cursor is older. `eventId` is `<org_slug>:<alert id>` (`<org_slug>:threat:<id>` for threats), the same id for the life of the alert.
- **Storms:** a poll that finds more than 10 new items sends them as one event, so the agent wakes once. Its `data` is the first item's, plus `batch` with `count`, the next items in `items` (up to 50 in all), and `omitted` for any left out. Its `eventId` is `<org_slug>:batch:<hash of every item id>`, so only an identical batch repeats it. `socket.patch.available` is never batched, since it can repeat after a resume.

The servers also implement the [MCP Skills extension](https://modelcontextprotocol.io/extensions/skills/overview) (`io.modelcontextprotocol/skills`) with six skills, served at `skill://socket/<name>/SKILL.md`:

- `watch-socket-alerts` teaches an agent to turn these events into an automation. A user can say "watch my Socket alerts for patches" instead of spelling out the automation.
- `apply-socket-patch` teaches an agent to find, preview, apply, verify, and roll back a Socket Certified Patch with `socket-patch`, with or without an event.
- `socket-firewall` teaches an agent to run package managers through [Socket Firewall](https://docs.socket.dev/docs/socket-firewall-overview) (`sfw npm install …`) and what to do when `sfw` blocks a package. It is served as [SocketDev/sauce](https://github.com/SocketDev/sauce) has it: `pnpm run skills:sync` copies it into `skills/` at the commit pinned in `skills.lock`, and `pnpm run skills:check` fails when the copy drifts.
- `dependency-triage` tells an agent when to check a package with `depscore` and how to read its five scores and alerts.
- `package-audit` walks a package's published files with `package_files`, `package_file_grep`, and `package_file_contents`.
- `org-alert-response` goes from `organizations` to `alerts` to `threat_feed` to review and act on an organization's alerts.

| Variable                              | Default | Purpose                                                                                                      |
| ------------------------------------- | ------- | ------------------------------------------------------------------------------------------------------------ |
| `SOCKET_MCP_EVENTS_POLL_MS`           | `60000` | Poll interval. Values under 60000 apply only in debug mode                                                   |
| `SOCKET_MCP_EVENTS_HEARTBEAT_MS`      | `10000` | Heartbeat interval, capped at the poll interval. Clients drop a quiet stream (OpenCode 2.4 after 30 seconds) |
| `SOCKET_MCP_EVENTS_DEBUG`             | unset   | `1` turns on debug mode, for demos: faster polls and the fake-event files below                              |
| `SOCKET_MCP_EVENTS_FAKE_ALERTS_FILE`  | unset   | Debug mode only. Read alerts from this NDJSON file instead of the API, with no token                         |
| `SOCKET_MCP_EVENTS_FAKE_THREATS_FILE` | unset   | Debug mode only. Read threat feed items from this NDJSON file instead of the API, with no token              |

To fire a fake event in debug mode, append a line with a current `createdAt` to the file. Lines already in it when a stream opens don't fire. For example:

```sh
echo "{\"id\":\"demo-1\",\"severity\":\"high\",\"type\":\"malware\",\"createdAt\":\"$(date -u +%FT%TZ)\"}" >> "$SOCKET_MCP_EVENTS_FAKE_ALERTS_FILE"
```

Recipe for OpenCode 2.4 (checked against 2.4.2):

1. Build this checkout with `pnpm install && pnpm run build`, then register it in your project. Use absolute paths, because the desktop app doesn't inherit your shell's `PATH`:

   ```sh
   cd your-project
   opencode mcp add socket -- "$(command -v node)" /path/to/socket-mcp/dist/index.cjs
   opencode service restart
   ```

   This writes `mcp.servers.socket` to the project's `opencode.json`. The server uses your `socket-mcp login` session or `SOCKET_API_TOKEN`.

2. In an OpenCode session, ask it to run `list_mcp_events` for server `socket`. It shows `socket.alert.created`, with its `args` and `data` schemas.
3. Ask it to create the automation. An event watch can only be created from a session, not over the HTTP API:

   ```js
   automation_create({
     name: 'socket-alerts',
     trigger: {
       type: 'event',
       server: 'socket',
       event: 'socket.alert.created',
       args: { org_slug: 'my-org', severity: 'high,critical' },
     },
     action: {
       type: 'prompt',
       prompt: 'A new Socket alert arrived. Summarize it and suggest a fix.',
       to: { session: '<this session id>' },
     },
   })
   ```

   The automation fires within one poll interval of a new alert.

### Adjusting tool usage via client rules

See [client rule examples](docs/service.md#adjusting-tool-usage-via-client-rules).

### Claude Code Hook (Optional)

The optional Socket package guard is documented in the [commands and workflows reference](docs/commands.md#claude-code-hook-optional).

### Setup

See the [hook setup instructions](docs/commands.md#setup).

### How it works

See [how the hook works](docs/commands.md#how-it-works).

### Limitations

See the [hook limitations](docs/commands.md#limitations).

Inspired by [Jimmy Vo's dependency hook](https://blog.jimmyvo.com/posts/claudes-dependency-hook/).

## Development

<details>
<summary>Contributor commands</summary>

This repo uses pnpm, and every command runs from the repo root. Node.js 24+ is required.

```sh
git clone https://github.com/SocketDev/socket-mcp.git
cd socket-mcp
pnpm install
```

Run from source. No build step is needed, because Node 24 strips the TypeScript itself:

```sh
node index.mts login
pnpm run server-stdio
```

Or in HTTP mode:

```sh
pnpm run server-http
```

The stdio server uses the saved browser OAuth session. A `SOCKET_API_TOKEN` environment variable remains available as a discouraged fallback. The HTTP script reads `SOCKET_API_TOKEN` (falling back to `SOCKET_API_KEY`) from your environment. Append `:debug` to either script (`pnpm run server-http:debug`) to set `SOCKET_DEBUG=1` and get per-request tracing on stderr.

### Audit events

Audit-event destinations and record behavior are documented in the [service reference](docs/service.md#audit-events).

### Error reporting

HTTP mode can report server-side failures to Sentry. It is off unless `SOCKET_MCP_SENTRY_DSN` is set, and `SOCKET_MCP_SENTRY_ENVIRONMENT` names the environment. stdio mode never reports. What is sent, and what is scrubbed, is documented in the [service reference](docs/service.md#error-reporting).

### Health check endpoint

The HTTP health response is documented in the [service reference](docs/service.md#health-check-endpoint).

### Troubleshooting

See [service troubleshooting](docs/service.md#troubleshooting).

### Getting help

- 📖 [Socket Documentation](https://docs.socket.dev)
- 🐛 [Report Issues](https://github.com/SocketDev/socket-mcp/issues)
- 💬 [Community Support](https://github.com/SocketDev/socket-mcp/discussions)

</details>

## Compatibility

MCP is still evolving, and client implementations differ in how they handle parts of the protocol. We proactively track compatibility gaps and work to offer the best possible experience with Claude Code, Codex, Cursor, and Zed. The table below summarizes the latest tests and known gaps.

Snapshot dated October 2, 2026; tests ran September 29–October 1. Each result applies to the listed client version and setup.

| Client and tested setup                                   | Hosted OAuth result                                                                                                | Verified tools and continuity                                                                                                                   | Important limit or workaround                                                                                                                                                                                                                                                                                                                 |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude Code 2.1.285, hosted HTTP                          | First `organizations` call failed with a sign-in request; explicit OAuth then completed.                           | The 2.1.285 run verified the initial failure and successful login. `organizations` and `depscore` passed after login in a separate 2.1.284 run. | The pre-login “authenticated” label was misleading; see [upstream issue #98942](https://github.com/anthropics/claude-code/issues/98942).                                                                                                                                                                                                      |
| Codex CLI 0.159.2, hosted HTTP                            | Works after explicit login.                                                                                        | `organizations` and `depscore` passed after login, including a new conversation and idle checks.                                                | A broad scope request showed `invalid_scope` before Codex retried with the three MCP read permissions; see [upstream issue #15643](https://github.com/openai/codex/issues/15643).                                                                                                                                                             |
| Cursor 3.22.12, hosted HTTP OAuth                         | Fails in tested conditions: `organizations` remained Unauthorized; the Authenticate card did not establish access. | `organizations` only; no successful hosted OAuth call verified.                                                                                 | Cursor 3.20 recurrence was manually reported; no fix version is known. [A related forum reply](https://forum.cursor.com/t/plugin-mcp-oauth-never-reaches-needsauth-authenticate-button-missing-browser-never-opens/170058/8) describes an unsuccessful workaround attempt but identifies a separate Cursor 3.18.9 marketplace-import blocker. |
| Cursor, local stdio with API token (version not recorded) | Not applicable; this setup bypasses hosted OAuth.                                                                  | `depscore` passed; restart continuity was reported manually.                                                                                    | This does not verify hosted OAuth, `organizations`, or other tools.                                                                                                                                                                                                                                                                           |
| Zed Agent 1.22.0, hosted HTTP                             | Works after explicit OAuth.                                                                                        | `organizations` and `depscore` passed after login, restart, and a six-minute idle check.                                                        | Intermittent timeouts after idle, cause under investigation; four client timeouts matched fast server HTTP 400 responses.                                                                                                                                                                                                                     |

Only `organizations` and `depscore` were tested. Token refresh, server-side revocation, and all-tool coverage were not tested. Claude Desktop, VS Code, Windsurf, and Factory were not tested in this matrix.

For newer production observations, restart checks, and reauthorization instructions, see [Hosted OAuth setup and verification](docs/hosted-oauth.md). The observations above describe the earlier test run.

### Sign-in and scope step-up by client

Every tool needs sign-in. If a saved token lacks a scope a tool needs, the server answers `403 insufficient_scope` and names the scopes to request. Clients that step up sign in again for the missing scope. With the others, clear the saved token and sign in again.

This table covers clients whose current official documentation describes this behavior.

| Client                   | OAuth sign-in with dynamic client registration                                                                                 | Step-up on `403 insufficient_scope`                                                                                                                                     | Clear the token or work around                                                                                         |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Claude Code              | Yes ([docs](https://code.claude.com/docs/en/mcp))                                                                              | No automatic retry. The call fails with a message naming the scope, and `/mcp` shows the server as needing authentication ([docs](https://code.claude.com/docs/en/mcp)) | `/mcp` → **Re-authenticate**, or `claude mcp logout socket-mcp`. A pinned `oauth.scopes` list must include every scope |
| Claude Desktop and web   | Yes ([custom connectors](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp)) | Yes: Claude asks you to authorize again, then retries the call ([docs](https://claude.com/docs/connectors/building/lazy-authentication))                                | Disconnect the connector in Claude's settings, then connect again                                                      |
| VS Code (GitHub Copilot) | Yes, since 1.101 ([release notes](https://code.visualstudio.com/updates/v1_101))                                               | Yes, since 1.106 ([release notes](https://code.visualstudio.com/updates/v1_106))                                                                                        | Sign out from the Accounts menu, or run **Authentication: Remove Dynamic Authentication Providers**                    |
| Codex CLI                | Yes ([docs](https://learn.chatgpt.com/docs/extend/mcp?surface=cli))                                                            | No ([openai/codex#20518](https://github.com/openai/codex/issues/20518))                                                                                                 | `codex mcp logout socket-mcp`, then `codex mcp login socket-mcp`; see [Manual install - Codex CLI](#install)           |

Other clients that support OAuth 2.1 with dynamic client registration should work the same way. If your client reports `403 insufficient_scope`, clear its saved Socket MCP sign-in and authorize again. If the error persists, [report an issue](https://github.com/SocketDev/socket-mcp/issues).

## License

MIT

<div align="center">
  <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/SocketDev/socket-mcp/v0.9.0/assets/fleet/socket-combomark-dark.svg">
      <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/SocketDev/socket-mcp/v0.9.0/assets/fleet/socket-combomark-light.svg">
      <img width="320" height="91" alt="Socket" src="https://raw.githubusercontent.com/SocketDev/socket-mcp/v0.9.0/assets/fleet/socket-combomark-light.svg">
  </picture>
</div>
