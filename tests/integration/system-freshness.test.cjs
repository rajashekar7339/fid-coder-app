// A git checkout goes stale when HEAD or the worktree changes, then the next index drops deleted symbols.
const assert = require("node:assert/strict");
const { spawnSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const test = require("node:test");
const { DatabaseSync } = require("node:sqlite");
const { AppDatabase } = require("../../dist/main/db/index.js");
const { SystemService } = require("../../dist/main/system/service.js");

const ORDERS = path.resolve(__dirname, "../fixtures/system/orders-api");

function runGit(cwd, args) {
  return spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
}

function commit(cwd, message) {
  const added = runGit(cwd, ["add", "-A"]);
  assert.equal(added.status, 0, added.stderr);
  const committed = runGit(cwd, ["-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-m", message]);
  assert.equal(committed.status, 0, committed.stderr);
}

test("HEAD, a deleted file, and a parser version each reindex once", async () => {
  const git = runGit(process.cwd(), ["--version"]);
  assert.equal(git.status, 0, "git is required");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fid-system-fresh-"));
  const root = path.join(dir, "orders-api");
  fs.cpSync(ORDERS, root, { recursive: true });
  assert.equal(runGit(root, ["init", "-b", "main"]).status, 0);
  assert.equal(runGit(root, ["config", "core.autocrlf", "false"]).status, 0);
  commit(root, "init");
  const clean = runGit(root, ["status", "--porcelain", "--untracked-files=no"]);
  assert.equal(clean.stdout.trim(), "", clean.stdout);
  const db = new AppDatabase(path.join(dir, "app.sqlite"));
  const service = new SystemService(db, { debounceMs: 60_000 });
  try {
    const system = await service.create("Checkout");
    const added = await service.addRepo(system.id, root);
    await service.whenIdle();
    const indexed = await service.view(system.id);
    assert.equal(indexed.repos[0].stale, false);
    assert.ok(indexed.repos[0].headSha);
    const before = await service.locate(system.id, { symbol: "OrderService.find" });
    const longId = before.hits.find((hit) => hit.qualifiedName.includes("(long)"))?.id;
    assert.ok(longId);

    fs.rmSync(path.join(root, "src", "main", "java", "com", "acme", "orders", "OrderJob.java"));
    await new Promise((resolve) => setTimeout(resolve, 5200));
    const stale = await service.view(system.id);
    assert.equal(stale.repos[0].stale, true);
    assert.equal(stale.repos[0].dirty, true);
    await service.refreshNow();
    const gone = await service.locate(system.id, { symbol: "OrderJob.run" });
    assert.equal(gone.hits.length, 0);
    const kept = await service.locate(system.id, { symbol: "OrderService.find" });
    assert.equal(kept.hits.length, 2);
    const cleaned = await service.view(system.id);
    assert.equal(cleaned.repos[0].stale, false);

    fs.appendFileSync(path.join(root, "src", "main", "java", "com", "acme", "orders", "Order.java"), "\n");
    commit(root, "touch order");
    await new Promise((resolve) => setTimeout(resolve, 5200));
    const moved = await service.view(system.id);
    assert.equal(moved.repos[0].stale, true);
    assert.notEqual(moved.repos[0].headSha, indexed.repos[0].headSha);
    await service.refreshNow();
    const current = await service.view(system.id);
    assert.equal(current.repos[0].stale, false);
    const after = await service.locate(system.id, { symbol: "OrderService.find" });
    assert.equal(after.hits.find((hit) => hit.qualifiedName.includes("(long)"))?.id, longId);

    const runsBefore = db.listIndexRuns(added.id).filter((run) => run.status === "ok").length;
    const raw = new DatabaseSync(path.join(dir, "app.sqlite"));
    raw.exec("UPDATE system_repos SET parser_version = 0");
    raw.close();
    await service.refreshNow();
    const rebuilt = await service.view(system.id);
    assert.equal(rebuilt.repos[0].parserVersion, 1);
    const runs = db.listIndexRuns(added.id).filter((run) => run.status === "ok");
    assert.ok(runs.length > runsBefore);
    assert.ok(runs.at(-1).files >= 5);
  } finally {
    service.stop();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
