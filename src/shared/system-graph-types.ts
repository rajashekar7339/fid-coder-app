/** Pure graph types. The renderer and preload import these; node helpers stay in system-graph.ts. */

export type NodeKind =
  | "file"
  | "class"
  | "interface"
  | "enum"
  | "record"
  | "method"
  | "constructor"
  | "field"
  | "external";

export type EdgeKind =
  | "calls"
  | "extends"
  | "implements"
  | "depends_on"
  | "injects"
  | "http_calls"
  | "reads"
  | "writes";

export type Provenance = "resolved" | "name" | "inferred" | "external";

export type BuildKind = "maven" | "gradle" | "unknown";
export type IndexStatus = "missing" | "indexing" | "ready" | "error";
export type RunStatus = "running" | "ok" | "error" | "cancelled";

export type SymbolQuery =
  | { kind: "id"; id: string }
  | { kind: "path"; path: string; line: number }
  | { kind: "member"; owner: string; name: string; params: string | null }
  | { kind: "name"; name: string };

export type GraphRow = {
  id: string;
  repo: string;
  kind: string;
  qualifiedName: string;
  filePath: string | null;
  line: number | null;
  signature: string;
  provenance: string;
  edgeKind?: string;
  detail?: string | null;
};

export type SystemRepoView = {
  id: string;
  systemId: string;
  name: string;
  root: string;
  build: BuildKind;
  groupId: string | null;
  artifactId: string | null;
  springName: string | null;
  headSha: string | null;
  dirty: boolean;
  indexedAt: string | null;
  indexStatus: IndexStatus;
  lastError: string | null;
  parserVersion: number;
  stale: boolean;
  nodes: number;
  edges: number;
  parseErrors: number;
  note: string | null;
};

export type SystemView = {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  repos: SystemRepoView[];
};

export type SystemProgress = {
  systemId: string;
  repoId: string;
  repoName: string;
  phase: "start" | "file" | "done" | "error";
  files: number;
  done: number;
  message: string;
};

export type SystemHit = {
  id: string;
  repoId: string;
  repo: string;
  kind: string;
  name: string;
  qualifiedName: string;
  filePath: string | null;
  lineStart: number | null;
  lineEnd: number | null;
  signature: string;
  provenance: string;
  httpMethod: string | null;
  httpPath: string | null;
  stale: boolean;
  edgeKind?: string;
  detail?: string | null;
};

export type SystemLocateResult = {
  text: string;
  hits: SystemHit[];
  stale: boolean;
};

export type SystemPathResult = {
  text: string;
  hops: SystemHit[];
  stale: boolean;
};

export type DiffRanges = {
  changed: Map<string, [number, number][]>;
  deleted: string[];
};

export type PathStep = {
  toId: string;
  kind: string;
  provenance: string;
  detail?: string | null;
};
