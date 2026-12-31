#!/usr/bin/env node
/** One invocation = one job. A lost connection must never resubmit a potentially mutating batch. */
import { parseArgs } from "node:util";
import { setTimeout as delay } from "node:timers/promises";

const usage = `pnpm -s autopilot --target demo|pilot|real|custom [--url URL] [--mode auto|replay|refresh]
                  [--no-llm] [--preview] [--json] [--timeout SECONDS]
pnpm -s autopilot --job JOB_ID [--json] [--timeout SECONDS]

默认连接 http://127.0.0.1:8787，可用 TESTPILOT_API_URL 和 TESTPILOT_API_TOKEN 配置。
--preview 仅查看范围。已批准用例按原策略执行，可能写入业务数据。
--timeout 只限制等待时间，超时不会终止服务端批次。
退出码 0 通过或预览成功，1 回归失败，2 参数或运行异常，3 待审阅或无可执行用例。`;

function client() {
  const url = new URL(process.env.TESTPILOT_API_URL || "http://127.0.0.1:8787");
  const local = /^(localhost|127(?:\.\d+){3}|\[::1\])$/.test(url.hostname);
  if (url.username || url.password || url.search || url.hash || url.pathname !== "/" ||
      !(url.protocol === "https:" || (local && url.protocol === "http:"))) {
    throw new Error("TESTPILOT_API_URL 需为回环 HTTP 或 HTTPS 服务地址，不含路径、凭据和参数");
  }
  const token = process.env.TESTPILOT_API_TOKEN?.trim();
  return async (path, body, timeout = 15000) => {
    let response;
    try {
      response = await fetch(url.origin + "/api/autopilot/" + path, {
        method: body ? "POST" : "GET", redirect: "error",
        signal: AbortSignal.timeout(Math.min(timeout, 15000)),
        headers: {
          ...(body ? { "content-type": "application/json" } : {}),
          ...(token ? { "X-TestPilot-Token": token } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    } catch {
      throw new Error("无法连接 TestPilot。请检查 pnpm start、服务地址和运行进度");
    }
    const data = await response.json().catch(() => null);
    if (!response.ok || !data) {
      const reason = response.status === 401 ? "请检查 TESTPILOT_API_TOKEN" :
        response.status === 409 ? "该站点已有任务在运行" :
        response.status === 404 ? "未找到任务或自主测试接口" :
        response.status === 400 && data?.error ? data.error : "请求未完成";
      throw new Error("HTTP " + response.status + " " + reason +
        (validId(data?.jobId) ? "，可用 --job " + data.jobId + " 查询" : ""));
    }
    return data;
  };
}

const validId = id => typeof id === "string" && /^auto_[0-9a-f]{32}$/.test(id);
const args = process.argv.slice(2);
if (args[0] === "--") args.shift();
const json = args.includes("--json");
let jobId;

async function main() {
  const { values: opt } = parseArgs({ args, options: {
    target: { type: "string" }, url: { type: "string" }, mode: { type: "string" },
    "no-llm": { type: "boolean" }, preview: { type: "boolean" }, json: { type: "boolean" },
    timeout: { type: "string" }, job: { type: "string" }, help: { type: "boolean", short: "h" },
  } });
  if (opt.help) { console.log(usage); return 0; }
  const timeout = Number(opt.timeout ?? 3600);
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 86400) throw new Error("--timeout 需为 1 到 86400 秒");
  const api = client();
  if (opt.job !== undefined) {
    if (!validId(opt.job) || opt.target || opt.url || opt.mode || opt.preview || opt["no-llm"]) {
      throw new Error("--job 需要有效的任务编号，且不能与启动参数一起使用");
    }
    jobId = opt.job;
  } else {
    if (!["demo","pilot","real","custom"].includes(opt.target)) throw new Error("请用 --target 明确指定环境");
    if ((opt.target === "custom") !== (opt.url !== undefined) || opt.url === "") {
      throw new Error("只有 --target custom 需要 --url 指定入口");
    }
    const mode = opt.mode ?? "auto";
    if (!["auto","replay","refresh"].includes(mode)) throw new Error("不支持该运行方式，请检查 --mode");
    const body = { target: opt.target, customUrl: opt.url, mode, llm: !opt["no-llm"] && mode !== "replay" };
    if (opt.preview) {
      const info = await api("preview", body);
      console.log(json ? JSON.stringify(info) :
        `${info.url}\n已批准 ${info.approved}，阻塞 ${info.blocked}，已知页面 ${info.knownPages}，套件草稿 ${info.drafts}\n` +
        `补测${info.network === "application" ? "允许正常应用请求" : "只读"}，自动批准${info.autoApprove ? "已开启" : "已关闭"}，模型${body.llm && info.llmAvailable ? "可用" : "未启用"}`);
      return 0;
    }
    const result = await api("jobs", body);
    if (!validId(result.jobId)) throw new Error("服务未返回有效任务编号");
    jobId = result.jobId;
  }
  if (!json) console.error("任务 " + jobId);
  const deadline = Date.now() + timeout * 1000;
  let progress;
  while (Date.now() < deadline) {
    const job = await api("jobs/" + jobId, undefined, Math.max(1, deadline - Date.now()));
    if (job.id !== jobId) throw new Error("任务编号不匹配");
    if (job.status === "running") {
      const line = job.stage + " · 回归 " + job.regression.completed + "/" + job.regression.total +
        " · 试跑 " + job.trials.length + "/" + job.trialTotal;
      if (!json && progress !== line) console.error(line);
      progress = line;
      await delay(Math.max(0, Math.min(700, deadline - Date.now())));
      continue;
    }
    if (job.status !== "completed") throw new Error(job.error || "任务中断");
    const code = { passed: 0, failed: 1, review: 3, empty: 3 }[job.outcome];
    if (typeof code !== "number") throw new Error("服务未返回有效的回归结论");
    if (json) console.log(JSON.stringify(job));
    else {
      const { regression: r, pages: p, analysis: a } = job;
      console.log(`${job.outcome}  回归 ${r.passed}/${r.total}，试跑 ${job.trials.length}，待审 ${job.draftIds.length}`);
      console.log(`随回归观察 ${p.observed}，额外探索 ${p.opened}，新增 ${p.added.length}，变化 ${p.changed.length}，待探索 ${p.pending}`);
      console.log(`模型分析 ${a.analyzed}，复用 ${a.reused}，消耗 ${a.tokens} tokens`);
      if (job.batchId) console.log("回归批次 " + job.batchId);
      for (const item of job.issues) {
        console.log([item.testId ?? item.route, item.reason, item.advice, item.runId].filter(Boolean).join(" · "));
      }
    }
    return code;
  }
  throw new Error("等待超时，后台任务仍可能在运行");
}

try {
  process.exitCode = await main();
} catch (error) {
  const message = error.code?.startsWith("ERR_PARSE_ARGS") ? "参数无效，请查看 --help" :
    error.code === "ERR_INVALID_URL" ? "TESTPILOT_API_URL 无效" : error.message;
  if (json) console.log(JSON.stringify({ error: message, jobId }));
  else console.error(message + (jobId ? "。可用 --job " + jobId + " 继续查询" : ""));
  process.exitCode = 2;
}
