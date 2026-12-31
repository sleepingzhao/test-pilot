import { chromium, type Browser, type Page } from "playwright";
import { realBaseUrl } from "./run-env.js";
import { realLoginProfileFromEnv, type RealLoginProfile } from "./real-login-profile.js";

export type RealPageHandle = { browser: Browser; page: Page };

export type RealAccount = "primary" | "alt";

const REAL_ACCOUNT_ENV: Record<RealAccount, { enterprise: string; user: string; password: string }> = {
  primary: {
    enterprise: "TESTPILOT_ENV_REAL_ENTERPRISE_ID",
    user: "TESTPILOT_ENV_REAL_USER_ID",
    password: "TESTPILOT_ENV_REAL_PASSWORD",
  },
  alt: {
    enterprise: "TESTPILOT_ENV_REAL_ALT_ENTERPRISE_ID",
    user: "TESTPILOT_ENV_REAL_ALT_USER_ID",
    password: "TESTPILOT_ENV_REAL_ALT_PASSWORD",
  },
};

function sameOriginAs(url: string, configured: string): boolean {
  if (!configured.trim()) return false;
  try {
    return new URL(url).origin === new URL(configured).origin;
  } catch {
    return false;
  }
}

export function isRealTarget(baseUrl: string): boolean {
  if (!baseUrl.trim()) return false;
  return sameOriginAs(baseUrl, realBaseUrl());
}

export function realLoginConfig(
  account: RealAccount = "primary",
): { enterpriseId: string; userId: string; password: string } | null {
  const keys = REAL_ACCOUNT_ENV[account];
  const enterpriseId = process.env[keys.enterprise]?.trim();
  const userId = process.env[keys.user]?.trim();
  const password = process.env[keys.password]?.trim();
  if (!enterpriseId || !userId || !password) return null;
  return { enterpriseId, userId, password };
}

function configuredRealSecrets(): string[] {
  return Object.values(REAL_ACCOUNT_ENV)
    .flatMap((keys) => [process.env[keys.enterprise], process.env[keys.user], process.env[keys.password]])
    .map((value) => value?.trim())
    .filter((value): value is string => Boolean(value));
}

export function redactRealCredentialHints(text: string): string {
  let out = text;
  for (const secret of configuredRealSecrets()) {
    if (secret.length >= 2) out = out.split(secret).join("[REDACTED]");
  }
  return out;
}

function formatLoginPageExcerpt(body: string): string {
  const normalized = body.replace(/\s+/g, " ").trim();
  const excerpt = redactRealCredentialHints(normalized).slice(0, 200);
  return excerpt || "页面未返回可读文本";
}

/**
 * Enterprise account login for the configured real environment. Credentials are
 * read from TESTPILOT_ENV_REAL_* (or TESTPILOT_ENV_REAL_ALT_* for the alt account)
 * only; they are not logged or written to artifacts.
 */
export async function loginRealPage(
  page: Page,
  baseUrl: string,
  account: RealAccount = "primary",
): Promise<void> {
  const config = realLoginConfig(account);
  if (!config) {
    const keys = REAL_ACCOUNT_ENV[account];
    throw new Error(
      `真实环境需要 ${keys.enterprise} / ${keys.user} / ${keys.password}`,
    );
  }
  const { enterpriseId, userId, password } = config;

  const profile = realLoginProfileFromEnv();
  await page.goto(baseUrl, { waitUntil: "domcontentloaded", timeout: 45_000 });
  const state = await waitForLoginOrApp(page, profile, baseUrl);
  if (state === "timeout") {
    throw new Error("真实环境登录页未出现（可能需要配置 TESTPILOT_REAL_LOGIN_PROFILE_JSON）");
  }
  if (state === "login") {
    const passwordField = await firstVisible(page, [profile.passwordField ?? 'input[type="password"]']);
    if (!passwordField) throw new Error("真实环境登录页未找到密码输入框");
    const checkOrigin = () => {
      if (!sameOriginAs(page.url(), baseUrl)) throw new Error("真实环境登录表单不在配置的站点内");
    };
    checkOrigin();
    if (profile.tenantField) {
      const tenant = await firstVisible(page, [profile.tenantField]);
      if (!tenant) throw new Error("真实环境登录页未找到企业输入框");
      await tenant.fill(enterpriseId);
    }
    const user = profile.userField
      ? await firstVisible(page, [profile.userField])
      : await genericUserField(page);
    if (!user) throw new Error("真实环境登录页未找到账号输入框");
    checkOrigin();
    await user.fill(userId);
    checkOrigin();
    await passwordField.fill(password);
    if (profile.consentSelector) {
      const consent = page.locator(profile.consentSelector).filter({ visible: true });
      await consent.waitFor({ timeout: 4_000 });
      if (!await consent.isChecked().catch(() => false)) await consent.click({ timeout: 2_000 });
    } else {
      await checkConsent(page);
    }

    checkOrigin();
    if (!(await clickLogin(page, profile))) {
      throw new Error("真实环境登录按钮不可用");
    }
    try {
      if (await waitForLoginOrApp(page, profile, baseUrl, true) !== "app") throw new Error();
    } catch {
      const body = await page.locator("body").innerText().catch(() => "");
      throw new Error(`真实环境登录未完成：${formatLoginPageExcerpt(body)}`);
    }
  }
}

async function firstVisible(page: Page, selectors: string[]) {
  for (const selector of selectors) {
    const locator = page.locator(selector);
    const count = Math.min(await locator.count().catch(() => 0), 5);
    for (let index = 0; index < count; index += 1) {
      const candidate = locator.nth(index);
      if (await candidate.isVisible().catch(() => false)) return candidate;
    }
  }
  return undefined;
}

const AUTH_ROUTE = /(?:^|\/)(?:login|sign[-_]?in|oauth2?|auth)(?:\/|$|[?#])/i;

/** Keep polling through redirects, hydration and transient empty shells. Never type into a foreign form. */
async function waitForLoginOrApp(page: Page, profile: RealLoginProfile, baseUrl: string, submitted = false):
  Promise<"login" | "app" | "timeout"> {
  const deadline = Date.now() + (submitted ? 30_000 : 15_000);
  let candidate = "";
  let stableSince = 0;
  let switched = "";
  while (Date.now() < deadline) {
    const current = page.url();
    if (sameOriginAs(current, baseUrl)) {
      const url = new URL(current);
      const authRoute = AUTH_ROUTE.test(url.pathname) || AUTH_ROUTE.test(url.hash);
      const password = await firstVisible(page, [profile.passwordField ?? 'input[type="password"]']);
      const tenantReady = !profile.tenantField || !!await firstVisible(page, [profile.tenantField]);
      if (!submitted && profile.enterpriseTabText && switched !== current && (authRoute || !tenantReady || !password)) {
        const tab = page.getByText(profile.enterpriseTabText, { exact: true }).filter({ visible: true });
        if (await tab.count() === 1 && await tab.click({ timeout: 1_500 }).then(() => true, () => false)) {
          switched = current;
          continue;
        }
      }
      if (!submitted && password && tenantReady && page.url() === current) {
        const user = profile.userField ? await firstVisible(page, [profile.userField]) : await genericUserField(page);
        if (user) return "login";
      }
      const app = !password && (profile.readySelector
        ? !!await firstVisible(page, [profile.readySelector])
        : !authRoute && await page.evaluate(`Boolean(document.body?.innerText?.trim() ||
            document.querySelector('main, [role="main"], nav, [role="navigation"]'))`).catch(() => false));
      if (app && page.url() === current) {
        if (candidate !== current) {
          candidate = current;
          stableSince = Date.now();
        }
        // Explicit app markers are authoritative. A generic landing page needs
        // a longer observation period before a delayed login redirect can be ruled out.
        if (profile.readySelector || Date.now() - stableSince >= (submitted ? 220 : 2_500)) return "app";
      } else candidate = "";
    } else candidate = "";
    await page.waitForTimeout(100);
  }
  return "timeout";
}

async function genericUserField(page: Page) {
  return firstVisible(page, [
    'input[type="text"]',
    'input[type="tel"]',
    'input[type="email"]',
    'input:not([type="password"])',
  ]);
}

/**
 * Launch a browser and log into the real environment. The caller owns the browser.
 */
export async function openRealPage(baseUrl: string): Promise<RealPageHandle> {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1365, height: 900 } });
    await loginRealPage(page, baseUrl);
    return { browser, page };
  } catch (err) {
    await browser.close().catch(() => undefined);
    throw err;
  }
}

async function checkConsent(page: Page): Promise<void> {
  const unchecked = page
    .locator('button[role="checkbox"][aria-checked="false"]')
    .filter({ visible: true })
    .first();
  if (await unchecked.isVisible().catch(() => false)) {
    await unchecked.click({ timeout: 2_000 }).catch(() => undefined);
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function clickLogin(page: Page, profile: RealLoginProfile): Promise<boolean> {
  const name = profile.submitText ? new RegExp(`^${escapeRegExp(profile.submitText)}$`) : /登录|login|sign\s?in/i;
  const button = page.getByRole("button", { name }).filter({ visible: true }).first();
  try {
    await button.click({ timeout: 4_000 });
    return true;
  } catch {
    return false;
  }
}
