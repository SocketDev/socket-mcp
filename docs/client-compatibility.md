# Client compatibility: resources, prompts, events and skills

Socket MCP serves only tools today. Before we add resources, prompts, events or skills, this note records which clients support each feature. It is a reading spike for SURF-2303, and its recommendations feed SURF-2279 (package files as resources, tools cleanup and a skill) and SURF-2280 (prompts for common Socket workflows).

Snapshot dated November 30, 2026. The main source is [canimcp.dev](https://canimcp.dev/), which tracks 42 clients and 38 features against spec 2026-07-28. Where canimcp says "Unknown", vendor docs and source code fill the gap; each such cell names its source. Nothing here was tested against a live client.

## Summary

| Client      | Resources                                                         | Prompts                                                    | Events (subscriptions)                                                                                         | Skills (SEP-2640)                                 |
| ----------- | ----------------------------------------------------------------- | ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| Claude Code | **Yes**: `@` mentions plus list and read tools [^cc]              | **Yes**: `/server:prompt` commands [^cc]                   | **Partial**: `list_changed` only; subscribe and `subscriptions/listen` unknown [^cc] [^listen]                 | **Yes**: public beta, v2.1.331+ [^cc-skills]      |
| Codex       | **Yes**: list, read and templates, as model tools [^codex-res]    | **Unknown**, likely no [^codex-prompts]                    | **Unknown** [^listen]                                                                                          | **No**: rolled back Nov 2026 [^skills-impl]       |
| Cursor      | **Yes** [^cursor]                                                 | **Yes** [^cursor]                                          | **Unknown**; canimcp marks tools `list_changed` unsupported, weakly sourced [^cursor-lc]                       | **Unknown** [^skills-list]                        |
| Zed         | **No** [^zed]                                                     | **Yes** [^zed]                                             | **Partial**: tools `list_changed` only [^zed]                                                                  | **Unknown** [^skills-list]                        |
| ChatGPT     | **Partial**: only `ui://` widget templates for Apps [^chatgpt-ui] | **Unknown** [^chatgpt-dev]                                 | **Unknown** [^listen]                                                                                          | **No**: rolled back Nov 2026 [^skills-impl]       |
| VS Code     | **Yes**: list, read, templates, subscribe [^vscode]               | **Yes**: slash commands with an arguments dialog [^vscode] | **Yes** for `resources/subscribe` and tools `list_changed`; `subscriptions/listen` unknown [^vscode] [^listen] | **Yes**: 1.147+ behind a setting [^vscode-skills] |
| Claude.ai   | **Yes** [^claude-ai]                                              | **Yes** [^claude-ai]                                       | **Unknown** [^listen]                                                                                          | **Yes**: public beta [^claude-ai-skills]          |

The issue asked for the first six clients. Claude.ai is included because hosted Socket MCP serves it as a connector.

"Events" covers three mechanisms. `notifications/*/list_changed` tells a client that a list changed. `resources/subscribe` pushes updates for one resource. `subscriptions/listen` is the 2026-07-28 replacement stream. canimcp records `subscriptions/listen` as Unknown for all 42 clients [^listen].

## Detail by feature

Status values: ✓ supported, ◐ partial, ✕ not supported, · unknown. Dates are canimcp's "last verified" date, or the date of the vendor page or commit we read.

### Resources

| Client      | List         | Read         | Templates    | `list_changed` | Notes                                                                                                                                                                                                                                                           |
| ----------- | ------------ | ------------ | ------------ | -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude Code | ✓ 2026-07-01 | ✓ 2026-02-02 | ·            | ✓ 2026-07-01   | Users reference resources with `@server:protocol://path`, and Claude gets list and read tools. In `claude -p` a resource mention stays plain text, and `-p` and the Agent SDK refresh only the tool list on `list_changed`. `ui://` resources are hidden. [^cc] |
| Codex       | ✓ 2026-09-24 | ✓ 2026-09-24 | ✓ 2026-09-24 | ·              | Exposed to the model as `list_mcp_resources`, `read_mcp_resource` and `list_mcp_resource_templates`. [^codex-res]                                                                                                                                               |
| Cursor      | ✓ 2026-02-02 | ✓ 2026-07-01 | ·            | ·              | [^cursor]                                                                                                                                                                                                                                                       |
| Zed         | ✕            | ✕            | ✕            | ✕              | Zed's docs say it "currently supports MCP's Tools and Prompts features". The `context_server` crate defines resource request types, but nothing outside `types.rs` uses them. [^zed]                                                                            |
| ChatGPT     | ◐            | ◐            | ·            | ·              | ChatGPT reads `ui://` resources that tools link through `_meta.ui.resourceUri` to render widgets. Nothing says it shows other resources to the user or the model. [^chatgpt-ui]                                                                                 |
| VS Code     | ✓ 2026-02-02 | ✓ 2026-07-01 | ✓ 2026-07-01 | ·              | Resources can be browsed and attached as chat context, and templates take input parameters. [^vscode]                                                                                                                                                           |

### Prompts

| Client      | List / get   | Arguments                          | `list_changed` | Notes                                                                                                                                                                                                          |
| ----------- | ------------ | ---------------------------------- | -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude Code | ✓ 2026-07-01 | ✓ (docs show positional arguments) | ✓ 2026-07-01   | Prompts appear as `/servername:promptname (MCP)` and run as `/mcp__servername__promptname arg1 arg2`. canimcp lists arguments as Unknown, but the Claude Code docs show them. [^cc]                            |
| Codex       | ·            | ·                                  | ·              | The Codex MCP docs do not mention prompts. A code search of `openai/codex` finds `prompts/list` only in the conformance test server (`scripts/mcp_conformance/server.py`), not in the client. [^codex-prompts] |
| Cursor      | ✓ 2026-07-01 | ·                                  | ·              | [^cursor]                                                                                                                                                                                                      |
| Zed         | ✓ 2026-02-02 | ·                                  | ·              | Supported per Zed docs and canimcp's automated crawl. [^zed]                                                                                                                                                   |
| ChatGPT     | ·            | ·                                  | ·              | The developer mode docs cover tools only. [^chatgpt-dev]                                                                                                                                                       |
| VS Code     | ✓ 2026-07-01 | ✓ 2026-07-01                       | ·              | Slash commands, with a dialog that collects arguments. [^vscode]                                                                                                                                               |

### Events and subscriptions

| Client      | `resources/subscribe`  | `subscriptions/listen` | Tools `list_changed`                                                      |
| ----------- | ---------------------- | ---------------------- | ------------------------------------------------------------------------- |
| Claude Code | · (not in docs)        | ·                      | ✓ 2026-07-01; on the v2 runtime it holds a notification stream open [^cc] |
| Codex       | ·                      | ·                      | ·                                                                         |
| Cursor      | ·                      | ·                      | ✕ 2026-06-28 [^cursor-lc]                                                 |
| Zed         | ✕ [^zed]               | ·                      | ✓ [^zed]                                                                  |
| ChatGPT     | ·                      | ·                      | ·                                                                         |
| VS Code     | ✓ 2026-07-01 [^vscode] | ·                      | ✓ 2026-07-01 [^vscode]                                                    |

### Skills over MCP (SEP-2640)

| Client      | `skills/list` | `skills/get` | Verified loading | Notes                                                                                                                                                                           |
| ----------- | ------------- | ------------ | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude Code | ✓ 2026-11-25  | ✓ 2026-11-25 | ✓ 2026-11-25     | Public beta; v2.1.331 or later; up to 100 skills per server; skills run as `/<server>:<skill>`. Off by default on Team and Enterprise until an admin enables them. [^cc-skills] |
| Codex       | ✕ 2026-11-25  | ·            | ·                | Skill import at plugin submission was rolled back in November 2026 until support ships across ChatGPT and Codex. [^skills-impl]                                                 |
| Cursor      | ·             | ·            | ·                | [^skills-list]                                                                                                                                                                  |
| Zed         | ·             | ·            | ·                | [^skills-list]                                                                                                                                                                  |
| ChatGPT     | ✕ 2026-11-25  | ·            | ·                | Same rollback as Codex. [^skills-impl]                                                                                                                                          |
| VS Code     | ✓ 2026-11-25  | ✓ 2026-11-25 | ✓ 2026-11-25     | VS Code 1.147+ with `chat.agentHost.mcpSkills.enabled`; asks before loading a server's skills. [^vscode-skills]                                                                 |

## Recommendations

### SURF-2279 (package files as MCP resources, tools cleanup and skill): adjust

- **Keep the `package_files`, `package_file_contents` and `package_file_grep` tools.** Resources reach the model in Claude Code (interactive only) and Codex. Cursor and VS Code use them mainly as context the user attaches. Zed does not support them, ChatGPT shows only `ui://` widgets, and `claude -p` and the Agent SDK leave `@` mentions as plain text. Removing the tools would cut off package-file access in Zed, ChatGPT and headless agents.
- **Add resources on top of the tools.** Package files fit a resource template such as `socket://<ecosystem>/<name>@<version>/<path>`. Template support is confirmed only in Codex and VS Code; Claude Code and Cursor are Unknown. Also list a few concrete resources so the `@` pickers in Claude Code, Cursor and VS Code have something to show.
- **Don't build resource subscriptions.** Package files are immutable per version, and only VS Code is confirmed to support `resources/subscribe`.
- **Serve the skill over MCP and keep a fallback.** Skills over MCP work in Claude Code, Claude.ai and VS Code, which covers our most-used clients. Codex and ChatGPT rolled support back, and Cursor and Zed are Unknown, so keep shipping the skill through the plugin packages and the README rules.

### SURF-2280 (MCP prompts for common Socket workflows): go

- Claude Code, Cursor, Zed, VS Code and Claude.ai all support prompts, mostly as slash commands, so the feature reaches most users.
- Codex and ChatGPT are Unknown, and Codex shows no client-side `prompts/list` code. Prompts must not become the only route to a workflow: each one should wrap tools that also work when the model calls them directly.
- Keep arguments few and simple. Only VS Code (dialog) and Claude Code (positional) are confirmed to pass arguments, so a prompt should still work when it gets no arguments.
- Sending `prompts/list_changed` is optional. Ship a static prompt list.

### Events

Don't build `subscriptions/listen` or resource subscriptions now. No client is confirmed to support `subscriptions/listen`, and only VS Code is confirmed for `resources/subscribe`. Revisit when canimcp shows support in Claude Code or Codex.

## Gaps and caveats

- canimcp marks many cells Unknown. Some ✓ cells come from its automated crawl of [apify/mcp-client-capabilities](https://github.com/apify/mcp-client-capabilities) (provenance "Automated crawl", verified 2026-02-02) rather than a manual check.
- canimcp's Cursor "tools `list_changed`: not supported" cell links to `github.com/blues/canimcp/actions/runs/1234567890`, which looks like a placeholder. Treat it as unverified.
- `cursor.com/docs/mcp` redirected to a different host when fetched on November 30, 2026, so Cursor's events and skills cells were not cross-checked.
- The optional `npx @mcpjam/cli compat` cross-check was not run. MCPJam's host check covers tools and widgets on a saved server, not resources or prompts, so it would not change these tables. Run it once SURF-2279 or SURF-2280 ships something to check.
- This note does not cover Claude Desktop, Windsurf, GitHub Copilot CLI or Goose. canimcp has pages for them.

## Sources

[^cc]: Claude Code MCP docs, sections "Reference MCP resources", "Use MCP prompts as commands" and "Dynamic tool updates": <https://code.claude.com/docs/en/mcp>. canimcp page: <https://canimcp.dev/client/claude-code>.

[^cc-skills]: Claude Code MCP docs, "Use skills from MCP servers": <https://code.claude.com/docs/en/mcp>. Skills WG implementations list: <https://github.com/modelcontextprotocol/ext-skills/blob/main/docs/implementations.md>.

[^codex-res]: canimcp page <https://canimcp.dev/client/codex>, citing Codex source at commit `51d4562`: [list_mcp_resources.rs](https://github.com/openai/codex/blob/51d45620702cd3c825d3520ddc7d7e8052a16b87/codex-rs/core/src/tools/handlers/mcp_resource/list_mcp_resources.rs), [read_mcp_resource.rs](https://github.com/openai/codex/blob/51d45620702cd3c825d3520ddc7d7e8052a16b87/codex-rs/core/src/tools/handlers/mcp_resource/read_mcp_resource.rs), [list_mcp_resource_templates.rs](https://github.com/openai/codex/blob/51d45620702cd3c825d3520ddc7d7e8052a16b87/codex-rs/core/src/tools/handlers/mcp_resource/list_mcp_resource_templates.rs).

[^codex-prompts]: Codex MCP docs (<https://developers.openai.com/codex/mcp>, which redirects to <https://learn.chatgpt.com/docs/extend/mcp?surface=cli>) list transports, auth, server instructions and tool filters, not prompts. A GitHub code search of `openai/codex` for `prompts/list` matched only [scripts/mcp_conformance/server.py](https://github.com/openai/codex/blob/main/scripts/mcp_conformance/server.py).

[^cursor]: canimcp page <https://canimcp.dev/client/cursor-vscode>, citing <https://cursor.com/docs/mcp> and <https://github.com/apify/mcp-client-capabilities>.

[^cursor-lc]: canimcp page <https://canimcp.dev/client/cursor-vscode> (tools `list_changed`, verified 2026-06-28; see the caveat above).

[^zed]: Zed MCP docs, "Supported Features": <https://zed.dev/docs/ai/mcp>. canimcp page: <https://canimcp.dev/client/zed>. Zed source: [crates/context_server/src/types.rs](https://github.com/zed-industries/zed/blob/main/crates/context_server/src/types.rs).

[^chatgpt-ui]: OpenAI Apps SDK, ChatGPT UI: <https://developers.openai.com/plugins/build/chatgpt-ui.md>. canimcp page: <https://canimcp.dev/client/chatgpt>.

[^chatgpt-dev]: OpenAI developer mode: <https://developers.openai.com/api/docs/guides/developer-mode>. canimcp page: <https://canimcp.dev/client/chatgpt>.

[^vscode]: VS Code MCP extension guide: <https://code.visualstudio.com/api/extension-guides/ai/mcp>. canimcp page: <https://canimcp.dev/client/visual-studio-code>.

[^vscode-skills]: Microsoft, "Skills over MCP are now available in VS Code": <https://techcommunity.microsoft.com/blog/azuredevcommunityblog/skills-over-mcp-are-now-available-in-vs-code/4574580>. VS Code PR: <https://github.com/microsoft/vscode/pull/345956>.

[^claude-ai]: MCP docs, connect to remote servers: <https://modelcontextprotocol.io/docs/develop/connect-remote-servers>. canimcp page: <https://canimcp.dev/client/claude-ai>.

[^claude-ai-skills]: Anthropic, "Skills over MCP, tasks and more": <https://claude.com/resources/articles/skills-over-mcp-tasks-and-more>.

[^skills-impl]: Skills WG implementations list: <https://github.com/modelcontextprotocol/ext-skills/blob/main/docs/implementations.md>. canimcp feature page: <https://canimcp.dev/feature/skills.list>.

[^skills-list]: canimcp feature page: <https://canimcp.dev/feature/skills.list>.

[^listen]: canimcp feature pages: <https://canimcp.dev/feature/subscriptions.listen> and <https://canimcp.dev/feature/resources.subscribe>.
