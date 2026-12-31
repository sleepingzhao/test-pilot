import type { DetectionReport } from "@testpilot/detect";
import type { TestIR, TestStep } from "@testpilot/test-ir";
import { controlKey, controlTargets, pageKey, switchId, viewPath, viewSwitches, type Observation } from "./autopilot-discovery.js";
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
  const switches = viewSwitches(t.ir.steps);
  if (!tab) return !switches.length;
  return pageKey({ path, tab: switches.pop(), via: switches }) === pageKey(observation.destination);
}

function navigation(observation: Observation): TestStep[] {
  const { path, tab, expand } = observation.destination;
  const steps: TestStep[] = [{ id: "open", action: "navigate", path }];
  if (expand) steps.push({ id: "expand-navigation", action: "click", target: expand });
  if (tab) {
    [...(observation.destination.via ?? []), tab].forEach((target, i) => {
      steps.push({ id: switchId(i), action: "click", target });
    });
  }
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
  const network = scope.network === "application" ? { guardNavigation: true as const } : { readOnlyNetwork: true as const };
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
    const label = destination.tab
      ? " · " + [...(destination.via ?? []), destination.tab].map(t => t.name ?? t.testId).join(" / ") : "";
    const steps = navigation(observation);
    const checks = new Set(view.flatMap(t => t.ir.assertions.map(a => a.target && controlKey(a.target))));
    for (const candidate of generated) {
      // The reviewed definition always wins, even if a later snapshot suggests a different locator.
      if (existing.has(candidate.testId) && (scope.mode !== "refresh" ||
          view.some(t => t.id === candidate.testId && t.approvalStatus === "approved"))) continue;
      const visible = candidate.ir.assertions.find(a => a.id === "visible");
      if (candidate.kind === "load" && !surface.recordList && visible && view.some(t =>
        t.approvalStatus === "approved" &&
        t.ir.steps.every(s => s.action === "navigate" || s.action === "wait" ||
          (s.action === "click" && steps.some(step => step.id === s.id && step.action === "click"))) &&
        t.ir.assertions.some(a => a.type === "ui" && (
          (visible.target?.testId && a.target?.testId === visible.target.testId) ||
          (visible.target?.name && (a.target?.name === visible.target.name || a.contains === visible.target.name))
        )))) continue;
      candidate.ir.steps = [...steps, ...candidate.ir.steps.slice(1)];
      if (scope.network === "application") {
        const { readOnlyNetwork: _guard, ...policy } = candidate.ir.policy ?? {};
        candidate.ir.policy = { ...policy, ...network };
        candidate.notes.push("在允许正常应用请求的测试环境中验证，保留导航与点击限制。");
      }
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
    const groups = added?.length ? [{ targets: added, menu: false }] : [];
    if (destination.expand && !destination.tab) {
      const entries = observation.links.flatMap(link => link.tab ? [link.tab] : []);
      const unique = entries.filter(entry => entries.filter(item => controlKey(item) === controlKey(entry)).length === 1);
      const menuId = "ro-" + key.slice(0, 16) + "-navigation";
      const prior = view.find(t => t.id === menuId);
      if (unique.length >= 2 && (!prior || (scope.mode === "refresh" && prior.approvalStatus === "draft"))) {
        groups.push({ targets: unique.slice(0, 3), menu: true });
      }
    }
    if (scope.mode === "refresh") {
      // A draft from an earlier change is no longer "new". Rebuild its exact checks
      // from live controls before allowing the normal hash and edit gates to run.
      for (const draft of view) {
        if (draft.approvalStatus !== "draft" || draft.learnedScope !== scope.key || !draft.id.endsWith("-controls")) continue;
        const prior = new Set(draft.ir.assertions.flatMap(a => a.target ? [controlKey(a.target)] : []));
        const present = targets.filter(target => prior.has(controlKey(target)));
        if (present.length && draft.id === "ro-" + digest([key, present]).slice(0, 16) + "-controls") {
          groups.push({ targets: present, menu: false });
        }
      }
    }
    for (const { targets: group, menu } of groups) {
      const testId = menu ? "ro-" + key.slice(0, 16) + "-navigation" : "ro-" + digest([key, group]).slice(0, 16) + "-controls";
      const ir: TestIR = {
        id: testId, version: 1, platform: "web",
        ...(scope.target === "custom" ? { baseUrl: scope.url.href } :
          { baseUrlRef: scope.target === "real" ? "real-env" : scope.target === "pilot" ? "pilot-admin" : "staging-console" }),
        ...(loginSteps ? { actors: [{ id: "primary", loginSteps }] } : {}),
        steps,
        assertions: group.map((target, i) => ({
          id: "control-" + i, type: "ui", target, oracle: "human-approved",
        })),
        policy: { ...network, screenshots: "never", cleanup: "none" },
      };
      out.push({ testId, route: surface.route, title: "自主测试·" + surface.route + label + (menu ? " 导航入口" : " 新控件"),
        kind: "load", notes: [menu ? "展开导航并核对多个可用入口，各模块内容由独立用例验证。" :
          "只核对新增控件的可见性，未验证点击后的业务行为。"], ir });
    }

    if (!generated.length && !view.length && !groups.length) {
      observation.shape.unverified = true;
    }
  }
  return out;
}
