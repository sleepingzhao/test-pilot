export type OracleSource = "human-approved" | "requirement" | "api-contract";

export type Platform = "web";

export type StepAction =
  | "navigate"
  | "click"
  | "fill"
  | "press"
  | "wait"
  | "waitForEvent"
  | "select"
  | "selectCascader"
  | "request"
  | "upload";

export type RequestMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD";

export interface Locator {
  testId?: string;
  role?: string;
  name?: string;
  label?: string;
  placeholder?: string;
  css?: string;
}

export type ListRecordScope = { role: "table" | "grid" | "list"; testId?: string };

export interface TestActor {
  id: string;
  loginSteps?: TestStep[];
  baseUrl?: string;
  baseUrlRef?: string;
  /** Real-environment credential set for this actor; defaults to primary. */
  account?: "primary" | "alt";
}

export interface TestStep {
  id: string;
  action: StepAction;
  /** When omitted, steps run as the primary actor. Requires `actors` on the IR. */
  actor?: string;
  /** CSS selector of the containing iframe; locators then resolve inside that frame. */
  frame?: string;
  path?: string;
  target?: Locator;
  value?: string;
  /** Env/fixture key. For `upload`, this is the only file path source; the path is not stored in the IR. */
  valueRef?: string;
  key?: string;
  /** Ordered labels for each cascader level (province → street). */
  cascaderPath?: string[];
  /** For wait steps, require all of these visible record texts inside the list target. */
  recordTexts?: string[];
  /** Await a WS/SSE event on `actor` (default primary) instead of driving the page. */
  waitForEvent?: {
    direction?: "sent" | "received";
    contains?: string;
    urlIncludes?: string;
    timeoutMs?: number;
  };
  /** HTTP method for `action: "request"`. Same-origin with baseUrl only. */
  method?: RequestMethod;
  /** Request headers. Values may contain `{{var}}` templates (resolved at run time). */
  headers?: Record<string, string>;
  /** JSON object or raw string body. Mutually exclusive with `form`. No file upload. */
  body?: string | Record<string, unknown>;
  /** `application/x-www-form-urlencoded` fields. Mutually exclusive with `body`. */
  form?: Record<string, string>;
  /** Variable name that stores the raw response body for later steps. */
  saveAs?: string;
  /** Variable name → dot path into the JSON response body. */
  saveFields?: Record<string, string>;
  /** For non-request steps: capture the response of a UI-triggered request matched by requestRef. */
  saveFromRef?: string;
}

export interface TestAssertion {
  id?: string;
  /** When omitted, assertion runs against the primary actor. Requires `actors` on the IR. */
  actor?: string;
  /** CSS selector of the containing iframe; UI assertions resolve inside that frame. */
  frame?: string;
  type: "ui" | "api" | "db" | "event" | "agent" | "custom";
  provider?: string;
  configRef?: string;
  target?: Locator;
  contains?: string;
  /** Require at least N elements matching `target` (structure assertion). */
  minCount?: number;
  /** Count visible business records inside one table, grid or list target. */
  listRecords?: true;
  /** Search postcondition evaluated only against visible records in one results container. */
  searchResults?: "match" | "empty";
  /** Text that must be absent; pair it with `contains` or `target` so a blank page cannot pass. */
  notContains?: string;
  /** Require the page URL to contain this fragment (proves routing even for iframe-shell pages). */
  urlIncludes?: string;
  requestRef?: string;
  /** Match the response of a `request` step by its id; no requestRef map needed. */
  stepRef?: string;
  expect?: Record<string, unknown>;
  oracle: OracleSource;
}

export interface TestPolicy {
  screenshots?: "never" | "on-failure" | "always";
  retry?: { attempts?: number; on?: string[] };
  dataIsolation?: "shared" | "per-run";
  cleanup?: "none" | "on-success" | "always";
  /** Opt out of the environment's optional read-only guard. */
  allowMutation?: boolean;
  /** Always guard test steps, even when this IR is run from the standalone CLI. */
  readOnlyNetwork?: true;
  /** Constrain learned navigation and click targets without suppressing application traffic. */
  guardNavigation?: true;
}

export interface TestIR {
  id: string;
  version: number;
  platform: Platform;
  baseUrl?: string;
  baseUrlRef?: string;
  fixture?: string;
  steps: TestStep[];
  teardownSteps?: TestStep[];
  assertions: TestAssertion[];
  policy?: TestPolicy;
  /** Optional multi-browser-context actors; omit for legacy single-actor runs. */
  actors?: TestActor[];
}

export type ValidationIssue = {
  path: string;
  message: string;
};

export type ValidationResult =
  | { ok: true; value: TestIR }
  | { ok: false; issues: ValidationIssue[] };
