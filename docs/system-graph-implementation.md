# System graph — Java-first multi-repo implementation

Status: **Backend and UI implemented.**
Last updated: 2026-12-05
Scope: a local, read-only code graph across the user's Java repositories, exposed to the Developer agent through five small tools and a System map dialog. Datadog and Jira stay outside this feature. The main process, tools, IPC bridge, dialog, chat button, `/system` command, Agent Desk link, guide, and tests are in the tree. See section 19.

## 1. Goal

Answer these questions without grep-and-guess:

- “Who calls `OrderService.find(long)`?”
- “Which service calls `POST /orders`?”
- “What breaks in the other four repos if I change this method?”
- “Where does this stack frame live, and what does it call next?”

Success for the first slice:

1. A five-repo Java system is indexed locally with no model calls.
2. `system_locate` returns the symbol with `path:line`.
3. `system_related` returns inbound callers.
4. `system_path` returns a cross-repo path from a caller to a controller, or from a controller to a Feign client.
5. The whole answer takes at most three graph calls and 4,000 characters of tool output.
6. A stale or deleted file is reported as stale, not presented as current.

## 2. Decisions

| Decision | Choice | Why |
|---|---|---|
| First language | Java | The team has five connected Java repos; Maven/Gradle and Spring declare most wiring. |
| Storage | SQLite in the main process | Already used through `node:sqlite` (`src/main/db/index.ts:3`); no new service. |
| Parser | `web-tree-sitter` + a committed Java `.wasm` grammar | No JVM, no Python, no native build. Fits the portable Windows build (`package.json:108-112`). |
| Build execution | Never run Maven or Gradle | Parsing only; no downloads, plugins, or arbitrary build scripts. |
| Source storage | Store signatures and locations, not file bodies | Smaller DB, no secrets copied, and `file_read` remains the source of truth. |
| Graph scope | System-scoped, not workspace-scoped | File tools stay single-root; graph tools can cross repos. |
| Agent binding | Resolve the system from the agent's workspace root | No `agents.system_id` migration; one repo belongs to one system. |
| Tool surface | Five read-only tools | Keeps schemas and result rows small. |
| Refresh | Git-driven, incremental, no model | Indexing costs CPU, not tokens. |
| Auryn | Reference only | It requires Python ≥3.12 (`reference_projects/Auryn/pyproject.toml:25`), FalkorDB, and a POSIX-only local backend. We do not bundle any of that. |
| MCP | Deferred | A power-user connector later, never the foundation. |
| Datadog / Jira | Out of scope | The user wants code connections first. |

Non-goals for this slice: runtime traces, database schema resolution, generated-code reconstruction (Lombok, MapStruct), editing or refactoring, hosted indexing, telemetry, and perfect cross-language edges.

## 3. Architecture

```mermaid
flowchart TD
  subgraph Renderer
    Dialog[System Map Dialog]
    CodePane[Workspace Code Pane]
  end
  subgraph Main
    IPC[IPC Handlers]
    Service[System Service]
    Freshness[Freshness Queue]
    Indexer[Java Indexer]
    Query[Graph Query]
  end
  subgraph Tools
    Agent[Developer Agent]
    GraphTools[Graph Tools]
  end
  subgraph Storage
    DB[(SQLite)]
    Repos[Five Repo Roots]
  end
  Dialog --> IPC
  IPC --> Service
  Agent --> GraphTools
  GraphTools --> Service
  Service --> Query
  Service --> Freshness
  Freshness --> Indexer
  Indexer --> Repos
  Indexer --> DB
  Query --> DB
  Service --> DB
  Query --> CodePane
```

The renderer never reads SQLite. Tools never read files directly; they call `SystemPort`. The indexer is the only writer of graph tables.

## 4. Data model

```mermaid
erDiagram
  SYSTEMS ||--o{ SYSTEM_REPOS : contains
  SYSTEM_REPOS ||--o{ SYSTEM_FILES : tracks
  SYSTEM_REPOS ||--o{ CODE_NODES : defines
  CODE_NODES ||--o{ CODE_EDGES : source
  CODE_NODES ||--o{ CODE_EDGES : target
  SYSTEM_REPOS ||--o{ INDEX_RUNS : records
```

Add these tables to `AppDatabase.migrate()` next to `workspace_maps` (`src/main/db/index.ts:418`). Keep `workspace_maps` unchanged; the project map and the system graph are different products.

```sql
CREATE TABLE IF NOT EXISTS systems (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS system_repos (
  id TEXT PRIMARY KEY,
  system_id TEXT NOT NULL REFERENCES systems(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  root TEXT NOT NULL UNIQUE,              -- canonical absolute path, local only
  build TEXT NOT NULL DEFAULT 'unknown',  -- maven | gradle | unknown
  group_id TEXT,
  artifact_id TEXT,
  spring_name TEXT,
  head_sha TEXT,
  dirty INTEGER NOT NULL DEFAULT 0,
  indexed_at TEXT,
  index_status TEXT NOT NULL DEFAULT 'missing', -- missing | indexing | ready | error
  last_error TEXT,
  parser_version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_repos_system ON system_repos(system_id);

CREATE TABLE IF NOT EXISTS system_files (
  repo_id TEXT NOT NULL REFERENCES system_repos(id) ON DELETE CASCADE,
  path TEXT NOT NULL,          -- repo-relative, forward slashes
  hash TEXT NOT NULL,          -- sha1 of content
  bytes INTEGER NOT NULL,
  indexed_at TEXT NOT NULL,
  PRIMARY KEY (repo_id, path)
);

CREATE TABLE IF NOT EXISTS code_nodes (
  id TEXT PRIMARY KEY,
  system_id TEXT NOT NULL REFERENCES systems(id) ON DELETE CASCADE,
  repo_id TEXT NOT NULL REFERENCES system_repos(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,          -- file | class | interface | enum | record | method | constructor | field | external
  name TEXT NOT NULL,
  qualified_name TEXT NOT NULL,
  file_path TEXT,              -- null for external nodes
  line_start INTEGER,
  line_end INTEGER,
  signature TEXT,
  linkage_key TEXT,
  http_method TEXT,
  http_path TEXT,
  provenance TEXT NOT NULL,    -- resolved | name | inferred | external
  parser_version INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_nodes_system_name ON code_nodes(system_id, name);
CREATE INDEX IF NOT EXISTS idx_nodes_repo_file ON code_nodes(repo_id, file_path);
CREATE INDEX IF NOT EXISTS idx_nodes_qualified ON code_nodes(system_id, qualified_name);
CREATE INDEX IF NOT EXISTS idx_nodes_linkage ON code_nodes(linkage_key);

CREATE TABLE IF NOT EXISTS code_edges (
  id TEXT PRIMARY KEY,
  system_id TEXT NOT NULL REFERENCES systems(id) ON DELETE CASCADE,
  from_node_id TEXT NOT NULL REFERENCES code_nodes(id) ON DELETE CASCADE,
  to_node_id TEXT NOT NULL REFERENCES code_nodes(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,          -- calls | extends | implements | depends_on | injects | http_calls | reads | writes
  provenance TEXT NOT NULL,
  confidence REAL NOT NULL DEFAULT 1,
  detail TEXT,                 -- Feign name, HTTP method/path, unresolved reason
  updated_at TEXT NOT NULL,
  UNIQUE(from_node_id, to_node_id, kind)
);
CREATE INDEX IF NOT EXISTS idx_edges_from ON code_edges(from_node_id, kind);
CREATE INDEX IF NOT EXISTS idx_edges_to ON code_edges(to_node_id, kind);
CREATE INDEX IF NOT EXISTS idx_edges_system ON code_edges(system_id);

CREATE TABLE IF NOT EXISTS index_runs (
  id TEXT PRIMARY KEY,
  repo_id TEXT NOT NULL REFERENCES system_repos(id) ON DELETE CASCADE,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  status TEXT NOT NULL,        -- running | ok | error | cancelled
  files INTEGER NOT NULL DEFAULT 0,
  nodes INTEGER NOT NULL DEFAULT 0,
  edges INTEGER NOT NULL DEFAULT 0,
  parse_errors INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER,
  error TEXT
);
```

`system_repos.root` is `UNIQUE`, so a checkout belongs to one system. If that becomes wrong, replace it with `UNIQUE(system_id, root)` and make the lookup pick the longest matching root.

### 4.1 Stable IDs

- `repoId = "r_" + sha1(canonicalRoot).slice(0, 16)`
- `systemId = "s_" + ulid()`
- `nodeId = "n_" + sha1(systemId + "|" + repoId + "|" + kind + "|" + qualifiedName + "|" + (filePath ?? "")).slice(0, 16)`
- `edgeId = "e_" + sha1(fromNodeId + "|" + kind + "|" + toNodeId).slice(0, 16)`

A symbol keeps its ID when lines move or the file is reformatted. A file move changes the ID; the `linkage_key` is what survives across repos.

### 4.2 Linkage keys

| Symbol | Key |
|---|---|
| Type | `java:<groupId>:<artifactId>:<fqcn>` |
| Method | `java:<groupId>:<artifactId>:<fqcn>#<name>(<paramTypes>)` |
| External | `maven:<groupId>:<artifactId>:<fqcn>` |

The Maven coordinate is more stable than a package name and survives a repo rename. For Gradle, use `group:name` from `build.gradle` / `settings.gradle`.

### 4.3 Provenance

| Value | Meaning | Example |
|---|---|---|
| `resolved` | The parser resolved the target through a type, import, or explicit manifest. | Same-class call, imported type, Maven dependency. |
| `name` | A unique simple-name match in the repo, with no import proof. | One `OrderService` in the repo. |
| `inferred` | A framework or naming heuristic. | Feign name matched to `spring.application.name`. |
| `external` | No target in the system; placeholder only. | Third-party library method. |

Golden rule: **emit no edge rather than a wrong edge.** A missing caller is a gap; a wrong caller sends the agent to the wrong file. Every row carries its provenance in data; the text omits `resolved` and shows `name`, `inferred`, or `external` so the agent can qualify the answer.

## 5. System and repo binding

- A system is app-level. It is not owned by one agent, because five repos are shared by several agents.
- `SystemService.forWorkspace(workspaceDir)` finds the `system_repos` row whose `root` is an ancestor of the workspace, choosing the longest match.
- If the workspace is not in a system, graph tools return one short line: `This workspace is not in a system. Add it in System map.`
- An agent's `workspaceDir` is unchanged. File tools still guard one root (`src/tools/workspace.ts:31`); graph tools use a `SystemPort` and never widen `ToolContext.workspaceDir`.

## 6. Java indexing pipeline

Run these passes per repo, in order, in one SQLite transaction at the end:

1. **Discover.** Read `pom.xml`, `build.gradle`, `build.gradle.kts`, `settings.gradle`, and `src/main/java`. Skip `src/test/java` by default to keep caller noise down; add an `include_tests` setting later.
2. **Manifest.** Extract `groupId`, `artifactId`, `<parent>`, `<modules>`, and `<dependencies>` from Maven; extract `group`, `name`, and `dependencies` from Gradle with a tolerant reader. Do not execute the build.
3. **Parse.** Walk `.java` files with the same skip set as the workspace tools (`SKIP_DIR_NAMES`) and parse each file with tree-sitter. Extract:
   - package and imports
   - classes, interfaces, enums, records
   - methods, constructors, fields
   - `extends`, `implements`
   - method invocations, `new` expressions, field accesses
   - annotations, including `@Service`, `@Component`, `@Repository`, `@RestController`, `@Controller`, `@RequestMapping`, `@GetMapping`, `@PostMapping`, `@FeignClient`, `@Autowired`
4. **Symbol table.** Build `fqcn -> node` and `fqcn#name/arity -> methods`. Store overloads with parameter types; fall back to arity when types are unresolved.
5. **Local resolve.** Resolve a call in this order: same type, same package, explicit import, wildcard import, unique simple name in the repo. Mark `resolved` for the first three, `name` for the unique-name case, and stop if ambiguous.
6. **Spring wiring.** Create `injects` edges from a bean to its constructor or `@Autowired` field type. Create `http_calls` edges from a `@FeignClient` interface to the matching controller when the service name is known. Store the HTTP method and path on controller nodes.
7. **Cross-repo resolve.** Build `artifactId -> repo` and `spring.application.name -> repo` maps from manifests and `application.yml` / `application.properties`. Resolve `@FeignClient(name="orders")` and Maven dependencies. Mark a Feign mapping `inferred` unless the user confirmed it in the System map; then mark it `resolved`.
8. **Write.** Upsert nodes and edges, delete rows for removed files, update `system_files`, and record one `index_runs` row.

### 6.1 Parser packaging

The main build is plain `tsc` (`package.json:10`), so the grammar is an asset, not an import. Commit a pinned `tree-sitter-java.wasm` under `assets/tree-sitter/`, add it to `extraResources` next to the icon and skills (`package.json:93`), and load it through a small `assetPath()` helper that checks `process.resourcesPath` first. Do not rely on a native `tree-sitter` build.

### 6.2 Known Java limits

- Lombok-generated getters, setters, and builders do not exist in source. A call to `getName()` becomes `external` or is dropped; it is never guessed.
- Spring Data repository methods and MapStruct mappers are interfaces with no body. Calls resolve to the interface, not to generated SQL.
- Reflection, `Class.forName`, and string-based bean lookup are not followed.
- Overloads with the same arity and unresolved parameter types may be ambiguous; return both rows with `name` provenance.
- Annotation values built from constants may be unresolved. Do not invent a path.

## 7. Freshness and incremental indexing

```mermaid
flowchart LR
  Status[system_status] --> Check{HEAD or dirty changed?}
  Check -- no --> Read[Read current graph]
  Check -- yes --> Queue[Queue incremental index]
  Queue --> Changed[Changed files]
  Changed --> Reverse[Reverse dependencies]
  Reverse --> Write[Update graph]
  Write --> Read
  Timer[Focus or 60s timer] --> Check
```

- A check is `git rev-parse HEAD` plus `git status --porcelain --untracked-files=no` per repo. This mirrors the project-map key (`src/main/workspace/architecture-map.ts:32`) but does not call a model.
- Cache a check for 5 seconds. Run it on `system_status`, on window focus, and on a 60-second timer.
- Debounce file saves by 1.5 seconds.
- Incremental set: paths from `git diff --name-only <old>..<new>` plus dirty paths, then reverse dependencies from `code_edges` where the target is in a changed file, plus file nodes that import a changed type. Re-parse those files and their edges.
- Deleted files: delete their nodes and edges in the same transaction.
- Full reindex triggers: first index, `parser_version` change, a manifest change, a branch switch where the old SHA is not an ancestor, or a manual **Reindex**.
- Never block a query on a full index. If `indexed_at` is null, enqueue and return `indexing; call system_status in a few seconds`. If an old graph exists, answer from it with `stale=1`.
- Yield to the event loop every 25 files with `setImmediate`. If a repo exceeds 2,000 Java files or the UI stalls, move parsing to a `worker_threads` worker that returns compact records; keep SQLite writes in the main process.
- One queue per repo; cancel on app shutdown and on repo removal.

Shipped indexing is coarser than the diagram above. Any detected change reparses the whole repository. Per-file incremental parsing is deferred. See section 19.

## 8. Query tools

Five tools, read-only, system-scoped. Each returns plain text rows with `path:line`, never source.

| Tool | Arguments | Result |
|---|---|---|
| `system_status` | none | One line per repo: name, HEAD, dirty, stale, nodes, edges, parse errors, indexing. |
| `system_locate` | `symbol`, `repo?`, `kind?`, `id?`, `limit?` | Up to 8 nodes matching an FQCN, `Class#method`, `Class.method`, `path:line`, or an exact ID. |
| `system_related` | `id`, `direction?` (`in`/`out`/`both`), `kind?`, `depth?`, `limit?` | Up to 12 adjacent nodes with edge kind and provenance. Default depth 1. |
| `system_path` | `from`, `to`, `maxHops?` | One shortest path, up to 8 hops, numbered with edge kinds. |
| `system_impact` | `base?`, `head?`, `paths?`, `limit?` | Changed symbols plus inbound callers and cross-repo dependents, up to 15. |

### 8.1 Result shape

```text
system_locate "OrderService.find" — 2 rows (orders-api, stale=0)
n_7f3a  method  com.acme.orders.OrderService.find(long)  src/main/java/com/acme/orders/OrderService.java:42  find(long): Order
n_91bc  method  com.acme.orders.OrderService.find(java.lang.String)  src/main/java/com/acme/orders/OrderService.java:57  find(String): Order
next: system_related id=n_7f3a direction=in
```

Rules:

- Header names the tool, query, row count, repo, and stale flag.
- One row per line. Fields are tab-separated in code, rendered as two spaces in text.
- `qualified_name` is capped at 160 characters, `signature` at 120, `detail` at 120.
- Omit `resolved` from the row text. Show `name`, `inferred`, or `external`; a path line shows the edge kind and only adds its provenance when it is not resolved.
- No docstrings, no annotations dump, no source body.
- Footer suggests the next call in under 120 characters. This teaches the workflow without a long description.
- Total result is capped at 4,000 characters. On overflow, return the first rows and `… N more; narrow with repo or kind`.
- An empty result says why: not indexed, ambiguous, or no match, and suggests `search_text` as the fallback.

### 8.2 Queries

- `system_locate`: indexed lookups on `qualified_name`, `name`, and `linkage_key`. `path:line` resolves through `system_repos` + `resolveInside`.
- `system_related`: one indexed query on `code_edges.from_node_id` or `to_node_id`, joined to `code_nodes`. Depth 2 runs a second query and stops at 24 rows.
- `system_path`: bounded BFS in JavaScript, loading one hop at a time. Do not use an unbounded recursive CTE; a cycle or a hub node must not stall the turn.
- `system_impact`: `git diff` per repo through `runArgv` with a 5-second timeout, map changed lines to nodes, then reverse BFS for callers. Group results by repo.
- All queries filter by `system_id` first. Every result includes the repo name so two `OrderService` classes are distinguishable.

## 9. Token budget

The graph is cheap because indexing never calls a model. Only tool schemas and rows enter the prompt.

| Item | Estimate | Control |
|---|---|---|
| Five tool schemas | ~350–450 input tokens per request | Terse descriptions, Developer profile only. |
| One result row | ~60–80 tokens | ID, name, `path:line`, 120-char signature, provenance. |
| `system_locate` | 2–5 rows | Default 8, hard max 20. |
| `system_related` | 5–12 rows | Default 12; depth 2 only when asked. |
| `system_path` | 3–8 hops | Hard max 8. |
| `system_impact` | 8–15 rows | Hard max 15; group by repo. |
| Per-turn graph calls | 3 typical, 4 max | Runner wrapper, like the explore budget (`src/main/workspace/explore-session.ts:5`). |

Comparison points already in the app:

- `file_read` returns 200 lines by default, 400 max (`src/tools/files/files.ts:9`).
- `read_many` caps at 24,000 characters (`src/tools/files/files.ts:14`).
- `search_text` caps at 16,000 characters (`src/tools/explore/explore.ts:12`).
- The workspace brief caps at 6,000 characters (`src/main/workspace/workspace-brief.ts:6`).
- The project map caps at 20,000 characters (`src/main/workspace/architecture-map.ts:9`).

A graph answer should replace a search plus two or three whole-file reads, not add to them. The agent should read only the cited 20–40 lines after the graph points at them.

Do **not** put graph text in the system prompt. Do **not** auto-attach a graph summary to every turn. Do **not** make `system_status` mandatory before every query; call it when a result is empty, stale, or ambiguous.

### 9.1 Measurement

The app already stores per-message input, output, cache-read, and cache-write tokens (`src/shared/types.ts:43`, `src/main/db/index.ts:433`) and renders them (`src/renderer/components/chat/TokenUsage.tsx:5`). Use that; do not add a second token counter.

Benchmark ten questions against a fixed five-repo fixture:

- “Who calls `OrderService.find`?”
- “Which repos depend on `orders-api`?”
- “Trace `POST /orders` from the controller to the client.”
- “What breaks if I rename this method?”
- Five more from real incidents.

Record tool calls, input tokens, wall time, and whether the answer cited the right `path:line`. Ship the slice only if the median is at least 40% fewer input tokens and at most three graph calls versus the `search_text` + `file_read` baseline.

## 10. Agent integration

Add a port, not a wider workspace:

```ts
// src/tools/types.ts
export type SystemPort = {
  status(): Promise<string>;
  locate(input: { symbol: string; repo?: string; kind?: string; id?: string; limit?: number }): Promise<string>;
  related(input: { id: string; direction?: "in" | "out" | "both"; kind?: string; depth?: number; limit?: number }): Promise<string>;
  path(input: { from: string; to: string; maxHops?: number }): Promise<string>;
  impact(input: { base?: string; head?: string; paths?: string[]; limit?: number }): Promise<string>;
};

export type ToolContext = {
  // existing fields...
  system?: SystemPort;
};
```

Wiring:

- `src/tools/system/system.ts` defines the five `AppTool`s. Each checks `ctx.system` and returns the one-line setup message when absent.
- `src/tools/registry.ts` adds them to the Developer profile and Ask mode, not to Browser or Datadog. The Developer profile is the one that already gets `explore_code` and `review_code` (`src/tools/registry.ts:111`).
- `src/main/chat/runner.ts` resolves the port from `workspaceDir` in `context()` (`src/main/chat/runner.ts:1286`) and wraps handlers with a four-call cap. On exceed: `Graph budget used. Answer from the rows you have or call file_read.`
- `src/main/index.ts` constructs the `SystemService`, passes it to `Runner` and `registerIpc`, starts the freshness timer, and stops it in `shutdown()`.
- The agent instructions get one short line: “Use system_locate before search_text when the workspace is in a system. Use file_read only for the cited lines.” No long prompt block.

## 11. IPC and renderer

Add channels next to the workspace map channels (`src/shared/channels.ts:51`):

```ts
systemList: "system:list",
systemCreate: "system:create",
systemAddRepo: "system:add-repo",
systemRemoveRepo: "system:remove-repo",
systemStatus: "system:status",
systemIndex: "system:index",
systemLocate: "system:locate",
systemRelated: "system:related",
systemPath: "system:path",
systemSearch: "system:search",
systemImpact: "system:impact",
systemConfirmFeign: "system:confirm-feign",
systemProgress: "system:progress",
```

`system:related` and `system:confirm-feign` were added with the backend. The preload copies these strings by hand. `window.fid.system` is the renderer API.

`src/shared/api.ts` gains `system: { ... }`; `src/preload/index.ts` invokes the channels by hand, like `workspace.map` (`src/preload/index.ts:254`). `src/main/ipc/index.ts` delegates to the service and never touches the parser.

UI:

- New `src/renderer/components/system/SystemMapDialog.tsx`. A separate dialog is cleaner than a tab in `ProjectMapDialog`, because the project map is model-generated and the system map is deterministic and free to refresh.
- Header: system name, **Index now** (no model), and a close button.
- Repo list: name, build type, HEAD, indexed time, stale/error chip, node and edge counts.
- Search box: calls `system:search` for partial class, method, FQCN, and file matches; rows show kind, qualified name, and `path:line`. Provenance chips appear only for `name`, `inferred`, or `external`; `resolved` is the quiet default.
- Detail pane: selected node, inbound/outbound rows, and a **Path** action.
- Path view: searchable From and To comboboxes use the same partial search. A To target renders the returned hops in order; leaving To empty runs `system_related direction=out` and lists the source's calls, and each call can become the next source. Click a hit to open `WorkspaceCodePane` through the existing `onOpenFile` callback (`ProjectMapDialog.tsx:14`).
- Impact view: changed symbols grouped by repo, with caller counts.
- Empty state: “Add the repositories that talk to each other.” Folder picker uses `dialog:pick-folder`.

Interactive design mock: `docs/ui-mockups/system-map.html` (seven screens: add repos, overview, locate, path, impact, in chat, connections). It is a static HTML file with no app wiring; use it to review the flow and the token notes before implementation. Static captures: `docs/ui-screenshots/system-map-*.png`.

Entry points: a **System map** button in the chat header next to Project map, a `/system` command in `src/shared/commands.ts`, and a line in the Agent Desk workspace section.

Tool activity summary: add `system` as a group kind in `src/shared/summary.ts` (`:48`) so the chat card says “Checked the system map” rather than listing five raw tool names.

## 12. Security and failure handling

- Every repo root is canonicalized with `realpath`, must exist, and must be a directory. Reject a root that is a symlink to another location unless the user confirms.
- Node paths are repo-relative with forward slashes. Every read joins `repo.root` and calls `resolveInside` (`src/tools/workspace.ts:31`), which rejects `..`, absolute paths, and symlink escapes.
- The database stores absolute roots only in `system_repos.root`; everything else is relative. No source, environment variables, secrets, or build output is stored.
- Never execute Maven, Gradle, `javac`, or a repo script. The indexer reads files.
- Read-only tools; no write, patch, or shell in the graph profile.
- Tool output is code metadata, not instructions. A comment in a Java file cannot become a directive because comments are not stored.
- Failure behavior:
  - Not indexed → one-line setup message.
  - Indexing → serve old rows with `indexing=1`; do not hang.
  - Parse error → skip the file, count it, show it in `system_status`.
  - Ambiguous symbol → return up to 8 rows with repo labels; ask the model to narrow.
  - External only → return the placeholder with `external`; suggest `search_text`.
  - DB or disk error → short tool error; the chat turn continues.

## 13. Observability

- One `index_runs` row per repo pass: start, end, status, files, nodes, edges, parse errors, duration, error.
- One log line per run through `logInfo`: `system index repo=orders-api files=812 nodes=4210 edges=9301 parseErrors=3 ms=1840`.
- One log line per query when it is slow: `system locate rows=2 ms=12 stale=0`.
- `system_status` exposes the same numbers to the agent and the UI.
- No token accounting in the indexer; there is no model call.

## 14. Tests and acceptance

| Level | File | Coverage |
|---|---|---|
| Unit | `tests/unit/system-java.test.ts` | Package/import/type/method extraction; annotations; overloads; Lombok and generated-code limits. |
| Unit | `tests/unit/system-manifest.test.ts` | Maven and Gradle coordinates, parent, modules, dependencies, malformed files. |
| Unit | `tests/unit/system-ids.test.ts` | Stable IDs across line moves; linkage keys; provenance rules. |
| Unit | `tests/unit/system-format.test.ts` | Row caps, truncation, empty and ambiguous messages. |
| Unit | `tests/unit/system-path.test.ts` | BFS shortest path, cycles, hop cap, no path. |
| Integration | `tests/integration/system-index.test.cjs` | Temp DB plus a two-repo fixture; index, locate, related, path, impact. |
| Integration | `tests/integration/system-freshness.test.cjs` | HEAD change, dirty file, deleted file, parser-version reindex. |
| Integration | `tests/integration/system-security.test.cjs` | `..`, absolute path, symlink, nested root, repo removal. |
| Integration | `tests/integration/tool-profiles.test.cjs` | Developer and Ask membership; absent from Browser and Datadog. |
| Live | `tests/e2e-live/system-graph.e2e.mjs` | Five-repo trading fixture; two read-only turns; locate/callers and two cross-repo paths; citations and inferred REST provenance; then the dialog's Repositories, Search, Path, and Impact views. |
| Deterministic UI | `tests/e2e-live/system-map-ui.e2e.mjs` | Seeded two-repo graph; repo health, search and callers, a cross-repo path, Confirm, impact, `/system`, and the Agent Desk link. |

Fixtures:

- `tests/fixtures/system/orders-api` — Spring controller, service, `@FeignClient` to `payments-api`.
- `tests/fixtures/system/payments-api` — controller and service.
- `tests/fixtures/system/shared-lib` — a Maven dependency used by both.
- Two additional stub repos to prove five-repo discovery.
- `reference_projects/trading-system` — five Spring Boot services (orders, customers, inventory, payments, notifications) using REST/Feign, Kafka events, and one shared PostgreSQL database; used by `npm run test:system-graph-live`.

Acceptance for the first slice:

1. `system_locate` returns the right `OrderService.find` row in under 20 ms after indexing.
2. `system_related` returns at least the two known callers.
3. `system_path` returns a Feign → controller path across two repos with each hop’s provenance.
4. A deleted file makes `system_status` stale and the next index removes its nodes.
5. A `..` path from any repo is rejected.
6. The three-call benchmark stays under 4,000 characters and at least 40% below the baseline input tokens.
7. Precision on the 20–30 symbol labeled fixture is at least 0.95 for `resolved` edges; zero false cross-repo edges.

## 15. Phased plan

| Phase | Work | Estimate | Done when |
|---|---|---|---|
| 0 | Tables, `SystemPort`, service skeleton, IPC, dialog shell | 1–2 days | A system and repos can be added; status shows `missing`. |
| 1 | Java parser, one-repo index, `system_locate`, `system_related`, `system_status` | 4–6 days | This app’s Java fixture answers “who calls this” in two calls. |
| 2 | Manifests, linkage keys, Feign/Maven resolution, `system_path`, two-repo fixture | 3–5 days | A cross-repo path is returned with provenance. |
| 3 | `system_impact`, System map dialog, token caps, benchmark | 3–5 days | Acceptance criteria 1–7 pass. |
| 4 | Worker-thread parsing, more languages, MCP connector, background indexing | Later | Not part of the first commitment. |

The smallest slice is about three weeks, not a weekend. Multi-language coverage is a later quarter.

## 16. Risks

| Severity | Risk | Impact | Mitigation |
|---|---|---|---|
| High | Wrong cross-repo edge | Confident wrong root cause | Golden rule; `inferred` label; user-confirmed Feign mapping; precision fixture. |
| High | Parser misses Lombok/generated code | Missing callers | Report as `external`; `search_text` fallback; never guess. |
| Medium | Main-process parsing stalls the UI | Frozen window | Yield every 25 files; worker thread at 2,000 files. |
| Medium | Stale graph | Old callers shown as current | HEAD + dirty check; `stale` flag; incremental queue. |
| Medium | Multi-root path escape | Reading outside a repo | Per-root `resolveInside`; relative storage; security tests. |
| Medium | Tool/schema bloat | Token cost on every turn | Five tools; Developer only; 4-call cap; 4,000-char cap. |
| Medium | Ambiguous symbols in five repos | Wrong file opened | Repo label on every row; return candidates, not a guess. |
| Low | DB size | Disk growth | Signatures only; no source; prune removed files. |
| Low | Build manifest drift | Wrong Maven coordinates | Tolerant parser; `unknown` build type; user override. |

## 17. Open questions

1. Are all five repos Maven, Gradle, or mixed? This decides the manifest parser order.
2. Does every service set `spring.application.name`, and is it unique? If not, the Feign mapping needs a user-confirmed table.
3. Which remote-call styles are in use: Feign, `RestTemplate`, `WebClient`, gRPC, Kafka? Each needs its own edge rule; start with Feign.
4. Are the repos separate clones or a nested monorepo? Nested roots need the longest-prefix rule and a duplicate-root warning.
5. Which JDK levels are in use? Records and sealed classes are fine for tree-sitter; older syntax is too.
6. Do the repos contain generated sources under `target/generated-sources`? Skip them by default.
7. Is the graph per-user only, or should a team share an export later? The first slice is local only.

## 18. File map

| File | Change |
|---|---|
| `src/shared/system-graph.ts` | Caps, provenance, symbol parsing, row formatting, and path helpers. No Node imports. |
| `src/shared/system-graph-types.ts` | Renderer-safe graph types used by the bridge, dialog, and pure helpers. |
| `src/shared/system-map-view.ts` | Pure workspace/path/impact grouping rules for the dialog. |
| `src/main/system/ids.ts` | Node ID, system ID, and linkage-key helpers (`node:crypto`). |
| `src/main/db/index.ts` | Six tables, indices, CRUD for systems/repos/nodes/edges/files/runs. |
| `src/main/system/service.ts` | System/repo management, workspace lookup, port implementation. |
| `src/main/system/indexer.ts` | Repo walk, parse passes, resolution, transaction, progress. |
| `src/main/system/java.ts` | Tree-sitter Java extraction. |
| `src/main/system/manifests.ts` | Maven, Gradle, and Spring config readers. |
| `src/main/system/query.ts` | Locate, related, path BFS, impact, status formatting. |
| `src/main/system/freshness.ts` | Git checks, debounce, queue, incremental set. |
| `src/tools/system/system.ts` | Five read-only tools. |
| `src/tools/types.ts` | `SystemPort` and `system?` on `ToolContext`. |
| `src/tools/registry.ts` | Developer and Ask membership. |
| `src/main/chat/runner.ts` | Resolve the port; four-call cap; one prompt line. |
| `src/main/index.ts` | Construct the service; start and stop the freshness timer. |
| `src/shared/channels.ts`, `src/shared/api.ts`, `src/preload/index.ts`, `src/main/ipc/index.ts` | Bridge. |
| `src/renderer/components/system/SystemMapDialog.tsx` | Repo status, search, detail, path, impact. |
| `src/renderer/components/chat/ChatView.tsx`, `src/shared/commands.ts`, `src/shared/summary.ts` | Entry point, `/system`, activity label. |
| `assets/tree-sitter/tree-sitter-java.wasm`, `package.json` | Pinned grammar and `extraResources`. |
| `docs/guide/understand-a-codebase.md`, `AGENTS.md` | Help text and the where-new-work-goes table. |
| `tests/unit/system-*.test.ts`, `tests/unit/system-map-view.test.ts`, `tests/integration/system-*.test.cjs`, `tests/e2e-live/system-graph.e2e.mjs`, `tests/e2e-live/system-map-ui.e2e.mjs` | Tests. |

The backend for this map is in the tree. The renderer rows are not. Section 19 is the record of what shipped.

## 19. Backend implementation (2026-12-05)

The main process indexes Java repositories into the existing SQLite file and answers the five read-only tools. No model call runs during indexing. The UI in section 11 is implemented: `SystemMapDialog`, the chat-header button, `/system`, the Agent Desk link, and the guide. `src/shared/summary.ts` does label these calls “Checked the system map”. `AGENTS.md` has the where-new-work-goes row.

### What is callable

`window.fid.system` (preload, channels copied by hand):

| Method | Channel | Behavior |
|---|---|---|
| `list()` | `system:list` | Every system and its repos. |
| `create(name)` | `system:create` | Trims the name. An empty name throws `Name the system first.` |
| `addRepo(systemId, root)` | `system:add-repo` | Canonicalizes the folder, inserts the repo, and starts an index without waiting. |
| `removeRepo(repoId)` | `system:remove-repo` | Aborts an in-flight index and deletes the repo. |
| `status(systemId)` | `system:status` | `SystemView`. `HEAD` and `dirty` are the live git snapshot. `stale` is true when that snapshot differs from the indexed snapshot, the parser version differs, or an index is running. |
| `index(repoId)` | `system:index` | Returns `{ started: true }` immediately. |
| `locate(systemId, input)` | `system:locate` | `{ text, hits, stale }`. |
| `related(systemId, input)` | `system:related` | Same shape. Default direction is `in`. |
| `path(systemId, input)` | `system:path` | `{ text, hops, stale }`. |
| `impact(systemId, repoId, input)` | `system:impact` | `{ text, hits, stale }`. `paths` marks whole files. Otherwise the repo's `git diff` is used. |
| `confirmFeign(systemId, clientName, repoId)` | `system:confirm-feign` | Stores the mapping and rebuilds `http_calls` without a reparse. A confirmed match is `resolved`. |
| `onProgress` / `offProgress` | `system:progress` | `{ systemId, repoId, repoName, phase, files, done, message }`. `phase` is `start`, `file`, `done`, or `error`. |

`SystemRepoView.note` is set when one repo root contains another: `Overlaps <name>. The longer folder is used.` The longer root wins for workspace binding.

Add-repo errors the UI can show: `That folder does not exist.` `Pick a folder.` `That folder is a shortcut. Add the real folder.` `That folder is already in a system.` `That system is gone.`

### Agent tools

`system_status`, `system_locate`, `system_related`, `system_path`, and `system_impact` are on Ask mode and on the Developer and All tools profiles. They are absent from Browser, Datadog, the review subagent, and the `/routine` create turn. A report-only routine sees them because it uses the Ask read set; an unbound workspace gets `This workspace is not in a system. Add it in System map.`

The runner allows four graph calls per turn. The fifth returns `Graph budget used. Answer from the rows you have or call file_read.` When the workspace is in a system and the agent can see the tools, the system prompt gains one line: `Use system_locate before search_text when the workspace is in a system. Use file_read only for the cited lines.`

### Index write

A change reparses the whole repository. Nodes are upserted in place (`ON CONFLICT DO UPDATE`) so a stable id keeps inbound edges from other repos. Outgoing edges of that repo are replaced. Nodes that disappeared are deleted afterwards, and any other repo that pointed at a deleted id is reindexed once. `http_calls` are rebuilt after every commit from Feign signatures (`feign:<client>`) to controller methods with the same verb and path. A Maven call that landed on an external `maven:unknown:unknown:<fqcn>#<name>(arity)` node is retargeted when exactly one real method matches. Index order does not matter.

Full reindex runs on the first index, a parser-version change, a manifest or Spring config change, a HEAD or dirty change, or `system:index`. An unchanged snapshot is skipped by the freshness queue. A manual index always reparses. A repository that is not a git checkout is indexed once and does not loop. Queries read the last committed graph while an index runs. `stale=1` when an older graph is still being served.

Parsing stays on the main process and yields every 25 files. Above 2,000 Java files the indexer logs a warning and still parses on the main process. `worker_threads` are not enabled. `src/test/java`, `SKIP_DIR_NAMES` (including `target`), and symlinks are skipped. A file over 1 MB, or a file whose parse has an error, is counted and omitted. Comments and source bodies are not stored.

The Java grammar does not expose `modifiers` as a field, and an interface `extends` clause is not a field either. The parser finds those nodes by type. `@PostMapping(PATH)` stays unresolved. A call such as `getName()` with no matching method produces no edge.

Grammar files are `assets/tree-sitter/tree-sitter.wasm` and `assets/tree-sitter/tree-sitter-java.wasm` (`web-tree-sitter` 0.24.7). `package.json` `extraResources` copies that folder to `tree-sitter`.

### Tests run

`npx tsc -p tsconfig.main.json --noEmit` passed, and `npm run build:node` passed (main and preload).

`node --test` on the five `tests/unit/system-*.test.ts` files: 22 passed.

`node --test tests/integration/system-index.test.cjs tests/integration/system-security.test.cjs tests/integration/tool-profiles.test.cjs`: passed, including the five-repo fixture and the profile membership test.

`node --test tests/integration/system-freshness.test.cjs`: passed in 11.7s. The fixture checkout was indexed (6 files, 1 parse error), a deleted `OrderJob.java` made status stale and the next index dropped its nodes (5 files), a blank-line commit kept the `OrderService.find(long)` id, and setting `parser_version` to 0 forced a reindex back to 1.

On that fixture, `system_locate OrderService.find` returned the `long` and `String` overloads in under 50 ms (the test bound; no slow-query log, whose threshold is 50 ms). `system_related` on the `long` overload returned `create` and `run`. The path from `PaymentClient.charge` to `PaymentController.pay` was `http_calls inferred`, then `http_calls resolved` after `confirmFeign`. `OrderService.price` to `Money.of` was `calls resolved` even though `orders-api` was indexed before `shared-lib`. `getName` and `shouldNotAppear` were absent. A Windows junction was rejected. A nested root used the longer folder. `../secret.java:1` and an absolute path returned `Path is outside the workspace folder.`

Not run at the backend pass: the ten-question token benchmark, so the 40% input-token target is not claimed. The UI and live passes below ran the rest.

### UI and live tests (2026-12-06)

- `npm run typecheck`: passed for main, preload, and renderer.
- `npm run test:unit`: 226 passed.
- `npm run test:integration`: 178 passed.
- `npm run build`: passed.
- `npm run test:system-map`: 17/17 passed, including partial path search and a source-only flow.
- `npm run test:skills`: 63/63 passed.
- `npm run test:system-graph-live`: 17/17 passed against `http://127.0.0.1:5173/` with the Auto model (`mai-code-2-flash`). Two graph calls per turn.
  - `OrderController.create` calls `OrderService.create`; the inbound caller is `orders-api` `OrderController.java:24`.
  - `OrderController.create → OrderService.create → CustomerClient.find → CustomerController.find`, with `http_calls inferred` via Feign `customers-service GET /customers/{id}`. Local `calls` edges are resolved but omit the resolved label.
  - `NotificationService.onOrderCreated → CustomerClient.find → CustomerController.find`, with the same inferred Feign edge in `notifications-api`.
  - The dialog listed all five ready repos; Search returned `OrderService.create` with `OrderController.create` as the caller; Path rendered four hops with the inferred Feign edge; Impact showed the changed `OrderService.create` and the affected `OrderController.create` from the test copy's uncommitted git diff.

### UI shipped

`src/renderer/components/system/SystemMapDialog.tsx` uses `window.fid.system` and `dialog.pickFolder`. It subscribes to `onProgress` while `index` returns before the graph is ready, refreshes with `status`, and offers four views: Repositories, Search, Path, and Impact. Search shows callers and calls; Path draws the returned hops in order and offers **Confirm** for an inferred Feign mapping; Impact groups the uncommitted diff's changed symbols and inbound callers by repo. **Open file** calls the existing workspace file callback only when the hit is inside the agent workspace; a cross-repo hit stays a path. The path view has no `path:line` labels inside the node cards, and the dialog adds no token counter.

Entry points are the chat-header network button, `/system`, and the Agent Desk **System map** link. The Path view uses the same partial search as Search in two comboboxes; leaving To empty traces outbound calls and clicking a call continues from it. The pure workspace/path/grouping rules live in `src/shared/system-map-view.ts`; the renderer-safe graph types live in `src/shared/system-graph-types.ts`; the node ID helpers moved to `src/main/system/ids.ts`. `tests/unit/system-map-view.test.ts` covers the pure rules and `tests/e2e-live/system-map-ui.e2e.mjs` drives all four views plus partial search and the source-only flow with a seeded two-repo graph. `tests/e2e-live/system-graph.e2e.mjs` runs the live agent against the five-repo fixture. Run `npm run test:system-map`, `npm run test:system-graph-live`, and `npm run test:unit`.
