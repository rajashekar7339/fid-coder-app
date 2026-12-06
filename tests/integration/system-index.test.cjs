// Indexes the five-repo Java fixture and checks locate, related, path, and impact.
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const test = require("node:test");
const { AppDatabase } = require("../../dist/main/db/index.js");
const { parseJava } = require("../../dist/main/system/java.js");
const { buildRepoGraph } = require("../../dist/main/system/resolve.js");
const { SystemService } = require("../../dist/main/system/service.js");

const FIXTURES = path.resolve(__dirname, "../fixtures/system");
const REPO_NAMES = ["orders-api", "payments-api", "shared-lib", "stub-a", "stub-b"];

async function openSystem() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fid-system-index-"));
  const db = new AppDatabase(path.join(dir, "app.sqlite"));
  const service = new SystemService(db, { debounceMs: 60_000 });
  const system = await service.create("Checkout");
  const repos = [];
  for (const name of REPO_NAMES) repos.push(await service.addRepo(system.id, path.join(FIXTURES, name)));
  await service.whenIdle();
  return { dir, db, service, system, repos };
}

test("a five-repo fixture answers locate, related, path, and impact", async () => {
  const harness = await openSystem();
  try {
    const view = await harness.service.view(harness.system.id);
    assert.deepEqual(
      view.repos.map((repo) => repo.name),
      REPO_NAMES,
    );
    for (const repo of view.repos) assert.equal(repo.indexStatus, "ready", repo.name);
    const orders = view.repos[0];
    const payments = view.repos[1];
    assert.equal(orders.build, "maven");
    assert.equal(orders.springName, "orders-api");
    assert.equal(orders.artifactId, "orders-api");
    assert.ok(orders.parseErrors >= 1, "the broken file is counted");
    assert.equal(payments.springName, "payments-api");
    assert.equal(view.repos[3].build, "unknown");

    const started = Date.now();
    const located = await harness.service.locate(harness.system.id, { symbol: "OrderService.find" });
    const locateMs = Date.now() - started;
    assert.ok(locateMs < 50, `locate took ${locateMs}ms`);
    assert.equal(located.hits.length, 2);
    assert.ok(located.text.length <= 4000);
    const longFind = located.hits.find((hit) => hit.qualifiedName.includes("(long)"));
    const stringFind = located.hits.find((hit) => hit.qualifiedName.includes("(String)"));
    assert.ok(longFind);
    assert.ok(stringFind);
    assert.notEqual(longFind.id, stringFind.id);
    assert.match(longFind.filePath, /OrderService\.java$/);
    assert.ok(longFind.lineStart > 0);

    const partial = await harness.service.search(harness.system.id, { query: "order find" });
    assert.ok(
      partial.hits.some((hit) => hit.name === "find" && hit.repo === "orders-api"),
      partial.text,
    );
    const partialClass = await harness.service.search(harness.system.id, { query: "orderserv" });
    assert.ok(partialClass.hits.some((hit) => hit.name === "find"), partialClass.text);
    const partialQualified = await harness.service.search(harness.system.id, {
      query: "OrderService.find",
    });
    assert.ok(partialQualified.hits.some((hit) => hit.name === "find"), partialQualified.text);

    const callers = await harness.service.related(harness.system.id, { id: longFind.id, direction: "in" });
    assert.deepEqual(callers.hits.map((hit) => hit.name).sort(), ["create", "run"]);
    assert.ok(callers.hits.every((hit) => hit.edgeKind === "calls"));

    const hidden = await harness.service.locate(harness.system.id, { symbol: "shouldNotAppear" });
    assert.equal(hidden.hits.length, 0);
    assert.match(hidden.text, /No match/);
    const getter = await harness.service.locate(harness.system.id, { symbol: "getName" });
    assert.equal(getter.hits.length, 0);
    const label = await harness.service.locate(harness.system.id, { symbol: "OrderController.label" });
    assert.equal(label.hits.length, 1);
    const labelOut = await harness.service.related(harness.system.id, { id: label.hits[0].id, direction: "out" });
    assert.equal(labelOut.hits.some((hit) => hit.name === "getName"), false);

    const price = await harness.service.locate(harness.system.id, { symbol: "OrderService.price" });
    const priceOut = await harness.service.related(harness.system.id, { id: price.hits[0].id, direction: "out" });
    const money = priceOut.hits.find((hit) => hit.name === "of");
    assert.ok(money);
    assert.equal(money.repo, "shared-lib");
    const moneyPath = await harness.service.path(harness.system.id, { from: price.hits[0].id, to: money.id });
    assert.match(moneyPath.text, /calls/);
    assert.equal(moneyPath.hops.at(-1)?.provenance, "resolved");

    const charge = await harness.service.locate(harness.system.id, { symbol: "PaymentClient.charge" });
    const pay = await harness.service.locate(harness.system.id, { symbol: "PaymentController.pay" });
    assert.equal(charge.hits.length, 1);
    assert.equal(pay.hits.length, 1);
    assert.equal(pay.hits[0].repo, "payments-api");
    const routed = await harness.service.path(harness.system.id, { from: charge.hits[0].id, to: pay.hits[0].id });
    assert.match(routed.text, /http_calls inferred/);
    assert.ok(routed.text.length <= 4000);
    assert.equal(routed.hops.at(-1)?.id, pay.hits[0].id);

    await harness.service.confirmFeign(harness.system.id, "payments-api", payments.id);
    const confirmed = await harness.service.path(harness.system.id, { from: charge.hits[0].id, to: pay.hits[0].id });
    assert.match(confirmed.text, /http_calls/);
    assert.equal(confirmed.hops.at(-1)?.provenance, "resolved");

    const impact = await harness.service.impact(harness.system.id, orders.id, {
      paths: ["src/main/java/com/acme/orders/OrderService.java"],
    });
    assert.match(impact.text, /orders-api/);
    assert.match(impact.text, /create|run/);
    assert.ok(impact.text.length <= 4000);

    const runsBefore = harness.db.listIndexRuns(orders.id).length;
    await harness.service.refreshNow();
    assert.equal(harness.db.listIndexRuns(orders.id).length, runsBefore);
  } finally {
    harness.service.stop();
    harness.db.close();
    fs.rmSync(harness.dir, { recursive: true, force: true });
  }
});

async function graph(files, foreign = []) {
  const parsed = [];
  for (const file of files) parsed.push({ path: file.path, model: await parseJava(file.source) });
  return buildRepoGraph({
    systemId: "s_test",
    repoId: "r_orders",
    groupId: "com.acme",
    artifactId: "orders-api",
    modules: [],
    dependencies: [],
    files: parsed,
    foreign,
    confirmedFeign: [],
  });
}

test("a doubtful call is omitted and two matching routes stay external", async () => {
  const missing = await graph([
    {
      path: "src/Order.java",
      source: "package com.acme.orders;\npublic class Order {\n  public String label(Order order) { return order.getName(); }\n}\n",
    },
  ]);
  assert.equal(missing.nodes.some((node) => node.name === "getName"), false);
  assert.equal(missing.edges.some((edge) => edge.kind === "calls"), false);

  const unique = await graph([
    {
      path: "src/OrderService.java",
      source: "package com.acme.orders;\npublic class OrderService { public void find(long id) {} }\n",
    },
    {
      path: "src/Job.java",
      source: "package com.acme.jobs;\npublic class Job {\n  public void run(OrderService orders) { orders.find(1L); }\n}\n",
    },
  ]);
  assert.equal(unique.edges.find((edge) => edge.kind === "calls")?.provenance, "name");

  const ambiguous = await graph([
    {
      path: "src/a/OrderService.java",
      source: "package com.acme.a;\npublic class OrderService { public void find(long id) {} }\n",
    },
    {
      path: "src/b/OrderService.java",
      source: "package com.acme.b;\npublic class OrderService { public void find(long id) {} }\n",
    },
    {
      path: "src/Job.java",
      source: "package com.acme.jobs;\npublic class Job {\n  public void run(OrderService orders) { orders.find(1L); }\n}\n",
    },
  ]);
  assert.equal(ambiguous.edges.some((edge) => edge.kind === "calls"), false);

  const overloaded = await graph([
    {
      path: "src/OrderService.java",
      source: `package com.acme.orders;
        public class OrderService {
          public void find(long id) {}
          public void find(String name) {}
        }
        public class Job {
          private final OrderService orders;
          public void run(Object id) { orders.find(id); }
        }`,
    },
  ]);
  const job = overloaded.nodes.find((node) => node.qualifiedName.includes("Job#run"));
  assert.ok(job);
  assert.equal(overloaded.edges.some((edge) => edge.fromId === job.id && edge.kind === "calls"), false);

  const left = await graph([
    {
      path: "src/Pay.java",
      source: "package com.acme.a;\npublic class Pay {\n  @PostMapping(\"/payments\")\n  public void pay(long amount) {}\n}\n",
    },
  ]);
  const right = await graph([
    {
      path: "src/Pay.java",
      source: "package com.acme.b;\npublic class Pay {\n  @PostMapping(\"/payments\")\n  public void pay(long amount) {}\n}\n",
    },
  ]);
  const pays = [left, right].map((built, index) => {
    const node = built.nodes.find((item) => item.name === "pay");
    assert.equal(node.httpMethod, "POST");
    return {
      id: node.id,
      repoId: index === 0 ? "r_left" : "r_right",
      kind: "method",
      name: node.name,
      qualifiedName: node.qualifiedName,
      linkageKey: node.linkageKey,
      httpMethod: node.httpMethod,
      httpPath: node.httpPath,
      springName: "payments-api",
      groupId: "com.acme",
      artifactId: index === 0 ? "left" : "right",
      signature: node.signature,
    };
  });
  const client = await graph(
    [
      {
        path: "src/PaymentClient.java",
        source: `package com.acme.orders;
          @FeignClient(name = "payments-api")
          public interface PaymentClient {
            @PostMapping("/payments")
            void charge(long amount);
          }`,
      },
    ],
    pays,
  );
  const http = client.edges.filter((edge) => edge.kind === "http_calls");
  assert.equal(http.length, 1);
  assert.equal(http[0].provenance, "external");
  assert.equal(client.nodes.find((node) => node.id === http[0].toId)?.kind, "external");
});
