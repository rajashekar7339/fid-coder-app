// Deterministic Electron test for the System map dialog.
//
// Usage:
//   npm run test:system-map
//   FID_WATCH_MS=2500 npm run test:system-map
//
// No Copilot turn is needed. The test seeds SQLite with a two-repo graph,
// commits the graph directly, and drives the dialog through search, path,
// impact, /system, and the Agent Desk entry point.

import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { _electron as electron } from "playwright";

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "fid-coder-system-map-"));
const userData = path.join(root, "userdata");
const ordersRoot = path.join(root, "orders-api");
const paymentsRoot = path.join(root, "payments-api");
const shots = path.join(root, "shots");
const agentName = "Developer";
const clean = process.env.FID_CLEAN === "1";
const slowMs = Number(process.env.FID_E2E_SLOW_MS || process.env.FID_WATCH_MS || 0);
const require = createRequire(import.meta.url);
const { AppDatabase } = require("../../dist/main/db/index.js");
const { repoId } = require("../../dist/main/system/ids.js");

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

async function watch(ms = slowMs) {
  if (ms > 0) await new Promise((resolve) => setTimeout(resolve, ms));
}

function write(relative, text) {
  const file = path.join(ordersRoot, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function writePayments(relative, text) {
  const file = path.join(paymentsRoot, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function git(args, cwd) {
  return execFileSync("git", ["-c", "user.email=fid@example.test", "-c", "user.name=Fid Test", ...args], {
    cwd,
    encoding: "utf8",
  }).trim();
}

function node(overrides) {
  return {
    repoId: "",
    kind: "method",
    name: "",
    qualifiedName: "",
    filePath: null,
    lineStart: null,
    lineEnd: null,
    signature: "",
    linkageKey: null,
    httpMethod: null,
    httpPath: null,
    provenance: "resolved",
    ...overrides,
  };
}

function edge(overrides) {
  return {
    id: "",
    fromId: "",
    toId: "",
    kind: "calls",
    provenance: "resolved",
    confidence: 1,
    detail: null,
    ...overrides,
  };
}

async function seed() {
  fs.mkdirSync(userData, { recursive: true });
  fs.mkdirSync(ordersRoot, { recursive: true });
  fs.mkdirSync(paymentsRoot, { recursive: true });
  fs.mkdirSync(shots, { recursive: true });

  write(
    "pom.xml",
    `<project><modelVersion>4.0.0</modelVersion><groupId>com.acme</groupId><artifactId>orders-api</artifactId><version>1.0.0</version></project>\n`,
  );
  write(
    "src/main/java/com/acme/orders/OrderService.java",
    `package com.acme.orders;

public class OrderService {
  private final PaymentClient payments;

  public Order find(long id) {
    return new Order(id);
  }
}
`,
  );
  write(
    "src/main/java/com/acme/orders/CheckoutController.java",
    `package com.acme.orders;

public class CheckoutController {
  private final OrderService orders;

  public Order create() {
    return orders.find(1L);
  }
}
`,
  );
  write(
    "src/main/java/com/acme/orders/PaymentClient.java",
    `package com.acme.orders;

@FeignClient(name = "payments-service")
public interface PaymentClient {
  Receipt charge(Order order);
}
`,
  );
  write(
    "src/main/resources/application.yml",
    `spring:
  application:
    name: orders-service
`,
  );

  writePayments(
    "pom.xml",
    `<project><modelVersion>4.0.0</modelVersion><groupId>com.acme</groupId><artifactId>payments-api</artifactId><version>1.0.0</version></project>\n`,
  );
  writePayments(
    "src/main/java/com/acme/payments/PaymentController.java",
    `package com.acme.payments;

public class PaymentController {
  private final PaymentService payments;

  @PostMapping("/payments/charge")
  public Receipt charge(Order order) {
    return payments.charge(order);
  }
}
`,
  );
  writePayments(
    "src/main/java/com/acme/payments/PaymentService.java",
    `package com.acme.payments;

public class PaymentService {
  public Receipt charge(Order order) {
    return new Receipt(order.id());
  }
}
`,
  );
  writePayments(
    "src/main/resources/application.yml",
    `spring:
  application:
    name: payments-service
`,
  );

  git(["init"], ordersRoot);
  git(["add", "."], ordersRoot);
  git(["commit", "-m", "Initial orders harness fixture"], ordersRoot);
  const headSha = git(["rev-parse", "HEAD"], ordersRoot);
  fs.writeFileSync(
    path.join(ordersRoot, "src/main/java/com/acme/orders/OrderService.java"),
    `package com.acme.orders;

public class OrderService {
  private final PaymentClient payments;

  public Order find(long id) {
    return new Order(id, true);
  }
}
`,
  );

  const db = new AppDatabase(path.join(userData, "fid-coder.sqlite"));
  const agent = db.createAgent({
    name: agentName,
    description: "Seeded system map",
    systemPrompt: "Keep replies short.",
    workspaceDir: ordersRoot,
    model: "auto",
    toolProfile: "developer",
    readOnly: false,
    memoryEnabled: false,
  });
  const system = db.createSystem("Payments platform");
  const ordersId = repoId(fs.realpathSync(ordersRoot));
  const paymentsId = repoId(fs.realpathSync(paymentsRoot));
  db.insertSystemRepo({ id: ordersId, systemId: system.id, name: "orders-api", root: ordersRoot });
  db.insertSystemRepo({ id: paymentsId, systemId: system.id, name: "payments-api", root: paymentsRoot });

  const startedAt = new Date(Date.now() - 80).toISOString();
  db.startIndexRun({ id: "run_payments", repoId: paymentsId, startedAt });
  db.commitGraph({
    systemId: system.id,
    repoId: paymentsId,
    files: [
      { path: "src/main/java/com/acme/payments/PaymentController.java", hash: "h1", bytes: 240 },
      { path: "src/main/java/com/acme/payments/PaymentService.java", hash: "h2", bytes: 180 },
    ],
    nodes: [
      node({
        repoId: paymentsId,
        id: "n_pay_controller",
        name: "charge",
        qualifiedName: "com.acme.payments.PaymentController#charge(com.acme.orders.Order)",
        filePath: "src/main/java/com/acme/payments/PaymentController.java",
        lineStart: 7,
        lineEnd: 10,
        signature: "public Receipt charge(Order order)",
        httpMethod: "POST",
        httpPath: "/payments/charge",
      }),
      node({
        repoId: paymentsId,
        id: "n_pay_service",
        name: "charge",
        qualifiedName: "com.acme.payments.PaymentService#charge(com.acme.orders.Order)",
        filePath: "src/main/java/com/acme/payments/PaymentService.java",
        lineStart: 4,
        lineEnd: 6,
        signature: "public Receipt charge(Order order)",
      }),
    ],
    edges: [
      edge({
        id: "e_pay_controller_service",
        fromId: "n_pay_controller",
        toId: "n_pay_service",
      }),
    ],
    repo: {
      headSha: null,
      dirty: false,
      build: "maven",
      groupId: "com.acme",
      artifactId: "payments-api",
      springName: "payments-service",
      parserVersion: 1,
    },
    run: {
      id: "run_payments",
      files: 2,
      nodes: 2,
      edges: 1,
      parseErrors: 0,
      startedAt,
      error: null,
    },
  });

  const ordersStartedAt = new Date(Date.now() - 50).toISOString();
  db.startIndexRun({ id: "run_orders", repoId: ordersId, startedAt: ordersStartedAt });
  db.commitGraph({
    systemId: system.id,
    repoId: ordersId,
    files: [
      { path: "src/main/java/com/acme/orders/OrderService.java", hash: "h3", bytes: 210 },
      { path: "src/main/java/com/acme/orders/CheckoutController.java", hash: "h4", bytes: 180 },
      { path: "src/main/java/com/acme/orders/PaymentClient.java", hash: "h5", bytes: 160 },
    ],
    nodes: [
      node({
        repoId: ordersId,
        id: "n_checkout",
        name: "create",
        qualifiedName: "com.acme.orders.CheckoutController#create()",
        filePath: "src/main/java/com/acme/orders/CheckoutController.java",
        lineStart: 7,
        lineEnd: 10,
        signature: "public Order create()",
        httpMethod: "POST",
        httpPath: "/checkout",
      }),
      node({
        repoId: ordersId,
        id: "n_find",
        name: "find",
        qualifiedName: "com.acme.orders.OrderService#find(long)",
        filePath: "src/main/java/com/acme/orders/OrderService.java",
        lineStart: 7,
        lineEnd: 9,
        signature: "public Order find(long id)",
      }),
      node({
        repoId: ordersId,
        id: "n_client",
        name: "charge",
        qualifiedName: "com.acme.orders.PaymentClient#charge(com.acme.orders.Order)",
        filePath: "src/main/java/com/acme/orders/PaymentClient.java",
        lineStart: 5,
        lineEnd: 7,
        signature: "Receipt charge(Order order)",
      }),
      node({
        repoId: ordersId,
        id: "n_feign",
        kind: "interface",
        name: "PaymentClient",
        qualifiedName: "com.acme.orders.PaymentClient",
        filePath: "src/main/java/com/acme/orders/PaymentClient.java",
        lineStart: 3,
        lineEnd: 7,
        signature: "feign:payments-service",
      }),
    ],
    edges: [
      edge({ id: "e_checkout_find", fromId: "n_checkout", toId: "n_find" }),
      edge({ id: "e_find_client", fromId: "n_find", toId: "n_client" }),
      edge({
        id: "e_client_pay",
        fromId: "n_client",
        toId: "n_pay_controller",
        kind: "http_calls",
        provenance: "inferred",
        confidence: 0.6,
        detail: "feign:payments-service POST /payments/charge",
      }),
    ],
    repo: {
      headSha,
      dirty: true,
      build: "maven",
      groupId: "com.acme",
      artifactId: "orders-api",
      springName: "orders-service",
      parserVersion: 1,
    },
    run: {
      id: "run_orders",
      files: 3,
      nodes: 4,
      edges: 3,
      parseErrors: 0,
      startedAt: ordersStartedAt,
      error: null,
    },
  });
  db.close();
  return { agentId: agent.id, systemId: system.id, ordersId, paymentsId };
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

async function shotLocator(locator, name) {
  const file = path.join(shots, `${name}.png`);
  await locator.screenshot({ path: file });
  console.log("  shot:", file);
}

async function openSystemMap(page, selector) {
  await page.locator(selector).first().click();
  await page.waitForSelector(".system-map-modal", { timeout: 15_000 });
  await watch();
}

async function closeSystemMap(page) {
  await page.locator('.system-map-modal button[aria-label="Close system map"]').click();
  await page.waitForSelector(".system-map-modal", { state: "detached", timeout: 10_000 });
}

async function confirmState() {
  return app.evaluate(() => globalThis.__fidConfirm ?? null);
}

async function waitForConfirm(deadlineMs = 5000) {
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    const state = await confirmState();
    if (state) return state;
    await pause(100);
  }
  return null;
}

async function main() {
  const seeded = await seed();
  await ensureVite();
  try {
    app = await electron.launch({
      executablePath: path.join(appDir, "node_modules", "electron", "dist", "electron.exe"),
      args: ["."],
      cwd: appDir,
      env: { ...process.env, FID_CODER_USER_DATA: userData },
      timeout: 60_000,
    });
    const page = await app.firstWindow({ timeout: 60_000 });
    page.on("pageerror", (error) => console.log("[pageerror]", error.message));
    await page.waitForSelector(".app-shell", { timeout: 60_000 });
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0]?.setSize(1440, 980);
    });
    await page.waitForSelector(".chat-title h1", { timeout: 30_000 });
    await watch(1200);

    await openSystemMap(page, 'button[aria-label="Open system map"]');
    const header = await page.locator(".system-map-modal .modal-kicker").innerText();
    check("the dialog names the system", /Payments platform/i.test(header), header);
    const repoTable = await page.locator(".system-repo-table").innerText();
    check(
      "the repository table lists both repos",
      /orders-api/.test(repoTable) && /payments-api/.test(repoTable),
    );
    check("the seeded repos are ready", (await page.locator(".system-chip.is-ready").count()) === 2);
    await shotLocator(page.locator(".system-map-modal"), "01-repos");
    await watch();

    const search = page.locator('.system-map-modal input[aria-label="Find a symbol"]');
    await search.fill("OrderService.find");
    await search.press("Enter");
    await page.waitForSelector(".system-result-row", { timeout: 15_000 });
    await page.waitForSelector(".system-edge-main", { timeout: 15_000 });
    const results = await page.locator(".system-result-row").innerText();
    check("search finds the overload", /OrderService#find\(long\)/.test(results), results.replace(/\s+/g, " ").slice(0, 120));
    const detail = await page.locator(".system-detail").innerText();
    check("the detail lists the inbound caller", /CheckoutController#create/.test(detail), detail.replace(/\s+/g, " ").slice(0, 180));
    await shot(page, "02-search");
    await watch();

    await page.locator(".system-edge-main").filter({ hasText: "CheckoutController#create" }).click();
    await page.waitForFunction(
      () => /CheckoutController#create/.test(document.querySelector(".system-detail h3")?.textContent ?? ""),
      undefined,
      { timeout: 10_000 },
    );
    await watch();
    await page.getByRole("button", { name: "Trace path" }).click();
    await page.waitForSelector(".system-path-form", { timeout: 10_000 });
    await page.locator('input[aria-label="Path from"]').fill("Checkout");
    await page.waitForSelector(".system-path-option", { timeout: 10_000 });
    const fromMatches = await page.locator(".system-path-menu").innerText();
    check(
      "path search finds a partial class name",
      /CheckoutController/.test(fromMatches),
      fromMatches.replace(/\s+/g, " ").slice(0, 160),
    );
    await page
      .locator(".system-path-option")
      .filter({ hasText: "CheckoutController#create" })
      .first()
      .click();
    await page.locator('input[aria-label="Path to"]').fill("PaymentController");
    await page.waitForSelector(".system-path-option", { timeout: 10_000 });
    const toMatches = await page.locator(".system-path-menu").innerText();
    check(
      "path search finds the target class",
      /PaymentController/.test(toMatches),
      toMatches.replace(/\s+/g, " ").slice(0, 160),
    );
    await page
      .locator(".system-path-option")
      .filter({ hasText: "PaymentController#charge" })
      .first()
      .click();
    await page.getByRole("button", { name: "Find path" }).click();
    await page.waitForSelector(".system-path-card", { timeout: 15_000 });
    const pathCards = await page.locator(".system-path-card").count();
    check("the path renders every hop", pathCards === 4, String(pathCards));
    const arrows = await page.locator(".system-path-arrow").allInnerTexts();
    check(
      "the cross-repo hop is inferred",
      arrows.some((text) => /http_calls/.test(text) && /inferred/.test(text)),
      arrows.join(" | "),
    );
    check(
      "the inferred hop offers a confirmation",
      (await page.getByRole("button", { name: /Confirm payments-service/ }).count()) === 1,
    );
    await shot(page, "03-path");
    await watch();

    await app.evaluate(({ ipcMain }) => {
      globalThis.__fidConfirm = null;
      ipcMain.removeHandler("system:confirm-feign");
      ipcMain.handle("system:confirm-feign", (_event, systemId, clientName, repoId) => {
        globalThis.__fidConfirm = { systemId, clientName, repoId };
        return null;
      });
    });
    await page.getByRole("button", { name: /Confirm payments-service/ }).click();
    const confirmed = await waitForConfirm();
    check(
      "confirm sends the client and target repo",
      confirmed?.clientName === "payments-service" && confirmed?.repoId === seeded.paymentsId,
      JSON.stringify(confirmed),
    );
    await watch();

    await page.locator('input[aria-label="Path to"]').fill("");
    await page.getByRole("button", { name: "Trace flow" }).click();
    await page.waitForSelector(".system-flow", { timeout: 15_000 });
    const flowText = await page.locator(".system-flow").innerText();
    check(
      "source-only flow lists the outbound call",
      /OrderService#find/.test(flowText),
      flowText.replace(/\s+/g, " ").slice(0, 180),
    );
    await page.locator(".system-flow .system-edge-main").first().click();
    await page.waitForFunction(
      () =>
        /Calls from .*OrderService#find/.test(
          document.querySelector(".system-flow .system-panel-head")?.textContent ?? "",
        ),
      undefined,
      { timeout: 15_000 },
    );
    const followedFlow = await page.locator(".system-flow").innerText();
    check(
      "following a flow call changes the source",
      /PaymentClient#charge/.test(followedFlow),
      followedFlow.replace(/\s+/g, " ").slice(0, 180),
    );
    await shot(page, "03b-flow");
    await watch();

    await page.getByRole("button", { name: "Impact", exact: true }).click();
    await page.waitForSelector(".system-impact-grid", { timeout: 15_000 });
    const impact = await page.locator(".system-impact-grid").innerText();
    check(
      "impact lists the changed method",
      /OrderService#find\(long\)/.test(impact),
      impact.replace(/\s+/g, " ").slice(0, 180),
    );
    check(
      "impact lists the inbound caller",
      /CheckoutController#create/.test(impact),
      impact.replace(/\s+/g, " ").slice(0, 180),
    );
    await shot(page, "04-impact");
    await watch();

    await closeSystemMap(page);
    await page.locator(".composer-input").fill("/system");
    await page.waitForSelector(".command-menu .command-row", { timeout: 10_000 });
    await page.keyboard.press("Enter");
    await page.waitForSelector(".system-map-modal", { timeout: 15_000 });
    check("/system opens the dialog", true);
    await watch();
    await closeSystemMap(page);

    const desk = page.locator(".agent-desk");
    if ((await desk.count()) === 0) {
      await page.locator('button[aria-label="Show agent desk"]').click();
      await page.waitForSelector(".agent-desk", { timeout: 10_000 });
    }
    await openSystemMap(page, ".desk-system-link");
    check("the Agent Desk opens the dialog", true);
    await shot(page, "05-desk");
    if (slowMs > 0) await watch(Math.max(slowMs * 3, 6000));
  } finally {
    await app?.close().catch(() => undefined);
    if (vite) {
      vite.kill();
      await pause(250);
      vite = null;
    }
  }

  const failed = results.filter((result) => !result.ok);
  console.log(`\nSUMMARY: ${results.length - failed.length}/${results.length} passed`);
  console.log(`ARTIFACTS: ${root}`);
  if (failed.length > 0) {
    console.log("FAILED:", failed.map((result) => result.name).join("; "));
    process.exitCode = 1;
  } else if (clean) {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
