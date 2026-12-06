import { createHash, randomBytes } from "node:crypto";

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

export function sha1(text: string): string {
  return createHash("sha1").update(text).digest("hex");
}

export function repoId(canonicalRoot: string): string {
  return `r_${sha1(canonicalRoot).slice(0, 16)}`;
}

export function nodeId(
  systemId: string,
  repoIdValue: string,
  kind: string,
  qualifiedName: string,
  filePath: string,
): string {
  return `n_${sha1(`${systemId}|${repoIdValue}|${kind}|${qualifiedName}|${filePath}`).slice(0, 16)}`;
}

export function edgeId(fromNodeId: string, kind: string, toNodeId: string): string {
  return `e_${sha1(`${fromNodeId}|${kind}|${toNodeId}`).slice(0, 16)}`;
}

/** 26-character time-ordered id. The system id is `s_` plus this value. */
export function ulid(now = Date.now()): string {
  let time = Math.max(0, Math.floor(now));
  let timePart = "";
  for (let i = 0; i < 10; i += 1) {
    timePart = CROCKFORD[time % 32] + timePart;
    time = Math.floor(time / 32);
  }
  let bits = 0;
  let value = 0;
  let random = "";
  for (const byte of randomBytes(10)) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5 && random.length < 16) {
      bits -= 5;
      random += CROCKFORD[(value >> bits) & 31];
    }
  }
  return timePart + random.slice(0, 16);
}

export function systemId(): string {
  return `s_${ulid()}`;
}

export function typeLinkage(groupId: string, artifactId: string, fqcn: string): string {
  return `java:${groupId}:${artifactId}:${fqcn}`;
}

export function methodLinkage(
  groupId: string,
  artifactId: string,
  fqcn: string,
  name: string,
  paramTypes: string,
): string {
  return `java:${groupId}:${artifactId}:${fqcn}#${name}(${paramTypes})`;
}

export function externalLinkage(groupId: string, artifactId: string, body: string): string {
  return `maven:${groupId || "unknown"}:${artifactId || "unknown"}:${body}`;
}
