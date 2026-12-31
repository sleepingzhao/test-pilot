import { setTimeout as delay } from "node:timers/promises";
import type { Browser, Page } from "playwright";
import { observeRecordList, snapshotPageContext } from "@testpilot/context-web";
import { readNavigation, type AutopilotJob, type SurfaceSnapshot } from "@testpilot/detect";
import { redactStringBody } from "@testpilot/evidence";
import { assertReadOnlyClick, installNavigationGuard, installReadOnlyNetworkGuard, isUnsafeNavigation, type RunOptions } from "@testpilot/runner-web";
import type { Locator } from "@testpilot/test-ir";
import { loginPilotPage } from "./pilot-intake-snapshot.js";
import { loginRealPage, redactRealCredentialHints } from "./real-login.js";
import { digest, hasSensitiveValue, inScope, safePath, type Scope } from "./autopilot-scope.js";
import type { LearnedPage, Memory, PageRef } from "./autopilot-memory.js";
import type { StoredTest } from "./store.js";

type Destination = PageRef & { tab?: Locator; expand?: Locator };
export type Observation = {
  destination: Destination;
  surface: SurfaceSnapshot;
  previous?: LearnedPage;
  shape: LearnedPage;
  links: Destination[];
};

const MAX_VISITS = 10;
const MAX_PAGES = 120;

export function safeLabel(value?: string): boolean {
  return !value || (value.length <= 100 && redactStringBody(value) === value &&
    redactRealCredentialHints(value) === value && !hasSensitiveValue(value) && !/[\r\n]|\{\{/.test(value));
}

export function viewPath(url: URL): string {
  return url.pathname + url.hash;
}

function allowedDestination(scope: Scope, url: URL) {
  const paths = [url.pathname];
  if (url.hash) paths.push(url.hash.replace(/^#!/, "").replace(/^#/, ""));
  return inScope(scope, url) && !url.search && paths.every(path => safePath(path) &&
    !isUnsafeNavigation(decodeURIComponent(path)) && !/\/(login|sign-in|signin|oauth|auth|api)(\/|$)/i.test(path));
}

export function pageKey({ path, tab, tabKey }: Destination): string {
  return tabKey ?? digest([path, tab?.testId, tab?.role, tab?.name]);
}

function reference(dest: Destination): PageRef {
  return dest.tab || dest.tabKey ? { path: dest.path, tabKey: pageKey(dest) } : { path: dest.path };
}

function safeTab(tab: Locator): boolean {
  return [tab.testId, tab.name].every(safeLabel) && !isUnsafeNavigation(tab.name ?? "") && !isUnsafeNavigation(tab.testId ?? "");
}

export function controlKey(target: Locator): string {
  return digest(target.testId || [target.role, target.name]);
}

/** Unique, stable identifiers or accessible button names. Never act on these controls. */
export function controlTargets(surface: SurfaceSnapshot): Locator[] {
  const candidates = new Map<string, Locator | null>();
  for (const el of surface.elements) {
    if (el.inNav || !["button", "textbox", "searchbox", "combobox", "checkbox", "tab", "heading", "input", "radiogroup"].includes(el.role ?? "")) continue;
    const target = el.testId && /^[\w.-]{1,64}$/.test(el.testId) && !/\d{4}/.test(el.testId) ? { testId: el.testId } :
      (el.role === "button" || el.role === "radiogroup") && el.name && /^[\p{L} ]{2,30}$/u.test(el.name) ? { role: el.role, name: el.name } : null;
    if (!target) continue;
    const key = controlKey(target);
    candidates.set(key, candidates.has(key) ? null : target);
  }
  return [...candidates.keys()].sort().flatMap(key => candidates.get(key) ?? []).slice(0, 40);
}

/** Ignore records, counters and row order. New controls, list scopes and navigation matter. */
export function pageShape(surface: SurfaceSnapshot, links: Destination[]): LearnedPage {
  const controls = controlTargets(surface).map(controlKey);
  const parts = surface.elements
    .filter(el => !el.inNav && !["row", "cell", "listitem", "option", "link", "img", "status", "progressbar", "bar", "presentation"].includes(el.role ?? ""))
    .map(el => JSON.stringify([el.role, el.inputType, el.placeholder, el.role === "heading" ? el.name : undefined]));
  const navigation = [...new Set(links.map(pageKey))].sort();
  const fingerprint = digest([
    [...new Set(parts)].sort(), controls, surface.recordList?.role, surface.recordList?.testId,
    navigation,
  ]);
  return { path: surface.route, fingerprint, controls, navigation: navigation.slice(0, MAX_PAGES) };
}

async function sample(page: Page, scope: Scope, destination: Destination): Promise<Omit<Observation, "previous"> | undefined> {
  const url = new URL(page.url());
  // A switch may append internal state to the address. Reproduce the safe click,
  // never the query. Entered URLs, links and redirects still have to be clean.
  const route = new URL(url);
  if (destination.tab && route.search) {
    for (const [name, value] of route.searchParams) {
      if (/token|secret|pass(word)?|ticket|session|auth|credential/i.test(name) ||
          !safeLabel(name) || !safeLabel(value) || isUnsafeNavigation(name) || isUnsafeNavigation(value)) return;
    }
    route.search = "";
  }
  if (!allowedDestination(scope, route)) return;
  const [snapshot, recordList, navigation] = await Promise.all([
    snapshotPageContext(page, undefined, { includeRepeatedText: false, skipRecordControls: true }),
    observeRecordList(page), readNavigation(page),
  ]);
  if (page.url() !== url.href || snapshot.elements.some(e => e.inputType === "password")) return;
  const elements = snapshot.elements.filter(e => [e.testId, e.name, e.placeholder, e.ariaLabel].every(safeLabel));
  // Only a unique, ordinary in-scope link can become a detail-click step.
  const details = elements.filter(e => e.role === "link" && !e.inNav);
  if (details.length) {
    const anchors = await page.locator("a[href]").evaluateAll(links => links.slice(0, 300).map(node => {
      const el = node as unknown as {
        getAttribute(name: string): string | null;
        hasAttribute(name: string): boolean;
        innerText?: string;
        target?: string;
      };
      return {
        name: (el.getAttribute("aria-label") || el.innerText || "").trim(),
        href: el.hasAttribute("download") || el.target === "_blank" ? "" : el.getAttribute("href"),
      };
    }));
    for (const el of details) {
      const matches = anchors.filter(a => a.name === el.name);
      const href = matches.length === 1 ? matches[0]?.href : undefined;
      try {
        el.inNav = !el.name || isUnsafeNavigation(el.name) || !href || !allowedDestination(scope, new URL(href, url));
      } catch { el.inNav = true; }
    }
  }
  const surface: SurfaceSnapshot = {
    route: viewPath(url),
    elements,
    ...(recordList && safeLabel(recordList.testId) ? { recordList } : {}),
  };
  const links: Destination[] = [];
  // Micro-frontends can mount their UI in a shadow root and keep an invisible
  // bootstrap iframe. Only follow frames the user actually sees.
  const frames = await Promise.all(page.mainFrame().childFrames().map(async frame => {
    const node = await frame.frameElement().catch(() => undefined);
    if (!node) return;
    try { if (await node.isVisible()) return frame.url(); }
    finally { await node.dispose(); }
  }));
  for (const raw of new Set([...navigation.urls, ...frames])) {
    if (!raw) continue;
    try {
      const link = new URL(raw);
      if (viewPath(link) !== surface.route && allowedDestination(scope, link)) {
        links.push({ path: viewPath(link) });
      }
    } catch { /* ignore non-HTTP frames */ }
  }
  if (!destination.tab) {
    for (const tab of navigation.tabs) {
      if (safeTab(tab)) {
        links.push({ path: surface.route, tab, expand: destination.expand });
      }
    }
  }
  return { destination, surface, links, shape: pageShape(surface, links) };
}

/** Only plain page loads and learned tab switches represent a clean baseline. */
function observedDestination(test: StoredTest, scope: Scope): Destination | undefined {
  const [open, ...rest] = test.ir.steps;
  if (open?.action !== "navigate" || open.frame || (open.actor && open.actor !== "primary")) return;
  if (test.ir.actors?.some(a => a.id !== "primary" || a.account === "alt")) return;
  const learned = test.learnedScope === scope.key;
  const expand = learned && rest[0]?.id === "expand-navigation" && rest[0]?.action === "click" ? rest.shift()?.target : undefined;
  const tab = learned && rest[0]?.id === "switch-view" && rest[0]?.action === "click" ? rest.shift()?.target : undefined;
  if (rest.some(s => s.action !== "wait")) return;
  const url = new URL(open.path ?? "/", test.ir.baseUrl ?? scope.url);
  if (!allowedDestination(scope, url)) return;
  return { path: viewPath(url), tab, expand };
}

async function openExplorer(scope: Scope, browser: Browser, stats: { blockedRequests: number }) {
  const context = await browser.newContext({ serviceWorkers: "block" });
  try {
    const page = await context.newPage();
    if (scope.target === "real") await loginRealPage(page, scope.url.href);
    if (scope.target === "pilot") await loginPilotPage(page, scope.url.href);
    const root = scope.target === "custom" ? scope.url : new URL(scope.url.origin);
    if (scope.network === "application") await installNavigationGuard(context, root, () => { stats.blockedRequests++; });
    else await installReadOnlyNetworkGuard(context, page, stats, root);
    return page;
  } catch (err) {
    await context.close().catch(() => undefined);
    throw err;
  }
}

async function settle(page: Page) {
  await page.waitForFunction("document.body && document.body.innerText.trim().length > 0", undefined, { timeout: 4_000 });
  await page.waitForLoadState("networkidle", { timeout: 1_500 }).catch(() => undefined);
}

const EXPAND = /^(?:展开(?:侧栏|侧边栏|导航栏|菜单)|expand (?:sidebar|navigation|menu))$/i;

async function collapsedNavigation(page: Page) {
  const button = page.getByRole("button", { name: EXPAND }).and(page.locator('[aria-expanded="false"]'));
  if (await button.count() !== 1 || !await button.isVisible()) return;
  const name = (await button.getAttribute("aria-label") || await button.innerText()).trim();
  if (EXPAND.test(name) && safeLabel(name)) return { button, name };
}

async function visit(page: Page, scope: Scope, dest: Destination, expanded: Map<string, Locator>) {
  const url = new URL(dest.path, scope.url);
  if (!allowedDestination(scope, url)) return;
  const response = await page.goto(url.href, { waitUntil: "domcontentloaded", timeout: 20_000 });
  if (response ? !response.ok() : !url.hash || page.url() !== url.href) return;
  if (!allowedDestination(scope, new URL(page.url()))) return;
  await settle(page);
  if (dest.tab || dest.tabKey || dest.path === scope.url.pathname) {
    const route = viewPath(new URL(page.url()));
    const toggle = await collapsedNavigation(page);
    if (toggle) {
      await assertReadOnlyClick(toggle.button, scope.target === "custom" ? scope.url : new URL(scope.url.origin));
      await toggle.button.click({ timeout: 3000 });
      await toggle.button.waitFor({ state: "hidden", timeout: 3000 });
      await settle(page);
      if (route !== viewPath(new URL(page.url())) || !allowedDestination(scope, new URL(page.url()))) return;
      expanded.set(route, { role: "button", name: toggle.name });
    }
    dest = { ...dest, expand: dest.expand ?? expanded.get(route) };
  }
  if (dest.tabKey) {
    const navigation = await readNavigation(page);
    const tab = navigation.tabs.find(tab => safeTab(tab) && pageKey({ path: dest.path, tab }) === dest.tabKey);
    if (!tab) return;
    dest = { path: dest.path, tab, expand: dest.expand };
  }
  if (dest.tab) {
    const { testId, role, name } = dest.tab;
    const item = testId ? page.getByTestId(testId) :
      page.getByRole(role as Parameters<Page["getByRole"]>[0], { name, exact: true });
    if (await item.count() !== 1 || !await item.isVisible()) return;
    await assertReadOnlyClick(item, scope.target === "custom" ? scope.url : new URL(scope.url.origin));
    const [before, previousList] = await Promise.all([
      snapshotPageContext(page, undefined, { includeRepeatedText: false, skipRecordControls: true }), observeRecordList(page),
    ]);
    await item.click({ timeout: 3_000 });
    // networkidle from the initial document can already be satisfied when the
    // new route has only just mounted. Require stable, distinct content instead.
    const old = new Set(before.elements.map(e => JSON.stringify([e.testId, e.role, e.name])));
    const oldIds = new Set(before.elements.map(e => e.testId).filter(Boolean));
    const deadline = Date.now() + 4_500;
    let last: string | undefined;
    for (;;) {
      const address = page.url();
      const view = await sample(page, scope, dest);
      if (!view) {
        if (address === page.url() || Date.now() >= deadline) return;
        await delay(120);
        continue;
      }
      view.surface.elements = view.surface.elements
        .filter(e => !old.has(JSON.stringify([e.testId, e.role, e.name])))
        .map(e => e.testId && oldIds.has(e.testId) ? { ...e, testId: undefined } : e);
      if (JSON.stringify(view.surface.recordList) === JSON.stringify(previousList)) delete view.surface.recordList;
      const ready = view.surface.recordList || view.surface.elements.some(e => !e.inNav &&
        ["heading", "radiogroup", "textbox", "searchbox", "button", "columnheader", "table", "list", "tab", "grid"].includes(e.role ?? ""));
      const signature = view.surface.route + view.shape.fingerprint;
      if (ready && last === signature) return view;
      if (Date.now() >= deadline) {
        if (view.surface.route === dest.path && !view.surface.elements.length && !view.surface.recordList) return null;
        return view;
      }
      last = ready ? signature : undefined;
      await delay(ready ? 320 : 160);
    }
  }
  return sample(page, scope, dest);
}

export function createDiscovery(scope: Scope, memory: Memory, job: AutopilotJob, acquire: () => Promise<Browser>) {
  const seen = new Map<string, Observation>();
  const observing = new Set<string>();
  if (scope.mode === "refresh") memory.overflow = false;
  const remember = (page: Omit<Observation, "previous">) => {
    const key = pageKey(page.destination);
    if (seen.has(key)) return;
    const previous = memory.pages[key];
    if (!previous && Object.keys(memory.pages).length >= MAX_PAGES) {
      memory.overflow = true;
      return;
    }
    Object.assign(page.shape, reference(page.destination));
    if (page.surface.route !== page.destination.path) page.shape.route = page.surface.route;
    if (previous && scope.mode !== "refresh") {
      const missing = [...new Set([...previous.controls, ...(previous.missing ?? [])])]
        .filter(id => !page.shape.controls.includes(id));
      if (missing.length) page.shape.missing = missing.slice(0, 40);
      const missingNavigation = [...new Set([...(previous.navigation ?? []), ...(previous.missingNavigation ?? [])])]
        .filter(id => !page.shape.navigation?.includes(id));
      if (missingNavigation.length) page.shape.missingNavigation = missingNavigation.slice(0, MAX_PAGES);
    }
    if (!previous || previous.fingerprint === "unchanged") job.pages.added.push(page.surface.route);
    else if (previous.fingerprint !== page.shape.fingerprint) job.pages.changed.push(page.surface.route);
    seen.set(key, { ...page, previous });
    memory.pages[key] = page.shape;
  };

  function observe(test: StoredTest): RunOptions["observePage"] {
    if (scope.mode === "replay") return;
    const dest = observedDestination(test, scope);
    if (!dest) return;
    return async (page, status) => {
      if (status !== "passed") return;
      const key = pageKey(dest);
      if (seen.has(key) || observing.has(key)) return;
      observing.add(key);
      try {
        // Passive observation cannot click. Leave a collapsed home screen to the
        // guarded explorer or a learned case which actually expands its menu.
        if (!dest.expand && dest.path === scope.url.pathname && await collapsedNavigation(page)) return;
        let observed = await sample(page, scope, dest);
        const previous = memory.pages[key];
        // A fast assertion can pass while secondary controls are still mounting.
        // Only re-sample on a suspected change; do not navigate or re-click.
        if (dest.tab && previous && observed?.shape.fingerprint !== previous.fingerprint) {
          for (const ms of [200, 400, 650]) {
            await delay(ms);
            observed = await sample(page, scope, dest);
            if (observed?.shape.fingerprint === previous.fingerprint) break;
          }
        }
        if (observed) {
          remember(observed);
          job.pages.observed++;
        }
      } finally {
        observing.delete(key);
      }
    };
  }

  async function explore(seeds: string[]): Promise<Observation[]> {
    const queue = new Map<string, Destination>();
    const retry = new Map<string, Destination>();
    const visited = new Set<string>();
    const enqueue = (dest: Destination, resume = false) => {
      if (!dest.path?.startsWith("/") || dest.path.startsWith("//") || dest.path.includes("\\")) return;
      if (!allowedDestination(scope, new URL(dest.path, scope.url))) return;
      const key = pageKey(dest);
      if (seen.has(key) || visited.has(key) || queue.has(key)) return;
      if (memory.pages[key] && !resume && scope.mode !== "refresh") return;
      if (queue.size < MAX_PAGES) queue.set(key, dest);
      else memory.overflow = true;
    };
    // Resume older work first. A wide menu must not keep starving its last entries.
    for (const dest of memory.pending) enqueue(dest, true);
    enqueue({ path: scope.url.pathname });
    for (const path of seeds) enqueue({ path });
    for (const page of seen.values()) page.links.forEach(dest => enqueue(dest));
    if (scope.mode === "refresh") {
      for (const page of Object.values(memory.pages)) enqueue(reference(page));
    }
    let page: Page | undefined;
    const expanded = new Map<string, Locator>();
    const stats = { blockedRequests: 0 };
    try {
      while (queue.size && job.pages.opened < MAX_VISITS) {
        const [key, dest] = queue.entries().next().value!;
        queue.delete(key);
        visited.add(key);
        if (!memory.pages[key] && Object.keys(memory.pages).length >= MAX_PAGES) {
          memory.overflow = true;
          continue;
        }
        job.pages.opened++;
        try {
          page ??= await openExplorer(scope, await acquire(), stats);
          const blocked = stats.blockedRequests;
          const observed = await visit(page, scope, dest, expanded);
          if (observed === null && stats.blockedRequests === blocked) {
            // Remember no-op navigation (e.g. the already selected tab) without raw labels.
            memory.pages[key] = { ...reference(dest), controls: [], fingerprint: "unchanged" };
          } else if (observed) {
            if (stats.blockedRequests > blocked) observed.shape.blocked = true;
            remember(observed);
            observed.links.forEach(next => enqueue(next));
          } else throw new Error();
        } catch {
          retry.set(key, dest);
          job.issues.push({ type: "discovery", route: dest.path, reason: "无法确认页面内容，请检查登录、加载状态或导航入口" });
          if (!page) break;
        }
      }
    } finally {
      await page?.context().close().catch(() => undefined);
    }
    const remaining = [...queue.values(), ...retry.values()];
    if (remaining.length > MAX_PAGES) memory.overflow = true;
    memory.pending = remaining.slice(0, MAX_PAGES).map(reference);
    job.pages.pending = memory.pending.length;
    return [...seen.values()].filter(o => scope.mode === "refresh" || o.previous?.unverified ||
      o.previous?.fingerprint !== o.shape.fingerprint);
  }

  function reportGaps() {
    if (memory.overflow) job.issues.push({
      type: "discovery", route: scope.url.pathname, reason: "已达到页面上限，请缩小测试范围后重新扫描",
    });
    for (const page of Object.values(memory.pages)) {
      if (page.unverified) job.issues.push({
        type: "discovery", route: page.route ?? page.path, reason: page.blocked ?
          "网络策略拦截了页面请求，无法确认内容是否加载成功" : "缺少可定位的内容，暂不能证明页面加载成功",
      });
      if (page.missing?.length) job.issues.push({
        type: "discovery", route: page.route ?? page.path,
        reason: page.missing.length + " 个已知控件不再可见。请核对变更，确认后可重新扫描更新页面记录",
      });
      if (page.missingNavigation?.length) {
        const paths = page.missingNavigation.flatMap(key => {
          const target = memory.pages[key];
          return target && !target.tabKey ? [target.path] : [];
        }).slice(0, 3);
        job.issues.push({
          type: "discovery", route: page.route ?? page.path,
          reason: page.missingNavigation.length + " 个导航入口不再可见" +
            (paths.length ? "（" + paths.join("、") + "）" : "") + "。请核对菜单变更，确认后可重新扫描",
        });
      }
    }
  }
  return { observe, explore, reportGaps };
}
