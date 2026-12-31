import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import { chromium } from "playwright";
import { loginRealPage } from "./real-login.js";
import { realLoginProfileFromEnv } from "./real-login-profile.js";

const ENV_KEYS = [
  "TESTPILOT_REAL_LOGIN_PROFILE_JSON",
  "TESTPILOT_ENV_REAL_ENTERPRISE_ID",
  "TESTPILOT_ENV_REAL_USER_ID",
  "TESTPILOT_ENV_REAL_PASSWORD",
] as const;

function withEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const previous = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
  for (const key of ENV_KEYS) delete process.env[key];
  for (const [key, value] of Object.entries(vars)) {
    if (value !== undefined) process.env[key] = value;
  }
  return fn().finally(() => {
    for (const key of ENV_KEYS) {
      const value = previous.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

test("login profile parses the JSON adapter and rejects invalid shapes", () => {
  withEnv({ TESTPILOT_REAL_LOGIN_PROFILE_JSON: '{"submitText":"Sign in","passwordField":"#pw"}' }, async () => {
    assert.deepEqual(realLoginProfileFromEnv(), { submitText: "Sign in", passwordField: "#pw" });
  });
  withEnv({ TESTPILOT_REAL_LOGIN_PROFILE_JSON: "not-json" }, async () => {
    assert.throws(() => realLoginProfileFromEnv(), /JSON/);
  });
  withEnv({ TESTPILOT_REAL_LOGIN_PROFILE_JSON: '{"tenantField":5}' }, async () => {
    assert.throws(() => realLoginProfileFromEnv(), /tenantField/);
  });
});

async function loginServer(fields: "generic" | "configured") {
  const seen: string[] = [];
  const server = createServer((req, res) => {
    void (async () => {
      if ((req.url ?? "/") === "/login" && req.method === "POST") {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        seen.push(Buffer.concat(chunks).toString("utf8"));
        res.writeHead(302, { location: "/app", "set-cookie": "session=ok; Path=/" });
        res.end();
        return;
      }
      if ((req.url ?? "/") === "/app") {
        res.writeHead(200, { "content-type": "text/html" });
        res.end("<h1>登录成功</h1>");
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(
        fields === "generic"
          ? '<form method="POST" action="/login"><input type="text" name="account" /><input type="password" name="password" /><button type="submit">登录</button></form>'
          : '<form method="POST" action="/login"><input name="tenantCode" /><input name="userCode" /><input type="password" name="password" /><button type="submit">登录</button></form>',
      );
    })();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as { port: number }).port;
  return { server, baseUrl: `http://127.0.0.1:${port}`, seen };
}

test("generic login works without a site-specific profile", async () => {
  const { server, baseUrl, seen } = await loginServer("generic");
  const browser = await chromium.launch({ headless: true });
  try {
    await withEnv(
      {
        TESTPILOT_ENV_REAL_ENTERPRISE_ID: "ACME",
        TESTPILOT_ENV_REAL_USER_ID: "user01",
        TESTPILOT_ENV_REAL_PASSWORD: "secret",
      },
      async () => {
        const page = await browser.newPage();
        await loginRealPage(page, baseUrl);
        assert.match(page.url(), /\/app$/);
      },
    );
    assert.equal(seen.length, 1);
    assert.match(seen[0]!, /user01/);
  } finally {
    await browser.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("an async enterprise login waits for the right tab, ready marker and enabled submit", async t => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  let typedOnWrongForm = false;
  await page.route("http://auth.test/**", route => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/wrong") typedOnWrongForm = true;
    return route.fulfill({ contentType: "text/html; charset=utf-8", body: path === "/" ?
      '<main>正在启动</main><script>setTimeout(()=>location.href="/login",160)</script>' :
      `<button onclick="openEnterprise()">企业账号</button>
      <div id="panel"><input oninput="fetch('/wrong')"><input type="password" oninput="fetch('/wrong')"></div>
      <template id="fields">
        <input id="tenant"><input id="user"><input id="pw" type="password">
        <input type="checkbox" id="policy" checked>
        <button id="submit" disabled onclick="submitLogin()">Continue</button>
      </template>
      <script>
        function openEnterprise() {
          setTimeout(() => {
            panel.innerHTML = fields.innerHTML;
            setTimeout(() => submit.disabled = false, 250);
          }, 140);
        }
        function submitLogin() {
          if (tenant.value !== 'ACME' || user.value !== 'user01' || pw.value !== 'secret' || !policy.checked) return;
          panel.innerHTML = "Checking...";
          setTimeout(() => panel.innerHTML = '<h1 id="workspace">Workspace</h1>', 250);
        }
      </script>` });
  });
  await withEnv({
    TESTPILOT_ENV_REAL_ENTERPRISE_ID: "ACME",
    TESTPILOT_ENV_REAL_USER_ID: "user01",
    TESTPILOT_ENV_REAL_PASSWORD: "secret",
    TESTPILOT_REAL_LOGIN_PROFILE_JSON: JSON.stringify({
      enterpriseTabText: "企业账号", tenantField: "#tenant", userField: "#user", passwordField: "#pw",
      submitText: "Continue", consentSelector: "#policy", readySelector: "#workspace",
    }),
  }, async () => {
    await loginRealPage(page, "http://auth.test");
    assert.equal(await page.getByRole("heading", { name: "Workspace" }).isVisible(), true);
    assert.equal(typedOnWrongForm, false);
  });
});

test("login never submits a different action when the specified button is missing", async t => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route("http://auth.test/**", route => route.fulfill({
    contentType: "text/html", body: '<input type="text"><input type="password">' +
      '<button onclick="document.body.textContent=\'wrong action\'">Forgot password</button>',
  }));
  await withEnv({
    TESTPILOT_ENV_REAL_ENTERPRISE_ID: "ACME", TESTPILOT_ENV_REAL_USER_ID: "user01",
    TESTPILOT_ENV_REAL_PASSWORD: "secret",
    TESTPILOT_REAL_LOGIN_PROFILE_JSON: JSON.stringify({ submitText: "Continue" }),
  }, async () => {
    await assert.rejects(loginRealPage(page, "http://auth.test"), /登录按钮不可用/);
    assert.equal(await page.getByRole("button", { name: "Forgot password" }).isVisible(), true);
  });
});

test("configured login profile fills tenant and user fields", async () => {
  const { server, baseUrl, seen } = await loginServer("configured");
  const browser = await chromium.launch({ headless: true });
  try {
    await withEnv(
      {
        TESTPILOT_ENV_REAL_ENTERPRISE_ID: "ACME",
        TESTPILOT_ENV_REAL_USER_ID: "user01",
        TESTPILOT_ENV_REAL_PASSWORD: "secret",
        TESTPILOT_REAL_LOGIN_PROFILE_JSON: JSON.stringify({
          tenantField: 'input[name="tenantCode"]',
          userField: 'input[name="userCode"]',
          passwordField: 'input[name="password"]',
          submitText: "登录",
        }),
      },
      async () => {
        const page = await browser.newPage();
        await loginRealPage(page, baseUrl);
        assert.match(page.url(), /\/app$/);
      },
    );
    assert.match(seen[0] ?? "", /tenantCode=ACME/);
    assert.match(seen[0] ?? "", /userCode=user01/);
  } finally {
    await browser.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
