import type { FastifyInstance } from "fastify";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createReadStream, existsSync } from "node:fs";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { assertPlaywrightReady, combineActorRecordings, recordSession, type RecordedActor } from "@testpilot/recorder-web";
import { runTestIR, type RunOptions, type RunResult } from "@testpilot/runner-web";
import { observeRecordList, snapshotPageContext } from "@testpilot/context-web";
import { draftToPartialIR, planDraft, planFromIntake, suggestAssertionsForTest, filterForbiddenSuggestionTokens } from "@testpilot/planner";
import {
  computeIRHash,
  IR_HASH_VERSION,
  type ListRecordScope,
  validateSemantics,
  validateTestIR,
  weakAssertionIssues,
} from "@testpilot/test-ir";
import { validateAssertionProviders } from "@testpilot/assertions";
import { computeAssertionConfigHash } from "@testpilot/fixtures";
import { classifyFailure, redactForEvidence, redactStringBody } from "@testpilot/evidence";
import { chromium } from "playwright";
import type { FileStore, RecordJob, StoredBatch, StoredRun, StoredTest } from "./store.js";
import { llmUsageSnapshot } from "./llm-usage.js";
import {
  applyOptionalLlmDraft,
  chatCompletionsJson,
  llmPlannerConfigFromEnv,
  llmPlannerPublicInfo,
  suggestDiagnoseWithLlm,
} from "./llm-planner.js";
import {
  resolveRequirementTargetUrl,
  mergeRequirementSteps,
  pickObservedSuccessSignal,
  type RequirementTarget,
} from "./requirement-target.js";
import { pilotLoginSteps } from "./bootstrap-pilot-intakes.js";
import { buildApiTestDraft } from "./api-test-draft.js";
import {
  getApiEnvById,
  isWriteHttpMethod,
  mergeApiEnvHeaders,
  publicApiEnvs,
} from "./api-envs.js";
import { readNegativeProbeReport } from "./negative-probes.js";
import { resolveApprovalActor, approvalIdentityPublicInfo } from "./approval-identity.js";
import { appendAuditEvent, readAuditLog } from "./audit-log.js";
import { buildRiskReport, enrichRiskReportWithLlm, readLatestRiskReport, saveRiskReport } from "./risk-report.js";
import { buildExplorationSuggestions } from "./explore-suggestions.js";
import { registerAutopilot } from "./autopilot.js";
import { matchesLearnedScope } from "./autopilot-scope.js";
import { sameResultScope, sameSearchInput, searchProof } from "./search-proof.js";
import { businessCoverage } from "./route-coverage.js";
import { planReadOnlyCases, routesNeedingContent, type ReadOnlyCandidate, type SnapshotElement } from "./read-only-suite.js";
import { openRealPage, redactRealCredentialHints } from "./real-login.js";
import { buildFlakeMetricsReport, computeFlakeStats, normalizeRepeatCount } from "./flake-metrics.js";
import {
  assertionConfigCatalog,
  assertionProviderCatalog,
  previewProviderAssertion,
  testAssertionConnection,
  validateAssertionsDraft,
} from "./assertion-config.js";
import {
  applyBaseUrlTarget,
  buildRunEnvironment,
  isPilotTest,
  missingEnvRefs,
  pilotBaseUrl,
  pilotSecretsConfigured,
  realBaseUrl,
  realSecretsConfigured,
  uniqueTargetBaseUrls,
  absoluteStepUrls,
  DEMO_BASE_URL,
} from "./run-env.js";
import { executionContext, runOptionsFor, searchTrialEnvironmentKey } from "./read-only-run.js";
import { metricsFromBatchRecord } from "./batch-metrics.js";
import { autoPruneArtifacts, measureBatchArtifactBytes } from "./artifact-cleanup.js";
import { createMutex, mapWithConcurrency, maxParallelFromEnv } from "./batch-parallel.js";
import { sessionArtifactsRunsDir, sessionIdForBatch, sessionIdForRun } from "./session-layout.js";
import {
  computeRegressionBaselines,
  manualMeasurementForSuite,
  REGRESSION_TARGETS,
  writeRegressionBaselineReport,
} from "./regression-baseline.js";
import {
  isAllowedTargetUrl,
  isSafeArtifactRelativePath,
  isSafeRunId,
  isSafeTestId,
  isWithin,
  resolveWithin,
} from "./security.js";
import {
  capturePilotIntakeContext,
  isPilotIntakeUrl,
  looksLikeLoginPageContext,
} from "./pilot-intake-snapshot.js";
import {
  latestDetection,
  listDetections,
  readDetection,
  runDetection,
  type DetectionJob,
  type DetectionTarget,
} from "./detection.js";
import {
  FILE_MEDIA_SCENARIO_LABELS,
  REALTIME_SCENARIO_LABELS,
  fileMediaScenarioIr,
  mechanismPlanForRecord,
  realtimeScenarioIr,
  type FileMediaScenarioKind,
  type RealtimeScenarioKind,
} from "./mechanisms.js";
import {
  clearRecordLivePage,
  getRecordLivePage,
  registerRecordLivePage,
  resetRecordLivePagesForTest,
} from "./record-live-session.js";
import { isVisionEnabledFlag, visionConfigError, visionConfigFromEnv } from "./vision-config.js";
import { getAskAboutPage } from "./vision-ask.js";
import { getSuggestLocator } from "./vision-locate.js";

const recordJobs = new Map<string, RecordJob>();
let recordLock = false;

export function seedRecordJobForTest(job: RecordJob): void {
  recordJobs.set(job.id, job);
}

export function resetRecordStateForTest(): void {
  recordJobs.clear();
  recordLock = false;
  resetRecordLivePagesForTest();
}
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "../../..");

export type RunBatchJob = {
  maxParallel: number;
  id: string;
  batchId: string;
  status: "running" | "completed" | "failed";
  total: number;
  completed: number;
  currentTitle?: string;
  runs: StoredRun[];
  error?: string;
  startedAt: string;
  completedAt?: string;
};

const batchJobs = new Map<string, RunBatchJob>();

type ReadOnlySuiteJob = {
  id: string;
  status: "running" | "completed" | "failed";
  total: number;
  completed: number;
  results: Array<{
    testId: string;
    runId?: string;
    title: string;
    status: "passed" | "failed" | "error" | "skipped";
    approved: boolean;
    message?: string;
  }>;
  approvedIds: string[];
  error?: string;
  startedAt: string;
  completedAt?: string;
};

const readOnlySuiteJobs = new Map<string, ReadOnlySuiteJob>();

/** Suite tests that cannot be verified read-only are kept as annotated drafts and not retried. */
const SUITE_READONLY_SKIP = "suite:skip:read-only-blocked";

/** Ground generated assertions on the page where the runner will execute them. */
async function exploreContentRoutes(
  routes: string[],
  origin: string,
  baselinePath: string,
  topLevelRoutes: ReadonlySet<string>,
): Promise<{ elements: Record<string, SnapshotElement[]>; paths: Record<string, string>; texts: Record<string, string[]>; recordLists: Record<string, ListRecordScope> }> {
  const out: Record<string, SnapshotElement[]> = {};
  const paths: Record<string, string> = {};
  const texts: Record<string, string[]> = {};
  const recordLists: Record<string, ListRecordScope> = {};
  const isSearchInput = (element: SnapshotElement) => {
    if (
      element.role !== "input" &&
      element.role !== "textbox" &&
      element.role !== "textarea" &&
      element.role !== "searchbox"
    ) {
      return false;
    }
    const hint = element.placeholder ?? element.ariaLabel ?? element.name ?? "";
    return element.inputType === "search" || /搜索|search|筛选|filter/i.test(hint);
  };
  const handle = await openRealPage(origin).catch(() => undefined);
  if (!handle) return { elements: out, paths, texts, recordLists };
  try {
    const base = new URL(origin).origin;
    const baseline = new Set<string>();
    try {
      await handle.page.goto(`${base}${baselinePath}`, { waitUntil: "domcontentloaded", timeout: 30_000 });
      await handle.page.waitForTimeout(1_500);
      for (const element of (await snapshotPageContext(handle.page)).elements) {
        const key = element.testId ? `id:${element.testId}` : element.name ? `name:${element.name}` : "";
        if (key) baseline.add(key);
      }
    } catch {
      /* no baseline page; keep unfiltered snapshots */
    }
    for (const route of routes) {
      const isTopLevel = topLevelRoutes.has(route);
      const candidates = route.endsWith("/") ? [route] : [`${route}/`, route];
      let elements: SnapshotElement[] = [];
      let keptTexts: string[] = [];
      let keptRecordList: ListRecordScope | undefined;
      let routeScore = -1;
      for (const path of candidates) {
        try {
          await handle.page.goto(`${base}${path}`, { waitUntil: "domcontentloaded", timeout: 30_000 });
          if (!sameOriginAs(handle.page.url(), origin)) continue;
          let best: SnapshotElement[] = [];
          let bestTexts: string[] = [];
          let bestRecordList: ListRecordScope | undefined;
          let bestScore = -1;
          for (let attempt = 0; attempt < 3; attempt += 1) {
            await handle.page.waitForTimeout(2_000);
            const [snapshot, recordList] = await Promise.all([
              snapshotPageContext(handle.page),
              observeRecordList(handle.page),
            ]);
            const filtered = snapshot.elements.filter((element) => {
              const safe = [element.name, element.ariaLabel, element.placeholder, element.testId].every(
                value => !value || (redactRealCredentialHints(value) === value && redactStringBody(value) === value),
              );
              if (!safe) return false;
              if (isTopLevel || isSearchInput(element)) return true;
              const key = element.testId ? `id:${element.testId}` : element.name ? `name:${element.name}` : "";
              return key ? !baseline.has(key) : false;
            });
            const contentScore = filtered.filter((element) => !isSearchInput(element)).length;
            if (contentScore > bestScore || (contentScore === bestScore && recordList && !bestRecordList)) {
              best = filtered;
              bestTexts = snapshot.texts.filter(value => redactRealCredentialHints(value) === value && redactStringBody(value) === value);
              bestRecordList = recordList?.testId && redactRealCredentialHints(recordList.testId) !== recordList.testId
                ? undefined : recordList;
              bestScore = contentScore;
            }
          }
          if ((best.length || bestRecordList) && bestScore > routeScore) {
            elements = best;
            keptTexts = bestTexts;
            keptRecordList = bestRecordList;
            paths[route] = path;
            routeScore = bestScore;
            const hasInput = best.some(isSearchInput);
            if (hasInput && bestScore >= 3) break;
          }
        } catch {
          /* try the other trailing-slash form */
        }
      }
      out[route] = elements;
      texts[route] = keptTexts;
      if (keptRecordList) recordLists[route] = keptRecordList;

    }
  } finally {
    await handle.browser.close().catch(() => undefined);
  }
  return { elements: out, paths, texts, recordLists };
}

function stampTestMeta(test: StoredTest, opts?: { approving?: boolean; assertionConfigHash?: string }): StoredTest {
  const irHash = computeIRHash(test.ir);
  const next: StoredTest = { ...test, irHash, irHashVersion: IR_HASH_VERSION, updatedAt: new Date().toISOString() };
  if (opts?.approving) {
    next.approvalStatus = "approved";
    next.approvedAt = new Date().toISOString();
    if (opts.assertionConfigHash) next.assertionConfigHash = opts.assertionConfigHash;
  }
  return next;
}

function withWeakAssertions(test: StoredTest) {
  const currentConfigHash = computeAssertionConfigHash(repoRoot);
  return {
    ...test,
    weakAssertions: weakAssertionIssues(test.ir),
    currentAssertionConfigHash: currentConfigHash,
    configHashStale:
      test.approvalStatus === "approved" &&
      Boolean(test.assertionConfigHash) &&
      test.assertionConfigHash !== currentConfigHash,
  };
}

async function readLocalJson<T>(filename: string): Promise<T | null> {
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "../../..");
  const primary = join(repoRoot, "docs", filename);
  const fallback = join(repoRoot, "docs", filename.replace(".json", ".example.json"));
  for (const path of [primary, fallback]) {
    try {
      const raw = await readFile(path, "utf8");
      return JSON.parse(raw) as T;
    } catch {
      /* try next */
    }
  }
  return null;
}

async function loadPilotConstraints(): Promise<{ scopeNotes: string[]; forbiddenAssertions: string[] } | null> {
  return readLocalJson("pilot-constraints.json");
}

function forbiddenAssertionIssues(
  ir: StoredTest["ir"],
  forbidden: string[],
): Array<{ path: string; message: string }> {
  if (!forbidden.length) return [];
  const issues: Array<{ path: string; message: string }> = [];
  for (const [i, a] of ir.assertions.entries()) {
    const text = String((a as { contains?: string }).contains ?? "");
    if (!text) continue;
    for (const token of forbidden) {
      const t = token.trim();
      if (!t) continue;
      if (text.toLowerCase().includes(t.toLowerCase())) {
        issues.push({
          path: `/assertions/${i}/contains`,
          message: `试点约束：断言不得包含「${t}」`,
        });
      }
    }
  }
  return issues;
}

function makeIntakeTestId(title: string): string {
  const suffix = `${Date.now().toString(36)}${randomUUID().slice(0, 6)}`;
  const slug = title
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 24);
  return slug ? `intake-${slug}-${suffix}` : `intake-${suffix}`;
}

async function snapshotAtUrl(url: string) {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 20_000 });
    return await snapshotPageContext(page);
  } finally {
    await browser.close();
  }
}

async function loadPilotBaseline(): Promise<{
  manualRegressionMinutes?: number;
  manualMeasurements?: unknown;
  notes?: string;
  baseUrl?: string;
  loginPath?: string;
  intakePath?: string;
} | null> {
  const doc = await readLocalJson<{
    manualRegressionMinutes?: number;
    manualMeasurements?: unknown;
    notes?: string;
    baseUrl?: string;
    loginPath?: string;
    intakePath?: string;
  }>("pilot-baseline.json");
  if (!doc) return null;
  return {
    ...doc,
    baseUrl: process.env.TESTPILOT_PILOT_BASE_URL || doc.baseUrl,
  };
}

async function pilotIntakeDefaultUrl(): Promise<string> {
  const base = pilotBaseUrl();
  if (!base) return "";
  const baseline = await loadPilotBaseline();
  const path = baseline?.intakePath?.trim() || "/customer";
  const normalized = path.startsWith("/") ? path : `/${path}`;
  return `${base.replace(/\/$/, "")}${normalized}`;
}

/** Runner should write network.json every run; patch if an old worker skipped it. */
async function ensureNetworkArtifact(artifacts: RunResult["artifacts"]): Promise<RunResult["artifacts"]> {
  const runDir = artifacts.dir;
  const netPath = join(runDir, "network.json");
  if (!existsSync(netPath)) {
    await mkdir(runDir, { recursive: true });
    await writeFile(netPath, "[]\n", "utf8");
  }
  if (artifacts.artifacts.some((a) => a.kind === "network")) {
    return artifacts;
  }
  return {
    ...artifacts,
    artifacts: [...artifacts.artifacts, { kind: "network", path: netPath }],
  };
}

async function checkTargetReachable(baseUrl: string): Promise<boolean> {
  try {
    const res = await fetch(baseUrl, { signal: AbortSignal.timeout(5000) });
    return res.ok;
  } catch {
    return false;
  }
}

function sameOriginAs(url: string, configured: string): boolean {
  if (!configured.trim()) return false;
  try {
    return new URL(url).origin === new URL(configured).origin;
  } catch {
    return false;
  }
}

async function loadRegressionBaselines(store: FileStore) {
  const [batches, runs] = await Promise.all([store.listBatches(50), store.listRuns(Infinity)]);
  return computeRegressionBaselines(batches, new Map(runs.map(run => [run.runId, run])));
}

async function refreshRegressionBaselineReport(store: FileStore, dataRoot: string) {
  const reports = await loadRegressionBaselines(store);
  await writeRegressionBaselineReport(dataRoot, reports.find(report => report.batchCount === 3) ?? null);
}

async function appendRunMetrics(dataRoot: string, stored: StoredRun, extra?: Record<string, unknown>) {
  await appendFile(
    join(dataRoot, "metrics.jsonl"),
    `${JSON.stringify({
      at: stored.completedAt,
      testId: stored.testId,
      status: stored.status,
      durationMs: stored.metrics?.durationMs,
      failureKind: stored.metrics?.failureKind,
      attemptCount: stored.metrics?.attemptCount ?? 1,
      flakeRecovery: stored.metrics?.flakeRecovery ?? false,
      batchId: stored.batchId,
      llmTokens: 0,
      ...extra,
    })}\n`,
  );
}

/** Old runs may predate write-time redaction; redact again on API reads. */
function redactRunForApi(run: StoredRun): StoredRun {
  return redactForEvidence(run) as StoredRun;
}

function artifactRelativeFromRunDir(runDir: string, artifactPath: string): string | null {
  const filePath = resolve(isAbsolute(artifactPath) ? artifactPath : join(runDir, artifactPath));
  if (!isWithin(runDir, filePath)) return null;
  return relative(runDir, filePath).split(sep).join("/");
}

function artifactPresence(run: StoredRun, artifactsRoot: string): Record<string, boolean> {
  const root = resolve(artifactsRoot);
  const rawRunDir = run.artifacts?.dir ?? join(root, "runs", run.runId);
  const runDir = resolve(isAbsolute(rawRunDir) ? rawRunDir : resolve(root, "..", rawRunDir));
  const present: Record<string, boolean> = {};
  for (const artifact of run.artifacts?.artifacts ?? []) {
    const filePath = resolve(isAbsolute(artifact.path) ? artifact.path : join(runDir, artifact.path));
    if (isWithin(runDir, filePath)) present[artifact.kind] = existsSync(filePath);
  }
  if (present.network === undefined) present.network = existsSync(join(runDir, "network.json"));
  if (present.trace === undefined) present.trace = existsSync(join(runDir, "trace.zip"));
  return present;
}

function runTimeoutMs(): number {
  const raw = Number(process.env.TESTPILOT_RUN_TIMEOUT_MS ?? 180_000);
  if (!Number.isFinite(raw)) return 180_000;
  return Math.min(600_000, Math.max(30_000, raw));
}

function runWithDeadline(ir: StoredTest["ir"], options: RunOptions): Promise<RunResult> {
  const ms = runTimeoutMs();
  const controller = new AbortController();
  return new Promise<RunResult>((resolve, reject) => {
    const timer = setTimeout(() => {
      controller.abort();
      reject(new Error(`run ${ir.id} timed out after ${ms}ms`));
    }, ms);
    runTestIR(ir, { ...options, signal: controller.signal }).then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function runComparisonKey(ir: StoredTest["ir"], options: Parameters<typeof runTestIR>[1]): string {
  return createHash("sha256").update(JSON.stringify({
    irHash: computeIRHash(ir),
    ...executionContext(ir, options),
    identity: options.realTarget || ir.baseUrlRef === "pilot-admin" ? searchTrialEnvironmentKey(ir, options) : undefined,
  })).digest("hex");
}

async function runSingleTest(
  store: FileStore,
  test: StoredTest,
  baseUrl: string,
  projectId: string,
  artifactsRoot: string,
  dataRoot: string,
  batch?: { batchId: string; batchStartedAt: string },
  observePage?: RunOptions["observePage"],
  browser?: RunOptions["browser"],
): Promise<StoredRun | null> {
  const runId = `run_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`;
  const startedAt = new Date().toISOString();
  const startedMs = Date.now();
  const sessionId = batch ? sessionIdForBatch(batch.batchId) : sessionIdForRun(runId);
  const artifactsDir = sessionArtifactsRunsDir(artifactsRoot, sessionId);
  let comparisonKey: string | undefined;
  try {
    const v = validateTestIR(test.ir);
    if (!v.ok) throw new Error(`IR 校验失败: ${v.issues.map((i) => i.message).join("; ")}`);
    const options = runOptionsFor(baseUrl, runId, artifactsDir, v.value);
    options.observePage = observePage;
    options.browser = browser;
    if (test.approvalStatus === "approved") comparisonKey = runComparisonKey(v.value, options);
    const result = await runWithDeadline(v.value, options);
    const artifacts = await ensureNetworkArtifact(result.artifacts);
    const stored: StoredRun = {
      ...result,
      artifacts,
      projectId,
      testTitle: test.title,
      comparisonKey,
      ...(batch ? { batchId: batch.batchId, batchStartedAt: batch.batchStartedAt } : {}),
    };
    await store.saveRun(stored);
    await appendRunMetrics(dataRoot, stored);
    return stored;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`run failed before completion: ${test.id}`, message);
    const completedAt = new Date().toISOString();
    const failed: StoredRun = {
      runId,
      testId: test.id,
      testVersion: test.ir.version,
      status: "error",
      startedAt,
      completedAt,
      steps: [{ stepId: "run", status: "failed", durationMs: Date.now() - startedMs, message }],
      assertions: [],
      artifacts: { runId, dir: join(artifactsDir, runId), artifacts: [] },
      metrics: {
        durationMs: Date.now() - startedMs,
        llmTokensUsed: 0,
        failureKind: classifyFailure({ stepError: message }),
        attemptCount: 1,
      },
      projectId,
      testTitle: test.title,
      comparisonKey,
      ...(batch ? { batchId: batch.batchId, batchStartedAt: batch.batchStartedAt } : {}),
    };
    await store.saveRun(failed);
    await appendRunMetrics(dataRoot, failed);
    return failed;
  }
}

async function executeRuns(
  store: FileStore,
  tests: StoredTest[],
  baseUrl: string,
  projectId: string,
  artifactsRoot: string,
  dataRoot: string,
  job?: RunBatchJob,
  observe?: (test: StoredTest) => RunOptions["observePage"],
  progress?: (run: StoredRun) => void,
  browser?: RunOptions["browser"],
): Promise<StoredRun[]> {
  const parallel = job?.maxParallel ?? 1;
  const batchCtx =
    job != null ? { batchId: job.batchId, batchStartedAt: job.startedAt } : undefined;
  // One pilot account: concurrent logins race with each other and stall page loads.
  const pilotLock = createMutex();

  const outcomes = await mapWithConcurrency(tests, parallel, async (test) => {
    const execute = async () => {
      if (job) job.currentTitle = test.title;
      const stored = await runSingleTest(store, test, baseUrl, projectId, artifactsRoot, dataRoot, batchCtx, observe?.(test), browser);
      if (job) {
        job.completed += 1;
        if (stored) {
          job.runs.push(stored);
          progress?.(stored);
        }
      }
      return stored;
    };
    return isPilotTest(test) ? pilotLock.run(execute) : execute();
  });

  return outcomes.filter((r): r is StoredRun => r != null);
}

/** One-paragraph requirements usually start with the behavior; use it as the title. */
export function titleFromRequirement(text: string): string {
  const first = text.split(/[\n。！？!?；;]/)[0]?.trim() ?? "";
  const withoutParenthetical = first.replace(/[（(][^）)]*[）)]/g, "").trim();
  return (withoutParenthetical || "需求草案").slice(0, 30);
}

/** Pilot ticket forms use the create request as the durable success oracle. */
export function resolveRequirementAssertions(
  usePilotOracle: boolean,
  fallback: StoredTest["ir"]["assertions"],
): StoredTest["ir"]["assertions"] {
  if (!usePilotOracle) return fallback;
  return [
    {
      id: "ticket-submit-api",
      type: "api",
      provider: "captured-http",
      requestRef: "pilot-ticket-submit",
      expect: { statusCode: 200, requestBodyContains: "TestPilot-" },
      oracle: "api-contract",
    },
  ];
}

/**
 * An unapproved draft's assertion is a guess. A miss proves the guess wrong at
 * least as often as it proves the product wrong, so never report PRODUCT_DEFECT
 * for it; the human still approves the assertion before regression.
 */
export function reclassifyDraftAssertionFailures(run: StoredRun, approved: boolean): StoredRun {
  if (approved) return run;
  const assertions = run.assertions.map((a) =>
    !a.passed && a.errorKind === "PRODUCT_DEFECT"
      ? { ...a, errorKind: "ASSERTION_ORACLE" as const }
      : a,
  );
  const failureKind =
    run.metrics?.failureKind === "PRODUCT_DEFECT" ? "ASSERTION_ORACLE" : run.metrics?.failureKind;
  return {
    ...run,
    assertions,
    metrics: { ...run.metrics, failureKind },
  };
}

async function executeSingleIrRun(
  store: FileStore,
  test: StoredTest,
  ir: StoredTest["ir"],
  baseUrl: string,
  projectId: string,
  artifactsRoot: string,
  dataRoot: string,
  browser?: RunOptions["browser"],
  trialGroupId?: string,
): Promise<StoredRun> {
  const v = validateTestIR(ir);
  if (!v.ok) {
    throw new Error(`IR 校验失败: ${v.issues.map((i) => i.message).join("; ")}`);
  }
  const runId = `run_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`;
  const artifactsDir = sessionArtifactsRunsDir(artifactsRoot, sessionIdForRun(trialGroupId ?? runId));
  const options = runOptionsFor(baseUrl, runId, artifactsDir, v.value);
  const trialEnvironmentKey = searchTrialEnvironmentKey(v.value, options);
  const result = await runWithDeadline(v.value, { ...options, browser });
  const artifacts = await ensureNetworkArtifact(result.artifacts);
  const stored = reclassifyDraftAssertionFailures(
    {
      ...result,
      artifacts,
      projectId,
      testTitle: test.title,
      trial: true,
      ...(trialGroupId ? { trialGroupId } : {}),
      trialIrHash: computeIRHash(v.value),
      trialEnvironmentKey,
    },
    test.approvalStatus === "approved",
  );
  await store.saveRun(stored);
  await appendRunMetrics(dataRoot, stored, { trial: true });
  // The owning autonomous job prunes once after all trials have been saved.
  if (!trialGroupId) void autoPruneArtifacts({ artifactsRoot, dataRoot }).catch(() => undefined);
  return stored;
}

export function registerRoutes(app: FastifyInstance, store: FileStore, artifactsRoot: string, dataRoot: string) {
  const AUTO_APPROVER_ID = "auto:testpilot";

  function autoApproveEnabled(): boolean {
    return process.env.TESTPILOT_AUTO_APPROVE === "1";
  }

  const pairNotes = {
    missing: "缺少配对的搜索过滤用例，命中用例保留草稿",
    draft: "搜索过滤用例未通过，命中用例保留草稿",
    mismatch: "配对用例的页面或过滤条目与命中用例不一致，请审阅两条用例",
    retry: "请重新试跑当前版本的搜索过滤用例，通过后再试跑命中用例",
    environment: "配对过滤用例需要在同一执行环境重新试跑",
    proof: "搜索自动批准需要结果区原始记录检查和查询后的记录断言",
  };

  async function searchPairBlockReason(test: StoredTest, trial: StoredRun): Promise<string | undefined> {
    if (test.sourceChannel !== "suite" || !/-search-(match|none)$/.test(test.id)) return;
    const hit = test.id.endsWith("-search-match");
    const assertion = test.ir.assertions.find(a => searchProof(test.ir.steps, a)?.kind === (hit ? "searchMatch" : "searchFilter"));
    const proof = assertion && searchProof(test.ir.steps, assertion);
    if (!assertion || !proof || !trial.trialEnvironmentKey) return pairNotes.proof;
    if (!hit) return;

    const pair = await store.getTest(test.id.replace(/-search-match$/, "-search-none"));
    if (!pair) return pairNotes.missing;
    if (pair.approvalStatus !== "approved") return pairNotes.draft;

    const route = test.ir.steps.filter(s => s.action === "navigate" && (s.actor ?? "primary") === (assertion.actor ?? "primary")).at(-1)?.path;
    const paired = pair.ir.assertions.find(a => searchProof(pair.ir.steps, a)?.kind === "searchFilter");
    const filter = paired && searchProof(pair.ir.steps, paired);
    const pairRoute = pair.ir.steps.filter(s => s.action === "navigate" && (s.actor ?? "primary") === (paired?.actor ?? "primary")).at(-1)?.path;
    if (!route || route !== pairRoute || !paired || paired.notContains !== assertion.contains || !filter ||
        !sameResultScope(assertion.target, paired.target) || assertion.frame !== paired.frame ||
        !sameSearchInput(proof.input, filter.input) || !proof.recordTexts.every(text => filter.recordTexts.includes(text)) ||
        pair.ir.baseUrl !== test.ir.baseUrl || pair.ir.baseUrlRef !== test.ir.baseUrlRef) {
      return pairNotes.mismatch;
    }

    const latest = (await store.listRuns(Infinity, "trial")).find(run => run.trial && run.testId === pair.id && run.projectId === trial.projectId);
    if (latest?.status !== "passed" || latest.trialIrHash !== computeIRHash(pair.ir)) return pairNotes.retry;
    if (latest.trialEnvironmentKey !== trial.trialEnvironmentKey) return pairNotes.environment;
  }

  /**
   * Every gate the manual approve endpoint applies, minus the human actor check.
   * Weak or placeholder assertions, semantic errors, pilot-forbidden text, or invalid
   * providers keep the draft unapproved — auto-approval never weakens those gates.
   */
  async function autoApproveEligible(test: StoredTest): Promise<boolean> {
    if (!test.ir.steps?.length) return false;
    if (test.ir.assertions.some((a) => String((a as { contains?: string }).contains ?? "").includes("REPLACE"))) {
      return false;
    }
    if (validateSemantics(test.ir).length) return false;
    if (weakAssertionIssues(test.ir).length) return false;
    if (validateAssertionProviders(test.ir).length) return false;
    const constraintsDoc = await loadPilotConstraints();
    if (forbiddenAssertionIssues(test.ir, constraintsDoc?.forbiddenAssertions ?? []).length) return false;
    return true;
  }

  async function approveAutomatically(test: StoredTest, trial?: StoredRun, expected?: StoredTest): Promise<StoredTest> {
    const configHash = computeAssertionConfigHash(repoRoot);
    const approved: StoredTest = {
      ...stampTestMeta(test, { approving: true, assertionConfigHash: configHash }),
      approvedBy: AUTO_APPROVER_ID,
      approvedIr: test.ir,
      autoApproved: true,
    };
    if (test.sourceChannel === "suite") {
      approved.plannerNotes = test.plannerNotes?.filter(note => !Object.values(pairNotes).includes(note));
      if (trial?.trialEnvironmentKey && test.ir.assertions.some(a => searchProof(test.ir.steps, a))) {
        approved.searchTrialEnvironmentKey = trial.trialEnvironmentKey;
      }
    }
    const audit = () => appendAuditEvent(dataRoot, {
      at: new Date().toISOString(),
      action: "test.approve",
      testId: test.id,
      title: test.title,
      actor: AUTO_APPROVER_ID,
      irHash: computeIRHash(test.ir),
      assertionConfigHash: configHash,
      auto: true,
    });
    if (expected) {
      if (!await store.saveTestIfCurrent(expected, approved, audit)) throw new Error("用例已变更，请重新试跑");
    } else await store.saveTest(approved, audit);
    return approved;
  }

  /**
   * Saves a draft and, when TESTPILOT_AUTO_APPROVE=1 and the draft's trial just passed,
   * approves it if every manual gate passes. Drafts without a passing trial stay drafts.
   */
  async function saveDraftWithAutoApproval(
    test: StoredTest,
    opts?: { trialPassed?: boolean; trial?: StoredRun },
  ): Promise<StoredTest> {
    if (!opts?.trialPassed || test.approvalStatus !== "draft" || !autoApproveEnabled()) {
      await store.saveTest(test);
      return test;
    }
    if (!(await autoApproveEligible(test))) {
      await store.saveTest(test);
      return test;
    }
    return approveAutomatically(test, opts.trial);
  }

  app.get("/api/health", async () => ({
    ok: true,
    service: "test-management",
    version: "0.2.0",
    platforms: ["web"],
    upcoming: ["android", "ios", "harmony", "glass"],
  }));

  app.get("/api/projects", async () => [store.project()]);

  app.get("/api/projects/:projectId/tests", async () => (await store.listTests()).map(withWeakAssertions));

  app.get("/api/tests/:testId", async (req, reply) => {
    const { testId } = req.params as { testId: string };
    if (!isSafeTestId(testId)) return reply.notFound("test not found");
    const test = await store.getTest(testId);
    if (!test) return reply.notFound("test not found");
    return withWeakAssertions(test);
  });

  app.put("/api/tests/:testId", async (req, reply) => {
    const { testId } = req.params as { testId: string };
    if (!isSafeTestId(testId)) return reply.notFound("test not found");
    const body = req.body as { title?: string; ir?: StoredTest["ir"]; intentSummary?: string };
    const existing = await store.getTest(testId);
    if (!existing) return reply.notFound("test not found");
    const updated = stampTestMeta({
      ...existing,
      ...(existing.sourceChannel === "suite" ? { suiteEdited: true } : {}),
      title: body.title ?? existing.title,
      ir: body.ir ?? existing.ir,
      intentSummary: body.intentSummary ?? existing.intentSummary,
      approvalStatus: body.ir ? "draft" : existing.approvalStatus,
      updatedAt: existing.updatedAt,
    });
    const v = validateTestIR(updated.ir);
    if (!v.ok) return reply.code(400).send({ issues: v.issues });
    if (updated.ir.id !== testId) return reply.code(400).send({ error: "ir.id 必须与 testId 一致" });
    const providerIssues = validateAssertionProviders(updated.ir);
    if (providerIssues.length) {
      return reply.code(400).send({ issues: providerIssues, error: "断言 Provider 校验失败" });
    }
    await store.saveTest(updated);
    return withWeakAssertions(updated);
  });

  app.delete("/api/tests/:testId", async (req, reply) => {
    const { testId } = req.params as { testId: string };
    if (!isSafeTestId(testId)) return reply.notFound("test not found");
    await store.deleteTest(testId);
    return { ok: true };
  });

  app.post("/api/tests/:testId/trial-run", async (req, reply) => {
    const { testId } = req.params as { testId: string };
    if (!isSafeTestId(testId)) return reply.notFound("test not found");
    const test = await store.getTest(testId);
    if (!test) return reply.notFound("test not found");
    const body = (req.body ?? {}) as { ir?: StoredTest["ir"] };
    if (!body.ir) {
      return reply.code(400).send({ error: "试跑需要提交 ir 草稿" });
    }
    if (body.ir.id !== testId) {
      return reply.code(400).send({ error: "ir.id 必须与 testId 一致" });
    }
    const v = validateTestIR(body.ir);
    if (!v.ok) return reply.code(400).send({ issues: v.issues });
    if (!matchesLearnedScope({ ...test, ir: v.value }, store.project())) {
      return reply.code(409).send({ error: "该用例的学习环境或登录账号已变化，请在当前环境重新学习" });
    }
    const providerIssues = validateAssertionProviders(body.ir);
    if (providerIssues.length) {
      return reply.code(400).send({ issues: providerIssues, error: "断言 Provider 校验失败" });
    }
    const project = store.project();
    const runEnv = buildRunEnvironment(project.defaultBaseUrl);
    let targets: string[];
    try {
      targets = uniqueTargetBaseUrls([{ ...test, ir: body.ir }], runEnv);
    } catch (err) {
      return reply.code(503).send({ error: err instanceof Error ? err.message : String(err) });
    }
    for (const url of targets) {
      if (!isAllowedTargetUrl(url)) {
        return reply.code(400).send({ error: `用例目标地址不在允许列表: ${url}` });
      }
    }
    for (const url of absoluteStepUrls([{ ...test, ir: body.ir }])) {
      if (!isAllowedTargetUrl(url)) {
        return reply.code(400).send({ error: `步骤目标地址不在允许列表: ${url}` });
      }
    }
    const missingSecrets = missingEnvRefs(body.ir);
    if (missingSecrets.length) {
      return reply.code(503).send({
        error: `缺少用例所需环境变量：${missingSecrets.join(", ")}（见 .env.example）`,
      });
    }
    for (const url of targets) {
      if (!(await checkTargetReachable(url))) {
        return reply.code(503).send({ error: `目标环境不可达: ${url}` });
      }
    }
    try {
      const run = await executeSingleIrRun(
        store,
        test,
        body.ir,
        project.defaultBaseUrl,
        project.id,
        artifactsRoot,
        dataRoot,
      );
      if (run.status === "passed" && test.approvalStatus === "approved" && test.sourceChannel === "suite" &&
          test.ir.assertions.some(a => searchProof(test.ir.steps, a)) && !await searchPairBlockReason(test, run)) {
        const current = await store.getTest(test.id);
        if (current?.approvalStatus === "approved" && computeIRHash(current.ir) === run.trialIrHash) {
          await store.saveTest({ ...current, searchTrialEnvironmentKey: run.trialEnvironmentKey });
        }
      }
      if (run.status === "passed" && test.approvalStatus === "draft" && autoApproveEnabled()) {
        const trialed = stampTestMeta({ ...test, ir: body.ir });
        const approvalNote = await searchPairBlockReason(trialed, run);
        if (approvalNote) return { run, trial: true, approvalNote };
        if (await autoApproveEligible(trialed)) {
          const approved = await approveAutomatically(trialed, run, test);
          return { run, trial: true, test: withWeakAssertions(approved) };
        }
      }
      return { run, trial: true };
    } catch (err) {
      return reply.code(500).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get("/api/api-envs", async () => ({ envs: await publicApiEnvs() }));

  app.post("/api/api-tests", async (req, reply) => {
    const body = (req.body ?? {}) as {
      title?: string;
      target?: "demo" | "custom" | "pilot" | "real";
      customUrl?: string;
      envId?: string;
      method?: string;
      path?: string;
      headers?: Record<string, string>;
      body?: string | Record<string, unknown>;
      expectStatus?: number;
      expectContains?: string;
      expectJson?: Record<string, unknown>;
      cleanup?: { method?: string; path?: string; body?: string | Record<string, unknown> };
    };
    const envId = body.envId?.trim();
    if (envId && body.customUrl?.trim()) {
      return reply.code(400).send({ error: "envId 与 customUrl 不能同时指定" });
    }
    let resolvedUrl: string;
    let mergedHeaders: Record<string, string> | undefined;
    let envAllowWrite = true;

    if (envId) {
      const env = await getApiEnvById(envId);
      if (!env) return reply.code(400).send({ error: `未知 API 环境: ${envId}` });
      resolvedUrl = env.baseUrl;
      envAllowWrite = env.allowWrite;
      mergedHeaders = mergeApiEnvHeaders(env.headers, body.headers);
    } else {
      if (body.target === "pilot" || body.target === "real") {
        return reply.code(400).send({
          error: "试点/真实接口需要登录与明确授权，当前仅支持练习环境与自定义白名单环境",
        });
      }
      const resolved = resolveRequirementTargetUrl({
        target: body.target ?? "demo",
        customUrl: body.customUrl,
        demoUrl: DEMO_BASE_URL,
      });
      if (!resolved.ok) return reply.code(400).send({ error: resolved.error });
      resolvedUrl = resolved.url;
      if (Object.keys(body.headers ?? {}).length) mergedHeaders = { ...body.headers };
    }

    if (!isAllowedTargetUrl(resolvedUrl)) {
      return reply.code(400).send({ error: "接口目标地址不在允许列表" });
    }
    if (sameOriginAs(resolvedUrl, realBaseUrl())) {
      return reply.code(400).send({ error: "真实环境仅用于只读画像，不开放接口用例" });
    }
    if (sameOriginAs(resolvedUrl, pilotBaseUrl())) {
      return reply.code(400).send({ error: "试点接口需要登录与明确授权，请先走需求生成或人工配置" });
    }

    const method = String(body.method ?? "").trim().toUpperCase();
    if (envId && !envAllowWrite && isWriteHttpMethod(method)) {
      return reply.code(400).send({
        error: "当前 API 环境为只读，仅允许 GET/HEAD 请求",
      });
    }
    const cleanupMethod = String(body.cleanup?.method ?? (body.cleanup?.path ? "DELETE" : ""))
      .trim()
      .toUpperCase();
    if (envId && !envAllowWrite && body.cleanup?.path?.trim() && isWriteHttpMethod(cleanupMethod)) {
      return reply.code(400).send({
        error: "当前 API 环境为只读，清理请求不允许使用写方法",
      });
    }

    const draftInput = {
      ...body,
      headers: mergedHeaders,
    };
    const draft = buildApiTestDraft(draftInput);
    if (!draft.ok) return reply.code(400).send({ error: draft.errors.join("; "), issues: draft.errors });

    const ir = { ...draft.draft.ir, baseUrl: resolvedUrl };
    const validated = validateTestIR(ir);
    if (!validated.ok) return reply.code(400).send({ issues: validated.issues });
    const semantics = validateSemantics(validated.value);
    if (semantics.length) {
      return reply.code(400).send({ issues: semantics, error: semantics[0]?.message });
    }
    const providerIssues = validateAssertionProviders(validated.value);
    if (providerIssues.length) {
      return reply.code(400).send({ issues: providerIssues, error: "断言 Provider 校验失败" });
    }
    const missingSecrets = missingEnvRefs(validated.value);
    if (missingSecrets.length) {
      return reply.code(400).send({
        error: `缺少接口所需环境变量：${missingSecrets.join(", ")}（见 .env.example）`,
      });
    }

    const test = await saveDraftWithAutoApproval(stampTestMeta({
      id: draft.draft.id,
      projectId: "default",
      title: draft.draft.title,
      ir: validated.value,
      approvalStatus: "draft",
      sourceChannel: "api",
      intentSummary: `${ir.steps[0]?.method ?? "GET"} ${ir.steps[0]?.path ?? "/"}`,
      updatedAt: new Date().toISOString(),
    }));

    if (!(await checkTargetReachable(resolvedUrl))) {
      return {
        test: withWeakAssertions(test),
        trialError: `目标环境不可达: ${resolvedUrl}`,
        warnings: draft.warnings,
      };
    }
    try {
      const run = await executeSingleIrRun(
        store,
        test,
        validated.value,
        resolvedUrl,
        "default",
        artifactsRoot,
        dataRoot,
      );
      const approved =
        run.status === "passed" && test.approvalStatus === "draft" && autoApproveEnabled() && (await autoApproveEligible(test))
          ? await approveAutomatically(test)
          : test;
      return { test: withWeakAssertions(approved), trial: { run, trial: true }, warnings: draft.warnings };
    } catch (err) {
      return {
        test: withWeakAssertions(test),
        trialError: err instanceof Error ? err.message : String(err),
        warnings: draft.warnings,
      };
    }
  });

  app.post("/api/tests/:testId/approve", async (req, reply) => {
    const { testId } = req.params as { testId: string };
    if (!isSafeTestId(testId)) return reply.notFound("test not found");
    const test = await store.getTest(testId);
    if (!test) return reply.notFound("test not found");
    const body = (req.body ?? {}) as { irHash?: string; assertionConfigHash?: string };
    if (!matchesLearnedScope(test, store.project())) {
      return reply.code(409).send({ error: "该用例的学习环境或登录账号已变化，请在当前环境重新学习" });
    }
    const currentHash = computeIRHash(test.ir);
    const currentConfigHash = computeAssertionConfigHash(repoRoot);
    if (!body.irHash) {
      return reply.code(400).send({
        error: "审批必须携带审阅时的 irHash",
        irHash: currentHash,
      });
    }
    if (body.irHash !== currentHash) {
      return reply.code(409).send({
        error: "用例内容已变化，请重新审阅后再批准",
        irHash: currentHash,
        assertionConfigHash: currentConfigHash,
      });
    }
    if (!body.assertionConfigHash) {
      return reply.code(400).send({
        error: "审批必须携带审阅时的 assertionConfigHash",
        assertionConfigHash: currentConfigHash,
      });
    }
    if (body.assertionConfigHash !== currentConfigHash) {
      return reply.code(409).send({
        error: "断言配置已变化，请重新审阅后再批准",
        assertionConfigHash: currentConfigHash,
      });
    }
    const hasPlaceholder = test.ir.assertions.some((a) =>
      String((a as { contains?: string }).contains ?? "").includes("REPLACE"),
    );
    if (hasPlaceholder) return reply.code(400).send({ error: "请先完善断言再批准" });
    if (!test.ir.steps?.length) {
      return reply.code(400).send({ error: "用例至少需要一个步骤；请录制或编辑 IR" });
    }
    const semantic = validateSemantics(test.ir);
    if (semantic.length) return reply.code(400).send({ issues: semantic });
    const weak = weakAssertionIssues(test.ir);
    if (weak.length) {
      return reply.code(400).send({
        error: "UI 断言过弱：请指定断言区域，或使用更具体的成功文案",
        issues: weak,
      });
    }
    const constraintsDoc = await loadPilotConstraints();
    const pilotForbidden = forbiddenAssertionIssues(test.ir, constraintsDoc?.forbiddenAssertions ?? []);
    if (pilotForbidden.length) {
      return reply.code(400).send({
        error: "断言违反试点约束，请修改后再批准",
        issues: pilotForbidden,
      });
    }
    const providerIssues = validateAssertionProviders(test.ir);
    if (providerIssues.length) {
      return reply.code(400).send({
        error: "断言 Provider 无效或未配置",
        issues: providerIssues,
      });
    }
    const actorResult = resolveApprovalActor(req);
    if (!actorResult.ok) {
      return reply.code(actorResult.statusCode).send({ error: actorResult.error });
    }
    const approved = {
      ...stampTestMeta(test, { approving: true, assertionConfigHash: currentConfigHash }),
      approvedBy: actorResult.actor,
      approvedIr: test.ir,
    };
    if (test.sourceChannel === "suite" && test.ir.assertions.some(a => searchProof(test.ir.steps, a))) {
      const currentEnv = searchTrialEnvironmentKey(test.ir, runOptionsFor(store.project().defaultBaseUrl, "", "", test.ir));
      const latest = (await store.listRuns(Infinity, "trial")).find(run => run.trial && run.testId === test.id && run.projectId === test.projectId);
      approved.searchTrialEnvironmentKey = latest?.status === "passed" && latest.trialIrHash === currentHash &&
        latest.trialEnvironmentKey === currentEnv && !await searchPairBlockReason(test, latest) ? currentEnv : undefined;
    }
    try {
      const published = await store.saveTestIfCurrent(test, approved, () => appendAuditEvent(dataRoot, {
        at: new Date().toISOString(),
        action: "test.approve",
        testId,
        title: test.title,
        actor: actorResult.actor,
        irHash: currentHash,
        assertionConfigHash: currentConfigHash,
      }));
      if (!published) return reply.code(409).send({ error: "用例内容已变化，请重新审阅后再批准" });
    } catch (err) {
      req.log.error({ err, testId }, "approval publication failed");
      return reply.code(500).send({ error: "批准未完成，请检查用例和审计记录的存储状态" });
    }
    return withWeakAssertions(approved);
  });

  app.post("/api/tests/:testId/suggest-assertions", async (req, reply) => {
    const { testId } = req.params as { testId: string };
    if (!isSafeTestId(testId)) return reply.notFound("test not found");
    const test = await store.getTest(testId);
    if (!test) return reply.notFound("test not found");
    const { assertions, uncertainties, help, suggestions } = suggestAssertionsForTest(
      test.title,
      test.ir,
      test.intentSummary,
    );
    const constraintsDoc = await loadPilotConstraints();
    const filtered = filterForbiddenSuggestionTokens(suggestions, constraintsDoc?.forbiddenAssertions ?? []);
    return { assertions, uncertainties, help, suggestions: filtered, irHash: computeIRHash(test.ir) };
  });

  app.get("/api/assertions/providers", async () => ({
    providers: assertionProviderCatalog(),
  }));

  app.get("/api/assertions/config-catalog", async () => assertionConfigCatalog(repoRoot));

  app.post("/api/assertions/validate", async (req, reply) => {
    const body = req.body as { assertions?: StoredTest["ir"]["assertions"] };
    if (!body?.assertions?.length) {
      return reply.code(400).send({ error: "需要 assertions 数组" });
    }
    const issues = validateAssertionsDraft(body.assertions as Parameters<typeof validateAssertionsDraft>[0]);
    return { ok: issues.length === 0, issues };
  });

  app.post("/api/assertions/test-connection", async (req, reply) => {
    const body = req.body as { kind?: string; configRef?: string };
    if (body.kind !== "db" && body.kind !== "agent") {
      return reply.code(400).send({ error: "kind 必须为 db 或 agent" });
    }
    if (!body.configRef?.trim()) {
      return reply.code(400).send({ error: "需要 configRef" });
    }
    return testAssertionConnection(body.kind, body.configRef.trim(), repoRoot);
  });

  app.post("/api/assertions/preview", async (req, reply) => {
    const body = req.body as {
      assertion?: Parameters<typeof previewProviderAssertion>[0];
      runId?: string;
      traceRef?: string;
    };
    if (!body?.assertion) {
      return reply.code(400).send({ error: "需要 assertion" });
    }
    return previewProviderAssertion(body.assertion, repoRoot, {
      runId: body.runId,
      traceRef: body.traceRef,
    });
  });

  app.get("/api/pilot-constraints", async () => {
    const c = await loadPilotConstraints();
    return c ?? { scopeNotes: [], forbiddenAssertions: [] };
  });

  app.post("/api/intake", async (req, reply) => {
    const body = req.body as {
      title?: string;
      url?: string;
      channel?: "intent" | "prd";
      text?: string;
    };
    const title = body.title?.trim() || "未命名用例";
    const channel = body.channel === "prd" ? "prd" : "intent";
    const url = body.url?.trim() || (await pilotIntakeDefaultUrl());
    if (!url) {
      return reply.code(400).send({ error: "请在本机 .env 配置 TESTPILOT_PILOT_BASE_URL，或在请求中传入 url" });
    }
    try {
      new URL(url);
    } catch {
      return reply.code(400).send({ error: "URL 格式无效" });
    }
    if (!isAllowedTargetUrl(url)) {
      return reply.code(400).send({
        error:
          "目标 URL 不在允许列表。仅允许本机地址、TESTPILOT_PILOT_BASE_URL 与 TESTPILOT_ALLOWED_TARGETS 中的地址。",
      });
    }
    const constraintsDoc = await loadPilotConstraints();
    const constraintLine = constraintsDoc?.scopeNotes?.[0];
    const text = [body.text?.trim(), constraintLine].filter(Boolean).join("\n");
    if (!text) {
      return reply.code(400).send({ error: "请填写测试意图或粘贴 PRD 片段" });
    }

    let context;
    const pilotBase = pilotBaseUrl();
    const onPilot = pilotBase ? isPilotIntakeUrl(url, pilotBase) : false;
    try {
      await assertPlaywrightReady();
      if (onPilot) {
        if (!pilotSecretsConfigured()) {
          return reply.code(400).send({
            error:
              "试点 intake 需要先登录再快照：请配置 TESTPILOT_ENV_ADMIN_PHONE 与 TESTPILOT_ENV_ADMIN_PASSWORD",
          });
        }
        context = await capturePilotIntakeContext(pilotBase, url, {
          intentText: text,
          loginPath: (await loadPilotBaseline())?.loginPath,
        });
      } else {
        context = await snapshotAtUrl(url);
        if (looksLikeLoginPageContext(context)) {
          return reply.code(422).send({
            error: "页面看起来像登录页；试点地址请配置凭据，或先登录后再 intake",
          });
        }
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : "无法打开页面生成草案";
      const code = message.includes("登录") ? 422 : 503;
      return reply.code(code).send({ error: message });
    }

    const ruleDraft = planFromIntake({
      title,
      channel,
      text,
      context,
      constraints: constraintsDoc?.scopeNotes,
    });
    const { draft, llmTokensUsed, llmUsed } = await applyOptionalLlmDraft({
      goal: text,
      context,
      ruleDraft,
    });
    const testId = makeIntakeTestId(title);
    const partial = draftToPartialIR(testId, draft);
    const ir = applyBaseUrlTarget(
      { ...partial, policy: { screenshots: "on-failure" as const } },
      url,
    );
    const validated = validateTestIR(ir);
    if (!validated.ok) {
      return reply.code(400).send({ issues: validated.issues });
    }

    const test = await saveDraftWithAutoApproval(stampTestMeta({
      id: testId,
      projectId: "default",
      title,
      ir: validated.value,
      approvalStatus: "draft",
      intentSummary: body.text?.trim() || text,
      sourceChannel: channel,
      plannerNotes: draft.uncertainties,
      updatedAt: new Date().toISOString(),
    }));
    return { test: withWeakAssertions(test), draft: { uncertainties: draft.uncertainties, sources: draft.sources }, llmUsed, llmTokensUsed };
  });

  async function executeRequirementFlow(
    body: {
      title?: string;
      text?: string;
      channel?: "intent" | "prd";
      target?: RequirementTarget;
      customUrl?: string;
      autoTrial?: boolean;
    },
    onStage: (stage: string) => void,
  ): Promise<{ code: number; payload: unknown }> {
    const out = { code: 200, payload: undefined as unknown };
    const reply = {
      code: (n: number) => ({
        send: (p: unknown) => {
          out.code = n;
          out.payload = p;
          return out;
        },
      }),
    };
    const channel = body.channel === "prd" ? "prd" : "intent";
    const text = body.text?.trim();
    if (!text) return reply.code(400).send({ error: "请粘贴需求描述或 PRD 片段" });
    const title = body.title?.trim() || titleFromRequirement(text);
    onStage("校验目标环境");
    const target: RequirementTarget =
      body.target === "pilot" || body.target === "custom" || body.target === "real"
        ? body.target
        : "demo";
    if (target === "real") {
      return reply.code(400).send({
        error: "真实环境目前只支持系统画像探测，暂不自动生成/试跑用例",
      });
    }
    const project = store.project();
    const pilotUrl = pilotBaseUrl();
    const pilotIntakeUrl = pilotUrl ? await pilotIntakeDefaultUrl() : "";
    const resolved = resolveRequirementTargetUrl({
      target,
      customUrl: body.customUrl,
      demoUrl: project.defaultBaseUrl,
      pilotUrl: pilotUrl ?? undefined,
      pilotIntakeUrl: pilotIntakeUrl || undefined,
    });
    if (!resolved.ok) return reply.code(400).send({ error: resolved.error });
    const url = resolved.url;
    if (!isAllowedTargetUrl(url)) {
      return reply.code(400).send({ error: "目标 URL 不在允许列表" });
    }
    if (!(await checkTargetReachable(url))) {
      return reply.code(503).send({ error: `目标环境不可达: ${url}` });
    }

    const constraintsDoc = await loadPilotConstraints();

    let context;
    const onPilot = pilotUrl ? isPilotIntakeUrl(url, pilotUrl) : false;
    onStage(onPilot ? "登录试点并采集页面" : "打开目标页面并采集");
    try {
      await assertPlaywrightReady();
      if (onPilot) {
        if (!pilotSecretsConfigured()) {
          return reply.code(400).send({
            error: "试点需先配置 TESTPILOT_ENV_ADMIN_PHONE / TESTPILOT_ENV_ADMIN_PASSWORD",
          });
        }
        context = await capturePilotIntakeContext(pilotUrl, url, {
          intentText: text,
          loginPath: (await loadPilotBaseline())?.loginPath,
        });
      } else {
        context = await snapshotAtUrl(url);
        if (looksLikeLoginPageContext(context)) {
          return reply.code(422).send({ error: "页面像登录页；试点请选择试点环境并配置凭据" });
        }
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : "无法打开页面";
      return reply.code(503).send({ error: message });
    }

    // Constraints are hints, not part of the requirement text: appending them
    // used to make unrelated requirements match the ticket template.
    onStage("生成测试步骤与断言");
    const ruleDraft = planFromIntake({
      title,
      channel,
      text,
      context,
      constraints: constraintsDoc?.scopeNotes,
    });
    const { draft, llmTokensUsed, llmUsed } = await applyOptionalLlmDraft({
      goal: text,
      context,
      ruleDraft,
    });
    const testId = makeIntakeTestId(title);
    const steps = mergeRequirementSteps(onPilot, onPilot ? await pilotLoginSteps() : [], draft.steps);
    // The pilot's success toast is transient and can vanish before assertions run;
    // the create request (200 + our unique run marker in the body) is durable evidence.
    const assertedOnSubmit = onPilot && draft.steps.some((s) => s.id === "submit-form");
    const assertions = resolveRequirementAssertions(assertedOnSubmit, draft.assertions);
    const partial = draftToPartialIR(testId, { ...draft, steps, assertions });
    if (assertedOnSubmit) {
      draft.uncertainties.push(
        "成功断言使用试点创建接口：HTTP 200 且请求体包含本次运行的 TestPilot- 标记；Toast 会消失，不作为唯一证据。",
      );
    }
    const ir = onPilot
      ? {
          ...partial,
          baseUrlRef: "pilot-admin",
          policy: {
            screenshots: "on-failure" as const,
            retry: { attempts: 1, on: ["ENVIRONMENT" as const] },
          },
        }
      : applyBaseUrlTarget({ ...partial, policy: { screenshots: "on-failure" as const } }, url);
    const validated = validateTestIR(ir);
    if (!validated.ok) return reply.code(400).send({ issues: validated.issues });
    const missing = [...new Set(missingEnvRefs(validated.value))];
    if (missing.length) {
      return reply.code(400).send({
        error: `用例引用了未配置的环境变量：${missing.join(", ")}（见 .env.example）`,
      });
    }

    const stored = stampTestMeta({
      id: testId,
      projectId: project.id,
      title,
      ir: validated.value,
      approvalStatus: "draft",
      intentSummary: text,
      sourceChannel: channel,
      plannerNotes: draft.uncertainties,
      updatedAt: new Date().toISOString(),
    });
    onStage("保存草稿");
    await store.saveTest(stored);

    const autoTrial = body.autoTrial !== false;
    let trialRun: StoredRun | undefined;
    let trialError: string | undefined;
    if (autoTrial) {
      onStage("自动试跑中");
      try {
        trialRun = await executeSingleIrRun(
          store,
          stored,
          validated.value,
          url,
          project.id,
          artifactsRoot,
          dataRoot,
        );
      } catch (err) {
        trialError = err instanceof Error ? err.message : String(err);
      }
    }

    const signal = trialRun && pickObservedSuccessSignal(trialRun);
    const plannerNotes = signal
      ? [...draft.uncertainties, `审阅建议：试跑观察到页面提示「${signal}」，请对照需求核实业务结果。`]
      : draft.uncertainties;
    onStage("完成");
    const storedTest = await saveDraftWithAutoApproval(
      { ...stored, plannerNotes },
      { trialPassed: trialRun?.status === "passed" },
    );
    out.payload = {
      environment: { target, label: resolved.label, url },
      test: withWeakAssertions(storedTest),
      generation: {
        uncertainties: plannerNotes,
        sources: draft.sources,
        llmUsed,
        llmTokensUsed,
        stepCount: draft.steps.length,
      },
      trial: trialRun ? { run: trialRun, trial: true } : undefined,
      trialError,
      autoTrial,
    };
    return out;
  }

  type RequirementJob = {
    id: string;
    status: "running" | "completed" | "failed";
    stage: string;
    startedAt: string;
    completedAt?: string;
    result?: unknown;
    error?: string;
  };
  const requirementJobs = new Map<string, RequirementJob>();
  const detectionJobs = new Map<string, DetectionJob>();

  app.post("/api/requirement-flow", async (req, reply) => {
    const out = await executeRequirementFlow(
      (req.body ?? {}) as Parameters<typeof executeRequirementFlow>[0],
      () => undefined,
    );
    return reply.code(out.code).send(out.payload);
  });

  app.post("/api/requirement-flow/jobs", async (req, reply) => {
    const body = (req.body ?? {}) as Parameters<typeof executeRequirementFlow>[0];
    const id = `req_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`;
    const job: RequirementJob = {
      id,
      status: "running",
      stage: "排队中",
      startedAt: new Date().toISOString(),
    };
    requirementJobs.set(id, job);
    if (requirementJobs.size > 50) {
      const oldest = requirementJobs.keys().next().value;
      if (oldest) requirementJobs.delete(oldest);
    }
    void executeRequirementFlow(body, (stage) => {
      job.stage = stage;
    })
      .then((out) => {
        job.completedAt = new Date().toISOString();
        if (out.code >= 400) {
          job.status = "failed";
          const payload = out.payload as { error?: string; issues?: unknown };
          job.error = payload?.error ?? `HTTP ${out.code}`;
        } else {
          job.status = "completed";
          job.stage = "完成";
          job.result = out.payload;
        }
      })
      .catch((err) => {
        job.status = "failed";
        job.error = err instanceof Error ? err.message : String(err);
        job.completedAt = new Date().toISOString();
      });
    return reply.code(202).send({ jobId: id });
  });

  app.get("/api/requirement-flow/jobs/:jobId", async (req, reply) => {
    const { jobId } = req.params as { jobId: string };
    const job = requirementJobs.get(jobId);
    if (!job) return reply.notFound("job not found");
    return job;
  });

  app.post("/api/detect/jobs", async (req, reply) => {
    const body = (req.body ?? {}) as { target?: DetectionTarget; customUrl?: string };
    const target: DetectionTarget =
      body.target === "pilot" || body.target === "custom" || body.target === "real"
        ? body.target
        : "demo";
    if (target === "custom" && !body.customUrl?.trim()) {
      return reply.code(400).send({ error: "自定义环境需要填写 URL" });
    }
    const pilotUrl = pilotBaseUrl();
    const project = store.project();
    const pilotIntakeUrl = pilotUrl ? await pilotIntakeDefaultUrl() : "";
    const loginPath = (await loadPilotBaseline())?.loginPath;
    const id = `detectjob_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`;
    const job: DetectionJob = {
      id,
      status: "running",
      stage: "排队中",
      startedAt: new Date().toISOString(),
    };
    detectionJobs.set(id, job);
    if (detectionJobs.size > 50) {
      const oldest = detectionJobs.keys().next().value;
      if (oldest) detectionJobs.delete(oldest);
    }
    void runDetection(
      {
        dataRoot,
        target,
        customUrl: target === "custom" ? body.customUrl?.trim() : undefined,
        demoUrl: project.defaultBaseUrl,
        pilotUrl: pilotUrl || undefined,
        pilotIntakeUrl: pilotIntakeUrl || undefined,
        realUrl: realBaseUrl() || undefined,
        loginPath,
      },
      (stage) => {
        job.stage = stage;
      },
    )
      .then((record) => {
        job.status = "completed";
        job.stage = "完成";
        job.completedAt = new Date().toISOString();
        job.result = record;
        void autoPruneArtifacts({ artifactsRoot, dataRoot }).catch(() => undefined);
      })
      .catch((err) => {
        job.status = "failed";
        job.error = err instanceof Error ? err.message : String(err);
        job.completedAt = new Date().toISOString();
      });
    return reply.code(202).send({ jobId: id });
  });

  app.get("/api/detect/jobs/:jobId", async (req, reply) => {
    const { jobId } = req.params as { jobId: string };
    if (!isSafeRunId(jobId)) return reply.notFound("job not found");
    const job = detectionJobs.get(jobId);
    if (!job) return reply.notFound("job not found");
    return job;
  });

  app.get("/api/detect/latest", async (req) => {
    const query = req.query as { target?: string; url?: string };
    const target: DetectionTarget =
      query.target === "pilot" || query.target === "custom" || query.target === "real"
        ? query.target
        : "demo";
    const record = await latestDetection(dataRoot, target, query.url);
    return { record: record ?? null };
  });

  app.post("/api/detect/:detectionId/risk-report", async (req, reply) => {
    const { detectionId } = req.params as { detectionId: string };
    if (!isSafeRunId(detectionId)) return reply.notFound("detection not found");
    const record = await readDetection(dataRoot, detectionId);
    if (!record) return reply.notFound("detection not found");
    const body = (req.body ?? {}) as { llm?: boolean };
    let report = buildRiskReport({
      detectionId,
      profile: record.profile,
      tests: await store.listTests(),
      targetMode: record.target,
    });
    const config = body.llm === false ? null : llmPlannerConfigFromEnv();
    if (config) {
      report = await enrichRiskReportWithLlm(report, record.profile, record.target, {
        model: config.model,
        complete: async ({ system, user }) => {
          // DeepSeek allows far larger outputs than the planner default; the client
          // learns the provider's real cap from a 400 error and retries.
          const { parsed, tokensUsed } = await chatCompletionsJson(
            { ...config, maxTokens: 32_000 },
            { system, user, maxOutputTokens: 32_000 },
          );
          return { parsed, tokensUsed };
        },
      });
    }
    await saveRiskReport(dataRoot, report);
    return report;
  });

  app.get("/api/detect/:detectionId/business-coverage", async (req, reply) => {
    const { detectionId } = req.params as { detectionId: string };
    if (!isSafeRunId(detectionId)) return reply.notFound("detection not found");
    const record = await readDetection(dataRoot, detectionId);
    if (!record) return reply.notFound("detection not found");
    return businessCoverage(record.profile, await store.listTests(), record.target);
  });

  async function trialSuiteCase(
    candidate: ReadOnlyCandidate,
    learnedScope?: string,
    retryUnchanged = false,
    browser?: RunOptions["browser"],
    trialGroupId?: string,
  ): Promise<ReadOnlySuiteJob["results"][number]> {
    const { testId, title } = candidate;
    const result = { testId, title, approved: false };
    const project = store.project();
    const existing = await store.getTest(testId);
    if (existing?.approvalStatus === "approved") {
      return { ...result, approved: true, status: "skipped", message: "已批准，保留原版本" };
    }
    const blocked = existing?.plannerNotes?.some(note => note.startsWith(SUITE_READONLY_SKIP));
    if (existing && (!retryUnchanged || existing.suiteEdited || (blocked && !learnedScope) ||
        existing.sourceChannel !== "suite" || existing.learnedScope !== learnedScope ||
        existing.title !== title || computeIRHash(existing.ir) !== computeIRHash(candidate.ir))) {
      return { ...result, status: "skipped", message: blocked ? "只读模式无法验证，保留草稿" : "已有草稿，保留审阅内容" };
    }
    const validated = validateTestIR(candidate.ir);
    if (!validated.ok || validateSemantics(validated.value).length || validateAssertionProviders(validated.value).length) {
      return { ...result, status: "error", message: "生成的用例未通过 IR 或断言校验" };
    }
    const draft = existing ?? stampTestMeta({
      id: testId, projectId: project.id, title, ir: validated.value,
      approvalStatus: "draft", sourceChannel: "suite", learnedScope,
      plannerNotes: candidate.notes, updatedAt: new Date().toISOString(),
    });
    if (!existing && !await store.createTest(draft)) {
      return { ...result, status: "skipped", message: "已有用例，保留原版本" };
    }
    try {
      // The first verdict and the original assertions stand. Never remove a failed
      // element check and rerun the same candidate as a URL-only smoke.
      const trial = await executeSingleIrRun(
        store, draft, validated.value, project.defaultBaseUrl, project.id, artifactsRoot, dataRoot, browser, trialGroupId,
      );
      const outcome = { ...result, status: trial.status, runId: trial.runId };
      const reason = trial.status === "passed" ? await searchPairBlockReason(draft, trial) : undefined;
      const current = await store.getTest(testId);
      if (!current || current.updatedAt !== draft.updatedAt || current.approvalStatus !== "draft" ||
          computeIRHash(current.ir) !== trial.trialIrHash) {
        return { ...outcome, message: "试跑期间用例已变更，保留当前版本" };
      }
      if (trial.status !== "passed" || reason) {
        const note = (trial.readOnlyBlockedRequests ?? 0) > 0
          ? `${SUITE_READONLY_SKIP} 只读策略拦截了页面请求，请检查查询是否依赖写方法` : reason;
        if (note && !current.plannerNotes?.includes(note)) {
          await store.saveTestIfCurrent(current, stampTestMeta({ ...current, plannerNotes: [...(current.plannerNotes ?? []), note] }));
        }
        return { ...outcome, message: note ?? trial.metrics.failureKind ?? "试跑失败，请查看证据" };
      }
      if (!autoApproveEnabled()) return { ...outcome, message: "试跑通过，等待审阅" };
      if (!await autoApproveEligible(current)) return { ...outcome, message: "未满足自动批准条件，请审阅" };
      const env = searchTrialEnvironmentKey(current.ir, runOptionsFor(project.defaultBaseUrl, "", "", current.ir));
      if (env !== trial.trialEnvironmentKey || !matchesLearnedScope(current, project)) {
        return { ...outcome, message: "执行环境或断言配置已变更，请重新试跑" };
      }
      try {
        await approveAutomatically(current, trial, current);
        return { ...outcome, approved: true };
      } catch {
        return { ...outcome, message: "自动批准未完成，请核对用例版本和审计记录" };
      }
    } catch {
      return { ...result, status: "error", message: "试跑未完成，请检查运行环境和用例" };
    }
  }

  app.post("/api/detect/:detectionId/read-only-suite", async (req, reply) => {
    const { detectionId } = req.params as { detectionId: string };
    if (!isSafeRunId(detectionId)) return reply.notFound("detection not found");
    const record = await readDetection(dataRoot, detectionId);
    if (!record) return reply.notFound("detection not found");
    if (record.target !== "real") {
      return reply.code(400).send({ error: "只读套件仅支持真实环境画像" });
    }
    if (!sameOriginAs(record.profile.target.url, realBaseUrl()) || !isAllowedTargetUrl(record.profile.target.url)) {
      return reply.code(409).send({ error: "画像与当前获准的真实目标不一致，请重新探测" });
    }
    const body = (req.body ?? {}) as { limit?: number };
    const tests = await store.listTests();
    const { topLevel: topLevelSearchRoutes, routes: contentRoutes } = routesNeedingContent(record.profile, tests);
    let candidates;
    if (contentRoutes.length) {
      const explored = await exploreContentRoutes(
        contentRoutes,
        record.profile.target.url,
        record.profile.surfaces[0]?.route ?? "/",
        topLevelSearchRoutes,
      );
      candidates = planReadOnlyCases({
        detectionId,
        profile: record.profile,
        tests,
        targetMode: record.target,
        limit: body.limit,
        contentElements: explored.elements,
        contentPaths: explored.paths,
        contentRecordLists: explored.recordLists,
        contentTexts: explored.texts,
      });
    } else {
      candidates = planReadOnlyCases({
        detectionId,
        profile: record.profile,
        tests,
        targetMode: record.target,
        limit: body.limit,
      });
    }
    const jobId = `rosuite_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`;
    const job: ReadOnlySuiteJob = {
      id: jobId,
      status: "running",
      total: candidates.length,
      completed: 0,
      results: [],
      approvedIds: [],
      startedAt: new Date().toISOString(),
    };
    readOnlySuiteJobs.set(jobId, job);
    void (async () => {
      try {
        for (const candidate of candidates) {
          const result = await trialSuiteCase(candidate, undefined, true);
          job.results.push(result);
          job.completed += 1;
          if (result.approved) job.approvedIds.push(result.testId);
        }
        job.status = "completed";
      } catch {
        job.status = "failed";
        job.error = "生成只读套件失败，请检查用例和本地存储";
      } finally {
        job.completedAt = new Date().toISOString();
      }
    })();

    return reply.code(202).send({ jobId, total: candidates.length });
  });

  app.get("/api/read-only-suite/jobs/:jobId", async (req, reply) => {
    const { jobId } = req.params as { jobId: string };
    if (!isSafeRunId(jobId)) return reply.notFound("job not found");
    const job = readOnlySuiteJobs.get(jobId);
    if (!job) return reply.notFound("job not found");
    return job;
  });

  app.get("/api/detect/:detectionId/explore-suggestions", async (req, reply) => {
    const { detectionId } = req.params as { detectionId: string };
    if (!isSafeRunId(detectionId)) return reply.notFound("detection not found");
    const record = await readDetection(dataRoot, detectionId);
    if (!record) return reply.notFound("detection not found");
    return {
      detectionId,
      suggestions: buildExplorationSuggestions(record.profile, await store.listTests()),
    };
  });

  app.get("/api/detect/:detectionId/risk-report", async (req, reply) => {
    const { detectionId } = req.params as { detectionId: string };
    if (!isSafeRunId(detectionId)) return reply.notFound("detection not found");
    const report = await readLatestRiskReport(dataRoot, detectionId);
    if (!report) return reply.code(404).send({ error: "尚无风险报告，请先生成" });
    return report;
  });

  app.get("/api/detect", async () => ({
    detections: await listDetections(dataRoot, 20),
  }));

  app.get("/api/detect/:detectionId", async (req, reply) => {
    const { detectionId } = req.params as { detectionId: string };
    const record = await readDetection(dataRoot, detectionId);
    if (!record) return reply.notFound("detection not found");
    return record;
  });

  app.get("/api/detect/:detectionId/mechanisms", async (req, reply) => {
    const { detectionId } = req.params as { detectionId: string };
    const record = await readDetection(dataRoot, detectionId);
    if (!record) return reply.notFound("detection not found");
    const query = req.query as Record<string, string | undefined>;
    const ctxInput: Record<string, unknown> = {};
    for (const key of [
      "pagePath",
      "uploadRef",
      "fileName",
      "uploadRequestRef",
      "uploadTarget",
      "submitTarget",
      "listTarget",
      "invalidTypeRef",
      "invalidTypeName",
      "oversizeRef",
      "oversizeName",
      "composerTestId",
      "sendTestId",
      "listTestId",
      "wsUrlIncludes",
      "text",
      "senderActor",
      "receiverActor",
    ]) {
      if (typeof query[key] === "string") ctxInput[key] = query[key];
    }
    return mechanismPlanForRecord(record, record.target, ctxInput);
  });

  app.post("/api/mechanisms/file-media/draft", async (req, reply) => {
    const body = (req.body ?? {}) as {
      detectionId?: string;
      scenario?: FileMediaScenarioKind;
      context?: Record<string, unknown>;
      trial?: boolean;
    };
    const detectionId = body.detectionId?.trim();
    if (!detectionId) return reply.code(400).send({ error: "detectionId 必填" });
    const record = await readDetection(dataRoot, detectionId);
    if (!record) return reply.notFound("detection not found");

    if (record.target === "pilot" || record.target === "real") {
      return reply.code(400).send({ error: "试点/真实环境不允许生成会写入数据的机制草稿" });
    }

    const scenario: FileMediaScenarioKind = body.scenario ?? "happy";
    const ctxInput = body.context ?? {};
    const planView = mechanismPlanForRecord(record, record.target, ctxInput);
    const fileMedia = planView.mechanisms.find((item) => item.id === "file-media");
    if (!fileMedia?.runnable) {
      return reply.code(400).send({
        error: "当前机制计划不可生成草稿",
        plan: { blockers: fileMedia?.blockers ?? [], scenario },
      });
    }
    if (!fileMedia.scenarios.some((item) => item.kind === scenario)) {
      return reply.code(400).send({
        error: `场景 ${scenario} 不在当前计划中`,
        plan: { blockers: fileMedia.blockers, scenario },
      });
    }

    if (body.trial === true && record.target !== "demo") {
      return reply.code(400).send({ error: "仅练习环境支持生成后试跑" });
    }

    const { scenarioIr } = fileMediaScenarioIr(record, scenario, ctxInput);
    if (!scenarioIr) {
      return reply.code(400).send({
        error: `场景 ${scenario} 无可用 IR`,
        plan: { blockers: fileMedia.blockers, scenario },
      });
    }

    const project = store.project();
    const slug = randomUUID().slice(0, 8);
    const testId = `mechanism-file-media-${scenario}-${slug}`;
    if (!isSafeTestId(testId)) {
      return reply.code(500).send({ error: "无法生成安全的用例 id" });
    }
    const ir = { ...applyBaseUrlTarget(scenarioIr.ir, record.url), id: testId };
    if (!isAllowedTargetUrl(record.url)) {
      return reply.code(400).send({ error: `探测目标地址不在允许列表: ${record.url}` });
    }
    const validated = validateTestIR(ir);
    if (!validated.ok) return reply.code(400).send({ issues: validated.issues });
    const semantics = validateSemantics(validated.value);
    if (semantics.length) {
      return reply.code(400).send({ issues: semantics, error: semantics[0]?.message });
    }
    const providerIssues = validateAssertionProviders(validated.value);
    if (providerIssues.length) {
      return reply.code(400).send({ issues: providerIssues, error: "断言 Provider 校验失败" });
    }
    const missingSecrets = missingEnvRefs(validated.value);
    if (missingSecrets.length) {
      return reply.code(400).send({
        error: `缺少用例所需环境变量：${missingSecrets.join(", ")}（见 .env.example）`,
      });
    }

    const label = FILE_MEDIA_SCENARIO_LABELS[scenario];
    const test = await saveDraftWithAutoApproval(stampTestMeta({
      id: testId,
      projectId: project.id,
      title: `文件/媒体 · ${label}`,
      ir: validated.value,
      approvalStatus: "draft",
      sourceChannel: "mechanism",
      intentSummary: `file-media ${scenario}`,
      updatedAt: new Date().toISOString(),
    }));

    const response: {
      test: ReturnType<typeof withWeakAssertions>;
      plan: { blockers: string[]; scenario: FileMediaScenarioKind };
      trial?: { run: StoredRun; trial: true };
      trialError?: string;
    } = {
      test: withWeakAssertions(test),
      plan: { blockers: fileMedia.blockers, scenario },
    };

    if (body.trial === true && record.target === "demo") {
      if (!(await checkTargetReachable(record.url))) {
        response.trialError = `目标环境不可达: ${record.url}`;
      } else {
        try {
          const run = await executeSingleIrRun(
            store,
            test,
            validated.value,
            record.url,
            project.id,
            artifactsRoot,
            dataRoot,
          );
          response.trial = { run, trial: true };
          if (
            run.status === "passed" &&
            test.approvalStatus === "draft" &&
            autoApproveEnabled() &&
            (await autoApproveEligible(test))
          ) {
            response.test = withWeakAssertions(await approveAutomatically(test));
          }
        } catch (err) {
          response.trialError = err instanceof Error ? err.message : String(err);
        }
      }
    }

    return response;
  });

  app.post("/api/mechanisms/realtime-messaging/draft", async (req, reply) => {
    const body = (req.body ?? {}) as {
      detectionId?: string;
      scenario?: RealtimeScenarioKind;
      context?: Record<string, unknown>;
      trial?: boolean;
    };
    const detectionId = body.detectionId?.trim();
    if (!detectionId) return reply.code(400).send({ error: "detectionId 必填" });
    const record = await readDetection(dataRoot, detectionId);
    if (!record) return reply.notFound("detection not found");

    if (record.target === "pilot" || record.target === "real") {
      return reply.code(400).send({ error: "试点/真实环境不允许生成会写入数据的机制草稿" });
    }

    const scenario: RealtimeScenarioKind = body.scenario ?? "text";
    const ctxInput = body.context ?? {};
    const planView = mechanismPlanForRecord(record, record.target, ctxInput);
    const realtime = planView.mechanisms.find((item) => item.id === "realtime-messaging");
    if (!realtime?.runnable) {
      return reply.code(400).send({
        error: "当前机制计划不可生成草稿",
        plan: { blockers: realtime?.blockers ?? [], scenario },
      });
    }
    if (!realtime.scenarios.some((item) => item.kind === scenario)) {
      return reply.code(400).send({
        error: `场景 ${scenario} 不在当前计划中`,
        plan: { blockers: realtime.blockers, scenario },
      });
    }

    if (body.trial === true && record.target !== "demo") {
      return reply.code(400).send({ error: "仅练习环境支持生成后试跑" });
    }

    const { scenarioIr } = realtimeScenarioIr(record, scenario, ctxInput);
    if (!scenarioIr) {
      return reply.code(400).send({
        error: `场景 ${scenario} 无可用 IR`,
        plan: { blockers: realtime.blockers, scenario },
      });
    }

    const project = store.project();
    const slug = randomUUID().slice(0, 8);
    const testIdPrefix =
      scenario === "dedupe"
        ? "mechanism-realtime-dedupe"
        : scenario === "oversize"
          ? "mechanism-realtime-oversize"
          : scenario === "order"
            ? "mechanism-realtime-order"
            : scenario === "image"
              ? "mechanism-realtime-image"
              : scenario === "reconnect"
                ? "mechanism-realtime-reconnect"
                : "mechanism-realtime-text";
    const testId = `${testIdPrefix}-${slug}`;
    if (!isSafeTestId(testId)) {
      return reply.code(500).send({ error: "无法生成安全的用例 id" });
    }
    const ir = { ...applyBaseUrlTarget(scenarioIr.ir, record.url), id: testId };
    if (!isAllowedTargetUrl(record.url)) {
      return reply.code(400).send({ error: `探测目标地址不在允许列表: ${record.url}` });
    }
    const validated = validateTestIR(ir);
    if (!validated.ok) return reply.code(400).send({ issues: validated.issues });
    const semantics = validateSemantics(validated.value);
    if (semantics.length) {
      return reply.code(400).send({ issues: semantics, error: semantics[0]?.message });
    }
    const providerIssues = validateAssertionProviders(validated.value);
    if (providerIssues.length) {
      return reply.code(400).send({ issues: providerIssues, error: "断言 Provider 校验失败" });
    }
    const missingSecrets = missingEnvRefs(validated.value);
    if (missingSecrets.length) {
      return reply.code(400).send({
        error: `缺少用例所需环境变量：${missingSecrets.join(", ")}（见 .env.example）`,
      });
    }

    const label = REALTIME_SCENARIO_LABELS[scenario];
    const test = await saveDraftWithAutoApproval(stampTestMeta({
      id: testId,
      projectId: project.id,
      title: `实时消息 · ${label}`,
      ir: validated.value,
      approvalStatus: "draft",
      sourceChannel: "mechanism",
      intentSummary: `realtime-messaging ${scenario}`,
      updatedAt: new Date().toISOString(),
    }));

    const response: {
      test: ReturnType<typeof withWeakAssertions>;
      plan: { blockers: string[]; scenario: RealtimeScenarioKind };
      trial?: { run: StoredRun; trial: true };
      trialError?: string;
    } = {
      test: withWeakAssertions(test),
      plan: { blockers: realtime.blockers, scenario },
    };

    if (body.trial === true && record.target === "demo") {
      if (!(await checkTargetReachable(record.url))) {
        response.trialError = `目标环境不可达: ${record.url}`;
      } else {
        try {
          const run = await executeSingleIrRun(
            store,
            test,
            validated.value,
            record.url,
            project.id,
            artifactsRoot,
            dataRoot,
          );
          response.trial = { run, trial: true };
          if (
            run.status === "passed" &&
            test.approvalStatus === "draft" &&
            autoApproveEnabled() &&
            (await autoApproveEligible(test))
          ) {
            response.test = withWeakAssertions(await approveAutomatically(test));
          }
        } catch (err) {
          response.trialError = err instanceof Error ? err.message : String(err);
        }
      }
    }

    return response;
  });

  app.get("/api/environment", async () => {
    const project = store.project();
    const pilotUrl = pilotBaseUrl();
    const pilotIntakeUrl = pilotUrl ? await pilotIntakeDefaultUrl() : "";
    const demoReachable = await checkTargetReachable(DEMO_BASE_URL);
    const pilotReachable = pilotUrl ? await checkTargetReachable(pilotUrl) : false;
    const realUrl = realBaseUrl();
    const realReachable = realUrl ? await checkTargetReachable(realUrl) : false;
    return {
      demoUrl: project.defaultBaseUrl,
      demoReachable,
      pilotUrl,
      pilotIntakeUrl: pilotIntakeUrl || null,
      pilotReachable,
      pilotSecretsConfigured: pilotSecretsConfigured(),
      realUrl,
      realReachable,
      realSecretsConfigured: realSecretsConfigured(),
      llm: llmPlannerPublicInfo(),
      llmUsage: llmUsageSnapshot(),
      approval: approvalIdentityPublicInfo(),
      apiVersion: "0.2.0",
    };
  });

  app.get("/api/audit", async (req) => {
    const query = req.query as { limit?: string };
    const limit = query.limit ? Number.parseInt(query.limit, 10) : 50;
    const entries = await readAuditLog(dataRoot, Number.isFinite(limit) ? limit : 50);
    return { entries };
  });

  app.get("/api/metrics/flake", async () => {
    const batches = (await store.listBatches(10)).filter((b) => b.status === "completed");
    const runsById = new Map((await store.listRuns(1000)).map((r) => [r.runId, r]));
    const scoped: StoredRun[] = [];
    for (const batch of batches) {
      for (const runId of batch.runIds) {
        const run = runsById.get(runId);
        if (run && !run.trial) scoped.push(run);
      }
    }
    const report = buildFlakeMetricsReport(scoped);
    return { report, batchCount: batches.length, targets: { passRateMin: 0.95, flakeRateMax: 0.05 } };
  });

  app.get("/api/metrics/baseline", async () => {
    const [groups, config] = await Promise.all([loadRegressionBaselines(store), loadPilotBaseline()]);
    const reports = groups.map(group => ({
      ...group,
      human: manualMeasurementForSuite(group.suiteKey, config?.manualMeasurements),
    }));
    return { reports, report: reports.find(group => group.batchCount === 3) ?? null, targets: REGRESSION_TARGETS };
  });

  app.get("/api/metrics/summary", async () => {
    const allRuns = await store.listRuns(100);
    const runs = allRuns.filter((r) => !r.trial);
    const passed = runs.filter((r) => r.status === "passed").length;
    const totalMs = runs.reduce((s, r) => s + (r.metrics?.durationMs ?? 0), 0);
    const tests = await store.listTests();
    const approvedList = tests.filter((t) => t.approvalStatus === "approved");
    const approved = approvedList.length;
    const approvedPilotCount = approvedList.filter((t) => isPilotTest(t)).length;
    const approvedDemoCount = approved - approvedPilotCount;
    const weakApproved = approvedList
      .map((t) => ({ id: t.id, title: t.title, count: weakAssertionIssues(t.ir).length }))
      .filter((t) => t.count > 0);
    const baseline = await loadPilotBaseline();
    const baselineMin = baseline?.manualRegressionMinutes ?? null;
    const llmUsage = llmUsageSnapshot();
    const flake = computeFlakeStats(runs);
    const storedBatches = (await store.listBatches(10)).filter((b) => b.status !== "running");
    const batchRunIds = new Set(storedBatches.flatMap((b) => b.runIds));
    const batchRunCount = runs.filter((r) => batchRunIds.has(r.runId)).length;
    const standaloneRunCount = runs.length - batchRunCount;
    const recentBatches = storedBatches.slice(0, 8).map(metricsFromBatchRecord);
    const lastCompleted = storedBatches.find(batch => batch.status === "completed");
    const lastBatchMs = lastCompleted ? metricsFromBatchRecord(lastCompleted).durationMs : null;
    return {
      runCount: runs.length,
      batchRunCount,
      standaloneRunCount,
      passRate: runs.length ? passed / runs.length : 0,
      avgDurationMs: runs.length ? Math.round(totalMs / runs.length) : 0,
      llmTokensTotal: llmUsage.tokensTotal,
      llmCallCount: llmUsage.callCount,
      approvedTestCount: approved,
      approvedPilotCount,
      approvedDemoCount,
      weakApprovedCount: weakApproved.length,
      weakApprovedTests: weakApproved,
      lastBatchDurationMs: lastBatchMs,
      lastBatchMinutes: lastBatchMs != null ? Math.round((lastBatchMs / 60_000) * 10) / 10 : null,
      pilotBaselineMinutes: baselineMin,
      pilotBaselineNotes: baseline?.notes ?? null,
      minutesSavedVsBaseline: null, // Legacy clients should use the scoped baseline report.
      recentBatches,
      flakeRecoveryCount: flake.flakeRecoveryCount,
      flakeRecoveryRate: flake.flakeRecoveryRate,
      multiAttemptRuns: flake.multiAttemptRuns,
      negativeProbes: await readNegativeProbeReport(artifactsRoot),
    };
  });

  app.get("/api/metrics/negative-probes", async () => {
    const report = await readNegativeProbeReport(artifactsRoot);
    if (!report) {
      return {
        ok: false,
        error: "尚未生成负向探针报告；本地请运行 pnpm negative-probes",
        probes: [],
      };
    }
    return report;
  });

  app.get("/api/batch-runs/:jobId", async (req, reply) => {
    const { jobId } = req.params as { jobId: string };
    if (!isSafeRunId(jobId)) return reply.notFound("batch job not found");
    const job = batchJobs.get(jobId);
    if (!job) return reply.notFound("batch job not found");
    return { ...job, runs: job.runs.map(redactRunForApi) };
  });

  app.get("/api/batches", async () => ({ batches: await store.listBatches(24) }));

  app.get("/api/batches/:batchId", async (req, reply) => {
    const { batchId } = req.params as { batchId: string };
    if (!isSafeRunId(batchId)) return reply.notFound("batch not found");
    const batch = await store.getBatch(batchId);
    if (!batch) return reply.notFound("batch not found");
    const job = batchJobs.get(batchId);
    const storedRuns: StoredRun[] = [];
    for (const runId of batch.runIds) {
      const run = await store.getRun(runId);
      if (run) storedRuns.push(run);
    }
    const runs = job && storedRuns.length < job.runs.length ? job.runs : storedRuns;
    return { batch, runs: runs.map(redactRunForApi) };
  });

  app.post("/api/projects/:projectId/runs", async (req, reply) => {
    const { projectId } = req.params as { projectId: string };
    const body = (req.body ?? {}) as {
      testId?: string;
      testIds?: string[];
      baseUrl?: string;
      includeDraft?: boolean;
      repeatCount?: number;
    };
    const repeatCount = normalizeRepeatCount(body.repeatCount);
    const project = store.project();
    if (projectId !== project.id) return reply.notFound("project not found");
    if (body.testIds !== undefined && (!Array.isArray(body.testIds) || !body.testIds.length)) {
      return reply.code(400).send({ error: "testIds 需要至少一条明确的用例" });
    }
    const baseUrl = body.baseUrl ?? project.defaultBaseUrl;
    if (body.testId && !isSafeTestId(body.testId)) {
      return reply.code(400).send({ error: "invalid testId" });
    }
    if (body.testIds?.length) {
      if (body.testId) return reply.code(400).send({ error: "testId 与 testIds 不能同时指定" });
      if (body.testIds.some((id) => !isSafeTestId(id))) {
        return reply.code(400).send({ error: "invalid testId in testIds" });
      }
    }
    if (!isAllowedTargetUrl(baseUrl)) {
      return reply.code(400).send({
        error:
          "目标 baseUrl 不在允许列表。仅允许本机地址、TESTPILOT_PILOT_BASE_URL 与 TESTPILOT_ALLOWED_TARGETS 中的地址。",
      });
    }

    let tests = body.testIds?.length
      ? (await Promise.all(body.testIds.map((id) => store.getTest(id)))).filter(
          (item): item is StoredTest => Boolean(item),
        )
      : body.testId
        ? [await store.getTest(body.testId)].filter(Boolean)
        : await store.listTests();
    if (body.testIds?.length && (tests as StoredTest[]).length !== body.testIds.length) {
      return reply.code(400).send({ error: "部分用例不存在" });
    }
    if (!body.testId && !body.testIds?.length && !body.includeDraft) {
      tests = (tests as StoredTest[]).filter((t) => t.approvalStatus === "approved");
    }
    const baseList = tests as StoredTest[];
    if (baseList.some(test => !matchesLearnedScope(test, project))) {
      return reply.code(409).send({ error: "有用例的学习环境或登录账号已变化，请按当前环境选择回归或重新学习" });
    }
    if (baseList.length === 0) {
      return reply.code(400).send({ error: "没有可运行的用例（需已批准）" });
    }
    const list =
      repeatCount > 1 ? baseList.flatMap((t) => Array.from({ length: repeatCount }, () => t)) : baseList;

    const runEnv = buildRunEnvironment(baseUrl);
    let targets: string[];
    try {
      targets = uniqueTargetBaseUrls(list, runEnv);
    } catch (err) {
      return reply.code(503).send({ error: err instanceof Error ? err.message : String(err) });
    }
    for (const url of targets) {
      if (!isAllowedTargetUrl(url)) {
        return reply.code(400).send({ error: `用例目标地址不在允许列表: ${url}` });
      }
    }
    for (const url of absoluteStepUrls(list)) {
      if (!isAllowedTargetUrl(url)) {
        return reply.code(400).send({ error: `步骤目标地址不在允许列表: ${url}` });
      }
    }
    const missingSecrets = [...new Set(list.flatMap((t) => missingEnvRefs(t.ir)))];
    if (missingSecrets.length) {
      return reply.code(503).send({
        error: `缺少用例所需环境变量：${missingSecrets.join(", ")}（见 .env.example）`,
      });
    }
    for (const url of targets) {
      if (!(await checkTargetReachable(url))) {
        return reply.code(503).send({ error: `目标环境不可达: ${url}` });
      }
    }

    if (list.length === 1) {
      const results = await executeRuns(store, list, baseUrl, project.id, artifactsRoot, dataRoot);
      void autoPruneArtifacts({ artifactsRoot, dataRoot }).catch(() => undefined);
      return { runs: results, async: false, repeatCount };
    }

    const mode = body.testId || body.testIds?.length ? "selected" : body.includeDraft ? "include-draft" : "full";
    const { job, record, done } = await startBatch(list, baseUrl, mode, repeatCount);
    void done.catch(err => app.log.error({ err }, "batch persistence failed"));
    return {
      jobId: job.id, batchId: job.id, async: true, total: list.length,
      repeatCount, batch: record, maxParallel: job.maxParallel,
    };
  });

  /** Both manual and autonomous runs use the same batch history, baselines and evidence. */
  async function startBatch(
    list: StoredTest[],
    baseUrl: string,
    mode: StoredBatch["mode"],
    repeatCount: number,
    options?: {
      browser?: RunOptions["browser"];
      observe?: (test: StoredTest) => RunOptions["observePage"];
      progress?: (run: StoredRun) => void;
      serial?: boolean;
    },
  ) {
    const id = `batch_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`;
    const maxParallel = options?.serial ? 1 : Math.min(list.length, maxParallelFromEnv());
    const job: RunBatchJob = {
      maxParallel, id, batchId: id, status: "running", total: list.length,
      completed: 0, runs: [], startedAt: new Date().toISOString(),
    };
    const record: StoredBatch = {
      batchId: id, startedAt: job.startedAt, total: list.length, passed: 0,
      status: "running", runIds: [], mode, repeatCount, maxParallel,
    };
    await store.saveBatch(record);
    batchJobs.set(id, job);
    if (batchJobs.size > 50) {
      const oldest = [...batchJobs.values()].find(item => item.status !== "running");
      if (oldest) batchJobs.delete(oldest.id);
    }
    const done = (async () => {
      try {
        job.runs = await executeRuns(store, list, baseUrl, store.project().id, artifactsRoot, dataRoot, job,
          options?.observe, options?.progress, options?.browser);
      } catch (err) {
        job.error = err instanceof Error ? err.message : String(err);
      }
      const completedAt = new Date().toISOString();
      const runIds = job.runs.map(run => run.runId);
      try {
        await store.saveBatch({
          ...record,
          completedAt,
          passed: job.runs.filter(run => run.status === "passed").length,
          status: job.error ? "failed" : "completed",
          runIds,
          error: job.error,
          artifactBytesTotal: await measureBatchArtifactBytes(artifactsRoot, runIds),
        });
      } catch (err) {
        job.error = "批次结果写入失败";
        throw err;
      } finally {
        job.completedAt = completedAt;
        job.status = job.error ? "failed" : "completed";
      }
      await refreshRegressionBaselineReport(store, dataRoot).catch(err => app.log.error({ err }, "baseline report write failed"));
      void autoPruneArtifacts({ artifactsRoot, dataRoot }).catch(() => undefined);
    })();
    return { job, record, done };
  }

  registerAutopilot(app, {
    store, dataRoot,
    prune: () => autoPruneArtifacts({ artifactsRoot, dataRoot }),
    autoApprove: autoApproveEnabled,
    configHash: () => computeAssertionConfigHash(repoRoot),
    trial: trialSuiteCase,
    replay: (tests, hooks) => startBatch(tests, store.project().defaultBaseUrl, "selected", 1, hooks),
  });

  app.get("/api/runs", async () => (await store.listRuns(100)).map(redactRunForApi));

  app.get("/api/runs/:runId", async (req, reply) => {
    const { runId } = req.params as { runId: string };
    if (!isSafeRunId(runId)) return reply.notFound("run not found");
    const run = await store.getRun(runId);
    if (!run) return reply.notFound("run not found");
    const previous = run.status !== "passed" && !run.trial && run.comparisonKey
      ? (await store.listRuns(Infinity)).filter(candidate =>
          candidate.status === "passed" && !candidate.trial &&
          candidate.projectId === run.projectId && candidate.testId === run.testId &&
          candidate.comparisonKey === run.comparisonKey &&
          Date.parse(candidate.completedAt) <= Date.parse(run.startedAt),
        ).sort((a, b) => Date.parse(b.completedAt) - Date.parse(a.completedAt))[0]
      : undefined;
    const prior = previous && redactRunForApi(previous);
    return {
      ...redactRunForApi(run),
      artifactsPresent: artifactPresence(run, artifactsRoot),
      ...(prior ? { previousPassing: {
        runId: prior.runId,
        completedAt: prior.completedAt,
        durationMs: prior.metrics?.durationMs,
        assertions: prior.assertions,
        steps: prior.steps.map(({ stepId, status, durationMs }) => ({ stepId, status, durationMs })),
      } } : {}),
    };
  });

  app.get("/api/runs/:runId/ws", async (req, reply) => {
    const { runId } = req.params as { runId: string };
    if (!isSafeRunId(runId)) return reply.notFound("run not found");
    const run = await store.getRun(runId);
    if (!run) return reply.notFound("run not found");

    const wsArtifact = run.artifacts?.artifacts?.find((a) => a.kind === "ws");
    if (!wsArtifact?.path) {
      return reply.notFound("此运行没有 WebSocket 证据（ws.json）");
    }

    const root = resolve(artifactsRoot);
    const rawRunDir = run.artifacts?.dir ?? join(root, "runs", runId);
    const runDir = resolve(isAbsolute(rawRunDir) ? rawRunDir : resolve(root, "..", rawRunDir));
    if (runDir === root || !isWithin(root, runDir)) {
      return reply.notFound("WebSocket 证据文件不存在");
    }

    const filePath = resolve(
      isAbsolute(wsArtifact.path) ? wsArtifact.path : join(runDir, wsArtifact.path),
    );
    if (!isWithin(runDir, filePath) || !existsSync(filePath)) {
      return reply.notFound("WebSocket 证据文件不存在");
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(filePath, "utf8"));
    } catch {
      return reply.code(502).send({ error: "ws.json 无法解析" });
    }

    if (typeof parsed !== "object" || parsed === null) {
      return reply.code(502).send({ error: "ws.json 无法解析" });
    }
    const body = parsed as Record<string, unknown>;
    if (typeof body.limit !== "number" || typeof body.dropped !== "number" || !Array.isArray(body.frames)) {
      return reply.code(502).send({ error: "ws.json 无法解析" });
    }

    return {
      ws: {
        limit: body.limit,
        dropped: body.dropped,
        note: typeof body.note === "string" ? body.note : undefined,
        frames: body.frames as Array<{
          url: string;
          direction: "sent" | "received";
          size: number;
          payload: string;
          at: string;
        }>,
      },
    };
  });

  app.get("/api/runs/:runId/diagnose", async (req, reply) => {
    const { runId } = req.params as { runId: string };
    if (!isSafeRunId(runId)) return reply.notFound("run not found");
    const run = await store.getRun(runId);
    if (!run) return reply.notFound("run not found");
    if (run.status === "passed") {
      return { runId, status: run.status, failureKind: null, suggestions: [] as string[] };
    }
    const rawStepMsg = run.steps.find((s) => s.message)?.message;
    const rawAssertionMsg = run.assertions.find((a) => !a.passed)?.message;
    const stepMsg = rawStepMsg ? redactStringBody(rawStepMsg) : undefined;
    const assertionMsg = rawAssertionMsg ? redactStringBody(rawAssertionMsg) : undefined;
    const failureKind =
      run.metrics?.failureKind ??
      classifyFailure({ stepError: rawStepMsg, assertionMessage: rawAssertionMsg });
    const suggestions: string[] = [];
    if (failureKind === "LOCATOR_BREAKAGE") {
      suggestions.push("检查练习应用是否改版；优先为按钮添加 data-testid 并重新录制。");
      suggestions.push("可在 IR 步骤 target 上同时保留 testId 与 role+name 作为回退。");
    } else if (failureKind === "ENVIRONMENT") {
      suggestions.push("确认练习应用 4173 与 baseUrl 可达；查看 network.json 与 trace。");
      if (pilotBaseUrl() && run.testTitle.includes("试点")) {
        suggestions.push("试点：检查 TESTPILOT_PILOT_BASE_URL、本机网络与 .env 中的管理员凭据。");
      }
    } else if (failureKind === "PRODUCT_DEFECT") {
      suggestions.push("断言与产品行为不一致：确认是否为真实缺陷或断言过时。");
    } else {
      suggestions.push("下载 Trace 与 network.json；必要时重新录制步骤。");
    }
    let llmUsed = false;
    let llmTokensUsed = 0;
    const llmConfig = llmPlannerConfigFromEnv();
    if (llmConfig) {
      try {
        const enhanced = await suggestDiagnoseWithLlm(llmConfig, {
          testTitle: run.testTitle,
          failureKind,
          stepError: stepMsg,
          assertionMessage: assertionMsg,
          ruleSuggestions: suggestions,
        });
        suggestions.length = 0;
        suggestions.push(...enhanced.suggestions);
        llmUsed = true;
        llmTokensUsed = enhanced.tokensUsed;
      } catch {
        /* keep rule-only suggestions */
      }
    }
    return {
      runId,
      status: run.status,
      failureKind,
      stepError: stepMsg,
      assertionMessage: assertionMsg,
      suggestions,
      llmUsed,
      llmTokensUsed,
      plannerLlmAvailable: !!llmPlannerConfigFromEnv(),
    };
  });

  app.post("/api/plan", async (req, reply) => {
    const body = req.body as { goal: string; url?: string };
    if (!body.goal?.trim()) return reply.code(400).send({ error: "goal is required" });
    const project = store.project();
    const url = body.url ?? project.defaultBaseUrl;
    if (!isAllowedTargetUrl(url)) {
      return reply.code(400).send({
        error:
          "目标 URL 不在允许列表。仅允许本机地址、TESTPILOT_PILOT_BASE_URL 与 TESTPILOT_ALLOWED_TARGETS 中的地址。",
      });
    }
    const reachable = await checkTargetReachable(url);
    if (!reachable) {
      return reply.code(503).send({ error: "目标页面不可达，请先启动练习应用" });
    }
    let context;
    try {
      const browser = await chromium.launch({ headless: true });
      const page = await browser.newPage();
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 15_000 });
      context = await snapshotPageContext(page);
      await browser.close();
    } catch (err) {
      return reply.code(500).send({ error: err instanceof Error ? err.message : String(err) });
    }
    const ruleDraft = planDraft({ goal: body.goal.trim(), context });
    const { draft, llmTokensUsed, llmUsed } = await applyOptionalLlmDraft({
      goal: body.goal.trim(),
      context,
      ruleDraft,
    });
    return { draft, contextElementCount: context.elements.length, llmTokensUsed, llmUsed };
  });

  app.get("/api/runs/:runId/artifacts/*", async (req, reply) => {
    const { runId } = req.params as { runId: string };
    const wildcard = (req.params as { "*": string })["*"] ?? "";
    if (!isSafeRunId(runId)) return reply.notFound("run not found");
    const run = await store.getRun(runId);
    if (!run) return reply.notFound("run not found");
    const normalizedWildcard = wildcard.replace(/\\/g, "/");
    if (!isSafeArtifactRelativePath(normalizedWildcard)) return reply.notFound("artifact not found");

    const root = resolve(artifactsRoot);
    const rawRunDir = run.artifacts?.dir ?? join(root, "runs", runId);
    const runDir = resolve(isAbsolute(rawRunDir) ? rawRunDir : resolve(root, "..", rawRunDir));
    if (runDir === root || !isWithin(root, runDir)) return reply.notFound("artifact not found");

    const registered = run.artifacts?.artifacts?.find((a) => {
      const rel = artifactRelativeFromRunDir(runDir, a.path);
      if (rel === normalizedWildcard) return true;
      return !normalizedWildcard.includes("/") && basename(a.path) === normalizedWildcard;
    });
    let filePath: string | null = registered
      ? resolve(isAbsolute(registered.path) ? registered.path : join(runDir, registered.path))
      : null;
    if (filePath && !isWithin(runDir, filePath)) filePath = null;
    if (!filePath && normalizedWildcard === "network.json") filePath = resolveWithin(runDir, normalizedWildcard);
    if (!filePath || filePath === runDir) return reply.notFound("artifact not found");

    if (!existsSync(filePath)) {
      if (normalizedWildcard === "network.json") {
        await mkdir(runDir, { recursive: true });
        await writeFile(filePath, "[]\n", "utf8");
      } else {
        return reply.notFound("artifact not found");
      }
    }
    if (filePath.endsWith(".zip")) reply.type("application/zip");
    if (filePath.endsWith(".png")) reply.type("image/png");
    if (filePath.endsWith(".json")) reply.type("application/json");
    return reply.send(createReadStream(filePath));
  });

  app.post("/api/record", async (req, reply) => {
    if (recordLock) {
      return reply.code(409).send({ error: "已有录制进行中，请先关闭录制浏览器窗口后再试" });
    }
    const body = req.body as {
      url?: string;
      testId?: string;
      title?: string;
      intentSummary?: string;
      actors?: Array<{ id?: string; account?: string }>;
    };
    if (!body?.url?.trim()) {
      return reply.code(400).send({ error: "请提供录制起始 URL" });
    }
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(body.url.trim());
    } catch {
      return reply.code(400).send({ error: "URL 格式无效" });
    }
    if (!isAllowedTargetUrl(parsedUrl.toString())) {
      return reply.code(400).send({
        error:
          "录制 URL 不在允许列表。仅允许本机地址、TESTPILOT_PILOT_BASE_URL 与 TESTPILOT_ALLOWED_TARGETS 中的地址。",
      });
    }
    const testId = (body.testId?.trim() || `rec-${Date.now()}`).toLowerCase();
    if (!isSafeTestId(testId)) {
      return reply.code(400).send({ error: "testId 只能包含小写字母、数字和连字符（最长 128）" });
    }

    let actors: RecordedActor[] | undefined;
    if (body.actors?.length) {
      if (body.actors.length > 8) return reply.code(400).send({ error: "最多 8 个 actor" });
      const seen = new Set<string>();
      actors = [];
      for (const entry of body.actors) {
        const id = entry.id?.trim().toLowerCase() ?? "";
        if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(id)) {
          return reply.code(400).send({ error: "actor id 只能包含小写字母、数字和连字符（最长 32）" });
        }
        if (seen.has(id)) return reply.code(400).send({ error: `actor id 重复: ${id}` });
        seen.add(id);
        const account = entry.account === "alt" ? "alt" : "primary";
        actors.push({ id, account });
      }
      if (!seen.has("primary")) actors = [{ id: "primary", account: "primary" }, ...actors];
      if (actors.length < 2) actors = undefined;
    }

    const jobId = `rec_${Date.now()}`;
    const job: RecordJob = { id: jobId, status: "running", startedAt: new Date().toISOString() };
    recordJobs.set(jobId, job);
    recordLock = true;

    void (async () => {
      try {
        await assertPlaywrightReady();
        let recordedIr;
        let warnings: string[];
        if (actors) {
          const recordings: Array<{ actor: RecordedActor; events: Awaited<ReturnType<typeof recordSession>>["events"] }> = [];
          const collected: string[] = [];
          for (const actor of actors) {
            job.stage = `正在录制 ${actor.id}（关闭窗口后继续下一个账号）`;
            const session = await recordSession({
              url: parsedUrl.toString(),
              testId,
              onPage: async (page) => {
                registerRecordLivePage(jobId, page);
              },
            });
            recordings.push({ actor, events: session.events });
            collected.push(...session.warnings.map((warning) => `${actor.id}: ${warning}`));
          }
          const combined = combineActorRecordings(testId, parsedUrl.origin, recordings);
          recordedIr = combined.ir;
          warnings = [...combined.warnings, ...collected];
        } else {
          const session = await recordSession({
            url: parsedUrl.toString(),
            testId,
            onPage: async (page) => {
              registerRecordLivePage(jobId, page);
            },
          });
          recordedIr = session.ir;
          warnings = session.warnings;
        }
        job.stage = undefined;
        const ir = applyBaseUrlTarget(recordedIr, parsedUrl.toString());
        const validated = validateTestIR(ir);
        if (!validated.ok) {
          throw new Error(`录制 IR 校验失败: ${validated.issues.map((i) => i.message).join("; ")}`);
        }
        await saveDraftWithAutoApproval(stampTestMeta({
          id: testId,
          projectId: "default",
          title: body.title?.trim() || testId,
          ir: validated.value,
          approvalStatus: "draft",
          intentSummary:
            body.intentSummary?.trim() ||
            (body.title?.includes("工单")
              ? "提交工单流程；不要上传附件，附件功能暂不测试。"
              : undefined),
          sourceChannel: "record",
          plannerNotes: warnings.length ? warnings : undefined,
          updatedAt: new Date().toISOString(),
        }));
        job.status = "completed";
        job.testId = testId;
        job.completedAt = new Date().toISOString();
        job.error = warnings.length ? warnings.join("; ") : undefined;
      } catch (err) {
        job.status = "failed";
        job.error = err instanceof Error ? err.message : String(err);
        job.completedAt = new Date().toISOString();
      } finally {
        clearRecordLivePage(jobId);
        recordLock = false;
      }
    })();

    return { jobId, status: "running" };
  });

  app.post("/api/record/:jobId/locate", async (req, reply) => {
    const { jobId } = req.params as { jobId: string };
    if (!isSafeRunId(jobId)) return reply.notFound("job not found");

    const body = req.body as { instruction?: string };
    const instruction = body?.instruction?.trim() ?? "";
    if (!instruction) {
      return reply.code(400).send({ error: "请提供要定位的元素描述" });
    }
    if (instruction.length > 200) {
      return reply.code(400).send({ error: "描述不能超过 200 个字符" });
    }

    const vision = visionConfigFromEnv();
    if (!vision) {
      const detail = isVisionEnabledFlag() ? visionConfigError() : null;
      return reply.code(503).send({
        error: detail ?? "视觉定位未启用（TESTPILOT_VISION_ENABLED=1）",
      });
    }

    const job = recordJobs.get(jobId);
    if (!job || job.status !== "running") {
      return reply.notFound("job not found");
    }

    const page = getRecordLivePage(jobId);
    if (!page || page.isClosed()) {
      return reply.code(409).send({ error: "录制页面不可用，请确认录制窗口仍打开" });
    }

    const result = await getSuggestLocator()(page, instruction, vision);
    if (!result.ok) {
      return reply.code(422).send({ error: result.error });
    }

    return {
      locator: result.locator,
      candidate: result.candidate,
      confidence: result.confidence,
      reason: result.reason,
      model: vision.model,
    };
  });

  app.post("/api/record/:jobId/ask", async (req, reply) => {
    const { jobId } = req.params as { jobId: string };
    if (!isSafeRunId(jobId)) return reply.notFound("job not found");

    const body = req.body as { question?: string };
    const question = body?.question?.trim() ?? "";
    if (!question) {
      return reply.code(400).send({ error: "请提供要观察的问题" });
    }
    if (question.length > 200) {
      return reply.code(400).send({ error: "问题不能超过 200 个字符" });
    }

    const vision = visionConfigFromEnv();
    if (!vision) {
      const detail = isVisionEnabledFlag() ? visionConfigError() : null;
      return reply.code(503).send({
        error: detail ?? "视觉定位未启用（TESTPILOT_VISION_ENABLED=1）",
      });
    }

    const job = recordJobs.get(jobId);
    if (!job || job.status !== "running") {
      return reply.notFound("job not found");
    }

    const page = getRecordLivePage(jobId);
    if (!page || page.isClosed()) {
      return reply.code(409).send({ error: "录制页面不可用，请确认录制窗口仍打开" });
    }

    const result = await getAskAboutPage()(page, question, vision);
    if (!result.ok) {
      return reply.code(422).send({ error: result.error });
    }

    return {
      answer: result.answer,
      confidence: result.confidence,
      reason: result.reason,
      model: result.model,
      explorationOnly: true,
    };
  });

  app.get("/api/record/:jobId", async (req, reply) => {
    const { jobId } = req.params as { jobId: string };
    if (!isSafeRunId(jobId)) return reply.notFound("job not found");
    const job = recordJobs.get(jobId);
    if (!job) return reply.notFound("job not found");
    return job;
  });
}
