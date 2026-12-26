# agent-xray

[![CI](https://img.shields.io/github/actions/workflow/status/fonecc/agent-xray/ci.yml?branch=main&label=CI)](https://github.com/fonecc/agent-xray/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@fonecc/agent-xray)](https://www.npmjs.com/package/@fonecc/agent-xray)
[![node](https://img.shields.io/badge/node-%3E%3D20-339933)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](https://github.com/fonecc/agent-xray/blob/main/LICENSE)

English · [简体中文](https://github.com/fonecc/agent-xray/blob/main/README.zh-CN.md)

**agent-xray is a local CLI and dashboard for Claude Code, Codex and Cursor.** Compare token estimates for rules and Skill metadata, find duplicate instructions and click treemap tiles to preview exclusions.

Read-only by default · Zero dependencies · No telemetry · No API key required

Run this in your project directory with Node.js 20 or later to open the local dashboard.

```sh
npx @fonecc/agent-xray
```

**Web checkout demo** · Excluding two mobile release Skills in the preview takes the Claude Code estimate from **1,246 to 815 tokens (−34.6%)**. No files changed.

![Full dashboard showing two Skills selected, a repeated instruction and two different code-review Skills](https://raw.githubusercontent.com/fonecc/agent-xray/main/assets/agent-xray-hero.png)

## What the scan found

- **Repeated instruction.** One of five paragraphs in the project’s `CLAUDE.md` also appears in the personal file. The report shows both paths.
- **Same name, different content.** The scan found two versions of `code-review`. Only the personal version counts toward this estimate.
- **Why the drop?** The metadata for `ios-release` and `android-release` accounts for an estimated 431 tokens. Selecting both tiles leaves the findings above intact. Click Reset to undo the preview.

<details>
<summary>View the same demo before selecting the two tiles</summary>

![Read-only scan before selection with Claude Code estimated at 1,246 tokens](https://raw.githubusercontent.com/fonecc/agent-xray/main/assets/agent-xray-before.png)

Both screenshots come from a single read-only scan of example files. MCP entries are placeholders and were never run. Process count and RSS reflect the capture host, with the list collapsed for privacy.

</details>

## Check your own project

The dashboard checks personal settings and the current project. To scan another directory, run `npx @fonecc/agent-xray "/path/to/project"`.

Run `npx @fonecc/agent-xray --summary` for a terminal report or use `--json` for structured output. `--no-open` prints the private dashboard link. Ctrl+C stops the server.

### What counts toward the token estimate?

**Turn-0** estimates the tokens in rule text (such as `CLAUDE.md` and `AGENTS.md`) and visible `SKILL.md` metadata before the first prompt. **All tools** shows the largest single estimate. Shared Skills, Skill bodies, MCP baselines and live tool catalogs are tracked separately.

Switch tabs to inspect a tool. Selecting a tile previews excluding an entire rule file or a Skill’s metadata. Actual usage and billing depend on the client.

## Privacy and limits

Default scans stay local and start no MCP programs. The dashboard listens on `127.0.0.1` and requires a session token for every API request. **Keep the launch link private. Redact names, paths, Skill descriptions and process details before sharing.**

<details>
<summary>How to interpret findings, incomplete scans and estimates</summary>

A project Skill can replace an excluded personal Skill and increase the estimate. Similar descriptions are a cue to compare files. Even `backup` and `restore` can share keywords. **Scan incomplete** flags unfinished checks. **Showing previous scan** means the last refresh failed.

| Scope | What the scanner checks |
| --- | --- |
| Claude Code | Personal and project `.claude/CLAUDE.md`, `.claude/skills/` and `.claude/settings.json`, project `CLAUDE.md`, `.mcp.json` and `.claude/settings.local.json`, plus `~/.claude.json` (root and selected project). For `skillOverrides`, local wins over project, then personal. |
| Codex | Rules, `skills/` and static MCP entries in `$CODEX_HOME` (default `~/.codex`). The last matching `[[skills.config]]` in `config.toml` wins by name or absolute file path. From the Git root to the workspace, each directory prefers nonempty `AGENTS.override.md` over `AGENTS.md`. |
| Cursor | Personal and project `.cursorrules`, `.cursor/rules/*.mdc` and `.cursor/mcp.json`. Only `.mdc` files with `alwaysApply: true` in the header count. |
| Shared | `~/.agents/skills/` and `.agents/skills/` along the project path, independent of client-specific overrides. |

Disabled or manual-only Skills contribute zero. `name-only` counts the name. Unresolved visibility settings make the estimate partial and the affected Skill preview unknown.

The scanner reads text files up to 2 MiB, skips symlinked Skill directories and supports a subset of YAML and TOML. Static checks cannot verify MCP connectivity or reproduce every client’s loading decisions.

[Estimates](https://github.com/fonecc/agent-xray/blob/main/src/scanners/context.mjs) use character weights. Each MCP baseline includes 64 tokens plus the server name estimate, then 8 plus the name estimate per listed `enabledTools` entry.

Process matches are weak signals. RSS measures resident memory. PPID 1 cannot establish inactivity. Directories modified over 14 days ago may contain recent work. Sizes are logical. There are no process termination or cleanup controls. Process checks and live probes require macOS or Linux.

</details>

<details>
<summary>Permissions for manual changes, backups and live MCP probes</summary>

- **Manual changes** require `--allow-changes` and confirmation in the dashboard. Muting renames a supported `SKILL.md` to `SKILL.md.disabled` or moves a JSON MCP entry to `_agentXrayMutedMcpServers`, which can reformat the file. Restore checks for intervening edits. Backups in `~/.agent-xray/backups/` can contain credentials.
- **Live MCP probes** require the same dashboard flag or interactive `--summary --probe-mcp`. Arguments are hidden. Inspect the files and workspace before confirming. Programs run with your permissions and environment and may access the network.

</details>

Run `npm test` from a clone of this repository for the full suite. See the [local API](https://github.com/fonecc/agent-xray/blob/main/docs/api.md) for permissions and limits.
