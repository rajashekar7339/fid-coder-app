import type {
  DiffRanges,
  EdgeKind,
  GraphRow,
  NodeKind,
  PathStep,
  SymbolQuery,
  SystemRepoView,
} from "./system-graph-types";

export type {
  BuildKind,
  DiffRanges,
  EdgeKind,
  GraphRow,
  IndexStatus,
  NodeKind,
  PathStep,
  Provenance,
  RunStatus,
  SymbolQuery,
  SystemHit,
  SystemLocateResult,
  SystemPathResult,
  SystemProgress,
  SystemRepoView,
  SystemView,
} from "./system-graph-types";

/** Bump when extracted nodes or edges change meaning. A change forces a full reindex. */
export const PARSER_VERSION = 1;

export const GRAPH_CALL_LIMIT = 4;
export const RESULT_CHAR_CAP = 4_000;
export const LOCATE_DEFAULT = 8;
export const LOCATE_MAX = 20;
export const RELATED_DEFAULT = 12;
export const RELATED_HARD_MAX = 24;
export const PATH_MAX_HOPS = 8;
export const IMPACT_DEFAULT = 15;
export const IMPACT_MAX = 15;
export const NAME_CAP = 160;
export const SIGNATURE_CAP = 120;
export const DETAIL_CAP = 120;
export const SLOW_QUERY_MS = 50;
export const MAX_JAVA_FILES = 2_000;
export const YIELD_EVERY_FILES = 25;

export const NOT_IN_SYSTEM = "This workspace is not in a system. Add it in System map.";
export const GRAPH_BUDGET = "Graph budget used. Answer from the rows you have or call file_read.";
export const SYSTEM_HINT =
  "Use system_locate before search_text when the workspace is in a system. Use file_read only for the cited lines.";

export const NODE_KINDS = [
  "file",
  "class",
  "interface",
  "enum",
  "record",
  "method",
  "constructor",
  "field",
  "external",
] as const satisfies readonly NodeKind[];

export const EDGE_KINDS = [
  "calls",
  "extends",
  "implements",
  "depends_on",
  "injects",
  "http_calls",
  "reads",
  "writes",
] as const satisfies readonly EdgeKind[];

/** A turn may spend four graph calls. The fifth returns `GRAPH_BUDGET` and does not run. */
export function nextGraphCall(used: number): { allow: boolean; next: number } {
  if (used >= GRAPH_CALL_LIMIT) return { allow: false, next: used };
  return { allow: true, next: used + 1 };
}

export function clip(text: string, max: number): string {
  const clean = text.replace(/[\r\n\t]+/g, " ").trim();
  return clean.length <= max ? clean : `${clean.slice(0, max - 1)}…`;
}

export function parseSymbol(input: string): SymbolQuery {
  const text = input.trim();
  if (/^n_[0-9a-f]{16}$/i.test(text)) return { kind: "id", id: text.toLowerCase() };
  const pathLine = /^(.*):(\d+)$/.exec(text);
  if (pathLine && (pathLine[1].includes("/") || pathLine[1].includes("\\") || pathLine[1].endsWith(".java"))) {
    return { kind: "path", path: pathLine[1].replace(/\\/g, "/"), line: Number(pathLine[2]) };
  }
  const hashed = /^(.*)#([^(]+)\((.*)\)$/.exec(text);
  if (hashed) return { kind: "member", owner: hashed[1], name: hashed[2], params: hashed[3] };
  const hashedName = /^(.*)#([^(]+)$/.exec(text);
  if (hashedName) return { kind: "member", owner: hashedName[1], name: hashedName[2], params: null };
  const parts = text.split(".");
  const last = parts[parts.length - 1] ?? "";
  if (parts.length >= 2 && /^[a-z]/.test(last)) {
    return { kind: "member", owner: parts.slice(0, -1).join("."), name: last, params: null };
  }
  return { kind: "name", name: text };
}

export function isEdgeKind(value: string | null | undefined): value is EdgeKind {
  return EDGE_KINDS.includes(value as EdgeKind);
}

export function isNodeKind(value: string | null | undefined): value is NodeKind {
  return NODE_KINDS.includes(value as NodeKind);
}

export function formatNodeRow(row: GraphRow): string {
  const where = row.filePath && row.line ? `${row.filePath}:${row.line}` : "external";
  const parts = [
    row.id,
    row.repo,
    row.kind,
    clip(row.qualifiedName, NAME_CAP),
    where,
    clip(row.signature || row.kind, SIGNATURE_CAP),
  ];
  if (row.provenance && row.provenance !== "resolved") parts.push(row.provenance);
  if (row.edgeKind) parts.push(row.edgeKind);
  if (row.detail) parts.push(clip(row.detail, DETAIL_CAP));
  return parts.join("  ");
}

export function formatGraphResult(input: {
  tool: string;
  query: string;
  rows: string[];
  repos: string[];
  stale: boolean;
  omitted: number;
  next: string;
  empty?: string;
}): string {
  const shown = input.rows.length;
  const repoLabel =
    input.repos.length === 0 ? "" : input.repos.length <= 3 ? input.repos.join(", ") : `${input.repos.length} repos`;
  const where = [repoLabel, `stale=${input.stale ? 1 : 0}`].filter(Boolean).join(", ");
  const lines = [`${input.tool} ${JSON.stringify(input.query)} — ${shown} rows${where ? ` (${where})` : ""}`];
  if (shown === 0 && input.empty) lines.push(input.empty);
  lines.push(...input.rows);
  if (input.omitted > 0) lines.push(`… ${input.omitted} more; narrow with repo or kind`);
  if (input.next) lines.push(`next: ${input.next.slice(0, 120)}`);
  return capGraphText(lines);
}

function capGraphText(lines: string[]): string {
  const next = lines.find((line) => line.startsWith("next:"));
  const body = lines.filter((line) => !line.startsWith("next:"));
  const kept: string[] = [];
  let used = 0;
  let dropped = 0;
  const reserve = (next ? next.length + 1 : 0) + 60;
  for (let i = 0; i < body.length; i += 1) {
    const line = body[i];
    const room = RESULT_CHAR_CAP - reserve;
    if (i > 0 && used + line.length + 1 > room) {
      dropped += 1;
      continue;
    }
    kept.push(line);
    used += line.length + 1;
  }
  if (dropped > 0) kept.push(`… ${dropped} more; narrow with repo or kind`);
  if (next) kept.push(next);
  const text = kept.join("\n");
  return text.length <= RESULT_CHAR_CAP ? text : text.slice(0, RESULT_CHAR_CAP);
}

export function formatStatus(repos: SystemRepoView[]): string {
  if (repos.length === 0) return "This system has no repositories. Add one in System map.";
  return repos
    .map((repo) => {
      if (!repo.indexedAt && (repo.indexStatus === "indexing" || repo.indexStatus === "missing")) {
        return `${repo.name}  indexing; call system_status in a few seconds`;
      }
      const head = repo.headSha ? repo.headSha.slice(0, 12) : "none";
      return [
        repo.name,
        repo.build,
        `HEAD ${head}`,
        `dirty=${repo.dirty ? 1 : 0}`,
        `stale=${repo.stale ? 1 : 0}`,
        `nodes=${repo.nodes}`,
        `edges=${repo.edges}`,
        `parseErrors=${repo.parseErrors}`,
        `indexing=${repo.indexStatus === "indexing" ? 1 : 0}`,
        repo.lastError ? `error=${clip(repo.lastError, 80)}` : "",
      ]
        .filter(Boolean)
        .join("  ");
    })
    .join("\n");
}

/** Unified diff (`-U0`) into new-file line ranges. A deleted file is listed and has no ranges. */
export function parseUnifiedDiff(text: string): DiffRanges {
  const changed = new Map<string, [number, number][]>();
  const deleted: string[] = [];
  let oldPath: string | null = null;
  let newPath: string | null = null;
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("--- ")) {
      oldPath = stripDiffPath(line.slice(4).trim());
    } else if (line.startsWith("+++ ")) {
      newPath = stripDiffPath(line.slice(4).trim());
      if (newPath === null && oldPath) deleted.push(oldPath);
    } else if (line.startsWith("@@") && newPath) {
      const match = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (!match) continue;
      const start = Number(match[1]);
      const count = match[2] === undefined ? 1 : Number(match[2]);
      const hi = count === 0 ? start : start + count - 1;
      const list = changed.get(newPath) ?? [];
      list.push([start, hi]);
      changed.set(newPath, list);
    }
  }
  return { changed, deleted };
}

function stripDiffPath(value: string): string | null {
  if (value === "/dev/null") return null;
  const bare = value.startsWith("a/") || value.startsWith("b/") ? value.slice(2) : value;
  return bare.replace(/\\/g, "/");
}

/**
 * Bounded breadth-first search. A visited set stops cycles. The hop cap and the
 * frontier cap stop a hub node from walking the whole graph.
 */
export function shortestPath(
  start: string,
  goal: string,
  maxHops: number,
  neighbors: (id: string) => PathStep[],
): PathStep[] | null {
  if (!start || !goal) return null;
  if (start === goal) return [];
  const hops = Math.min(PATH_MAX_HOPS, Math.max(1, Math.floor(maxHops)));
  const seen = new Set<string>([start]);
  let frontier: { id: string; trail: PathStep[] }[] = [{ id: start, trail: [] }];
  for (let depth = 0; depth < hops; depth += 1) {
    const next: { id: string; trail: PathStep[] }[] = [];
    for (const item of frontier) {
      for (const edge of neighbors(item.id)) {
        if (seen.has(edge.toId)) continue;
        const trail = [...item.trail, edge];
        if (edge.toId === goal) return trail;
        seen.add(edge.toId);
        next.push({ id: edge.toId, trail });
        if (next.length > 400) return null;
      }
    }
    frontier = next;
    if (frontier.length === 0) return null;
  }
  return null;
}
