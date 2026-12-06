// Repo roots stay canonical, and a locate path cannot leave a repository.
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const test = require("node:test");
const { AppDatabase } = require("../../dist/main/db/index.js");
const { SystemService } = require("../../dist/main/system/service.js");
const { NOT_IN_SYSTEM } = require("../../dist/shared/system-graph.js");

function writeJava(root, relative, typeName) {
  const file = path.join(root, ...relative.split("/"));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `package p;\npublic class ${typeName} { public void ping() {} }\n`);
}

test("rejects a shortcut, keeps the longer nested root, and blocks escaping paths", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fid-system-secure-"));
  const db = new AppDatabase(path.join(dir, "app.sqlite"));
  const service = new SystemService(db, { debounceMs: 60_000 });
  try {
    const system = await service.create("Checkout");
    const real = path.join(dir, "real");
    const link = path.join(dir, "link");
    writeJava(real, "src/Real.java", "Real");
    fs.symlinkSync(real, link, "junction");
    await assert.rejects(() => service.addRepo(system.id, link), /shortcut/);

    const parent = path.join(dir, "parent");
    const child = path.join(parent, "child");
    writeJava(parent, "src/Parent.java", "Parent");
    writeJava(child, "src/Child.java", "Child");
    const parentRepo = await service.addRepo(system.id, parent);
    const childRepo = await service.addRepo(system.id, child);
    await service.whenIdle();
    const view = await service.view(system.id);
    assert.ok(view.repos.some((repo) => repo.note && repo.note.includes("Overlaps")));
    assert.equal(service.binding(path.join(child, "src"))?.repo.id, childRepo.id);
    assert.equal(service.binding(path.join(parent, "src"))?.repo.id, parentRepo.id);

    const port = service.portFor(parent);
    const outside = await port.locate({ symbol: "../secret.java:1" });
    assert.match(outside, /Path is outside the workspace folder/);
    const absolute = await port.locate({ symbol: `${path.join(dir, "secret.java")}:1` });
    assert.match(absolute, /Path is outside the workspace folder/);

    await assert.rejects(() => service.addRepo(system.id, parent), /already in a system/);
    service.removeRepo(childRepo.id);
    assert.equal(service.binding(path.join(child, "src"))?.repo.id, parentRepo.id);
    service.removeRepo(parentRepo.id);
    assert.equal(service.binding(path.join(child, "src")), null);
    assert.equal(await service.portFor(parent).status(), NOT_IN_SYSTEM);
  } finally {
    service.stop();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
