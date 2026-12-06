import type { SystemHit, SystemRepoView, SystemView } from "./system-graph-types";

/** Normalize a local path for comparison. The app runs on Windows, so case is ignored. */
export function normalizeSystemPath(value: string): string {
  return value.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

export function pathCovers(root: string, target: string): boolean {
  const base = normalizeSystemPath(root);
  const path = normalizeSystemPath(target);
  return Boolean(base) && Boolean(path) && (path === base || path.startsWith(`${base}/`));
}

/** The system whose repo root contains the workspace. The longest root wins. */
export function systemForWorkspace(
  systems: readonly SystemView[],
  workspaceDir: string | null | undefined,
): SystemView | null {
  const workspace = workspaceDir?.trim();
  if (!workspace) return null;
  let best: { system: SystemView; length: number } | null = null;
  for (const system of systems) {
    for (const repo of system.repos) {
      if (!pathCovers(repo.root, workspace)) continue;
      const length = normalizeSystemPath(repo.root).length;
      if (!best || length > best.length) best = { system, length };
    }
  }
  return best?.system ?? null;
}

/**
 * The hit's path relative to the agent workspace, or null when the file is in
 * another repository or outside the workspace folder. The Workspace panel can
 * only open files inside the agent's one workspace.
 */
export function workspacePathForHit(
  hit: Pick<SystemHit, "filePath">,
  repo: Pick<SystemRepoView, "root"> | null | undefined,
  workspaceDir: string | null | undefined,
): string | null {
  const filePath = hit.filePath?.trim();
  const workspace = workspaceDir?.trim();
  if (!filePath || !workspace || !repo) return null;
  const root = repo.root.replace(/\\/g, "/").replace(/\/+$/, "");
  const folder = workspace.replace(/\\/g, "/").replace(/\/+$/, "");
  const absolute = `${root}/${filePath.replace(/^\/+/, "")}`;
  if (!pathCovers(folder, absolute)) return null;
  const relative = absolute.slice(folder.length).replace(/^\/+/, "");
  return relative || null;
}

export type ImpactGroup = {
  repo: string;
  changed: SystemHit[];
  affected: SystemHit[];
};

/** Impact hits are changed symbols plus their inbound callers, grouped by repo. */
export function groupImpactHits(hits: readonly SystemHit[]): ImpactGroup[] {
  const groups = new Map<string, ImpactGroup>();
  for (const hit of hits) {
    const group = groups.get(hit.repo) ?? { repo: hit.repo, changed: [], affected: [] };
    if (hit.detail === "changed") group.changed.push(hit);
    else group.affected.push(hit);
    groups.set(hit.repo, group);
  }
  return [...groups.values()];
}

export type FeignMapping = {
  key: string;
  clientName: string;
  repoId: string;
  repoName: string;
};

/** A path hop with a Feign name in its detail can be confirmed for one target repo. */
export function feignClientName(detail: string | null | undefined): string | null {
  const match = /^feign:([^\s]+)/.exec(detail?.trim() ?? "");
  return match?.[1] ?? null;
}

export function feignMappings(
  hits: readonly SystemHit[],
  repos: readonly SystemRepoView[],
): FeignMapping[] {
  const seen = new Set<string>();
  const mappings: FeignMapping[] = [];
  for (const hit of hits) {
    if (hit.edgeKind !== "http_calls" || hit.provenance !== "inferred") continue;
    const clientName = feignClientName(hit.detail);
    if (!clientName) continue;
    const repo = repos.find((item) => item.id === hit.repoId);
    if (!repo) continue;
    const key = `${clientName}|${repo.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    mappings.push({ key, clientName, repoId: repo.id, repoName: repo.name });
  }
  return mappings;
}

export type SystemTotals = {
  repos: number;
  nodes: number;
  edges: number;
  parseErrors: number;
  latestIndexedAt: string | null;
  stale: boolean;
  indexing: boolean;
};

export function systemTotals(system: SystemView | null): SystemTotals {
  const repos = system?.repos ?? [];
  let nodes = 0;
  let edges = 0;
  let parseErrors = 0;
  let latestIndexedAt: string | null = null;
  for (const repo of repos) {
    nodes += repo.nodes;
    edges += repo.edges;
    parseErrors += repo.parseErrors;
    if (repo.indexedAt && (!latestIndexedAt || repo.indexedAt > latestIndexedAt)) {
      latestIndexedAt = repo.indexedAt;
    }
  }
  return {
    repos: repos.length,
    nodes,
    edges,
    parseErrors,
    latestIndexedAt,
    stale: repos.some((repo) => repo.stale),
    indexing: repos.some((repo) => repo.indexStatus === "indexing"),
  };
}
