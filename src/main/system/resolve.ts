import type { EdgeKind, NodeKind, Provenance } from "../../shared/system-graph-types";
import { edgeId, externalLinkage, methodLinkage, nodeId, typeLinkage } from "./ids";
import type { JavaCall, JavaFileModel, JavaMethod, JavaType } from "./java";
import type { MavenDependency, ModuleManifest } from "./manifests";

export type DraftNode = {
  id: string;
  kind: NodeKind;
  name: string;
  qualifiedName: string;
  filePath: string | null;
  lineStart: number | null;
  lineEnd: number | null;
  signature: string;
  linkageKey: string | null;
  httpMethod: string | null;
  httpPath: string | null;
  provenance: Provenance;
};

export type DraftEdge = {
  id: string;
  fromId: string;
  toId: string;
  kind: EdgeKind;
  provenance: Provenance;
  confidence: number;
  detail: string | null;
};

export type ForeignSymbol = {
  id: string;
  repoId: string;
  kind: NodeKind;
  name: string;
  qualifiedName: string;
  linkageKey: string | null;
  httpMethod: string | null;
  httpPath: string | null;
  springName: string | null;
  groupId: string | null;
  artifactId: string | null;
  signature: string;
};

export type FeignConfirmation = {
  clientName: string;
  repoId: string;
};

export type SourceFile = {
  path: string;
  model: JavaFileModel;
};

const JAVA_LANG = new Set([
  "String",
  "Object",
  "Integer",
  "Long",
  "Boolean",
  "Double",
  "Float",
  "Short",
  "Byte",
  "Character",
  "Void",
  "Exception",
  "RuntimeException",
  "Override",
]);

const PRIMITIVES = new Set(["byte", "short", "int", "long", "float", "double", "boolean", "char", "void"]);

type TypeRec = {
  id: string;
  fqcn: string;
  simple: string;
  packageName: string;
  kind: NodeKind;
  feign: string | null;
  filePath: string;
  methods: MethodRec[];
  fields: { name: string; type: string }[];
};

type MethodRec = {
  id: string;
  name: string;
  paramTypes: string[];
  arity: number;
  httpMethod: string | null;
  httpPath: string | null;
  construct: boolean;
};

type FileCtx = {
  path: string;
  packageName: string;
  explicit: Map<string, string>;
  wildcards: string[];
  staticNames: Map<string, string>;
};

export function buildRepoGraph(input: {
  systemId: string;
  repoId: string;
  groupId: string;
  artifactId: string;
  modules: ModuleManifest[];
  dependencies: MavenDependency[];
  files: SourceFile[];
  foreign: ForeignSymbol[];
  confirmedFeign: FeignConfirmation[];
}): { nodes: DraftNode[]; edges: DraftEdge[] } {
  const nodes: DraftNode[] = [];
  const edges: DraftEdge[] = [];
  const types: TypeRec[] = [];
  const byFqcn = new Map<string, TypeRec>();
  const bySimple = new Map<string, TypeRec[]>();

  for (const file of input.files) {
    const fileNode = makeNode(input, {
      kind: "file",
      name: file.path.split("/").pop() ?? file.path,
      qualifiedName: file.path,
      filePath: file.path,
      lineStart: 1,
      lineEnd: 1,
      signature: file.path,
      linkageKey: null,
      httpMethod: null,
      httpPath: null,
      provenance: "resolved",
    });
    nodes.push(fileNode);
    for (const type of file.model.types) {
      const coords = coordinatesFor(file.path, input);
      const typeNode = makeNode(input, {
        kind: type.kind,
        name: type.name,
        qualifiedName: type.fqcn,
        filePath: file.path,
        lineStart: type.lineStart,
        lineEnd: type.lineEnd,
        signature: type.signature,
        linkageKey: typeLinkage(coords.groupId, coords.artifactId, type.fqcn),
        httpMethod: null,
        httpPath: null,
        provenance: "resolved",
      });
      nodes.push(typeNode);
      const rec: TypeRec = {
        id: typeNode.id,
        fqcn: type.fqcn,
        simple: type.name,
        packageName: file.model.packageName,
        kind: type.kind,
        feign: type.feignName,
        filePath: file.path,
        methods: [],
        fields: type.fields.map((field) => ({ name: field.name, type: field.type })),
      };
      for (const method of type.methods) {
        const paramTypes = method.params.map((param) => param.type);
        const qualified = `${type.fqcn}#${method.name}(${paramTypes.join(",")})`;
        const methodNode = makeNode(input, {
          kind: method.kind,
          name: method.name,
          qualifiedName: qualified,
          filePath: file.path,
          lineStart: method.lineStart,
          lineEnd: method.lineEnd,
          signature: method.signature,
          linkageKey: methodLinkage(coords.groupId, coords.artifactId, type.fqcn, method.name, paramTypes.join(",")),
          httpMethod: method.httpMethod,
          httpPath: method.httpPath,
          provenance: "resolved",
        });
        nodes.push(methodNode);
        rec.methods.push({
          id: methodNode.id,
          name: method.name,
          paramTypes,
          arity: method.params.length,
          httpMethod: method.httpMethod,
          httpPath: method.httpPath,
          construct: method.kind === "constructor",
        });
      }
      for (const field of type.fields) {
        nodes.push(
          makeNode(input, {
            kind: "field",
            name: field.name,
            qualifiedName: `${type.fqcn}#${field.name}`,
            filePath: file.path,
            lineStart: field.line,
            lineEnd: field.line,
            signature: `${field.type} ${field.name}`,
            linkageKey: null,
            httpMethod: null,
            httpPath: null,
            provenance: "resolved",
          }),
        );
      }
      types.push(rec);
      byFqcn.set(rec.fqcn, rec);
      const list = bySimple.get(rec.simple) ?? [];
      list.push(rec);
      bySimple.set(rec.simple, list);
    }
  }

  const local: LocalIndex = { byFqcn, bySimple, types };
  for (const file of input.files) {
    const ctx = fileContext(file);
    const fileNodeId = nodeId(input.systemId, input.repoId, "file", file.path, file.path);
    for (const type of file.model.types) {
      const rec = byFqcn.get(type.fqcn);
      if (!rec) continue;
      linkSupertypes(input, rec, type, ctx, local, edges);
      linkInjection(input, rec, type, ctx, local, edges);
      linkImports(input, fileNodeId, ctx, local, edges);
      for (const method of type.methods) {
        const methodRec = rec.methods.find((item) => item.name === method.name && sameParams(item.paramTypes, method));
        if (!methodRec) continue;
        linkCalls(input, methodRec, method, rec, ctx, local, nodes, edges);
        linkFeign(input, methodRec, rec, nodes, edges);
      }
    }
  }
  return { nodes, edges };
}

type LocalIndex = {
  byFqcn: Map<string, TypeRec>;
  bySimple: Map<string, TypeRec[]>;
  types: TypeRec[];
};

function linkSupertypes(
  input: GraphIds,
  rec: TypeRec,
  type: JavaType,
  ctx: FileCtx,
  local: LocalIndex,
  edges: DraftEdge[],
): void {
  for (const name of type.extends) {
    const target = resolveTypeName(name, ctx, local, input);
    if (target?.local) addEdge(edges, rec.id, target.local.id, "extends", target.provenance, null);
  }
  for (const name of type.implements) {
    const target = resolveTypeName(name, ctx, local, input);
    if (target?.local) addEdge(edges, rec.id, target.local.id, "implements", target.provenance, null);
  }
}

function linkInjection(
  input: GraphIds,
  rec: TypeRec,
  type: JavaType,
  ctx: FileCtx,
  local: LocalIndex,
  edges: DraftEdge[],
): void {
  if (!type.stereotype && !type.annotations.some((item) => item.name === "Autowired")) return;
  const constructors = type.methods.filter((method) => method.kind === "constructor");
  const injectable = type.stereotype ? constructors : constructors.filter((method) => method.annotations.some((item) => item.name === "Autowired"));
  for (const method of injectable) {
    for (const param of method.params) {
      const target = resolveTypeName(param.type, ctx, local, input);
      if (target?.local) addEdge(edges, rec.id, target.local.id, "injects", target.provenance, null);
      else if (target?.foreign) addEdge(edges, rec.id, target.foreign.id, "injects", target.provenance, null);
    }
  }
  for (const field of type.fields) {
    if (!type.stereotype && !field.annotations.some((item) => item.name === "Autowired")) continue;
    if (type.stereotype && !field.annotations.some((item) => item.name === "Autowired") && injectable.length > 0) continue;
    const target = resolveTypeName(field.type, ctx, local, input);
    if (target?.local) addEdge(edges, rec.id, target.local.id, "injects", target.provenance, null);
    else if (target?.foreign) addEdge(edges, rec.id, target.foreign.id, "injects", target.provenance, null);
  }
}

function linkImports(input: GraphIds, fileNodeId: string, ctx: FileCtx, local: LocalIndex, edges: DraftEdge[]): void {
  for (const fqcn of ctx.explicit.values()) {
    if (local.byFqcn.has(fqcn)) continue;
    const foreign = uniqueForeignType(input.foreign, fqcn);
    if (!foreign) continue;
    const provenance = dependsOnArtifact(input.dependencies, foreign) ? "resolved" : "name";
    addEdge(edges, fileNodeId, foreign.id, "depends_on", provenance, foreign.artifactId);
  }
}

function linkCalls(
  input: GraphIds,
  methodRec: MethodRec,
  method: JavaMethod,
  owner: TypeRec,
  ctx: FileCtx,
  local: LocalIndex,
  nodes: DraftNode[],
  edges: DraftEdge[],
): void {
  for (const call of method.calls) {
    if (call.construct) {
      linkConstruct(input, methodRec.id, call, ctx, local, edges);
      continue;
    }
    const targetType = receiverType(call, method, owner, ctx, local, input);
    if (targetType === "same") {
      const picked = pickMethods(owner, call);
      emitCallEdges(edges, methodRec.id, picked, "resolved");
      continue;
    }
    if (!targetType) continue;
    if (targetType.local) {
      const picked = pickMethods(targetType.local, call);
      emitCallEdges(edges, methodRec.id, picked, targetType.provenance === "resolved" ? "resolved" : "name");
      continue;
    }
    if (targetType.foreign) {
      const picked = pickForeign(input.foreign, targetType.foreign, call);
      if (picked.length === 1) {
        addEdge(edges, methodRec.id, picked[0].id, "calls", targetType.provenance, null);
      }
      continue;
    }
    if (targetType.unknownFqcn && !targetType.unknownFqcn.startsWith("java.") && !targetType.unknownFqcn.startsWith("javax.")) {
      const body = `${targetType.unknownFqcn}#${call.name}(${call.arity})`;
      const linkage = externalLinkage("unknown", "unknown", body);
      const external = ensureExternal(input, nodes, linkage, call.name, null, null);
      addEdge(edges, methodRec.id, external.id, "calls", "external", null);
    }
  }
}

function linkConstruct(
  input: GraphIds,
  fromId: string,
  call: JavaCall,
  ctx: FileCtx,
  local: LocalIndex,
  edges: DraftEdge[],
): void {
  const target = resolveTypeName(call.name, ctx, local, input);
  if (!target?.local && !target?.foreign) return;
  const rec = target.local;
  if (rec) {
    const constructors = rec.methods.filter((method) => method.construct && method.arity === call.arity);
    if (constructors.length === 1) addEdge(edges, fromId, constructors[0].id, "calls", target.provenance, null);
    else if (constructors.length === 0) addEdge(edges, fromId, rec.id, "depends_on", target.provenance, null);
    return;
  }
  if (target.foreign) addEdge(edges, fromId, target.foreign.id, "depends_on", target.provenance, null);
}

function linkFeign(input: GraphIds, methodRec: MethodRec, owner: TypeRec, nodes: DraftNode[], edges: DraftEdge[]): void {
  if (!owner.feign || !methodRec.httpMethod || !methodRec.httpPath) return;
  const confirmed = input.confirmedFeign.find((item) => item.clientName === owner.feign);
  const matches = input.foreign.filter(
    (symbol) =>
      symbol.kind === "method" &&
      symbol.httpMethod === methodRec.httpMethod &&
      symbol.httpPath === methodRec.httpPath &&
      symbol.repoId !== input.repoId,
  );
  const named = matches.filter((symbol) => symbol.springName === owner.feign);
  const chosen = confirmed ? matches.filter((symbol) => symbol.repoId === confirmed.repoId) : named;
  if (chosen.length !== 1) {
    const linkage = externalLinkage("unknown", "unknown", `http:${methodRec.httpMethod}:${methodRec.httpPath}`);
    const external = ensureExternal(input, nodes, linkage, methodRec.httpPath, methodRec.httpMethod, methodRec.httpPath);
    addEdge(edges, methodRec.id, external.id, "http_calls", "external", `feign:${owner.feign} ${methodRec.httpMethod} ${methodRec.httpPath}`);
    return;
  }
  const provenance: Provenance = confirmed ? "resolved" : "inferred";
  addEdge(
    edges,
    methodRec.id,
    chosen[0].id,
    "http_calls",
    provenance,
    `feign:${owner.feign} ${methodRec.httpMethod} ${methodRec.httpPath}`,
  );
}

type Found =
  | { local: TypeRec; foreign?: undefined; unknownFqcn?: undefined; provenance: Provenance }
  | { local?: undefined; foreign: ForeignSymbol; unknownFqcn?: undefined; provenance: Provenance }
  | { local?: undefined; foreign?: undefined; unknownFqcn: string; provenance: Provenance };

function receiverType(
  call: JavaCall,
  method: JavaMethod,
  owner: TypeRec,
  ctx: FileCtx,
  local: LocalIndex,
  input: GraphIds,
): Found | "same" | null {
  if (!call.receiver || call.receiver === "this") return "same";
  const field = owner.fields.find((item) => item.name === call.receiver);
  if (field) return resolveTypeName(field.type, ctx, local, input);
  const param = method.params.find((item) => item.name === call.receiver);
  if (param) return resolveTypeName(param.type, ctx, local, input);
  return resolveTypeName(call.receiver, ctx, local, input);
}

function resolveTypeName(written: string, ctx: FileCtx, local: LocalIndex, input: GraphIds): Found | null {
  const bare = written.replace(/\[\]/g, "").trim();
  if (!bare || PRIMITIVES.has(bare)) return null;
  if (bare.includes(".")) {
    const localType = local.byFqcn.get(bare);
    if (localType) return { local: localType, provenance: "resolved" };
    const foreign = uniqueForeignType(input.foreign, bare);
    if (!foreign) return { unknownFqcn: bare, provenance: "external" };
    return { foreign, provenance: foreignProvenance(input, foreign) };
  }
  const imported = ctx.explicit.get(bare);
  if (imported) return resolveTypeName(imported, ctx, local, input);
  const same = local.types.find((type) => type.packageName === ctx.packageName && type.simple === bare);
  if (same) return { local: same, provenance: "resolved" };
  for (const wildcard of ctx.wildcards) {
    const fqcn = `${wildcard}.${bare}`;
    const found = resolveTypeName(fqcn, { ...ctx, explicit: new Map(), wildcards: [] }, local, input);
    if (found) return found.provenance === "external" ? found : { ...found, provenance: "resolved" };
  }
  const localNamed = local.bySimple.get(bare) ?? [];
  if (localNamed.length === 1) return { local: localNamed[0], provenance: "name" };
  if (localNamed.length > 1) return null;
  const foreignNamed = input.foreign.filter((symbol) => symbol.name === bare && symbol.kind !== "method" && symbol.kind !== "constructor" && symbol.kind !== "field" && symbol.kind !== "external" && symbol.kind !== "file");
  if (foreignNamed.length === 1) return { foreign: foreignNamed[0], provenance: "name" };
  if (JAVA_LANG.has(bare)) return null;
  return null;
}

function foreignProvenance(input: GraphIds, foreign: ForeignSymbol): Provenance {
  return dependsOnArtifact(input.dependencies, foreign) ? "resolved" : "name";
}

function dependsOnArtifact(dependencies: MavenDependency[], foreign: ForeignSymbol): boolean {
  if (!foreign.artifactId) return false;
  return dependencies.some((dep) => dep.artifactId === foreign.artifactId && (!foreign.groupId || dep.groupId === foreign.groupId));
}

function uniqueForeignType(foreign: ForeignSymbol[], fqcn: string): ForeignSymbol | null {
  const hits = foreign.filter((symbol) => symbol.qualifiedName === fqcn && symbol.kind !== "method" && symbol.kind !== "constructor");
  return hits.length === 1 ? hits[0] : null;
}

function pickMethods(type: TypeRec, call: JavaCall): MethodRec[] {
  const same = type.methods.filter((method) => !method.construct && method.name === call.name && method.arity === call.arity);
  if (same.length <= 1) return same;
  const hinted = same.filter((method) => call.argHints.every((hint, index) => hint === null || typesCompatible(method.paramTypes[index] ?? "", hint)));
  return hinted.length === 1 ? hinted : [];
}

function pickForeign(foreign: ForeignSymbol[], type: ForeignSymbol, call: JavaCall): ForeignSymbol[] {
  return foreign.filter((symbol) => {
    if (symbol.repoId !== type.repoId || symbol.kind !== "method" || symbol.name !== call.name) return false;
    const owner = symbol.qualifiedName.split("#")[0];
    if (owner !== type.qualifiedName) return false;
    const params = paramList(symbol.qualifiedName);
    return params.length === call.arity;
  });
}

function emitCallEdges(edges: DraftEdge[], fromId: string, methods: MethodRec[], provenance: Provenance): void {
  if (methods.length !== 1) return;
  addEdge(edges, fromId, methods[0].id, "calls", provenance, null);
}

function ensureExternal(
  input: GraphIds,
  nodes: DraftNode[],
  linkage: string,
  name: string,
  httpMethod: string | null,
  httpPath: string | null,
): DraftNode {
  const existing = nodes.find((node) => node.kind === "external" && node.linkageKey === linkage);
  if (existing) return existing;
  const node = makeNode(input, {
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
  });
  nodes.push(node);
  return node;
}

function sameParams(paramTypes: string[], method: JavaMethod): boolean {
  if (paramTypes.length !== method.params.length) return false;
  return paramTypes.every((type, index) => type === method.params[index]?.type);
}

function paramList(qualified: string): string[] {
  const match = /\((.*)\)$/.exec(qualified);
  if (!match || !match[1]) return [];
  return match[1].split(",").filter(Boolean);
}

function typesCompatible(written: string, hint: string): boolean {
  if (written === hint) return true;
  if ((written === "long" || written === "Long") && hint === "long") return true;
  if ((written === "int" || written === "Integer") && (hint === "int" || hint === "long")) return true;
  if (written === "String" && hint === "java.lang.String") return true;
  if (written === "java.lang.String" && hint === "java.lang.String") return true;
  return written.endsWith(`.${hint}`) || hint.endsWith(`.${written}`);
}

function fileContext(file: SourceFile): FileCtx {
  const explicit = new Map<string, string>();
  const wildcards: string[] = [];
  const staticNames = new Map<string, string>();
  for (const item of file.model.imports) {
    if (item.wildcard) {
      wildcards.push(item.fqcn);
      continue;
    }
    const simple = item.fqcn.split(".").pop() ?? item.fqcn;
    if (item.staticImport) staticNames.set(simple, item.fqcn);
    else explicit.set(simple, item.fqcn);
  }
  return { path: file.path, packageName: file.model.packageName, explicit, wildcards, staticNames };
}

function coordinatesFor(filePath: string, input: { groupId: string; artifactId: string; modules: ModuleManifest[] }): {
  groupId: string;
  artifactId: string;
} {
  const matches = input.modules
    .filter((module) => module.dir && (filePath === module.dir || filePath.startsWith(`${module.dir}/`)))
    .sort((a, b) => b.dir.length - a.dir.length);
  const module = matches[0];
  if (!module) return { groupId: input.groupId || "unknown", artifactId: input.artifactId || "unknown" };
  return { groupId: module.groupId || input.groupId || "unknown", artifactId: module.artifactId || input.artifactId || "unknown" };
}

type GraphIds = {
  systemId: string;
  repoId: string;
  dependencies: MavenDependency[];
  foreign: ForeignSymbol[];
  confirmedFeign: FeignConfirmation[];
};

function makeNode(
  input: { systemId: string; repoId: string },
  fields: Omit<DraftNode, "id">,
): DraftNode {
  return {
    id: nodeId(input.systemId, input.repoId, fields.kind, fields.qualifiedName, fields.filePath ?? ""),
    ...fields,
  };
}

function addEdge(
  edges: DraftEdge[],
  fromId: string,
  toId: string,
  kind: EdgeKind,
  provenance: Provenance,
  detail: string | null,
): void {
  if (!fromId || !toId || fromId === toId && kind !== "calls") return;
  const id = edgeId(fromId, kind, toId);
  if (edges.some((edge) => edge.id === id)) return;
  edges.push({
    id,
    fromId,
    toId,
    kind,
    provenance,
    confidence: provenance === "resolved" ? 1 : provenance === "inferred" ? 0.6 : 0.4,
    detail,
  });
}
