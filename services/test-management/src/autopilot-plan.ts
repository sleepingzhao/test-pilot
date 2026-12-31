import type { DetectionReport } from "@testpilot/detect";
import type { TestIR, TestStep } from "@testpilot/test-ir";
import { controlKey, controlTargets, pageKey, viewPath, type Observation } from "./autopilot-discovery.js";
import { digest, type Scope } from "./autopilot-scope.js";
import { planReadOnlyCases, type ReadOnlyCandidate } from "./read-only-suite.js";
import type { StoredTest } from "./store.js";

function sameView(t: StoredTest, observation: Observation, scope: Scope): boolean {
  const { path, tab } = observation.destination;
  const nav = t.ir.steps.filter(s => s.action === "navigate").at(-1);
  if (!nav) return false;
  try {
    const url = new URL(nav.path ?? "/", t.ir.baseUrl || scope.url);
    if (url.search || viewPath(url) !== path) return false;
  } catch { return false; }
  const switchStep = t.ir.steps.find(s => s.action === "click" && s.id === "switch-view");
  if (!tab) return !switchStep;
  return !!switchStep && pageKey({ path, tab: switchStep.target }) === pageKey(observation.destination);
}

function navigation(observation: Observation): TestStep[] {
  const { path, tab } = observation.destination;
  const steps: TestStep[] = [{ id: "open", action: "navigate", path }];
  if (tab) steps.push({ id: "switch-view", action: "click", target: tab });
  return steps;
}

/** Distinct scope + navigation + scenario ids, independent of scan time and transient data. */
export function planGaps(
  scope: Scope,
  pages: Observation[],
  tests: StoredTest[],
  loginSteps: TestStep[] | undefined,
): ReadOnlyCandidate[] {
  const out: ReadOnlyCandidate[] = [];
  for (const observation of pages) {
    const { surface, destination, previous } = observation;
    const profile: DetectionReport = {
      version: 1,
      target: { url: scope.url.href, mode: "passive" },
      surfaces: [surface], capabilities: [], signals: [], questions: [],
    };
    const view = tests.filter(t => sameView(t, observation, scope));
    const existing = new Set(view.map(t => t.id));
    const key = digest([scope.key, pageKey(destination)]);
    const generated = planReadOnlyCases({
      detectionId: key, profile, targetMode: scope.target, tests: view,
      autonomous: { scopeKey: key, loginSteps },
    });
    const label = destination.tab ? " · " + (destination.tab.name ?? destination.tab.testId) : "";
    const steps = navigation(observation);
    const checks = new Set(view.flatMap(t => t.ir.assertions.map(a => a.target && controlKey(a.target))));
    for (const candidate of generated) {
      // The reviewed definition always wins, even if a later snapshot suggests a different locator.
      if (existing.has(candidate.testId) && (scope.mode !== "refresh" ||
          view.some(t => t.id === candidate.testId && t.approvalStatus === "approved"))) continue;
      const visible = candidate.ir.assertions.find(a => a.id === "visible");
      if (candidate.kind === "load" && !surface.recordList && visible && view.some(t =>
        t.approvalStatus === "approved" &&
        t.ir.steps.every(s => s.action === "navigate" || s.action === "wait" || s.id === "switch-view") &&
        t.ir.assertions.some(a => a.type === "ui" && (
          (visible.target?.testId && a.target?.testId === visible.target.testId) ||
          (visible.target?.name && (a.target?.name === visible.target.name || a.contains === visible.target.name))
        )))) continue;
      candidate.ir.steps = [...steps, ...candidate.ir.steps.slice(1)];
      candidate.title += label;
      candidate.ir.assertions.forEach(a => { if (a.target) checks.add(controlKey(a.target)); });
      out.push(candidate);
    }

    // A changed page may expose new controls even when its routing and list checks already exist.
    const targets = controlTargets(surface);
    const added = previous && targets.filter(target => {
      const key = controlKey(target);
      return !previous.controls.includes(key) && !previous.missing?.includes(key) && !checks.has(key);
    });
    const groups = added?.length ? [added] : [];
    if (scope.mode === "refresh") {
      // A draft from an earlier change is no longer "new". Rebuild its exact checks
      // from live controls before allowing the normal hash and edit gates to run.
      for (const draft of view) {
        if (draft.approvalStatus !== "draft" || draft.learnedScope !== scope.key || !draft.id.endsWith("-controls")) continue;
        const prior = new Set(draft.ir.assertions.flatMap(a => a.target ? [controlKey(a.target)] : []));
        const present = targets.filter(target => prior.has(controlKey(target)));
        if (present.length && draft.id === "ro-" + digest([key, present]).slice(0, 16) + "-controls") groups.push(present);
      }
    }
    for (const group of groups) {
      const testId = "ro-" + digest([key, group]).slice(0, 16) + "-controls";
      const ir: TestIR = {
        id: testId, version: 1, platform: "web",
        ...(scope.target === "custom" ? { baseUrl: scope.url.href } :
          { baseUrlRef: scope.target === "real" ? "real-env" : scope.target === "pilot" ? "pilot-admin" : "staging-console" }),
        ...(loginSteps ? { actors: [{ id: "primary", loginSteps }] } : {}),
        steps,
        assertions: group.map((target, i) => ({
          id: "control-" + i, type: "ui", target, oracle: "human-approved",
        })),
        policy: { readOnlyNetwork: true, screenshots: "never", cleanup: "none" },
      };
      out.push({ testId, route: surface.route, title: "自主测试·" + surface.route + label + " 新控件",
        kind: "load", notes: ["只核对新增控件的可见性，未验证点击后的业务行为。"], ir });
    }

    if (!generated.length && !view.length && !added?.length) {
      observation.shape.unverified = true;
    }
  }
  return out;
}
