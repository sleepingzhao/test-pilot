import type { Locator } from "playwright";

// A conservative exclusion for discovery and learned click actions. A server-side read-only
// account is still required if GET endpoints themselves can mutate business data.
const UNSAFE = /(?:注销|退出|移除|删除|上传|保存|发送|提交|发布|导出|购买|付款|清空|创建|新建|添加|编辑|(?:^|[\W_])(?:logout|sign[-_ ]?out|delete|remove|destroy|clear|save|send|submit|export|pay|purchase|upload|create|edit|add|new|reset|download|publish|unsubscribe)(?:[\W_]|$))/i;

// Calendars and communication apps often put live actions in the same
// sidebar as history views. Only reviewed business cases should trigger them.
const LIVE_ACTION = /(?:快速|即时|发起|开启|开始|加入|预约|结束|退出|取消)(?:视频|语音|在线)?(?:会议|通话|直播)|邀请(?:成员|参会)|拨打|(?:^|[\W_])(?:meet[-_ ]?now|(?:instant|quick|join|schedule|start|end|leave)[-_ ]?(?:a[-_ ]?)?(?:meeting|call|livestream)|invite)(?:[\W_]|$)/i;

export function isUnsafeNavigation(value: string): boolean {
  return UNSAFE.test(value) || LIVE_ACTION.test(value);
}

export function withinNavigationRoot(url: URL, root: URL): boolean {
  const prefix = root.pathname.replace(/\/+$/, "");
  try {
    return url.origin === root.origin && !url.username && !url.password &&
      (url.pathname === prefix || url.pathname.startsWith(prefix + "/")) &&
      !isUnsafeNavigation(decodeURIComponent(url.pathname + url.hash));
  } catch { return false; }
}

type ActionElement = {
  closest(selector: string): ActionElement | null;
  hasAttribute(name: string): boolean;
  getAttribute(name: string): string | null;
  innerText?: string;
  href?: string;
  form?: unknown;
  target?: string;
};

/** Re-check live markup on replay. A former view switch can become a form submission. */
export async function assertReadOnlyClick(locator: Locator, root: URL): Promise<void> {
  const live = await locator.evaluate(node => {
    const el = node as unknown as ActionElement;
    const link = el.closest("a[href]");
    return {
      labels: [el.getAttribute("aria-label"), el.innerText, el.getAttribute("title"), el.getAttribute("data-testid")],
      href: link && link.href,
      blocked: Boolean(el.closest("form") || el.form || link?.hasAttribute("download") ||
        (link?.target && link.target !== "_self"))
    };
  }, undefined, { timeout: 4000 });
  if (live.blocked || live.labels.some(label => label && isUnsafeNavigation(label)) ||
      (live.href && !withinNavigationRoot(new URL(live.href), root))) {
    throw new Error("只读模式：已阻止可能提交表单、修改数据或离开测试范围的点击");
  }
}
