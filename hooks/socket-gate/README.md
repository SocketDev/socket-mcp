# socket-gate

This Claude Code `PreToolUse` hook checks packages before Bash installs them.
One supply chain score below `20` blocks the whole install.

## What it catches

The hook checks package names in these commands.

| Ecosystem | Commands                                                                                  |
| --------- | ----------------------------------------------------------------------------------------- |
| npm       | `npm install`, `npm i`, `npm add`, `yarn add`, `pnpm add`, `bun add`                      |
| PyPI      | `pip install`, `pip3 install`, `uv add`, `uv pip install`, `poetry add`, `pipenv install` |
| Cargo     | `cargo add`, `cargo install`                                                              |
| RubyGems  | `gem install`, `bundle add`                                                               |
| Go        | `go get`, `go install`                                                                    |
| NuGet     | `dotnet add package`, `nuget install`                                                     |

You can use quotes, flags, and more than one package per command.
The hook also reads commands joined by `&&`, `;`, or `|`.

## Copy it in

Use Node.js 24 or later. Copy the whole folder. It has all the code the hook needs.

If you installed `@socketsecurity/mcp`, run these commands.

```bash
mkdir -p ~/.claude/hooks
cp -R node_modules/@socketsecurity/mcp/dist/socket-gate ~/.claude/hooks/
```

If you use this repo, build the hook first.

```bash
pnpm run build
mkdir -p ~/.claude/hooks
cp -R dist/socket-gate ~/.claude/hooks/
```

## Sign in

Run this command and sign in with your browser.

```bash
npx @socketsecurity/mcp login
```

The hook uses and renews your saved sign-in.
If Socket rejects it, sign in again. To sign out, run `npx @socketsecurity/mcp logout`.

## Set up the hook

Add this hook to `~/.claude/settings.json`.

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Bash",
        "hooks": [
          {
            "type": "command",
            "command": "node ~/.claude/hooks/socket-gate/socket-gate.cjs"
          }
        ]
      }
    ]
  }
}
```

## How it works

The hook calls `depscore` to get each package’s `supplyChain` score.
If you pin a version, like `requests==2.31.0`, it checks that version.
If you don’t, Socket picks the version. Claude Code still checks permissions.

## When a check fails

The hook blocks the install and tells you why. A check can fail if you’re
signed out, Socket can’t find a score, or the request times out.
It can also fail if the shell sets the name, as in `npm install $PKG`.

To get a warning instead, change the hook command as shown below.
A score below `20` still blocks the install.

```json
{
  "type": "command",
  "command": "SOCKET_GATE_ON_FAILURE=allow node ~/.claude/hooks/socket-gate/socket-gate.cjs"
}
```

The hook sends errors to stderr. It sends JSON to Claude Code on stdout.

## Limitations

The hook skips these cases.

- Packages listed only in a file, as in `pip install -r requirements.txt`
- Local paths, URLs, Git sources, and archives
- Downloads, install scripts, and packages pulled in by other packages
- Commands run outside the Bash tool

## Test

Run the tests from the repo root.

```bash
pnpm test
```
