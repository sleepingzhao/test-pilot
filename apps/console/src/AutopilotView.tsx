import { useEffect, useState } from "react";
import type { AutopilotJob, AutopilotMode, AutopilotPreview, AutopilotTarget } from "@testpilot/detect";
import { api, type StoredTest } from "./api";
import { failureKindLabel } from "./stepSummary";
import "./autopilot.css";

const modes = {
  auto: ["自主测试", "回放已批准用例，检查新增页面和控件，只为发现的缺口补测。"],
  replay: ["仅回归", "只执行已批准用例，跳过探测、补测与模型分析。"],
  refresh: ["重新扫描", "回放已批准用例，重新核对入口并更新页面记录。匹配原版本的草稿可重新试跑，已批准的断言保持不变。"],
} as const;
const environments = { demo: "练习环境", real: "真实环境", pilot: "业务试点", custom: "自定义地址" };
const outcomes = { passed: "回归通过", failed: "回归失败", review: "待处理", empty: "暂无可回归用例" };
const reasons = { regression: "回归失败", trial: "试跑异常", blocked: "未执行", discovery: "探索缺口" };
const sources = { rules: "规则建议", llm: "模型建议", memory: "复用建议" };
const settingsKey = "testpilot.autopilot.scope";
const preset = import.meta.env.VITE_TESTPILOT_REPLAY_TARGET;
export const replayTarget = preset === "demo" || preset === "pilot" || preset === "real" ? preset : undefined;

function routeLabels(paths: string[]) {
  const counts = new Map<string, number>();
  for (const path of paths) counts.set(path, (counts.get(path) ?? 0) + 1);
  return [...counts].map(([path, count]) => count > 1 ? path + "（" + count + " 个视图）" : path).join("、");
}

function rememberedScope(): { target: AutopilotTarget; customUrl: string } {
  if (replayTarget) return { target: replayTarget, customUrl: "" };
  try {
    const saved = JSON.parse(sessionStorage.getItem(settingsKey) ?? "null");
    if (saved && Object.hasOwn(environments, saved.target) && typeof saved.customUrl === "string") return saved;
  } catch { /* Storage is optional. */ }
  return { target: "demo", customUrl: "" };
}

type Props = {
  tests: StoredTest[];
  onRefresh: () => Promise<void>;
  onReview: (id: string) => void;
  onBatch: (id: string) => void;
  onRun: (id: string) => void;
};

function JobResult({ job, tests, onRun, onReview, onBatch }: Omit<Props, "onRefresh"> & { job: AutopilotJob }) {
  const { pages, regression, trials, analysis } = job;
  const running = job.status === "running";
  const lookup = new Map(tests.map(t => [t.id, t]));
  const title = (id?: string) => (id && lookup.get(id)?.title) || id;
  const approved = trials.filter(t => t.approved && t.status === "passed").length;
  const attempted = trials.filter(t => t.status !== "skipped").length;
  const finished = job.completedAt ?? job.startedAt;
  const duration = ((Date.parse(finished) - Date.parse(job.startedAt)) / 1000).toFixed(1);
  const pending = job.draftIds.filter(id => lookup.get(id)?.approvalStatus === "draft" && !trials.some(t => t.testId === id));
  const previous = new Map(job.previousTrials?.map(trial => [trial.testId, trial]));
  const replaying = regression.completed < regression.total;
  const testing = trials.length < job.trialTotal;
  const heading = running ? job.stage : job.outcome ? outcomes[job.outcome] : "运行中断";
  const model = analysis.state === "off" ? "模型分析已关闭" :
    analysis.state === "unconfigured" ? "未调用模型" : analysis.state === "fallback" ? "模型不可用，已保留规则建议" :
    analysis.analyzed ? "新分析 " + analysis.analyzed + " 项 · " + analysis.tokens + " tokens" : "本轮未调用模型";

  return <section className="ap-panel ap-report" aria-label="自主测试结果">
    <header className="ap-heading">
      <div aria-live="polite">
        <span className="ap-kicker">{modes[job.mode][0]} · {new Date(job.startedAt).toLocaleString()}</span>
        <h3 className={"ap-state " + (job.outcome ?? job.status)}>{heading}</h3>
      </div>
      {job.batchId && !running && <button className="btn btn-secondary" onClick={() => onBatch(job.batchId!)}>查看回归批次</button>}
    </header>
    {job.error && <p role="alert" className="ap-error">{job.error}</p>}
    {running && <progress aria-label={job.stage} max={replaying ? regression.total : job.trialTotal || 1}
      value={replaying ? regression.completed : testing ? trials.length : undefined} />}
    <div className="ap-metrics">
      <div><span>回归通过</span><strong>{regression.total ? regression.passed + " / " + regression.total : "—"}</strong>
        <small>{running ? "已执行 " + regression.completed + " 条" : "仅统计正式回归"}</small></div>
      <div><span>随回归观察</span><strong>{pages.observed} 页</strong><small>额外探索 {pages.opened} 次</small></div>
      <div><span>新发现 / 有变化</span><strong>{pages.added.length} / {pages.changed.length}</strong><small>待探索 {pages.pending} 项</small></div>
      <div><span>新试跑</span><strong>{attempted} 条</strong><small>已批准 {approved} 条</small></div>
    </div>
    <p className="ap-foot">{!running && <>耗时 {duration} 秒 · </>}{model}{analysis.reused > 0 && <> · 复用 {analysis.reused} 条诊断</>}</p>
    {!running && job.outcome === "empty" && <p className="ap-note">当前没有可执行的已批准用例。可以切换到自主测试，或先在用例页完成审阅。</p>}
    {pages.added.length + pages.changed.length > 0 && <details className="ap-routes">
      <summary>页面变化明细</summary>
      {pages.added.length > 0 && <p>新发现　{routeLabels(pages.added)}</p>}
      {pages.changed.length > 0 && <p>有变化　{routeLabels(pages.changed)}</p>}
    </details>}
    {job.issues.length > 0 && <div className="ap-group">
      <h4>需要关注 · {job.issues.length}</h4>
      {job.issues.map((issue, index) => <div key={index} className="ap-row">
        <div><b>{title(issue.testId) ?? issue.route}</b>
          <p className={issue.type === "regression" ? "ap-error" : "ap-warn"}>
            {reasons[issue.type]} · {failureKindLabel(issue.reason)}
          </p>
          {issue.advice && <p>{issue.source && sources[issue.source]} · {issue.advice}</p>}
        </div>
        <div className="ap-actions">
          {issue.runId && <button className="btn-small" onClick={() => onRun(issue.runId!)}>查看证据</button>}
          {issue.testId && <button className="btn-small" onClick={() => onReview(issue.testId!)}>审阅</button>}
        </div>
      </div>)}
    </div>}
    {trials.length > 0 && <div className="ap-group">
      <h4>试跑记录 · {trials.length}</h4>
      {trials.map(item => <div className="ap-row" key={item.testId}>
        <div><b>{title(item.testId)}</b>
          <p>{item.status === "skipped" ? "跳过" : item.status === "passed" ? "试跑通过" : "试跑未通过"}
            {item.approved ? " · 已加入回归" : item.note ? " · " + failureKindLabel(item.note.replace(/^试跑通过，/, "")) : " · 等待审阅"}</p>
        </div>
        <div className="ap-actions">
          {item.runId && <button className="btn-small" onClick={() => onRun(item.runId!)}>试跑证据</button>}
          <button className="btn-small" onClick={() => onReview(item.testId)}>审阅</button>
        </div>
      </div>)}
    </div>}
    {pending.length > 0 && <div className="ap-group">
      <h4>保留的草稿 · {pending.length}</h4>
      {pending.map(id => {
        const trial = previous.get(id);
        return <div className="ap-row" key={id}>
          <div><b>{title(id)}</b>
            <p>{trial ? trial.status === "passed" ? "上次试跑通过" : "上次试跑未通过" : "暂无当前版本的试跑证据"}</p>
          </div>
          <div className="ap-actions">
            {trial?.runId && <button className="btn-small" onClick={() => onRun(trial.runId!)}>上次试跑证据</button>}
            <button className="btn-small" onClick={() => onReview(id)}>审阅</button>
          </div>
        </div>;
      })}
    </div>}
  </section>;
}

export function AutopilotView(props: Props) {
  const [scope, setScope] = useState(rememberedScope);
  const [mode, setMode] = useState<AutopilotMode>(replayTarget ? "replay" : "auto");
  const [llm, setLlm] = useState(() => {
    try { return sessionStorage.getItem("testpilot.autopilot.llm") !== "off"; } catch { return true; }
  });
  const [preview, setPreview] = useState<AutopilotPreview>();
  const [job, setJob] = useState<AutopilotJob>();
  const [active, setActive] = useState<string>();
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  const { onRefresh } = props;
  const { target, customUrl } = scope;
  const busy = starting || !!active;

  useEffect(() => {
    if (busy || error) return;
    const abort = new AbortController();
    if (target === "custom" && !customUrl.trim()) return;
    const timer = setTimeout(() => {
      void api<AutopilotPreview>("/api/autopilot/preview", {
        method: "POST", body: JSON.stringify({ target, customUrl }), signal: abort.signal,
      }).then(data => {
        if (abort.signal.aborted) return;
        setPreview(data);
        try { sessionStorage.setItem(settingsKey, JSON.stringify({ target, customUrl: target === "custom" ? data.url : "" })); } catch { /* optional */ }
        setJob(data.lastJob);
        if (data.lastJob?.status === "running") setActive(data.lastJob.id);
      }).catch(err => { if (!abort.signal.aborted) setError(err.message); });
    }, target === "custom" ? 350 : 0);
    return () => { clearTimeout(timer); abort.abort(); };
  }, [target, customUrl, busy, reload, props.tests, error]);

  useEffect(() => {
    if (!active) return;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let attempts = 0;
    const poll = async () => {
      try {
        const result = await api<AutopilotJob>("/api/autopilot/jobs/" + active, { signal: abort.signal });
        if (abort.signal.aborted) return;
        attempts = 0;
        setJob(result);
        if (result.status === "running") timer = setTimeout(poll, 700);
        else {
          setActive(undefined);
          void onRefresh().catch(() => setError("结果已保存，请刷新用例列表。"));
        }
      } catch {
        if (abort.signal.aborted) return;
        if (++attempts < 3) timer = setTimeout(poll, 1500);
        else {
          setError("暂时无法读取运行状态。可重新连接查看进度。");
          setActive(undefined);
        }
      }
    };
    void poll();
    return () => { clearTimeout(timer); abort.abort(); };
  }, [active, onRefresh]);

  function choose(next: typeof scope) {
    setScope(next);
    setError("");
    setJob(undefined);
    setPreview(undefined);
  }

  async function start() {
    if (!preview || busy || error) return;
    setStarting(true);
    setError("");
    try {
      const result = await api<{ jobId: string }>("/api/autopilot/jobs", {
        method: "POST", body: JSON.stringify({ target, customUrl, mode, llm: llm && mode !== "replay" }),
      });
      setJob(undefined);
      setActive(result.jobId);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setStarting(false);
    }
  }

  return <section className="autopilot">
    <h2 className="section-title">自主测试</h2>
    <p className="section-lede">已有流程直接回放。发现新页面和控件时，自动补充检查并保留试跑证据。</p>
    <div className="ap-panel ap-setup">
      <div className="ap-setup-main">
        <div className="field">
          <label htmlFor="ap-target">测试环境</label>
          <select id="ap-target" value={target} disabled={busy}
            onChange={e => choose({ target: e.target.value as AutopilotTarget, customUrl: "" })}>
            {Object.entries(environments).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
          </select>
        </div>
        {target === "custom" && <div className="field">
          <label htmlFor="ap-url">系统入口</label>
          <input type="url" id="ap-url" placeholder="https://example.com/app/" value={customUrl} disabled={busy}
            onChange={e => choose({ target, customUrl: e.target.value })} />
          <small>仅检查该路径及其子路径。请使用允许列表中的地址，不含参数或登录信息。</small>
        </div>}
        <fieldset className="ap-mode" disabled={busy}>
          <legend>运行方式</legend>
          <div>{(Object.keys(modes) as AutopilotMode[]).map(id =>
            <label key={id}><input type="radio" name="ap-mode" checked={mode === id} onChange={() => setMode(id)} />
              <span>{modes[id][0]}</span></label>)}</div>
          <p>{modes[mode][1]}</p>
        </fieldset>
        {mode !== "replay" && (preview?.llmAvailable ?
          <label className="ap-toggle"><input type="checkbox" checked={llm} disabled={busy}
            onChange={e => {
              setLlm(e.target.checked);
              try { sessionStorage.setItem("testpilot.autopilot.llm", e.target.checked ? "on" : "off"); } catch { /* optional */ }
            }} />新失败由模型辅助诊断，相同问题复用建议</label> :
          <p className="ap-foot">未配置模型时，使用规则诊断。</p>)}
      </div>
      <aside className="ap-scope">
        <span className="ap-kicker">本次范围</span>
        <b>{preview?.url ?? environments[target]}</b>
        <dl>
          <div><dt>已批准回归</dt><dd>{preview?.approved ?? "—"} 条</dd></div>
          <div><dt>已知页面与视图</dt><dd>{preview?.knownPages ?? "—"} 个</dd></div>
          <div><dt>待审套件草稿</dt><dd>{preview?.drafts ?? "—"} 条</dd></div>
        </dl>
        {!!preview?.blocked && <p className="ap-warn">{preview.blocked} 条用例需要重新审批或补充配置。</p>}
        {mode !== "replay" && preview && <p className="ap-note">{preview.network === "application" ?
          "补测允许正常应用请求，包括 POST 查询和实时连接。请使用测试账号。" : "补测使用只读网络策略。"}</p>}
        {mode !== "replay" && <p className="ap-note">{preview?.autoApprove ?
          "已开启自动批准。新用例通过试跑和审批校验后加入回归。" :
          "新增检查试跑通过后等待审批。"}</p>}
        {preview?.mutationTestIds?.length ? <div className="ap-warn">
          <b>{preview.mutationTestIds.length} 条用例允许写入</b>
          {preview.mutationTestIds.map(id => {
            const test = props.tests.find(t => t.id === id);
            const cleanup = test?.ir.policy?.cleanup;
            return <div key={id}>{test?.title ?? id} · {!test ? "请核对清理策略" :
              cleanup === "always" ? "结束时尝试清理" : cleanup === "on-success" ? "成功后尝试清理" : "不自动清理"}</div>;
          })}
        </div> : <p className="ap-note">已批准用例按原策略执行，可能写入业务数据。</p>}
        <button className="btn btn-primary" disabled={!preview || busy || !!error || (mode === "replay" && !preview.approved)}
          onClick={() => void start()}>{busy ? "运行中…" : mode === "replay" ? "运行已批准回归" : mode === "refresh" ? "回归并重新扫描" : "开始自主测试"}</button>
      </aside>
    </div>
    {error && <div className="ap-error ap-alert" role="alert">{error}
      <button className="btn-small" onClick={() => { setError(""); setPreview(undefined); setReload(v => v + 1); }}>重新连接</button>
    </div>}
    {job && <JobResult {...props} job={job} />}
  </section>;
}
