import { createHash } from "node:crypto";
import type { AutopilotIssue, AutopilotMode, AutopilotRequest, AutopilotTarget } from "@testpilot/detect";
import { computeIRHash, validateTestIR, type TestIR } from "@testpilot/test-ir";
import { redactStringBody } from "@testpilot/evidence";
import { isAllowedTargetUrl, isSafeTestId } from "./security.js";
import { realLoginConfig, redactRealCredentialHints } from "./real-login.js";
import { readOnlyGuardEnabled } from "./read-only-run.js";
import { buildRunEnvironment, missingEnvRefs, pilotBaseUrl, pilotSecretsConfigured, realBaseUrl, resolveIrBaseUrl, uniqueTargetBaseUrls } from "./run-env.js";
import { resolveRequirementTargetUrl } from "./requirement-target.js";
import type { Project, StoredTest } from "./store.js";

export type Scope = {
  key: string;
  target: AutopilotTarget;
  mode: AutopilotMode;
  url: URL;
  llm: boolean;
  network: "guarded" | "application";
  project: Project;
};

export function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/** Pin discovery, drafts and advice to one deployment and account. Never store credentials. */
export function resolveScope(input: AutopilotRequest, project: Project): Scope {
  if (!input || !["demo", "real", "pilot", "custom"].includes(input.target) ||
      (input.mode !== undefined && !["auto", "replay", "refresh"].includes(input.mode)) ||
      (input.llm !== undefined && typeof input.llm !== "boolean") ||
      (input.customUrl !== undefined && typeof input.customUrl !== "string")) {
    throw new Error("请指定有效的目标环境和运行模式");
  }
  const target = input.target;
  const resolved = resolveRequirementTargetUrl({
    target, customUrl: input.customUrl, demoUrl: project.defaultBaseUrl,
    pilotUrl: pilotBaseUrl(), realUrl: realBaseUrl(),
  });
  if (!resolved.ok) throw new Error(resolved.error);
  if (!isAllowedTargetUrl(resolved.url)) throw new Error("目标不在允许列表，请检查 TESTPILOT_ALLOWED_TARGETS");
  const url = new URL(resolved.url);
  if (url.hash || url.search || !safePath(url.pathname)) {
    throw new Error("请填写不含参数、片段和敏感信息的系统入口地址");
  }
  if (target === "custom" && [pilotBaseUrl(), realBaseUrl(), project.defaultBaseUrl].some(configured => {
    try { return new URL(configured).origin === url.origin; } catch { return false; }
  })) throw new Error("该地址已绑定环境，请直接选择对应环境");
  const real = target === "real" ? realLoginConfig() : null;
  if (target === "real" && !real) throw new Error("真实环境登录配置不完整，请检查 .env");
  if (target === "pilot" && !pilotSecretsConfigured()) throw new Error("试点登录配置不完整，请检查 .env");
  // A browser request cannot enable application traffic. It is a per-deployment
  // choice for the configured real test tenant; the explicit read-only guard wins.
  const network = target === "real" && !readOnlyGuardEnabled() &&
    process.env.TESTPILOT_AUTOPILOT_NETWORK === "application" ? "application" : "guarded";
  const key = digest([
    project.id, target, url.href, real?.enterpriseId, real?.userId,
    target === "pilot" ? process.env.TESTPILOT_ENV_ADMIN_PHONE : undefined,
    target === "real" ? process.env.TESTPILOT_REAL_LOGIN_PROFILE_JSON : undefined,
    ...(network === "application" ? [network] : []),
  ]);
  return { key, url, project, target, network, mode: input.mode ?? "auto", llm: input.llm !== false };
}

export function safePath(path: string): boolean {
  if (!/^\/(?!\/)/.test(path) || path.length > 240 || /[?#\\]/.test(path)) return false;
  try {
    const decoded = decodeURIComponent(path);
    return !/[?#\\@\u0000-\u001f]/.test(decoded) && !decoded.includes("//") && !hasSensitiveValue(decoded) &&
      !/(?:^|\/)(?:token|session|credentials?|bearer|refresh[-_]?token)(?:\/|$)|%[\da-f]{2}/i.test(decoded) &&
      !/(?:^|\/)(?:\.{1,2}|[\da-f]{24,}|[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})(?:\/|$)/i.test(decoded) &&
      redactRealCredentialHints(decoded) === decoded && redactStringBody(decoded) === decoded;
  } catch { return false; }
}

export function hasSensitiveValue(value: string): boolean {
  if (/(?:api[-_ ]?key|password|access[-_ ]?token|secret|bearer[ =]|token[=:]|\bsk-[a-z0-9_-]{12,})/i.test(value)) return true;
  return ["TESTPILOT_ENV_ADMIN_PHONE", "TESTPILOT_ENV_ADMIN_PASSWORD", "TESTPILOT_LLM_API_KEY",
    "TESTPILOT_API_TOKEN", "TESTPILOT_APPROVAL_TOKEN"].some(key => {
    const secret = process.env[key]?.trim();
    return secret && secret.length >= 3 && value.includes(secret);
  });
}

export function inScope(scope: Scope, url: URL): boolean {
  if (url.origin !== scope.url.origin || !isAllowedTargetUrl(url.href)) return false;
  if (scope.target !== "custom") return true;
  const prefix = scope.url.pathname.replace(/\/+$/, "");
  return url.pathname === prefix || url.pathname.startsWith(prefix + "/");
}

function outsideReason(scope: Scope, ir: TestIR, env: ReturnType<typeof buildRunEnvironment>): string | undefined {
  const base = resolveIrBaseUrl(ir, env);
  const targets = uniqueTargetBaseUrls([{ ir }], env);
  if (targets.some(raw => !isAllowedTargetUrl(raw) || new URL(raw).origin !== scope.url.origin)) return "涉及其他环境";
  const steps = [...ir.steps, ...(ir.teardownSteps ?? []), ...(ir.actors ?? []).flatMap(a => a.loginSteps ?? [])];
  for (const step of steps) {
    if (step.action !== "navigate" && step.action !== "request") continue;
    const actor = ir.actors?.find(a => a.id === (step.actor ?? "primary"));
    const actorBase = actor?.baseUrl || (actor?.baseUrlRef && env.baseUrlRefs?.[actor.baseUrlRef]) || base;
    if (!inScope(scope, new URL(step.path ?? "/", actorBase))) return "步骤超出本次范围";
  }
}

export type Selection = { approved: StoredTest[]; drafts: StoredTest[]; blocked: AutopilotIssue[] };

/** Manual reruns of learned IR must not silently switch tenant after a configuration change. */
export function matchesLearnedScope(test: StoredTest, project: Project): boolean {
  if (!test.learnedScope) return true;
  const { ir } = test;
  const target = ir.baseUrl ? "custom" : ir.baseUrlRef === "staging-console" ? "demo" :
    ir.baseUrlRef === "real-env" ? "real" : ir.baseUrlRef === "pilot-admin" ? "pilot" : undefined;
  if (!target) return false;
  try {
    const scope = resolveScope({ target, customUrl: ir.baseUrl }, project);
    return scope.key === test.learnedScope && !outsideReason(scope, ir, buildRunEnvironment(project.defaultBaseUrl));
  } catch { return false; }
}

/** Select by the resolved execution target. Never fall back to running the whole workspace. */
export function selectTests(scope: Scope, tests: StoredTest[], configHash: string): Selection {
  const result: Selection = { approved: [], drafts: [], blocked: [] };
  const env = buildRunEnvironment(scope.project.defaultBaseUrl);
  for (const t of tests) {
    if (t.projectId !== scope.project.id || (t.learnedScope && t.learnedScope !== scope.key)) continue;
    let reason: string | undefined;
    try {
      const base = new URL(resolveIrBaseUrl(t.ir, env));
      if (base.origin !== scope.url.origin) continue;
      const first = t.ir.steps.find(step => step.action === "navigate" || step.action === "request");
      if (scope.target === "custom" && !inScope(scope, new URL(first?.path ?? "/", base))) continue;
      if (t.approvalStatus === "draft") {
        if (t.sourceChannel === "suite") result.drafts.push(t);
        continue;
      }
      const hash = computeIRHash(t.ir);
      if (t.approvalStatus !== "approved") reason = "无法确认审批状态";
      else if (!isSafeTestId(t.id) || t.id !== t.ir.id || !validateTestIR(t.ir).ok) reason = "用例格式需要检查";
      else if (!t.irHash || t.irHash !== hash || (t.approvedIr && computeIRHash(t.approvedIr) !== hash)) reason = "用例版本需要重新审批";
      else if (t.assertionConfigHash && t.assertionConfigHash !== configHash) reason = "断言配置已变更，请重新审批";
      else if (missingEnvRefs(t.ir).length) reason = "缺少用例环境配置";
      else if (scope.target === "real" && t.ir.actors?.some(actor => actor.account === "alt") && !realLoginConfig("alt")) {
        reason = "缺少第二账号配置";
      }
      else reason = outsideReason(scope, t.ir, env);
    } catch {
      if (t.ir.baseUrlRef && !env.baseUrlRefs?.[t.ir.baseUrlRef]) continue;
      reason = "无法确认执行目标";
    }
    if (reason) result.blocked.push({ type: "blocked", testId: t.id, reason });
    else result.approved.push(t);
  }
  return result;
}
