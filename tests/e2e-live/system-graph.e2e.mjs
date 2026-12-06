// Live end-to-end test for the System map and its agent tools.
//
// Usage:
//   npm run test:system-graph-live
//   FID_WATCH_MS=1500 npm run test:system-graph-live
//   FID_HOLD_APP=1 FID_WATCH_MS=1500 npm run test:system-graph-live
//
// Requirements:
//   - Copilot signed in on this machine.
//   - `npm run build:node` output present (the npm script runs it).
//
// The test indexes the five-repo fixture in reference_projects/trading-system,
// creates a read-only agent whose workspace is orders-api, and asks two real
// questions. It never edits the fixture.

import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { _electron as electron } from "playwright";

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "fid-coder-system-graph-live-"));
const userData = path.join(root, "userdata");
const shots = path.join(root, "shots");
const fixture = path.join(appDir, "reference_projects", "trading-system");
const repos = ["orders-api", "customers-api", "inventory-api", "payments-api", "notifications-api"];
const agentName = "System graph live";
const watchMs = Number(process.env.FID_WATCH_MS || 0);
const hold = process.env.FID_HOLD_APP === "1";
const clean = process.env.FID_CLEAN === "1";
const require = createRequire(import.meta.url);
const { AppDatabase } = require("../../dist/main/db/index.js");
const { SystemService } = require("../../dist/main/system/service.js");

const results = [];
let vite = null;
let app = null;

function check(name, ok, detail = "") {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}

async function pause(ms = 10) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function watch(ms = watchMs) {
  if (ms > 0) await pause(ms);
}

function git(args, cwd) {
  execFileSync(
    "git",
    ["-c", "user.email=fid@example.test", "-c", "user.name=Fid Test", ...args],
    { cwd, stdio: "ignore" },
  );
}

/** Copy the fixture so the live test can add git history and one uncommitted impact change. */
function copyRepos() {
  const targetRoot = path.join(root, "repos");
  fs.mkdirSync(targetRoot, { recursive: true });
  const copies = {};
  for (const name of repos) {
    const target = path.join(targetRoot, name);
    fs.cpSync(path.join(fixture, name), target, { recursive: true });
    git(["init"], target);
    git(["add", "."], target);
    git(["commit", "-m", "fixture baseline"], target);
    copies[name] = target;
  }
  const orderService = path.join(
    copies["orders-api"],
    "src/main/java/com/acme/trading/orders/service/OrderService.java",
  );
  const source = fs.readFileSync(orderService, "utf8");
  const changed = source.replace(
    "CustomerView customer = customers.find(request.customerId());",
    "CustomerView customer = customers.find(request.customerId()); // live impact fixture",
  );
  if (changed === source) throw new Error("Could not add the live impact change");
  fs.writeFileSync(orderService, changed);
  return copies;
}

async function seed() {
  fs.mkdirSync(userData, { recursive: true });
  fs.mkdirSync(shots, { recursive: true });
  const copies = copyRepos();
  const db = new AppDatabase(path.join(userData, "fid-coder.sqlite"));
  const service = new SystemService(db, { debounceMs: 60_000 });
  const system = await service.create("Trading system");
  for (const name of repos) await service.addRepo(system.id, copies[name]);
  await service.whenIdle();

  const view = await service.view(system.id);
  const notReady = view.repos.filter((repo) => repo.indexStatus !== "ready");
  if (notReady.length > 0) {
    throw new Error(`Indexing failed: ${notReady.map((repo) => `${repo.name}:${repo.lastError}`).join(", ")}`);
  }
  const agent = db.createAgent({
    name: agentName,
    description: "Five-repo trading fixture",
    systemPrompt:
      "Answer with evidence. Use the system map tools before searching files, and cite path:line. Do not edit anything.",
    workspaceDir: copies["orders-api"],
    model: "auto",
    toolProfile: "developer",
    readOnly: true,
    memoryEnabled: false,
  });
  service.stop();
  db.close();
  return { agentId: agent.id, systemId: system.id, view };
}

async function viteRunning() {
  try {
    const response = await fetch("http://127.0.0.1:5173", { signal: AbortSignal.timeout(1000) });
    return response.ok;
  } catch {
    return false;
  }
}

async function ensureVite() {
  if (await viteRunning()) {
    console.log("vite: reusing the server on 5173");
    return;
  }
  let log = "";
  vite = spawn(
    process.execPath,
    [path.join(appDir, "node_modules", "vite", "bin", "vite.js"), "--port", "5173", "--strictPort"],
    { cwd: appDir, stdio: ["ignore", "pipe", "pipe"] },
  );
  vite.stdout.on("data", (chunk) => {
    log += chunk.toString();
  });
  vite.stderr.on("data", (chunk) => {
    log += chunk.toString();
  });
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (await viteRunning()) {
      console.log("vite: started on 5173");
      return;
    }
    await pause(250);
  }
  console.log(log.slice(-3000));
  throw new Error("Vite did not start on 5173");
}

async function shot(page, name) {
  const file = path.join(shots, `${name}.png`);
  await page.screenshot({ path: file });
  console.log("  shot:", file);
}

async function sendAndWait(page, prompt) {
  await page.waitForFunction(
    () => {
      const input = document.querySelector(".composer-input");
      return Boolean(input) && !input.disabled;
    },
    null,
    { timeout: 30_000 },
  );
  const before = await page.locator("article.message .message-body").count();
  await page.locator(".composer-input").fill(prompt);
  await page.locator(".composer-input").press("Enter");
  await page.waitForFunction(
    (count) =>
      Boolean(document.querySelector('button[aria-label="Stop generating"]')) ||
      document.querySelectorAll("article.message .message-body").length > count ||
      Boolean(document.querySelector(".chat-error")),
    before,
    { timeout: 60_000, polling: 300 },
  );
  const early = await page.locator(".chat-error").allInnerTexts();
  if (early.length > 0) throw new Error(`chat error: ${early.join(" ")}`);
  await page.waitForFunction(
    () => !document.querySelector('button[aria-label="Stop generating"]'),
    null,
    { timeout: 300_000, polling: 500 },
  );
  await page.waitForTimeout(1200);
  const late = await page.locator(".chat-error").allInnerTexts();
  if (late.length > 0) throw new Error(`chat error: ${late.join(" ")}`);
}

async function lastAssistantText(page) {
  const bodies = page.locator("article.message .message-body");
  const count = await bodies.count();
  return count === 0 ? "" : bodies.nth(count - 1).innerText();
}

async function toolText(page, agentId) {
  return page.evaluate(
    async (id) => {
      const messages = await window.fid.messages.list(id);
      return messages
        .filter((message) => message.role === "tool")
        .map((message) => message.content)
        .join("\n");
    },
    agentId,
  );
}

async function preview(page, agentId) {
  return page.evaluate((id) => window.fid.context.preview(id), agentId);
}

async function main() {
  console.log("seeding the five-repo system...");
  const seeded = await seed();
  console.log(
    `indexed: ${seeded.view.repos.map((repo) => `${repo.name}(${repo.nodes}/${repo.edges})`).join(", ")}`,
  );
  await ensureVite();
  try {
    app = await electron.launch({
      executablePath: path.join(appDir, "node_modules", "electron", "dist", "electron.exe"),
      args: [appDir],
      cwd: appDir,
      env: { ...process.env, FID_CODER_USER_DATA: userData },
      timeout: 60_000,
    });
    const page = await app.firstWindow({ timeout: 60_000 });
    page.on("pageerror", (error) => console.log("[pageerror]", error.message));
    await page.waitForSelector(".app-shell", { timeout: 60_000 });
    const rendererUrl = await page.evaluate(() => window.location.href);
    check(
      "the app runs on the real Vite server",
      rendererUrl.startsWith("http://127.0.0.1:5173"),
      rendererUrl,
    );
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0]?.setSize(1440, 980);
    });
    await page.waitForFunction(
      (name) => document.querySelector(".chat-title h1")?.textContent?.trim() === name,
      agentName,
      { timeout: 30_000 },
    );
    await watch();

    const status = await page.evaluate(() => window.fid.settings.get({ refreshAuth: true }));
    check("Copilot is signed in", status.signedIn === true, status.authStatus);
    if (!status.signedIn) throw new Error("Copilot is not signed in; cannot run live turns");

    const view = await preview(page, seeded.agentId);
    check(
      "Ask mode registers the system graph tools",
      ["system_status", "system_locate", "system_related", "system_path", "system_impact"].every((name) =>
        view.tools.includes(name),
      ),
      view.tools.join(", "),
    );
    check(
      "the system hint is present",
      /Use system_locate before search_text/.test(view.systemMessage),
      view.systemMessage.slice(0, 220),
    );
    await shot(page, "01-agent");
    await watch();

    await sendAndWait(
      page,
      [
        "Use the system map tools. Do not edit anything.",
        "Call system_locate for OrderService.create, then call system_related with its node id and direction=in.",
        "Do not call system_path and do not read files.",
        "Reply with each caller's repository and path:line.",
      ].join("\n"),
    );
    const toolsOne = await toolText(page, seeded.agentId);
    check(
      "turn 1 used locate and related",
      /system_locate/.test(toolsOne) && /system_related/.test(toolsOne),
      toolsOne.replace(/\s+/g, " ").slice(0, 280),
    );
    const replyOne = await lastAssistantText(page);
    check(
      "turn 1 names the order controller caller",
      /OrderController/i.test(replyOne) && /orders-api/i.test(replyOne),
      replyOne.replace(/\s+/g, " ").slice(0, 260),
    );
    await shot(page, "02-turn-locate");
    await watch();
    const toolsBeforeTwo = await toolText(page, seeded.agentId);

    await sendAndWait(
      page,
      [
        "Use system_path directly, twice. Do not call system_locate and do not read files. Do not edit anything.",
        "1) from=OrderController.create to=CustomerController.find",
        "2) from=NotificationService.onOrderCreated to=CustomerController.find",
        "Reply with both paths, both repo names, the path:line for each end, and the edge provenance.",
      ].join("\n"),
    );
    const toolsAfterTwo = await toolText(page, seeded.agentId);
    const turnTwoTools = toolsAfterTwo.slice(toolsBeforeTwo.length);
    const pathCalls = (turnTwoTools.match(/system_path:/g) ?? []).length;
    check(
      "turn 2 called system_path twice",
      pathCalls >= 2,
      `path calls=${pathCalls} · ${turnTwoTools.replace(/\s+/g, " ").slice(-280)}`,
    );
    const replyTwo = await lastAssistantText(page);
    check(
      "turn 2 names the notifications-to-customers flow",
      /NotificationService/i.test(replyTwo) &&
        /CustomerController/i.test(replyTwo) &&
        /customers-api|customers-service/i.test(replyTwo),
      replyTwo.replace(/\s+/g, " ").slice(0, 300),
    );
    check(
      "turn 2 reports inferred REST provenance",
      /inferred|http_calls|feign/i.test(replyTwo),
      replyTwo.replace(/\s+/g, " ").slice(0, 300),
    );
    await shot(page, "03-turn-path");
    await watch();

    // ---- The System map dialog views against the five-repo system ----
    await page.locator('button[aria-label="Open system map"]').click();
    await page.waitForSelector(".system-map-modal", { timeout: 15_000 });
    await page.waitForSelector(".system-repo-table tbody tr", { timeout: 15_000 });
    const repoRows = await page.locator(".system-repo-table tbody tr").count();
    check("the system map lists all five repos", repoRows === 5, String(repoRows));
    const readyChips = await page.locator(".system-repo-table .system-chip.is-ready").count();
    check("all five repos are ready", readyChips === 5, String(readyChips));
    await shot(page, "04-system-repos");
    await watch();

    await page.locator(".system-tab").filter({ hasText: "Search" }).click();
    const search = page.locator('.system-map-modal input[aria-label="Find a symbol"]');
    await search.fill("OrderService.create");
    await search.press("Enter");
    await page.waitForSelector(".system-result-row", { timeout: 15_000 });
    await page.waitForSelector(".system-edge-main", { timeout: 15_000 });
    const searchText = await page.locator(".system-search-layout").innerText();
    check(
      "search shows OrderService.create and its caller",
      /OrderService#create/.test(searchText) && /OrderController#create/.test(searchText),
      searchText.replace(/\s+/g, " ").slice(0, 240),
    );
    await shot(page, "05-system-search");
    await watch();

    await page.locator(".system-tab").filter({ hasText: "Path" }).click();
    await page.locator('input[aria-label="Path from"]').fill("OrderController.create");
    await page.locator('input[aria-label="Path to"]').fill("CustomerController.find");
    await page.getByRole("button", { name: "Find path" }).click();
    await page.waitForSelector(".system-path-card", { timeout: 15_000 });
    const pathCards = await page.locator(".system-path-card").count();
    check("the path view renders four hops", pathCards === 4, String(pathCards));
    const pathArrows = await page.locator(".system-path-arrow").allInnerTexts();
    check(
      "the path view shows the inferred Feign edge",
      pathArrows.some((text) => /http_calls/.test(text) && /inferred/.test(text)),
      pathArrows.join(" | "),
    );
    await shot(page, "06-system-path");
    await watch();

    await page.locator(".system-tab").filter({ hasText: "Impact" }).click();
    await page.waitForSelector(".system-impact-grid", { timeout: 15_000 });
    const impactText = await page.locator(".system-impact-grid").innerText();
    check(
      "impact shows the changed OrderService.create",
      /OrderService#create/.test(impactText),
      impactText.replace(/\s+/g, " ").slice(0, 240),
    );
    check(
      "impact shows the OrderController.create caller",
      /OrderController#create/.test(impactText),
      impactText.replace(/\s+/g, " ").slice(0, 240),
    );
    await shot(page, "07-system-impact");
    await watch();

    const version = await page.evaluate(() => window.fid.agents.list());
    check("the seeded agent is still read-only", version.find((item) => item.id === seeded.agentId)?.readOnly === true);
  } finally {
    if (hold) {
      console.log("FID_HOLD_APP=1: leaving the app and Vite running.");
    } else {
      await app?.close().catch(() => undefined);
      if (vite) {
        vite.kill();
        await pause(250);
        vite = null;
      }
    }
  }

  const failed = results.filter((result) => !result.ok);
  console.log(`\nSUMMARY: ${results.length - failed.length}/${results.length} passed`);
  console.log(`ARTIFACTS: ${root}`);
  if (failed.length > 0) {
    console.log("FAILED:", failed.map((result) => result.name).join("; "));
    process.exitCode = 1;
  } else if (clean && !hold) {
    fs.rmSync(root, { recursive: true, force: true });
  }
  if (hold) {
    console.log("APP HELD OPEN. Close the window or stop this process when finished.");
    await new Promise(() => {
      setInterval(() => {}, 60_000);
    });
  }
}

main().catch(async (error) => {
  console.error(error);
  process.exitCode = 1;
  if (hold) {
    console.log("Test failed; the app is left open for inspection.");
    await new Promise(() => {
      setInterval(() => {}, 60_000);
    });
  }
});
