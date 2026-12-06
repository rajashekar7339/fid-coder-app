import assert from "node:assert/strict";
import test from "node:test";
import {
  feignMappings,
  groupImpactHits,
  pathCovers,
  systemForWorkspace,
  systemTotals,
  workspacePathForHit,
} from "../../src/shared/system-map-view.ts";
import type { SystemHit, SystemRepoView, SystemView } from "../../src/shared/system-graph-types.ts";

function repo(overrides: Partial<SystemRepoView> = {}): SystemRepoView {
  return {
    id: "r_orders",
    systemId: "s_one",
    name: "orders-api",
    root: "C:\\work\\orders-api",
    build: "maven",
    groupId: "com.acme",
    artifactId: "orders-api",
    springName: "orders-service",
    headSha: "8f2c1a4",
    dirty: false,
    indexedAt: "2026-12-05T10:00:00.000Z",
    indexStatus: "ready",
    lastError: null,
    parserVersion: 1,
    stale: false,
    nodes: 10,
    edges: 20,
    parseErrors: 0,
    note: null,
    ...overrides,
  };
}

function system(id: string, name: string, repos: SystemRepoView[]): SystemView {
  return {
    id,
    name,
    createdAt: "2026-12-05T09:00:00.000Z",
    updatedAt: "2026-12-05T09:00:00.000Z",
    repos,
  };
}

test("pathCovers respects folder boundaries", () => {
  assert.equal(pathCovers("C:\\work\\orders-api", "C:\\work\\orders-api"), true);
  assert.equal(pathCovers("C:\\work\\orders-api", "c:/work/orders-api/src"), true);
  assert.equal(pathCovers("C:/work/orders-api/", "C:/work/orders-api/src"), true);
  assert.equal(pathCovers("C:\\work\\orders-api", "C:\\work\\orders-api-2"), false);
  assert.equal(pathCovers("C:\\work\\orders-api", "C:\\work"), false);
  assert.equal(pathCovers("", "C:\\work"), false);
});

test("systemForWorkspace picks the longest repo root", () => {
  const nested = system("s_nested", "Nested", [
    repo({ id: "r_nested", name: "orders-api", root: "C:\\work\\orders-api\\services" }),
  ]);
  const outer = system("s_outer", "Outer", [repo()]);
  const picked = systemForWorkspace([outer, nested], "C:\\work\\orders-api\\services\\orders");
  assert.equal(picked?.id, "s_nested");
  assert.equal(systemForWorkspace([outer], "C:\\work\\payments-api"), null);
  assert.equal(systemForWorkspace([outer], null), null);
});

test("workspacePathForHit returns a path only inside the agent workspace", () => {
  const repoView = repo();
  const hit = { filePath: "src/main/java/com/acme/OrderService.java" };
  assert.equal(
    workspacePathForHit(hit, repoView, "C:\\work\\orders-api"),
    "src/main/java/com/acme/OrderService.java",
  );
  assert.equal(
    workspacePathForHit(hit, repoView, "C:\\work\\orders-api\\src"),
    "main/java/com/acme/OrderService.java",
  );
  assert.equal(workspacePathForHit(hit, repoView, "C:\\work\\payments-api"), null);
  assert.equal(workspacePathForHit(hit, repoView, "C:\\work\\orders-api\\services"), null);
  assert.equal(workspacePathForHit({ filePath: null }, repoView, "C:\\work\\orders-api"), null);
  assert.equal(workspacePathForHit(hit, null, "C:\\work\\orders-api"), null);
});

test("systemTotals adds the repo counters and the newest index time", () => {
  const view = system("s_one", "Payments", [
    repo({ nodes: 4, edges: 9, parseErrors: 1, indexedAt: "2026-12-05T10:00:00.000Z" }),
    repo({
      id: "r_payments",
      name: "payments-api",
      nodes: 3,
      edges: 5,
      parseErrors: 2,
      indexedAt: "2026-12-05T11:00:00.000Z",
      stale: true,
      indexStatus: "indexing",
    }),
  ]);
  assert.deepEqual(systemTotals(view), {
    repos: 2,
    nodes: 7,
    edges: 14,
    parseErrors: 3,
    latestIndexedAt: "2026-12-05T11:00:00.000Z",
    stale: true,
    indexing: true,
  });
  assert.equal(systemTotals(null).repos, 0);
});

function hit(overrides: Partial<SystemHit>): SystemHit {
  return {
    id: "n_one",
    repoId: "r_orders",
    repo: "orders-api",
    kind: "method",
    name: "run",
    qualifiedName: "com.acme.OrderService.run",
    filePath: "OrderService.java",
    lineStart: 10,
    lineEnd: 12,
    signature: "run(): void",
    provenance: "resolved",
    httpMethod: null,
    httpPath: null,
    stale: false,
    ...overrides,
  };
}

test("groupImpactHits groups changed symbols and callers by repo", () => {
  const groups = groupImpactHits([
    hit({ id: "n_changed", detail: "changed" }),
    hit({ id: "n_caller", edgeKind: "calls" }),
    hit({ id: "n_other", repoId: "r_payments", repo: "payments-api", edgeKind: "http_calls" }),
  ]);
  assert.deepEqual(
    groups.map((group) => ({
      repo: group.repo,
      changed: group.changed.map((item) => item.id),
      affected: group.affected.map((item) => item.id),
    })),
    [
      { repo: "orders-api", changed: ["n_changed"], affected: ["n_caller"] },
      { repo: "payments-api", changed: [], affected: ["n_other"] },
    ],
  );
});

test("feignMappings dedupes inferred http hops by client and repo", () => {
  const repos = [repo(), repo({ id: "r_payments", name: "payments-api", root: "C:\\work\\payments-api" })];
  const hops = [
    hit({
      id: "n_pay",
      repoId: "r_payments",
      repo: "payments-api",
      provenance: "inferred",
      edgeKind: "http_calls",
      detail: "feign:payments-service POST /payments/charge",
    }),
    hit({
      id: "n_pay_again",
      repoId: "r_payments",
      repo: "payments-api",
      provenance: "inferred",
      edgeKind: "http_calls",
      detail: "feign:payments-service POST /payments/refund",
    }),
    hit({
      id: "n_resolved",
      repoId: "r_payments",
      repo: "payments-api",
      provenance: "resolved",
      edgeKind: "http_calls",
      detail: "feign:payments-service POST /payments/charge",
    }),
    hit({
      id: "n_external",
      repoId: "r_payments",
      repo: "payments-api",
      provenance: "inferred",
      edgeKind: "http_calls",
      detail: "POST /unknown",
    }),
  ];
  assert.deepEqual(feignMappings(hops, repos), [
    {
      key: "payments-service|r_payments",
      clientName: "payments-service",
      repoId: "r_payments",
      repoName: "payments-api",
    },
  ]);
});
