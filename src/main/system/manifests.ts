import fs from "fs";
import path from "path";
import type { BuildKind } from "../../shared/system-graph";

export type MavenDependency = {
  groupId: string;
  artifactId: string;
};

export type ModuleManifest = {
  /** Repo-relative directory. Empty string is the repository root. */
  dir: string;
  groupId: string;
  artifactId: string;
  dependencies: MavenDependency[];
};

export type RepoManifest = {
  build: BuildKind;
  groupId: string;
  artifactId: string;
  springName: string | null;
  modules: ModuleManifest[];
  dependencies: MavenDependency[];
};

const EMPTY: RepoManifest = {
  build: "unknown",
  groupId: "",
  artifactId: "",
  springName: null,
  modules: [],
  dependencies: [],
};

export function readRepoManifest(root: string): RepoManifest {
  const pom = readText(path.join(root, "pom.xml"));
  const gradle = readText(path.join(root, "build.gradle")) ?? readText(path.join(root, "build.gradle.kts"));
  const settings = readText(path.join(root, "settings.gradle")) ?? readText(path.join(root, "settings.gradle.kts"));
  let manifest = { ...EMPTY, modules: [] as ModuleManifest[], dependencies: [] as MavenDependency[] };
  if (pom !== null) {
    const parsed = readPom(pom);
    manifest = {
      build: "maven",
      groupId: parsed.groupId,
      artifactId: parsed.artifactId,
      springName: null,
      modules: [],
      dependencies: parsed.dependencies,
    };
    for (const moduleName of parsed.modules) {
      const modulePom = readText(path.join(root, moduleName, "pom.xml"));
      if (!modulePom) continue;
      const module = readPom(modulePom);
      manifest.modules.push({
        dir: moduleName.replace(/\\/g, "/").replace(/^\.\//, ""),
        groupId: module.groupId || parsed.groupId,
        artifactId: module.artifactId || moduleName,
        dependencies: module.dependencies,
      });
      manifest.dependencies.push(...module.dependencies);
    }
  } else if (gradle !== null || settings !== null) {
    const parsed = readGradle(`${settings ?? ""}\n${gradle ?? ""}`);
    manifest = {
      build: "gradle",
      groupId: parsed.groupId,
      artifactId: parsed.artifactId,
      springName: null,
      modules: [],
      dependencies: parsed.dependencies,
    };
  }
  manifest.springName = readSpringNameAt(root);
  for (const module of manifest.modules) {
    manifest.springName ??= readSpringNameAt(path.join(root, module.dir));
  }
  if (!manifest.artifactId) manifest.artifactId = path.basename(root);
  return manifest;
}

export function readPom(xml: string): {
  groupId: string;
  artifactId: string;
  modules: string[];
  dependencies: MavenDependency[];
} {
  const clean = xml.replace(/<!--[\s\S]*?-->/g, "");
  const parent = inner(clean, "parent");
  const parentGroup = tagText(parent, "groupId");
  let body = removeBalanced(clean, "parent");
  const modules = tags(inner(body, "modules"), "module");
  body = removeBalanced(body, "dependencyManagement");
  const dependencyBlocks = inners(body, "dependency");
  body = removeBalanced(body, "dependencies");
  body = removeBalanced(body, "build");
  body = removeBalanced(body, "profiles");
  body = removeBalanced(body, "modules");
  const groupId = fill(tagText(body, "groupId") || parentGroup, "", parentGroup);
  const artifactId = tagText(body, "artifactId");
  const dependencies = dependencyBlocks
    .map((block) => ({
      groupId: fill(tagText(block, "groupId"), groupId, parentGroup),
      artifactId: tagText(block, "artifactId"),
    }))
    .filter((dep) => dep.groupId && dep.artifactId && !dep.groupId.includes("${") && !dep.artifactId.includes("${"));
  return {
    groupId: groupId.includes("${") ? "" : groupId,
    artifactId: artifactId.includes("${") ? "" : artifactId,
    modules,
    dependencies,
  };
}

export function readGradle(text: string): { groupId: string; artifactId: string; dependencies: MavenDependency[] } {
  const group = /(?:^|\n)\s*group\s*=\s*['"]([^'"]+)['"]/.exec(text);
  const named =
    /(?:^|\n)\s*rootProject\.name\s*=\s*['"]([^'"]+)['"]/.exec(text) ??
    /(?:^|\n)\s*archivesBaseName\s*=\s*['"]([^'"]+)['"]/.exec(text) ??
    /(?:^|\n)\s*name\s*=\s*['"]([^'"]+)['"]/.exec(text);
  const dependencies: MavenDependency[] = [];
  const pattern = /(?:implementation|api|compileOnly|runtimeOnly|compile)\s*(?:\(?\s*)?['"]([^'":\s]+):([^'":\s]+):[^'"]+['"]/g;
  for (const match of text.matchAll(pattern)) {
    if (match[1].includes("$") || match[2].includes("$")) continue;
    dependencies.push({ groupId: match[1], artifactId: match[2] });
  }
  return {
    groupId: group?.[1] ?? "",
    artifactId: named?.[1] ?? "",
    dependencies,
  };
}

export function readSpringConfig(text: string, kind: "properties" | "yaml"): string | null {
  if (kind === "properties") {
    const match = /^[ \t]*spring\.application\.name[ \t]*=[ \t]*(\S+)/m.exec(text);
    const name = match?.[1].trim() ?? "";
    return name && !name.includes("${") ? name : null;
  }
  const lines = text.split(/\r?\n/);
  let springIndent: number | null = null;
  let appIndent: number | null = null;
  for (const raw of lines) {
    if (!raw.trim() || /^\s*#/.test(raw)) continue;
    const indent = raw.match(/^\s*/)?.[0].length ?? 0;
    const key = raw.trim().replace(/:.*$/, "").trim();
    const value = raw.includes(":") ? raw.slice(raw.indexOf(":") + 1).trim().replace(/^['"]|['"]$/g, "") : "";
    if (springIndent === null) {
      if (indent === 0 && key === "spring") springIndent = indent;
      continue;
    }
    if (indent <= springIndent && key !== "spring") {
      springIndent = null;
      appIndent = null;
      if (indent === 0 && key === "spring") springIndent = indent;
      continue;
    }
    if (appIndent === null) {
      if (key === "application" && indent > springIndent) appIndent = indent;
      continue;
    }
    if (indent <= appIndent) {
      appIndent = null;
      if (key === "application" && indent > springIndent) appIndent = indent;
      continue;
    }
    if (key === "name" && value && !value.includes("${")) return value;
  }
  return null;
}

function readSpringNameAt(root: string): string | null {
  const resources = path.join(root, "src", "main", "resources");
  const properties = readText(path.join(resources, "application.properties"));
  if (properties) {
    const name = readSpringConfig(properties, "properties");
    if (name) return name;
  }
  const yaml = readText(path.join(resources, "application.yml")) ?? readText(path.join(resources, "application.yaml"));
  if (yaml) return readSpringConfig(yaml, "yaml");
  return null;
}

function readText(file: string): string | null {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

function fill(value: string, groupId: string, parentGroup: string): string {
  return value
    .replaceAll("${project.groupId}", groupId)
    .replaceAll("${project.parent.groupId}", parentGroup)
    .replaceAll("${parent.groupId}", parentGroup);
}

function tagText(block: string, tag: string): string {
  const match = new RegExp(`<${tag}>([^<]+)</${tag}>`).exec(block);
  return match ? match[1].trim() : "";
}

function tags(block: string, tag: string): string[] {
  return [...block.matchAll(new RegExp(`<${tag}>([^<]+)</${tag}>`, "g"))].map((match) => match[1].trim()).filter(Boolean);
}

function inner(xml: string, tag: string): string {
  return inners(xml, tag)[0] ?? "";
}

function inners(xml: string, tag: string): string[] {
  const found: string[] = [];
  const open = `<${tag}`;
  const close = `</${tag}>`;
  let i = 0;
  while (i < xml.length) {
    const start = xml.indexOf(open, i);
    if (start === -1) break;
    const after = xml[start + open.length];
    if (after !== ">" && !/\s/.test(after ?? "")) {
      i = start + open.length;
      continue;
    }
    const contentStart = xml.indexOf(">", start);
    if (contentStart === -1) break;
    if (xml[contentStart - 1] === "/") {
      i = contentStart + 1;
      continue;
    }
    let depth = 1;
    let j = contentStart + 1;
    while (depth > 0 && j < xml.length) {
      const nextOpen = xml.indexOf(open, j);
      const nextClose = xml.indexOf(close, j);
      if (nextClose === -1) return found;
      const openOk = nextOpen !== -1 && nextOpen < nextClose && isTagBoundary(xml, nextOpen, open.length);
      if (openOk) {
        depth += 1;
        j = nextOpen + open.length;
      } else {
        depth -= 1;
        if (depth === 0) found.push(xml.slice(contentStart + 1, nextClose));
        j = nextClose + close.length;
      }
    }
    i = j;
  }
  return found;
}

function removeBalanced(xml: string, tag: string): string {
  const open = `<${tag}`;
  const close = `</${tag}>`;
  let out = "";
  let i = 0;
  while (i < xml.length) {
    const start = xml.indexOf(open, i);
    if (start === -1) return out + xml.slice(i);
    if (!isTagBoundary(xml, start, open.length)) {
      out += xml.slice(i, start + open.length);
      i = start + open.length;
      continue;
    }
    out += xml.slice(i, start);
    const contentStart = xml.indexOf(">", start);
    if (contentStart === -1) return out;
    if (xml[contentStart - 1] === "/") {
      i = contentStart + 1;
      continue;
    }
    let depth = 1;
    let j = contentStart + 1;
    while (depth > 0 && j < xml.length) {
      const nextOpen = xml.indexOf(open, j);
      const nextClose = xml.indexOf(close, j);
      if (nextClose === -1) return out;
      if (nextOpen !== -1 && nextOpen < nextClose && isTagBoundary(xml, nextOpen, open.length)) {
        depth += 1;
        j = nextOpen + open.length;
      } else {
        depth -= 1;
        j = nextClose + close.length;
      }
    }
    i = j;
  }
  return out;
}

function isTagBoundary(xml: string, index: number, openLength: number): boolean {
  const after = xml[index + openLength];
  return after === ">" || after === "/" || after === " " || after === "\n" || after === "\r" || after === "\t";
}
