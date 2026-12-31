import { createHash } from "node:crypto";
import type { DetectionReport } from "@testpilot/detect";
import type { ListRecordScope, Locator, TestIR } from "@testpilot/test-ir";
import { businessCoverage, routeKey } from "./route-coverage.js";
import type { StoredTest } from "./store.js";

export type ReadOnlyCandidate = {
  testId: string;
  title: string;
  route: string;
  kind: "load" | "search" | "detail";
  ir: TestIR;
  notes: string[];
};

const GENERIC_NAMES =
  /^(搜索.*|全部|部门|首页|返回|确定|取消|保存|提交|新建|添加|编辑|删除|上传|登录|退出|关闭|更多|查看|详情|操作|是|否)$/;

const ITEM_ROLES = new Set(["row", "listitem", "cell", "link", "option"]);

/** A personalized salutation can change between two visits to the same view. */
export function isVolatileHeading(name?: string): boolean {
  return !!name && /^(?:(?:早上|上午|中午|下午|傍晚|晚上|凌晨)好|早安|午安|晚安|good\s+(?:morning|afternoon|evening|night))(?=$|[\s,，!！:：])/iu.test(name.trim());
}

/** Empty, loading and joined rows ("a\tb\tc") are not item values. */
const EMPTY_STATE_NAME =
  /^(暂无|无数据|没有数据|加载中|正在加载|请稍后|请稍候|no data|no results|nothing here|loading)/i;

function isUsableItemName(name: string): boolean {
  return !name.includes("\t") && !EMPTY_STATE_NAME.test(name);
}

/** Tabs and filter bars often render as `li`, so list-item roles alone do not prove content. */
const FILTER_LABEL_PREFIX =
  /^(全部|所有|今天|未来|已完成|未完成|进行中|待办事项?|我负责|我创建|我分配|快速访问|概览)/;

function slug(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "page";
}

/** Route text alone collides for non-Latin slugs and similar paths. A scan id is not a scenario id. */
function routePrefix(scope: string, route: string, content: boolean): string {
  const hash = createHash("sha256").update(JSON.stringify([scope, route])).digest("hex").slice(0, 16);
  return `ro-${hash}-${content ? "content-" : ""}${slug(route)}`;
}

/** Leave approved IR intact, including when an older case only verified reachability. */
function availablePrefix(base: string, suffixes: string[], approvedIds: Set<string>): string {
  let prefix = base;
  for (let version = 2; suffixes.some(s => approvedIds.has(`${prefix}-${s}`)); version++) {
    prefix = `${base}-v${version}`;
  }
  return prefix;
}

function elementKey(element: { testId?: string; name?: string }): string | undefined {
  if (element.testId) return `id:${element.testId}`;
  if (element.name) return `name:${element.name}`;
  return undefined;
}

/** Elements repeated across surfaces (top bar, sidebar) do not prove a route loaded. */
function globalKeys(surfaces: DetectionReport["surfaces"]): Set<string> {
  const counts = new Map<string, number>();
  for (const surface of surfaces) {
    const seen = new Set<string>();
    for (const element of surface.elements) {
      const key = elementKey(element);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  // Two appearances already means shared chrome; excluding a repeated tab is safer than asserting it.
  return new Set([...counts.entries()].filter(([, count]) => count >= 2).map(([key]) => key));
}

type SnapshotElement = {
  role?: string;
  name?: string;
  testId?: string;
  inputType?: string;
  placeholder?: string;
  ariaLabel?: string;
  disclosure?: boolean;
  /** Inside nav/header/aside: chrome, not list content. */
  inNav?: boolean;
};

function surfaceElements(
  surface: DetectionReport["surfaces"][number],
  global: Set<string>,
): SnapshotElement[] {
  return surface.elements.filter((element) => {
    const key = elementKey(element);
    return !key || !global.has(key);
  });
}

function letterCount(text: string): number {
  const matches = text.match(/[\p{L}\p{Script=Han}]/gu);
  return matches?.length ?? 0;
}

function itemRolePriority(role?: string): number {
  if (role === "link" || role === "cell" || role === "listitem") return 3;
  if (role === "option") return 2;
  if (role === "row") return 1;
  return 0;
}


function filterFallbackItemTexts(
  texts: string[],
  surface: DetectionReport["surfaces"][number],
): string[] {
  // Tabs often render a counter ("未来 0"); compare the label core so chrome cannot pass as an item.
  const coreName = (text: string) => text.replace(/[\s\d·—–-]+$/g, "").trim().toLowerCase();
  // Any text that already names an element is chrome or a control, never a repeated-card payload.
  const chromeNames = new Set(
    surface.elements
      .filter((element) => element.name)
      .map((element) => coreName(element.name!)),
  );
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of texts) {
    const name = raw.trim();
    if (!isUsableItemName(name)) continue;
    if (name.length < 4 || name.length > 40) continue;
    if (letterCount(name) < 2) continue;
    if (GENERIC_NAMES.test(name)) continue;
    if (FILTER_LABEL_PREFIX.test(name)) continue;
    if (!name.replace(/\s/g, "")) continue;
    const key = name.toLowerCase();
    if (chromeNames.has(coreName(name))) continue;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(name);
    if (out.length >= 8) break;
  }
  return out;
}

function itemTextsFromElements(surface: DetectionReport["surfaces"][number], global: Set<string>): string[] {
  const headerNames = new Set(
    surface.elements
      .filter((element) => element.role === "columnheader" && element.name)
      .map((element) => element.name!.trim().toLowerCase()),
  );
  const seen = new Set<string>();
  const ranked: Array<{ text: string; priority: number; length: number }> = [];
  for (const element of surfaceElements(surface, global)) {
    if (!element.role || !ITEM_ROLES.has(element.role) || !element.name) continue;
    if (element.inNav) continue;
    const name = element.name.trim();
    if (!isUsableItemName(name)) continue;
    if (name.length < 4 || name.length > 40) continue;
    if (letterCount(name) < 2) continue;
    if (GENERIC_NAMES.test(name)) continue;
    if ((element.role === "listitem" || element.role === "option") && FILTER_LABEL_PREFIX.test(name)) continue;
    if (headerNames.has(name.toLowerCase())) continue;
    if (!name.replace(/\s/g, "")) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    ranked.push({ text: name, priority: itemRolePriority(element.role), length: name.length });
  }
  ranked.sort((a, b) => b.priority - a.priority || a.length - b.length || a.text.localeCompare(b.text));
  return ranked.slice(0, 8).map((item) => item.text);
}

export function itemTexts(
  surface: DetectionReport["surfaces"][number],
  global: Set<string>,
  contentTexts?: string[],
): string[] {
  const fromElements = itemTextsFromElements(surface, global);
  if (fromElements.length) return fromElements;
  if (contentTexts?.length) return filterFallbackItemTexts(contentTexts, surface);
  return [];
}

export function columnHeaderTexts(surface: DetectionReport["surfaces"][number], global: Set<string>): string[] {
  const seen = new Set<string>();
  const headers: string[] = [];
  for (const element of surfaceElements(surface, global)) {
    if (element.role !== "columnheader" || !element.name) continue;
    const name = element.name.trim();
    if (name.length < 4 || name.length > 30) continue;
    if (GENERIC_NAMES.test(name)) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    headers.push(name);
    if (headers.length >= 3) break;
  }
  return headers;
}

export function itemLink(
  surface: DetectionReport["surfaces"][number],
  global: Set<string>,
  texts: string[],
): Locator | undefined {
  if (!texts.length) return undefined;
  const textSet = new Set(texts.map((text) => text.trim()));
  for (const element of surfaceElements(surface, global)) {
    if (element.inNav) continue;
    if (element.role !== "link" || !element.name) continue;
    const name = element.name.trim();
    if (textSet.has(name)) return { role: "link", name };
  }
  return undefined;
}

function stableTarget(
  surface: DetectionReport["surfaces"][number],
  global: Set<string>,
  allElements = surface.elements,
): Locator | undefined {
  const usable = surfaceElements(surface, global).filter(e =>
    e.role !== "heading" || !isVolatileHeading(e.name));
  const byId = usable.find((element) => element.testId);
  if (byId?.testId) return { testId: byId.testId };
  const named = usable
    .filter((element) => {
      if (!element.name) return false;
      if (
        element.role === "input" ||
        element.role === "textarea" ||
        element.role === "select" ||
        element.role === "textbox" ||
        element.role === "combobox"
      ) {
        return false;
      }
      const name = element.name.trim();
      if (name.length < 2 || name.length > 30) return false;
      if (GENERIC_NAMES.test(name)) return false;
      if (/^\d+$/.test(name) || /\d{4,}/.test(name)) return false;
      return true;
    })
    .sort((a, b) => {
      const roleScore = (element: typeof a) =>
        element.role === "heading" || element.role === "tab" || element.role === "columnheader" ? 3 : element.role === "button" || element.role === "link" ? 2 : 1;
      return roleScore(b) - roleScore(a) || (b.name?.length ?? 0) - (a.name?.length ?? 0);
    });
  const best = named[0];
  if (best?.name && (best.role === "heading" || best.role === "columnheader" || best.role === "tab" ||
      best.role === "table" || best.role === "list" || best.role === "listitem" || best.role === "cell")) {
    return { role: best.role, name: best.name };
  }
  // Icon-only buttons have an accessible name but no body text. Only assert
  // visible, unambiguous controls. Never turn their names into click steps.
  const icon = named.find(e => e.role === "button" && !e.inNav && !e.disclosure && e.ariaLabel === e.name &&
    allElements.filter(other => other.role === e.role && other.name === e.name).length === 1);
  if (icon) return { role: "button", name: icon.name };
  return undefined;
}

export function searchTarget(surface: DetectionReport["surfaces"][number]): Locator | undefined {
  const input = surface.elements.find((element) => {
    if (element.role !== "input" && element.role !== "textarea" && element.role !== "textbox" && element.role !== "searchbox") return false;
    const hint = element.placeholder ?? element.ariaLabel ?? element.name ?? "";
    return element.inputType === "search" || element.role === "searchbox" || /搜索|search/i.test(hint);
  });
  if (!input) return undefined;
  if (input.testId) return { testId: input.testId };
  if (input.placeholder) return { placeholder: input.placeholder };
  if (input.ariaLabel) return { label: input.ariaLabel };
  return undefined;
}

function waitPageSteps(stable: Locator | undefined): TestIR["steps"] {
  return stable ? [{ id: "wait-page", action: "wait", target: stable }] : [];
}

/**
 * Rule-based read-only drafts for an observed surface missing approved checks.
 * Never enables mutation. Structure and filtering claims come from paired assertions; a lone
 * notContains or a single element is not enough to prove a list rendered.
 */
export { type SnapshotElement };

/** Decide whether a second, authenticated visit could add evidence before opening a browser. */
export function routesNeedingContent(profile: DetectionReport, tests: StoredTest[]) {
  const rows = new Map(businessCoverage(profile, tests, "real").map(row => [row.route, row]));
  const topLevel = new Set(profile.surfaces.filter(surface => surface.recordList && surface.hasSearchInput).map(s => s.route));
  const frames = new Map((profile.frameSurfaces ?? []).map(frame => [frame.route, frame]));
  const routes = [...new Set([...topLevel, ...frames.keys()])].filter(path => {
    const route = routeKey(path);
    if (route === "/") return false;
    const row = rows.get(route);
    const covered = new Set(row?.evidence.map(ref => ref.kind));
    const frame = frames.get(path);
    if (frame && !covered.has("route")) return true;
    if ((topLevel.has(path) || (frame && searchTarget(frame))) &&
        !(covered.has("searchMatch") && covered.has("searchFilter"))) return true;
    return !!frame && !covered.has("list") && frame.elements.some(e => ["table", "grid", "list"].includes(e.role ?? "")) ||
      !!frame && !covered.has("detail") && frame.elements.some(e => e.role === "link" && !e.inNav);
  });
  return { topLevel, routes: routes.slice(0, 12) };
}

export function planReadOnlyCases(input: {
  detectionId: string;
  profile: DetectionReport;
  tests: StoredTest[];
  targetMode: "demo" | "custom" | "pilot" | "real";
  limit?: number;
  /** Explicit opt-in for autonomous, network-guarded generation beyond the legacy real suite. */
  autonomous?: { scopeKey: string; loginSteps?: TestIR["steps"] };
  /** Standalone snapshots of iframe content routes; replaces shell-frame elements. */
  contentElements?: Record<string, SnapshotElement[]>;
  /** The exact standalone path that produced the snapshot (trailing slash matters). */
  contentPaths?: Record<string, string>;
  /** A populated, unambiguous list container observed on the standalone content page. */
  contentRecordLists?: Record<string, ListRecordScope>;
  /** Repeated block texts from content exploration when element names are missing. */
  contentTexts?: Record<string, string[]>;
}): ReadOnlyCandidate[] {
  const auto = input.autonomous;
  if (!auto && input.targetMode !== "real") return [];
  const scope = auto?.scopeKey ?? new URL(input.profile.target.url).origin;
  const target = input.targetMode === "custom" ? { baseUrl: new URL(input.profile.target.url).href } :
    { baseUrlRef: input.targetMode === "real" ? "real-env" : input.targetMode === "pilot" ? "pilot-admin" : "staging-console" };
  const prefix = auto ? "自主测试" : "真实只读";
  const limit = Math.min(Math.max(input.limit ?? 24, 1), 40);
  const coverage = new Map(businessCoverage(input.profile, input.tests, input.targetMode).map(row => [row.route, row]));
  const approvedIds = new Set(input.tests.filter(t => !auto && t.approvalStatus === "approved").map(t => t.id));
  const frameRoutes = new Set((input.profile.frameSurfaces ?? []).map((frame) => frame.route));
  const surfaces = [
    ...input.profile.surfaces.filter(surface => !frameRoutes.has(surface.route)).map(surface => {
      const elements = input.contentElements?.[surface.route];
      return elements?.length ? {
        ...surface, elements, recordList: input.contentRecordLists?.[surface.route] ?? surface.recordList,
      } : surface;
    }),
    ...(input.profile.frameSurfaces ?? []).map((frame) => ({
      route: frame.route,
      elements: input.contentElements?.[frame.route] ?? frame.elements,
      recordList: input.contentRecordLists?.[frame.route],
    })),
  ];
  const global = globalKeys(surfaces);
  const seen = new Set<string>();
  const candidates: ReadOnlyCandidate[] = [];

  for (const surface of surfaces) {
    const contentPage = frameRoutes.has(surface.route);
    const route = auto ? surface.route : routeKey(surface.route);
    if ((!auto && route === "/") || seen.has(route)) continue;
    const content = auto ? {
      ...surface, elements: surface.elements.filter(e => !e.inNav &&
        !["row", "listitem", "cell", "link", "option", "div", "span", "alert", "status", "progressbar", "bar", "presentation", "img"].includes(e.role ?? "")),
    } : surface;
    // SPA shells frequently reuse the same data-testid on every page title.
    const heading = auto && content.elements.find(e => e.role === "heading" && e.name && e.name.length >= 2 &&
      e.name.length <= 48 && !GENERIC_NAMES.test(e.name) && !isVolatileHeading(e.name) && !/\d{4,}/.test(e.name) &&
      content.elements.filter(other => other.role === "heading" && other.name === e.name).length === 1);
    const group = auto && content.elements.find(e => e.role === "radiogroup" && e.ariaLabel &&
      e.ariaLabel.length <= 36 && !GENERIC_NAMES.test(e.ariaLabel) &&
      content.elements.filter(other => other.role === e.role && other.ariaLabel === e.ariaLabel).length === 1);
    const stable = heading ? { role: "heading", name: heading.name } :
      group ? { role: "radiogroup", name: group.ariaLabel } : stableTarget(content, global, surface.elements) ??
        (auto ? searchTarget(content) : undefined);
    const frameSurface = contentPage
      ? input.profile.frameSurfaces?.find((frame) => frame.route === surface.route)
      : undefined;
    const search = searchTarget(surface) ?? (frameSurface ? searchTarget(frameSurface) : undefined);
    const itemsFromElements = itemTextsFromElements(surface, global);
    const items = itemsFromElements.length
      ? itemsFromElements
      : filterFallbackItemTexts(input.contentTexts?.[surface.route] ?? [], surface);
    const itemsFromElementsOnly = itemsFromElements.length > 0;
    const recordList = surface.recordList;
    const item = items[0];
    const comparisonItem = item && items.find(candidate => {
      const left = item.toLowerCase();
      const right = candidate.toLowerCase();
      return !left.includes(right) && !right.includes(left);
    });
    const headers = columnHeaderTexts(surface, global);
    const link = itemLink(surface, global, itemsFromElementsOnly ? items : []);
    const row = coverage.get(routeKey(route));
    const covered = new Set(row?.evidence.map(ref => ref.kind));
    const wantLoad = (!covered.has("route") && (!auto || !!stable)) || (!!recordList && !covered.has("list"));
    const wantSearch =
      Boolean(search) &&
      (recordList && item && comparisonItem
        ? !covered.has("searchMatch") || !covered.has("searchFilter")
        : !auto && !row?.hasSearchSmoke);
    const wantDetail =
      itemsFromElementsOnly && Boolean(link) && headers.length > 0 && items.length > 0 && !covered.has("detail");
    if (!wantLoad && !wantSearch && !wantDetail) continue;
    seen.add(route);
    const baseId = routePrefix(scope, route, contentPage);
    const pageLabel = contentPage ? "内容页" : "";
    const pagePath = input.contentPaths?.[surface.route] ?? surface.route;
    const baseSteps = [{ id: "open", action: "navigate" as const, path: pagePath }];
    const policy = { screenshots: "never" as const, cleanup: "none" as const, ...(auto ? { readOnlyNetwork: true as const } : {}) };
    const execution = {
      ...target,
      ...(auto?.loginSteps?.length ? { actors: [{ id: "primary", loginSteps: auto.loginSteps }] } : {}),
    };
    const routed = route === "/" ? [] : [{ id: "routed", type: "ui" as const, urlIncludes: pagePath, oracle: "human-approved" as const }];

    if (wantLoad) {
      const suffix = recordList && (auto || covered.has("route")) ? "list" : "load";
      const loadId = `${availablePrefix(baseId, [suffix], approvedIds)}-${suffix}`;
      candidates.push({
        testId: loadId,
        title: `${prefix}·${pageLabel}${route} ${recordList ? "列表验证" : "加载"}`,
        route,
        kind: "load",
        notes: [
          auto ? "从回归页面或同源导航中观察到的内容生成，只验证可见结构与记录。" : contentPage
            ? `由画像中的 iframe 内容页 ${route} 自动生成；独立打开该内容页，断言路由与页面元素`
            : `由画像表面 ${route} 自动生成；断言路由 URL 落到该页面`,
          ...(stable ? ["附加断言目标来自该页面的非全局元素"] : ["该页只有全局元素，未生成可见性断言"]),
          ...(recordList ? ["验证指定列表内至少有两条可见业务记录"] : []),
        ],
        ir: {
          id: loadId,
          version: 1,
          platform: "web",
          ...execution,
          steps: baseSteps,
          assertions: [
            ...routed,
            ...(stable ? [{ id: "visible", type: "ui" as const, target: stable, oracle: "human-approved" as const }] : []),
            ...(recordList
              ? [
                  {
                    id: "items",
                    type: "ui" as const,
                    target: recordList,
                    minCount: 2,
                    listRecords: true as const,
                    oracle: "human-approved" as const,
                  },
                ]
              : []),
          ],
          policy,
        },
      });
    }

    if (wantSearch && search) {
      if (recordList && item && comparisonItem) {
        const needMatch = !covered.has("searchMatch");
        const needFilter = needMatch || !covered.has("searchFilter");
        const suffixes = [...(needMatch ? ["search-match"] : []), ...(needFilter ? ["search-none"] : [])];
        const searchPrefix = availablePrefix(baseId, suffixes, approvedIds);
        const caseFor = (mode: "match" | "empty"): ReadOnlyCandidate => {
          const match = mode === "match";
          const id = `${searchPrefix}-search-${match ? "match" : "none"}`;
          let query = match ? item : "zzqqxx";
          while (!match && [item, comparisonItem].some(text => text.toLowerCase().includes(query))) query += "z";
          return {
            testId: id,
            title: `${prefix}·${pageLabel}${route} 搜索${match ? "命中" : "过滤"}`,
            route,
            kind: "search",
            notes: [
              "搜索前确认结果区有两条可见的原始记录。",
              match ? "查询后保留命中记录并移除对照记录。" : "查询后确认原记录消失，结果区无可见记录。",
            ],
            ir: {
              id,
              version: 1,
              platform: "web",
              ...execution,
              steps: [
                ...baseSteps,
                ...waitPageSteps(stable),
                { id: "baseline-records", action: "wait", target: recordList, recordTexts: [item, comparisonItem] },
                { id: "search-fill", action: "fill", target: search, value: query },
                { id: "search-submit", action: "press", key: "Enter" },
              ],
              assertions: [
                ...routed,
                {
                  id: match ? "match" : "filtered",
                  type: "ui",
                  target: recordList,
                  searchResults: mode,
                  ...(match ? { contains: item } : {}),
                  notContains: match ? comparisonItem : item,
                  oracle: "human-approved",
                },
              ],
              policy,
            },
          };
        };
        if (needMatch) candidates.push(caseFor("match"));
        if (needFilter) candidates.push(caseFor("empty"));
      } else {
        const smokeId = `${availablePrefix(baseId, ["search"], approvedIds)}-search`;
        const smokeSteps: TestIR["steps"] = [
          ...baseSteps,
          ...waitPageSteps(stable),
          { id: "search", action: "fill", target: search, value: "zzzz" },
        ];
        candidates.push({
          testId: smokeId,
          title: `真实只读·${pageLabel}${route} 搜索冒烟`,
          route,
          kind: "search",
          notes: [
            `在 ${route} 的搜索框输入占位词，只验证页面仍可操作，不证明过滤结果`,
            "语义搜索需要可定位的结果容器和两条可区分的原始记录。",
          ],
          ir: {
            id: smokeId,
            version: 1,
            platform: "web",
            ...execution,
            steps: smokeSteps,
            assertions: [
              { id: "routed", type: "ui", urlIncludes: pagePath, oracle: "human-approved" },
              ...(stable ? [{ id: "still-usable", type: "ui" as const, target: stable, oracle: "human-approved" as const }] : []),
            ],
            policy,
          },
        });
      }
    }

    if (wantDetail && link && headers[0]) {
      const detailId = `${availablePrefix(baseId, ["detail"], approvedIds)}-detail`;
      const detailSteps: TestIR["steps"] = [
        ...baseSteps,
        { id: "wait-list-header", action: "wait", target: { role: "columnheader", name: headers[0] } },
        { id: "open-item", action: "click", target: link },
      ];
      candidates.push({
        testId: detailId,
        title: `${prefix}·${pageLabel}${route} 详情`,
        route,
        kind: "detail",
        notes: [
          `点击列表项「${link.name}」进入详情；断言详情含该项且列表表头「${headers[0]}」不再出现`,
          "只读：仅点击链接，不触发写操作",
        ],
        ir: {
          id: detailId,
          version: 1,
          platform: "web",
          ...execution,
          steps: detailSteps,
          assertions: [
            {
              id: "detail",
              type: "ui",
              contains: link.name,
              notContains: headers[0],
              oracle: "human-approved",
            },
          ],
          policy,
        },
      });
    }

    if (candidates.length >= limit) break;
  }
  // Trial the filtering half first: a hit case is only meaningful once filtering is proven.
  const ordered: ReadOnlyCandidate[] = [];
  for (const candidate of candidates) {
    if (candidate.testId.endsWith("-search-match")) {
      const pair = candidates.find(
        (item) => item.testId === candidate.testId.replace(/-search-match$/, "-search-none"),
      );
      if (pair && !ordered.includes(pair)) ordered.push(pair);
    }
    if (!ordered.includes(candidate)) ordered.push(candidate);
  }
  return ordered.slice(0, limit);
}
