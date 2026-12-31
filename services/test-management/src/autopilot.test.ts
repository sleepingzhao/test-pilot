import assert from "node:assert/strict";
import { createServer, type RequestListener } from "node:http";
import { mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import Fastify from "fastify";
import sensible from "@fastify/sensible";
import { chromium } from "playwright";
import { snapshotPageContext } from "@testpilot/context-web";
import { runUiAssertion } from "@testpilot/assertions";
import { planReadOnlyCases } from "./read-only-suite.js";
import type { AutopilotJob, AutopilotRequest } from "@testpilot/detect";
import { computeIRHash, type TestIR } from "@testpilot/test-ir";
import { registerRoutes } from "./routes.js";
import { FileStore, type StoredTest } from "./store.js";
import { matchesLearnedScope, resolveScope, safePath, selectTests } from "./autopilot-scope.js";
import { runOptionsFor, searchTrialEnvironmentKey } from "./read-only-run.js";
import { pageShape, safeLabel } from "./autopilot-discovery.js";
import { saveDetection } from "./detection.js";
import { listSessionMetas, pruneSessions, sessionIdForDetect } from "./session-layout.js";

const envKeys = [
  "TESTPILOT_AUTO_APPROVE", "TESTPILOT_UI_ASSERT_TIMEOUT_MS", "TESTPILOT_REAL_BASE_URL",
  "TESTPILOT_PILOT_BASE_URL", "TESTPILOT_ALLOWED_TARGETS", "TESTPILOT_LLM_API_KEY",
  "TESTPILOT_LLM_BASE_URL", "TESTPILOT_LLM_PROVIDER", "TESTPILOT_LLM_MODEL",
  "TESTPILOT_ENV_REAL_ENTERPRISE_ID", "TESTPILOT_ENV_REAL_USER_ID", "TESTPILOT_ENV_REAL_PASSWORD",
  "TESTPILOT_ENV_REAL_ALT_ENTERPRISE_ID", "TESTPILOT_ENV_REAL_ALT_USER_ID", "TESTPILOT_ENV_REAL_ALT_PASSWORD",
  "TESTPILOT_REAL_LOGIN_PROFILE_JSON", "TESTPILOT_ENV_ADMIN_PHONE", "TESTPILOT_ENV_ADMIN_PASSWORD",
  "TESTPILOT_APPROVAL_ACTORS", "TESTPILOT_APPROVAL_TOKEN",
  "TESTPILOT_AUTOPILOT_NETWORK", "TESTPILOT_READONLY",
];

async function fixture(t: test.TestContext, listener: RequestListener, auto = true) {
  const saved = envKeys.map(key => [key, process.env[key]] as const);
  envKeys.forEach(key => delete process.env[key]);
  process.env.TESTPILOT_UI_ASSERT_TIMEOUT_MS = "500";
  if (auto) process.env.TESTPILOT_AUTO_APPROVE = "1";
  const root = await mkdtemp(join(tmpdir(), "tp-autopilot-"));
  const dataRoot = join(root, "data");
  const server = createServer(listener);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = "http://127.0.0.1:" + (server.address() as { port: number }).port;
  const store = new FileStore(dataRoot);
  await store.init();
  const makeApp = async () => {
    const app = Fastify();
    await app.register(sensible);
    registerRoutes(app, store, join(root, "artifacts"), dataRoot);
    await app.ready();
    return app;
  };
  let app = await makeApp();
  t.after(async () => {
    await app.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  });
  const payload = { target: "custom" as const, customUrl: baseUrl };
  const post = (url: string, body: object = payload) => app.inject({ method: "POST", url, payload: body });
  async function run(input: Partial<AutopilotRequest> = {}, duplicate = false) {
    const start = await post("/api/autopilot/jobs", { ...payload, ...input });
    assert.equal(start.statusCode, 202, start.body);
    const { jobId } = start.json();
    if (duplicate) {
      const extra = await post("/api/autopilot/jobs");
      assert.equal(extra.statusCode, 409);
      assert.equal(extra.json().jobId, jobId);
    }
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      const job = (await app.inject({ url: "/api/autopilot/jobs/" + jobId })).json<AutopilotJob>();
      if (job.status !== "running") {
        assert.equal(job.status, "completed", JSON.stringify(job));
        return job;
      }
      await delay(50);
    }
    throw new Error("autopilot did not finish");
  }
  return {
    post, run, baseUrl, dataRoot, artifactsRoot: join(root, "artifacts"), store,
    restart: async () => { await app.close(); app = await makeApp(); },
    preview: async () => (await post("/api/autopilot/preview")).json(),
    get: (url: string) => app.inject({ url }),
  };
}

function approved(base: string, id: string, text = "Workspace"): StoredTest {
  const ir: TestIR = {
    id, version: 1, platform: "web", baseUrl: base,
    steps: [{ id: "open", action: "navigate", path: "/" }],
    assertions: [{ id: "check", type: "ui", contains: text, oracle: "human-approved" }],
  };
  return { id, ir, projectId: "default", title: id, irHash: computeIRHash(ir),
    approvalStatus: "approved", updatedAt: new Date().toISOString() };
}

test("preview lists only approved, runnable cases that explicitly allow writes", async t => {
  const f = await fixture(t, (_, res) => res.end());
  await f.store.saveTest(approved(f.baseUrl, "read"));
  for (const id of ["write", "draft", "stale", "other"]) {
    const item = approved(f.baseUrl, id);
    item.ir.policy = { allowMutation: true };
    if (id !== "stale") item.irHash = computeIRHash(item.ir);
    if (id === "draft") item.approvalStatus = "draft";
    if (id === "other") item.learnedScope = "another-scope";
    await f.store.saveTest(item);
  }
  const preview = await f.preview();
  assert.equal(preview.approved, 2);
  assert.equal(preview.blocked, 1);
  assert.deepEqual(preview.mutationTestIds, ["write"]);
});

test("learn stable headings and exact accessible buttons, never accept lookalike text on replay", async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const snapshot = async (html: string) => {
    await page.setContent(html);
    const { elements } = await snapshotPageContext(page, undefined, { skipRecordControls: true });
    return { route: "/reports", elements };
  };
  const generate = (surface: Awaited<ReturnType<typeof snapshot>>) => planReadOnlyCases({
    detectionId: "report", targetMode: "custom", tests: [], autonomous: { scopeKey: "local" },
    profile: { version: 1, target: { url: "https://example.test/", mode: "passive" },
      surfaces: [surface], questions: [], signals: [], capabilities: [] },
  })[0]?.ir.assertions.find(a => a.id === "visible");
  const ctx = { page, network: [], resolveRequestRef: () => undefined };
  const first = await snapshot("<h1>Good morning, Sam</h1><h5>Audit reports</h5>");
  const title = generate(first)!;
  assert.deepEqual(title.target, { role: "heading", name: "Audit reports" });
  const later = await snapshot("<h1>晚上好，测试员</h1><h6>Audit reports</h6>");
  assert.deepEqual(generate(later), title);
  assert.equal(pageShape(first, []).fingerprint, pageShape(later, []).fingerprint);
  assert.equal((await runUiAssertion(title, ctx)).passed, true);
  const changed = await snapshot("<h1>Good evening, Sam</h1><h6>Draft reports</h6><p>Audit reports</p>");
  assert.notEqual(pageShape(first, []).fingerprint, pageShape(changed, []).fingerprint);
  assert.equal((await runUiAssertion(title, ctx)).passed, false);
  assert.equal(generate(await snapshot("<h1>Good afternoon, Sam</h1>")), undefined);
  assert.equal(generate(await snapshot("<h2>早安，测试员</h2>")), undefined);
  const button = '<button aria-label="Export options"><svg></svg></button>';
  const icon = generate(await snapshot(button))!;
  assert.deepEqual(icon.target, { role: "button", name: "Export options" });
  assert.equal((await runUiAssertion(icon, ctx)).passed, true);
  assert.equal(generate(await snapshot("<nav>" + button + "</nav>" + button)), undefined);
  assert.equal(generate(await snapshot("<nav>" + button + "</nav>")), undefined);
  assert.equal(generate(await snapshot('<button aria-label="Collapse panel" aria-expanded="true"></button>')), undefined);
  await snapshot('<p>Export options</p><button aria-label="Export options preview"></button>');
  assert.equal((await runUiAssertion(icon, ctx)).passed, false);
});

test("cold learning, restart, reuse, new menu and control: no duplicate browser exploration", async t => {
  const launch = t.mock.method(chromium, "launch");
  const requests: string[] = [];
  let changed = false;
  const f = await fixture(t, (req, res) => {
    requests.push(req.url!);
    res.setHeader("content-type", "text/html; charset=utf-8");
    if (req.url === "/orders") return res.end("<h1>Orders overview</h1>");
    if (req.url === "/catalog") return res.end("<h1>Product catalog</h1>");
    res.end('<nav><a href="/orders">Orders</a><a href="/logout">Exit</a><a href="/delete">Delete</a>' +
      '<a href="/private?token=abc">Private</a><a href="https://other.invalid">Other</a>' +
      (changed ? '<a href="/catalog">Catalog</a>' : "") + '</nav><h1>Workspace</h1>' +
      (changed ? '<button data-testid="view-price">View price</button>' : ""));
  });
  const first = await f.run({}, true);
  assert.equal(first.outcome, "passed", JSON.stringify(first));
  assert.equal(launch.mock.callCount(), 1, "discovery, trials and the baseline share one browser");
  assert.deepEqual(first.pages.added, ["/", "/orders"]);
  assert.equal(first.pages.opened, 2);
  assert.equal(first.trials.length, 2);
  assert.equal(first.regression.passed, 2);
  assert.equal(first.analysis.analyzed, 0);
  assert.ok(first.batchId);
  assert.equal((await f.store.getBatch(first.batchId))?.mode, "selected");
  const initial = await f.store.listTests();
  assert.ok(initial.every(test => test.autoApproved && test.ir.policy?.readOnlyNetwork));
  assert.equal((await f.store.listRuns()).filter(r => r.trial).length, 2);
  assert.equal((await f.store.listRuns()).filter(r => !r.trial).length, 2);
  assert.ok(requests.every(path => ["/", "/orders", "/favicon.ico"].includes(path)), JSON.stringify(requests));
  await f.restart();
  assert.equal((await f.preview()).lastJob.id, first.id);
  requests.length = 0;
  const second = await f.run();
  assert.equal(second.pages.opened, 0);
  assert.equal(second.pages.observed, 2);
  assert.equal(launch.mock.callCount(), 2, "a repeated job launches just one browser");
  assert.equal(second.trials.length, 0);
  assert.equal(second.regression.passed, 2);
  assert.notEqual(second.batchId, first.batchId);
  assert.deepEqual(requests.filter(path => path !== "/favicon.ico").sort(), ["/", "/orders"]);
  assert.deepEqual(await f.store.listTests(), initial);

  changed = true;
  const third = await f.run();
  assert.deepEqual(third.pages.changed, ["/"]);
  assert.deepEqual(third.pages.added, ["/catalog"]);
  assert.equal(third.pages.opened, 1);
  assert.equal(third.trials.length, 2, JSON.stringify(third));
  assert.equal(third.regression.total, 2);
  const fourth = await f.run();
  assert.equal(fourth.regression.passed, 4);
  assert.equal(fourth.pages.opened, 0);
  assert.equal(fourth.trials.length, 0);
  assert.equal((await f.store.listTests()).length, 4);
  const memoryDir = join(f.dataRoot, "autopilot");
  const memory = await readFile(join(memoryDir, (await readdir(memoryDir))[0]!), "utf8");
  assert.doesNotMatch(memory, /token=abc|Workspace|view-price|other\.invalid/);
});

test("a lost menu remains a gap even when its old deep link still passes directly", async t => {
  let menu = true;
  const f = await fixture(t, (req, res) => {
    res.setHeader("content-type", "text/html");
    if (req.url === "/orders") return res.end("<h1>Order history</h1>");
    res.end("<h1>Workspace</h1>" + (menu ? '<nav><a href="/orders">Orders</a></nav>' : ""));
  });
  assert.equal((await f.run()).regression.passed, 2);
  menu = false;
  const lost = await f.run();
  assert.equal(lost.regression.passed, 2);
  assert.equal(lost.outcome, "review");
  assert.equal(lost.pages.opened, 0);
  assert.deepEqual(lost.pages.changed, ["/"]);
  assert.match(lost.issues[0]!.reason, /导航入口.*orders/);
  await f.restart();
  assert.deepEqual((await f.run()).issues, lost.issues);
  menu = true;
  const restored = await f.run();
  assert.equal(restored.outcome, "passed");
  assert.equal(restored.pages.opened, 0);
  assert.equal(restored.trials.length, 0);
  menu = false;
  assert.equal((await f.run()).outcome, "review");
  assert.equal((await f.run({ mode: "refresh" })).outcome, "passed");
  assert.equal((await f.store.listTests()).length, 2);
});

test("audit storage failure cannot publish a runnable test and does not lose the passing trial", async t => {
  const f = await fixture(t, (_req, res) => res.end("<h1>Workspace</h1>"));
  const audit = join(f.dataRoot, "audit.jsonl");
  await mkdir(audit);
  const first = await f.run();
  assert.equal(first.outcome, "review");
  assert.equal(first.regression.total, 0);
  assert.equal(first.trials[0]?.status, "passed");
  assert.equal(first.trials[0]?.approved, false);
  assert.match(first.trials[0]?.note ?? "", /审计/);
  const test = (await f.store.listTests())[0]!;
  assert.equal(test.approvalStatus, "draft");
  assert.equal((await f.store.getRun(first.trials[0]!.runId!))?.status, "passed");
  const path = "/api/tests/" + test.id;
  const review = (await f.get(path)).json();
  const manual = await f.post(path + "/approve", { irHash: review.irHash, assertionConfigHash: review.currentAssertionConfigHash });
  assert.equal(manual.statusCode, 500, manual.body);
  assert.deepEqual(await f.store.getTest(test.id), test);
  await rm(audit, { recursive: true });
  const retry = await f.run({ mode: "refresh" });
  assert.equal(retry.regression.passed, 1);
  assert.equal(retry.trials[0]?.approved, true);
  const record = JSON.parse(await readFile(audit, "utf8"));
  assert.equal(record.actor, "auto:testpilot");
  assert.equal(record.testId, test.id);
});

test("a path or label containing private data is ineligible for autonomous drafts", async t => {
  await fixture(t, (_req, res) => res.end("unused"));
  process.env.TESTPILOT_ENV_ADMIN_PASSWORD = "sample-fixture-value";
  process.env.TESTPILOT_ENV_REAL_USER_ID = "sample-test-id";
  assert.ok(safeLabel("Order summary"));
  assert.ok(safePath("/products/weekly"));
  assert.ok(safePath("/%E8%AE%A2%E5%8D%95"));
  for (const value of ["user@example.test", "13800000000", "sample-fixture-value", "sample-test-id",
    "access_token", "password", "api-key", "token=fixture"]) {
    assert.equal(safeLabel(value), false, value);
    assert.equal(safePath("/profiles/" + encodeURIComponent(value)), false, value);
  }
  for (const value of ["/token/abc", "/session/example", "/u/%2540private", "/a?x=1", "/bad%"]) {
    assert.equal(safePath(value), false, value);
  }
});

test("an unapproved trial is never a regression, and a manual draft survives refresh", async t => {
  const f = await fixture(t, (_req, res) => res.end("<h1>Workspace</h1>"), false);
  const first = await f.run();
  assert.equal(first.outcome, "review", JSON.stringify(first));
  assert.equal(first.trials[0]?.approved, false);
  assert.equal(first.trials[0]?.status, "passed");
  assert.equal(first.regression.total, 0);
  assert.equal(first.batchId, undefined);
  const draft = (await f.store.listTests())[0]!;
  draft.ir.assertions[0]!.contains = "editor preserves this";
  await f.store.saveTest(draft);
  const second = await f.run();
  assert.equal(second.pages.opened, 0);
  assert.equal(second.trials.length, 0);
  assert.deepEqual(second.draftIds, [draft.id]);
  assert.equal(second.previousTrials, undefined, "old evidence must not be offered for an edited draft");
  process.env.TESTPILOT_AUTO_APPROVE = "1";
  const refresh = await f.run({ mode: "refresh" });
  assert.equal(refresh.trials[0]?.status, "skipped");
  assert.deepEqual(await f.store.listTests(), [draft]);
  const replay = await f.run({ mode: "replay" });
  assert.equal(replay.outcome, "empty");
  assert.equal((await f.store.listRuns()).length, 1);
  assert.equal((await f.post("/api/projects/default/runs", { testIds: [] })).statusCode, 400);
});

test("a refresh can qualify unchanged new-control drafts without replaying them on ordinary scans", async t => {
  let added = false;
  const f = await fixture(t, (_req, res) => res.end('<h1>Workspace</h1>' +
    (added ? '<button data-testid="price">Show price</button>' : "")));
  assert.equal((await f.run()).regression.passed, 1);
  delete process.env.TESTPILOT_AUTO_APPROVE;
  added = true;
  const changed = await f.run();
  assert.equal(changed.outcome, "review");
  assert.equal(changed.trials.length, 1);
  const draft = changed.trials[0]!;
  assert.match(draft.testId, /-controls$/);
  assert.equal(draft.approved, false);
  process.env.TESTPILOT_AUTO_APPROVE = "1";
  const same = await f.run();
  assert.equal(same.trials.length, 0);
  assert.equal(same.previousTrials?.[0]?.runId, draft.runId);
  const refresh = await f.run({ mode: "refresh" });
  assert.equal(refresh.trials.length, 1);
  assert.equal(refresh.trials[0]?.testId, draft.testId);
  assert.notEqual(refresh.trials[0]?.runId, draft.runId);
  assert.equal(refresh.trials[0]?.approved, true);
  const final = await f.run();
  assert.equal(final.regression.passed, 2);
  assert.equal(final.trials.length, 0);
});

test("grouped trials survive retention as one session and never inflate the formal batch", async t => {
  const f = await fixture(t, (req, res) => {
    res.setHeader("content-type", "text/html");
    res.end(req.url === "/" ? '<h1>Workspace</h1><nav><a href="/orders">Orders</a><a href="/stock">Stock</a></nav>' :
      "<h1>Catalog " + req.url + "</h1>");
  });
  const job = await f.run();
  assert.equal(job.trials.length, 3);
  assert.equal(job.regression.total, 3);
  const pruned = await pruneSessions({ dataRoot: f.dataRoot, artifactsRoot: f.artifactsRoot, keepSessions: 2 });
  assert.equal(pruned.sessions.length, 2);
  const meta = (await listSessionMetas(f.dataRoot)).find(m => m.id === "session_" + job.id);
  assert.equal(meta?.kind, "trial");
  assert.equal(meta?.status, "passed");
  assert.deepEqual(meta?.runIds, job.trials.map(r => r.runId));
  await f.store.init();
  assert.equal((await f.store.listRuns(Infinity, "trial")).length, 3);
  assert.equal((await f.store.listRuns(Infinity, "batch")).length, 3);
  for (const trial of job.trials) {
    const result = await f.get("/api/runs/" + trial.runId);
    assert.equal(result.statusCode, 200);
    assert.equal(result.json().trial, true);
    assert.equal(result.json().batchId, undefined);
    const stored = (await f.store.getRun(trial.runId!))!;
    assert.ok(stored.artifacts.dir.includes("session_" + job.id));
    await readFile(join(stored.artifacts.dir, "network.json"));
    await assert.rejects(f.store.saveRun({ ...stored, trialGroupId: "batch_other" }), /invalid trial group/);
  }
});

test("an observed SPA tab is learned once and the click is replayed as IR", async t => {
  const f = await fixture(t, (_req, res) => {
    res.setHeader("content-type", "text/html");
    res.end('<nav><button role="tab" type="button" onclick="document.querySelector(\'h1\').innerText=\'New schedule\'">Calendar</button></nav><h1>Workspace</h1>');
  });
  const first = await f.run();
  assert.equal(first.regression.passed, 2, JSON.stringify(first));
  const learned = (await f.store.listTests()).find(item => item.ir.steps.some(s => s.id === "switch-view"));
  assert.deepEqual(learned?.ir.steps[1]?.target, { role: "tab", name: "Calendar" });
  assert.equal(learned?.ir.assertions[0]?.target?.name, "New schedule");
  const second = await f.run();
  assert.equal(second.pages.opened, 0);
  assert.equal(second.trials.length, 0);
  assert.equal(second.regression.passed, 2);
});

test("a collapsed sortable sidebar waits for late shadow content and replays the learned path", async t => {
  const visits: string[] = [];
  let broken = false;
  const f = await fixture(t, (req, res) => {
    visits.push(req.url!);
    res.setHeader("content-type", "text/html; charset=utf-8");
    if (req.url === "/boot") return res.end("<h1>Private bootstrap</h1>");
    res.end(`<button id="toggle" aria-expanded="false" aria-label="展开侧栏" onclick="expand()">≡</button>
      <div id="rail" hidden style="width:134px">
        <div role="button" aria-roledescription="sortable" onclick="show('files')">Files</div>
        <div role="button" aria-roledescription="sortable" onclick="show('notes')">Notes</div>
        <div role="button" aria-roledescription="sortable" onclick="show('books')">Books</div>
        <div role="button" aria-roledescription="sortable" onclick="show('delete')">删除</div>
      </div>
      <button onclick="show('profile')">Profile</button><div id="view"></div>
      <script>
        function expand(){
          localStorage.setItem("expanded","yes"); rail.hidden=false;
          toggle.setAttribute("aria-expanded","true"); toggle.setAttribute("aria-label","收起侧栏");
        }
        if (localStorage.expanded) expand();
        function show(section) {
          fetch("/observed/" + section);
          history.pushState({}, "", "/area/"+section+"?layout=private-layout");
          view.innerHTML='<iframe style="display:none" src="/boot"></iframe><div role="status" data-testid="spinner">Loading</div>';
          if (${broken} && section === "files") return;
          setTimeout(() => {
            view.innerHTML="";
            view.attachShadow({ mode:"open" }).innerHTML = section === "books"
              ? '<input type="search" placeholder="Search books">'
              : '<div role="radiogroup" aria-label="'+ section +' display"><button role="radio">List</button></div>';
          }, 190);
        }
      </script>`);
  });
  const first = await f.run();
  assert.equal(first.outcome, "passed", JSON.stringify(first));
  assert.equal(first.pages.opened, 4);
  assert.equal(first.regression.passed, 4);
  const cases = await f.store.listTests();
  const files = cases.find(c => c.ir.steps[2]?.target?.name === "Files");
  assert.deepEqual(files?.ir.steps.map(s => s.id), ["open", "expand-navigation", "switch-view"]);
  assert.deepEqual(files?.ir.assertions.find(a => a.id === "visible")?.target, { role: "radiogroup", name: "files display" });
  assert.equal(files?.ir.assertions.find(a => a.id === "routed")?.urlIncludes, "/area/files");
  assert.ok(cases.some(c => c.ir.assertions.some(a => a.target?.placeholder === "Search books")));
  assert.doesNotMatch(JSON.stringify(cases), /spinner|private-layout|Private bootstrap/);
  assert.ok(!visits.some(url => /delete|profile/.test(url)));
  visits.length = 0;
  await f.restart();
  const repeat = await f.run();
  assert.equal(repeat.outcome, "passed", JSON.stringify(repeat));
  assert.equal(repeat.pages.opened, 0);
  assert.equal(repeat.trials.length, 0);
  assert.deepEqual(visits.filter(url => url.startsWith("/observed/")).sort(), ["/observed/books", "/observed/files", "/observed/notes"]);
  broken = true;
  const regression = await f.run({ mode: "replay" });
  assert.equal(regression.outcome, "failed");
  assert.equal(regression.regression.passed, 3);
  assert.equal(regression.issues[0]?.testId, files!.id);
  assert.deepEqual(await f.store.getTest(files!.id), files);
});

test("autonomous discovery leaves ambiguous toggles and non-navigation lists alone", async t => {
  const clicks: string[] = [];
  const f = await fixture(t, (req, res) => {
    if (req.url?.startsWith("/clicked")) clicks.push(req.url);
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(`<h1>Orders</h1><button aria-expanded="false" onclick="fetch('/clicked/toggle')">展开菜单</button>
      <button aria-expanded="false" onclick="fetch('/clicked/another')">展开侧栏</button>
      <form style="width:120px">${["Left","Right","Center"].map(label =>
        '<div role="button" aria-roledescription="sortable" onclick="fetch(\'/clicked/card\')">' + label + '</div>').join("")}</form>`);
  });
  const job = await f.run();
  assert.equal(job.regression.passed, 1);
  assert.equal(job.pages.opened, 1);
  assert.deepEqual(clicks, []);
});

test("hash-routed views keep separate approvals and a changed address cannot hide a stale page", async t => {
  let broken = false;
  const f = await fixture(t, (_req, res) => {
    res.setHeader("content-type", "text/html");
    res.end(`<nav><a href="#/orders">Orders</a><a href="#/delete">No</a>
      <a href="#/private?token=never">Private</a><a href="#help">Anchor</a></nav>
      <h1 data-testid="shared-heading">Workspace</h1>
      <script>function route() {
        document.querySelector('h1').innerText = location.hash === '#/orders' && !${broken}
          ? "Order history" : "Workspace";
      } route(); window.addEventListener("hashchange", route);</script>`);
  });
  const first = await f.run();
  assert.deepEqual(first.pages.added, ["/", "/#/orders"]);
  assert.equal(first.regression.passed, 2, JSON.stringify(first));
  const test = (await f.store.listTests()).find(t => t.ir.steps[0]?.path === "/#/orders");
  assert.equal(test?.ir.assertions.find(a => a.id === "visible")?.target?.name, "Order history");
  assert.equal(test?.ir.assertions.find(a => a.id === "routed")?.urlIncludes, "/#/orders");
  const next = await f.run();
  assert.equal(next.pages.opened, 0);
  assert.equal(next.trials.length, 0);
  broken = true;
  const regression = await f.run();
  assert.equal(regression.outcome, "failed");
  assert.equal(regression.regression.passed, 1);
  assert.equal(regression.issues[0]!.testId, test!.id);
  assert.deepEqual(await f.store.getTest(test!.id), test);
});

test("a detail check must actually leave the list, even when its link later changes", async t => {
  let noOp = false;
  const requests: string[] = [];
  const f = await fixture(t, (req, res) => {
    requests.push(req.url!);
    res.setHeader("content-type", "text/html");
    if (req.url === "/details/alpha") return res.end("<h1>Alpha record</h1><p>Item details</p>");
    res.end(`<h1>Collection</h1><table data-testid="records">
      <tr><th>Position</th></tr>
      <tr><td><a href="/details/alpha" ${noOp ? 'onclick="return false"' : ''}>Alpha record</a></td></tr>
      <tr><td><a href="/delete">Other record</a></td></tr></table>`);
  });
  const first = await f.run();
  assert.equal(first.outcome, "passed", JSON.stringify(first));
  assert.ok(first.trials.some(item => item.testId.endsWith("-detail")));
  assert.equal(first.regression.passed, 2);
  assert.equal(requests.filter(path => path === "/details/alpha").length, 2);
  assert.ok(!requests.includes("/delete"));
  noOp = true;
  const next = await f.run();
  assert.equal(next.outcome, "failed", JSON.stringify(next));
  assert.equal(next.regression.passed, 1);
  assert.match(next.issues[0]!.testId ?? "", /-detail$/);
  assert.equal(next.pages.opened, 0);
});

test("a new accessible button is checked without clicking it or depending on row actions", async t => {
  let added = false;
  let label = "First row";
  let clicks = 0;
  const f = await fixture(t, (req, res) => {
    if (req.url === "/clicked") clicks++;
    res.setHeader("content-type", "text/html");
    res.end('<h1>Workspace</h1><ul><li><button>' + label + '</button></li></ul>' +
      (added ? '<button onclick="fetch(\'/clicked\')">Open profile</button><button>More</button><button>More</button>' : ""));
  });
  assert.equal((await f.run()).regression.passed, 1);
  label = "Different row";
  const same = await f.run();
  assert.deepEqual(same.pages.changed, []);
  added = true;
  const changed = await f.run();
  assert.equal(changed.trials.length, 1, JSON.stringify(changed));
  const controls = (await f.store.getTest(changed.trials[0]!.testId))!.ir;
  assert.deepEqual(controls.assertions.map(a => a.target), [{ role: "button", name: "Open profile" }]);
  assert.deepEqual(controls.steps.map(s => s.action), ["navigate"]);
  added = false;
  const missing = await f.run();
  assert.equal(missing.outcome, "failed");
  assert.equal(missing.regression.passed, 1);
  assert.equal(clicks, 0);
});

test("a real assertion failure stays failed across repeated and unavailable model analyses", async t => {
  const prompts: string[] = [];
  let bad = false;
  const f = await fixture(t, (req, res) => {
    if (req.url === "/chat/completions") {
      let data = "";
      req.on("data", chunk => { data += chunk; });
      req.on("end", () => {
        prompts.push(data);
        if (bad) { res.writeHead(503); res.end("private error detail"); return; }
        res.setHeader("content-type", "application/json");
        const content = JSON.stringify({ items: [{ index: 0, advice: "检查业务断言对应的数据是否加载。" }], verdict: "passed" });
        res.end(JSON.stringify({ choices: [{ message: { content } }], usage: { total_tokens: 30 } }));
      });
      return;
    }
    res.setHeader("content-type", "text/html");
    res.end("<h1>Workspace</h1><p>PRIVATE_PAGE_BODY</p>");
  });
  process.env.TESTPILOT_LLM_PROVIDER = "custom";
  process.env.TESTPILOT_LLM_BASE_URL = f.baseUrl;
  process.env.TESTPILOT_LLM_MODEL = "fixture-local";
  process.env.TESTPILOT_LLM_API_KEY = "local-fixture-only";
  const original = approved(f.baseUrl, "private-case", "PRIVATE_EXPECTED_TEXT");
  await f.store.saveTest(original);
  const first = await f.run();
  assert.equal(first.outcome, "failed", JSON.stringify(first));
  assert.equal(first.analysis.tokens, 30);
  assert.equal(first.issues[0]?.source, "llm");
  assert.equal(prompts.length, 1);
  assert.doesNotMatch(prompts[0]!, /PRIVATE|private-case|local-fixture-only|127\.0\.0\.1|Workspace|screenshot/);
  const saved = await f.store.getRun(first.issues[0]!.runId!);
  assert.equal(saved?.status, "failed");
  assert.equal(saved?.metrics.llmTokensUsed, 0);
  assert.deepEqual(await f.store.getTest(original.id), original);
  await f.restart();
  const second = await f.run();
  assert.equal(second.outcome, "failed");
  assert.equal(second.analysis.reused, 1);
  assert.equal(second.issues[0]?.source, "memory");
  assert.equal(prompts.length, 1);
  bad = true;
  await f.store.saveTest(approved(f.baseUrl, "private-case", "new expectation"));
  const failure = await f.run();
  assert.equal(failure.outcome, "failed");
  assert.equal(failure.analysis.state, "fallback");
  assert.equal(failure.issues[0]?.source, "rules");
  assert.doesNotMatch(JSON.stringify(failure), /private error detail/);
  assert.equal(prompts.length, 2);
  assert.equal((await f.run({ mode: "replay" })).analysis.state, "off");
  assert.equal((await f.run({ llm: false })).analysis.state, "off");
  assert.equal(prompts.length, 2);
});

test("scope blocks stale approvals, different tenants, mixed actors and out-of-scope targets", async t => {
  const f = await fixture(t, (_req, res) => res.end("unused"));
  const scope = resolveScope({ target: "custom", customUrl: f.baseUrl }, f.store.project());
  const stale = approved(f.baseUrl, "stale");
  stale.irHash = "old";
  const mixed = approved(f.baseUrl, "mixed");
  mixed.ir.actors = [{ id: "primary" }, { id: "two", baseUrl: "http://localhost:8765" }];
  mixed.irHash = computeIRHash(mixed.ir);
  const wrong = { ...approved(f.baseUrl, "wrong"), learnedScope: "another-tenant" };
  const oldConfig = { ...approved(f.baseUrl, "old-config"), assertionConfigHash: "old" };
  const selection = selectTests(scope, [
    approved("http://127.0.0.1:12345", "other"), stale, mixed, wrong, oldConfig, approved(f.baseUrl, "good"),
  ], "new");
  assert.deepEqual(selection.approved.map(item => item.id), ["good"]);
  assert.deepEqual(selection.blocked.map(item => item.testId), ["stale", "mixed", "old-config"]);
  for (const payload of [
    {}, { target: "other" }, { target: "custom", customUrl: f.baseUrl + "/a?token=hidden" },
    { target: "custom", customUrl: "https://not-allowed.invalid" },
    { target: "demo", mode: "unknown" }, { target: "real" },
  ]) assert.equal((await f.post("/api/autopilot/jobs", payload)).statusCode, 400);
  assert.equal((await f.get("/api/autopilot/jobs/not-a-job")).statusCode, 404);
});

test("content edits and row order do not trigger discovery but structure changes do", () => {
  const sample = (names: string[], id = "field") => pageShape({
    route: "/orders",
    elements: [{ role: "textbox", testId: id }, ...names.map(name => ({ role: "cell", name }))],
  }, []);
  const first = sample(["Anna", "Lee"]);
  assert.deepEqual(first, sample(["Lee", "Another", "New"]));
  assert.notEqual(first.fingerprint, sample(["Anna", "Lee"], "new-field").fingerprint);
  assert.doesNotMatch(JSON.stringify(first), /Anna|Lee|field/);
});

for (const target of ["pilot", "real"] as const) {
  test(target + " login uses a fresh context for every trial and replay, keeping credentials out of learned state", async t => {
    let logins = 0;
    const f = await fixture(t, (req, res) => {
      res.setHeader("content-type", "text/html; charset=utf-8");
      if (req.method === "POST" && req.url === "/auth") {
        logins++;
        res.writeHead(302, { location: "/home", "set-cookie": "test-login=ok; Path=/" });
        return res.end();
      }
      if (req.headers.cookie?.includes("test-login=ok")) {
        return res.end('<h1>我的工单</h1><button>sample-identity</button><p>sample-protected-body</p>');
      }
      res.end('<button type="button" role="tab">密码</button><form method="POST" action="/auth">' +
        '<label>手机号<input type="tel" name="username"></label>' +
        '<input name="password" type="password" placeholder="请输入密码"><button type="submit">登录</button></form>');
    });
    if (target === "real") {
      process.env.TESTPILOT_REAL_BASE_URL = f.baseUrl;
      process.env.TESTPILOT_ENV_REAL_ENTERPRISE_ID = "sample-enterprise";
      process.env.TESTPILOT_ENV_REAL_USER_ID = "sample-identity";
      process.env.TESTPILOT_ENV_REAL_PASSWORD = "sample-credential";
    } else {
      process.env.TESTPILOT_PILOT_BASE_URL = f.baseUrl;
      process.env.TESTPILOT_ENV_ADMIN_PHONE = "sample-identity";
      process.env.TESTPILOT_ENV_ADMIN_PASSWORD = "sample-credential";
    }
    const first = await f.run({ target });
    assert.equal(first.outcome, "passed", JSON.stringify(first));
    assert.equal(first.regression.passed, 1);
    assert.equal(logins, 3, "discovery, trial and regression must have separate login state");
    const learned = (await f.store.listTests())[0]!;
    assert.equal(learned.ir.policy?.readOnlyNetwork, true);
    assert.equal(learned.ir.baseUrlRef, target === "real" ? "real-env" : "pilot-admin");
    if (target === "pilot") assert.ok(learned.ir.actors?.[0]?.loginSteps?.some(s => s.valueRef === "env.adminPassword"));
    await f.restart();
    const next = await f.run({ target });
    assert.equal(next.regression.passed, 1, JSON.stringify(next));
    assert.equal(next.pages.opened, 0);
    assert.equal(next.pages.observed, 1);
    assert.equal(next.trials.length, 0);
    assert.equal(logins, 4);
    const privateContent = /sample-(?:identity|enterprise|credential|protected-body)/;
    const saved = await readFile(join(f.dataRoot, "autopilot", learned.learnedScope + ".json"), "utf8");
    assert.doesNotMatch(saved + JSON.stringify(learned), privateContent);
    const runs = await f.store.listRuns();
    assert.equal(runs.length, 3);
    for (const run of runs) {
      assert.equal(run.readOnly, true);
      assert.doesNotMatch(JSON.stringify(run), privateContent);
      for (const item of run.artifacts.artifacts) {
        assert.ok(!["trace", "screenshot"].includes(item.kind));
        assert.doesNotMatch(await readFile(item.path, "utf8"), privateContent);
      }
    }
  });
}

test("normal application queries need a server opt-in, keep navigation guards, and never borrow guarded approval", async t => {
  let queries = 0, unsafe = 0, changed = false;
  const f = await fixture(t, (req, res) => {
    res.setHeader("content-type", "text/html; charset=utf-8");
    if (req.url === "/query" && req.method === "POST") {
      queries++;
      return res.end("OK");
    }
    if (req.url === "/delete") unsafe++;
    res.end(`<main id="ready">Dashboard</main>
      <nav><button role="tab" onclick="location.href='/delete'">删除</button>
        <button role="tab" onclick="${changed ? "location.href='/delete'" : "document.querySelector('h1').textContent='Order report'"}">Orders</button></nav>
      <script>fetch('/query',{method:'POST'}).then(r=>r.ok && document.body.insertAdjacentHTML("beforeend","<h1>Summary</h1>"))</script>`);
  });
  process.env.TESTPILOT_REAL_BASE_URL = f.baseUrl;
  process.env.TESTPILOT_ENV_REAL_ENTERPRISE_ID = "fake-tenant";
  process.env.TESTPILOT_ENV_REAL_USER_ID = "fake-user";
  process.env.TESTPILOT_ENV_REAL_PASSWORD = "fake-pass";
  process.env.TESTPILOT_REAL_LOGIN_PROFILE_JSON = JSON.stringify({ readySelector: "#ready" });
  const preview = async () => (await f.post("/api/autopilot/preview", { target: "real", network: "application" })).json();
  assert.equal((await preview()).network, "guarded");
  process.env.TESTPILOT_AUTOPILOT_NETWORK = "application";
  assert.equal((await preview()).network, "application");
  const first = await f.run({ target: "real" });
  assert.equal(first.outcome, "passed", JSON.stringify(first));
  assert.equal(first.regression.passed, 2);
  const learned = await f.store.listTests();
  assert.ok(learned.every(test => test.ir.policy?.guardNavigation && !test.ir.policy.readOnlyNetwork));
  assert.ok(queries > 0);
  changed = true;
  const second = await f.run({ target: "real", mode: "replay" });
  assert.equal(second.outcome, "failed", JSON.stringify(second));
  assert.equal(second.regression.passed, 1);
  assert.equal(unsafe, 0);
  process.env.TESTPILOT_READONLY = "1";
  const guarded = await preview();
  assert.equal(guarded.network, "guarded");
  assert.equal(guarded.approved, 0);
  assert.equal(guarded.knownPages, 0);
  assert.ok(learned.every(test => !matchesLearnedScope(test, f.store.project())));
  assert.equal((await f.run({ target: "real", mode: "replay" })).outcome, "empty");
});

test("a tenant change invalidates learned tests on both autonomous and manual entry points", async t => {
  const f = await fixture(t, (_req, res) => res.end("unused"));
  process.env.TESTPILOT_REAL_BASE_URL = f.baseUrl;
  process.env.TESTPILOT_ENV_REAL_ENTERPRISE_ID = "group-one";
  process.env.TESTPILOT_ENV_REAL_USER_ID = "actor-one";
  process.env.TESTPILOT_ENV_REAL_PASSWORD = "fixture-value";
  const scope = () => resolveScope({ target: "real" }, f.store.project());
  const learned = approved(f.baseUrl, "learned");
  delete learned.ir.baseUrl;
  learned.ir.baseUrlRef = "real-env";
  learned.irHash = computeIRHash(learned.ir);
  learned.learnedScope = scope().key;
  await f.store.saveTest(learned);
  assert.equal(matchesLearnedScope(learned, f.store.project()), true);
  assert.deepEqual(selectTests(scope(), [learned], "").approved, [learned]);
  const two = structuredClone(learned);
  two.ir.actors = [{ id: "primary" }, { id: "agent", account: "alt" }];
  two.irHash = computeIRHash(two.ir);
  assert.match(selectTests(scope(), [two], "").blocked[0]!.reason, /第二账号/);
  const envKey = () => searchTrialEnvironmentKey(two.ir, runOptionsFor(f.baseUrl, "", "", two.ir));
  process.env.TESTPILOT_ENV_REAL_ALT_ENTERPRISE_ID = "group-one";
  process.env.TESTPILOT_ENV_REAL_ALT_USER_ID = "second-login";
  process.env.TESTPILOT_ENV_REAL_ALT_PASSWORD = "fixture-value";
  const key = envKey();
  assert.deepEqual(selectTests(scope(), [two], "").approved, [two]);
  process.env.TESTPILOT_ENV_REAL_ALT_USER_ID = "another-login";
  assert.notEqual(envKey(), key);
  process.env.TESTPILOT_ENV_REAL_PASSWORD = "rotated";
  assert.equal(scope().key, learned.learnedScope);
  process.env.TESTPILOT_ENV_REAL_ENTERPRISE_ID = "group-two";
  assert.notEqual(scope().key, learned.learnedScope);
  assert.equal(matchesLearnedScope(learned, f.store.project()), false);
  assert.equal(selectTests(scope(), [learned], "").approved.length, 0);
  assert.equal((await f.post("/api/projects/default/runs", { testId: learned.id })).statusCode, 409);
  assert.equal((await f.post("/api/tests/learned/trial-run", { ir: learned.ir })).statusCode, 409);
  assert.equal((await f.post("/api/tests/learned/approve", {})).statusCode, 409);
  assert.equal((await f.store.listRuns()).length, 0);
});

test("a scan cannot replace a concurrently saved edit, approval or deletion", async t => {
  const { store } = await fixture(t, (_req, res) => res.end("unused"));
  const draft: StoredTest = { ...approved("http://localhost", "one"), approvalStatus: "draft" };
  const results = await Promise.all([store.createTest(draft), store.createTest(draft)]);
  assert.deepEqual(results.sort(), [false, true]);
  const manual = { ...draft, title: "manual" };
  await store.saveTest(manual);
  assert.equal(await store.saveTestIfCurrent(draft, { ...draft, approvalStatus: "approved" }), false);
  assert.deepEqual(await store.getTest(draft.id), manual);
  const current = { ...manual, approvalStatus: "approved" as const };
  assert.equal(await store.saveTestIfCurrent(manual, current), true);
  assert.equal(await store.saveTestIfCurrent(manual, draft), false);
  await store.deleteTest(draft.id);
  assert.equal(await store.saveTestIfCurrent(current, draft), false);
  assert.equal(await store.getTest(draft.id), undefined);
});

test("search pairs are trialled in order and an ignored filter fails the next real replay", async t => {
  let ignore = false;
  const f = await fixture(t, (_req, res) => {
    res.setHeader("content-type", "text/html");
    res.end(`<h1>Member search</h1><input type="search" data-testid="member-search">
      <table data-testid="records"><tr><th>Member</th></tr>
      <tr><td>Alpha</td></tr><tr><td>Beta</td></tr></table>
      <script>document.querySelector("input").onkeyup = function(event) {
        if (event.key !== 'Enter' || ${ignore}) return;
        for (const cell of document.querySelectorAll("td")) cell.parentNode.hidden = !cell.innerText.includes(this.value);
      };</script>`);
  });
  const first = await f.run();
  assert.equal(first.outcome, "passed", JSON.stringify(first));
  assert.equal(first.regression.passed, 3);
  assert.match(first.trials[1]!.testId, /-search-none$/);
  assert.match(first.trials[2]!.testId, /-search-match$/);
  const reviewed = await f.store.listTests();
  ignore = true;
  const second = await f.run();
  assert.equal(second.outcome, "failed", JSON.stringify(second));
  assert.equal(second.regression.passed, 1);
  assert.equal(second.pages.opened, 0);
  assert.equal(second.trials.length, 0);
  assert.deepEqual(await f.store.listTests(), reviewed);
});

test("a failed content visibility check is never retried as a URL-only smoke", async t => {
  const f = await fixture(t, (_req, res) => {
    res.setHeader("content-type", "text/html");
    res.end("<h1>Workspace</h1>");
  });
  process.env.TESTPILOT_REAL_BASE_URL = f.baseUrl;
  process.env.TESTPILOT_ENV_REAL_ENTERPRISE_ID = "fixture";
  process.env.TESTPILOT_ENV_REAL_USER_ID = "fixture";
  process.env.TESTPILOT_ENV_REAL_PASSWORD = "fixture";
  const id = "detect_visibility";
  await saveDetection(f.dataRoot, {
    id, sessionId: sessionIdForDetect(id), target: "real", url: f.baseUrl, createdAt: new Date().toISOString(),
    profile: {
      version: 1, target: { url: f.baseUrl, mode: "passive" }, questions: [], capabilities: [], signals: [],
      surfaces: [{ route: "/content-tools", elements: [{ role: "heading", testId: "missing-anchor" }] }],
    },
  });
  const trigger = await f.post("/api/detect/" + id + "/read-only-suite", {});
  assert.equal(trigger.statusCode, 202, trigger.body);
  const path = "/api/read-only-suite/jobs/" + trigger.json().jobId;
  const deadline = Date.now() + 30_000;
  let job = (await f.get(path)).json();
  while (job.status === "running" && Date.now() < deadline) {
    await delay(50);
    job = (await f.get(path)).json();
  }
  assert.equal(job.status, "completed");
  assert.equal(job.results[0]?.status, "failed");
  assert.equal((await f.store.listRuns()).length, 1);
  const stored = (await f.store.listTests())[0]!;
  assert.equal(stored.approvalStatus, "draft");
  assert.ok(stored.ir.assertions.some(a => a.target?.testId === "missing-anchor"));
});

test("same-origin applications on separate paths do not share pages or execute each other's IR", async t => {
  const paths: string[] = [];
  const f = await fixture(t, (req, res) => {
    paths.push(req.url!);
    res.setHeader("content-type", "text/html");
    res.end('<nav><a href="/application">Other</a></nav><h1>Workspace</h1>');
  });
  const a = await f.run({ customUrl: f.baseUrl + "/app" });
  assert.equal(a.regression.passed, 1);
  assert.ok(!paths.includes("/application"));
  const b = await f.run({ customUrl: f.baseUrl + "/application" });
  assert.equal(b.regression.passed, 1);
  assert.equal(b.pages.known, 0);
  assert.notEqual(a.trials[0]!.testId, b.trials[0]!.testId);
  const repeat = await f.run({ customUrl: f.baseUrl + "/app" });
  assert.equal(repeat.regression.total, 1);
  assert.equal(repeat.pages.opened, 0);
});

test("untestable surfaces and disappearing controls remain visible across restarts", async t => {
  let ready = false;
  let visible = true;
  const f = await fixture(t, (req, res) => {
    res.setHeader("content-type", "text/html");
    if (req.url === "/unconfirmed") return res.end(ready ? "<h1>Overview</h1>" : "<p>Loading</p>");
    res.end('<nav><a href="/unconfirmed">Next</a></nav><button data-testid="fixed">Accounts</button>' +
      (visible ? '<button data-testid="tools">Tools</button>' : ""));
  });
  const first = await f.run();
  assert.equal(first.regression.passed, 1);
  assert.equal(first.outcome, "review");
  assert.deepEqual(first.issues.map(i => i.route), ["/unconfirmed"]);
  await f.restart();
  visible = false;
  const second = await f.run();
  assert.equal(second.regression.passed, 1);
  assert.equal(second.pages.opened, 0);
  assert.equal(second.outcome, "review");
  assert.equal(second.issues.length, 2, JSON.stringify(second));
  assert.ok(second.issues.some(i => i.reason.includes("控件")));
  const third = await f.run();
  assert.equal(third.issues.length, 2);
  visible = ready = true;
  const restored = await f.run({ mode: "refresh" });
  assert.equal(restored.issues.length, 0, JSON.stringify(restored));
  assert.equal(restored.trials.length, 1);
  assert.equal(restored.trials[0]!.route, "/unconfirmed");
  const final = await f.run();
  assert.equal(final.outcome, "passed");
  assert.equal(final.regression.passed, 2);
  assert.equal(final.pages.opened, 0);
});

test("over-budget SPA destinations survive restart without storing the raw tab label", async t => {
  const f = await fixture(t, (req, res) => {
    res.setHeader("content-type", "text/html");
    if (req.url !== "/") return res.end("<h1>Department " + req.url?.slice(1) + "</h1>");
    const links = Array.from({ length: 9 }, (_, n) => '<a href="/d' + n + '">Page ' + n + '</a>').join("");
    res.end('<h1 data-testid="title">Home screen</h1><nav>' + links +
      '<button type="button" role="tab" onclick="document.querySelector(\'h1\').innerText=\'Account list\'">PrivateTab</button></nav>');
  }, false);
  const first = await f.run();
  assert.equal(first.pages.opened, 10);
  assert.equal(first.pages.pending, 1);
  assert.equal(first.outcome, "review");
  const dir = join(f.dataRoot, "autopilot");
  assert.doesNotMatch(await readFile(join(dir, (await readdir(dir))[0]!), "utf8"), /PrivateTab/);
  await f.restart();
  const next = await f.run();
  assert.equal(next.pages.opened, 1);
  assert.equal(next.pages.pending, 0);
  assert.equal(next.trials.length, 1);
  const tab = await f.store.getTest(next.trials[0]!.testId);
  assert.equal(tab?.ir.steps[1]?.target?.name, "PrivateTab");
  assert.deepEqual(tab?.ir.assertions[0]?.target, { role: "heading", name: "Account list" });
  assert.equal((await f.run()).pages.opened, 0);
});

test("an unavailable route is retried without re-learning the healthy page", async t => {
  let healthy = false;
  const f = await fixture(t, (req, res) => {
    res.setHeader("content-type", "text/html");
    if (req.url === "/later") {
      res.statusCode = healthy ? 200 : 503;
      return res.end("<h1>Department</h1>");
    }
    res.end('<h1>Dashboard</h1><nav><a href="/later">Directory</a></nav>');
  });
  const first = await f.run();
  assert.equal(first.outcome, "review");
  assert.equal(first.pages.pending, 1);
  assert.equal(first.regression.passed, 1);
  healthy = true;
  const next = await f.run();
  assert.equal(next.pages.opened, 1);
  assert.equal(next.pages.pending, 0);
  assert.deepEqual(next.pages.added, ["/later"]);
  assert.equal(next.trials.length, 1);
  assert.equal(next.outcome, "passed");
});

test("blocked automatic writes leave a draft, even if the heading assertion passed", async t => {
  let writes = 0;
  const f = await fixture(t, (req, res) => {
    if (req.method === "POST") writes++;
    res.setHeader("content-type", "text/html");
    res.end('<h1>Summary</h1><script>fetch("/write",{method:"POST"}).catch(()=>{})</script>');
  });
  const job = await f.run();
  assert.equal(job.outcome, "review");
  assert.equal(job.regression.total, 0);
  assert.equal(job.trials[0]?.status, "failed");
  const run = await f.store.getRun(job.trials[0]!.runId!);
  assert.equal(run?.assertions[0]?.passed, true);
  assert.equal(run?.readOnlyBlockedRequests, 1);
  assert.equal((await f.store.listTests())[0]?.approvalStatus, "draft");
  const next = await f.run();
  assert.equal(next.outcome, "review");
  assert.equal(next.trials.length, 0);
  assert.equal(next.previousTrials?.[0]?.runId, run?.runId);
  assert.equal(next.previousTrials?.[0]?.status, "failed");
  assert.equal(writes, 0);
});

test("nested SPA views retain their parent, isolate identical labels and replay actual content", async t => {
  let broken = false;
  let dangerous = 0;
  const f = await fixture(t, (req, res) => {
    if (req.url === "/danger") dangerous++;
    res.setHeader("content-type", "text/html");
    res.end(`<nav><button onclick="openArea('North')">North</button>
      <button onclick="openArea('South')">South</button></nav><h1>Dashboard</h1>
      <nav id="inner"></nav><nav id="third"></nav>
      <script>
        function heading(value) { document.querySelector("h1").textContent = value; }
        function openArea(area) {
          heading(area + " summary");
          setTimeout(() => {
            inner.innerHTML = '<button role="tab">History</button><button role="tab" onclick="fetch(&quot;/danger&quot;)">Delete</button>';
            inner.firstChild.onclick = () => {
              if (${broken} && area === "South") return;
              heading(area + " history");
              third.innerHTML = '<button role="tab">Archive</button>';
              third.firstChild.onclick = () => heading(area + " archive");
            };
          }, 130);
        }
      </script>`);
  });
  const first = await f.run();
  assert.equal(first.regression.passed, 7, JSON.stringify(first));
  assert.equal(first.pages.pending, 0);
  const learned = await f.store.listTests();
  const archive = learned.filter(tc => tc.ir.steps.at(-1)?.target?.name === "Archive");
  assert.equal(archive.length, 2);
  for (const tc of archive) {
    const area = tc.ir.steps[1]!.target!.name!;
    assert.deepEqual(tc.ir.steps.slice(1).map(step => step.target?.name), [area, "History", "Archive"]);
    assert.equal(tc.ir.assertions.find(a => a.id === "visible")?.target?.name, area + " archive");
  }
  await f.restart();
  const replay = await f.run();
  assert.equal(replay.regression.passed, 7, JSON.stringify(replay));
  assert.equal(replay.pages.opened, 0);
  assert.equal(replay.trials.length, 0);
  assert.deepEqual(replay.pages.changed, []);
  broken = true;
  const negative = await f.run({ mode: "replay" });
  assert.equal(negative.outcome, "failed");
  assert.equal(negative.regression.passed, 5);
  assert.equal(dangerous, 0);
});

test("pending child tabs resume by hash after restart without storing their labels", async t => {
  const f = await fixture(t, (req, res) => {
    res.setHeader("content-type", "text/html");
    if (req.url !== "/") return res.end("<h1>Office " + req.url?.slice(1) + "</h1>");
    const links = Array.from({ length: 8 }, (_, i) => '<a href="/o' + i + '">Office ' + i + '</a>').join("");
    res.end(`<h1>Home screen</h1><nav>${links}
      <button onclick="reveal()">PrivateParent</button>
      <button hidden id="child" role="tab" onclick="document.querySelector('h1').innerText='Child panel'">PrivateLeaf</button>
      </nav><script>function reveal(){ child.hidden=false; document.querySelector('h1').innerText='Parent panel'; }</script>`);
  }, false);
  const first = await f.run();
  assert.equal(first.pages.opened, 10);
  assert.equal(first.pages.pending, 1);
  const dir = join(f.dataRoot, "autopilot");
  assert.doesNotMatch(await readFile(join(dir, (await readdir(dir))[0]!), "utf8"), /PrivateParent|PrivateLeaf/);
  await f.restart();
  const next = await f.run();
  assert.equal(next.pages.opened, 1);
  assert.equal(next.pages.pending, 0);
  const leaf = await f.store.getTest(next.trials[0]!.testId);
  assert.deepEqual(leaf?.ir.steps.slice(1).map(s => s.target?.name), ["PrivateParent", "PrivateLeaf"]);
});

test("approved writes verify persisted state, clean on assertion failure and never repeat after failed cleanup", async t => {
  const records = new Set<string>();
  let created = 0, removed = 0, wrong = false, refuse = false;
  const prompts: string[] = [];
  const f = await fixture(t, (req, res) => {
    const path = req.url!;
    res.setHeader("content-type", "application/json");
    if (path === "/chat/completions") {
      let data = "";
      req.on("data", part => { data += part; });
      req.on("end", () => {
        prompts.push(data);
        const content = JSON.stringify({ items: [{ index: 0, advice: "检查清理请求的权限和本轮残留记录。" }] });
        res.end(JSON.stringify({ choices: [{ message: { content } }], usage: { total_tokens: 20 } }));
      });
      return;
    }
    if (path === "/") {
      res.setHeader("content-type", "text/html");
      return res.end("<h1>Workspace</h1>");
    }
    if (req.method === "POST" && path === "/private-items") {
      const id = "row-" + ++created;
      records.add(id);
      res.writeHead(201);
      return res.end(JSON.stringify({ id }));
    }
    const id = path.split("/").at(-1)!;
    if (req.method === "DELETE" && records.has(id)) {
      if (refuse) { res.writeHead(503); return res.end("private cleanup failure"); }
      removed++;
      records.delete(id);
      return res.end("{}");
    }
    res.end(JSON.stringify({ found: records.has(id) && !wrong }));
  });
  const item = approved(f.baseUrl, "private-workflow");
  item.ir.steps = [
    { id: "create", action: "request", method: "POST", path: "/private-items",
      body: { ref: "test-{{runId}}" }, saveFields: { rowId: "id" } },
    { id: "read", action: "request", method: "GET", path: "/private-items/{{rowId}}" },
  ];
  item.ir.assertions = [{ id: "stored", type: "api", stepRef: "read", oracle: "api-contract",
    expect: { statusCode: 200, responseJsonBody: { found: true } } }];
  item.ir.policy = { allowMutation: true, cleanup: "always", retry: { attempts: 1, on: ["TEST_DATA", "ENVIRONMENT"] } };
  item.ir.teardownSteps = [{ id: "clean", action: "request", method: "DELETE", path: "/private-items/{{rowId}}" }];
  item.irHash = computeIRHash(item.ir);
  await f.store.saveTest(item);
  const ok = await f.run({ mode: "replay" });
  assert.equal(ok.regression.passed, 1, JSON.stringify(ok));
  assert.deepEqual([created, removed, records.size], [1, 1, 0]);
  wrong = true;
  const bad = await f.run({ mode: "replay" });
  assert.equal(bad.outcome, "failed");
  assert.equal((await f.store.getRun(bad.issues[0]!.runId!))?.cleanup?.status, "passed");
  assert.deepEqual([created, removed, records.size], [2, 2, 0]);
  wrong = false;
  refuse = true;
  process.env.TESTPILOT_LLM_PROVIDER = "custom";
  process.env.TESTPILOT_LLM_BASE_URL = f.baseUrl;
  process.env.TESTPILOT_LLM_MODEL = "fixture-local";
  process.env.TESTPILOT_LLM_API_KEY = "fixture-only";
  const failed = await f.run();
  assert.equal(failed.outcome, "failed");
  assert.match(failed.issues[0]!.reason, /清理失败/);
  assert.equal(failed.issues[0]!.source, "llm");
  assert.match(prompts[0]!, /cleanupMethod.*DELETE/);
  assert.doesNotMatch(prompts[0]!, /private|row-|fixture-only|127\.0\.0\.1|run_/);
  assert.deepEqual([created, removed, records.size], [3, 2, 1]);
  const run = await f.store.getRun(failed.issues[0]!.runId!);
  assert.equal(run?.cleanup?.status, "failed");
  assert.equal(run?.metrics.attemptCount, 1);
});

test("discovery separates transport and login errors, reuses analysis and never sends raw data", async t => {
  const prompts: string[] = [];
  let disconnected = true;
  const f = await fixture(t, (req, res) => {
    if (req.url === "/chat/completions") {
      let data = "";
      req.on("data", part => { data += part; });
      req.on("end", () => {
        prompts.push(data);
        if (!disconnected) { res.writeHead(503); res.end("PRIVATE_ERROR"); return; }
        res.setHeader("content-type", "application/json");
        const content = JSON.stringify({ items: [{ index: 0, advice: "检查站点网络是否可达。" }] });
        res.end(JSON.stringify({ choices: [{ message: { content } }], usage: { total_tokens: 12 } }));
      });
      return;
    }
    if (disconnected) return req.socket.destroy();
    res.setHeader("content-type", "text/html");
    res.end('<p>PRIVATE_PAGE</p><input type="text"><input type="password"><button>Forgot password</button>');
  });
  Object.assign(process.env, {
    TESTPILOT_REAL_BASE_URL: f.baseUrl, TESTPILOT_REAL_LOGIN_PROFILE_JSON: JSON.stringify({ submitText: "Continue" }),
    TESTPILOT_ENV_REAL_ENTERPRISE_ID: "PRIVATE_TENANT", TESTPILOT_ENV_REAL_USER_ID: "PRIVATE_USER",
    TESTPILOT_ENV_REAL_PASSWORD: "PRIVATE_PASSWORD", TESTPILOT_LLM_PROVIDER: "custom",
    TESTPILOT_LLM_BASE_URL: f.baseUrl, TESTPILOT_LLM_MODEL: "fixture-local", TESTPILOT_LLM_API_KEY: "PRIVATE_KEY",
  });
  const offline = await f.run({ target: "real" });
  assert.equal(offline.outcome, "review");
  assert.equal(offline.pages.pending, 1);
  assert.match(offline.issues[0]!.reason, /连接/);
  assert.equal(offline.issues[0]!.source, "llm");
  const request = JSON.parse(prompts[0]!);
  assert.equal(request.response_format.type, "json_object");
  assert.match(request.messages[0].content, /json/i, "JSON mode requires an explicit JSON instruction");
  assert.match(prompts[0]!, /CONNECTION/);
  await f.restart();
  assert.equal((await f.run({ target: "real" })).analysis.reused, 1);
  disconnected = false;
  const login = await f.run({ target: "real" });
  assert.match(login.issues[0]!.reason, /登录/);
  assert.equal(login.analysis.state, "fallback");
  assert.equal(login.issues[0]!.source, "rules");
  assert.match(prompts[1]!, /LOGIN/);
  assert.doesNotMatch(JSON.stringify([prompts, offline, login]), /127\.0\.0\.1|PRIVATE|Forgot password|net::ERR/);
  assert.equal(prompts.length, 2);
});

test("a nested view requires distinct content and excludes live meeting actions", async t => {
  const f = await fixture(t, (req, res) => {
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(`<nav><button onclick="openArea()">Rooms</button></nav>
      <h1 id="title">Workspace</h1><nav hidden id="menu">
      <button onclick="document.getElementById('title').textContent='History'"><span role="heading">History</span></button>
      <button onclick="document.getElementById('title').textContent='Room calendar'">Calendar</button>
      <button onclick="document.getElementById('title').textContent='Call started'">快速会议</button></nav>
      <script>function openArea(){document.getElementById('title').textContent='Room list'; menu.hidden=false}</script>`);
  });
  const first = await f.run();
  assert.equal(first.pages.opened, 4);
  const learned = await f.store.listTests();
  assert.ok(learned.some(test => test.ir.assertions.some(a => a.target?.name === "Room calendar")));
  assert.ok(!learned.some(test => test.ir.assertions.some(a => a.target?.name === "History")));
  assert.equal(first.pages.pending, 0);
  assert.equal(first.trials.length, 3, JSON.stringify(first));
  assert.equal(first.regression.passed, 3);
  assert.equal((await f.run({ mode: "replay" })).regression.passed, 3);
});
