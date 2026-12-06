import {
  Fragment,
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from "react";
import {
  AlertTriangle,
  ArrowRight,
  Boxes,
  Check,
  FileCode2,
  FolderPlus,
  GitBranch,
  GitCompare,
  Info,
  Loader2,
  Plus,
  RefreshCw,
  Route,
  Search,
  Trash2,
  X,
  type LucideIcon,
} from "lucide-react";
import type { Agent } from "../../../shared/types";
import type {
  SystemHit,
  SystemLocateResult,
  SystemPathResult,
  SystemProgress,
  SystemRepoView,
  SystemView,
} from "../../../shared/system-graph-types";
import {
  feignMappings,
  groupImpactHits,
  systemForWorkspace,
  systemTotals,
  workspacePathForHit,
  type FeignMapping,
} from "../../../shared/system-map-view";
import { errorText, fid } from "../../lib/fid";
import { formatCount, formatFullTimestamp, formatRelativeTime } from "../../lib/format";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { Modal } from "../ui/Modal";

type Props = {
  agent: Agent | null;
  onClose: () => void;
  onOpenFile: (path: string, line: number, endLine: number | null) => void;
};

type View = "repos" | "search" | "path" | "impact";
type PathPick = { text: string; id?: string };

const VIEWS: { id: View; label: string; icon: LucideIcon }[] = [
  { id: "repos", label: "Repositories", icon: Boxes },
  { id: "search", label: "Search", icon: Search },
  { id: "path", label: "Path", icon: Route },
  { id: "impact", label: "Impact", icon: GitCompare },
];

export function SystemMapDialog({ agent, onClose, onOpenFile }: Props) {
  const [systems, setSystems] = useState<SystemView[]>([]);
  const [systemId, setSystemId] = useState<string | null>(null);
  const [view, setView] = useState<View>("repos");
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [progress, setProgress] = useState<Record<string, SystemProgress>>({});
  const [newName, setNewName] = useState("");
  const [creating, setCreating] = useState(false);
  const [creatingNew, setCreatingNew] = useState(false);
  const [adding, setAdding] = useState(false);
  const [indexingAll, setIndexingAll] = useState(false);
  const [reindexing, setReindexing] = useState<string | null>(null);
  const [removeTarget, setRemoveTarget] = useState<SystemRepoView | null>(null);
  const [query, setQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [locate, setLocate] = useState<SystemLocateResult | null>(null);
  const [selected, setSelected] = useState<SystemHit | null>(null);
  const [relatedIn, setRelatedIn] = useState<SystemHit[]>([]);
  const [relatedOut, setRelatedOut] = useState<SystemHit[]>([]);
  const [relatedLoading, setRelatedLoading] = useState(false);
  const [relatedError, setRelatedError] = useState<string | null>(null);
  const [pathFrom, setPathFrom] = useState<PathPick>({ text: "" });
  const [pathTo, setPathTo] = useState<PathPick>({ text: "" });
  const [pathBusy, setPathBusy] = useState(false);
  const [pathResult, setPathResult] = useState<SystemPathResult | null>(null);
  const [flow, setFlow] = useState<SystemLocateResult | null>(null);
  const [pathSelected, setPathSelected] = useState<SystemHit | null>(null);
  const [pathError, setPathError] = useState<string | null>(null);
  const [confirmBusy, setConfirmBusy] = useState<string | null>(null);
  const [impactRepoId, setImpactRepoId] = useState<string | null>(null);
  const [impactRevision, setImpactRevision] = useState(0);
  const [impactBusy, setImpactBusy] = useState(false);
  const [impact, setImpact] = useState<SystemLocateResult | null>(null);
  const [impactError, setImpactError] = useState<string | null>(null);
  const pathToInput = useRef<HTMLInputElement>(null);
  const listRequest = useRef(0);
  const searchRequest = useRef(0);
  const relatedRequest = useRef(0);
  const pathRequest = useRef(0);
  const impactRequest = useRef(0);

  const system = systems.find((item) => item.id === systemId) ?? null;
  const repos = system?.repos ?? [];
  const totals = systemTotals(system);
  const indexing = totals.indexing;
  const activeProgress = Object.values(progress).find(
    (item) => item.phase === "start" || item.phase === "file",
  );

  const loadSystems = useCallback(async () => {
    const token = ++listRequest.current;
    setLoadError(null);
    try {
      const list = await fid().system.list();
      if (token !== listRequest.current) return;
      setSystems(list);
      setSystemId((current) => {
        if (current && list.some((item) => item.id === current)) return current;
        return systemForWorkspace(list, agent?.workspaceDir)?.id ?? list[0]?.id ?? null;
      });
    } catch (caught) {
      if (token === listRequest.current) setLoadError(errorText(caught));
    }
  }, [agent?.workspaceDir]);

  const refreshSystem = useCallback(async (id: string) => {
    try {
      const next = await fid().system.status(id);
      setSystems((current) => current.map((item) => (item.id === id ? next : item)));
    } catch (caught) {
      setLoadError(errorText(caught));
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    void loadSystems().finally(() => {
      if (!cancelled) setLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [loadSystems]);

  useEffect(() => {
    const listener = fid().system.onProgress((event) => {
      setProgress((current) => ({ ...current, [event.repoId]: event }));
      if (event.phase === "done" || event.phase === "error") {
        void refreshSystem(event.systemId);
        setImpactRevision((value) => value + 1);
      }
    });
    return () => fid().system.offProgress(listener);
  }, [refreshSystem]);

  useEffect(() => {
    if (!systemId || !indexing) return;
    const timer = window.setInterval(() => void refreshSystem(systemId), 1800);
    return () => window.clearInterval(timer);
  }, [systemId, indexing, refreshSystem]);

  useEffect(() => {
    searchRequest.current += 1;
    relatedRequest.current += 1;
    pathRequest.current += 1;
    impactRequest.current += 1;
    setView("repos");
    setQuery("");
    setLocate(null);
    setSelected(null);
    setRelatedIn([]);
    setRelatedOut([]);
    setSearchError(null);
    setPathFrom({ text: "" });
    setPathTo({ text: "" });
    setPathResult(null);
    setFlow(null);
    setPathSelected(null);
    setPathError(null);
    setImpactRepoId(null);
    setImpact(null);
    setImpactError(null);
  }, [systemId]);

  useEffect(() => {
    if (!systemId || !selected) {
      setRelatedIn([]);
      setRelatedOut([]);
      setRelatedLoading(false);
      return;
    }
    const token = ++relatedRequest.current;
    setRelatedLoading(true);
    setRelatedError(null);
    Promise.all([
      fid().system.related(systemId, { id: selected.id, direction: "in", limit: 12 }),
      fid().system.related(systemId, { id: selected.id, direction: "out", limit: 12 }),
    ])
      .then(([inbound, outbound]) => {
        if (token !== relatedRequest.current) return;
        setRelatedIn(inbound.hits);
        setRelatedOut(outbound.hits);
      })
      .catch((caught: unknown) => {
        if (token === relatedRequest.current) setRelatedError(errorText(caught));
      })
      .finally(() => {
        if (token === relatedRequest.current) setRelatedLoading(false);
      });
  }, [systemId, selected?.id]);

  useEffect(() => {
    if (view !== "impact" || !systemId || !impactRepoId) return;
    const token = ++impactRequest.current;
    setImpactBusy(true);
    setImpactError(null);
    fid()
      .system.impact(systemId, impactRepoId, {})
      .then((result) => {
        if (token === impactRequest.current) setImpact(result);
      })
      .catch((caught: unknown) => {
        if (token === impactRequest.current) setImpactError(errorText(caught));
      })
      .finally(() => {
        if (token === impactRequest.current) setImpactBusy(false);
      });
  }, [view, systemId, impactRepoId, impactRevision]);

  async function createSystem(event: FormEvent) {
    event.preventDefault();
    const name = newName.trim();
    if (!name || creating) return;
    setCreating(true);
    setError(null);
    try {
      const created = await fid().system.create(name);
      setSystems((current) => [...current, created].sort((left, right) => left.name.localeCompare(right.name)));
      setSystemId(created.id);
      setNewName("");
      setCreatingNew(false);
    } catch (caught) {
      setError(errorText(caught));
    } finally {
      setCreating(false);
    }
  }

  async function addRepo() {
    if (!systemId || adding) return;
    setAdding(true);
    setError(null);
    try {
      const folder = await fid().dialog.pickFolder();
      if (!folder) return;
      await fid().system.addRepo(systemId, folder);
      await refreshSystem(systemId);
    } catch (caught) {
      setError(errorText(caught));
    } finally {
      setAdding(false);
    }
  }

  async function indexAll() {
    if (!system || system.repos.length === 0 || indexing || indexingAll) return;
    setIndexingAll(true);
    setError(null);
    try {
      await Promise.all(system.repos.map((repo) => fid().system.index(repo.id)));
      await refreshSystem(system.id);
    } catch (caught) {
      setError(errorText(caught));
    } finally {
      setIndexingAll(false);
    }
  }

  async function reindexRepo(repo: SystemRepoView) {
    setReindexing(repo.id);
    setError(null);
    try {
      await fid().system.index(repo.id);
      await refreshSystem(repo.systemId);
    } catch (caught) {
      setError(errorText(caught));
    } finally {
      setReindexing(null);
    }
  }

  async function removeRepo() {
    if (!removeTarget) return;
    const target = removeTarget;
    await fid().system.removeRepo(target.id);
    setRemoveTarget(null);
    if (selected?.repoId === target.id) setSelected(null);
    await refreshSystem(target.systemId);
  }

  async function search(symbol: string) {
    const text = symbol.trim();
    if (!systemId || !text) return;
    const token = ++searchRequest.current;
    setSearching(true);
    setSearchError(null);
    setLocate(null);
    setSelected(null);
    setView("search");
    try {
      const result = await fid().system.search(systemId, { query: text, limit: 12 });
      if (token !== searchRequest.current) return;
      setLocate(result);
      setSelected(result.hits[0] ?? null);
    } catch (caught) {
      if (token === searchRequest.current) setSearchError(errorText(caught));
    } finally {
      if (token === searchRequest.current) setSearching(false);
    }
  }

  function chooseView(next: View) {
    setView(next);
    if (next === "impact") {
      setImpactRepoId((current) => current ?? selected?.repoId ?? repos[0]?.id ?? null);
    }
  }

  function openHit(hit: SystemHit) {
    const repo = repos.find((item) => item.id === hit.repoId) ?? null;
    const path = workspacePathForHit(hit, repo, agent?.workspaceDir ?? null);
    if (!path || hit.lineStart == null) return;
    onOpenFile(path, hit.lineStart, hit.lineEnd);
  }

  function openPathFor(hit: SystemHit): string | null {
    if (hit.lineStart == null) return null;
    const repo = repos.find((item) => item.id === hit.repoId) ?? null;
    return workspacePathForHit(hit, repo, agent?.workspaceDir ?? null);
  }

  function endpointValue(pick: PathPick): string {
    const id = pick.id?.trim();
    return id && /^n_[0-9a-f]{16}$/i.test(id) ? id : pick.text.trim();
  }

  function startPath(hit: SystemHit) {
    setPathFrom({ text: hit.qualifiedName || hit.id, id: hit.id });
    setPathTo({ text: "" });
    setPathResult(null);
    setFlow(null);
    setPathSelected(null);
    setPathError(null);
    setView("path");
    window.requestAnimationFrame(() => pathToInput.current?.focus());
  }

  async function tracePath() {
    const from = endpointValue(pathFrom);
    const to = endpointValue(pathTo);
    if (!systemId || !from) {
      setPathError("Pick a source first.");
      return;
    }
    if (!to) {
      await traceFlow(pathFrom);
      return;
    }
    const token = ++pathRequest.current;
    setPathBusy(true);
    setPathError(null);
    setPathResult(null);
    setFlow(null);
    setPathSelected(null);
    try {
      const result = await fid().system.path(systemId, { from, to });
      if (token !== pathRequest.current) return;
      setPathResult(result);
      setPathSelected(result.hops[0] ?? null);
    } catch (caught) {
      if (token === pathRequest.current) setPathError(errorText(caught));
    } finally {
      if (token === pathRequest.current) setPathBusy(false);
    }
  }

  async function traceFlow(source: PathPick) {
    if (!systemId) return;
    const text = source.text.trim();
    const sourceId = source.id?.trim();
    if (!text && !sourceId) {
      setPathError("Pick a source first.");
      return;
    }
    const token = ++pathRequest.current;
    setPathBusy(true);
    setPathError(null);
    setPathResult(null);
    setFlow(null);
    setPathSelected(null);
    try {
      let id = sourceId;
      if (!id) {
        const found = await fid().system.search(systemId, { query: text, limit: 1 });
        if (token !== pathRequest.current) return;
        id = found.hits[0]?.id;
        if (!id) {
          setPathError("No match for that source.");
          return;
        }
      }
      const result = await fid().system.related(systemId, {
        id,
        direction: "out",
        depth: 1,
        limit: 24,
      });
      if (token !== pathRequest.current) return;
      setFlow(result);
    } catch (caught) {
      if (token === pathRequest.current) setPathError(errorText(caught));
    } finally {
      if (token === pathRequest.current) setPathBusy(false);
    }
  }

  function followFlow(hit: SystemHit) {
    const source = { text: hit.qualifiedName || hit.id, id: hit.id };
    setPathFrom(source);
    setPathTo({ text: "" });
    setPathResult(null);
    setFlow(null);
    setPathSelected(null);
    void traceFlow(source);
  }

  async function confirmMapping(mapping: FeignMapping) {
    if (!systemId) return;
    setConfirmBusy(mapping.key);
    setPathError(null);
    try {
      await fid().system.confirmFeign(systemId, mapping.clientName, mapping.repoId);
      await refreshSystem(systemId);
      await tracePath();
    } catch (caught) {
      setPathError(errorText(caught));
    } finally {
      setConfirmBusy(null);
    }
  }

  function openImpact(repoId: string) {
    setImpactRepoId(repoId);
    setView("impact");
  }

  const headerTitle = system?.name ?? "System map";
  const pathMappings = pathResult ? feignMappings(pathResult.hops, repos) : [];

  function statusOf(repo: SystemRepoView): { tone: string; label: string; title: string } {
    if (repo.indexStatus === "error") {
      return { tone: "error", label: "Error", title: repo.lastError ?? "The last index failed." };
    }
    if (repo.indexStatus === "indexing") {
      return { tone: "indexing", label: "Indexing", title: "Reading manifests and Java files." };
    }
    if (repo.indexStatus === "missing" || !repo.indexedAt) {
      return { tone: "missing", label: "Not indexed", title: "Index this repository to search it." };
    }
    if (repo.stale) {
      return { tone: "stale", label: "Stale", title: "The repository changed since the last index." };
    }
    return {
      tone: "ready",
      label: "Ready",
      title: repo.dirty ? "The working tree has uncommitted changes." : "Up to date.",
    };
  }

  function renderCreate() {
    const first = systems.length === 0;
    return (
      <div className="system-setup">
        <span className="system-setup-icon" aria-hidden="true">
          <Boxes size={23} />
        </span>
        <h2>{first ? "Add the repositories that talk to each other" : "New system"}</h2>
        <p>
          A system is a set of local Java repositories. Add the folders once; Fid Coder reads
          manifests and source, never runs Maven or Gradle, and never calls a model.
        </p>
        <form className="system-name-form" onSubmit={(event) => void createSystem(event)}>
          <input
            autoFocus
            value={newName}
            maxLength={80}
            placeholder="Payments platform"
            aria-label="System name"
            onChange={(event) => setNewName(event.target.value)}
          />
          <button type="submit" className="btn btn-primary" disabled={creating || !newName.trim()}>
            {creating ? <Loader2 size={13} className="spin" aria-hidden="true" /> : null}
            {creating ? "Creating…" : "Create system"}
          </button>
          {first ? null : (
            <button type="button" className="btn btn-quiet" onClick={() => setCreatingNew(false)}>
              Cancel
            </button>
          )}
        </form>
        {error ? (
          <p className="system-banner is-error" role="alert">
            {error}
          </p>
        ) : null}
        <SetupSteps />
      </div>
    );
  }

  function renderRepos() {
    if (!system) return renderCreate();
    if (system.repos.length === 0) {
      return (
        <div className="system-setup">
          <span className="system-setup-icon" aria-hidden="true">
            <FolderPlus size={22} />
          </span>
          <h2>{system.name}</h2>
          <p>
            Add the local folders that call each other. The first index is free: no model call, no
            build, and no source leaves this PC.
          </p>
          <div className="system-setup-actions">
            <button
              type="button"
              className="btn btn-primary"
              disabled={adding}
              onClick={() => void addRepo()}
            >
              {adding ? <Loader2 size={13} className="spin" aria-hidden="true" /> : <FolderPlus size={13} />}
              {adding ? "Choosing…" : "Add repository"}
            </button>
            <span className="system-muted">No model calls · runs locally</span>
          </div>
          {error ? (
            <p className="system-banner is-error" role="alert">
              {error}
            </p>
          ) : null}
          <SetupSteps />
        </div>
      );
    }

    const stale = system.repos.filter((repo) => repo.stale && repo.indexStatus !== "indexing");
    const failed = system.repos.filter((repo) => repo.indexStatus === "error");
    const missing = system.repos.filter(
      (repo) => !repo.indexedAt && repo.indexStatus !== "indexing" && repo.indexStatus !== "error",
    );

    return (
      <>
        <div className="system-stats">
          <Stat value={formatCount(totals.repos)} label="Repositories" />
          <Stat value={formatCount(totals.nodes)} label="Symbols" />
          <Stat value={formatCount(totals.edges)} label="Edges" />
          <Stat value={formatCount(totals.parseErrors)} label="Parse errors" />
        </div>

        <form
          className="system-search"
          onSubmit={(event) => {
            event.preventDefault();
            void search(query);
          }}
        >
          <Search size={14} aria-hidden="true" />
          <input
            autoFocus
            value={query}
            placeholder="Find a class, method, or path:line"
            aria-label="Find a symbol"
            onChange={(event) => setQuery(event.target.value)}
          />
          <button type="submit" className="btn btn-primary" disabled={searching || !query.trim()}>
            {searching ? "Searching…" : "Search"}
          </button>
        </form>
        <p className="system-search-hint">
          Try <code>OrderService.find</code>, <code>CheckoutController.create</code>, or{" "}
          <code>PaymentController.java:54</code>.
        </p>

        {activeProgress ? (
          <p className="system-progress" role="status">
            <Loader2 size={13} className="spin" aria-hidden="true" />
            {activeProgress.phase === "file"
              ? `Indexing ${activeProgress.repoName} · ${formatCount(activeProgress.done)} of ${formatCount(activeProgress.files)} files`
              : `Indexing ${activeProgress.repoName}…`}
          </p>
        ) : indexing ? (
          <p className="system-progress" role="status">
            <Loader2 size={13} className="spin" aria-hidden="true" />
            Indexing…
          </p>
        ) : null}

        <div className="system-repo-table-wrap">
          <table className="system-repo-table">
            <thead>
              <tr>
                <th>Repository</th>
                <th>Build</th>
                <th>HEAD</th>
                <th>Indexed</th>
                <th className="system-num">Symbols</th>
                <th className="system-num">Edges</th>
                <th>Status</th>
                <th aria-label="Repository actions" />
              </tr>
            </thead>
            <tbody>
              {system.repos.map((repo) => {
                const status = statusOf(repo);
                const coordinate = [repo.groupId, repo.artifactId].filter(Boolean).join(":");
                return (
                  <tr key={repo.id}>
                    <td>
                      <div className="system-repo-name">
                        <span className={`system-repo-dot is-${status.tone}`} aria-hidden="true" />
                        {repo.name}
                      </div>
                      <div className="system-repo-meta">
                        {[coordinate || "No manifest", repo.springName].filter(Boolean).join(" · ")}
                        {repo.note ? ` · ${repo.note}` : ""}
                      </div>
                    </td>
                    <td className="system-mono">
                      {repo.build === "maven" ? "Maven" : repo.build === "gradle" ? "Gradle" : "—"}
                    </td>
                    <td className="system-mono" title={repo.headSha ?? "Not a git checkout"}>
                      {repo.headSha ? repo.headSha.slice(0, 8) : "—"}
                    </td>
                    <td
                      className="system-mono"
                      title={repo.indexedAt ? formatFullTimestamp(repo.indexedAt) : "Never indexed"}
                    >
                      {repo.indexedAt ? formatRelativeTime(repo.indexedAt) : "—"}
                    </td>
                    <td className="system-num">{formatCount(repo.nodes)}</td>
                    <td className="system-num">{formatCount(repo.edges)}</td>
                    <td>
                      <span className={`system-chip is-${status.tone}`} title={status.title}>
                        {status.label}
                      </span>
                    </td>
                    <td>
                      <div className="system-row-actions">
                        <button
                          type="button"
                          className="text-button"
                          title={`See what changed in ${repo.name}`}
                          onClick={() => openImpact(repo.id)}
                        >
                          Impact
                        </button>
                        <button
                          type="button"
                          className="desk-icon-button"
                          aria-label={`Reindex ${repo.name}`}
                          title="Reindex this repository"
                          disabled={repo.indexStatus === "indexing" || reindexing === repo.id}
                          onClick={() => void reindexRepo(repo)}
                        >
                          {reindexing === repo.id ? (
                            <Loader2 size={12} className="spin" aria-hidden="true" />
                          ) : (
                            <RefreshCw size={12} aria-hidden="true" />
                          )}
                        </button>
                        <button
                          type="button"
                          className="desk-icon-button"
                          aria-label={`Remove ${repo.name}`}
                          title="Remove this repository from the system"
                          onClick={() => setRemoveTarget(repo)}
                        >
                          <Trash2 size={12} aria-hidden="true" />
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        <div className="system-repo-foot">
          <button type="button" className="btn btn-secondary" disabled={adding} onClick={() => void addRepo()}>
            {adding ? <Loader2 size={13} className="spin" aria-hidden="true" /> : <Plus size={13} />}
            {adding ? "Choosing…" : "Add repository"}
          </button>
          <span className="system-muted">
            {totals.latestIndexedAt
              ? `Last index ${formatRelativeTime(totals.latestIndexedAt)}`
              : "Nothing indexed yet"}
          </span>
        </div>

        {stale.length > 0 ? (
          <p className="system-note" role="status">
            <Info size={13} aria-hidden="true" />
            <span>
              {stale.map((repo) => repo.name).join(", ")} changed since the last index. Queries
              answer from the old graph and label rows stale until it is reindexed.
            </span>
          </p>
        ) : null}
        {failed.length > 0 ? (
          <p className="system-note is-error" role="alert">
            <AlertTriangle size={13} aria-hidden="true" />
            <span>
              {failed.map((repo) => `${repo.name}: ${repo.lastError ?? "index failed"}`).join(" · ")}
            </span>
          </p>
        ) : null}
        {missing.length > 0 && !indexing ? (
          <p className="system-note" role="status">
            <Info size={13} aria-hidden="true" />
            <span>
              {missing.length === 1 ? "One repository is" : `${missing.length} repositories are`} not
              indexed yet. Choose Index all to build the graph.
            </span>
          </p>
        ) : null}
        {error ? (
          <p className="system-banner is-error" role="alert">
            {error}
          </p>
        ) : null}
      </>
    );
  }

  function renderSearch() {
    return (
      <>
        <form
          className="system-search"
          onSubmit={(event) => {
            event.preventDefault();
            void search(query);
          }}
        >
          <Search size={14} aria-hidden="true" />
          <input
            autoFocus
            value={query}
            placeholder="Find a class, method, or path:line"
            aria-label="Find a symbol"
            onChange={(event) => setQuery(event.target.value)}
          />
          <button type="submit" className="btn btn-primary" disabled={searching || !query.trim()}>
            {searching ? "Searching…" : "Search"}
          </button>
        </form>
        {searchError ? (
          <p className="system-banner is-error" role="alert">
            {searchError}
          </p>
        ) : null}
        {searching && !locate ? (
          <p className="system-empty-line" role="status">
            <Loader2 size={14} className="spin" aria-hidden="true" /> Searching the graph…
          </p>
        ) : locate && locate.hits.length === 0 ? (
          <p className="system-result-text">{locate.text}</p>
        ) : locate ? (
          <div className="system-search-layout">
            <section className="system-panel">
              <header className="system-panel-head">
                <span>Results · {formatCount(locate.hits.length)}</span>
                <span className={locate.stale ? "is-warn" : undefined}>
                  stale={locate.stale ? 1 : 0}
                </span>
              </header>
              {locate.hits.length === 0 ? (
                <p className="system-result-text">{locate.text}</p>
              ) : (
                <div className="system-result-list">
                  {locate.hits.map((hit) => (
                    <button
                      key={hit.id}
                      type="button"
                      className={`system-result-row ${selected?.id === hit.id ? "is-selected" : ""}`}
                      onClick={() => setSelected(hit)}
                    >
                      <span className="system-result-top">
                        <span className="system-result-name">{hit.qualifiedName}</span>
                        <Provenance value={hit.provenance} />
                      </span>
                      <span className="system-result-meta">
                        {hit.repo} · {hit.kind} · {whereOf(hit)}
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </section>
            <section className="system-panel">
              {selected ? (
                <NodeDetail
                  hit={selected}
                  relatedIn={relatedIn}
                  relatedOut={relatedOut}
                  loading={relatedLoading}
                  error={relatedError}
                  openPath={openPathFor(selected)}
                  workspaceDir={agent?.workspaceDir ?? null}
                  onSelect={setSelected}
                  onOpen={openHit}
                  onPath={startPath}
                  canOpen={(hit) => Boolean(openPathFor(hit))}
                />
              ) : (
                <p className="system-panel-empty">Choose a result to see its callers and calls.</p>
              )}
            </section>
          </div>
        ) : (
          <div className="system-empty">
            <Search size={20} aria-hidden="true" />
            <strong>Find a symbol across the system</strong>
            <span>
              Search an exact id, <code>Class#method</code>, <code>Class.method</code>, or{" "}
              <code>path:line</code>. Results carry their repo name and provenance.
            </span>
          </div>
        )}
      </>
    );
  }

  function renderPath() {
    return (
      <>
        <form
          className="system-path-form"
          onSubmit={(event) => {
            event.preventDefault();
            void tracePath();
          }}
        >
          <SymbolPicker
            systemId={systemId ?? ""}
            label="From"
            value={pathFrom}
            placeholder="Search a source class or method"
            onChange={setPathFrom}
          />
          <ArrowRight size={14} aria-hidden="true" />
          <SymbolPicker
            systemId={systemId ?? ""}
            label="To"
            value={pathTo}
            placeholder="Search a target, or leave empty"
            inputRef={pathToInput}
            onChange={setPathTo}
          />
          <button
            type="submit"
            className="btn btn-primary"
            disabled={pathBusy || !pathFrom.text.trim()}
          >
            {pathBusy ? (
              <Loader2 size={13} className="spin" aria-hidden="true" />
            ) : pathTo.text.trim() ? (
              <Route size={13} />
            ) : (
              <GitBranch size={13} />
            )}
            {pathBusy ? "Tracing…" : pathTo.text.trim() ? "Find path" : "Trace flow"}
          </button>
        </form>
        <p className="system-search-hint">
          Leave <strong>To</strong> empty to follow the calls from the source; click any call to
          continue the flow.
        </p>
        {pathError ? (
          <p className="system-banner is-error" role="alert">
            {pathError}
          </p>
        ) : null}
        {pathBusy ? (
          <p className="system-empty-line" role="status">
            <Loader2 size={14} className="spin" aria-hidden="true" /> Walking the graph…
          </p>
        ) : flow ? (
          <div className="system-panel system-flow">
            <header className="system-panel-head">
              <span>Calls from {pathFrom.text || "source"}</span>
              <span>
                {flow.hits.length} rows · stale={flow.stale ? 1 : 0}
              </span>
            </header>
            {flow.hits.length === 0 ? (
              <p className="system-result-text">{flow.text}</p>
            ) : (
              <div className="system-edge-list">
                {flow.hits.map((hit) => (
                  <div className="system-edge-row" key={hit.id}>
                    <button
                      type="button"
                      className="system-edge-main"
                      onClick={() => followFlow(hit)}
                    >
                      <span className="system-edge-name">{hit.qualifiedName}</span>
                      <span className="system-edge-meta">
                        {hit.repo} · {whereOf(hit)}
                        {hit.edgeKind ? ` · ${hit.edgeKind}` : ""}
                      </span>
                    </button>
                    <Provenance value={hit.provenance} />
                    <button
                      type="button"
                      className="desk-icon-button"
                      aria-label={`Open ${hit.qualifiedName}`}
                      title={
                        openPathFor(hit)
                          ? "Open file"
                          : "File is outside the agent workspace"
                      }
                      disabled={!openPathFor(hit)}
                      onClick={() => openHit(hit)}
                    >
                      <FileCode2 size={12} aria-hidden="true" />
                    </button>
                  </div>
                ))}
              </div>
            )}
            <p className="system-flow-hint">
              Click a call to continue the flow, or add a <strong>To</strong> target for a shortest
              path.
            </p>
          </div>
        ) : pathResult ? (
          pathResult.hops.length === 0 ? (
            <p className="system-result-text">{pathResult.text}</p>
          ) : (
            <>
              <div className="system-path-summary">
                <span className="system-chip is-resolved">{pathResult.hops.length} hops</span>
                <span className="system-chip is-name">
                  {new Set(pathResult.hops.map((hit) => hit.repo)).size} repos
                </span>
                <span className={`system-chip ${pathResult.stale ? "is-stale" : "is-resolved"}`}>
                  stale={pathResult.stale ? 1 : 0}
                </span>
                {pathMappings.length > 0 ? (
                  <span className="system-chip is-inferred">
                    {pathMappings.length} inferred
                  </span>
                ) : null}
              </div>
              <div className="system-path-flow">
                {pathResult.hops.map((hit, index) => (
                  <Fragment key={`${hit.id}-${index}`}>
                    {index > 0 ? (
                      <div className="system-path-arrow" aria-hidden="true">
                        <span>
                          {hit.edgeKind ?? "edge"}
                          {hit.provenance !== "resolved" ? ` · ${hit.provenance}` : ""}
                        </span>
                        <i />
                      </div>
                    ) : null}
                    <button
                      type="button"
                      className={`system-path-card ${pathSelected?.id === hit.id ? "is-active" : ""}`}
                      onClick={() => setPathSelected(hit)}
                    >
                      <span className="system-path-repo">{hit.repo}</span>
                      <strong>{hit.qualifiedName}</strong>
                      <span className="system-path-where">{whereOf(hit)}</span>
                      <Provenance value={hit.provenance} />
                    </button>
                  </Fragment>
                ))}
              </div>
              {pathSelected ? (
                <div className="system-path-detail">
                  <div>
                    <strong>{pathSelected.qualifiedName}</strong>
                    <span>
                      {pathSelected.repo} · {whereOf(pathSelected)}
                      {pathSelected.detail ? ` · ${pathSelected.detail}` : ""}
                    </span>
                  </div>
                  <div className="system-path-detail-actions">
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={() => {
                        setPathFrom({
                          text: pathSelected.qualifiedName || pathSelected.id,
                          id: pathSelected.id,
                        });
                        setPathTo({ text: "" });
                        setPathResult(null);
                        setFlow(null);
                        setPathSelected(null);
                        pathToInput.current?.focus();
                      }}
                    >
                      Trace from here
                    </button>
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={!openPathFor(pathSelected)}
                      title={
                        openPathFor(pathSelected)
                          ? "Open this file in the Workspace panel"
                          : "This file is in another repository or outside the agent workspace."
                      }
                      onClick={() => openHit(pathSelected)}
                    >
                      <FileCode2 size={13} aria-hidden="true" />
                      Open file
                    </button>
                  </div>
                </div>
              ) : null}
              {pathMappings.length > 0 ? (
                <div className="system-callout">
                  <Info size={14} aria-hidden="true" />
                  <div>
                    <strong>
                      {pathMappings.length === 1
                        ? "1 inferred hop"
                        : `${pathMappings.length} inferred hops`}
                      .
                    </strong>{" "}
                    Confirm a service mapping once and the edge becomes resolved.
                    <div className="system-callout-actions">
                      {pathMappings.map((mapping) => (
                        <button
                          key={mapping.key}
                          type="button"
                          className="btn btn-primary"
                          disabled={confirmBusy !== null}
                          onClick={() => void confirmMapping(mapping)}
                        >
                          {confirmBusy === mapping.key ? (
                            <Loader2 size={13} className="spin" aria-hidden="true" />
                          ) : (
                            <Check size={13} aria-hidden="true" />
                          )}
                          {confirmBusy === mapping.key
                            ? "Confirming…"
                            : `Confirm ${mapping.clientName} → ${mapping.repoName}`}
                        </button>
                      ))}
                    </div>
                  </div>
                </div>
              ) : null}
            </>
          )
        ) : (
          <div className="system-empty">
            <Route size={20} aria-hidden="true" />
            <strong>Trace a flow or a shortest path</strong>
            <span>
              Pick a source to see its calls, or add a target for the shortest path between two
              symbols. A path stops at 8 hops and names only unconfirmed provenance.
            </span>
          </div>
        )}
      </>
    );
  }

  function renderImpact() {
    const groups = impact ? groupImpactHits(impact.hits) : [];
    const changed = impact?.hits.filter((hit) => hit.detail === "changed") ?? [];
    const affected = impact ? impact.hits.filter((hit) => hit.detail !== "changed") : [];
    const affectedRepos = new Set(affected.map((hit) => hit.repo));
    const inferred = impact?.hits.filter((hit) => hit.provenance === "inferred") ?? [];
    const impactRepo = repos.find((repo) => repo.id === impactRepoId) ?? null;

    return (
      <>
        <div className="system-impact-head">
          <label className="system-impact-repo">
            <span>Repository</span>
            <select
              value={impactRepoId ?? ""}
              aria-label="Impact repository"
              onChange={(event) => setImpactRepoId(event.target.value || null)}
            >
              {repos.map((repo) => (
                <option key={repo.id} value={repo.id}>
                  {repo.name}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            className="btn btn-secondary"
            disabled={!impactRepo || impactRepo.indexStatus === "indexing"}
            title="Reindex this repository"
            onClick={() => {
              if (impactRepo) void reindexRepo(impactRepo);
            }}
          >
            <RefreshCw size={13} aria-hidden="true" />
            Reindex
          </button>
          <button
            type="button"
            className="btn btn-secondary"
            disabled={impactBusy}
            onClick={() => setImpactRevision((value) => value + 1)}
          >
            <RefreshCw size={13} aria-hidden="true" />
            Refresh
          </button>
        </div>
        <p className="system-search-hint">
          Uses the repository's uncommitted <code>git diff</code> by default. Indexing never runs
          Maven or Gradle.
        </p>
        {impactError ? (
          <p className="system-banner is-error" role="alert">
            {impactError}
          </p>
        ) : null}
        {impactBusy ? (
          <p className="system-empty-line" role="status">
            <Loader2 size={14} className="spin" aria-hidden="true" /> Reading the diff and callers…
          </p>
        ) : impact ? (
          impact.hits.length === 0 ? (
            <p className="system-result-text">{impact.text}</p>
          ) : (
            <>
              <div className="system-stats is-impact">
                <Stat value={formatCount(changed.length)} label="Changed symbols" />
                <Stat value={formatCount(affected.length)} label="Affected symbols" />
                <Stat value={formatCount(affectedRepos.size)} label="Affected repos" />
                <Stat value={formatCount(inferred.length)} label="Inferred edges" />
              </div>
              <div className="system-impact-grid">
                <section className="system-panel">
                  <header className="system-panel-head">
                    <span>Changed symbols</span>
                    <span>{formatCount(changed.length)}</span>
                  </header>
                  {changed.length === 0 ? (
                    <p className="system-panel-empty">No changed symbols.</p>
                  ) : (
                    <div className="system-impact-list">
                      {changed.map((hit) => (
                        <ImpactRow key={hit.id} hit={hit} onOpen={openHit} canOpen={Boolean(openPathFor(hit))} />
                      ))}
                    </div>
                  )}
                </section>
                <section className="system-panel">
                  <header className="system-panel-head">
                    <span>Affected symbols</span>
                    <span>{formatCount(affected.length)}</span>
                  </header>
                  {groups.filter((group) => group.affected.length > 0).length === 0 ? (
                    <p className="system-panel-empty">No inbound callers.</p>
                  ) : (
                    <div className="system-impact-list">
                      {groups
                        .filter((group) => group.affected.length > 0)
                        .map((group) => (
                          <div className="system-impact-group" key={group.repo}>
                            <div className="system-impact-group-head">
                              <span>{group.repo}</span>
                              <span>{formatCount(group.affected.length)}</span>
                            </div>
                            {group.affected.map((hit) => (
                              <ImpactRow
                                key={hit.id}
                                hit={hit}
                                onOpen={openHit}
                                canOpen={Boolean(openPathFor(hit))}
                              />
                            ))}
                          </div>
                        ))}
                    </div>
                  )}
                </section>
              </div>
              {inferred.length > 0 ? (
                <p className="system-note" role="status">
                  <Info size={13} aria-hidden="true" />
                  <span>
                    {inferred.length === 1 ? "1 inferred edge." : `${inferred.length} inferred edges.`}{" "}
                    Confirm the service mapping in Path before treating this as a complete blast
                    radius.
                  </span>
                </p>
              ) : null}
            </>
          )
        ) : (
          <div className="system-empty">
            <GitCompare size={20} aria-hidden="true" />
            <strong>See what a change can break</strong>
            <span>
              The changed symbols in the working tree and their inbound callers across the system.
            </span>
          </div>
        )}
      </>
    );
  }

  return (
    <>
      <Modal label="System map" className="system-map-modal" onClose={onClose}>
      <header className="modal-header">
        <div className="modal-head-copy">
          <div className="modal-kicker">{headerTitle}</div>
          <div className="modal-title">System map</div>
        </div>
        <div className="system-head-actions">
          {systems.length > 1 ? (
            <select
              className="system-select"
              aria-label="Choose a system"
              value={systemId ?? ""}
              onChange={(event) => {
                setCreatingNew(false);
                setSystemId(event.target.value || null);
              }}
            >
              {systems.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}
                </option>
              ))}
            </select>
          ) : null}
          {systems.length > 0 ? (
            <button
              type="button"
              className="icon-button"
              aria-label="New system"
              title="Create another system"
              onClick={() => {
                setCreatingNew(true);
                setView("repos");
              }}
            >
              <Plus size={15} />
            </button>
          ) : null}
          {system && system.repos.length > 0 ? (
            <button
              type="button"
              className="btn btn-secondary"
              disabled={indexing || indexingAll}
              onClick={() => void indexAll()}
            >
              {indexing || indexingAll ? (
                <Loader2 size={13} className="spin" aria-hidden="true" />
              ) : (
                <RefreshCw size={13} aria-hidden="true" />
              )}
              {indexing || indexingAll ? "Indexing…" : "Index all"}
            </button>
          ) : null}
          <button type="button" className="icon-button" aria-label="Close system map" onClick={onClose}>
            <X size={15} />
          </button>
        </div>
      </header>

      <div className="system-body">
        {loading ? (
          <p className="system-empty-line is-center" role="status">
            <Loader2 size={16} className="spin" aria-hidden="true" /> Reading the system map…
          </p>
        ) : loadError && systems.length === 0 ? (
          <div className="system-empty" role="alert">
            <AlertTriangle size={20} aria-hidden="true" />
            <strong>Could not read the system map</strong>
            <span>{loadError}</span>
            <button type="button" className="btn btn-secondary" onClick={() => void loadSystems()}>
              Try again
            </button>
          </div>
        ) : creatingNew || !system ? (
          renderCreate()
        ) : (
          <>
            <nav className="system-tabs" aria-label="System map views">
              {VIEWS.map((item) => {
                const Icon = item.icon;
                const unavailable = item.id !== "repos" && repos.length === 0;
                return (
                  <button
                    key={item.id}
                    type="button"
                    className={`system-tab ${view === item.id ? "is-active" : ""}`}
                    aria-pressed={view === item.id}
                    disabled={unavailable}
                    title={unavailable ? "Add a repository first." : undefined}
                    onClick={() => chooseView(item.id)}
                  >
                    <Icon size={12} aria-hidden="true" />
                    {item.label}
                  </button>
                );
              })}
            </nav>
            <div className="system-content">
              {loadError ? (
                <p className="system-banner is-error" role="alert">
                  {loadError}
                </p>
              ) : null}
              {view === "repos" ? renderRepos() : null}
              {view === "search" ? renderSearch() : null}
              {view === "path" ? renderPath() : null}
              {view === "impact" ? renderImpact() : null}
            </div>
          </>
        )}
      </div>

      </Modal>

      {removeTarget ? (
        <ConfirmDialog
          title="Remove this repository?"
          description={
            <>
              <strong>{removeTarget.name}</strong> leaves this system and its indexed symbols are
              deleted. The folder on disk and its files are not changed.
            </>
          }
          confirmLabel="Remove repository"
          busyLabel="Removing…"
          onCancel={() => setRemoveTarget(null)}
          onConfirm={removeRepo}
        />
      ) : null}
    </>
  );
}

function SetupSteps() {
  return (
    <div className="system-steps">
      <div className="system-steps-head">What happens when you index</div>
      <ol>
        <li>
          <b>1</b>
          <span>
            <strong>Read manifests</strong>
            Group, artifact, modules, and dependencies. No build execution.
          </span>
        </li>
        <li>
          <b>2</b>
          <span>
            <strong>Parse Java</strong>
            Types, methods, calls, imports, and annotations.
          </span>
        </li>
        <li>
          <b>3</b>
          <span>
            <strong>Resolve wiring</strong>
            Spring beans, Feign clients, Maven dependencies, and cross-repo keys.
          </span>
        </li>
        <li>
          <b>4</b>
          <span>
            <strong>Show health</strong>
            HEAD, uncommitted files, parse errors, and a stale badge.
          </span>
        </li>
      </ol>
      <p className="system-steps-note">
        <Info size={12} aria-hidden="true" />
        Zero tokens. Indexing is deterministic main-process work; the agent pays only when it
        queries the graph.
      </p>
    </div>
  );
}

function Stat({ value, label }: { value: string; label: string }) {
  return (
    <div className="system-stat">
      <b>{value}</b>
      <span>{label}</span>
    </div>
  );
}

function Provenance({ value }: { value: string }) {
  if (value === "resolved") return null;
  return <span className={`system-chip is-${value}`}>{value}</span>;
}

function SymbolPicker({
  systemId,
  label,
  value,
  placeholder,
  onChange,
  inputRef,
}: {
  systemId: string;
  label: "From" | "To";
  value: PathPick;
  placeholder: string;
  onChange: (next: PathPick) => void;
  inputRef?: { current: HTMLInputElement | null };
}) {
  const [hits, setHits] = useState<SystemHit[]>([]);
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [active, setActive] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const request = useRef(0);
  const timer = useRef(0);

  useEffect(() => {
    return () => {
      window.clearTimeout(timer.current);
      request.current += 1;
    };
  }, []);

  useEffect(() => {
    setHits([]);
    setOpen(false);
    setLoading(false);
    setError(null);
    setActive(0);
  }, [systemId]);

  function schedule(query: string) {
    window.clearTimeout(timer.current);
    const token = ++request.current;
    const text = query.trim();
    if (text.length < 2) {
      setHits([]);
      setOpen(false);
      setLoading(false);
      setError(null);
      return;
    }
    setLoading(true);
    setOpen(true);
    setError(null);
    timer.current = window.setTimeout(async () => {
      try {
        const result = await fid().system.search(systemId, { query: text, limit: 8 });
        if (token !== request.current) return;
        setHits(result.hits);
        setActive(0);
        setOpen(true);
      } catch (caught) {
        if (token !== request.current) return;
        setHits([]);
        setError(errorText(caught));
      } finally {
        if (token === request.current) setLoading(false);
      }
    }, 180);
  }

  function update(text: string) {
    onChange({ text });
    setActive(0);
    schedule(text);
  }

  function pick(hit: SystemHit) {
    request.current += 1;
    window.clearTimeout(timer.current);
    onChange({ text: hit.qualifiedName || hit.id, id: hit.id });
    setHits([]);
    setOpen(false);
    setLoading(false);
    setError(null);
    setActive(0);
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === "ArrowDown") {
      if (!open || hits.length === 0) return;
      event.preventDefault();
      setActive((index) => (index + 1) % hits.length);
      return;
    }
    if (event.key === "ArrowUp") {
      if (!open || hits.length === 0) return;
      event.preventDefault();
      setActive((index) => (index - 1 + hits.length) % hits.length);
      return;
    }
    if (event.key === "Escape") {
      setOpen(false);
      return;
    }
    if (event.key === "Enter" && open && hits[active]) {
      event.preventDefault();
      pick(hits[active]);
    }
  }

  return (
    <label className="system-path-picker">
      <span>{label}</span>
      <input
        ref={inputRef}
        value={value.text}
        placeholder={placeholder}
        aria-label={`Path ${label.toLowerCase()}`}
        role="combobox"
        aria-expanded={open}
        aria-autocomplete="list"
        autoComplete="off"
        onChange={(event) => update(event.target.value)}
        onFocus={() => {
          if (value.text.trim().length >= 2 && !open) schedule(value.text);
        }}
        onBlur={() => {
          window.setTimeout(() => setOpen(false), 120);
        }}
        onKeyDown={onKeyDown}
      />
      {open ? (
        <div className="system-path-menu" role="listbox" aria-label={`${label} matches`}>
          {loading ? (
            <div className="system-path-menu-state">
              <Loader2 size={12} className="spin" aria-hidden="true" /> Searching…
            </div>
          ) : error ? (
            <div className="system-path-menu-state is-error">{error}</div>
          ) : hits.length === 0 ? (
            <div className="system-path-menu-state">No matches. Try fewer words or a class name.</div>
          ) : (
            hits.map((hit, index) => (
              <button
                key={hit.id}
                type="button"
                role="option"
                aria-selected={index === active}
                className={`system-path-option ${index === active ? "is-active" : ""}`}
                onMouseDown={(event) => event.preventDefault()}
                onMouseEnter={() => setActive(index)}
                onClick={() => pick(hit)}
              >
                <span className="system-path-option-name">{hit.qualifiedName}</span>
                <span className="system-path-option-meta">
                  {hit.repo} · {hit.kind} · {whereOf(hit)}
                </span>
                <Provenance value={hit.provenance} />
              </button>
            ))
          )}
        </div>
      ) : null}
    </label>
  );
}

function whereOf(hit: SystemHit): string {
  return hit.filePath ? `${hit.filePath}:${hit.lineStart ?? 1}` : "external";
}

function NodeDetail({
  hit,
  relatedIn,
  relatedOut,
  loading,
  error,
  openPath,
  workspaceDir,
  onSelect,
  onOpen,
  onPath,
  canOpen,
}: {
  hit: SystemHit;
  relatedIn: SystemHit[];
  relatedOut: SystemHit[];
  loading: boolean;
  error: string | null;
  openPath: string | null;
  workspaceDir: string | null;
  onSelect: (hit: SystemHit) => void;
  onOpen: (hit: SystemHit) => void;
  onPath: (hit: SystemHit) => void;
  canOpen: (hit: SystemHit) => boolean;
}) {
  return (
    <div className="system-detail">
      <div className="system-detail-head">
        <div>
          <h3>{hit.qualifiedName}</h3>
          <p>
            {hit.repo} · {hit.kind} · {whereOf(hit)}
            {hit.httpMethod ? ` · ${hit.httpMethod} ${hit.httpPath ?? ""}` : ""}
          </p>
        </div>
        <Provenance value={hit.provenance} />
      </div>
      <code className="system-signature">{hit.signature || hit.kind}</code>
      <div className="system-detail-actions">
        <button
          type="button"
          className="btn btn-primary"
          disabled={!openPath}
          title={
            openPath
              ? "Open this file in the Workspace panel"
              : workspaceDir
                ? "This file is in another repository or outside the agent workspace."
                : "Set a workspace folder to open files."
          }
          onClick={() => onOpen(hit)}
        >
          <FileCode2 size={13} aria-hidden="true" />
          Open file
        </button>
        <button type="button" className="btn btn-secondary" onClick={() => onPath(hit)}>
          <Route size={13} aria-hidden="true" />
          Trace path
        </button>
      </div>
      {hit.filePath && !openPath ? (
        <p className="system-hint">
          {workspaceDir
            ? "This file is outside the agent's workspace. The Workspace panel opens one folder at a time."
            : "Set a workspace folder to open files."}
        </p>
      ) : null}
      {error ? (
        <p className="system-banner is-error" role="alert">
          {error}
        </p>
      ) : null}
      <EdgeSection
        title="Callers"
        subtitle="inbound"
        hits={relatedIn}
        loading={loading}
        onSelect={onSelect}
        onOpen={onOpen}
        canOpen={canOpen}
      />
      <EdgeSection
        title="Calls"
        subtitle="outbound"
        hits={relatedOut}
        loading={loading}
        onSelect={onSelect}
        onOpen={onOpen}
        canOpen={canOpen}
      />
    </div>
  );
}

function EdgeSection({
  title,
  subtitle,
  hits,
  loading,
  onSelect,
  onOpen,
  canOpen,
}: {
  title: string;
  subtitle: string;
  hits: SystemHit[];
  loading: boolean;
  onSelect: (hit: SystemHit) => void;
  onOpen: (hit: SystemHit) => void;
  canOpen: (hit: SystemHit) => boolean;
}) {
  return (
    <section className="system-edge-section">
      <header className="system-subhead">
        <span>{title}</span>
        <span>{subtitle}</span>
      </header>
      {loading ? (
        <p className="system-empty-line" role="status">
          <Loader2 size={12} className="spin" aria-hidden="true" /> Reading edges…
        </p>
      ) : hits.length === 0 ? (
        <p className="system-empty-line">None.</p>
      ) : (
        <div className="system-edge-list">
          {hits.map((hit) => (
            <div className="system-edge-row" key={hit.id}>
              <button type="button" className="system-edge-main" onClick={() => onSelect(hit)}>
                <span className="system-edge-name">{hit.qualifiedName}</span>
                <span className="system-edge-meta">
                  {hit.repo} · {whereOf(hit)}
                  {hit.edgeKind ? ` · ${hit.edgeKind}` : ""}
                </span>
              </button>
              <Provenance value={hit.provenance} />
              <button
                type="button"
                className="desk-icon-button"
                aria-label={`Open ${hit.qualifiedName}`}
                title={canOpen(hit) ? "Open file" : "File is outside the agent workspace"}
                disabled={!canOpen(hit)}
                onClick={() => onOpen(hit)}
              >
                <FileCode2 size={12} aria-hidden="true" />
              </button>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

function ImpactRow({
  hit,
  onOpen,
  canOpen,
}: {
  hit: SystemHit;
  onOpen: (hit: SystemHit) => void;
  canOpen: boolean;
}) {
  return (
    <div className="system-impact-row">
      <div>
        <div className="system-impact-name">{hit.qualifiedName}</div>
        <div className="system-impact-meta">
          {hit.repo} · {hit.kind} · {whereOf(hit)}
          {hit.edgeKind ? ` · ${hit.edgeKind}` : ""}
        </div>
      </div>
      <Provenance value={hit.provenance} />
      <button
        type="button"
        className="desk-icon-button"
        aria-label={`Open ${hit.qualifiedName}`}
        title={canOpen ? "Open file" : "File is outside the agent workspace"}
        disabled={!canOpen}
        onClick={() => onOpen(hit)}
      >
        <FileCode2 size={12} aria-hidden="true" />
      </button>
    </div>
  );
}

