import fs from "fs";
import path from "path";
import Parser from "web-tree-sitter";

export type JavaAnnotation = {
  name: string;
  values: Record<string, string>;
  /** True when an argument was present but was not a string or a known HTTP verb. */
  unresolved: boolean;
};

export type JavaParam = {
  name: string;
  type: string;
};

export type JavaCall = {
  receiver: string | null;
  name: string;
  arity: number;
  line: number;
  argHints: (string | null)[];
  construct: boolean;
};

export type JavaField = {
  name: string;
  type: string;
  line: number;
  annotations: JavaAnnotation[];
};

export type JavaMethod = {
  kind: "method" | "constructor";
  name: string;
  lineStart: number;
  lineEnd: number;
  signature: string;
  returnType: string;
  params: JavaParam[];
  annotations: JavaAnnotation[];
  calls: JavaCall[];
  httpMethod: string | null;
  httpPath: string | null;
};

export type JavaType = {
  kind: "class" | "interface" | "enum" | "record";
  name: string;
  fqcn: string;
  lineStart: number;
  lineEnd: number;
  signature: string;
  extends: string[];
  implements: string[];
  annotations: JavaAnnotation[];
  feignName: string | null;
  stereotype: boolean;
  fields: JavaField[];
  methods: JavaMethod[];
};

export type JavaImport = {
  fqcn: string;
  wildcard: boolean;
  staticImport: boolean;
};

export type JavaFileModel = {
  packageName: string;
  imports: JavaImport[];
  types: JavaType[];
  parseError: boolean;
};

type SyntaxNode = Parser.SyntaxNode;

const VERBS: Record<string, string> = {
  GetMapping: "GET",
  PostMapping: "POST",
  PutMapping: "PUT",
  DeleteMapping: "DELETE",
  PatchMapping: "PATCH",
};

const STEREOTYPES = new Set(["Service", "Component", "Repository", "RestController", "Controller"]);

let ready: Promise<Parser> | null = null;

export function treeSitterDir(): string {
  const packaged = process.resourcesPath ? path.join(process.resourcesPath, "tree-sitter") : "";
  if (packaged && fs.existsSync(path.join(packaged, "tree-sitter-java.wasm"))) return packaged;
  const compiled = compiledAssetDir();
  if (compiled && fs.existsSync(path.join(compiled, "tree-sitter-java.wasm"))) return compiled;
  return path.resolve(process.cwd(), "assets/tree-sitter");
}

/** Compiled output lives in `dist/main/system`. Unit tests load this file as ESM, where `__dirname` is absent. */
function compiledAssetDir(): string | null {
  try {
    return path.resolve(__dirname, "../../../assets/tree-sitter");
  } catch {
    return null;
  }
}

async function parser(): Promise<Parser> {
  if (!ready) {
    ready = (async () => {
      const dir = treeSitterDir();
      await Parser.init({
        locateFile: (file: string) => path.join(dir, file),
      });
      const language = await Parser.Language.load(path.join(dir, "tree-sitter-java.wasm"));
      const instance = new Parser();
      instance.setLanguage(language);
      return instance;
    })();
  }
  return ready;
}

export async function parseJava(source: string): Promise<JavaFileModel> {
  const tree = (await parser()).parse(source);
  const root = tree.rootNode;
  let packageName = "";
  const imports: JavaImport[] = [];
  const types: JavaType[] = [];
  for (const child of named(root)) {
    if (child.type === "package_declaration") {
      const scoped = named(child).find((node) => node.type === "scoped_identifier" || node.type === "identifier");
      packageName = scoped?.text ?? "";
    } else if (child.type === "import_declaration") {
      const parsed = parseImport(child.text);
      if (parsed) imports.push(parsed);
    } else if (isType(child)) {
      types.push(...parseTypes(child, packageName, ""));
    }
  }
  tree.delete();
  return { packageName, imports, types, parseError: root.hasError };
}

function parseTypes(node: SyntaxNode, packageName: string, outer: string): JavaType[] {
  const kind = kindOf(node);
  const name = node.childForFieldName("name")?.text ?? "";
  const fqcn = [packageName, outer, name].filter(Boolean).join(".");
  const annotations = readAnnotations(node);
  const classPath = httpOf(annotations, null).path;
  const body = node.childForFieldName("body");
  const fields: JavaField[] = [];
  const methods: JavaMethod[] = [];
  const nested: JavaType[] = [];
  if (body) {
    for (const child of named(body)) {
      if (child.type === "field_declaration") fields.push(...parseFields(child));
      else if (child.type === "method_declaration" || child.type === "constructor_declaration") {
        methods.push(parseMethod(child, classPath));
      } else if (isType(child)) {
        nested.push(...parseTypes(child, packageName, [outer, name].filter(Boolean).join(".")));
      }
    }
  }
  const feign = feignName(annotations);
  const type: JavaType = {
    kind,
    name,
    fqcn,
    lineStart: lineOf(node),
    lineEnd: lineEnd(node),
    signature: feign ? `feign:${feign}` : `${kind} ${name}`,
    extends: typeList(node.childForFieldName("superclass") ?? childOfType(node, "extends_interfaces")),
    implements: typeList(node.childForFieldName("interfaces") ?? node.childForFieldName("super_interfaces")),
    annotations,
    feignName: feign,
    stereotype: annotations.some((item) => STEREOTYPES.has(item.name)),
    fields,
    methods,
  };
  return [type, ...nested];
}

function parseMethod(node: SyntaxNode, classPath: string | null): JavaMethod {
  const kind = node.type === "constructor_declaration" ? "constructor" : "method";
  const name = node.childForFieldName("name")?.text ?? "";
  const returnType = kind === "constructor" ? name : (node.childForFieldName("type")?.text ?? "void");
  const params = parseParams(node.childForFieldName("parameters"));
  const annotations = readAnnotations(node);
  const http = httpOf(annotations, classPath);
  const calls: JavaCall[] = [];
  const body = node.childForFieldName("body");
  if (body && !node.hasError) collectCalls(body, calls);
  const paramText = params.map((param) => param.type).join(", ");
  const signature = kind === "constructor" ? `${name}(${paramText})` : `${name}(${paramText}): ${stripGeneric(returnType)}`;
  return {
    kind,
    name,
    lineStart: lineOf(node),
    lineEnd: lineEnd(node),
    signature,
    returnType,
    params,
    annotations,
    calls,
    httpMethod: http.method,
    httpPath: http.path,
  };
}

function parseFields(node: SyntaxNode): JavaField[] {
  const type = node.childForFieldName("type")?.text ?? "";
  const annotations = readAnnotations(node);
  const fields: JavaField[] = [];
  for (const child of named(node)) {
    if (child.type !== "variable_declarator") continue;
    const name = child.childForFieldName("name")?.text ?? child.text;
    fields.push({ name, type: stripGeneric(type), line: lineOf(child), annotations });
  }
  return fields;
}

function parseParams(node: SyntaxNode | null): JavaParam[] {
  if (!node) return [];
  const params: JavaParam[] = [];
  for (const child of named(node)) {
    if (child.type !== "formal_parameter" && child.type !== "spread_parameter") continue;
    const type = child.childForFieldName("type")?.text ?? "";
    const name = child.childForFieldName("name")?.text ?? "";
    if (name) params.push({ name, type: stripGeneric(type) });
  }
  return params;
}

function collectCalls(node: SyntaxNode, into: JavaCall[]): void {
  if (isType(node)) return;
  if (node.type === "method_invocation" || node.type === "object_creation_expression") {
    const construct = node.type === "object_creation_expression";
    const nameNode = construct ? node.childForFieldName("type") : node.childForFieldName("name");
    const name = simpleName(nameNode?.text ?? "");
    const args = node.childForFieldName("arguments");
    const argNodes = args ? named(args) : [];
    if (name) {
      into.push({
        receiver: construct ? null : receiverName(node.childForFieldName("object")),
        name,
        arity: argNodes.length,
        line: lineOf(node),
        argHints: argNodes.map((arg) => argHint(arg.text)),
        construct,
      });
    }
  }
  for (const child of named(node)) collectCalls(child, into);
}

function receiverName(object: SyntaxNode | null): string | null {
  if (!object) return null;
  if (object.type === "this") return "this";
  if (object.type === "identifier") return object.text;
  if (object.type === "field_access") {
    const field = object.childForFieldName("field")?.text;
    const inner = object.childForFieldName("object");
    if (inner?.type === "this" && field) return field;
    return object.text;
  }
  return object.text;
}

function argHint(text: string): string | null {
  const value = text.trim();
  if (/^"(?:[^"\\]|\\.)*"$/.test(value)) return "java.lang.String";
  if (/^\d[\d_]*[lL]$/.test(value)) return "long";
  if (/^\d[\d_]*$/.test(value)) return "int";
  if (/^\d[\d_]*\.\d[\d_]*[fF]?$/.test(value)) return "double";
  if (value === "true" || value === "false") return "boolean";
  return null;
}

/** This grammar does not expose `modifiers` as a field, so the node is found by type. */
function modifiersOf(node: SyntaxNode): SyntaxNode | null {
  return named(node).find((child) => child.type === "modifiers") ?? node.childForFieldName("modifiers");
}

function readAnnotations(node: SyntaxNode): JavaAnnotation[] {
  const mods = modifiersOf(node);
  if (!mods) return [];
  const annotations: JavaAnnotation[] = [];
  for (const child of named(mods)) {
    if (child.type !== "annotation" && child.type !== "marker_annotation") continue;
    const raw = child.childForFieldName("name")?.text ?? "";
    const name = simpleName(raw);
    const list = child.childForFieldName("arguments");
    const values = readAnnotationValues(list);
    const sawArgument = Boolean(list && named(list).length > 0);
    annotations.push({ name, values, unresolved: sawArgument && Object.keys(values).length === 0 });
  }
  return annotations;
}

function readAnnotationValues(list: SyntaxNode | null): Record<string, string> {
  const values: Record<string, string> = {};
  if (!list) return values;
  for (const child of named(list)) {
    if (child.type === "string_literal") {
      const text = unquote(child.text);
      if (text !== null) values.value = text;
    } else if (child.type === "element_value_pair") {
      const key = child.childForFieldName("key")?.text ?? "";
      const literal = literalValue(child.childForFieldName("value"));
      if (key && literal !== null) values[key] = literal;
    }
  }
  return values;
}

function literalValue(node: SyntaxNode | null): string | null {
  if (!node) return null;
  if (node.type === "string_literal") return unquote(node.text);
  if (node.type === "field_access") {
    const field = node.childForFieldName("field")?.text ?? "";
    return ["GET", "POST", "PUT", "DELETE", "PATCH"].includes(field) ? field : null;
  }
  if (node.type === "identifier" && ["GET", "POST", "PUT", "DELETE", "PATCH"].includes(node.text)) return node.text;
  return null;
}

function httpOf(annotations: JavaAnnotation[], classPath: string | null): { method: string | null; path: string | null } {
  for (const annotation of annotations) {
    const verb = VERBS[annotation.name];
    if (!verb) continue;
    if (annotation.unresolved) return { method: verb, path: null };
    const extra = annotation.values.path ?? annotation.values.value ?? "";
    return { method: verb, path: joinHttp(classPath, extra) };
  }
  const mapping = annotations.find((item) => item.name === "RequestMapping");
  if (!mapping) return { method: null, path: null };
  if (mapping.unresolved) return { method: mapping.values.method ?? null, path: null };
  const extra = mapping.values.path ?? mapping.values.value ?? "";
  return { method: mapping.values.method ?? null, path: joinHttp(classPath, extra) };
}

function feignName(annotations: JavaAnnotation[]): string | null {
  const annotation = annotations.find((item) => item.name === "FeignClient");
  if (!annotation) return null;
  return annotation.values.name ?? annotation.values.value ?? null;
}

function joinHttp(base: string | null, extra: string): string | null {
  const left = base ? normalizePath(base) : "";
  const right = extra ? normalizePath(extra) : "";
  if (!left && !right) return null;
  if (!right) return left || null;
  if (!left) return right;
  return normalizePath(`${left}/${right}`);
}

function normalizePath(value: string): string {
  let pathValue = value.trim();
  if (!pathValue.startsWith("/")) pathValue = `/${pathValue}`;
  pathValue = pathValue.replace(/\/+/g, "/");
  if (pathValue.length > 1 && pathValue.endsWith("/")) pathValue = pathValue.slice(0, -1);
  return pathValue;
}

function childOfType(node: SyntaxNode, type: string): SyntaxNode | null {
  return named(node).find((child) => child.type === type) ?? null;
}

function typeList(node: SyntaxNode | null): string[] {
  if (!node) return [];
  const list = node.type === "type_list" ? node : childOfType(node, "type_list");
  if (list) return named(list).map((child) => stripGeneric(child.text));
  const types = named(node).filter((child) => child.type !== "modifiers");
  if (types.length > 0 && node.type !== "type_identifier" && node.type !== "generic_type" && node.type !== "scoped_type_identifier") {
    return types.map((child) => stripGeneric(child.text));
  }
  return [stripGeneric(node.text)];
}

function parseImport(text: string): JavaImport | null {
  const match = /^import\s+(static\s+)?([\w.]+?)(?:\.\*)?\s*;/.exec(text.trim());
  if (!match) return null;
  return {
    staticImport: Boolean(match[1]),
    wildcard: text.includes(".*"),
    fqcn: match[2],
  };
}

function isType(node: SyntaxNode): boolean {
  return (
    node.type === "class_declaration" ||
    node.type === "interface_declaration" ||
    node.type === "enum_declaration" ||
    node.type === "record_declaration"
  );
}

function kindOf(node: SyntaxNode): JavaType["kind"] {
  if (node.type === "interface_declaration") return "interface";
  if (node.type === "enum_declaration") return "enum";
  if (node.type === "record_declaration") return "record";
  return "class";
}

function named(node: SyntaxNode): SyntaxNode[] {
  const children: SyntaxNode[] = [];
  for (let i = 0; i < node.namedChildCount; i += 1) {
    const child = node.namedChild(i);
    if (child) children.push(child);
  }
  return children;
}

function lineOf(node: SyntaxNode): number {
  return node.startPosition.row + 1;
}

function lineEnd(node: SyntaxNode): number {
  const row = node.endPosition.row;
  const end = node.endPosition.column === 0 && row > node.startPosition.row ? row - 1 : row;
  return end + 1;
}

function simpleName(text: string): string {
  const bare = stripGeneric(text);
  const parts = bare.split(".");
  return parts[parts.length - 1] ?? bare;
}

function stripGeneric(text: string): string {
  return text.replace(/<[^>]*>/g, "").replace(/\s+/g, "").trim();
}

function unquote(text: string): string | null {
  if (text.length < 2 || !text.startsWith('"') || !text.endsWith('"')) return null;
  return text.slice(1, -1);
}
