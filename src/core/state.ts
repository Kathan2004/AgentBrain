export const SCHEMA_VERSION = "0.1" as const;

export const TASK_STATUSES = [
  "idle",
  "running",
  "checkpoint",
  "handoff",
  "review",
  "blocked",
  "failed",
  "done",
] as const;

export type TaskStatus = (typeof TASK_STATUSES)[number];

export function isTaskStatus(value: string): value is TaskStatus {
  return (TASK_STATUSES as readonly string[]).includes(value);
}

export interface AgentRef {
  id: string;
  sessionId?: string;
}

export interface TaskState {
  schemaVersion?: typeof SCHEMA_VERSION;
  id: string;
  objective: string;
  status: TaskStatus;
  createdAt?: string;
  updatedAt?: string;
  completed: string[];
  remaining: string[];
  decisions: string[];
  failures: string[];
  blockers?: string[];
  nextAction?: string;
  /** The agent currently (or most recently) working on the task. */
  agent?: AgentRef;
  /** Status changes, oldest first (capped): who moved the task where, and when. */
  events?: TaskEvent[];
  /** Set by `agentbrain worktree merge`: which branch tip was merged, so cleanup can trust it after a squash. */
  merged?: {
    branch: string; commit: string; at: string;
    /** Where the branch started, to show its changes later. */ base?: string;
    /** The commit on main the result landed as, and the files it changed. */ landed?: string; files?: string[];
  };
  /** Set while the task waits for review: who finished it, votes, AgentBrain's own checks, flags. */
  review?: ReviewState;
  /** An automated change gated like agent work: who made it, and the ref, commit or command it came from. */
  gated?: { by: string; ref?: string; sha: string; command?: string; at: string };
  /** Decisions on earlier submissions, oldest first. */
  reviews?: ReviewVerdict[];
  /** Tasks on other machines this one depends on; the brief shows their current state. */
  links?: { machine: string; task: string }[];
  /** The task this one was split from (set when an agent delegates part of its work). */
  parent?: string;
  /** Who asked for this task: the developer, or the agent that delegated it. */
  requestedBy?: string;
  /** The developer's own words behind a task an agent wrote the brief for. */
  request?: string;
  /** Worker selected by delegation and when it was selected. */
  delegatedTo?: { worker: string; at: string; /** The developer or an agent named the worker: autopilot stays on its platform. */ named?: boolean };
  /** Taken on for another machine: it is reviewed and merged there, never here. */
  forMachine?: string;
  /** When autopilot handed on a sent-back task: the `at` of the send-back event, so it happens once per send-back. */
  sentBackResumed?: string;
  /** When autopilot last retried a waiting task (retryWaiting): at most once every 5 minutes. */
  retriedAt?: string;
  /** Set when autopilot found no ready agent for this task: it waits until retryWaiting hands it on. */
  waitingSince?: string;
  /** The task's own Git worktree, when it has one (`agentbrain worktree add`). */
  worktree?: { path: string; branch: string; base: string };
}

export interface ReviewVote {
  agent: string;
  verdict: "approved" | "changes";
  notes?: string;
  at: string;
}

/** A command AgentBrain ran itself in the task's folder: evidence no agent can fake. */
export interface ReviewCheck {
  command: string;
  ok: boolean;
  exitCode: number | null;
  tail: string;
  ms: number;
  at: string;
}

/** Something an agent said that the evidence contradicts. */
export interface ReviewFlag {
  agent: string;
  kind: "no-change" | "false-claim" | "hallucination" | "dissent";
  text: string;
  at: string;
}

export interface ReviewState {
  worker: string;
  requestedAt: string;
  votes?: ReviewVote[];
  checks?: ReviewCheck[];
  flags?: ReviewFlag[];
  verifiedAt?: string;
  /** Claude Code sessions already asked to review this submission. */
  nudged?: string[];
  /** Another agent reviewing in the lead's place (the lead did the work, is out of quota, or stayed silent). */
  standIn?: { agent: string; at: string; why: string };
  /** Agents already asked to stand in for this submission (each gets one try). */
  standInsTried?: string[];
  /** When a stand-in was wanted but no agent could review. */
  standInWanted?: string;
  /** When AgentBrain started the lead's own review run for this submission. */
  leadAsked?: string;
  /**
   * Approved, but the main checkout has uncommitted changes in files this task
   * also changes: the approval stands and AgentBrain merges as soon as they're gone.
   */
  pendingMerge?: { by: string; notes?: string; at: string; why: string };
  /** What kind of change the result is (docs, comments, tests, code), and protected files it touches. */
  change?: { kind: "docs" | "comments" | "tests" | "code"; files: number; protected?: string[]; /** The changed files (up to 500). */ paths?: string[] };
  /** Focus reviewers already asked to review this submission. */
  focusAsked?: string[];
  /** Landed by the review rules, without a reviewer: why. */
  autoApproved?: string;
}

export interface ReviewVerdict {
  verdict: "approved" | "changes";
  /** "consensus", or who overrode it. */
  reviewer: string;
  worker?: string;
  notes?: string;
  votes?: ReviewVote[];
  checks?: ReviewCheck[];
  flags?: ReviewFlag[];
  at: string;
}

export interface TaskEvent {
  at: string;
  status: TaskStatus;
  agent?: string;
}

export interface AgentSessionState {
  schemaVersion: typeof SCHEMA_VERSION;
  agentId: string;
  sessionId: string;
  /** Task the session is working on now. */
  taskId: string;
  /** Every task this session has worked on (one MCP connection can move between tasks). */
  taskIds?: string[];
  startedAt: string;
  endedAt?: string;
  stopReason?: string;
  checkpointId?: string;
  /** Set for `run --headless` sessions, so live views can find and talk to them. */
  mode?: "headless";
  pid?: number;
  transcript?: string;
  /** Last time the agent was seen doing something (hooks, MCP calls). */
  lastSeenAt?: string;
  /** What an interactive session is doing now, as reported by its hooks. */
  activity?: "working" | "idle";
  /** Last thing the session did, for the control room. */
  lastAction?: string;
  /** The agent's latest stated reason, so the same one isn't recorded twice. */
  lastThought?: string;
}
