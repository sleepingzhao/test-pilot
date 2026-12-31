import { randomUUID } from "node:crypto";
import { chromium, type Browser } from "playwright";
import type { FastifyInstance } from "fastify";
import type { AutopilotJob, AutopilotPreview, AutopilotRequest } from "@testpilot/detect";
import type { RunOptions } from "@testpilot/runner-web";
import { computeIRHash } from "@testpilot/test-ir";
import { analyzeFailures } from "./autopilot-analysis.js";
import { createDiscovery } from "./autopilot-discovery.js";
import { knownPages, loadMemory, saveMemory, type Memory } from "./autopilot-memory.js";
import { planGaps } from "./autopilot-plan.js";
import { resolveScope, selectTests, type Scope } from "./autopilot-scope.js";
import { pilotLoginSteps } from "./bootstrap-pilot-intakes.js";
import { latestDetection } from "./detection.js";
import { llmPlannerConfigFromEnv } from "./llm-planner.js";
import { runOptionsFor, searchTrialEnvironmentKey } from "./read-only-run.js";
import type { ReadOnlyCandidate } from "./read-only-suite.js";
import type { FileStore, StoredRun, StoredTest } from "./store.js";

type Dependencies = {
  dataRoot: string;
  store: FileStore;
  configHash(): string;
  autoApprove(): boolean;
  prune(): Promise<unknown>;
  trial(candidate: ReadOnlyCandidate, key: string, retry: boolean, browser: Browser, group: string): Promise<{
    status: "passed" | "failed" | "error" | "skipped"; approved: boolean; runId?: string; message?: string;
  }>;
  replay(tests: StoredTest[], hooks: {
    browser: Browser;
    observe?: (test: StoredTest) => RunOptions["observePage"];
    progress(run: StoredRun): void;
    serial: boolean;
  }): Promise<{ job: { id: string; status: string }; done: Promise<void> }>;
};

function newJob(scope: Scope): AutopilotJob {
  return {
    id: "auto_" + randomUUID().replaceAll("-", ""), mode: scope.mode, target: scope.target,
    status: "running", stage: "核对回归范围", startedAt: new Date().toISOString(),
    regression: { total: 0, completed: 0, passed: 0 },
    pages: { known: 0, observed: 0, opened: 0, added: [], changed: [], pending: 0 },
    trialTotal: 0, trials: [], draftIds: [], issues: [],
    analysis: {
      state: !scope.llm || scope.mode === "replay" ? "off" : llmPlannerConfigFromEnv() ? "idle" : "unconfigured",
      tokens: 0, reused: 0, analyzed: 0,
    },
  };
}

async function execute(scope: Scope, job: AutopilotJob, memory: Memory, deps: Dependencies) {
  let browser: Browser | undefined;
  const acquire = async () => {
    if (!browser?.isConnected()) browser = await chromium.launch({ headless: true });
    return browser;
  };
  try {
    return await runWorkflow(scope, job, memory, deps, acquire);
  } finally {
    await browser?.close().catch(() => undefined);
  }
}

async function runWorkflow(scope: Scope, job: AutopilotJob, memory: Memory, deps: Dependencies, acquire: () => Promise<Browser>) {
  const { store, dataRoot } = deps;
  const select = async () => selectTests(scope, await store.listTests(), deps.configHash());
  const selected = await select();
  const failures: Parameters<typeof analyzeFailures>[2] = [];
  const discovery = createDiscovery(scope, memory, job, acquire);
  job.pages.known = knownPages(memory);
  job.issues.push(...selected.blocked);

  async function replay(tests: StoredTest[], observe: boolean) {
    if (!tests.length) return;
    job.stage = "执行已批准回归";
    job.regression.total = tests.length;
    const byId = new Map(tests.map(t => [t.id, t]));
    const batch = await deps.replay(tests, {
      browser: await acquire(),
      serial: scope.target === "real" || scope.target === "pilot",
      observe: observe ? discovery.observe : undefined,
      progress(run) {
        job.regression.completed++;
        if (run.status === "passed") job.regression.passed++;
        else {
          const kind = run.metrics.failureKind ?? "回归失败";
          const reason = run.cleanup?.status === "failed" ? kind + " · 测试数据清理失败，请核对残留记录" : kind;
          const issue = { type: "regression" as const, testId: run.testId, runId: run.runId, reason };
          job.issues.push(issue);
          const test = byId.get(run.testId);
          if (test) failures.push({ issue, run, test });
        }
      },
    });
    job.batchId = batch.job.id;
    await batch.done;
    if (batch.job.status !== "completed" || job.regression.completed !== tests.length) throw new Error("批次未完成");
  }

  // Never reuse a pass. Only reuse reviewed definitions, observations, and advice.
  await replay(selected.approved, scope.mode !== "replay");
  if (scope.mode !== "replay") {
    job.stage = "检查新增和变化的页面";
    const seeds: string[] = [];
    if (!job.pages.known || scope.mode === "refresh") {
      const profile = await latestDetection(dataRoot, scope.target, scope.url.href);
      if (profile && new URL(profile.url).href === scope.url.href) {
        seeds.push(...profile.profile.surfaces.map(s => s.route), ...(profile.profile.frameSurfaces ?? []).map(s => s.route));
      }
    }
    const pages = await discovery.explore(seeds);
    job.stage = "生成并试跑新增检查";
    const login = scope.target === "pilot" ? await pilotLoginSteps() : undefined;
    const candidates = planGaps(scope, pages, [...selected.approved, ...selected.drafts], login);
    discovery.reportGaps();
    failures.push(...discovery.failures);
    job.trialTotal = candidates.length;
    for (const candidate of candidates) {
      const result = await deps.trial(candidate, scope.key, scope.mode === "refresh", await acquire(), job.id);
      const { runId, status, approved, message } = result;
      const { testId, route } = candidate;
      job.trials.push({ testId, route, status, runId, approved, note: message });
      if (status === "failed" || status === "error") {
        const issue = { type: "trial" as const, testId, runId, route, reason: message ?? "新用例试跑失败" };
        job.issues.push(issue);
        const run = runId && await store.getRun(runId);
        const test = await store.getTest(testId);
        if (run && test) failures.push({ issue, run, test });
      }
    }
    const after = await select();
    job.draftIds = after.drafts.map(t => t.id);
    const attempted = new Set(job.trials.filter(t => t.runId).map(t => t.testId));
    const pending = new Map(after.drafts.filter(t => !attempted.has(t.id)).map(t => [t.id, t]));
    if (pending.size) {
      for (const run of await store.listRuns(Infinity, "trial")) {
        const test = pending.get(run.testId);
        if (!run.trial || !test || run.projectId !== test.projectId || run.trialIrHash !== computeIRHash(test.ir)) continue;
        const options = runOptionsFor(scope.project.defaultBaseUrl, "", "", test.ir);
        if (run.trialEnvironmentKey !== searchTrialEnvironmentKey(test.ir, options)) continue;
        (job.previousTrials ??= []).push({ testId: test.id, runId: run.runId, status: run.status });
        pending.delete(test.id);
        if (!pending.size) break;
      }
    }
    // On a cold start, create an actual baseline if the opt-in approval gate passed.
    // Otherwise new approvals join the next full run, never a second run of the old suite.
    if (!selected.approved.length && job.trials.length) {
      const approvedIds = new Set(job.trials.filter(t => t.approved).map(t => t.testId));
      await replay(after.approved.filter(t => approvedIds.has(t.id)), false);
    }
  }
  if (failures.length) {
    job.stage = "汇总失败证据";
    await analyzeFailures(job, memory, failures);
  }
  const failed = job.regression.passed !== job.regression.total;
  const review = job.issues.length || job.draftIds.length || job.pages.pending;
  return failed ? "failed" : review ? "review" : job.regression.total ? "passed" : "empty";
}

export function registerAutopilot(app: FastifyInstance, deps: Dependencies) {
  const jobs = new Map<string, AutopilotJob>();
  const active = new Map<string, { key: string; job: AutopilotJob }>();
  const scopeFor = (body: unknown) => resolveScope(body as AutopilotRequest, deps.store.project());

  app.post("/api/autopilot/preview", async (req, reply) => {
    let scope: Scope;
    try { scope = scopeFor(req.body); }
    catch (error) { return reply.code(400).send({ error: (error as Error).message }); }
    const memory = await loadMemory(deps.dataRoot, scope);
    const selection = selectTests(scope, await deps.store.listTests(), deps.configHash());
    const running = active.get(scope.url.origin);
    return {
      target: scope.target, url: scope.url.href, network: scope.network,
      approved: selection.approved.length, blocked: selection.blocked.length,
      mutationTestIds: selection.approved.filter(t => t.ir.policy?.allowMutation === true).map(t => t.id),
      drafts: selection.drafts.length, knownPages: knownPages(memory),
      autoApprove: deps.autoApprove(), llmAvailable: !!llmPlannerConfigFromEnv(),
      lastJob: running?.key === scope.key ? running.job : memory.lastJob,
    } satisfies AutopilotPreview;
  });

  app.post("/api/autopilot/jobs", async (req, reply) => {
    let scope: Scope;
    try { scope = scopeFor(req.body); }
    catch (error) { return reply.code(400).send({ error: (error as Error).message }); }
    const running = active.get(scope.url.origin);
    if (running) return reply.code(409).send({
      error: "该站点已有自主测试在运行",
      ...(running.key === scope.key ? { jobId: running.job.id } : {}),
    });
    const job = newJob(scope);
    active.set(scope.url.origin, { key: scope.key, job });
    jobs.set(job.id, job);
    if (jobs.size > 40) {
      const oldest = [...jobs.values()].find(j => j.status !== "running");
      if (oldest) jobs.delete(oldest.id);
    }
    void (async () => {
      try {
        const memory = await loadMemory(deps.dataRoot, scope);
        const outcome = await execute(scope, job, memory, deps);
        const finished: AutopilotJob = {
          ...job, status: "completed", stage: "完成", completedAt: new Date().toISOString(), outcome,
        };
        await saveMemory(deps.dataRoot, scope, { ...memory, lastJob: finished });
        Object.assign(job, finished);
      } catch {
        const failed: AutopilotJob = {
          ...job, status: "failed", completedAt: new Date().toISOString(),
          error: job.stage + "未完成，请检查环境配置和本地数据。已保存的运行可在结果中查看。",
        };
        // Keep the previous good observations if a job stopped midway.
        try {
          const prior = await loadMemory(deps.dataRoot, scope);
          await saveMemory(deps.dataRoot, scope, { ...prior, lastJob: failed });
        } catch { /* The in-memory failure still remains available to the caller. */ }
        Object.assign(job, failed);
      } finally {
        // A completed job is immediately followed by an available lock, without an await in between.
        active.delete(scope.url.origin);
        if (job.trials.some(trial => trial.runId)) void deps.prune().catch(() => undefined);
      }
    })();
    return reply.code(202).send({ jobId: job.id });
  });

  app.get("/api/autopilot/jobs/:jobId", async (req, reply) => {
    const { jobId } = req.params as { jobId: string };
    return jobs.get(jobId) ?? reply.notFound("自主测试不存在或已过期");
  });
}
