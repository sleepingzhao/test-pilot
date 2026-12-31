import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { validateSemantics, validateTestIR, weakAssertionIssues } from "./validate.js";
import type { TestIR } from "./types.js";

const fixturesDir = join(dirname(fileURLToPath(import.meta.url)), "../fixtures");

test("accepts roadmap example IR", () => {
  const doc = JSON.parse(readFileSync(join(fixturesDir, "user-create-duplicate-email.json"), "utf8"));
  const result = validateTestIR(doc);
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.deepEqual(validateSemantics(result.value), []);
  }
});

test("rejects step without required fields", () => {
  const result = validateTestIR({
    id: "bad",
    version: 1,
    platform: "web",
    steps: [{ id: "x", action: "click" }],
    assertions: [{ type: "ui", oracle: "human-approved", contains: "ok" }],
  });
  assert.equal(result.ok, false);
});

test("accepts a per-test baseUrl", () => {
  const result = validateTestIR({
    id: "pinned",
    version: 1,
    platform: "web",
    baseUrl: "https://staging.example.com",
    steps: [{ id: "open", action: "navigate", path: "/" }],
    assertions: [{ type: "ui", oracle: "human-approved", contains: "ok" }],
  });
  assert.equal(result.ok, true);
});

test("accepts assertion provider and configRef", () => {
  const result = validateTestIR({
    id: "ext",
    version: 1,
    platform: "web",
    steps: [{ id: "open", action: "navigate", path: "/" }],
    assertions: [
      {
        id: "db-check",
        type: "db",
        provider: "postgres-readonly",
        configRef: "pilot-db",
        oracle: "human-approved",
        expect: { queryRef: "order-by-run-id" },
      },
    ],
  });
  assert.equal(result.ok, true);
});

test("accepts selectCascader step", () => {
  const result = validateTestIR({
    id: "casc",
    version: 1,
    platform: "web",
    steps: [
      {
        id: "pick",
        action: "selectCascader",
        target: { testId: "region-cascader" },
        cascaderPath: ["广东省", "深圳市"],
      },
    ],
    assertions: [{ type: "ui", oracle: "human-approved", contains: "done ok" }],
  });
  assert.equal(result.ok, true);
});

test("accepts select step with value", () => {
  const result = validateTestIR({
    id: "select",
    version: 1,
    platform: "web",
    steps: [{ id: "pick", action: "select", target: { label: "优先级" }, value: "high" }],
    assertions: [{ type: "ui", oracle: "human-approved", contains: "done ok" }],
  });
  assert.equal(result.ok, true);
});

test("accepts a same-origin request step", () => {
  const result = validateTestIR({
    id: "api-create",
    version: 1,
    platform: "web",
    baseUrl: "http://127.0.0.1:4173",
    steps: [
      {
        id: "create-user",
        action: "request",
        method: "POST",
        path: "/api/users",
        headers: { "content-type": "application/json" },
        body: { email: "new@example.com" },
        saveAs: "created",
        saveFields: { userId: "id" },
      },
    ],
    assertions: [{ type: "ui", oracle: "human-approved", contains: "done ok" }],
  });
  assert.equal(result.ok, true, JSON.stringify(result.ok ? {} : result.issues));
  if (result.ok) assert.deepEqual(validateSemantics(result.value), []);
});

test("rejects a request step without method or path", () => {
  const missingMethod = validateTestIR({
    id: "api-create",
    version: 1,
    platform: "web",
    steps: [{ id: "create-user", action: "request", path: "/api/users" }],
    assertions: [{ type: "ui", oracle: "human-approved", contains: "done ok" }],
  });
  assert.equal(missingMethod.ok, false);
  if (!missingMethod.ok) {
    assert.ok(missingMethod.issues.some((issue) => issue.message.includes("method")));
  }

  const missingPath = validateTestIR({
    id: "api-create",
    version: 1,
    platform: "web",
    steps: [{ id: "create-user", action: "request", method: "GET" }],
    assertions: [{ type: "ui", oracle: "human-approved", contains: "done ok" }],
  });
  assert.equal(missingPath.ok, false);
  if (!missingPath.ok) {
    assert.ok(missingPath.issues.some((issue) => issue.message.includes("path")));
  }
});

test("rejects a request method outside the allow-list", () => {
  const result = validateTestIR({
    id: "api-create",
    version: 1,
    platform: "web",
    steps: [{ id: "create-user", action: "request", method: "OPTIONS", path: "/api/users" }],
    assertions: [{ type: "ui", oracle: "human-approved", contains: "done ok" }],
  });
  assert.equal(result.ok, false);
});

test("rejects a cross-origin absolute request path when baseUrl is set", () => {
  const result = validateTestIR({
    id: "api-create",
    version: 1,
    platform: "web",
    baseUrl: "http://127.0.0.1:4173",
    steps: [{ id: "steal", action: "request", method: "GET", path: "https://evil.example/api/users" }],
    assertions: [{ type: "ui", oracle: "human-approved", contains: "done ok" }],
  });
  assert.equal(result.ok, true);
  if (result.ok) {
    const issues = validateSemantics(result.value);
    assert.equal(issues.length, 1);
    assert.match(issues[0]!.message, /same-origin/);
  }
});

test("flags short and generic page-wide UI assertions", () => {
  const base = {
    id: "weak",
    version: 1,
    platform: "web",
    steps: [{ id: "open", action: "navigate", path: "/" }],
  } as const;
  const weak = {
    ...base,
    assertions: [{ id: "a", type: "ui", contains: "工单", oracle: "human-approved" }],
  } as TestIR;
  assert.equal(weakAssertionIssues(weak).length, 1);

  const strong = {
    ...base,
    assertions: [{ id: "a", type: "ui", contains: "工单已提交", oracle: "human-approved" }],
  } as TestIR;
  assert.equal(weakAssertionIssues(strong).length, 0);

  const targeted = {
    ...base,
    assertions: [
      { id: "a", type: "ui", target: { testId: "ticket-alert" }, contains: "工单", oracle: "human-approved" },
    ],
  } as TestIR;
  assert.equal(weakAssertionIssues(targeted).length, 0);
});

test("stepRef binds an api assertion to a request step without requestRef", () => {
  const ir = {
    id: "step-ref",
    version: 1,
    platform: "web",
    baseUrl: "http://127.0.0.1:4173",
    steps: [{ id: "call", action: "request", method: "POST", path: "/api/users" }],
    assertions: [
      {
        id: "created",
        type: "api",
        provider: "captured-http",
        stepRef: "call",
        expect: { statusCode: 201 },
        oracle: "api-contract",
      },
    ],
  };
  const result = validateTestIR(ir);
  assert.equal(result.ok, true);
  assert.deepEqual(validateSemantics(ir as TestIR), []);
});

test("stepRef must point at an existing request step and cannot pair with requestRef (negative)", () => {
  const base = {
    id: "step-ref-bad",
    version: 1,
    platform: "web",
    steps: [{ id: "open", action: "navigate", path: "/" }],
  };
  const missing = {
    ...base,
    assertions: [
      {
        id: "a",
        type: "api",
        provider: "captured-http",
        stepRef: "call",
        expect: { statusCode: 200 },
        oracle: "api-contract",
      },
    ],
  } as TestIR;
  const issues = validateSemantics(missing);
  assert.ok(issues.some((issue) => /已有的 request 步骤/.test(issue.message)));

  const both = {
    ...base,
    steps: [{ id: "call", action: "request", method: "GET", path: "/api/x" }],
    assertions: [
      {
        id: "a",
        type: "api",
        provider: "captured-http",
        requestRef: "x",
        stepRef: "call",
        expect: { statusCode: 200 },
        oracle: "api-contract",
      },
    ],
  } as TestIR;
  assert.ok(validateSemantics(both).some((issue) => /二选一/.test(issue.message)));
});

test("accepts an upload step that names a target and valueRef", () => {
  const doc = {
    id: "upload-ok",
    version: 1,
    platform: "web",
    steps: [
      { id: "open", action: "navigate", path: "/files" },
      { id: "up", action: "upload", target: { testId: "file-input" }, valueRef: "fixture.samplePng" },
    ],
    assertions: [{ type: "ui", oracle: "human-approved", contains: "selected file" }],
  };
  const result = validateTestIR(doc);
  assert.equal(result.ok, true, JSON.stringify(result.ok ? {} : result.issues));
  if (result.ok) assert.deepEqual(validateSemantics(result.value), []);
  assert.equal(JSON.stringify(doc.steps[1]).includes("valueRef"), true);
  assert.equal("value" in (doc.steps[1] as object), false);
});

test("rejects an upload step without target or valueRef", () => {
  const result = validateTestIR({
    id: "upload-bad",
    version: 1,
    platform: "web",
    steps: [{ id: "up", action: "upload" }],
    assertions: [{ type: "ui", oracle: "human-approved", contains: "done ok" }],
  });
  assert.equal(result.ok, false);
  if (!result.ok) {
    const messages = result.issues.map((issue) => issue.message).join("\n");
    assert.match(messages, /upload step requires target/);
    assert.match(messages, /upload step requires valueRef/);
  }
});

test("rejects an upload step that stores a file path in value", () => {
  const result = validateTestIR({
    id: "upload-path",
    version: 1,
    platform: "web",
    steps: [
      {
        id: "up",
        action: "upload",
        target: { testId: "file-input" },
        valueRef: "fixture.samplePng",
        value: "/tmp/secret.png",
      },
    ],
    assertions: [{ type: "ui", oracle: "human-approved", contains: "done ok" }],
  });
  assert.equal(result.ok, true);
  if (result.ok) {
    const issues = validateSemantics(result.value);
    assert.equal(issues.length, 1);
    assert.match(issues[0]!.message, /must not store a file path in value/);
  }
});

test("accepts teardownSteps with explicit policy.cleanup", () => {
  const result = validateTestIR({
    id: "teardown-ok",
    version: 1,
    platform: "web",
    baseUrl: "http://127.0.0.1:3000",
    policy: { cleanup: "always" },
    steps: [{ id: "open", action: "navigate", path: "/" }],
    teardownSteps: [{ id: "del", action: "request", method: "DELETE", path: "/api/item/1" }],
    assertions: [{ type: "ui", oracle: "human-approved", contains: "done ok" }],
  });
  assert.equal(result.ok, true);
  if (result.ok) assert.deepEqual(validateSemantics(result.value), []);
});

test("rejects teardownSteps without explicit policy.cleanup", () => {
  const result = validateTestIR({
    id: "teardown-no-policy",
    version: 1,
    platform: "web",
    steps: [{ id: "open", action: "navigate", path: "/" }],
    teardownSteps: [{ id: "del", action: "request", method: "DELETE", path: "/api/item" }],
    assertions: [{ type: "ui", oracle: "human-approved", contains: "done ok" }],
  });
  assert.equal(result.ok, true);
  if (result.ok) {
    const issues = validateSemantics(result.value);
    assert.ok(issues.some((issue) => /explicit policy\.cleanup/.test(issue.message)));
  }
});

test("rejects policy.cleanup always without teardownSteps", () => {
  const result = validateTestIR({
    id: "cleanup-no-steps",
    version: 1,
    platform: "web",
    policy: { cleanup: "always" },
    steps: [{ id: "open", action: "navigate", path: "/" }],
    assertions: [{ type: "ui", oracle: "human-approved", contains: "done ok" }],
  });
  assert.equal(result.ok, true);
  if (result.ok) {
    const issues = validateSemantics(result.value);
    assert.ok(issues.some((issue) => /at least one teardown step/.test(issue.message)));
  }
});

test("rejects duplicate step ids across steps and teardownSteps", () => {
  const ir = {
    id: "teardown-duplicate-id",
    version: 1,
    platform: "web",
    policy: { cleanup: "always" },
    steps: [{ id: "delete", action: "navigate", path: "/" }],
    teardownSteps: [{ id: "delete", action: "request", method: "DELETE", path: "/api/item/1" }],
    assertions: [{ type: "ui", oracle: "human-approved", contains: "done ok" }],
  } as TestIR;
  const issues = validateSemantics(ir);
  assert.ok(issues.some((issue) => /duplicate step id/.test(issue.message)));
});

test("accepts saveFromRef with saveFields on a UI-triggered request", () => {
  const ir = {
    id: "save-from",
    version: 1,
    platform: "web",
    steps: [
      { id: "open", action: "navigate", path: "/" },
      {
        id: "upload",
        action: "click",
        target: { testId: "submit" },
        saveFromRef: "files-upload",
        saveFields: { uploadedId: "id" },
      },
    ],
    assertions: [{ type: "ui", oracle: "human-approved", contains: "ok" }],
  };
  const result = validateTestIR(ir);
  assert.equal(result.ok, true, JSON.stringify(result.ok ? {} : result.issues));
  if (result.ok) assert.deepEqual(validateSemantics(result.value), []);
});

test("rejects saveFields without saveFromRef on a non-request step", () => {
  const result = validateTestIR({
    id: "save-fields-only",
    version: 1,
    platform: "web",
    steps: [
      {
        id: "upload",
        action: "click",
        target: { testId: "submit" },
        saveFields: { uploadedId: "id" },
      },
    ],
    assertions: [{ type: "ui", oracle: "human-approved", contains: "ok" }],
  });
  assert.equal(result.ok, true);
  if (result.ok) {
    const issues = validateSemantics(result.value);
    assert.match(issues.map((issue) => issue.message).join("\n"), /saveFromRef/);
  }
});

test("rejects saveFromRef on a request step and without saveFields", () => {
  const onRequest = validateTestIR({
    id: "save-from-request",
    version: 1,
    platform: "web",
    steps: [
      {
        id: "call",
        action: "request",
        method: "GET",
        path: "/api/x",
        saveFromRef: "files-upload",
        saveFields: { uploadedId: "id" },
      },
    ],
    assertions: [{ type: "ui", oracle: "human-approved", contains: "ok" }],
  });
  assert.equal(onRequest.ok, true);
  if (onRequest.ok) {
    const issues = validateSemantics(onRequest.value);
    assert.match(issues.map((issue) => issue.message).join("\n"), /request steps use saveFields/);
  }

  const noFields = validateTestIR({
    id: "save-from-no-fields",
    version: 1,
    platform: "web",
    steps: [
      { id: "click", action: "click", target: { testId: "submit" }, saveFromRef: "files-upload" },
    ],
    assertions: [{ type: "ui", oracle: "human-approved", contains: "ok" }],
  });
  assert.equal(noFields.ok, true);
  if (noFields.ok) {
    const issues = validateSemantics(noFields.value);
    assert.match(issues.map((issue) => issue.message).join("\n"), /requires saveFields/);
  }
});

test("accepts valid two-actor IR", () => {
  const result = validateTestIR({
    id: "two-actors",
    version: 1,
    platform: "web",
    baseUrl: "http://127.0.0.1:9",
    actors: [
      { id: "primary", loginSteps: [{ id: "lp", action: "navigate", path: "/" }] },
      { id: "buyer", account: "alt", loginSteps: [{ id: "lb", action: "navigate", path: "/login" }] },
    ],
    steps: [
      { id: "main", action: "wait" },
      { id: "as-buyer", action: "click", target: { testId: "x" }, actor: "buyer" },
    ],
    assertions: [
      { type: "ui", oracle: "human-approved", contains: "done ok" },
      { type: "ui", oracle: "human-approved", contains: "buyer ok", actor: "buyer" },
    ],
  });
  assert.equal(result.ok, true);
  if (result.ok) assert.deepEqual(validateSemantics(result.value), []);
});

test("accepts a URL assertion without text or target", () => {
  const result = validateTestIR({
    id: "url-only",
    version: 1,
    platform: "web",
    steps: [{ id: "open", action: "navigate", path: "/" }],
    assertions: [{ id: "routed", type: "ui", urlIncludes: "/app/chat", oracle: "human-approved" }],
  });
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.deepEqual(weakAssertionIssues(result.value), []);
    assert.deepEqual(validateSemantics(result.value), []);
  }
});

test("minCount requires target and minCount 1 is weak", () => {
  const noTarget = validateTestIR({
    id: "min-no-target",
    version: 1,
    platform: "web",
    steps: [{ id: "open", action: "navigate", path: "/" }],
    assertions: [{ id: "rows", type: "ui", minCount: 2, oracle: "human-approved" }],
  });
  assert.equal(noTarget.ok, true);
  if (noTarget.ok) {
    assert.ok(validateSemantics(noTarget.value).some((issue) => /minCount assertion requires target/.test(issue.message)));
  }

  const weakMin = validateTestIR({
    id: "min-weak",
    version: 1,
    platform: "web",
    steps: [{ id: "open", action: "navigate", path: "/" }],
    assertions: [{ id: "rows", type: "ui", target: { role: "row" }, minCount: 1, oracle: "human-approved" }],
  });
  assert.equal(weakMin.ok, true);
  if (weakMin.ok) {
    assert.equal(weakAssertionIssues(weakMin.value).length, 1);
    assert.match(weakAssertionIssues(weakMin.value)[0]!.message, /minCount 必须 >= 2/);
  }

  const strongMin = validateTestIR({
    id: "min-strong",
    version: 1,
    platform: "web",
    steps: [{ id: "open", action: "navigate", path: "/" }],
    assertions: [{ id: "rows", type: "ui", target: { role: "row" }, minCount: 2, oracle: "human-approved" }],
  });
  assert.equal(strongMin.ok, true);
  if (strongMin.ok) {
    assert.deepEqual(weakAssertionIssues(strongMin.value), []);
    assert.deepEqual(validateSemantics(strongMin.value), []);
  }
});

test("notContains with urlIncludes is not treated as weak alone", () => {
  const filtered = validateTestIR({
    id: "url-not",
    version: 1,
    platform: "web",
    steps: [{ id: "open", action: "navigate", path: "/list" }],
    assertions: [
      { id: "filtered", type: "ui", urlIncludes: "/list", notContains: "Alice Chen", oracle: "human-approved" },
    ],
  });
  assert.equal(filtered.ok, true);
  if (filtered.ok) assert.deepEqual(weakAssertionIssues(filtered.value), []);
});

test("notContains is accepted with a positive assertion and weak on its own", () => {
  const paired = validateTestIR({
    id: "not-contains",
    version: 1,
    platform: "web",
    steps: [{ id: "open", action: "navigate", path: "/" }],
    assertions: [
      { id: "ok", type: "ui", contains: "联系人列表", notContains: "已删除成员", oracle: "human-approved" },
    ],
  });
  assert.equal(paired.ok, true);
  if (paired.ok) assert.deepEqual(weakAssertionIssues(paired.value), []);

  const alone = validateTestIR({
    id: "not-contains-alone",
    version: 1,
    platform: "web",
    steps: [{ id: "open", action: "navigate", path: "/" }],
    assertions: [{ id: "bad", type: "ui", notContains: "已删除成员", oracle: "human-approved" }],
  });
  assert.equal(alone.ok, true);
  if (alone.ok) assert.equal(weakAssertionIssues(alone.value).length, 1);
});

test("accepts waitForEvent against another actor and rejects missing config", () => {
  const ok = validateTestIR({
    id: "wait-event",
    version: 1,
    platform: "web",
    actors: [{ id: "primary" }, { id: "b", account: "alt" }],
    steps: [
      { id: "wait", action: "waitForEvent", actor: "b", waitForEvent: { direction: "received", contains: "hi", timeoutMs: 5000 } },
    ],
    assertions: [{ type: "ui", oracle: "human-approved", contains: "done ok" }],
  });
  assert.equal(ok.ok, true);
  if (ok.ok) assert.deepEqual(validateSemantics(ok.value), []);

  const missing = validateTestIR({
    id: "wait-event-bad",
    version: 1,
    platform: "web",
    steps: [{ id: "wait", action: "waitForEvent" }],
    assertions: [{ type: "ui", oracle: "human-approved", contains: "done ok" }],
  });
  assert.equal(missing.ok, false);
});

test("rejects unknown actor account", () => {
  const result = validateTestIR({
    id: "bad-account",
    version: 1,
    platform: "web",
    actors: [{ id: "buyer", account: "third" }],
    steps: [{ id: "s", action: "wait" }],
    assertions: [{ type: "ui", oracle: "human-approved", contains: "done ok" }],
  });
  assert.equal(result.ok, false);
});

test("rejects step actor without actors array", () => {
  const result = validateTestIR({
    id: "orphan-actor",
    version: 1,
    platform: "web",
    steps: [{ id: "s", action: "wait", actor: "buyer" }],
    assertions: [{ type: "ui", oracle: "human-approved", contains: "done ok" }],
  });
  assert.equal(result.ok, true);
  if (result.ok) {
    const issues = validateSemantics(result.value);
    assert.ok(issues.some((i) => i.path === "/steps/0/actor"));
  }
});

test("rejects unknown actor on step", () => {
  const result = validateTestIR({
    id: "bad-actor-ref",
    version: 1,
    platform: "web",
    actors: [{ id: "a" }],
    steps: [{ id: "s", action: "wait", actor: "ghost" }],
    assertions: [{ type: "ui", oracle: "human-approved", contains: "done ok" }],
  });
  assert.equal(result.ok, true);
  if (result.ok) {
    const issues = validateSemantics(result.value);
    assert.ok(issues.some((i) => /unknown actor/.test(i.message)));
  }
});

test("rejects duplicate actor id", () => {
  const result = validateTestIR({
    id: "dup-actors",
    version: 1,
    platform: "web",
    actors: [{ id: "a" }, { id: "a" }],
    steps: [{ id: "s", action: "wait" }],
    assertions: [{ type: "ui", oracle: "human-approved", contains: "done ok" }],
  });
  assert.equal(result.ok, true);
  if (result.ok) {
    const issues = validateSemantics(result.value);
    assert.ok(issues.some((i) => /duplicate actor id/.test(i.message)));
  }
});

test("rejects actor baseUrl and baseUrlRef together", () => {
  const result = validateTestIR({
    id: "actor-url-both",
    version: 1,
    platform: "web",
    actors: [
      {
        id: "a",
        baseUrl: "http://127.0.0.1:1",
        baseUrlRef: "staging-console",
      },
    ],
    steps: [{ id: "s", action: "wait" }],
    assertions: [{ type: "ui", oracle: "human-approved", contains: "done ok" }],
  });
  assert.equal(result.ok, false);
});

test("accepts policy.allowMutation boolean and round-trips", () => {
  const doc = {
    id: "allow-mutation",
    version: 1,
    platform: "web",
    policy: { allowMutation: true },
    steps: [{ id: "open", action: "navigate", path: "/" }],
    assertions: [{ type: "ui", oracle: "human-approved", contains: "ok" }],
  };
  const result = validateTestIR(doc);
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.value.policy?.allowMutation, true);
    assert.deepEqual(validateSemantics(result.value), []);
  }
});

test("rejects policy.allowMutation when not a boolean", () => {
  const result = validateTestIR({
    id: "bad-allow-mutation",
    version: 1,
    platform: "web",
    policy: { allowMutation: "yes" },
    steps: [{ id: "open", action: "navigate", path: "/" }],
    assertions: [{ type: "ui", oracle: "human-approved", contains: "ok" }],
  });
  assert.equal(result.ok, false);
});

test("single-actor IR without actors unchanged", () => {
  const doc = JSON.parse(readFileSync(join(fixturesDir, "user-create-duplicate-email.json"), "utf8"));
  const result = validateTestIR(doc);
  assert.equal(result.ok, true);
  if (result.ok) assert.deepEqual(validateSemantics(result.value), []);
});

test("accepts frame selectors on steps and assertions", () => {
  const result = validateTestIR({
    id: "frame-ir",
    version: 1,
    platform: "web",
    steps: [
      { id: "open", action: "navigate", path: "/" },
      { id: "fill", action: "fill", frame: 'iframe[name="inner"]', target: { placeholder: "搜索" }, value: "x" },
    ],
    assertions: [
      { id: "ok", type: "ui", frame: 'iframe[name="inner"]', contains: "done ok", oracle: "human-approved" },
    ],
  });
  assert.equal(result.ok, true);
});

test("the explicit read-only policy cannot also request mutation", () => {
  const valid = (policy: object) => validateTestIR({
    id: "passive", version: 1, platform: "web", policy,
    steps: [{ id: "start", action: "navigate", path: "/" }],
    assertions: [{ type: "ui", target: { testId: "table" }, oracle: "human-approved" }],
  }).ok;
  assert.equal(valid({ readOnlyNetwork: true }), true);
  assert.equal(valid({ readOnlyNetwork: true, allowMutation: false }), true);
  assert.equal(valid({ readOnlyNetwork: true, allowMutation: true }), false);
  assert.equal(valid({ readOnlyNetwork: "true" }), false);
  assert.equal(valid({ guardNavigation: true }), true);
  assert.equal(valid({ guardNavigation: "false" }), false);
});

test("listRecords requires a supported container and a strong UI count", () => {
  const input = {
    id: "visible-records",
    version: 1,
    platform: "web",
    steps: [{ id: "open", action: "navigate", path: "/" }],
  };
  const valid = { type: "ui", listRecords: true, minCount: 2, target: { role: "table" }, oracle: "human-approved" };
  assert.equal(validateTestIR({ ...input, assertions: [valid] }).ok, true);
  for (const changes of [
    { target: undefined }, { target: { role: "row" } }, { minCount: 1 },
    { minCount: undefined }, { type: "api" }, { provider: "custom-ui" }, { contains: "record" },
  ]) {
    assert.equal(validateTestIR({ ...input, assertions: [{ ...valid, ...changes }] }).ok, false, JSON.stringify(changes));
  }
});

test("search evidence requires a record scope and the predicates for its result mode", () => {
  const target = { role: "table", testId: "results" };
  const before = { action: "wait", id: "baseline", target, recordTexts: ["Alpha", "Beta"] };
  const match = { type: "ui", oracle: "human-approved", target, searchResults: "match", contains: "Alpha", notContains: "Beta" };
  const empty = { type: "ui", oracle: "human-approved", target, searchResults: "empty", notContains: "Alpha" };
  const validate = (step: object, assertion: object) =>
    validateTestIR({ id: "search", version: 1, platform: "web", steps: [step], assertions: [assertion] }).ok;
  assert.equal(validate(before, match), true);
  assert.equal(validate(before, empty), true);
  assert.equal(validate({ ...before, action: "click" }, match), false);
  assert.equal(validate({ ...before, recordTexts: ["Alpha", "Alpha"] }, match), false);
  assert.equal(validate({ ...before, target: { role: "row" } }, match), false);
  assert.equal(validate(before, { ...match, target: { testId: "results" } }), false);
  assert.equal(validate(before, { ...match, notContains: " " }), false);
  assert.equal(validate(before, { ...empty, contains: "Alpha" }), false);
  assert.equal(validate(before, { ...empty, provider: "captured-http" }), false);
});
