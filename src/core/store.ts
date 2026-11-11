import fs from "node:fs";
import path from "node:path";
import { recordActivity } from "./activity.js";
import { sendMessage } from "./messages.js";
import { checkpointsDir, brainDir, sessionFile, taskDir, tasksDir } from "./paths.js";
import type { AgentSessionState, TaskState } from "./state.js";

export interface AgentLimits {
  maxParallel?: number;
  maxRunMinutes?: number;
  dailyTasks?: number;
}

export interface ProjectState {
  schemaVersion: "0.1";
  initializedAt: string;
  activeTaskId?: string;
  /** Extra regexes (JavaScript syntax) whose matches are redacted from stored state. */
  redactPatterns?: string[];
  /** false: a stopped run waits for the developer instead of going to the next agent. */
  autopilot?: boolean;
  /** The name this machine shows to other machines (`agentbrain machines name`); a peer keeps the name its hub gave it. */
  machine?: string;
  /** Minutes without activity before a running task counts as stalled (default 10). */
  stallMinutes?: number;
  /** Routing preferences for `agentbrain route`: agent ids, best first / never suggest. */
  agents?: { prefer?: string[]; avoid?: string[] };
  /** Give every new task its own Git worktree (opt out per task with --no-worktree). */
  worktreeByDefault?: boolean;
  /** The lead agent: work by every other agent waits for its review before it is done. */
  lead?: string;
  /** A review council instead of a lead: members vote, weighted by reputation, and a quorum decides. */
  council?: { members: string[]; quorum?: number };
  /** The agent prompts are delegated to by default (console and control room). */
  worker?: string;
  /** Commands AgentBrain runs itself on every submitted result (e.g. "npm test"). */
  checks?: string[];
  /** Task ids waiting for `agentbrain queue run`, next first. */
  queue?: string[];
  /** "all": agents AgentBrain starts run without asking for approval (`agentbrain permissions all`). */
  permissions?: "all";
  /** Per-agent concurrency, timeout, and daily delegation limits. */
  limits?: Record<string, AgentLimits>;
  /**
   * Agents the developer marked as out of quota (`agentbrain limit`), for limits
   * AgentBrain can't see itself, like Copilot's inside VS Code. No `until`: until cleared.
   */
  outOfQuota?: Record<string, { at: string; until?: string }>;
  /** Review rules: kinds of change that land without a reviewer, and paths only the developer approves. */
  review?: { autoApprove?: ("docs" | "comments" | "tests" | "code")[]; protect?: string[] };
  /** Single-focus reviewers: agent id → the one concern it reviews every result for, optionally only under some paths. */
  focus?: Record<string, { area: string; paths?: string[] }>;
  /** Model tiers per platform: the lead model the platform's own id runs, and cheaper worker models (strongest first). */
  models?: Record<string, { lead?: string; workers?: { name: string; model: string }[] }>;
  /** Bot branches the control room fetches and gates every 10 minutes (agentbrain gate watch). */
  gate?: { remote?: string; match: string[] };
}

export function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // Write then rename so an interrupted write never leaves half a JSON file.
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, file);
}

export function readJson<T>(file: string): T {
  return JSON.parse(fs.readFileSync(file, "utf8")) as T;
}

export function initStore(cwd: string): void {
  fs.mkdirSync(tasksDir(cwd), { recursive: true });
  fs.mkdirSync(path.join(brainDir(cwd), "agents"), { recursive: true });

  // Runtime files that are personal to this machine never belong in Git.
  const ignore = path.join(brainDir(cwd), ".gitignore");
  const wanted = ["activity.jsonl", "ui.json", "ui.log", "reputation.json", "changesets.jsonl", "peers.json", "hub.json", "remote/"];
  const current = fs.existsSync(ignore) ? fs.readFileSync(ignore, "utf8") : "";
  const missing = wanted.filter((line) => !current.split("\n").includes(line));
  if (missing.length) fs.writeFileSync(ignore, `${current}${current && !current.endsWith("\n") ? "\n" : ""}${missing.join("\n")}\n`, "utf8");

  const projectFile = path.join(brainDir(cwd), "project.json");
  if (!fs.existsSync(projectFile)) {
    writeJson(projectFile, {
      schemaVersion: "0.1",
      initializedAt: new Date().toISOString(),
    } satisfies ProjectState);
  }
}

export function getProject(cwd: string): ProjectState {
  return readJson<ProjectState>(path.join(brainDir(cwd), "project.json"));
}

export function saveProject(cwd: string, project: ProjectState): void {
  writeJson(path.join(brainDir(cwd), "project.json"), project);
}

const MAX_EVENTS = 200;

/** `by` names who changed the status when it isn't the task's agent (a reviewer, or AgentBrain itself). */
export function saveTask(cwd: string, task: TaskState, by?: string): void {
  task.updatedAt = new Date().toISOString();
  // Record status changes (and changes of hands while running) wherever they come from.
  const file = path.join(taskDir(cwd, task.id), "task.json");
  const before = fs.existsSync(file) ? readJson<TaskState>(file) : null;
  if (!before || before.status !== task.status || (task.status === "running" && before.agent?.id !== task.agent?.id)) {
    const events = [...(before?.events ?? task.events ?? []), {
      at: task.updatedAt,
      status: task.status,
      ...(by ? { agent: by } : task.agent ? { agent: task.agent.id } : {}),
    }];
    task.events = events.slice(-MAX_EVENTS);
    // An agent that delegated this task hears when it is ready, stuck or handed back.
    if (before && before.status !== task.status && task.requestedBy && task.requestedBy !== "developer" &&
      ["review", "done", "handoff", "blocked", "failed"].includes(task.status)) {
      sendMessage(cwd, {
        from: "agentbrain",
        to: task.requestedBy,
        task: task.id,
        text: `The task you delegated, ${task.id} "${task.objective}", is now ${task.status}` +
          (task.status === "done" ? "." : task.status === "review" ? "; it is waiting for review." : `. ${task.nextAction ? `Next: ${task.nextAction}` : ""}`),
      });
    }
    if (before && before.status !== task.status) {
      const kind = task.status === "handoff" ? "handoff" : task.status === "review" ? "review" : "status";
      recordActivity(cwd, {
        agent: task.agent?.id ?? "developer",
        session: task.agent?.sessionId,
        task: task.id,
        kind,
        text: `${before.status} → ${task.status}: ${task.objective}`,
      });
    }
  } else {
    task.events = before.events ?? task.events;
  }
  writeJson(path.join(taskDir(cwd, task.id), "task.json"), task);
}

export function getTask(cwd: string, taskId: string): TaskState {
  if (!fs.existsSync(path.join(taskDir(cwd, taskId), "task.json"))) {
    throw new Error(`Task "${taskId}" not found.`);
  }
  return normalizeTask(readJson<TaskState>(path.join(taskDir(cwd, taskId), "task.json")));
}

/** Text of a list item some agent wrote as an object ({ text }, { decision, why }…) instead of a string. */
export function itemText(item: unknown): string {
  if (typeof item === "string") return item;
  if (item && typeof item === "object") {
    const o = item as Record<string, unknown>;
    const main = o.text ?? o.decision ?? o.step ?? o.item ?? o.description ?? o.title ?? o.what ?? o.failure ?? o.summary;
    const why = o.why ?? o.reason ?? o.rationale;
    if (typeof main === "string") return typeof why === "string" && why ? `${main} (${why})` : main;
    const strings = Object.values(o).filter((v): v is string => typeof v === "string");
    if (strings.length) return strings.join(" — ");
  }
  return String(item ?? "");
}

/** Older task files can hold objects where the lists hold text; read them as text. */
function normalizeTask(task: TaskState): TaskState {
  const t = task as unknown as Record<string, unknown>;
  for (const key of ["completed", "remaining", "decisions", "failures", "blockers", "fixed"]) {
    // "[object Object]" is what an object became when an older version saved it as text: nothing left to show.
    if (Array.isArray(t[key])) t[key] = (t[key] as unknown[]).map(itemText).filter((x) => x && x !== "[object Object]");
  }
  return task;
}

/** The active task's id, unless that task is done (closed or merged) or gone. */
export function openActiveTaskId(cwd: string): string | undefined {
  const id = getProject(cwd).activeTaskId;
  if (!id || !fs.existsSync(path.join(taskDir(cwd, id), "task.json"))) return undefined;
  return getTask(cwd, id).status === "done" ? undefined : id;
}

export function listTasks(cwd: string): TaskState[] {
  const dir = tasksDir(cwd);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && fs.existsSync(path.join(dir, e.name, "task.json")))
    .map((e) => getTask(cwd, e.name))
    .sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * Stores a checkpoint. IDs are `cp-<ms>`; if two land in the same millisecond
 * the ID is bumped (mutating `checkpoint`) so neither is overwritten.
 */
export function saveCheckpoint(cwd: string, taskId: string, checkpoint: { checkpointId: string }): string {
  const dir = checkpointsDir(cwd, taskId);
  let n = Number(checkpoint.checkpointId.slice(3));
  while (fs.existsSync(path.join(dir, `${checkpoint.checkpointId}.json`))) {
    checkpoint.checkpointId = `cp-${++n}`;
  }
  const file = path.join(dir, `${checkpoint.checkpointId}.json`);
  writeJson(file, checkpoint);
  return file;
}

export function saveSession(cwd: string, session: AgentSessionState): void {
  writeJson(sessionFile(cwd, session.agentId, session.sessionId), session);
}

export function getSession(cwd: string, agentId: string, sessionId: string): AgentSessionState | null {
  const file = sessionFile(cwd, agentId, sessionId);
  return fs.existsSync(file) ? readJson<AgentSessionState>(file) : null;
}

/** Finds a session by id across all agents. */
export function findSession(cwd: string, sessionId: string): AgentSessionState | null {
  return listSessions(cwd).find((s) => s.sessionId === sessionId) ?? null;
}

/** Is the process that runs a headless session still alive? */
export function sessionAlive(session: AgentSessionState): boolean {
  if (!session.pid || session.endedAt) return false;
  try {
    process.kill(session.pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Path of the newest handoff Markdown for a task, or null if none exists. */
export function latestHandoffFile(cwd: string, taskId: string): string | null {
  const dir = checkpointsDir(cwd, taskId);
  if (!fs.existsSync(dir)) return null;
  const latest = fs.readdirSync(dir)
    .filter((x) => x.endsWith(".md"))
    .sort()
    .at(-1);
  return latest ? path.join(dir, latest) : null;
}

export function listSessions(cwd: string): AgentSessionState[] {
  const agentsRoot = path.join(brainDir(cwd), "agents");
  if (!fs.existsSync(agentsRoot)) return [];
  const sessions: AgentSessionState[] = [];
  for (const agent of fs.readdirSync(agentsRoot, { withFileTypes: true })) {
    const dir = path.join(agentsRoot, agent.name, "sessions");
    if (!agent.isDirectory() || !fs.existsSync(dir)) continue;
    for (const file of fs.readdirSync(dir).filter((f) => f.endsWith(".json") && !f.endsWith(".mcp.json"))) {
      const session = readJson<AgentSessionState>(path.join(dir, file));
      // Anything else that ends up in the folder is not a session.
      if (session && typeof session.startedAt === "string" && session.sessionId) sessions.push(session);
    }
  }
  return sessions.sort((a, b) => a.startedAt.localeCompare(b.startedAt));
}
