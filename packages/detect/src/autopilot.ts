/** Shared console / service contract. Job summaries contain references, not captured page content. */
export type AutopilotTarget = "demo" | "custom" | "real" | "pilot";
export type AutopilotMode = "auto" | "replay" | "refresh";
export type AutopilotRequest = {
  target: AutopilotTarget;
  customUrl?: string;
  mode?: AutopilotMode;
  llm?: boolean;
};

export type AutopilotIssue = {
  type: "regression" | "trial" | "blocked" | "discovery";
  testId?: string;
  runId?: string;
  route?: string;
  reason: string;
  advice?: string;
  source?: "rules" | "llm" | "memory";
};

export type AutopilotTrial = {
  testId: string;
  runId?: string;
  route: string;
  status: "passed" | "failed" | "error" | "skipped";
  approved: boolean;
  note?: string;
};

export type AutopilotJob = {
  id: string;
  mode: AutopilotMode;
  target: AutopilotTarget;
  status: "running" | "completed" | "failed";
  outcome?: "passed" | "failed" | "review" | "empty";
  stage: string;
  startedAt: string;
  completedAt?: string;
  error?: string;
  batchId?: string;
  regression: { total: number; completed: number; passed: number };
  pages: {
    known: number;
    observed: number;
    opened: number;
    added: string[];
    changed: string[];
    pending: number;
  };
  trialTotal: number;
  trials: AutopilotTrial[];
  draftIds: string[];
  /** Prior evidence for an unchanged draft, never included in this job's test counts. */
  previousTrials?: Array<Pick<AutopilotTrial, "testId" | "runId" | "status">>;
  issues: AutopilotIssue[];
  analysis: {
    state: "off" | "unconfigured" | "idle" | "used" | "fallback";
    tokens: number;
    reused: number;
    analyzed: number;
  };
};

export type AutopilotPreview = {
  target: AutopilotTarget;
  network: "guarded" | "application";
  url: string;
  approved: number;
  mutationTestIds: string[];
  blocked: number;
  drafts: number;
  knownPages: number;
  autoApprove: boolean;
  llmAvailable: boolean;
  lastJob?: AutopilotJob;
};
