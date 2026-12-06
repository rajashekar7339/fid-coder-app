import path from "path";
import { PARSER_VERSION, SLOW_QUERY_MS, NOT_IN_SYSTEM, formatStatus, type BuildKind, type IndexStatus, type SystemLocateResult, type SystemPathResult, type SystemProgress, type SystemRepoView, type SystemView } from "../../shared/system-graph";
import { repoId } from "./ids";
import type { AppDatabase, RepoRecord, RepoStats, SystemRecord } from "../db";
import type { SystemPort } from "../../tools/types";
import { logInfo, logWarn } from "../log";
import { FreshnessQueue, type GitSnap } from "./freshness";
import { healSystem, indexRepository } from "./indexer";
import { queryImpact, queryLocate, queryPath, queryRelated, querySearch, type QueryText, type RepoRef } from "./query";
import { canonicalRepoRoot, pathCovers, pathInside } from "./roots";

const DEBOUNCE_MS = 1_500;

export class SystemService {
  private readonly freshness: FreshnessQueue;
  private readonly tails = new Map<string, Promise<void>>();
  private readonly jobs = new Map<string, Promise<void>>();
  private readonly generation = new Map<string, number>();
  private readonly controllers = new Map<string, AbortController>();

  constructor(
    private readonly db: AppDatabase,
    private readonly options: { debounceMs?: number; onProgress?: (progress: SystemProgress) => void } = {},
  ) {
    this.freshness = new FreshnessQueue(
      options.debounceMs ?? DEBOUNCE_MS,
      () => this.db.listSystemRepos(),
      (id) => {
        void this.reindex(id);
      },
    );
  }

  start(): void {
    this.db.cancelRunningIndexRuns();
    this.freshness.start();
  }

  stop(): void {
    this.freshness.stop();
    for (const [id, controller] of this.controllers) {
      controller.abort();
      this.generation.set(id, (this.generation.get(id) ?? 0) + 1);
    }
  }

  noteFocus(): void {
    this.freshness.noteFocus();
  }

  async whenIdle(): Promise<void> {
    while (this.jobs.size > 0) {
      await Promise.all([...this.jobs.values()].map((job) => job.catch(() => undefined)));
    }
  }

  /** Reindex repositories whose git snapshot changed. Tests use this instead of the debounce timer. */
  async refreshNow(): Promise<void> {
    for (const repo of this.db.listSystemRepos()) {
      const snap = await this.freshness.snapshot(repo.root, true);
      const changed =
        Boolean(repo.indexedAt) &&
        (snap.head !== repo.headSha || snap.dirty !== repo.dirty || repo.parserVersion !== PARSER_VERSION);
      if (changed) await this.reindex(repo.id);
    }
  }

  async list(): Promise<SystemView[]> {
    const views: SystemView[] = [];
    for (const system of this.db.listSystems()) views.push(await this.view(system.id));
    return views;
  }

  async create(name: string): Promise<SystemView> {
    const system = this.db.createSystem(name);
    return { ...system, repos: [] };
  }

  async addRepo(systemId: string, root: string): Promise<SystemRepoView> {
    if (!this.db.getSystem(systemId)) throw new Error("That system is gone.");
    const canonical = canonicalRepoRoot(root);
    const taken = this.db.listSystemRepos().find((repo) => repo.root === canonical);
    if (taken) throw new Error("That folder is already in a system.");
    const record = this.db.insertSystemRepo({
      id: repoId(canonical),
      systemId,
      name: path.basename(canonical) || canonical,
      root: canonical,
    });
    this.generation.set(record.id, 1);
    void this.track(record.id, this.launch(record.id, true, true));
    const stats = this.db.systemRepoStats(systemId).find((repo) => repo.id === record.id) ?? {
      ...record,
      nodes: 0,
      edges: 0,
      parseErrors: 0,
    };
    return this.repoView(stats, this.db.systemRepoStats(systemId), false);
  }

  removeRepo(repoIdValue: string): void {
    this.controllers.get(repoIdValue)?.abort();
    this.generation.set(repoIdValue, (this.generation.get(repoIdValue) ?? 0) + 1);
    this.db.deleteSystemRepo(repoIdValue);
  }

  async view(systemId: string): Promise<SystemView> {
    const system = this.db.getSystem(systemId);
    if (!system) throw new Error("That system is gone.");
    return this.buildView(system);
  }

  /** Starts an index and returns. Callers that need the graph await `indexRepo`. */
  index(repoIdValue: string): void {
    void this.reindex(repoIdValue);
  }

  indexRepo(repoIdValue: string): Promise<void> {
    return this.jobs.get(repoIdValue) ?? this.reindex(repoIdValue);
  }

  contains(workspaceDir: string | null): boolean {
    return Boolean(workspaceDir && this.binding(workspaceDir));
  }

  binding(workspaceDir: string): { system: SystemRecord; repo: RepoRecord } | null {
    const target = path.resolve(workspaceDir);
    let best: RepoRecord | null = null;
    for (const repo of this.db.listSystemRepos()) {
      if (!pathCovers(repo.root, target)) continue;
      if (!best || repo.root.length > best.root.length) best = repo;
    }
    if (!best) return null;
    const system = this.db.getSystem(best.systemId);
    return system ? { system, repo: best } : null;
  }

  portFor(workspaceDir: string): SystemPort {
    return {
      status: () => this.guard(workspaceDir, (systemId) => this.statusText(systemId)),
      locate: (input) => this.guard(workspaceDir, (systemId) => this.locateText(systemId, input)),
      related: (input) => this.guard(workspaceDir, (systemId) => this.relatedText(systemId, input)),
      path: (input) => this.guard(workspaceDir, (systemId) => this.pathText(systemId, input)),
      impact: (input) => this.guard(workspaceDir, (systemId, repo) => this.impactText(systemId, repo, input)),
    };
  }

  async locate(systemId: string, input: { symbol: string; repo?: string; kind?: string; id?: string; limit?: number }): Promise<SystemLocateResult> {
    const result = queryLocate(this.db, { systemId, repos: await this.refs(systemId), ...input });
    this.logQuery("locate", result);
    return { text: result.text, hits: result.hits, stale: result.stale };
  }

  async search(systemId: string, input: { query: string; limit?: number }): Promise<SystemLocateResult> {
    const result = querySearch(this.db, { systemId, repos: await this.refs(systemId), ...input });
    this.logQuery("search", result);
    return { text: result.text, hits: result.hits, stale: result.stale };
  }

  async related(
    systemId: string,
    input: { id: string; direction?: "in" | "out" | "both"; kind?: string; depth?: number; limit?: number },
  ): Promise<SystemLocateResult> {
    const result = queryRelated(this.db, { systemId, repos: await this.refs(systemId), ...input });
    this.logQuery("related", result);
    return { text: result.text, hits: result.hits, stale: result.stale };
  }

  async path(systemId: string, input: { from: string; to: string; maxHops?: number }): Promise<SystemPathResult> {
    const result = queryPath(this.db, { systemId, repos: await this.refs(systemId), ...input });
    this.logQuery("path", result);
    return { text: result.text, hops: result.hits, stale: result.stale };
  }

  async impact(
    systemId: string,
    repoIdValue: string,
    input: { base?: string; head?: string; paths?: string[]; limit?: number },
  ): Promise<SystemLocateResult> {
    const repos = await this.refs(systemId);
    const repo = repos.find((item) => item.id === repoIdValue);
    if (!repo) throw new Error("That repository is not in this system.");
    const result = await queryImpact(this.db, { systemId, repo, repos, ...input });
    this.logQuery("impact", result);
    return { text: result.text, hits: result.hits, stale: result.stale };
  }

  async confirmFeign(systemId: string, clientName: string, repoIdValue: string): Promise<SystemView> {
    await this.enqueue(systemId, async () => {
      this.db.confirmFeign(systemId, clientName, repoIdValue);
      healSystem(this.db, systemId);
    });
    return this.view(systemId);
  }

  private async statusText(systemId: string): Promise<string> {
    const view = await this.view(systemId);
    for (const repo of view.repos) {
      if (repo.stale && repo.indexStatus !== "indexing") this.freshness.schedule(repo.id);
    }
    return formatStatus(view.repos);
  }

  private async locateText(systemId: string, input: { symbol: string; repo?: string; kind?: string; id?: string; limit?: number }): Promise<string> {
    return (await this.locate(systemId, input)).text;
  }

  private async relatedText(
    systemId: string,
    input: { id: string; direction?: "in" | "out" | "both"; kind?: string; depth?: number; limit?: number },
  ): Promise<string> {
    return (await this.related(systemId, input)).text;
  }

  private async pathText(systemId: string, input: { from: string; to: string; maxHops?: number }): Promise<string> {
    return (await this.path(systemId, input)).text;
  }

  private async impactText(
    systemId: string,
    repo: RepoRecord,
    input: { base?: string; head?: string; paths?: string[]; limit?: number },
  ): Promise<string> {
    return (await this.impact(systemId, repo.id, input)).text;
  }

  private async guard(workspaceDir: string, read: (systemId: string, repo: RepoRecord) => Promise<string>): Promise<string> {
    const bound = this.binding(workspaceDir);
    if (!bound) return NOT_IN_SYSTEM;
    try {
      return await read(bound.system.id, bound.repo);
    } catch (error) {
      const message = error instanceof Error ? error.message : "The system map is unavailable.";
      logWarn(`system tool error=${message}`);
      return message;
    }
  }

  private reindex(repoIdValue: string): Promise<void> {
    this.controllers.get(repoIdValue)?.abort();
    this.generation.set(repoIdValue, (this.generation.get(repoIdValue) ?? 0) + 1);
    return this.track(repoIdValue, this.launch(repoIdValue, true, true));
  }

  private track(repoIdValue: string, promise: Promise<void>): Promise<void> {
    const tracked = promise.finally(() => {
      if (this.jobs.get(repoIdValue) === tracked) this.jobs.delete(repoIdValue);
    });
    this.jobs.set(repoIdValue, tracked);
    return tracked;
  }

  private async launch(repoIdValue: string, force: boolean, follow: boolean): Promise<void> {
    const repo = this.db.repoById(repoIdValue);
    if (!repo) return;
    const gen = this.generation.get(repoIdValue) ?? 0;
    const followRepos = await this.enqueue(repo.systemId, async () => {
      if ((this.generation.get(repoIdValue) ?? 0) !== gen) return [] as string[];
      const abort = new AbortController();
      this.controllers.set(repoIdValue, abort);
      try {
        return await indexRepository(this.db, {
          repoId: repoIdValue,
          force,
          signal: abort.signal,
          stillCurrent: () => (this.generation.get(repoIdValue) ?? 0) === gen && !abort.signal.aborted,
          onProgress: (progress) => this.options.onProgress?.(progress),
        });
      } catch (error) {
        logWarn(`system index failed repo=${repo.name} error=${error instanceof Error ? error.message : String(error)}`);
        return [];
      }
    });
    if (!follow) return;
    for (const other of followRepos) {
      if (other !== repoIdValue) await this.track(other, this.launch(other, true, false));
    }
  }

  private enqueue<T>(systemId: string, work: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(systemId) ?? Promise.resolve();
    const run = previous.then(work, work);
    this.tails.set(
      systemId,
      run.then(
        () => undefined,
        () => undefined,
      ),
    );
    return run;
  }

  private async refs(systemId: string): Promise<RepoRef[]> {
    const view = await this.view(systemId);
    return view.repos.map((repo) => ({
      id: repo.id,
      name: repo.name,
      root: repo.root,
      stale: repo.stale,
      indexedAt: repo.indexedAt,
    }));
  }

  private async buildView(system: SystemRecord): Promise<SystemView> {
    const stats = this.db.systemRepoStats(system.id);
    const repos: SystemRepoView[] = [];
    for (const repo of stats) {
      const snap = await this.freshness.snapshot(repo.root);
      const stale =
        Boolean(repo.indexedAt) &&
        (snap.head !== repo.headSha || snap.dirty !== repo.dirty || repo.parserVersion !== PARSER_VERSION || repo.indexStatus === "indexing");
      repos.push(this.repoView(repo, stats, stale, snap));
    }
    return { ...system, repos };
  }

  private repoView(repo: RepoStats, all: RepoStats[], stale: boolean, snap?: GitSnap): SystemRepoView {
    const overlap = all.find((other) => other.id !== repo.id && (pathInside(other.root, repo.root) || pathInside(repo.root, other.root)));
    return {
      id: repo.id,
      systemId: repo.systemId,
      name: repo.name,
      root: repo.root,
      build: asBuild(repo.build),
      groupId: repo.groupId,
      artifactId: repo.artifactId,
      springName: repo.springName,
      headSha: snap ? snap.head : repo.headSha,
      dirty: snap ? snap.dirty : repo.dirty,
      indexedAt: repo.indexedAt,
      indexStatus: asStatus(repo.indexStatus),
      lastError: repo.lastError,
      parserVersion: repo.parserVersion,
      stale,
      nodes: repo.nodes,
      edges: repo.edges,
      parseErrors: repo.parseErrors,
      note: overlap ? `Overlaps ${overlap.name}. The longer folder is used.` : null,
    };
  }

  private logQuery(tool: string, result: QueryText): void {
    if (result.ms < SLOW_QUERY_MS) return;
    logInfo(`system ${tool} rows=${result.hits.length} ms=${result.ms} stale=${result.stale ? 1 : 0}`);
  }
}

function asBuild(value: string): BuildKind {
  return value === "maven" || value === "gradle" ? value : "unknown";
}

function asStatus(value: string): IndexStatus {
  if (value === "indexing" || value === "ready" || value === "error") return value;
  return "missing";
}
