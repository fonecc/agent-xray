# Local HTTP API

Start with `npx @fonecc/agent-xray "/path/to/project" --no-open`. The server listens on `127.0.0.1`, trying port 4747 and then higher ports. Use the origin printed at startup. Stop the server with Ctrl+C.

**Keep the startup URL private.** Send the value after `#token=` in the `X-Agent-Xray-Token` header for every API request. Missing or incorrect tokens return HTTP 403. The server issues a new token on every start, checks Host and any supplied Origin against its own address, and does not enable CORS.

**GET /api/scan** returns a fresh local report. It can contain paths, process IDs and Skill descriptions. The default session returns `readOnly: true`, omits backup details and probe IDs, and rejects every POST even with a valid token.

- `context.estimates[]` contains `tool`, `ruleTokens`, `skillTokens` and `mcpTokens`. Each source has its own estimates. Inspect `context.warnings` and `context.skills[].reason` before interpreting missing or zero values.
- A Skill with `reason: "disabled-by-settings"` or `"user-invocable-only"` contributes zero. For `visibility: "name-only"`, `residentTokens` counts the name alone. Client settings do not change the Shared estimate.
- `INCOMPLETE_SKILL_SETTINGS` means the scanner could not verify all visibility settings for that tool. Treat its estimate as partial. The dashboard withholds the simulated result for Skill exclusions in that scope.
- `collisions.duplicates` distinguishes equal content from a name match. `collisions.overlaps` records keyword similarity. Each pair includes both paths.
- `processes.parentIsInit` groups PPID 1 matches. The rest are in `processes.otherMatches`. Check `processes.notice` and `disk.partial` for missing or incomplete results.
- With `--allow-changes`, `toggles` lists supported manual changes. `backup.latest` describes the latest unrestored change whose paths belong to this workspace or the supported personal locations.

## Confirmed operations

Only start the dashboard with `--allow-changes` if you intend to edit files, restore backups or run local MCP programs. The dashboard asks for confirmation. Direct API clients with that session's token can perform these operations without a browser prompt.

Use `Content-Type: application/json` for JSON bodies, limited to 16 KiB. Each operation returns an updated report. After a conflict (409), rescan and review the target again.

| Endpoint | Request |
| --- | --- |
| `POST /api/mute` | Send one object from `toggles` with `enabled` set to the desired boolean. MCP entries use `kind`, `path`, `name` and `enabled`. Skills use `kind`, the original `SKILL.md` path and `enabled`. |
| `POST /api/restore` | Send `{"id":"…"}` using the reviewed `backup.latest.id`. A stale ID or changed file stops restoration. An empty body selects the latest eligible backup at request time. |
| `POST /api/probe-mcp` | Review **all** `context.mcpServers` with a `probeId`, including their source, scope and `probeCommand`. Send `{"ids":["…"]}` with those IDs in scan order. Changes to the candidate entries invalidate confirmation. |

Muting stores the original bytes and a SHA-256 manifest in `~/.agent-xray/backups/`. These files may contain credentials. Skill edits apply to detected collision pairs in supported Skill roots. MCP edits apply to supported top-level JSON entries, excluding nested project entries and TOML.

**Probe only trusted configurations and workspaces.** The displayed program name omits arguments and environment values. Read the original files first. Programs run in the workspace with the current user's privileges and may use the network. Probes are limited to four concurrent programs with 1,500 ms per program. Cleanup targets the probe process group. Programs that detach into another group can survive cleanup.

The probe measures tool count and the byte length of the serialized tool list. Catalog token estimates are separate from static estimates. A regular rescan clears live results.
