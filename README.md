# agent-xray

English · [简体中文](README.zh-CN.md)

<!-- Dashboard screenshot: ![agent-xray dashboard](./assets/agent-xray-hero.png) -->

**Find out what your coding agents load, what they leave running, and what takes up disk space.**

`agent-xray` is a local diagnostics CLI and loopback HTTP API for coding-agent environments. It reads configuration files and system state on your machine. Default scans do not call model APIs, contact external services, or send telemetry. Optional probes launch configured programs, which may make their own network requests.

Requires **Node.js 20 or later**. No third-party runtime dependencies. Licensed under [MIT](LICENSE).

## 30-second quick start

```sh
npx agent-xray
```

Once published, `npx` may download the package from npm on first use; the Dashboard itself runs locally.

From the repository root, run:

```sh
node bin/agent-xray.mjs                       # launch the Dashboard
node bin/agent-xray.mjs --no-open --port 4747   # print the session URL without opening it
node bin/agent-xray.mjs --summary
node bin/agent-xray.mjs /path/to/workspace --json
```

Omit the workspace path to scan the current directory. Both modes also inspect supported user-level configuration. Without an output flag, the CLI starts the local Dashboard and opens it in your browser. Summary mode uses color on interactive terminals; set `NO_COLOR=1` to disable it. JSON mode produces a structured report for scripts and tooling. No dependency installation is needed to run from source.

## What the report tells you

| Check | What it shows |
| --- | --- |
| **Turn-0 context** | Estimated initial context overhead from supported Claude Code, Cursor, Codex, and shared agent configuration. Skill names and descriptions are counted separately from on-demand bodies. The report also flags ineligible Skills and repeated paragraphs in global and workspace rules. |
| **Skill collisions** | Cross-tool duplicates by name or content hash, plus descriptions with high word overlap. Overlap is a review signal, not proof that two Skills do the same thing. |
| **Agent processes** | On macOS and Linux, matching processes with `PPID=1` are reported separately from those with `PPID>1`, with elapsed time and RSS. `PPID=1` does not mean an OS-level zombie. Windows skips process scanning. |
| **Stale directories** | Direct child directories of known cache and worktree roots whose modification time is more than 14 days old. Sizes are recursive logical file sizes. A `partial` result means the totals are incomplete. |
| **Diet projection** | An estimate of how many Turn-0 tokens might be saved by resolving selected Skill collisions or disabling MCP entries with high estimated baseline costs. It does not apply any changes. |

Token counts are heuristics, not measurements from a model tokenizer. MCP estimates come from static configuration, exclude live tool schemas, and do not reproduce every client's trust or precedence rules. A process snapshot does not establish whether a particular MCP server is unused. Skill frontmatter and Codex MCP configuration are parsed using limited YAML and TOML subsets.

**Privacy:** Default scans are read-only. They do not launch MCP servers, terminate processes, or delete files. JSON reports can contain local paths, Skill names, and descriptions. Review reports before sharing them. The scanner does not emit MCP arguments, environment values, or full process command lines.

## Local HTTP API

Start the server from the repository root:

```sh
node src/server.mjs
```

Pass a workspace path as the first argument to scan a different directory. The server binds only to `127.0.0.1`, starting at port `4747` and trying higher ports if needed. Use the address printed on startup. The Dashboard is served at `/`. Use the CLI session URL to enable actions; the token is read from the URL fragment and then removed from the address bar. Reloading the cleaned URL opens the read-only view. Fonts use local JetBrains Mono and DM Sans when installed, with offline fallbacks.

```sh
curl http://127.0.0.1:4747/api/scan
curl http://127.0.0.1:4747/api/disk-preview
```

Every `POST` requires the `X-Agent-Xray-Token` header printed at startup. Keep the token private. If an `Origin` header is present, it must exactly match the running server's origin. Requests with an unexpected `Host` are rejected, and the API does not enable CORS.

| Endpoint | Request and behavior |
| --- | --- |
| `GET /api/scan` | Returns a fresh scan and the latest restorable backup status. |
| `GET /api/disk-preview` | Lists stale directories with paths, byte counts, modification times, and suggested interactive cleanup commands where supported. It never runs those commands. |
| `POST /api/mute` | Send JSON with `kind`, `path`, and boolean `enabled`. For MCP, use `kind: "mcp"` and include the server `name`. For Skills, use `kind: "skill"` and point `path` to `SKILL.md`, even when re-enabling a disabled Skill. Only supported paths are accepted. Returns a fresh scan. |
| `POST /api/reap` | Send JSON such as `{"pids":[12345]}`. Sends `SIGTERM` only after verifying that the PID still belongs to a matching orphan process. Returns per-PID outcomes, estimated RSS for signaled processes, and a fresh process list. |
| `POST /api/restore` | No request body. Undoes the most recent restorable configuration change and returns a fresh scan. Repeat to undo earlier changes in order. |

### What changes and how to undo it

- **MCP entries:** Muting moves the selected entry from `mcpServers` to `_agentXrayMutedMcpServers`, preserving its arguments and environment settings. Re-enabling moves it back. JSON formatting may change; restoring a backup recovers the original bytes.
- **Skills:** Muting a detected duplicate or conflicting Skill renames `SKILL.md` to `SKILL.md.disabled`. Re-enabling reverses the rename. Neither operation overwrites an existing destination.
- **Backups:** Before changing a configuration file, the tool stores the original bytes and a SHA-256 manifest under `~/.agent-xray/backups/`. Restore refuses to overwrite a file whose contents changed after the recorded operation. Backups can contain credentials; do not share them.
- **Processes:** Before signaling, the tool checks `PPID=1`, matches the command against agent process markers, excludes its own PID, and compares the command line and start time across two `ps` snapshots. This reduces but does not eliminate the PID-reuse race. Reported RSS is not a measurement of memory freed.

## Optional live MCP catalogs

```sh
node bin/agent-xray.mjs --summary --probe-mcp
```

Or select **Probe Exact MCP Schemas** in a Dashboard opened from the CLI session URL. The token-protected `POST /api/probe-mcp` takes no request body. Standard scans do not start MCP processes.

Only probe trusted configurations and workspaces. The probe runs configured executables with your privileges, configured arguments and environment, and the selected workspace as the working directory. It is not a sandbox. It currently supports JSON-configured local stdio entries on macOS and Linux; remote entries, static-only Codex TOML entries, and Windows are not launched. Each server has a 1,500 ms deadline and there are at most four concurrent probes. Cleanup targets the probe's process group; a server that deliberately detaches into a different process group can evade that cleanup.

The `tools/list` catalog, tool count and serialized byte length are measured directly. Token counts remain **estimates** because the model tokenizer and client-specific tool wrappers are not available. No raw schema or MCP process output is included in the report. Failed probes preserve the static estimate.

## Development

```sh
npm test
```

The tests use the built-in Node.js test runner, temporary configuration fixtures, mocked process snapshots and signals, and a real loopback HTTP server. They do not terminate real processes or modify user configuration.
