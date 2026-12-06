import { randomUUID } from "node:crypto";
import fs from "fs";
import path from "path";
import {
  MAX_JAVA_FILES,
  PARSER_VERSION,
  YIELD_EVERY_FILES,
  isNodeKind,
  type SystemProgress,
} from "../../shared/system-graph";
import { edgeId, externalLinkage, nodeId, sha1 } from "./ids";
import type { AppDatabase, GraphEdgeWrite, GraphNodeWrite, RepoRecord } from "../db";
import { logInfo, logWarn } from "../log";
import { SKIP_DIR_NAMES, relativeInside, resolveInside } from "../../tools/workspace";
import { gitSnapshot, type GitSnap } from "./freshness";
import type { JavaFileModel } from "./java";
import { parseJava } from "./java";
import { readRepoManifest, type RepoManifest } from "./manifests";
import { buildRepoGraph, type ForeignSymbol } from "./resolve";

const MAX_SOURCE_BYTES = 1_000_000;

const MANIFEST_FILES = [
  "pom.xml",
  "build.gradle",
  "build.gradle.kts",
  "settings.gradle",
  "settings.gradle.kts",
  "src/main/resources/application.properties",
  "src/main/resources/application.yml",
  "src/main/resources/application.yaml",
];

export async function indexRepository(
  db: AppDatabase,
  input: {
    repoId: string;
    force: boolean;
    signal: AbortSignal;
    stillCurrent: () => boolean;
    onProgress?: (progress: SystemProgress) => void;
  },
): Promise<string[]> {
  const repo = db.repoById(input.repoId);
  if (!repo || input.signal.aborted || !input.stillCurrent()) return [];
  const manifest = readRepoManifest(repo.root);
  const snap = await gitSnapshot(repo.root);
  if (!input.force && canSkip(db, repo, manifest, snap)) return [];
  const parserStale = repo.parserVersion !== PARSER_VERSION;
  const startedAt = new Date().toISOString();
  const runId = randomUUID();
  db.setRepoStatus(repo.id, "indexing", null);
  db.startIndexRun({ id: runId, repoId: repo.id, startedAt });
  const startedMs = Date.now();
  input.onProgress?.({
    systemId: repo.systemId,
    repoId: repo.id,
    repoName: repo.name,
    phase: "start",
    files: 0,
    done: 0,
    message: repo.name,
  });
  try {
    const javaPaths = walkJava(repo.root);
    if (javaPaths.length > MAX_JAVA_FILES) {
      logWarn(
        `system index repo=${repo.name} files=${javaPaths.length} parsing on the main process; worker threads are not enabled yet`,
      );
    }
    const parsed: { path: string; model: JavaFileModel }[] = [];
    const fileRows: { path: string; hash: string; bytes: number }[] = [];
    let parseErrors = 0;
    for (let index = 0; index < javaPaths.length; index += 1) {
      if (index > 0 && index % YIELD_EVERY_FILES === 0) {
        await new Promise((resolve) => setImmediate(resolve));
        if (input.signal.aborted || !input.stillCurrent()) {
          cancelRun(db, repo, runId, startedAt, input.stillCurrent());
          return [];
        }
      }
      const relative = javaPaths[index];
      input.onProgress?.({
        systemId: repo.systemId,
        repoId: repo.id,
        repoName: repo.name,
        phase: "file",
        files: javaPaths.length,
        done: index + 1,
        message: relative,
      });
      try {
        const absolute = resolveInside(repo.root, relative);
        const stat = fs.statSync(absolute);
        if (!stat.isFile() || stat.size > MAX_SOURCE_BYTES) {
          parseErrors += 1;
          continue;
        }
        const source = fs.readFileSync(absolute, "utf8");
        const model = await parseJava(source);
        if (model.parseError) {
          parseErrors += 1;
          continue;
        }
        parsed.push({ path: relative, model });
        fileRows.push({ path: relative, hash: sha1(source), bytes: Buffer.byteLength(source) });
      } catch {
        parseErrors += 1;
      }
    }
    if (input.signal.aborted || !input.stillCurrent()) {
      cancelRun(db, repo, runId, startedAt, input.stillCurrent());
      return [];
    }
    const graph = buildRepoGraph({
      systemId: repo.systemId,
      repoId: repo.id,
      groupId: manifest.groupId,
      artifactId: manifest.artifactId,
      modules: manifest.modules,
      dependencies: manifest.dependencies,
      files: parsed,
      foreign: foreignSymbols(db, repo),
      confirmedFeign: db.listFeignConfirmations(repo.systemId),
    });
    const follow = db.commitGraph({
      systemId: repo.systemId,
      repoId: repo.id,
      files: [...fileRows, ...readManifestFiles(repo.root, manifest)],
      nodes: graph.nodes.map((node) => ({ ...node, repoId: repo.id })),
      edges: graph.edges,
      repo: {
        headSha: snap.head,
        dirty: snap.dirty,
        build: manifest.build,
        groupId: manifest.groupId || null,
        artifactId: manifest.artifactId || null,
        springName: manifest.springName,
        parserVersion: PARSER_VERSION,
      },
      run: {
        id: runId,
        files: javaPaths.length,
        nodes: graph.nodes.length,
        edges: graph.edges.length,
        parseErrors,
        startedAt,
        error: null,
      },
    });
    healSystem(db, repo.systemId);
    logInfo(
      `system index repo=${repo.name} files=${javaPaths.length} nodes=${graph.nodes.length} edges=${graph.edges.length} parseErrors=${parseErrors} ms=${Date.now() - startedMs}`,
    );
    input.onProgress?.({
      systemId: repo.systemId,
      repoId: repo.id,
      repoName: repo.name,
      phase: "done",
      files: javaPaths.length,
      done: javaPaths.length,
      message: repo.name,
    });
    if (parserStale) {
      for (const other of db.listSystemRepos(repo.systemId)) {
        if (other.id !== repo.id) follow.push(other.id);
      }
    }
    return [...new Set(follow)];
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    db.finishIndexRun({
      id: runId,
      status: "error",
      files: 0,
      nodes: 0,
      edges: 0,
      parseErrors: 0,
      startedAt,
      error: message.slice(0, 400),
    });
    if (input.stillCurrent()) db.setRepoStatus(repo.id, "error", message.slice(0, 400));
    input.onProgress?.({
      systemId: repo.systemId,
      repoId: repo.id,
      repoName: repo.name,
      phase: "error",
      files: 0,
      done: 0,
      message: message.slice(0, 200),
    });
    logWarn(`system index repo=${repo.name} error=${message}`);
    throw error;
  }
}

/** Rebuild cross-repo Feign and Maven edges after a repository write. Index order does not matter. */
export function healSystem(db: AppDatabase, systemId: string): void {
  const repos = db.listSystemRepos(systemId);
  const repoById = new Map(repos.map((repo) => [repo.id, repo]));
  const nodes = db.nodesForSystem(systemId);
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const confirmations = db.listFeignConfirmations(systemId);
  const manifests = new Map(repos.map((repo) => [repo.id, readRepoManifest(repo.root)]));
  const httpNodes: GraphNodeWrite[] = [];
  const httpEdges: GraphEdgeWrite[] = [];
  const feignTypes = nodes.filter((node) => node.signature.startsWith("feign:"));
  const httpMethods = nodes.filter((node) => node.kind === "method" && node.httpMethod && node.httpPath);
  for (const type of feignTypes) {
    const clientName = type.signature.slice("feign:".length);
    const confirmed = confirmations.find((item) => item.clientName === clientName);
    const owned = httpMethods.filter(
      (method) => method.repoId === type.repoId && method.qualifiedName.startsWith(`${type.qualifiedName}#`),
    );
    for (const method of owned) {
      const matches = httpMethods.filter(
        (candidate) =>
          candidate.repoId !== type.repoId &&
          candidate.httpMethod === method.httpMethod &&
          candidate.httpPath === method.httpPath,
      );
      const named = matches.filter((candidate) => repoById.get(candidate.repoId)?.springName === clientName);
      const chosen = confirmed ? matches.filter((candidate) => candidate.repoId === confirmed.repoId) : named;
      const detail = `feign:${clientName} ${method.httpMethod} ${method.httpPath}`;
      if (chosen.length === 1) {
        const provenance = confirmed ? "resolved" : "inferred";
        httpEdges.push({
          id: edgeId(method.id, "http_calls", chosen[0].id),
          fromId: method.id,
          toId: chosen[0].id,
          kind: "http_calls",
          provenance,
          confidence: provenance === "resolved" ? 1 : 0.6,
          detail,
        });
        continue;
      }
      const linkage = externalLinkage("unknown", "unknown", `http:${method.httpMethod}:${method.httpPath}`);
      const external = externalNode(systemId, type.repoId, linkage, method.httpPath ?? linkage, method.httpMethod, method.httpPath);
      httpNodes.push(external);
      httpEdges.push({
        id: edgeId(method.id, "http_calls", external.id),
        fromId: method.id,
        toId: external.id,
        kind: "http_calls",
        provenance: "external",
        confidence: 0.4,
        detail,
      });
    }
  }
  const retargets: { id: string; fromId: string; toId: string; kind: string; provenance: string; confidence: number }[] = [];
  for (const edge of db.edgesByKind(systemId, "calls")) {
    const target = byId.get(edge.toId);
    const source = byId.get(edge.fromId);
    if (!target || !source || target.kind !== "external" || !target.linkageKey) continue;
    const parsed = parseExternalMethod(target.linkageKey);
    if (!parsed) continue;
    const candidates = nodes.filter((node) => {
      if (node.kind !== "method" || node.name !== parsed.name) return false;
      if (node.qualifiedName.split("#")[0] !== parsed.fqcn) return false;
      return paramCount(node.qualifiedName) === parsed.arity;
    });
    if (candidates.length !== 1) continue;
    const targetRepo = repoById.get(candidates[0].repoId);
    const manifest = manifests.get(source.repoId);
    const depends = Boolean(
      manifest &&
        targetRepo?.artifactId &&
        manifest.dependencies.some(
          (dep) => dep.artifactId === targetRepo.artifactId && (!targetRepo.groupId || dep.groupId === targetRepo.groupId),
        ),
    );
    retargets.push({
      id: edge.id,
      fromId: edge.fromId,
      toId: candidates[0].id,
      kind: "calls",
      provenance: depends ? "resolved" : "name",
      confidence: depends ? 1 : 0.4,
    });
  }
  const seen = new Set<string>();
  db.healWrite({
    systemId,
    nodes: httpNodes.filter((node) => (seen.has(node.id) ? false : (seen.add(node.id), true))),
    edges: httpEdges,
    retargets,
  });
}

function canSkip(db: AppDatabase, repo: RepoRecord, manifest: RepoManifest, snap: GitSnap): boolean {
  if (!repo.indexedAt || repo.parserVersion !== PARSER_VERSION) return false;
  if (repo.headSha !== snap.head || repo.dirty !== snap.dirty) return false;
  const current = readManifestFiles(repo.root, manifest);
  const tracked = db.fileHashes(repo.id);
  for (const file of current) {
    if (tracked.get(file.path) !== file.hash) return false;
  }
  for (const filePath of tracked.keys()) {
    if (isManifestPath(filePath) && !current.some((file) => file.path === filePath)) return false;
  }
  return true;
}

function cancelRun(db: AppDatabase, repo: RepoRecord, runId: string, startedAt: string, stillCurrent: boolean): void {
  db.finishIndexRun({
    id: runId,
    status: "cancelled",
    files: 0,
    nodes: 0,
    edges: 0,
    parseErrors: 0,
    startedAt,
    error: "cancelled",
  });
  if (stillCurrent) db.setRepoStatus(repo.id, repo.indexedAt ? "ready" : "error", repo.indexedAt ? null : "cancelled");
}

function foreignSymbols(db: AppDatabase, repo: RepoRecord): ForeignSymbol[] {
  const owners = new Map(db.listSystemRepos(repo.systemId).map((item) => [item.id, item]));
  const symbols: ForeignSymbol[] = [];
  for (const node of db.nodesForSystem(repo.systemId)) {
    if (node.repoId === repo.id || !isNodeKind(node.kind)) continue;
    if (node.kind === "file" || node.kind === "field" || node.kind === "external") continue;
    const owner = owners.get(node.repoId);
    symbols.push({
      id: node.id,
      repoId: node.repoId,
      kind: node.kind,
      name: node.name,
      qualifiedName: node.qualifiedName,
      linkageKey: node.linkageKey,
      httpMethod: node.httpMethod,
      httpPath: node.httpPath,
      springName: owner?.springName ?? null,
      groupId: owner?.groupId ?? null,
      artifactId: owner?.artifactId ?? null,
      signature: node.signature,
    });
  }
  return symbols;
}

function externalNode(
  systemId: string,
  repoId: string,
  linkage: string,
  name: string,
  httpMethod: string | null,
  httpPath: string | null,
): GraphNodeWrite {
  return {
    id: nodeId(systemId, repoId, "external", linkage, ""),
    repoId,
    kind: "external",
    name,
    qualifiedName: linkage,
    filePath: null,
    lineStart: null,
    lineEnd: null,
    signature: linkage,
    linkageKey: linkage,
    httpMethod,
    httpPath,
    provenance: "external",
  };
}

function parseExternalMethod(linkage: string): { fqcn: string; name: string; arity: number } | null {
  if (!linkage.startsWith("maven:")) return null;
  const body = linkage.split(":").slice(3).join(":");
  const match = /^(.*)#([^(]+)\((\d+)\)$/.exec(body);
  if (!match) return null;
  return { fqcn: match[1], name: match[2], arity: Number(match[3]) };
}

function paramCount(qualified: string): number {
  const match = /\(([^)]*)\)$/.exec(qualified);
  if (!match || !match[1]) return 0;
  return match[1].split(",").filter(Boolean).length;
}

function walkJava(root: string): string[] {
  const found: string[] = [];
  const visit = (dir: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const absolute = path.join(dir, entry.name);
      const relative = relativeInside(root, absolute);
      if (entry.isDirectory()) {
        if (SKIP_DIR_NAMES.has(entry.name)) continue;
        if (relative === "src/test/java" || relative.startsWith("src/test/java/")) continue;
        visit(absolute);
        continue;
      }
      if (entry.isFile() && entry.name.endsWith(".java")) found.push(relative);
    }
  };
  visit(root);
  found.sort();
  return found;
}

function readManifestFiles(root: string, manifest: RepoManifest): { path: string; hash: string; bytes: number }[] {
  const relativePaths = [...MANIFEST_FILES];
  for (const module of manifest.modules) {
    const dir = module.dir.replace(/\\/g, "/").replace(/\/$/, "");
    relativePaths.push(
      `${dir}/pom.xml`,
      `${dir}/src/main/resources/application.properties`,
      `${dir}/src/main/resources/application.yml`,
      `${dir}/src/main/resources/application.yaml`,
    );
  }
  const files: { path: string; hash: string; bytes: number }[] = [];
  for (const relative of relativePaths) {
    try {
      const absolute = resolveInside(root, relative);
      if (!fs.existsSync(absolute) || !fs.statSync(absolute).isFile()) continue;
      const source = fs.readFileSync(absolute);
      files.push({ path: relative.replace(/\\/g, "/"), hash: sha1(source.toString("utf8")), bytes: source.length });
    } catch {
      // A manifest path that escapes the root is ignored.
    }
  }
  return files;
}

function isManifestPath(filePath: string): boolean {
  return MANIFEST_FILES.some((name) => filePath === name || filePath.endsWith(`/${name}`));
}
