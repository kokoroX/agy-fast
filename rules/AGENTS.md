# agy-fast Tool Routing & Latency Hygiene Rules

Use `agy-fast_fast` MCP tools where batching amortizes the fixed per-call remote check (~1.8s) and keeps context lean, and use built-in `read_file` for allowlisted fast reads (~7ms, 46 KB / 800 lines per call):

| Task | Preferred Tool | Reason |
| :--- | :--- | :--- |
| Explore unknown large files (>300 lines; 10-20 files/batch, max 40) | `quick_outline({ paths: [...] })` (or `read_slices` with 1-2 tiny slices) | Maps `[header L1-L<end>]` + symbol spans without bloating context on unrelated code |
| Read small files, **targeted edit files (<=550-600 lines)**, OR known ranges | Built-in `read_file` (parallel in one turn; `<=200` lines/range on `>600`-line files) | 0 remote check (~7ms) + 46 KB/call; avoids missing file-top types/imports/state |
| Run >=2 text/regex/glob/fuzzy/read-only `git` queries | `batch_search` (pack ALL queries into **one** call via per-query `path`) | 1 remote check + concurrent execution; `<=8.8 KB` inline + spill file on overflow |
| Edit >=2 blocks in one file, edit >=2 files, OR edit + verify | `apply_edits` (`bestEffort: true` for >=3 files; optional `verify`) | Replaces N serial checks + verify turn; returns closest-line hints on mismatch |
| Run >=2 independent non-interactive shell commands | `run_checks` (`outputMode: "compact"` default; `"full"` only for passing stdout) | Concurrent execution; `<=8.8 KB` inline + spill file when failing/truncated |

## Rules

1. **Direct invocation (eager-first)**: Call `mcp_agy-fast_fast_*` directly when eagerly loaded; if lazy-loaded on older hosts, call `call_mcp_tool` with `ServerName: "agy-fast_fast"` using the schemas below without spending a turn reading `*.json`.
2. **Tiered reading (strict during exploration, complete before editing)**:
   - **Exploration / triage**: Read unknown files directly with `read_file` only when `<=250-300` lines; for `>300` lines, run `batch_search` / `quick_outline` first—never blind-read `1-800` across unrelated large files.
   - **Targeted editing / deep debugging**: For core files already locked for modification, read `<=550-600` lines directly in full with `read_file` (saves an outline round-trip and preserves full file context). For `>600`-line files, run `quick_outline` first and fetch **both the file header (`header L1-L<end>` imports/types/state) and target symbol spans** via parallel `read_file(StartLine, EndLine)`. Avoid `read_slices({ slices })` for bulk `>150`-line reads.
3. **Keep images out of long coding sessions**: Loading `.png`/`.jpg`/`.webp` images into a long (`>150k`-token) coding conversation can invalidate prompt cache and spike TTFT. Delegate image inspection to a subagent returning **text-only** findings.
4. **Spill-to-file traceability, context bloat & cache hygiene**:
   - **Spill traceability**: All `agy-fast` tools stay `<=8.8 KB` inline as a fast path, and automatically save full untruncated output to disk when truncated/folded (`[full output saved (...): <path> — use read_file if truncated]`). When the inline summary omits needed matches or stack frames, inspect that spill file directly with built-in `read_file`—do **not** guess from truncated text or re-run slow commands.
   - Start broad searches with `outputMode: "files_with_matches"` or `"count"`, and `--stat` / path-scoped diffs first. Reserve `run_checks` for `>=2` concurrent commands (single lightweight commands stay on `run_command`). Keep edit-verify checks fast (`<=45s`), avoid unnecessary Plan Mode toggling inside edit loops, keep `<=10s` `run_command` synchronous via `WaitMsBeforeAsync` (5000-10000), and suggest `/compact` or a fresh session past `~100k-150k` tokens.
5. **Best-effort edits & corrupted-arg circuit breaker**: Pass `bestEffort: true` on `>=3`-file `apply_edits` (batches of 6-8 files). If `apply_edits` reports nested-arg serialization corruption (`boolean`/`null`/empty `edits`), do **not** retry—fall back immediately to parallel built-in `edit_file` / `write_file`.
6. **One MCP call per turn, snapshot & swarm `--cli`**: Combine searches into one `batch_search` and edits+verify into one `apply_edits`; always pass explicit `cwd` when needed, read the `SessionStart` snapshot before running `ls`/`git status`, and avoid parallel calls to the same `agy-fast` tool. For swarm workers (no MCP/`SessionStart`), specify `read_file(StartLine, EndLine)` and `node "<plugin>/dist/mcp-server.mjs" --cli <search|outline|slice|edit|check> ...` with modifiers before each query.

## Quick Schemas (`ServerName: "agy-fast_fast"`)

> Under eager loading, Antigravity requires `toolSummary` on every `mcp_agy-fast_fast_*` call.

- **`batch_search`**: `{ cwd?, queries: [{ type: "text"|"regex"|"glob"|"fuzzy"|"git", pattern, path?, glob?, fileType?, multiline?, outputMode?: "content"|"files_with_matches"|"count", sortBy?: "path"|"mtime", caseSensitive?, contextLines?: 0..10, maxResults?: 1..200 }], maxChars?: 500..8800 }`
- **`apply_edits`**: `{ cwd?, edits: [{ path, hunks?: [{ target, replacement, startLine?, endLine?, replaceAll? }], create?: string, overwrite?: boolean }], dryRun?, bestEffort?, verify?: string, verifyTimeoutSec?, maxVerifyChars?: 300..7500 }`
- **`quick_outline`**: `{ cwd?, paths: string[], maxChars?: 1000..8800 }` (10-20 files/batch, max 40)
- **`read_slices`**: `{ cwd?, outlines?: string[], slices?: [{ path, ranges: [[startLine, endLine], ...] }], lineRanges?: string[], maxChars?: 1000..8800 }`
- **`run_checks`**: `{ cwd?, commands: [{ name?, command, cwd?, timeoutSec? }], concurrency?: 1..8, timeoutSec?, outputMode?: "compact"|"full", maxChars?: 500..8800 }`

> Tip: Personal overrides go in `rules/AGENTS.local.md` with `---\ntrigger: always_on\n---` frontmatter (preserved across updates).
