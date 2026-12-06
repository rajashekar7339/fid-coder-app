// Tests graph row caps, empty results, and the per-turn call budget.

import assert from "node:assert/strict";
import test from "node:test";
import { toolGroupSummary } from "../../src/shared/summary.ts";
import {
  GRAPH_BUDGET,
  NOT_IN_SYSTEM,
  RESULT_CHAR_CAP,
  clip,
  formatGraphResult,
  formatNodeRow,
  formatStatus,
  nextGraphCall,
  parseSymbol,
  parseUnifiedDiff,
  type SystemRepoView,
} from "../../src/shared/system-graph.ts";

function repo(patch: Partial<SystemRepoView>): SystemRepoView {
  return {
    id: "r_1",
    systemId: "s_1",
    name: "orders-api",
    root: "D:/orders",
    build: "maven",
    groupId: "com.acme",
    artifactId: "orders-api",
    springName: "orders-api",
    headSha: "abcdef1234567890",
    dirty: false,
    indexedAt: "2026-12-05T00:00:00.000Z",
    indexStatus: "ready",
    lastError: null,
    parserVersion: 1,
    stale: false,
    nodes: 10,
    edges: 4,
    parseErrors: 1,
    note: null,
    ...patch,
  };
}

test("the fifth graph call is refused", () => {
  let used = 0;
  for (let i = 0; i < 4; i += 1) {
    const step = nextGraphCall(used);
    assert.equal(step.allow, true);
    used = step.next;
  }
  assert.equal(used, 4);
  assert.deepEqual(nextGraphCall(4), { allow: false, next: 4 });
  assert.match(GRAPH_BUDGET, /file_read/);
  assert.match(NOT_IN_SYSTEM, /System map/);
});

test("clips fields and caps a long result", () => {
  assert.equal(clip("a\nb\tc", 20), "a b c");
  assert.equal(clip("abcdef", 4), "abc…");
  const row = formatNodeRow({
    id: "n_0123456789abcdef",
    repo: "orders-api",
    kind: "method",
    qualifiedName: "com.acme.orders.OrderService#find(long)",
    filePath: "src/main/java/com/acme/orders/OrderService.java",
    line: 12,
    signature: "find(long): Order",
    provenance: "resolved",
    edgeKind: "calls",
  });
  assert.match(row, /^n_0123456789abcdef {2}orders-api {2}method {2}/);
  assert.match(row, /OrderService\.java:12/);
  assert.match(row, /calls$/);
  const rows = Array.from({ length: 40 }, (_, index) => `n_${index}  ${"x".repeat(180)}`);
  const text = formatGraphResult({
    tool: "system_locate",
    query: "Order",
    rows,
    repos: ["orders-api", "payments-api", "shared-lib", "stub-a"],
    stale: false,
    omitted: 0,
    next: "system_related id=n_1 direction=in",
  });
  assert.ok(text.length <= RESULT_CHAR_CAP);
  assert.match(text, /more; narrow with repo or kind/);
  assert.match(text, /4 repos/);
  assert.match(text, /next: system_related/);
});

test("an empty result says why and a status line stays short", () => {
  const empty = formatGraphResult({
    tool: "system_locate",
    query: "missing",
    rows: [],
    repos: [],
    stale: false,
    omitted: 0,
    next: "",
    empty: "No match. Try search_text.",
  });
  assert.match(empty, /0 rows/);
  assert.match(empty, /No match\. Try search_text\./);
  const indexing = formatStatus([repo({ indexedAt: null, indexStatus: "indexing", name: "payments-api" })]);
  assert.match(indexing, /payments-api {2}indexing; call system_status in a few seconds/);
  const ready = formatStatus([repo({})]);
  assert.match(ready, /orders-api {2}maven {2}HEAD abcdef123456 {2}dirty=0 {2}stale=0 {2}nodes=10 {2}edges=4 {2}parseErrors=1 {2}indexing=0/);
  assert.equal(formatStatus([]), "This system has no repositories. Add one in System map.");
});

test("symbol text splits into an id, a path, a member, or a name", () => {
  assert.deepEqual(parseSymbol("n_0123456789abcdef"), { kind: "id", id: "n_0123456789abcdef" });
  assert.deepEqual(parseSymbol("src/main/Order.java:42"), { kind: "path", path: "src/main/Order.java", line: 42 });
  assert.deepEqual(parseSymbol("com.acme.Order#find(long)"), {
    kind: "member",
    owner: "com.acme.Order",
    name: "find",
    params: "long",
  });
  assert.deepEqual(parseSymbol("OrderService.find"), { kind: "member", owner: "OrderService", name: "find", params: null });
  assert.deepEqual(parseSymbol("OrderService"), { kind: "name", name: "OrderService" });
});

test("a unified diff records new-file ranges and a deletion", () => {
  const parsed = parseUnifiedDiff(
    [
      "diff --git a/src/A.java b/src/A.java",
      "--- a/src/A.java",
      "+++ b/src/A.java",
      "@@ -1,0 +3,2 @@",
      "+a",
      "+b",
      "diff --git a/src/Gone.java b/src/Gone.java",
      "--- a/src/Gone.java",
      "+++ /dev/null",
    ].join("\n"),
  );
  assert.deepEqual(parsed.changed.get("src/A.java"), [[3, 4]]);
  assert.deepEqual(parsed.deleted, ["src/Gone.java"]);
});

test("system tool calls share one activity phrase", () => {
  assert.equal(
    toolGroupSummary([
      { name: "system_locate", label: "system_locate" },
      { name: "system_related", label: "system_related" },
    ]),
    "Checked the system map 2 times",
  );
  assert.equal(toolGroupSummary([{ name: "system_status", label: "system_status" }]), "Checked the system map");
});
