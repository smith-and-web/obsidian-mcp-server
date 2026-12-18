# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.19.0] - 2026-12-18

Agents can write to the vault under rules the server enforces: conditional writes, a change ledger with undo, and scoped keys. Every new behaviour is off until configured; with no new settings and no new arguments the server behaves as 1.18.4.

### Added

- **Conditional writes.** `read-note` (including the outline and `frontmatterOnly` responses), `read-multiple-notes`, `read-section`, `get-frontmatter` and `get-notes-info` return `sha`, the sha256 of the note's full content. Every write tool except `create-note` (`edit-note`, `write-note`, `update-frontmatter`, `add-tags`, `remove-tags`, `append-to-file`, `append-to-section`, `replace-section`, `insert-at-marker`, `find-replace` on one note) takes an optional `expectedSha`. When the note no longer matches, the tool returns `{conflict: true, reason: "sha-mismatch", currentSha}` and writes nothing. A conditional write stages the new content next to the note, re-checks it and renames it over the note; a save that lands between the read and the rename returns `reason: "raced"` instead of being overwritten. Conditional writes return the new `sha`, so a client can chain writes.
- `create-note` takes `ifAbsent`: the note is created exclusively, and an existing note is left alone (`reason: "exists"`). The default still overwrites.
- `ATOMIC_WRITES=true` sends every write through the same conditional commit path, with or without `expectedSha` (default `false`). Writes then report their new `sha`.
- **Scoped keys** (`SCOPED_KEYS_FILE`): a JSON list of keys, each stored as the sha256 of its value, with `scope` `read` or `agent`, `allow`/`deny` path prefixes, and optional `tools`, `changeClasses`, `createPrefixes`, `appendHeading`, `frontmatterKeys` and `learn`. The main `API_KEY` keeps full scope. A scoped key's tool list is filtered and calls outside it are refused. Path arguments outside its prefixes are refused, and every result (search hits, backlinks, tags, listings, recommendations) is filtered, with totals recounted. `_agent_trash/` and hidden folders are never visible to a scoped key. An SSE session belongs to the key that opened it.
- **Agent writes** for `agent`-scope keys: `create-note` (always `ifAbsent`, only under `createPrefixes`), `append-to-section` (only under `appendHeading`, which is added at the end of the note when missing; the text must end with a block id `^id`) and `update-frontmatter` (only `frontmatterKeys`). Each needs a `changeClass` from the key's list (`agent-log`, `agent-ref`, `agent-inbox`, `agent-status`), and edits need `expectedSha`. The server refuses, without writing: paths outside `allow` or inside `deny`; journal, meeting, Inbox and Clippings notes and decision notes (the maintenance guard); notes tagged with `MAINTAIN_EXCLUDE_TAGS`; notes with frontmatter `agent: no`; guard-pattern hits in the inserted text or the resulting note; notes modified in the last `AGENT_MIN_AGE_MINUTES` (default 15); more than `AGENT_DAILY_CAP` writes per key in 24 hours (default 30). Agent writes are off unless `AGENT_WRITES=true`, and are frozen while the file named by `AGENT_WRITES_FLAG_FILE` exists (or cannot be checked).
- **Change ledger for agent writes.** Each agent write records a `brain_changes` row (actor, class, before text and sha, after sha, block id, inserted text, optional `requestId`) in the same step as the write; if the row cannot be recorded, the write is rolled back. The result carries `changeId`.
- `undo-change {changeId, dry}`: restores a note exactly when it is unchanged since; otherwise removes only the agent's block when it is still byte-identical and the only line carrying its `^id`, and refuses anything else. Undoing an agent-created note moves it to `_agent_trash/<date>/` (never deleted; the indexer skips that folder). The full key can undo any change; a scoped key only its own agent changes. `node dist/undo.js` applies the same rules.
- `list-changes {since, actor, class, limit}` for a daily digest; a scoped key sees only its own changes.
- Learning signals record their actor: `mcp_sessions`, `search_log` and `note_reads` get `actor` (key name, or `full`) and `learn`. Rows from a key with `learn: false` are still logged, but heat, trails, co-read, the click rerank and the learn report leave them out. `search-feedback` is only available to a scoped key that lists it in `tools`.
- MCP tool annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) on every tool.
- `/health` reports the server version, the number of read and agent keys (never the keys), `atomicWrites` and whether agent writes are enabled.
- Migration `sql/007_agent_changes.sql`, applied on start (idempotent).

### Changed

- Every write tool now realpath-checks the path: a write through a symlinked directory that leads outside the vault, or to a symlinked note, is refused. Reads are unchanged.
- Maintenance auto-apply's weekly cap and report count only maintenance changes, not agent writes.
- `/api/related` and `/api/graph` need the main key; scoped keys get `403`.

## [1.18.4] - 2026-12-10

### Fixed

- `POST /sse` answers methods it does not implement with JSON-RPC `-32601 Method not found` instead of an empty result. Goose 1.61 (protocol `2026-07-28`) opens with `server/discover` and falls back to `initialize` only on that error, so it could not connect. `ping` still returns an empty result.

## [1.18.3] - 2026-12-09

### Fixed

- `POST /sse` answers notifications such as `notifications/initialized` with `202 Accepted` and no body, as Streamable HTTP requires. It used to return an empty result with id `0`, which rmcp clients (Goose) read as a second reply to `initialize` and refused to connect. Other unhandled requests now echo their own id.

## [1.18.2] - 2026-12-04

### Fixed

- Section reads, writes and outlines recognize visible Markdown headings, preserve sibling sections, and ignore headings hidden in comments or code.
- Append and replace accept a unique bare heading and report matching line numbers when a write is ambiguous.
- Reuse parsed paragraph positions when outlining notes with repeated standalone Obsidian comments.

## [1.18.1] - 2026-11-20

### Fixed

- Keep appended list items contiguous and retain a blank line before the next heading when appending to or replacing a section.
- Match unique bare heading text in `read-section` and report ambiguous matches with line numbers. Section tools and note outlines skip headings inside fenced code.

### Changed

- Document the existing filename-only search switches and valid feedback ratings in the MCP tool descriptions.

## [1.18.0] - 2026-11-18

### Added
- Read and search budgets, both off by default. A tool result is re-sent with every later model request, so a
  large read costs its size many times over (measured on one vault: 8.2M tokens of results re-sent as 503M).
  - `READ_OUTLINE_TOKENS`: `read-note` and `read-multiple-notes` return an outline for notes over the limit:
    frontmatter and every heading (exactly as `read-section` takes it) with the tokens that section would cost.
    `full: true` returns the whole note. Fenced code is not mistaken for headings.
  - `SEARCH_VAULT_BUDGET_TOKENS`: `search-vault` output is trimmed to about the budget (300-character lines, 5
    matches per file with `moreMatches`, later files omitted) and marked `truncated` with a hint;
    `contextLines` defaults to 1. Replaying 400 logged queries: mean 3.2k → 0.7k tokens, max 143k → 4k.

## [1.17.0] - 2026-11-08

### Added
- Query-click rerank, `SEARCH_CLICKS=off|shadow|on` (default `off`) with `SEARCH_CLICKS_TAU` (0.8),
  `SEARCH_CLICKS_W` (0.5), `SEARCH_CLICKS_C` (1) and `SEARCH_CLICKS_WINDOW_DAYS` (30). Candidates that earlier
  searches with a similar query embedding led to reads of gain `w · t / (t + c) / (rrfK + 1)`, where `t` is the
  summed cosine; only existing candidates move. `shadow` logs the alternate order in the new
  `search_log.shadow_clicks` column (`sql/005_clicks.sql`); `learn-report` gains `clicksShadow`; `brain-eval
  --config` accepts `clicks`. In an offline replay of 571 logged searches it raised first-read MRR from 0.653 to
  0.667 with golden-v1 unchanged, where no trails setting beat live ranking.
- Maintenance auto-apply (proposal #20), off unless `MAINTAIN_APPLY=true`. Accepted findings in `link-related`,
  `link-mention`, `link-repair` and `fm-missing` are applied on the next run; a class with 20+ decisions at 90%+
  acceptance graduates to applying its findings without a decision, and is demoted when more than 10% of its
  auto-applied changes are reverted. Every change is journalled in `brain_changes` and undoable with
  `node dist/undo.js <id>` while the note is unchanged. Guards: no journals, meetings, inbox or clippings, no decision
  bodies, no excluded tags, no note matching a guard pattern (`MAINTAIN_GUARD_PATTERNS_FILE`, default the learn-log
  redaction file, plus built-in secret patterns), no note modified in the last 24 hours or changed since indexing, at
  most 20 changes a week. The report gains "Applied this week" and per-class mode and revert rate. Migration
  `sql/006_apply.sql` adds the `applied` status, the `auto` decision source and `change_classes.demoted_at`.

## [1.16.0] - 2026-11-08

### Changed
- Maintenance worker: notes tagged with any tag in `MAINTAIN_EXCLUDE_TAGS` (default `code-graph`) get no findings
  of any class, as source or target, and their broken links are left out of the unresolved-link count. Code-graph
  notes are re-rendered by their ingest tool, so fixes to them would be overwritten, and their sibling parts
  ("map (2)" with "map (3)") were most of the open findings. Open findings on excluded notes resolve on the next
  run. The report's trends table gains an "Excluded by tag" row. An empty value turns the exclusion off.
- Maintenance worker: meeting notes (`type: meeting`) are treated like journals, as a historical record, and get
  no findings as source or target.

## [1.15.2] - 2026-11-02

### Fixed
- Brain view layout: a note linked to hundreds of others (a code-graph ingest's map notes) summed more spring pull
  than one simulation tick can absorb, so the layout overshot and every group collapsed into a dense ball flung to
  the rim. Links now use d3-force's weighting: strength divided by the quieter end's link count, and the busier end
  takes the smaller share of each correction. A new test fails on the old springs (groups ~0.04 of the volume across).

## [1.15.1] - 2026-10-31

### Changed
- Brain view layout: the whole graph is fitted into one brain-proportioned volume (its longest spread runs front to
  back) instead of two hemispheres. The old warp assigned each note to a side by which side of the centre it landed
  on and pushed the sides apart, so closely linked notes near the middle were split and their links stretched across
  the gap. Force layout, seeding and overlap relaxation are unchanged.

## [1.15.0] - 2026-10-30

### Added
- Authenticated, read-only `GET /api/graph` returns collection notes, resolved links, read-together trails and heat without writing learning events.
- Brain main-area tab in MCP Related Notes, opened from the brain ribbon icon or **Open brain view** command: seeded 3D hemispheres, glowing notes, curved connections, hub colours and labels, heat brightness and read-together impulses.
- Hover traces neighbours; click opens a note, modifier-click opens a new tab. Refresh bypasses the ten-minute in-memory cache. Hidden views pause rendering and closing releases graphics resources.

## [1.14.0] - 2026-10-30

### Added
- Optional trails ranking with off (default), shadow and on modes. Shadow records a boosted candidate order without changing live results; failed weights queries fall back safely.
- A separate trails option for `brain-eval` and a **Trails shadow** learn-report section comparing first-read reciprocal ranks and top-note differences.
- MCP Related Notes plugin manifest bumped to 1.14.0; plugin behavior and minimum app version are unchanged.

## [1.13.0] - 2026-10-30

### Added
- Authenticated, read-only `GET /api/related` with heat, read-together trails, centroid similarity and resolved link flags. Sidebar reads never enter the learn log.
- MCP Related Notes desktop Obsidian plugin: cached related-note sidebar, manual refresh and explicit link insertion. The bearer token stays in per-device local storage.
- Independent plugin CI tests, typecheck and build; tag-only release workflow with a manifest version guard and the three plugin release assets.

## [1.12.1] - 2026-10-30

### Fixed
- The indexer no longer keeps a stale hash when a note is read while a write to it is finishing. A note whose
  stored hash was checked less than 5 seconds after its mtime is re-read on the next pass (hashing only;
  unchanged content is not re-embedded), and size plus exact mtime must match before a stat is trusted.

## [1.12.0] - 2026-10-30

### Added
- Nightly trails and heat rebuild CLI from session-day reads and feedback, with decay and dry-run reporting.
- Generated Breadcrumbs trails list note and guarded, capped heat frontmatter writes, including clear mode.
- Report-only, graduable `link-coread` maintenance findings for unlinked co-read pairs.
- Reversible `backfill-up` CLI with reviewed plans, checksum checks, and hub selection by centroid similarity.
- Configurable frontmatter link keys and volatile keys that avoid re-embedding or history writes for metadata-only changes.

### Changed
- `ensureMaintenanceSchema` also applies `004_trails.sql`; the trails CLI checks that the index exists.
- MCP server information reports the package version at runtime.

## [1.11.2] - 2026-10-26

### Fixed
- A table-escaped wikilink alias (`[[Target\|alias]]`, the form Obsidian requires inside a Markdown table) no longer fails the whole note with `LIKE pattern must not end with escape character`. The indexer, `get-backlinks` and `find-broken-links` drop the table-escape backslash and resolve the link to `Target`.
- Link resolution and the directory search filter compare paths with `right()`/`left()` instead of `LIKE`, so `%` and `_` in link text or a directory name match literally. A basename such as `a_c` no longer also matches `abc` and stays unresolved as ambiguous.

## [1.11.1] - 2026-10-24

### Fixed
- Maintenance `merge-duplicate` no longer proposes a pair where either note links to the other (a hub and its child notes) or where both notes are `type: plan`. Similarity thresholds are unchanged.
- Maintenance `link-mention` checks the source note's prose only: frontmatter, the first H1, fenced and inline code, wikilinks, embeds and markdown links are excluded, and the target's title or alias must appear as a whole word, case-insensitively, with hyphens counted as word characters (so `lantern` does not match `lantern-site`). The worker reads the note from `VAULT_PATH`; the chunk index still narrows candidates.
- Notes under `Journal/` get no `link-mention` or `link-related` findings, as source or target.

### Changed
- The `nearDuplicatePairs` and `missingLinkPairs` hygiene metrics use the same filters, so they can drop from 1.11.0 values without any vault change.

## [1.11.0] - 2026-10-23

### Added
- Report-only maintenance worker (`node dist/maintain.js`, or `npm run maintain`): seven deterministic checks, weekly draft reports with checkbox decisions, hygiene trends and acceptance counts per change class.
- `doc_history` baselines and summary/body cosine history written transactionally by the indexer; additive `sql/003_maintenance.sql` schema.
- `recommend-notes` with positive and negative examples and two strategies, and `maintenance-decision` for explicit decisions in chat. Both are available with semantic search, independently of learn logging.

### Changed
- Search ranking is unchanged. Maintenance writes only its own report file and never edits existing notes. Accepting a finding records the decision; changes are applied by hand.

## [1.10.2] - 2026-10-23

### Fixed
- Legacy SSE streams (`GET /sse`) no longer go idle. The server writes an SSE comment (`: ping`) every `SSE_KEEPALIVE_SECONDS` (default 30; `0` disables). Claude Code dropped a stream that had carried no bytes for about six minutes and reconnected without sending `initialize` again, so later calls in a long session had no client name and no session row. Every SSE parser ignores comment lines, so clients need no change.

## [1.10.1] - 2026-10-23

### Fixed
- Learn-log sessions for `POST /sse` clients (Streamable HTTP, including mcp-remote). `initialize` now returns an `Mcp-Session-Id` header and records the session with `transport = 'post'` and the client's name; later requests that send the header are logged with that session id and client name, looked up from the database after a restart. Before this, every `POST /sse` search and read was logged with no session and client name `post`, so session-based report metrics were empty.
- `DELETE /sse` with an `Mcp-Session-Id` header closes the session and answers `204`.

### Changed
- `sql/002_learning.sql` allows `transport IN ('sse', 'post')` and replaces the 1.10.0 constraint on existing databases once, by name.
- mcp-remote's connection test (`mcp-remote-fallback-test`) gets a session header but no session row.
- `POST /sse` requests without the header and the legacy `GET /sse` + `/message` path are unchanged.

## [1.10.0] - 2026-10-23

### Added
- An optional learn log for searches, note reads, explicit feedback and SSE session lifecycle, off by default. Configure `LEARN_LOG`, `LEARN_REDACT_PATTERNS_FILE` and `LEARN_RETENTION_DAYS` (30 days by default).
- A `requestId` on logged search results and an optional `requestId` argument on the three read tools to link reads to searches.
- The `search-feedback` tool and the read-only `learn-report` CLI.
- `sql/002_learning.sql`, with pattern redaction before storage and daily query-text, embedding and feedback-note retention in the indexer loop.

### Changed
- Search ranking is unchanged. Learn logs are never read back into search.

## [1.9.1] - 2026-10-23

### Fixed
- `search()` and `upsertDocument()` rethrow the original error when `ROLLBACK` also fails, instead of masking it with the `ROLLBACK` error.
- A client whose `ROLLBACK` failed is destroyed rather than returned to the pool, so a dead connection cannot fail later queries.

## [1.9.0] - 2026-10-22

### Added
- Configurable search ranking: `SEARCH_FUSION`, `SEARCH_RRF_K`, `SEARCH_W_VECTOR`, `SEARCH_W_TEXT` and `SEARCH_PER_NOTE_CAP`.
- The read-only `brain-eval` CLI for golden-query evaluation, a fixed ranking grid, regression gates and deterministic winner selection.
- The `documents_status` index for frontmatter status filters.

### Changed
- Fusion runs in TypeScript. The defaults reproduce v1.8.0 scores exactly; exact ties are now ordered by chunk position, then id.
- Searches set `hnsw.iterative_scan = strict_order`, and `hnsw.ef_search = 100` when filtered. Requires pgvector 0.8.0 or newer for iterative scans.
- Under `SEARCH_FUSION=dbsf`, `score` ranges from 0 to `wVector + wText` instead of the RRF scale.

## [1.8.0] - 2026-10-19

### Added
- **Server instructions.** `MCP_INSTRUCTIONS_FILE` (or inline `MCP_INSTRUCTIONS`) sets the `instructions` field of the `initialize` result, on both the SSE transport and the direct `POST /sse` path. Clients such as Claude Code, Claude Desktop and Codex pass it to the model, so one file describes the vault and when to use it for every harness. Unset = no change. A configured file that cannot be read fails startup.

## [1.7.1] - 2026-10-14

### Fixed
- **`update-frontmatter`, `add-tags` and `remove-tags` no longer corrupt frontmatter.** They parsed the note to an object and dumped it again, which turned a date-looking `title: 2026-10-14` into a UTC timestamp, shifted `created`/`updated` to UTC, restyled flow lists into block lists, folded long strings, and dropped comments and empty lists. They now edit the YAML in place (using `yaml`): every field that is not touched keeps its exact text, new strings that a YAML 1.1 reader would misread (date-only values, `yes`/`no`, numbers) are quoted, line endings are preserved, and frontmatter that is not valid YAML is refused with a clear error instead of being overwritten.
- **Section tools failed on headings containing regex characters.** `read-section`, `append-to-section` and `replace-section` built a regular expression from the heading text, so `## Status (2026-10-14)` (or any heading with `( ) [ ] + * ? . | $`) was "not found". Headings are now matched literally.

### Added
- Dependency: `yaml` (round-trip YAML editing).

## [1.7.0] - 2026-10-14

### Added
- **Invalid frontmatter is now reported.** A note whose frontmatter is not valid YAML (typically an unquoted `key: value: more`) is still indexed by its body, but the indexer logs `WARN invalid frontmatter in <path>: <error>` when it indexes it and again at every start, each pass line shows `invalid_frontmatter=<count>`, `index-status` returns `invalidFrontmatter: { count, notes }`, and `reindex-note` returns a `warning`. Previously the metadata vanished silently and `errors` stayed 0. The index gains a nullable `documents.frontmatter_error` column, added automatically (`ADD COLUMN IF NOT EXISTS`) on the next start.

### Fixed
- `parseFrontmatter` could silently succeed with empty data the second time it saw the same invalid content, because gray-matter caches by content before parsing. It now bypasses that cache (which also stops it growing without bound).
- Test files that share the test database now run one at a time, so they cannot race while creating the schema.

### Documentation
- README: state that the server is HTTP+SSE only and listens on all interfaces; remove the "direct npx" Claude Desktop/Cursor configs, which cannot work without a stdio mode; use loopback port publishing and `docker compose` in the examples; add Claude Code and Tailscale serve setup, auth/connection troubleshooting, the `npx` indexer command, `EMBED_PROVIDER`/`EMBED_DIM`, and a note on vault path confinement; fix the duplicated auth text and the TypeScript badge.

## [1.6.0] - 2026-10-14

### Added
- `REQUIRE_TAILSCALE_LOGIN`: optional second factor. When set, requests must carry a matching `Tailscale-User-Login` header (added by `tailscale serve` for tailnet users), otherwise `403`. Enforced even when `API_KEY` is unset.

### Changed
- **Breaking:** the `?api_key=` query-parameter authentication is removed. It put the secret in access logs and client history. Use `Authorization: Bearer <key>`.
- API key comparison is now constant-time.

### Fixed (also shipped as the unpublished 1.5.1 tag)
- Ollama embedder: an unset `EMBED_BATCH_SIZE` reached the embedder as an explicit `undefined`, which overrode the default batch size and made every embed call return nothing (indexer error `chunks and embeddings length mismatch`, `semantic-search` error `expected array or sparse vector`). Defaults now apply to `undefined` options.

## [1.5.0] - 2026-10-13

### Added
- **Semantic search (optional)**: hybrid vector + full-text retrieval over the vault, backed by Postgres + pgvector and local Ollama embeddings. Enabled only when `DATABASE_URL` is set; with it unset, the tool list and behaviour are identical to 1.4.x.
- New tools: `semantic-search` (filters: `directory`, `tags`, frontmatter `type`/`status`; `mode: hybrid|vector|text`), `similar-notes`, `index-status`, `reindex-note`.
- **Indexer** (`dist/indexer.js`, bin `obsidian-mcp-indexer`): polls the vault, chunks notes by heading (H1–H3, ~800-token windows with overlap, breadcrumb prefix, title+summary head chunk), embeds changed content, and keeps `documents`/`chunks`/`links` tables current. `--once`, `--reindex`, `--verbose`. Clean stop on SIGTERM.
- `sql/001_schema.sql`, applied automatically at start with the model's dimension; the model and dimension are recorded in `meta` and a mismatch refuses to run.
- `links` table resolves wikilinks the way Obsidian's "shortest path" setting does: exact vault path first, else a basename that is unique in the vault; ambiguous basenames stay unresolved (`target_document_id IS NULL`) and are re-evaluated whenever a note with that basename is indexed.
- Exclusion rules shared by the indexer and `reindex-note`: `.obsidian/`, `.trash/`, `.git/`, `#recycle/`, `@eaDir/`, `@tmp/`, `._*`, dotfiles, non-`.md`, `.noindex` directories, `index: false` frontmatter.
- Env: `DATABASE_URL`, `OLLAMA_URL`, `EMBED_MODEL`, `INDEX_COLLECTION`, `INDEX_INTERVAL_SECONDS`, `INDEX_VERBOSE`, `EMBED_BATCH_SIZE`; `EMBED_PROVIDER=fake` for tests.
- `/health` reports `semanticSearch: enabled|disabled`.
- Dependencies: `pg`, `pgvector`.

### Changed
- `createMCPServer(vaultManager, search?)` and `executeToolCall(name, args, vaultManager, search?)` take an optional `SearchService`; `getToolDefinitions({ semantic })` returns the tool list for an instance. `toolDefinitions` is unchanged and still exported.
- Dockerfile copies `sql/`; the same image runs the server (default) or the indexer (`command: ["node", "dist/indexer.js"]`).

## [1.4.1] - 2026-10-13

### Security
- **Path containment**: every vault operation now resolves its path through a single `_resolve()` that rejects `..` traversal, absolute paths outside the vault and NUL bytes. Previously `path.join(VAULT_PATH, input)` was used unchecked, so a client holding the API key could read and write files outside the vault (for example `read-note ../../etc/hostname`). A leading `/` is still accepted and treated as vault-relative. The check is lexical; symlinks inside the vault that point outside it are not followed-checked.

## [1.4.0] - 2026-06-22

### Changed
- **TypeScript Conversion**: Entire codebase converted to TypeScript for improved type safety
- Added TypeScript build step to CI pipeline
- Updated ESLint configuration for TypeScript support
- **BREAKING**: Raised minimum Node.js version to >=20.19.0 (dropped Node 18, which reached end-of-life in April 2025). Required by the vitest 4.x toolchain, which no longer supports Node 18.

### Infrastructure
- Added `@typescript-eslint/parser` and `@typescript-eslint/eslint-plugin`
- Updated Dockerfile to build TypeScript before running
- Added `npm run build` script and `prepublishOnly` hook
- Bumped dev dependencies via Dependabot (`@modelcontextprotocol/sdk` 1.25.3→1.29.0, vitest 4.0.18→4.1.9, and others)
- Dropped Node 18 from the CI test matrix (now tests Node 20 and 22)

## [1.1.0] - 2025-01-09

### Added
- `write-note` - Unified write tool with overwrite/append/prepend modes
- `get-notes-info` - Get file metadata without reading content (size, dates, frontmatter presence)
- **Token optimization** - Optional compact response mode (`COMPACT_RESPONSES=true`) reduces response size by 40-60%
- **Safe delete** - `delete-note` now requires `confirm` parameter matching filename to prevent accidents

### Changed
- **BREAKING**: `delete-note` now requires `confirm` parameter
- Replaced custom YAML parser with `gray-matter` library for more robust frontmatter handling
- Updated tool count from 29 to 31

### Infrastructure
- Added `COMPACT_RESPONSES` environment variable
- Added ESLint and Prettier for code formatting
- Added Vitest unit tests (25 tests)
- Added GitHub Actions CI pipeline
- Added GitHub issue and PR templates
- Added Dependabot configuration

## [1.0.0] - 2025-01-09

### Added

#### Note Operations
- `read-note` - Read note contents with optional `frontmatterOnly` for efficiency
- `read-multiple-notes` - Batch read multiple notes in a single request
- `create-note` - Create new notes
- `edit-note` - Edit existing notes
- `delete-note` - Delete notes
- `move-note` - Move/rename notes
- `duplicate-note` - Copy notes to new locations

#### Directory Operations
- `list-vault` - List files and directories in vault
- `create-directory` - Create new directories
- `delete-directory` - Delete directories (with recursive option)
- `rename-directory` - Rename/move directories

#### Frontmatter Operations
- `get-frontmatter` - Get YAML frontmatter as structured JSON
- `update-frontmatter` - Update/merge frontmatter fields

#### Tag Operations
- `add-tags` - Add tags to frontmatter or inline
- `remove-tags` - Remove tags from notes
- `list-tags` - List all tags with usage counts
- `find-notes-by-tag` - Find notes containing a specific tag
- `search-missing-tag` - Find notes missing a specific tag
- `audit-tags` - Audit folder for required tags compliance

#### Search Operations
- `search-vault` - Full-text search with line numbers and context
- `find-replace` - Bulk find and replace with regex support

#### Link Operations
- `get-backlinks` - Find notes linking to a specific note
- `find-broken-links` - Detect unresolved wiki-links

#### Section Operations
- `read-section` - Read content under a specific heading
- `append-to-section` - Append content to a section
- `replace-section` - Replace section content
- `append-to-file` - Append to end of file
- `insert-at-marker` - Insert content at a text marker
- `list-headings` - List all headings in a note

### Infrastructure
- Docker support with docker-compose
- SSE transport for MCP protocol
- Health check endpoint
- CORS middleware
- Modular code architecture

## [0.1.0] - 2024-12-29

### Added
- Initial release
- Basic note CRUD operations
- Simple search functionality
- SSE server implementation
