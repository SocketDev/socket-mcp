# Hosted OAuth setup and verification

Use `https://mcp.socket.dev/`. Local stdio servers and staging results do not verify hosted OAuth.

## Connect and verify

1. Add the hosted URL to your client's remote HTTP MCP configuration.
2. Start the client's sign-in action. In Claude Code, run `/mcp`, select the server, and choose **Authenticate**. In Cursor 3.35.4 (displayed as Grok Build), use **Customize → Manage installed plugins → MCPs → Sign In**.
3. In the Socket consent page, select your organization and authorize the expected application. Keep the client running until its callback completes.
4. Ask the client to call `organizations`. Check the actual tool result; a connected indicator alone does not prove access.
5. Restart the client and repeat the tool call to check saved sign-in.

Claude Desktop uses its remote connector settings rather than the local Developer configuration file. Enable the connected Socket connector in the conversation before asking for a tool call.

For a local bridge, use `mcp-remote` 0.8.3 or later and keep the bridge process alive during browser sign-in. The browser callback returns to `localhost`; connection refused there means the client's callback listener is unavailable, not that the hosted URL needs a different path.

## Reauthorization

After cancellation, start sign-in again. After revocation, authorize again before retrying the tool call. A refresh can renew an existing authorization; it cannot restore a revoked grant.

Organization administrators can find connected OAuth applications under **Settings → API Tokens**. Match the client ID and authorization owner before revoking access. Revocation can affect every authorization for that application in the organization; do not revoke a shared application just to reset one client.

## Production observations: December 17, 2026

These are bounded observations, not completion of the supported-client acceptance suite. Every successful tool call below used `organizations` against production.

| Client                                     | Fresh browser login            | Restart / saved login           | Additional evidence                                                                                                                                                                                                               |
| ------------------------------------------ | ------------------------------ | ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude Desktop                             | Passed through CIMD            | Passed                          | Expanded tool response verified. Individual discovery and token-exchange HTTP statuses were not captured.                                                                                                                         |
| Claude Code 2.1.332                        | Passed through CIMD            | Passed                          | Forcing the local cached expiry into the past caused token renewal and a successful tool call without another prompt.                                                                                                             |
| Cursor 3.35.4, displayed as Grok Build     | Passed through DCR             | Blocked by app relaunch failure | Browser callback completed and the client executed `organizations`. This does not establish the version that fixed earlier failures.                                                                                              |
| mcp-remote 0.8.7                           | Passed through DCR             | Passed                          | Local-expiry refresh returned HTTP 200 at the token endpoint. Cancellation returned `access_denied`; retry succeeded. Revoking the isolated test grant produced HTTP 401 `invalid_token`; new consent restored a successful call. |
| Codex desktop 26.623.141536                | Blocked before a window opened | Not tested                      | Installed archived application; Codex CLI results are not desktop evidence.                                                                                                                                                       |
| VS Code 1.151.0                            | Blocked before a window opened | Not tested                      | No OAuth conclusion can be drawn from app startup failure.                                                                                                                                                                        |
| Socket CLI 1.24.0 integrated MCP transport | Not verified                   | Not tested                      | The inspected published CLI exposes OAuth login, but no MCP command was identified. CLI API commands are not counted as MCP tool calls.                                                                                           |

CIMD identifies a client using an HTTPS client metadata document. DCR dynamically registers a client. The consent screen identified the mechanism for the tested clients.

The expiry checks changed only the clients' local expiry timestamps. They verify proactive refresh, not the server's rejection of a naturally expired access token. Cancellation and grant revocation were exercised with an isolated DCR registration; they remain untested in the desktop clients. Full protocol-stage evidence and coverage of other tools remain incomplete.
