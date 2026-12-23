# Client setup

This repository provides a local MCP server over stdio. Each client starts its
own Node.js process; there is no HTTP listener and no Lenovo or OpenAI API key to
configure. The process needs outbound HTTPS access to `dcsc.lenovo.com`.

In Claude Code, install the plugin as the [README](../README.md#install-as-a-claude-code-plugin)
describes; it needs no clone or build. The steps below are for other clients and
for running from source.

## Install and verify

Node.js 22.13 or newer and Git are required. Clone with either GitHub CLI or SSH:

```bash
gh repo clone aho19/lenovo-dcsc-mcp
cd lenovo-dcsc-mcp

# Or: git clone git@github.com:aho19/lenovo-dcsc-mcp.git

npm ci
npm run build
npm run smoke:stdio
```

`smoke:stdio` starts the compiled server, performs an MCP handshake, lists its
tools, calls `dcsc_session_list`, and exits. It does not need a Lenovo login. Run it
again after pulling updates:

```bash
git pull --ff-only
npm ci
npm run build
npm run smoke:stdio
```

The client launch command consists of two absolute paths:

```text
/absolute/path/to/node /absolute/path/to/lenovo-dcsc-mcp/dist/mcp/server.js
```

Find the first path with `command -v node` on macOS/Linux or `where.exe node`
on Windows. Use the full path because desktop applications often inherit a
smaller `PATH` than an interactive shell. The second path must point to the
compiled file, so rebuild after changing or updating the source.

## Saved sessions and exports

Sessions persist by default, and every client on the machine shares them: a
workspace built in one client can be opened in another. Linux/macOS session state
is stored under the XDG state directory (normally `~/.local/state/lenovo-dcsc`)
and exports under the XDG data directory (normally
`~/.local/share/lenovo-dcsc/artifacts`).

Several clients can run at once, and each picks up what the others saved. If two
change the same workspace at the same moment, the second save is refused and
nothing is lost: read the workspace again and retry. The 20 most recently used
workspaces are kept across all clients.

To keep a client's work apart, give it its own absolute locations:

```text
DCSC_SESSION_FILE=/absolute/path/to/state/codex/sessions.json
DCSC_ARTIFACT_DIR=/absolute/path/to/state/codex/artifacts
```

Session files may contain complete configurations and exports may contain
commercial design details, so store them in an appropriate private location.

## Claude Code from source

From the cloned repository, register a user-scoped server with absolute paths:

```bash
claude mcp add --scope user --transport stdio lenovo-dcsc \
  -- "$(command -v node)" "$PWD/dist/mcp/server.js"

claude mcp get lenovo-dcsc
```

Inside Claude Code, run `/mcp` to confirm that the server is connected. The
default scope is `local`, tied to the current project. `--scope user` makes the
server available in all of your projects. For a configuration that colleagues
can approve in a consuming repository, copy
`examples/client-configs/claude-code.mcp.json` to that repository as `.mcp.json`
and replace its absolute paths.

Claude Code documents the `--` separator as the boundary between its own
options and the stdio launch command. The command above follows the syntax
reported by the installed `claude mcp add --help` and the
[Claude Code MCP guide](https://code.claude.com/docs/en/mcp).

## Claude Desktop

This repository is distributed as source rather than an `.mcpb` desktop
extension. Build it first, then merge the `lenovo-dcsc` entry from
`examples/client-configs/claude-desktop.json` into the `mcpServers` object in
Claude Desktop's developer configuration. Replace the Node and repository
paths with absolute paths.

On macOS the configuration file is normally:

```text
~/Library/Application Support/Claude/claude_desktop_config.json
```

On Windows it is normally:

```text
%APPDATA%\Claude\claude_desktop_config.json
```

Use Developer settings in Claude Desktop to open the active configuration when
available. Fully quit and reopen Claude Desktop after saving. Then check the
Connectors or Developer settings view for `lenovo-dcsc` and its tools. Current
Claude Desktop also supports installing a privately distributed `.mcpb`; this
repository does not currently publish one. See Anthropic's
[local MCP server guide](https://support.claude.com/en/articles/10949351-getting-started-with-local-mcp-servers-on-claude-desktop)
and the MCP project's
[local-host configuration reference](https://py.sdk.modelcontextprotocol.io/get-started/real-host/).

## Codex CLI, IDE extension, and ChatGPT desktop

From the cloned repository, add the local stdio server:

```bash
codex mcp add lenovo-dcsc \
  -- "$(command -v node)" "$PWD/dist/mcp/server.js"

codex mcp get lenovo-dcsc
codex mcp list
```

Codex CLI and its IDE extension share `~/.codex/config.toml`. A project-scoped
`.codex/config.toml` also works in a trusted project. For longer DCSC operations,
the supplied `examples/client-configs/codex-config.toml` raises the per-tool
timeout to 15 minutes; copy and merge that table if needed. In Codex or the
ChatGPT desktop app, use `/mcp` to inspect connected servers.

The CLI form above and the TOML fields are verified against the installed
`codex mcp add --help` and the current
[official OpenAI MCP documentation](https://learn.chatgpt.com/docs/extend/mcp).
Local stdio configuration is not used by ChatGPT web; web use requires a hosted
MCP/plugin deployment, which this repository does not provide.

## Runtime configuration

The server reads JSON from `DCSC_CONFIG`, or from
`~/.config/lenovo-dcsc/config.json` when that variable is unset. `DCSC_*`
environment variables override the JSON file. See
`examples/client-configs/dcsc-config.json` for a safe starting point.

The most useful overrides are:

| Variable | Purpose |
|---|---|
| `DCSC_SESSION_FILE` | Absolute path whose folder holds the saved sessions. |
| `DCSC_ARTIFACT_DIR` | Absolute directory for exported XML/workbook artifacts. |
| `DCSC_PERSIST_SESSIONS` | Set `false` for an intentionally stateless client. |
| `DCSC_LOG_LEVEL` | `trace`, `debug`, `info`, `warn`, `error`, or `silent`; logs use stderr. |
| `DCSC_ARTIFACT_TTL_DAYS` | Retention period for completed MCP-owned exports; default 30. |
| `DCSC_COUNTRY`, `DCSC_GEO`, `DCSC_LANGUAGE`, `DCSC_CURRENCY` | Locale tuple; set all four together. |

The default locale is US/NA/en/USD. Do not change only one field: DCSC expects a
coherent locale tuple and can return HTTP 500 for mismatches. Never enable
`DCSC_LOG_RAW_ERRORS` in shared or routine use because it writes unredacted
upstream error bodies to stderr.

## First use and operating limits

Start with a read-only request such as:

> Check the Lenovo DCSC settings, then find current products matching "SR630 V3".

The client should call `dcsc_settings_get` and `dcsc_search`. A typical design
flow is `dcsc_search` → `dcsc_launch` → `dcsc_configuration_get` →
`dcsc_configure` → `dcsc_validate` → `dcsc_export`.

Prices are anonymous Lenovo list prices for the selected country and currency;
they are not quotes, partner pricing, or bid pricing. The server drives an
undocumented DCSC web API, so upstream behavior can change. It backs off on WAF
responses and limits concurrency and request counts instead of trying to evade
Lenovo controls.

Known parity limits are tracked in the main README and `.docs/context.md`. The
largest current gap is a populated native storage connection graph and managed
storage cable-part editing. GB300 power/cooling remains unknown when DCSC does
not return a power report. Account saves and authenticated commercial pricing
are outside the anonymous workflow.

## Troubleshooting

- `Connection closed` or no tools: run `npm run build` and
  `npm run smoke:stdio`, then verify both configured paths are absolute and
  exist. Check the client MCP logs; server logs are on stderr.
- Server starts in a terminal but not a desktop app: configure the absolute
  Node executable rather than `node`, and fully restart the desktop app.
- `Invalid DCSC configuration`: inspect the named field, the configured JSON,
  and any `DCSC_*` overrides. Environment variables take precedence.
- Missing prior sessions: if this client sets `DCSC_SESSION_FILE`, confirm that
  it still points to the original path. Do not merge session files by hand.
- Long operation times out in Codex: use the supplied TOML example with
  `tool_timeout_sec = 900`. DCSC exports can legitimately take several minutes.
- HTTP 499, 502, 503, or 504: let the server's breaker/backoff recover. Avoid
  launching parallel live tests or several clients against DCSC at once.
