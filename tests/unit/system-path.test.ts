// Tests the bounded breadth-first path used by system_path.

import assert from "node:assert/strict";
import test from "node:test";
import { shortestPath, type PathStep } from "../../src/shared/system-graph.ts";

function edge(toId: string, kind = "calls"): PathStep {
  return { toId, kind, provenance: "resolved" };
}

test("returns the shortest path and an empty trail for the same node", () => {
  const links = new Map<string, PathStep[]>([
    ["a", [edge("b")]],
    ["b", [edge("c", "http_calls")]],
    ["c", []],
  ]);
  const trail = shortestPath("a", "c", 8, (id) => links.get(id) ?? []);
  assert.deepEqual(
    trail?.map((step) => step.toId),
    ["b", "c"],
  );
  assert.equal(trail?.[1]?.kind, "http_calls");
  assert.deepEqual(shortestPath("a", "a", 8, () => []), []);
});

test("a cycle does not walk forever and a missing goal returns null", () => {
  const links = new Map<string, PathStep[]>([
    ["a", [edge("b")]],
    ["b", [edge("a")]],
  ]);
  assert.equal(shortestPath("a", "z", 8, (id) => links.get(id) ?? []), null);
  assert.equal(shortestPath("", "z", 8, () => []), null);
});

test("stops at the hop cap", () => {
  const links = new Map<string, PathStep[]>([
    ["a", [edge("b")]],
    ["b", [edge("c")]],
  ]);
  assert.equal(shortestPath("a", "c", 1, (id) => links.get(id) ?? []), null);
  assert.equal(shortestPath("a", "c", 2, (id) => links.get(id) ?? [])?.length, 2);
});

test("a hub wider than the frontier cap returns null", () => {
  const children = Array.from({ length: 401 }, (_, index) => edge(`n${index}`));
  assert.equal(shortestPath("hub", "missing", 4, (id) => (id === "hub" ? children : [])), null);
});
