import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { chromium, type BrowserContext, type Page } from "playwright";
import type { TestIR } from "@testpilot/test-ir";
import { WebSocketServer, type WebSocket } from "ws";
import { runTestIR } from "./run.js";
import { assertReadOnlyClick, isUnsafeNavigation } from "./read-only-navigation.js";

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function listen(server: Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve((server.address() as { port: number }).port);
    });
  });
}

type ServerMetrics = {
  getCount: number;
  postCount: number;
  deleteCount: number;
  loginPostCount: number;
  wsConnections: number;
  wsClientMessages: string[];
};

function createReadOnlyFixture(): { server: Server; metrics: ServerMetrics } {
  const metrics: ServerMetrics = { getCount: 0, postCount: 0, deleteCount: 0, loginPostCount: 0, wsConnections: 0, wsClientMessages: [] };
  const server = createServer((req, res) => {
    void (async () => {
      const url = req.url ?? "/";
      if (url === "/login" && req.method === "GET") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><body>
          <form method="POST" action="/login">
            <input name="password" type="password" />
            <button type="submit">登录</button>
          </form>
        </body>`);
        return;
      }
      if (url === "/login" && req.method === "POST") {
        metrics.loginPostCount += 1;
        await readBody(req);
        res.writeHead(302, { location: "/" });
        res.end();
        return;
      }
      if (url === "/api/ping" && req.method === "GET") {
        metrics.getCount += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (url === "/api/write" && req.method === "POST") {
        metrics.postCount += 1;
        await readBody(req);
        res.writeHead(201, { "content-type": "application/json" });
        res.end(JSON.stringify({ saved: true }));
        return;
      }
      if (url === "/api/write" && req.method === "DELETE") {
        metrics.deleteCount += 1;
        res.writeHead(204);
        res.end();
        return;
      }
      if (url === "/" && req.method === "GET") {
        metrics.getCount += 1;
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><body>
          <h1>read-only-fixture</h1>
          <button id="post-btn" data-testid="post-btn">写请求</button>
          <button id="ws-send" data-testid="ws-send">WS 发送</button>
          <button id="ws-view" data-testid="ws-view">Activity</button>
          <input id="file" type="file" data-testid="file-input" />
          <script>
            document.getElementById("post-btn").addEventListener("click", () => {
              fetch("/api/write", { method: "POST", body: "x" }).catch(() => {});
            });
            const ws = new WebSocket("ws://" + location.host + "/ws");
            document.getElementById("ws-send").addEventListener("click", () => {
              ws.send("hello-readonly");
            });
            document.getElementById("ws-view").addEventListener("click", () => {
              ws.send("hello-readonly");
            });
          </script>
        </body>`);
        return;
      }
      res.writeHead(404);
      res.end();
    })();
  });

  const wss = new WebSocketServer({ noServer: true });
  wss.on("connection", (socket: WebSocket) => {
    metrics.wsConnections++;
    socket.on("message", (raw: WebSocket.RawData) => {
      metrics.wsClientMessages.push(String(raw));
    });
  });
  server.on("upgrade", (req, socket, head) => {
    if (req.url === "/ws") {
      wss.handleUpgrade(req, socket, head, (ws: WebSocket) => wss.emit("connection", ws, req));
      return;
    }
    socket.destroy();
  });

  return { server, metrics };
}

async function fakeLogin(page: Page, _context: BrowserContext, baseUrl: string): Promise<void> {
  await page.goto(`${baseUrl}/login`, { waitUntil: "domcontentloaded" });
  await page.locator('button[type="submit"]').click();
  await page.waitForURL((u) => u.pathname === "/", { timeout: 10_000 });
}

function baseIr(baseUrl: string, steps: TestIR["steps"]): TestIR {
  return {
    id: "read-only",
    version: 1,
    platform: "web",
    baseUrl,
    steps,
    assertions: [{ id: "ok", type: "ui", contains: "read-only-fixture", oracle: "human-approved" }],
    policy: { screenshots: "never" },
  };
}

test("readOnlyNetwork: GET request step succeeds; POST fails before network", async () => {
  const { server, metrics } = createReadOnlyFixture();
  const port = await listen(server);
  const baseUrl = `http://127.0.0.1:${port}`;
  const artifactsDir = await mkdtemp(join(tmpdir(), "tp-readonly-"));
  try {
    const run = await runTestIR(
      baseIr(baseUrl, [
        { id: "get", action: "request", method: "GET", path: "/api/ping" },
        { id: "post", action: "request", method: "POST", path: "/api/write", body: { x: 1 } },
      ]),
      { env: { baseUrl }, headless: true, artifactsDir, readOnlyNetwork: true },
    );
    assert.equal(run.status, "failed");
    assert.equal(metrics.postCount, 0);
    assert.ok(metrics.getCount >= 1);
    const postStep = run.steps.find((s) => s.stepId === "post");
    assert.equal(postStep?.status, "failed");
    assert.match(postStep?.message ?? "", /只读模式：已阻止写请求 POST/);
    assert.equal(postStep?.durationMs, 0);
    assert.equal(run.metrics.failureKind, "ENVIRONMENT");
    assert.equal(run.readOnly, true);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("pinned IR guards standalone replays and a passive observer cannot change the verdict", async () => {
  const { server, metrics } = createReadOnlyFixture();
  const baseUrl = `http://127.0.0.1:${await listen(server)}`;
  const artifactsDir = await mkdtemp(join(tmpdir(), "tp-passive-"));
  try {
    const ir = baseIr(baseUrl, [{ id: "open", action: "navigate", path: "/" }]);
    ir.policy = { readOnlyNetwork: true, screenshots: "never" };
    const seen: string[] = [];
    const options = {
      env: { baseUrl }, artifactsDir, readOnlyNetwork: false,
      observePage: async (page: Page) => {
        seen.push(await page.title());
        throw new Error("observation unavailable");
      },
    };
    const pass = await runTestIR(ir, options);
    assert.equal(pass.status, "passed");
    assert.equal(pass.readOnly, true);
    assert.equal(seen.length, 1);
    ir.steps.push({ id: "write", action: "click", target: { testId: "post-btn" } });
    const blocked = await runTestIR(ir, options);
    assert.equal(blocked.status, "failed");
    assert.equal(blocked.readOnlyBlockedRequests, 1);
    assert.equal(blocked.metrics.failureKind, "ENVIRONMENT");
    assert.equal(metrics.postCount, 0);
    assert.equal(seen.length, 2);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test("a job may reuse Chromium but never cookies or localStorage across cases, including cancellation", async () => {
  const { server } = createReadOnlyFixture();
  const baseUrl = `http://127.0.0.1:${await listen(server)}`;
  const artifactsDir = await mkdtemp(join(tmpdir(), "tp-pool-"));
  const browser = await chromium.launch();
  const external = await browser.newPage();
  const options = { browser, artifactsDir, env: { baseUrl } };
  const ir = baseIr(baseUrl, [{ id: "open", action: "navigate", path: "/" }]);
  const observed: string[] = [];
  try {
    for (const runId of ["alpha", "beta"]) {
      const result = await runTestIR(ir, {
        ...options, runId, observePage: async page => {
          observed.push(await page.evaluate("document.cookie + ':' + localStorage.length"));
          await page.evaluate("document.cookie = 'fixture=first'; localStorage.setItem('fixture', 'test')");
        },
      });
      assert.equal(result.status, "passed");
      assert.deepEqual(browser.contexts(), [external.context()]);
    }
    assert.deepEqual(observed, [":0", ":0"]);
    const controller = new AbortController();
    await assert.rejects(runTestIR(ir, {
      ...options, runId: "cancel", signal: controller.signal,
      login: async page => {
        controller.abort();
        await page.waitForTimeout(5000);
      },
    }), { name: "AbortError" });
    assert.deepEqual(browser.contexts(), [external.context()]);
    assert.equal(external.isClosed(), false);
    assert.equal((await runTestIR(ir, { ...options, runId: "after" })).status, "passed");
  } finally {
    await browser.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test("pinned navigation rejects error documents and other applications sharing a host", async () => {
  const seen: string[] = [];
  const server = createServer((req, res) => {
    seen.push(req.url!);
    res.writeHead(req.url === "/app/broken" ? 500 : 200, { "content-type": "text/html" });
    res.end("<h1>read-only-fixture</h1>");
  });
  const baseUrl = `http://127.0.0.1:${await listen(server)}/app`;
  const artifactsDir = await mkdtemp(join(tmpdir(), "tp-root-"));
  const run = (path: string) => runTestIR({
    ...baseIr(baseUrl, [{ id: "open", action: "navigate", path }]),
    policy: { readOnlyNetwork: true, screenshots: "never" },
  }, { artifactsDir, env: { baseUrl } });
  try {
    assert.equal((await run("/app/main")).status, "passed");
    const broken = await run("/app/broken");
    assert.equal(broken.status, "failed");
    assert.match(broken.steps[0]?.message ?? "", /HTTP 500/);
    const outside = await run("/application");
    assert.equal(outside.status, "failed");
    assert.equal(outside.readOnlyBlockedRequests, 1);
    assert.ok(!seen.includes("/application"));
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test("a learned click must still be unambiguous, non-submitting and in scope", async () => {
  const seen: string[] = [];
  let body = "";
  const server = createServer((req, res) => {
    seen.push(req.url!);
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<h1>read-only-fixture</h1>" + body);
  });
  const baseUrl = `http://127.0.0.1:${await listen(server)}/app`;
  const artifactsDir = await mkdtemp(join(tmpdir(), "tp-safe-click-"));
  const browser = await chromium.launch();
  const run = (html: string) => {
    body = html;
    return runTestIR({
      ...baseIr(baseUrl, [
        { id: "open", action: "navigate", path: "/app" },
        { id: "go", action: "click", target: { testId: "previous-tab" } },
      ]),
      policy: { readOnlyNetwork: true, screenshots: "never" },
    }, { browser, artifactsDir, env: { baseUrl } });
  };
  try {
    const tab = '<button data-testid="previous-tab">Overview</button>';
    assert.equal((await run(tab)).status, "passed");
    for (const html of [
      tab + tab, '<form action="/app/save">' + tab + "</form>",
      '<a href="/unrelated" data-testid="previous-tab">Overview</a>',
      '<a href="/app/delete" data-testid="previous-tab">Overview</a>',
      '<a href="/app/#/logout" data-testid="previous-tab">Overview</a>',
      '<button data-testid="previous-tab" onclick="location.href=\'/app/confirm\'">Delete item</button>',
    ]) {
      const result = await run(html);
      assert.equal(result.status, "failed", html);
      assert.equal(result.steps[1]?.status, "failed");
    }
    assert.ok(seen.every(path => path === "/app" || path === "/favicon.ico"), JSON.stringify(seen));
  } finally {
    await browser.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test("readOnlyNetwork: upload step fails without touching the server", async () => {
  const { server, metrics } = createReadOnlyFixture();
  const port = await listen(server);
  const baseUrl = `http://127.0.0.1:${port}`;
  const artifactsDir = await mkdtemp(join(tmpdir(), "tp-readonly-upload-"));
  try {
    const run = await runTestIR(
      {
        ...baseIr(baseUrl, [
          { id: "open", action: "navigate", path: "/" },
          {
            id: "up",
            action: "upload",
            target: { testId: "file-input" },
            valueRef: "fixture.sampletxt",
          },
        ]),
        assertions: [],
      },
      { env: { baseUrl, fixtureDir: artifactsDir }, headless: true, artifactsDir, readOnlyNetwork: true },
    );
    assert.equal(run.status, "failed");
    assert.equal(metrics.postCount, 0);
    const up = run.steps.find((s) => s.stepId === "up");
    assert.match(up?.message ?? "", /只读模式：已阻止文件上传/);
    assert.equal(run.metrics.failureKind, "ENVIRONMENT");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("readOnlyNetwork: click-initiated POST is aborted by route guard", async () => {
  const { server, metrics } = createReadOnlyFixture();
  const port = await listen(server);
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    const run = await runTestIR(
      baseIr(baseUrl, [
        { id: "open", action: "navigate", path: "/" },
        { id: "click-post", action: "click", target: { testId: "post-btn" } },
      ]),
      { env: { baseUrl }, headless: true, readOnlyNetwork: true },
    );
    assert.equal(run.status, "passed");
    assert.equal(metrics.postCount, 0);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("readOnlyNetwork: assertion failure after a blocked UI write is ENVIRONMENT", async () => {
  const { server, metrics } = createReadOnlyFixture();
  const port = await listen(server);
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    const run = await runTestIR(
      {
        ...baseIr(baseUrl, [
          { id: "open", action: "navigate", path: "/" },
          { id: "click-post", action: "click", target: { testId: "post-btn" } },
        ]),
        assertions: [{ id: "saved", type: "ui", contains: "saved", oracle: "human-approved" }],
      },
      { env: { baseUrl }, headless: true, readOnlyNetwork: true },
    );
    assert.equal(run.status, "failed");
    assert.equal(metrics.postCount, 0);
    assert.ok((run.readOnlyBlockedRequests ?? 0) > 0);
    assert.equal(run.metrics.failureKind, "ENVIRONMENT");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("readOnlyNetwork: teardown request step cannot bypass the guard", async () => {
  const { server, metrics } = createReadOnlyFixture();
  const port = await listen(server);
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    const run = await runTestIR(
      {
        ...baseIr(baseUrl, [{ id: "open", action: "navigate", path: "/" }]),
        policy: { screenshots: "never", cleanup: "always" },
        teardownSteps: [{ id: "cleanup", action: "request", method: "DELETE", path: "/api/write" }],
      },
      { env: { baseUrl }, headless: true, readOnlyNetwork: true },
    );
    assert.equal(metrics.deleteCount, 0);
    assert.equal(run.status, "failed");
    assert.equal(run.cleanup?.status, "failed");
    assert.equal(run.cleanup?.steps[0]?.status, "failed");
    assert.match(run.cleanup?.steps[0]?.message ?? "", /只读模式：已阻止写请求 DELETE/);
    assert.equal(run.metrics.failureKind, "ENVIRONMENT");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("autonomous UI isolates WebSockets before connection and does not claim real-time coverage", async () => {
  const { server, metrics } = createReadOnlyFixture();
  const baseUrl = "http://127.0.0.1:" + await listen(server);
  const artifactsDir = await mkdtemp(join(tmpdir(), "tp-offline-"));
  const options = { env: { baseUrl }, artifactsDir };
  try {
    const ir = baseIr(baseUrl, [{ id: "open", action: "navigate", path: "/" }]);
    ir.policy = { screenshots: "never", readOnlyNetwork: true };
    const ui = await runTestIR(ir, options);
    assert.equal(ui.status, "passed");
    assert.equal(ui.readOnlyClosedSockets, 1);
    assert.equal(metrics.wsConnections, 0);
    // A neutral-looking view switch still cannot send on the socket.
    ir.steps.push({ id: "send", action: "click", target: { testId: "ws-view" } });
    const attempted = await runTestIR(ir, options);
    assert.equal(attempted.status, "failed");
    assert.ok((attempted.readOnlyBlockedRequests ?? 0) > 0);
    assert.equal(metrics.wsConnections, 0);
    assert.deepEqual(metrics.wsClientMessages, []);
    delete ir.policy.readOnlyNetwork;
    const connected = await runTestIR(ir, options);
    assert.equal(connected.status, "passed");
    assert.equal(connected.readOnlyClosedSockets, undefined);
    assert.equal(metrics.wsConnections, 1);
    assert.deepEqual(metrics.wsClientMessages, ["hello-readonly"]);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test("readOnlyNetwork: WebSocket send is blocked", async () => {
  const { server, metrics } = createReadOnlyFixture();
  const port = await listen(server);
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    const run = await runTestIR(
      {
        ...baseIr(baseUrl, [
          { id: "open", action: "navigate", path: "/" },
          { id: "send-ws", action: "click", target: { testId: "ws-send" } },
        ]),
        assertions: [],
      },
      { env: { baseUrl }, headless: true, readOnlyNetwork: true },
    );
    assert.equal(metrics.wsClientMessages.length, 0);
    assert.equal(run.steps.find((s) => s.stepId === "send-ws")?.status, "passed");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("readOnlyNetwork false: POST request step reaches the server", async () => {
  const { server, metrics } = createReadOnlyFixture();
  const port = await listen(server);
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    const run = await runTestIR(
      {
        ...baseIr(baseUrl, [
          { id: "post", action: "request", method: "POST", path: "/api/write", body: { ok: true } },
        ]),
        assertions: [],
      },
      { env: { baseUrl }, headless: true, readOnlyNetwork: false },
    );
    assert.equal(run.status, "passed");
    assert.equal(metrics.postCount, 1);
    assert.equal(run.readOnly, undefined);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("login hook POST completes before read-only guard blocks test POST", async () => {
  const { server, metrics } = createReadOnlyFixture();
  const port = await listen(server);
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    const run = await runTestIR(
      baseIr(baseUrl, [
        { id: "blocked", action: "request", method: "POST", path: "/api/write", body: "nope" },
      ]),
      { env: { baseUrl }, headless: true, readOnlyNetwork: true, login: fakeLogin },
    );
    assert.equal(run.status, "failed");
    assert.equal(metrics.loginPostCount, 1);
    assert.equal(metrics.postCount, 0);
    assert.equal(run.metrics.failureKind, "ENVIRONMENT");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
test("realTarget evidence policy drops screenshots, trace, and response bodies", async () => {
  const { server, metrics } = createReadOnlyFixture();
  const port = await listen(server);
  const baseUrl = `http://127.0.0.1:${port}`;
  const artifactsDir = await mkdtemp(join(tmpdir(), "tp-real-evidence-"));
  try {
    const run = await runTestIR(
      {
        ...baseIr(baseUrl, [
          { id: "open", action: "navigate", path: "/" },
          { id: "click-post", action: "click", target: { testId: "post-btn" } },
        ]),
        policy: { screenshots: "always" },
      },
      { env: { baseUrl }, headless: true, artifactsDir, realTarget: true },
    );
    assert.equal(run.status, "passed");
    assert.equal(metrics.postCount, 1);
    assert.equal(run.realTarget, true);
    assert.ok(!run.artifacts.artifacts.some((item) => item.kind === "screenshot"));
    assert.ok(!run.artifacts.artifacts.some((item) => item.kind === "trace"));
    const network = JSON.parse(await readFile(join(artifactsDir, run.runId, "network.json"), "utf8")) as Array<
      Record<string, unknown>
    >;
    assert.ok(network.length > 0);
    for (const entry of network) {
      assert.equal(entry.responseBody, undefined);
      assert.equal(entry.responseHeaders, undefined);
      assert.equal(entry.requestBody, undefined);
      assert.equal(String(entry.url).includes("?"), false);
    }
    const manifest = JSON.parse(await readFile(join(artifactsDir, run.runId, "manifest.json"), "utf8")) as {
      privacy?: string;
      stepScreenshots: unknown[];
    };
    assert.match(manifest.privacy ?? "", /real-target/);
    assert.equal(manifest.stepScreenshots.length, 0);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("live meeting actions stay out of exploration, including controls with misleading labels", async t => {
  for (const label of ["快速会议", "加入会议", "预约会议", "发起视频通话", "Meet now", "Join a meeting", "/start-call"]) {
    assert.equal(isUnsafeNavigation(label), true, label);
  }
  for (const label of ["会议", "历史会议", "会议记录", "Meeting history", "/calendar"]) {
    assert.equal(isUnsafeNavigation(label), false, label);
  }
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent(`<nav>
    <button aria-label="History">快速会议</button>
    <button title="Join meeting">Room</button>
    <button data-testid="start-call">Call</button>
    <button>历史会议</button>
  </nav>`);
  const root = new URL("https://example.test");
  const buttons = page.locator("button");
  for (let i = 0; i < 3; i++) await assert.rejects(assertReadOnlyClick(buttons.nth(i), root), /已阻止/);
  await assertReadOnlyClick(buttons.nth(3), root);
});
