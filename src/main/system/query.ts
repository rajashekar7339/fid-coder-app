import {
  IMPACT_DEFAULT,
  IMPACT_MAX,
  LOCATE_DEFAULT,
  LOCATE_MAX,
  PATH_MAX_HOPS,
  RELATED_DEFAULT,
  RELATED_HARD_MAX,
  formatGraphResult,
  formatNodeRow,
  isEdgeKind,
  isNodeKind,
  parseSymbol,
  parseUnifiedDiff,
  shortestPath,
  type GraphRow,
  type SymbolQuery,
  type SystemHit,
} from "../../shared/system-graph";
import type { AppDatabase, StoredEdge, StoredLink, StoredNode } from "../db";
import { relativeInside, resolveInside } from "../../tools/workspace";
import { runArgv } from "../../tools/process";

export type RepoRef = {
  id: string;
  name: string;
  root: string;
  stale: boolean;
  indexedAt: string | null;
};

export type QueryText = {
  text: string;
  hits: SystemHit[];
  stale: boolean;
  ms: number;
};

export function queryLocate(
  db: AppDatabase,
  input: {
    systemId: string;
    repos: RepoRef[];
    symbol: string;
    repo?: string | null;
    kind?: string | null;
    id?: string | null;
    limit?: number;
  },
): QueryText {
  const started = Date.now();
  const limit = clamp(input.limit, LOCATE_DEFAULT, 1, LOCATE_MAX);
  const repoName = input.repo?.trim() || null;
  const kind = input.kind && isNodeKind(input.kind) ? input.kind : null;
  const indexed = input.repos.some((repo) => repo.indexedAt);
  let outside = false;
  let nodes: StoredNode[] = [];
  const parsed: SymbolQuery = input.id ? { kind: "id", id: input.id.trim() } : parseSymbol(input.symbol);
  if (parsed.kind === "id") {
    const node = db.nodeById(input.systemId, parsed.id);
    nodes = node && matchesRepoKind(node, repoName, kind) ? [node] : [];
  } else if (parsed.kind === "path") {
    for (const repo of input.repos) {
      if (repoName && repo.name !== repoName) continue;
      try {
        const absolute = resolveInside(repo.root, parsed.path);
        const relative = relativeInside(repo.root, absolute);
        nodes.push(
          ...db.nodesInFile(input.systemId, repo.id, relative).filter((node) => coversLine(node, parsed.line) && (!kind || node.kind === kind)),
        );
      } catch (error) {
        if (error instanceof Error && /outside/i.test(error.message)) outside = true;
      }
    }
    nodes.sort((left, right) => span(left) - span(right));
  } else if (parsed.kind === "member") {
    nodes = db
      .nodesByName(input.systemId, parsed.name, repoName, kind)
      .filter((node) => memberMatches(node, parsed.owner, parsed.name, parsed.params));
  } else {
    const exact = db.nodesByQualified(input.systemId, parsed.name, repoName, kind);
    const simple = parsed.name.includes(".") ? parsed.name.slice(parsed.name.lastIndexOf(".") + 1) : parsed.name;
    const named = db.nodesByName(input.systemId, simple, repoName, kind);
    const seen = new Set<string>();
    nodes = [...exact, ...named].filter((node) => {
      if (seen.has(node.id)) return false;
      seen.add(node.id);
      return node.qualifiedName === parsed.name || node.name === parsed.name || node.linkageKey === parsed.name;
    });
  }
  const stale = resultStale(nodes, input.repos);
  const shown = nodes.slice(0, limit);
  const empty = outside
    ? "Path is outside the workspace folder."
    : indexed
      ? "No match. Try search_text."
      : "Not indexed yet. Call system_status in a few seconds.";
  const hits = shown.map((node) => toHit(node, staleOf(node, input.repos)));
  return {
    text: formatGraphResult({
      tool: "system_locate",
      query: input.id ?? input.symbol,
      rows: hits.map((hit) => formatNodeRow(rowOf(hit))),
      repos: uniqueRepos(hits),
      stale,
      omitted: Math.max(0, nodes.length - shown.length),
      next: hits.length === 1 ? `system_related id=${hits[0].id} direction=in` : "",
      empty,
    }),
    hits,
    stale,
    ms: Date.now() - started,
  };
}

/** Partial symbol search for the UI. The agent keeps the exact system_locate lookup. */
export function querySearch(
  db: AppDatabase,
  input: {
    systemId: string;
    repos: RepoRef[];
    query: string;
    limit?: number | null;
  },
): QueryText {
  const started = Date.now();
  const limit = clamp(input.limit, LOCATE_DEFAULT, 1, LOCATE_MAX);
  const text = input.query.trim();
  if (!text) {
    return {
      text: formatGraphResult({
        tool: "system_search",
        query: text,
        rows: [],
        repos: [],
        stale: false,
        omitted: 0,
        next: "",
        empty: "Type a class, method, or file name.",
      }),
      hits: [],
      stale: false,
      ms: 0,
    };
  }

  const parsed = parseSymbol(text);
  if (parsed.kind === "id" || parsed.kind === "path") {
    const exact = queryLocate(db, {
      systemId: input.systemId,
      repos: input.repos,
      symbol: text,
      limit,
    });
    if (exact.hits.length > 0) return { ...exact, ms: Date.now() - started };
  }

  const terms = searchTerms(text);
  if (terms.length === 0) {
    return {
      text: formatGraphResult({
        tool: "system_search",
        query: text,
        rows: [],
        repos: [],
        stale: false,
        omitted: 0,
        next: "",
        empty: "No match. Try a class or method name.",
      }),
      hits: [],
      stale: false,
      ms: Date.now() - started,
    };
  }

  const first = terms[0];
  const nodes = db
    .nodesForSystem(input.systemId)
    .filter((node) => {
      if (node.kind === "file" || node.kind === "external") return false;
      const haystack = `${node.name} ${node.qualifiedName} ${node.filePath ?? ""} ${node.repoName}`.toLowerCase();
      return terms.every((term) => haystack.includes(term));
    })
    .sort((left, right) => {
      const byRank = rankSearchNode(left, first) - rankSearchNode(right, first);
      if (byRank !== 0) return byRank;
      return (
        left.name.length - right.name.length ||
        left.qualifiedName.length - right.qualifiedName.length ||
        left.qualifiedName.localeCompare(right.qualifiedName)
      );
    });

  const shown = nodes.slice(0, limit);
  const hits = shown.map((node) => toHit(node, staleOf(node, input.repos)));
  const stale = resultStale(shown, input.repos);
  return {
    text: formatGraphResult({
      tool: "system_search",
      query: text,
      rows: hits.map((hit) => formatNodeRow(rowOf(hit))),
      repos: uniqueRepos(hits),
      stale,
      omitted: Math.max(0, nodes.length - shown.length),
      next: hits.length === 1 ? `system_related id=${hits[0].id} direction=in` : "",
      empty: "No match. Try a shorter class or method name.",
    }),
    hits,
    stale,
    ms: Date.now() - started,
  };
}

function searchTerms(query: string): string[] {
  return query
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_$]+/gu, " ")
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 4);
}

function rankSearchNode(node: StoredNode, first: string): number {
  const name = node.name.toLowerCase();
  const qualified = node.qualifiedName.toLowerCase();
  if (name === first) return 0;
  if (name.startsWith(first)) return 1;
  if (qualified.includes(`#${first}`)) return 2;
  if (qualified.includes(first)) return 3;
  return 4;
}

export function queryRelated(
  db: AppDatabase,
  input: {
    systemId: string;
    repos: RepoRef[];
    id: string;
    direction?: string | null;
    kind?: string | null;
    depth?: number | null;
    limit?: number | null;
  },
): QueryText {
  const started = Date.now();
  const direction = input.direction === "out" || input.direction === "both" ? input.direction : "in";
  const depth = clamp(input.depth, 1, 1, 2);
  const limit = clamp(input.limit, RELATED_DEFAULT, 1, RELATED_HARD_MAX);
  const kind = input.kind && isEdgeKind(input.kind) ? input.kind : null;
  const start = db.nodeById(input.systemId, input.id.trim());
  if (!start) {
    return {
      text: formatGraphResult({
        tool: "system_related",
        query: input.id,
        rows: [],
        repos: [],
        stale: resultStale([], input.repos),
        omitted: 0,
        next: "",
        empty: "No match. Pass a node id from system_locate.",
      }),
      hits: [],
      stale: resultStale([], input.repos),
      ms: Date.now() - started,
    };
  }
  const collected: StoredLink[] = [];
  const seenEdges = new Set<string>();
  let frontier = [start.id];
  const seenNodes = new Set<string>([start.id]);
  for (let step = 0; step < depth && collected.length < RELATED_HARD_MAX; step += 1) {
    const next: string[] = [];
    for (const nodeId of frontier) {
      const links: StoredLink[] = [];
      if (direction !== "out") links.push(...db.linksTo(input.systemId, nodeId, kind));
      if (direction !== "in") links.push(...db.linksFrom(input.systemId, nodeId, kind));
      for (const link of links) {
        if (seenEdges.has(link.edge.id)) continue;
        seenEdges.add(link.edge.id);
        collected.push(link);
        if (!seenNodes.has(link.node.id)) {
          seenNodes.add(link.node.id);
          next.push(link.node.id);
        }
        if (collected.length >= RELATED_HARD_MAX) break;
      }
    }
    frontier = next;
  }
  const shown = collected.slice(0, limit);
  const stale = resultStale([start, ...shown.map((link) => link.node)], input.repos);
  const hits = shown.map((link) => toHit(link.node, staleOf(link.node, input.repos), link.edge));
  return {
    text: formatGraphResult({
      tool: "system_related",
      query: input.id,
      rows: hits.map((hit) => formatNodeRow(rowOf(hit))),
      repos: uniqueRepos(hits),
      stale,
      omitted: Math.max(0, collected.length - shown.length),
      next: hits.length === 1 ? `system_path from=${start.id} to=${hits[0].id}` : "",
      empty: "No related symbols. Try the other direction, or search_text.",
    }),
    hits,
    stale,
    ms: Date.now() - started,
  };
}

export function queryPath(
  db: AppDatabase,
  input: {
    systemId: string;
    repos: RepoRef[];
    from: string;
    to: string;
    maxHops?: number | null;
  },
): QueryText {
  const started = Date.now();
  const hops = clamp(input.maxHops, PATH_MAX_HOPS, 1, PATH_MAX_HOPS);
  const fromHits = resolveOne(db, input.systemId, input.repos, input.from);
  const toHits = resolveOne(db, input.systemId, input.repos, input.to);
  if (fromHits.length !== 1 || toHits.length !== 1) {
    const text = formatGraphResult({
      tool: "system_path",
      query: `${input.from} -> ${input.to}`,
      rows: [],
      repos: [],
      stale: false,
      omitted: 0,
      next: "",
      empty: `Pass a node id. from has ${fromHits.length} matches, to has ${toHits.length}.`,
    });
    return { text, hits: [], stale: false, ms: Date.now() - started };
  }
  const from = fromHits[0];
  const to = toHits[0];
  const trail = shortestPath(from.id, to.id, hops, (id) =>
    db.linksFrom(input.systemId, id, null).map((link) => ({
      toId: link.node.id,
      kind: link.edge.kind,
      provenance: link.edge.provenance,
      detail: link.edge.detail,
    })),
  );
  if (!trail) {
    return {
      text: formatGraphResult({
        tool: "system_path",
        query: `${from.id} -> ${to.id}`,
        rows: [],
        repos: uniqueRepos([toHit(from, false), toHit(to, false)]),
        stale: resultStale([from, to], input.repos),
        omitted: 0,
        next: "",
        empty: `No path within ${hops} hops.`,
      }),
      hits: [],
      stale: resultStale([from, to], input.repos),
      ms: Date.now() - started,
    };
  }
  const chain = [from];
  for (const step of trail) {
    const node = db.nodeById(input.systemId, step.toId);
    if (node) chain.push(node);
  }
  const stale = resultStale(chain, input.repos);
  const hits: SystemHit[] = [toHit(from, staleOf(from, input.repos))];
  const lines = [`1. ${formatNodeRow(rowOf(hits[0]))}`];
  trail.forEach((step, index) => {
    const node = chain[index + 1];
    if (!node) return;
    const hit = toHit(node, staleOf(node, input.repos), {
      id: "",
      systemId: input.systemId,
      fromId: "",
      toId: node.id,
      kind: step.kind,
      provenance: step.provenance,
      confidence: 0,
      detail: step.detail ?? null,
    });
    hits.push(hit);
    const provenance = step.provenance === "resolved" ? "" : ` ${step.provenance}`;
    lines.push(`${index + 2}. ${step.kind}${provenance}  ${formatNodeRow(rowOf(hit))}`);
  });
  return {
    text: formatGraphResult({
      tool: "system_path",
      query: `${from.id} -> ${to.id}`,
      rows: lines,
      repos: uniqueRepos(hits),
      stale,
      omitted: 0,
      next: "",
    }),
    hits,
    stale,
    ms: Date.now() - started,
  };
}

export async function queryImpact(
  db: AppDatabase,
  input: {
    systemId: string;
    repo: RepoRef;
    repos: RepoRef[];
    base?: string | null;
    head?: string | null;
    paths?: string[] | null;
    limit?: number | null;
  },
): Promise<QueryText> {
  const started = Date.now();
  const limit = clamp(input.limit, IMPACT_DEFAULT, 1, IMPACT_MAX);
  const ranges = await changedRanges(input.repo, input.base, input.head, input.paths);
  if ("error" in ranges) {
    return {
      text: formatGraphResult({
        tool: "system_impact",
        query: input.repo.name,
        rows: [],
        repos: [input.repo.name],
        stale: input.repo.stale,
        omitted: 0,
        next: "",
        empty: ranges.error,
      }),
      hits: [],
      stale: input.repo.stale,
      ms: Date.now() - started,
    };
  }
  const seeds: StoredNode[] = [];
  for (const [filePath, spans] of ranges.changed) {
    for (const node of db.nodesInFile(input.systemId, input.repo.id, filePath)) {
      if (node.lineStart == null) continue;
      const end = node.lineEnd ?? node.lineStart;
      if (spans.some(([start, hi]) => node.lineStart !== null && node.lineStart <= hi && end >= start)) seeds.push(node);
    }
  }
  for (const filePath of ranges.deleted) {
    seeds.push(...db.nodesInFile(input.systemId, input.repo.id, filePath));
  }
  const seen = new Set(seeds.map((node) => node.id));
  const ordered: { node: StoredNode; edge: StoredEdge | null; changed: boolean }[] = seeds.map((node) => ({
    node,
    edge: null,
    changed: true,
  }));
  let frontier = seeds.map((node) => node.id);
  for (let depth = 0; depth < 4 && ordered.length < limit && frontier.length > 0; depth += 1) {
    const next: string[] = [];
    for (const nodeId of frontier) {
      for (const link of db.linksTo(input.systemId, nodeId, null)) {
        if (seen.has(link.node.id)) continue;
        seen.add(link.node.id);
        ordered.push({ node: link.node, edge: link.edge, changed: false });
        next.push(link.node.id);
        if (ordered.length >= IMPACT_MAX) break;
      }
    }
    frontier = next;
  }
  const shown = ordered.slice(0, limit);
  const hits = shown.map((item) => toHit(item.node, staleOf(item.node, input.repos), item.edge ?? undefined, item.changed ? "changed" : null));
  const stale = resultStale(shown.map((item) => item.node), input.repos) || input.repo.stale;
  const lines = groupByRepo(hits);
  return {
    text: formatGraphResult({
      tool: "system_impact",
      query: input.repo.name,
      rows: lines,
      repos: uniqueRepos(hits),
      stale,
      omitted: Math.max(0, ordered.length - shown.length),
      next: "",
      empty: "No changed symbols. Pass paths, or make a git change.",
    }),
    hits,
    stale,
    ms: Date.now() - started,
  };
}

async function changedRanges(
  repo: RepoRef,
  base?: string | null,
  head?: string | null,
  paths?: string[] | null,
): Promise<{ changed: Map<string, [number, number][]>; deleted: string[] } | { error: string }> {
  if (paths && paths.length > 0) {
    const changed = new Map<string, [number, number][]>();
    for (const requested of paths.slice(0, 50)) {
      let absolute: string;
      try {
        absolute = resolveInside(repo.root, requested);
      } catch (error) {
        return { error: error instanceof Error ? error.message : "Path is outside the workspace folder." };
      }
      changed.set(relativeInside(repo.root, absolute), [[1, 1_000_000]]);
    }
    return { changed, deleted: [] };
  }
  const args = ["diff", "-U0", "--no-color"];
  if (base && head) args.push(base, head);
  else if (base) args.push(base);
  else args.push("HEAD");
  try {
    const diff = await runArgv("git", args, repo.root, 5000);
    if (diff.code !== 0) return { error: "No git diff for this repository. Pass paths." };
    return parseUnifiedDiff(diff.stdout);
  } catch {
    return { error: "No git diff for this repository. Pass paths." };
  }
}

function resolveOne(db: AppDatabase, systemId: string, repos: RepoRef[], symbol: string): StoredNode[] {
  const parsed = parseSymbol(symbol);
  if (parsed.kind === "id") {
    const node = db.nodeById(systemId, parsed.id);
    return node ? [node] : [];
  }
  return queryLocate(db, { systemId, repos, symbol, limit: 8 }).hits.flatMap((hit) => {
    const node = db.nodeById(systemId, hit.id);
    return node ? [node] : [];
  });
}

function memberMatches(node: StoredNode, owner: string, name: string, params: string | null): boolean {
  const splitAt = node.qualifiedName.indexOf("#");
  if (splitAt < 0) return false;
  const typeName = node.qualifiedName.slice(0, splitAt);
  const member = node.qualifiedName.slice(splitAt + 1);
  if (!member.startsWith(`${name}(`) && member !== name) return false;
  const simple = typeName.split(".").pop();
  if (typeName !== owner && simple !== owner && !typeName.endsWith(`.${owner}`)) return false;
  if (params == null) return true;
  const actual = member.slice(member.indexOf("(") + 1, member.lastIndexOf(")"));
  return actual === params;
}

function coversLine(node: StoredNode, line: number): boolean {
  if (node.lineStart == null) return false;
  const end = node.lineEnd ?? node.lineStart;
  return node.lineStart <= line && end >= line;
}

function span(node: StoredNode): number {
  if (node.lineStart == null) return 1_000_000;
  return (node.lineEnd ?? node.lineStart) - node.lineStart;
}

function matchesRepoKind(node: StoredNode, repoName: string | null, kind: string | null): boolean {
  return (!repoName || node.repoName === repoName) && (!kind || node.kind === kind);
}

function resultStale(nodes: StoredNode[], repos: RepoRef[]): boolean {
  return nodes.some((node) => staleOf(node, repos));
}

function staleOf(node: StoredNode, repos: RepoRef[]): boolean {
  return repos.find((repo) => repo.id === node.repoId)?.stale === true;
}

function toHit(node: StoredNode, stale: boolean, edge?: StoredEdge, detail?: string | null): SystemHit {
  return {
    id: node.id,
    repoId: node.repoId,
    repo: node.repoName,
    kind: node.kind,
    name: node.name,
    qualifiedName: node.qualifiedName,
    filePath: node.filePath,
    lineStart: node.lineStart,
    lineEnd: node.lineEnd,
    signature: node.signature,
    provenance: edge?.provenance ?? node.provenance,
    httpMethod: node.httpMethod,
    httpPath: node.httpPath,
    stale,
    edgeKind: edge?.kind,
    detail: detail ?? edge?.detail ?? null,
  };
}

function rowOf(hit: SystemHit): GraphRow {
  return {
    id: hit.id,
    repo: hit.repo,
    kind: hit.kind,
    qualifiedName: hit.qualifiedName,
    filePath: hit.filePath,
    line: hit.lineStart,
    signature: hit.signature,
    provenance: hit.provenance,
    edgeKind: hit.edgeKind,
    detail: hit.detail,
  };
}

function uniqueRepos(hits: SystemHit[]): string[] {
  return [...new Set(hits.map((hit) => hit.repo))];
}

function groupByRepo(hits: SystemHit[]): string[] {
  const lines: string[] = [];
  let current = "";
  for (const hit of hits) {
    if (hit.repo !== current) {
      current = hit.repo;
      lines.push(current);
    }
    lines.push(formatNodeRow(rowOf(hit)));
  }
  return lines;
}

function clamp(value: number | null | undefined, fallback: number, min: number, max: number): number {
  const numeric = value == null || !Number.isFinite(value) ? fallback : Math.floor(value);
  return Math.min(max, Math.max(min, numeric));
}
