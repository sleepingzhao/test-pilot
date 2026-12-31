import type { AutopilotIssue, AutopilotJob } from "@testpilot/detect";
import { redactStringBody } from "@testpilot/evidence";
import { computeIRHash } from "@testpilot/test-ir";
import { chatCompletionsJson, llmPlannerConfigFromEnv } from "./llm-planner.js";
import type { Memory } from "./autopilot-memory.js";
import { digest, hasSensitiveValue } from "./autopilot-scope.js";
import { redactRealCredentialHints } from "./real-login.js";
import type { StoredRun, StoredTest } from "./store.js";

const hints: Record<string, string> = {
  LOCATOR_BREAKAGE: "在失败步骤核对控件是否移动、改名或变为不可见，保留原断言重新验证。",
  PRODUCT_DEFECT: "对照上一次通过的实际值和本次断言结果，检查业务行为的变化。",
  ENVIRONMENT: "检查目标服务、登录状态和只读拦截记录，确认环境可用后重跑。",
  ASSERTION_ORACLE: "核对草稿预期和业务要求，确认前保留为草稿。",
  TEST_DATA: "检查夹具数据、前置记录与清理步骤。",
  CONNECTION: "先检查测试站网络、代理与证书，再从当前机器打开入口，连接恢复后重试。",
  LOGIN: "核对登录适配器、账号配置和登录后就绪标记，再单独验证登录。",
  NAVIGATION: "检查导航入口是否仍唯一可见，并确认目标页面已加载。",
  UNKNOWN: "检查首个失败的步骤和断言，再对照上一次通过的证据。",
};

const system = '你是测试诊断助手。只按给出的失败阶段、操作类型、断言类型和错误分类，给出一条具体且可核实的排查建议。不要推断未给出的事实，不判定通过，不建议删改断言。严格返回 JSON 对象 {"items":[{"index":0,"advice":"中文建议"}]}，每项不超过 150 字。';

function describe(run: StoredRun, test: StoredTest) {
  const raw = run.metrics.failureKind ?? "";
  const kind = Object.hasOwn(hints, raw) ? raw : "UNKNOWN";
  const step = run.steps.find(s => s.status === "failed");
  const assertion = run.assertions.findIndex(a => !a.passed);
  const cleanup = run.cleanup?.steps.find(s => s.status === "failed");
  const failedStep = test.ir.steps.find(s => s.id === step?.stepId);
  const failedCleanup = test.ir.teardownSteps?.find(s => s.id === cleanup?.stepId);
  const check = test.ir.assertions[assertion];
  // Only enums and numbers leave the process. No titles, selectors, URLs, literal values or logs.
  const summary = {
    kind, action: failedStep?.action, method: failedStep?.method, assertion: check?.type, search: check?.searchResults, list: check?.listRecords,
    blocked: !!run.readOnlyBlockedRequests, cleanupFailed: run.cleanup?.status === "failed",
    mutationAllowed: test.ir.policy?.allowMutation === true,
    cleanupAction: failedCleanup?.action, cleanupMethod: failedCleanup?.method,
    phase: run.trial ? "trial" : "regression",
  };
  return {
    summary,
    signature: digest([run.testId, computeIRHash(test.ir), run.comparisonKey ?? run.trialEnvironmentKey, step?.stepId, cleanup?.stepId,
      run.assertions.filter(a => !a.passed).map(a => [a.assertionId, a.errorKind]), summary]),
  };
}

function safeAdvice(raw: unknown, secret: string): string | undefined {
  if (typeof raw !== "string" || !raw.trim() || raw.length > 200 || raw.includes(secret) || hasSensitiveValue(raw) ||
      /https?:|[\r\n<>]|(?:password|api[_-]?key|bearer|token)\b/i.test(raw)) return;
  const value = redactRealCredentialHints(redactStringBody(raw.trim()));
  if (value === raw.trim()) return value;
}

export type DiscoveryFailure = { issue: AutopilotIssue; category: "CONNECTION" | "LOGIN" | "NAVIGATION" };

function describeDiscovery({ category, issue }: DiscoveryFailure) {
  const summary = { kind: category, phase: "discovery" };
  return { signature: digest([summary, issue.route]), summary };
}

/** At most one bounded analysis batch per job. This function cannot edit tests or verdicts. */
export async function analyzeFailures(
  job: AutopilotJob,
  memory: Memory,
  failures: Array<DiscoveryFailure | { issue: AutopilotIssue; run: StoredRun; test: StoredTest }>,
) {
  const config = job.analysis.state === "off" ? null : llmPlannerConfigFromEnv();
  const fresh = new Map<string, { issues: AutopilotIssue[]; summary: ReturnType<typeof describe | typeof describeDiscovery>["summary"] }>();
  for (const failure of failures) {
    const { issue } = failure;
    const { signature, summary } = "category" in failure
      ? describeDiscovery(failure) : describe(failure.run, failure.test);
    issue.source = "rules";
    issue.advice = "cleanupFailed" in summary && summary.cleanupFailed
      ? "清理步骤失败，可能残留测试数据。请按本次运行编号核对记录、清理接口和账号权限。"
      : hints[summary.kind];
    if (!config) continue;
    const key = digest([config.provider, config.model, config.baseUrl, signature]);
    const cached = memory.advice[key];
    if (cached) {
      issue.advice = cached;
      issue.source = "memory";
      job.analysis.reused++;
      continue;
    }
    const group = fresh.get(key) ?? { issues: [], summary };
    group.issues.push(issue);
    fresh.set(key, group);
  }
  if (!config || !fresh.size) return;
  const entries = [...fresh].slice(0, 12);
  try {
    const user = JSON.stringify(entries.map(([, { summary }], index) => ({ index, ...summary })));
    const { parsed, tokensUsed } = await chatCompletionsJson<{ items?: unknown }>(config, {
      system, user, maxOutputTokens: 1600, timeoutMs: Math.min(20_000, config.timeoutMs),
    });
    job.analysis.tokens = tokensUsed;
    if (!Array.isArray(parsed?.items)) throw new Error();
    const used = new Set<number>();
    for (const item of parsed.items.slice(0, entries.length)) {
      if (!item || !Number.isInteger(item.index) || used.has(item.index)) continue;
      const entry = entries[item.index];
      if (!entry) continue;
      const advice = safeAdvice(item.advice, config.apiKey);
      if (!advice) continue;
      used.add(item.index);
      const [key, group] = entry;
      memory.advice[key] = advice;
      group.issues.forEach(issue => { issue.source = "llm"; issue.advice = advice; });
      job.analysis.analyzed++;
    }
    memory.advice = Object.fromEntries(Object.entries(memory.advice).slice(-100));
    job.analysis.state = used.size ? "used" : "fallback";
  } catch {
    job.analysis.state = "fallback";
  }
}
