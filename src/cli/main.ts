#!/usr/bin/env node
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { findOnPath } from "../adapters/process.js";
import { ACP_AGENTS, BUILTIN_AGENTS, acpAgent, builtinAdapter, customAdapter } from "../adapters/registry.js";
import { TOOL_KINDS, type ToolKind } from "../adapters/acp.js";
import { requestStop, runHeadless, sendToSession, sessionControl } from "../core/headless.js";
import { routeTask } from "../core/routing.js";
import { awaitingResume } from "../core/rescue.js";
import { addToQueue, readQueue, removeFromQueue, shiftQueue, SETTLED, waitUntilSettled } from "../core/queue.js";
import { HOOK_ADAPTERS, handlePlatformHook, installHooksFor, uninstallAllHooks } from "../core/agenthooks.js";
import { runTui } from "../ui/tui.js";
import { runConsole } from "../ui/console.js";
import { MENTIONS, claudeBinary, codexBinary, delegate, listWorkers, planGoal } from "../core/delegate.js";
import { clearOutOfQuota, getLimits, markOutOfQuota, quotaReason, runTimeoutMinutes, setLimits, effectiveLimits } from "../core/limits.js";
import { printAgent, runPrint } from "../core/printrun.js";
import { localModel, ollamaModels, setLocalModel, setupLocalModel } from "../core/ollama.js";
import { connectConnector, detectConnectors, disconnectConnector } from "../core/connectors.js";
import { clearParentSession, findTool, selfCommand as platformSelf, gitBinary } from "../core/platform.js";
import { permissionMode, setPermissionMode } from "../core/permissions.js";
import { markRead, sendMessage, unreadFor } from "../core/messages.js";
import { deliverToChat } from "../core/delegate.js";
import {
  buildPrompt,
  closeSession,
  createTask,
  latestCheckpoint,
  resolveTaskId,
  takeOver,
  updateTask,
  useTask,
  writeCheckpoint,
} from "../core/actions.js";
import { CONNECT_TARGETS, connectAgents } from "../core/connect.js";
import { runDoctor } from "../core/doctor.js";
import { remainingFeedback, runMcpServer } from "../mcp/server.js";
import { installPostCommitHook, postCommit, uninstallPostCommitHook } from "../core/githooks.js";
import { brainDir, findRoot } from "../core/paths.js";
import { RULES_TARGETS, writeRules } from "../core/rules.js";
import { findSession, getProject, getTask, initStore, listSessions, listTasks, openActiveTaskId, saveProject, sessionAlive } from "../core/store.js";
import type { AgentRef, TaskState } from "../core/state.js";
import { describeActivity, taskActivity } from "../core/stall.js";
import { addWorktree, mergeWorktree, pruneWorktrees, removeWorktree, syncWorktree, taskWorkdir } from "../core/worktree.js";
import { auditFile, auditTrail, formatAudit, formatFileAudit } from "../core/audit.js";
import { fileHistory, formatHistory } from "../core/history.js";
import { FOCUS_WAIT_MINUTES, focusReviewers, setFocus } from "../core/focus.js";
import { allModels, ESCALATE_AFTER, platformModels, setModels } from "../core/models.js";
import { DEFAULT_BOT_BRANCHES, gateCommand, gateIncoming, gateRef, setGateWatch } from "../core/gate.js";
import { reviewRules, setReviewRules, type ChangeKind, type ReviewRules } from "../core/reviewrules.js";
import { taskTimeline } from "../core/timeline.js";
import { pruneTask } from "../core/prune.js";
import { exportTask } from "../core/export.js";
import { recall, writeVault } from "../core/vault.js";
import { startUiServer } from "../ui/server.js";
import { openBrowser, previousToken, runningUi, shouldAutoOpen, startUiDaemon, stopUiDaemon, writeUiState } from "../ui/daemon.js";
import { claudeHooksInstalled, handleClaudeHook, installClaudeHooks, uninstallClaudeHooks } from "../core/claudehooks.js";
import { computeTally, faultTolerance, getLead, pendingReviews, readReputation, reviewPolicy, reviewSummary, reviewTask, setChecks, setCouncil, setLead, verifyTask } from "../core/review.js";
import { defaultNotificationSender, watchNotifications } from "../core/notify.js";
import { snapshot as liveSnapshot } from "../ui/model.js";
import { linkTask, readJobs, writeJobs, addPeer, hubLink, joinHub, leaveHub, listPeers, machineName, remoteMachines, revokePeer, safeName, syncWithHub } from "../core/peers.js";

const USAGE = `
AgentBrain 0.16 — one console for every coding agent: delegate, review, remember

Control plane
  agentbrain on [--no-open]               Switch AgentBrain on for this repo, from any terminal or agent:
                                          connect every agent, stream their activity, open the control room
  agentbrain on --share                   Also let other machines join this control room as peers (listens beyond this machine)
  agentbrain peers [add <name> | revoke <name>]  List, add (prints a one-time peer token) or revoke peers
  agentbrain accept [on | off]            Let other machines start agents here (agentbrain delegate --agent <machine>:<agent>)
  agentbrain join <url> --token <peer-token>     Join another machine's shared control room; leave: agentbrain join --leave
  agentbrain leave                        Same as join --leave
  agentbrain machines [--json]            Other machines seen through the hub: last sync and task counts
  agentbrain machines name [<name>]       Show or set this machine's name (a peer keeps the name its hub gave it)
  agentbrain off                          Stop streaming activity and close the control room
  agentbrain permissions [all | ask]      all: agents AgentBrain starts never ask for approval (incl. Copilot in VS Code)
  agentbrain autopilot [on | off]         on: a run that fails or times out goes to the next agent on its platform; off: it waits for you
  agentbrain lead [<agent-id> | --none]   Show or set the lead agent, who reviews every other agent's work
  agentbrain council <agent>... [--quorum 0.67] | --none
                                          Instead of one lead, a council votes on every result: sealed votes,
                                          weighted by reputation, decided by quorum (survives corrupted members)
  agentbrain checks <command>... | --none Commands AgentBrain runs itself on every result (e.g. "npm test");
                                          failing checks block approval and expose false claims
  agentbrain plan "<goal>" [--agent <id>]  A planner agent splits a big goal into pieces and delegates them in parallel
  agentbrain delegate "<task>" [--agent <id>] [--task <id>]
                                          Hand a task to the best-placed agent (or the one named), no window
  agentbrain message <agent|all> "<text>" Message the agents working on this project (they see it in their next step)
  agentbrain inbox                        Messages for you (or for --agent <id>)
  agentbrain context [task-id]            Exactly what every agent is given for the task (same for every tool)
  agentbrain history <file>               Who changed a file, in which task and why (results, edits, commits)
  agentbrain audit [--since <date>] [--json] [--out <file>]  |  audit <file>
                                          Who or what wrote each landed change (agent, model, bot), what
                                          was asked, checks, who approved it and why; or each line of a file
  agentbrain recall "<query>"             Search the project's shared memory (the Obsidian vault in .agentbrain/vault)
  agentbrain review [task-id]             Show results waiting for review: claims, diff, checks, flags, votes
  agentbrain review <task-id> --approve | --changes "<notes>"
                                          Vote as a reviewer, or decide as the developer (override)
  agentbrain review rules [--auto docs,comments] [--protect ".github/workflows/,src/auth/"]
                                          Kinds of change that land without a reviewer (docs, comments,
                                          tests, code; --auto none for none), and paths only you approve
  agentbrain gate <branch|commit> [--as <bot>]  |  gate exec "<command>" [--as <name>]
                                          Review a bot's branch, or what a codemod or script changes,
                                          like agent work (checks, rules, reviewers, per-file landing)
  agentbrain gate fetch [prefixes]  |  gate watch [prefixes|off]
                                          Gate every new bot branch (dependabot/, renovate/) now, or
                                          every 10 minutes from the control room
  agentbrain models [<platform> --lead <model> <name>=<model>... [--use all|lead,sonnet]]
                                          One platform, several models: a strong lead plans and reviews,
                                          cheaper models build, escalating when results come back
  agentbrain review focus [<agent> "<concern>" [--paths <prefixes>] | <agent> --clear]
                                          Agents that review every result for one concern (security, tests…)

Console
  agentbrain                              Open the console: type a task, an agent takes it, you review the result
  agentbrain top                          Every task and agent, live (keyboard and mouse)
  agentbrain notify [--print]             Notify when tasks settle or stall

Setup
  agentbrain init [--worktrees]           Create .agentbrain/ here; --worktrees: every new task gets its own worktree
  agentbrain rules [--only <ids>]         Write AgentBrain instructions for IDE/terminal agents
                                          (${RULES_TARGETS.map((t) => t.id).join(", ")})
  agentbrain connectors [--all]           Every AI tool on this machine (terminal agents, apps, IDEs, extensions):
                                          installed, signed in, connected, and what it can do with AgentBrain
  agentbrain connect <id>...              Connect those tools (writes AgentBrain into their MCP config)
  agentbrain disconnect <id>...           Remove AgentBrain from their config
  agentbrain connect [--only <ids>]       Give every agent live AgentBrain state via MCP
                                          (${CONNECT_TARGETS.map((t) => t.id).join(", ")}) + rules + Git hook
  agentbrain doctor                         Check setup and print fixes for anything missing
  agentbrain vault                          Regenerate the Obsidian Markdown vault
  agentbrain mcp [--root <dir>]           Run the MCP server (started by agents, not by hand)
  agentbrain hooks install                 Install the automatic post-commit checkpoint hook
  agentbrain hooks uninstall               Remove the automatic post-commit checkpoint hook

Tasks
  agentbrain task create <objective>      Create a task and make it active
  agentbrain task list
  agentbrain status --json                  Emit machine-readable JSON for status, task list, log, or route
  agentbrain task create <objective> --worktree
                                          Same, in its own Git worktree (parallel agents never collide)
  agentbrain task use <task-id>           Make a task active
  agentbrain task link <machine>:<task-id> [--task <id>]
                                          Depend on a task on another machine; the brief shows its state
  agentbrain task unlink <machine>:<task-id> [--task <id>]
                                          Remove that link
  agentbrain worktree add [task-id]       Give a task its own worktree (.agentbrain/worktrees/<id>)
  agentbrain worktree remove [task-id] [--force]
                                          Remove it; the agentbrain/<id> branch is kept
  agentbrain worktree merge [task-id]     Merge its branch into the current branch, then remove it
  agentbrain worktree prune [--branches] [--dry-run]
                                          Remove worktrees (and merged branches) of finished tasks
  agentbrain worktree list
  agentbrain task update [--task <id>] [--status <s>] [--done <x>]... [--todo <x>]...
        [--drop <x|n>]... [--decision <x>]... [--failure <x>]... [--fixed <x|n>]... [--blocker <x>]... [--unblock <x|n>]...
        [--next <action>] [--agent <id>] [--session <id>]
  agentbrain status

Switching agents
  agentbrain ui [--port N]                  Run the control room in this terminal
  agentbrain export [task-id] [--out <file>]
                                          Export a portable Markdown brief and history
  agentbrain run <agent> [task-id]        Launch a terminal agent on the task; auto-handoff on exit
  agentbrain run vscode [task-id] --here  Send the task to the VS Code chat you already have open (no new window)
  agentbrain run claude-code|codex|ollama [task-id] --print
  agentbrain local [setup|<model>]        Local model through Ollama: show, set up, or choose
                                          Run Claude Code (claude -p) or Codex (codex exec) on the task, no window
  agentbrain run [task-id] --agent <id> -- <command> [args...]
                                          Launch any other agent ({prompt}, {prompt_file} expand)
  agentbrain run <agent> [task-id] --headless [--allow <kinds>] [--max-turns N] [--timeout <min>]
                                          Run an ACP agent with no UI in the task's worktree
                                          (agents: ${ACP_AGENTS.map((a) => a.id).join(", ")}; default allow: read,edit,search,think)
  agentbrain route [task-id] [--run]      Suggest which agent should take the task, with reasons;
  agentbrain limits [agent] [--parallel N] [--minutes N] [--daily N] [--none]
  agentbrain limit <agent> [--until "<date>"] | --clear
                                          An agent is out of quota (e.g. Copilot inside VS Code): no work goes to it
                                         Configure per-agent budgets and limits
                                          --run launches the top suggestion
  agentbrain run <agent> [task-id] --headless --detach [--linger <min>]
                                          Same, in the background; --linger keeps the agent for follow-ups
  agentbrain queue add <task-id>...       Line up tasks for one agent
  agentbrain queue list | remove <task-id>...
  agentbrain queue run <agent> [--here]   Hand queued tasks to the agent one after another
  agentbrain attach <session-id>          Watch a headless agent live and send it messages
  agentbrain stop <session-id>            Stop a headless agent; the task is handed off
  agentbrain checkpoint [task-id] [--reason <text>]
                                          Snapshot state; task keeps running
  agentbrain handoff [task-id] [--agent <id>] [--session <id>] [--reason <text>]
                                          Snapshot state and mark the task ready for another agent
  agentbrain resume [task-id] [--agent <id>]
                                          Print the continuation brief; --agent takes over the task
  agentbrain log [task-id]                 Show the task timeline
  agentbrain wait <task-id>... [--until review|done] [--timeout <minutes>]
                                          Block until every task settles (review, done, failed, blocked
                                          or handoff by default; --until done waits for done only);
                                          exits 2 if --timeout minutes pass first (default 60)
  agentbrain prune [task-id] [--keep N] [--all] [--dry-run]
                                          Remove old checkpoint history
  agentbrain agents                       Show supported agents and recorded sessions

Agents: ${BUILTIN_AGENTS.map((a) => a.id).join(", ")}
Inside \`agentbrain run\`, AGENTBRAIN_AGENT/AGENTBRAIN_SESSION identify the agent automatically.
`;

function usage(code = 1): never {
  console.log(USAGE);
  process.exit(code);
}

function fail(error: unknown): never {
  console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}

// Everything after `--` is a command to launch, not AgentBrain arguments.
const rawArgv = process.argv.slice(2);
// `task create <objective>`: the objective is free text and may start with "-"
// (e.g. "--json output for ..."); only AgentBrain's own create flags are flags.
const CREATE_FLAGS = new Set(["--worktree", "--no-worktree"]);
const isCreate = rawArgv[0] === "task" && rawArgv[1] === "create";
const createObjective = isCreate ? rawArgv.slice(2).filter((a) => !CREATE_FLAGS.has(a)).join(" ") : "";
const argv = isCreate ? [...rawArgv.slice(0, 2), ...rawArgv.slice(2).filter((a) => CREATE_FLAGS.has(a))] : rawArgv;
const dashDash = argv.indexOf("--");
const passthrough = dashDash === -1 ? [] : argv.slice(dashDash + 1);

function parseCli() {
  try {
    return parseArgs({
      args: dashDash === -1 ? argv : argv.slice(0, dashDash),
      allowPositionals: true,
      options: {
        task: { type: "string" },
        status: { type: "string" },
        done: { type: "string", multiple: true },
        drop: { type: "string", multiple: true },
        todo: { type: "string", multiple: true },
        decision: { type: "string", multiple: true },
        failure: { type: "string", multiple: true },
        blocker: { type: "string", multiple: true },
        unblock: { type: "string", multiple: true },
        fixed: { type: "string", multiple: true },
        next: { type: "string" },
        agent: { type: "string" },
        session: { type: "string" },
        reason: { type: "string" },
        only: { type: "string" },
        cli: { type: "string" },
        root: { type: "string" },
        out: { type: "string" },
        since: { type: "string" },
        keep: { type: "string" },
        all: { type: "boolean" },
        "dry-run": { type: "boolean" },
        worktree: { type: "boolean" },
        "no-worktree": { type: "boolean" },
        worktrees: { type: "boolean" },
        headless: { type: "boolean" },
        run: { type: "boolean" },
        allow: { type: "string" },
        "max-turns": { type: "string" },
        timeout: { type: "string" },
          parallel: { type: "string" },
          minutes: { type: "string" },
          daily: { type: "string" },
          none: { type: "boolean" },
        "in-place": { type: "boolean" },
        detach: { type: "boolean" },
        here: { type: "boolean" },
        branches: { type: "boolean" },
        poll: { type: "string" },
        linger: { type: "string" },
        port: { type: "string" },
        print: { type: "boolean" },
        force: { type: "boolean" },
        json: { type: "boolean" },
        "no-open": { type: "boolean" },
        share: { type: "boolean" },
        token: { type: "string" },
        leave: { type: "boolean" },
        approve: { type: "boolean" },
        changes: { type: "string" },
        verify: { type: "boolean" },
        plan: { type: "boolean" },
        review: { type: "boolean" },
        quorum: { type: "string" },
        until: { type: "string" },
        clear: { type: "boolean" },
        auto: { type: "string" },
        protect: { type: "string" },
        paths: { type: "string" },
        lead: { type: "string" },
        use: { type: "string" },
        as: { type: "string" },
        remote: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (error) {
    fail(error);
  }
}

const { values: flags, positionals } = parseCli();

/** Project root: nearest ancestor with `.agentbrain/`, so commands work from subdirectories. */
function root(): string {
  const found = findRoot(process.cwd());
  if (!found) throw new Error("AgentBrain is not initialized. Run: agentbrain init");
  return found;
}

/** Agent id the caller claims, for picking that agent's own task. */
function callerId(): string | undefined {
  return flags.agent ?? (process.env.AGENTBRAIN_AGENT || undefined);
}

/** Agent identity from flags, falling back to the environment `agentbrain run` sets. */
function agentFromFlags(targetTask?: string): AgentRef | undefined {
  if (flags.agent) return { id: flags.agent, sessionId: flags.session ?? `s-${Date.now()}` };
  if (flags.session) throw new Error("--session requires --agent.");
  const envAgent = process.env.AGENTBRAIN_AGENT;
  // An identity inherited from a long-lived app (e.g. VS Code launched by an
  // earlier `agentbrain run`) belongs to that run's task; don't apply it elsewhere.
  const envTask = process.env.AGENTBRAIN_TASK;
  if (envAgent && envTask && targetTask && envTask !== targetTask) return undefined;
  if (envAgent) return { id: envAgent, sessionId: process.env.AGENTBRAIN_SESSION ?? `s-${Date.now()}` };
  return undefined;
}

/** How agents should invoke AgentBrain: the bare command if it's on PATH, else this script. */
function cliCommand(): string {
  if (flags.cli) return flags.cli;
  if (findOnPath("agentbrain")) return "agentbrain";
  return `node ${JSON.stringify(fs.realpathSync(process.argv[1]))}`;
}

function bullets(items: string[] | undefined): string {
  return items?.length ? items.map((x) => `  - ${x}`).join("\n") : "  (none)";
}

function describeAgent(agent?: AgentRef): string {
  if (!agent) return "none";
  return agent.sessionId ? `${agent.id} (${agent.sessionId})` : agent.id;
}

function status(): void {
  const cwd = root();
  if (flags.json) {
    console.log(JSON.stringify(liveSnapshot(cwd, { includeDone: true })));
    return;
  }
  const project = getProject(cwd);
  const tasks = listTasks(cwd);

  console.log("AgentBrain status\n");
  console.log(`Tasks: ${tasks.length}`);
  const activeId = openActiveTaskId(cwd);
  console.log(`Active: ${activeId ?? "none"}`);
  if (!activeId) return;

  const task = getTask(cwd, activeId);
  const last = latestCheckpoint(cwd, task.id);
  console.log(`\n${task.id} — ${task.objective}`);
  console.log(`Status: ${task.status}`);
  console.log(`Agent: ${describeAgent(task.agent)}`);
  if (task.worktree) console.log(`Worktree: ${task.worktree.path} (${task.worktree.branch})`);
  console.log(`Completed:\n${bullets(task.completed)}`);
  console.log(`Remaining:\n${task.remaining.length ? task.remaining.map((x, i) => `  ${i + 1}. ${x}`).join("\n") : "  (none)"}`);
  if (task.blockers?.length) console.log(`Blockers:\n${bullets(task.blockers)}`);
  if (task.failures.length) {
    console.log(`Known failures:\n${task.failures.map((x, i) => `  ${i + 1}. ${x}`).join("\n")}`);
  }
  if (task.nextAction) console.log(`Next: ${task.nextAction}`);
  if (last) {
    console.log(`Last checkpoint: ${last.checkpointId} (${last.status}, ${last.timestamp}${last.stopReason ? `, ${last.stopReason}` : ""})`);
  }
  const warning = describeActivity(taskActivity(cwd, task, project.stallMinutes));
  if (warning) {
    console.log(`\n⚠ ${warning}`);
    console.log("  Check on it, or take over: agentbrain run <agent>   or   agentbrain resume --agent <id>");
  }
  // Other running tasks can stall too.
  for (const other of tasks.filter((t) => t.id !== task.id && t.status === "running")) {
    const otherWarning = describeActivity(taskActivity(cwd, other, project.stallMinutes));
    if (otherWarning) console.log(`\n⚠ ${other.id}: ${otherWarning}`);
  }
}

function update(): void {
  const cwd = root();
  const taskId = resolveTaskId(cwd, flags.task, callerId(), process.cwd());
  const task = updateTask(cwd, taskId, {
    status: flags.status,
    done: flags.done,
    drop: flags.drop,
    todo: flags.todo,
    decisions: flags.decision,
    failures: flags.failure,
    blockers: flags.blocker,
    unblock: flags.unblock,
    fixed: flags.fixed,
    next: flags.next,
    agent: flags.agent || process.env.AGENTBRAIN_AGENT ? agentFromFlags(taskId) : undefined,
  });
  console.log(`✓ Updated ${task.id} (${task.status})${remainingFeedback(task.status, task.remaining).replaceAll("agentbrain_update with done set to their numbers", "agentbrain task update --done <n>").replaceAll("done: [numbers]", "--done <n>")}`);
}

function snapshot(kind: "checkpoint" | "handoff", id?: string): void {
  const cwd = root();
  const taskId = resolveTaskId(cwd, id, callerId(), process.cwd());
  const result = writeCheckpoint(cwd, taskId, {
    agent: agentFromFlags(taskId),
    reason: flags.reason,
    status: kind,
  });
  console.log(`✓ ${kind === "handoff" ? "Handoff" : "Checkpoint"} ${result.checkpoint.checkpointId} for ${result.task.id}`);
  console.log(`  ${result.jsonFile}`);
  console.log(`  ${result.markdownFile}`);
  if (result.checkpoint.git.dirty) {
    console.log(`  Note: ${result.checkpoint.git.changedFiles.length} uncommitted file(s) recorded; nothing was committed.`);
  }
  if (kind === "handoff") console.log("\nNext agent: agentbrain run <agent>   or   agentbrain resume --agent <id>");
}

function resume(id?: string): void {
  const cwd = root();
  const taskId = resolveTaskId(cwd, id, undefined, process.cwd());
  // Taking over is opt-in: without --agent, resume only prints the brief.
  const agent = flags.agent ? agentFromFlags() : undefined;
  if (agent?.sessionId) takeOver(cwd, taskId, { id: agent.id, sessionId: agent.sessionId });
  console.log(buildPrompt(cwd, taskId, cliCommand()));
  // Printing the brief in a shell doesn't hand it to anyone: say so, and how to.
  if (!agent && process.stderr.isTTY) {
    const inCursor = Boolean(process.env.CURSOR_TRACE_ID) || /cursor/i.test(`${process.env.VSCODE_GIT_ASKPASS_MAIN ?? ""}${process.env.TERM_PROGRAM_VERSION ?? ""}`);
    const who = inCursor ? "Cursor" : "your agent";
    console.error(`\nThis only printed the brief: no agent has taken ${taskId} yet.\n` +
      `  • In ${who}'s chat (with AgentBrain connected), type: continue ${taskId}\n` +
      `  • Or paste the brief above into ${who}'s chat.\n` +
      `  • To claim it for an agent from here: agentbrain resume ${taskId} --agent ${inCursor ? "cursor" : "<agent>"}`);
  }
}

async function wait(ids: string[]): Promise<void> {
  if (!ids.length) throw new Error('Usage: agentbrain wait <task-id>... [--until review|done] [--timeout <minutes>]');
  const until = flags.until ?? "review";
  if (until !== "review" && until !== "done") throw new Error('--until must be "review" or "done".');
  const wanted = until === "done" ? ["done"] : SETTLED;
  const timeoutMinutes = flags.timeout === undefined ? 60 : positiveNumber("timeout", flags.timeout);
  const cwd = root();
  for (const id of ids) getTask(cwd, id); // must exist

  const deadline = Date.now() + timeoutMinutes * 60_000;
  const pending = new Set(ids);
  for (;;) {
    for (const id of [...pending]) {
      const task = getTask(cwd, id);
      // A send-back is a pause, not an end: autopilot hands it straight back to an agent.
      if (wanted.includes(task.status) && !awaitingResume(cwd, task)) {
        console.log(`${task.id}\t${task.status}\t${task.agent?.id ?? "-"}`);
        pending.delete(id);
      }
    }
    if (!pending.size) return;
    if (Date.now() >= deadline) {
      console.error(`✗ Timed out after ${timeoutMinutes} minute(s): ${[...pending].join(", ")} still not settled.`);
      process.exit(2);
    }
    await new Promise((r) => setTimeout(r, 5000));
  }
}

function positiveInt(name: string, value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!/^\d+$/.test(value) || Number(value) < 1) throw new Error(`--${name} must be a whole number greater than 0.`);
  return Number(value);
}

function positiveNumber(name: string, value: string): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`--${name} must be a number greater than 0.`);
  return n;
}

/** `agentbrain run <agent> [task] --headless`: drive an ACP agent with no UI. */
async function runHeadlessCli(agentName: string | undefined, taskArg: string | undefined): Promise<void> {
  const cwd = root();
  const def = passthrough.length
    ? { id: flags.agent ?? path.basename(passthrough[0]), name: passthrough[0], command: passthrough[0], args: passthrough.slice(1) }
    : agentName
      ? acpAgent(agentName)
      : null;
  if (!def) {
    throw new Error(
      `${agentName ? `"${agentName}" has no ACP adapter. ` : ""}Headless agents: ${ACP_AGENTS.map((a) => a.id).join(", ")}. ` +
        "For any other ACP agent: agentbrain run [task] --headless --agent <id> -- <command> [args...]",
    );
  }
  if (!findTool(def.command)) throw new Error(`"${def.command}" was not found on PATH. Install ${def.name} first.`);

  const allowed = flags.allow
    ? flags.allow.split(",").map((k) => k.trim()).filter(Boolean)
    : undefined;
  const unknown = (allowed ?? []).filter((k) => !(TOOL_KINDS as readonly string[]).includes(k));
  if (unknown.length) throw new Error(`Unknown tool kind(s): ${unknown.join(", ")}. Use: ${TOOL_KINDS.join(", ")}`);

  const taskId = resolveTaskId(cwd, taskArg ?? flags.task, undefined, process.cwd());
  const onPath = findOnPath("agentbrain") !== null;

  if (flags.detach) {
    // Re-run this command in the background with a known session id, output to a file.
    const sessionId = flags.session ?? `acp-${Date.now()}`;
    const control = sessionControl(cwd, def.id, sessionId);
    fs.mkdirSync(path.dirname(control.output), { recursive: true });
    const out = fs.openSync(control.output, "a");
    // Pin task and session so the background run can't drift to whatever becomes active.
    const args = process.argv.slice(2).filter((a) => a !== "--detach");
    const dd = args.indexOf("--");
    const pin = ["--task", taskId, "--session", sessionId];
    const childArgs = dd === -1 ? [...args, ...pin] : [...args.slice(0, dd), ...pin, ...args.slice(dd)];
    const child = spawn(process.execPath, [fs.realpathSync(process.argv[1]), ...childArgs], {
      cwd: process.cwd(),
      detached: true,
      stdio: ["ignore", out, out],
      env: { ...process.env, AGENTBRAIN_AGENT: "", AGENTBRAIN_SESSION: "" },
    });
    child.unref();
    console.log(`▶ ${def.name} is working on ${taskId} in the background (session ${sessionId}).`);
    console.log(`  watch and talk to it:  agentbrain attach ${sessionId}`);
    console.log(`  everything at a glance: agentbrain`);
    console.log(`  stop it:               agentbrain stop ${sessionId}`);
    return;
  }

  console.error(`▶ ${def.name} → ${taskId} (headless)`);
  const result = await runHeadless(cwd, taskId, def, {
    cli: onPath ? { command: "agentbrain", args: [] } : { command: process.execPath, args: [fs.realpathSync(process.argv[1])] },
    allowed: allowed as ToolKind[] | undefined,
    maxTurns: positiveInt("max-turns", flags["max-turns"], 3),
    timeoutMinutes: flags.timeout === undefined ? runTimeoutMinutes(cwd, def.id) : positiveNumber("timeout", flags.timeout),
    inPlace: flags["in-place"],
    sessionId: flags.session,
    lingerMinutes: flags.linger === undefined ? undefined : positiveNumber("linger", flags.linger),
    onEvent: (event) => {
      if (event.kind === "tool" || event.kind === "permission" || event.kind === "fs") console.error(`  ${event.kind}: ${event.text}`);
    },
  });
  console.error(`\n✓ ${result.turns} turn(s), stop reason: ${result.stopReason}; task is ${result.status}`);
  console.error(`  worktree:   ${result.workdir}`);
  console.error(`  transcript: ${result.transcript}`);
  if (result.status !== "done" && result.status !== "review") process.exitCode = 1;
}

/**
 * `agentbrain queue run <agent> [--here]`: hand queued tasks to one agent, one
 * after another. Each task is launched like `agentbrain run`; detached agents
 * (VS Code) are watched until the task settles before the next is sent.
 */
async function queueRun(agentName: string | undefined): Promise<void> {
  const cwd = root();
  if (!agentName && !passthrough.length) throw new Error("Usage: agentbrain queue run <agent> [--here] [--headless]");
  const pollMs = flags.poll === undefined ? 3000 : positiveNumber("poll", flags.poll) * 1000;
  for (let taskId = shiftQueue(cwd); taskId; taskId = shiftQueue(cwd)) {
    const task = getTask(cwd, taskId);
    console.log(`\n▶ queue: ${taskId} — ${task.objective} (${readQueue(cwd).length} more after this)`);
    await run(agentName, taskId);
    const status = await waitUntilSettled(cwd, taskId, pollMs);
    console.log(`✓ queue: ${taskId} is ${status}`);
    if (status === "blocked" || status === "failed") {
      console.log("  Stopping the queue: this task needs you. Resume with: agentbrain queue run " + (agentName ?? ""));
      return;
    }
  }
  console.log("\nQueue is empty.");
}

async function run(agentName: string | undefined, taskArg: string | undefined): Promise<void> {
  if (flags.headless) return runHeadlessCli(agentName, taskArg);
  if (flags.print) {
    // `run claude-code|codex [task] --print`: the agent CLI with no window (used by delegation).
    const cwd = root();
    const agent = printAgent(agentName ?? "", cwd);
    const id = agent.worker ?? agent.id;
    const taskId = resolveTaskId(cwd, taskArg, undefined, process.cwd());
    const result = await runPrint(cwd, taskId, agent, {
      cli: selfCommand(),
      plan: flags.plan,
      review: flags.review,
      timeoutMinutes: flags.timeout === undefined ? runTimeoutMinutes(cwd, id) : positiveNumber("timeout", flags.timeout),
    });
    console.error(`✓ ${id} run ended: ${result.stopReason}; task is ${result.status}.`);
    return;
  }
  const cwd = root();
  const adapter = passthrough.length
    ? customAdapter(passthrough, flags.agent)
    : agentName
      ? builtinAdapter(agentName)
      : null;
  if (!adapter) {
    throw new Error(
      agentName
        ? `Unknown agent "${agentName}". Built in: ${BUILTIN_AGENTS.map((a) => a.id).join(", ")}. ` +
            "For anything else: agentbrain run --agent <id> -- <command> [args...]"
        : "Usage: agentbrain run <agent> [task-id]",
    );
  }
  if (!adapter.available()) {
    throw new Error(`"${adapter.definition.command}" was not found on PATH. Install ${adapter.definition.name} first.`);
  }

  const taskId = resolveTaskId(cwd, taskArg, undefined, process.cwd());
  const previous = getTask(cwd, taskId).agent;
  const workdir = taskWorkdir(cwd, getTask(cwd, taskId));
  const agent = { id: adapter.id, sessionId: flags.session ?? `s-${Date.now()}` };
  takeOver(cwd, taskId, agent);

  const prompt = buildPrompt(cwd, taskId, cliCommand());
  const promptFile = path.join(brainDir(cwd), "agents", agent.id, "sessions", `${agent.sessionId}.prompt.md`);
  fs.writeFileSync(promptFile, prompt, "utf8");

  console.error(
    `▶ ${adapter.definition.name} → ${taskId}` +
      (previous && previous.id !== agent.id ? ` (taking over from ${previous.id})` : "") +
      `\n  session ${agent.sessionId}` +
      (adapter.definition.detached ? "\n" : "; AgentBrain will checkpoint when it exits.\n"),
  );

  // Ctrl-C belongs to the agent. AgentBrain stays alive to checkpoint afterwards.
  const ignore = () => {};
  process.on("SIGINT", ignore);
  const session = await adapter.resume({
    cwd: workdir,
    here: flags.here,
    allowAll: permissionMode(cwd) === "all",
    taskId,
    objective: getTask(cwd, taskId).objective,
    handoff: prompt,
    promptFile,
    env: {
      AGENTBRAIN_AGENT: agent.id,
      AGENTBRAIN_SESSION: agent.sessionId,
      AGENTBRAIN_TASK: taskId,
      AGENTBRAIN_ROOT: cwd,
      AGENTBRAIN_PROMPT_FILE: promptFile,
    },
  });
  const forward = () => void adapter.stop(session);
  process.on("SIGTERM", forward);
  process.on("SIGHUP", forward);

  let reason: string;
  let exitCode = 1;
  try {
    const exit = await session.exited!;
    exitCode = exit.code ?? 1;
    reason = exit.signal ? `${agent.id} stopped by ${exit.signal}` : `${agent.id} exited with code ${exit.code}`;
  } catch (error) {
    reason = `${agent.id} failed to start: ${error instanceof Error ? error.message : String(error)}`;
  } finally {
    process.off("SIGINT", ignore);
    process.off("SIGTERM", forward);
    process.off("SIGHUP", forward);
  }

  if (adapter.definition.detached && exitCode === 0) {
    console.error(
      `\n✓ ${adapter.definition.name} is open and owns the task (session ${agent.sessionId}).` +
        "\n  It records progress and hands off through AgentBrain; check with: agentbrain status",
    );
    return;
  }

  // If the agent didn't hand off (or finish) itself — usage limit, crash, closed
  // terminal — record where it got to so the next agent can continue.
  const task = getTask(cwd, taskId);
  if (task.status === "running" && task.agent?.sessionId === agent.sessionId) {
    const result = writeCheckpoint(cwd, taskId, { agent, reason, status: "handoff" });
    console.error(`\n✓ Auto-handoff ${result.checkpoint.checkpointId}: ${reason}`);
  } else {
    closeSession(cwd, agent, reason);
    console.error(`\n✓ Session ended; task is ${task.status}.`);
  }
  if (task.status !== "done" && task.status !== "review") {
    console.error("  Continue with: agentbrain run <agent>   (or agentbrain resume --agent <id> in an IDE agent)");
  }
  process.exitCode = exitCode;
}

async function route(id?: string): Promise<void> {
  const cwd = root();
  const taskId = resolveTaskId(cwd, id, undefined, process.cwd());
  if (flags.json) {
    console.log(JSON.stringify(routeTask(cwd, taskId)));
    return;
  }
  const task = getTask(cwd, taskId);
  const ranked = routeTask(cwd, taskId);
  console.log(`Who should take ${task.id} — ${task.objective} (${task.status})?\n`);
  const available = ranked.filter((c) => c.available);
  available.forEach((c, i) => {
    console.log(`${i + 1}. ${c.name} [${c.mode}]  score ${c.score}`);
    for (const reason of c.reasons) console.log(`     - ${reason}`);
    console.log(`     $ ${c.command}`);
  });
  if (!available.length) console.log("No supported agent is installed. Run `agentbrain agents` to see options.");
  const missing = ranked.filter((c) => !c.available).map((c) => (c.mode === "headless" ? `${c.id} (headless)` : c.id));
  if (missing.length) console.log(`\nNot installed: ${[...new Set(missing)].join(", ")}`);

  if (flags.run) {
    const top = available[0];
    if (!top) throw new Error("Nothing to run.");
    if (top.score <= -100) throw new Error(`Top suggestion ${top.id} is likely unavailable (${top.reasons.join("; ")}). Pick one yourself.`);
    console.log(`\nLaunching ${top.name}...`);
    flags.headless = top.mode === "headless";
    await run(top.id, taskId);
  }
}

/** `agentbrain attach <session>`: watch a headless agent live and talk to it, without restarting it. */
async function attach(sessionId?: string): Promise<void> {
  const cwd = root();
  if (!sessionId) throw new Error("Usage: agentbrain attach <session-id>   (see `agentbrain` or `agentbrain agents`)");
  const session = findSession(cwd, sessionId);
  if (!session) throw new Error(`No headless session ${sessionId} in ${cwd}.`);
  const control = sessionControl(cwd, session.agentId, sessionId);
  const transcript = session.transcript ?? (fs.existsSync(control.transcript) ? control.transcript : undefined);
  if (!transcript) throw new Error(`Headless session ${sessionId} has no transcript.`);
  if (!sessionAlive(session)) {
    const ended = session.endedAt ? ` at ${session.endedAt}` : "";
    const reason = session.stopReason ? `: ${session.stopReason}` : ".";
    throw new Error(`Headless session ${sessionId} ended${ended}${reason} Transcript: ${transcript}`);
  }
  console.log(`Attached to ${session.agentId} on ${session.taskId}. Type a message and press Enter to send it as the agent's next turn.`);
  console.log("/stop stops the run; Ctrl-C detaches and leaves it running.\n");

  let offset = 0;
  const pump = () => {
    if (!fs.existsSync(control.transcript)) return;
    const text = fs.readFileSync(control.transcript, "utf8");
    if (text.length > offset) process.stdout.write(text.slice(offset));
    offset = text.length;
  };
  pump();
  const timer = setInterval(() => {
    pump();
    const latest = findSession(cwd, sessionId);
    if (latest && !sessionAlive(latest)) {
      pump();
      console.log(`\n— session ended${latest.stopReason ? `: ${latest.stopReason}` : ""}`);
      clearInterval(timer);
      process.exit(0);
    }
  }, 500);

  const { createInterface } = await import("node:readline");
  const rl = createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    const text = line.trim();
    if (!text) return;
    if (text === "/stop") {
      requestStop(cwd, session.agentId, sessionId);
      console.log("— stop requested");
    } else {
      sendToSession(cwd, session.agentId, sessionId, text);
      console.log("— sent; the agent gets it as its next turn");
    }
  });
  rl.on("close", () => {
    clearInterval(timer);
    process.exit(0);
  });
}

function agents(): void {
  console.log("Terminal agents (agentbrain run <id>):");
  for (const def of BUILTIN_AGENTS) {
    const found = builtinAdapter(def.id)!.resolve();
    console.log(`  ${found ? "✓" : "✗"} ${def.id.padEnd(12)} ${def.name} (${found ?? `${def.command}, not installed`})`);
  }
  console.log("\nIDE agents (Cursor, Copilot in VS Code, Windsurf, ...):");
  console.log("  Run `agentbrain rules`, then ask the agent to continue the AgentBrain task.");

  const cwd = findRoot(process.cwd());
  if (!cwd) return;
  const sessions = listSessions(cwd);
  console.log(`\nSessions (${sessions.length}):`);
  for (const s of sessions) {
    const state = s.endedAt ? `ended ${s.endedAt}${s.stopReason ? ` — ${s.stopReason}` : ""}` : "active";
    console.log(`  ${s.agentId}/${s.sessionId}  ${s.taskId}  started ${s.startedAt}, ${state}`);
  }
}

function localTime(timestamp: string): string {
  const date = new Date(timestamp);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function log(id?: string): void {
  const cwd = root();
  const taskId = resolveTaskId(cwd, id);
  if (flags.json) {
    console.log(JSON.stringify(taskTimeline(cwd, taskId)));
    return;
  }
  for (const event of taskTimeline(cwd, taskId)) {
    console.log(`${localTime(event.timestamp)} ${event.agent.padEnd(12)} ${event.event.padEnd(10)} ${event.reason}`);
  }
}

function exportMarkdown(id?: string): void {
  const cwd = root();
  const taskId = resolveTaskId(cwd, id);
  const markdown = exportTask(cwd, taskId);
  if (flags.out) {
    const file = path.resolve(process.cwd(), flags.out);
    fs.writeFileSync(file, markdown, "utf8");
    console.log(`✓ Exported ${taskId} to ${file}`);
  } else {
    process.stdout.write(markdown);
  }
}

function prune(id?: string): void {
  const cwd = root();
  if (flags.all && id) throw new Error("Use either a task id or --all, not both.");
  const keepText = flags.keep ?? "20";
  if (!/^\d+$/.test(keepText)) throw new Error("--keep must be a whole number greater than 0.");
  const keep = Number.parseInt(keepText, 10);
  if (keep < 1) throw new Error("--keep must be a whole number greater than 0.");
  const taskIds = flags.all ? listTasks(cwd).map((task) => task.id) : [resolveTaskId(cwd, id)];
  for (const taskId of taskIds) {
    const result = pruneTask(cwd, taskId, keep, flags["dry-run"]);
    const action = flags["dry-run"] ? "would delete" : "deleted";
    console.log(`${taskId}: ${action} ${result.deleted.length} checkpoint${result.deleted.length === 1 ? "" : "s"} (kept ${result.kept.length})`);
  }
}

function rules(): void {
  const cwd = root();
  const only = flags.only?.split(",").map((x) => x.trim()).filter(Boolean);
  const cli = cliCommand();
  for (const { file, action } of writeRules(cwd, cli, only)) console.log(`✓ ${action} ${file}`);
  if (cli !== "agentbrain") {
    console.log(`\nNote: \`agentbrain\` is not on PATH, so the rules call ${cli}.`);
    console.log("Run `npm link` in the AgentBrain repo, then `agentbrain rules` again for portable rules.");
  }
}

function hooks(action: "install" | "uninstall"): void {
  const file = action === "install" ? installPostCommitHook(root()) : uninstallPostCommitHook(root());
  console.log(`✓ ${action === "install" ? "Installed" : "Uninstalled"} Git hook`);
  console.log(`  ${file}`);
}

async function ui(): Promise<void> {
  const text = flags.port;
  if (text !== undefined && !/^\d+$/.test(text)) throw new Error("--port must be a number.");
  const port = text === undefined ? undefined : Number(text);
  if (port !== undefined && (port < 0 || port > 65535)) throw new Error("--port must be between 0 and 65535.");
  const cwd = root();
  const running = runningUi(cwd);
  // AGENTBRAIN_UI_RESTART: this process is replacing the one in ui.json, which is
  // still alive mid-shutdown, so the usual "already running" check must step aside.
  if (running && !process.env.AGENTBRAIN_UI_RESTART) {
    console.log(`The control room is already running: ${running.url}`);
    return;
  }
  const server = await startUiServer(cwd, { port, token: previousToken(cwd), self: selfCommand(), config: configCommand(), share: flags.share });
  writeUiState(cwd, server.url, flags.share);
  console.log(server.url);
  const close = () => { void server.close().finally(() => process.exit(0)); };
  process.once("SIGINT", close);
  process.once("SIGTERM", close);
  await new Promise<void>(() => {});
}

async function notify(): Promise<void> {
  const stop = watchNotifications(root(), defaultNotificationSender(flags.print));
  const close = () => { stop(); process.exit(0); };
  process.once("SIGINT", close);
  process.once("SIGTERM", close);
  await new Promise<void>(() => {});
}

function doctor(): void {
  const checks = runDoctor(process.cwd());
  for (const check of checks) {
    console.log(`${check.ok ? "✓" : "✗"} ${check.name}  ${check.detail}`);
    if (!check.ok && check.fix) console.log(`    fix: ${check.fix}`);
  }
  if (checks.some((check) => !check.ok && ["Node.js", "Git repository", "AgentBrain initialized"].includes(check.name))) {
    process.exitCode = 1;
  }
}

function printWorktree(task: ReturnType<typeof getTask>): void {
  console.log(`✓ Worktree for ${task.id} on branch ${task.worktree!.branch}`);
  console.log(`  ${task.worktree!.path}`);
  console.log(`  Agents launched with \`agentbrain run <agent> ${task.id}\` work there; commands run inside it apply to this task.`);
}

const CAPABILITY: Record<string, string> = {
  start: "can start tasks",
  pickup: "picks up tasks",
  review: "plans & reviews (no code access)",
  none: "can't connect",
};

function connectorsList(): void {
  const cwd = root();
  const list = detectConnectors(cwd, { all: flags.all });
  if (flags.json) { console.log(JSON.stringify(list)); return; }
  const groups: [string, string][] = [["terminal", "Terminal agents"], ["app", "Desktop apps"], ["ide", "IDEs"], ["extension", "IDE extensions"]];
  for (const [kind, title] of groups) {
    const items = list.filter((c) => c.kind === kind);
    if (!items.length) continue;
    console.log(`\n${title}`);
    for (const c of items) {
      const state = !c.installed ? "not installed" : c.connected ? "connected" : c.capability === "none" ? "—" : "not connected";
      const signed = c.signedIn === false ? ", not signed in" : "";
      console.log(`  ${c.connected ? "●" : "○"} ${c.id.padEnd(16)} ${c.name.padEnd(26)} ${(state + signed).padEnd(28)} ${CAPABILITY[c.capability]}`);
    }
  }
  console.log("\nConnect one: agentbrain connect <id>   ·   all detected: agentbrain connectors --all");
}

function connectTools(ids: string[]): void {
  const cwd = root();
  const config = configCommand();
  for (const id of ids) {
    const result = connectConnector(cwd, id, config.command, [...config.args, "mcp"]);
    console.log(`✓ ${id}: ${result.action} ${path.isAbsolute(result.file) && !result.file.startsWith(cwd) ? result.file : path.relative(cwd, result.file)}`);
  }
  console.log("Restart the tool (or reload its window) so it starts AgentBrain's MCP server.");
}

/** MCP config for every agent, plus instruction files and the commit hook. */
function connect(): void {
  const cwd = root();
  const onPath = findOnPath("agentbrain") !== null;
  const command = onPath && process.platform !== "win32" ? "agentbrain" : process.execPath;
  const args = command === "agentbrain" ? ["mcp"] : [fs.realpathSync(process.argv[1]), "mcp"];
  const only = flags.only?.split(",").map((x) => x.trim()).filter(Boolean);

  console.log("MCP (live state in every new agent session):");
  for (const r of connectAgents(cwd, command, args, only)) {
    console.log(`  ${r.action === "skipped" ? "!" : "✓"} ${r.agent.padEnd(26)} ${r.file} (${r.action})${r.note ? `\n      ${r.note}` : ""}`);
  }
  if (!only?.length) {
    console.log(`  → Codex (user-level config): codex mcp add agentbrain -- ${[command, ...args].join(" ")}`);
    console.log("\nInstruction files (fallback for agents without MCP):");
    for (const { file, action } of writeRules(cwd, cliCommand())) console.log(`  ✓ ${file} (${action})`);
    try {
      console.log(`\nGit hook (checkpoint on every commit):\n  ✓ ${installPostCommitHook(cwd)}`);
    } catch {
      console.log("\nGit hook: skipped (not a Git repository)");
    }
  }
  if (!onPath) console.log("\nNote: `agentbrain` is not on PATH, so configs use absolute paths (not portable).");
  console.log("\nRestart open agent sessions (or reload the VS Code / Cursor window) to pick up the MCP server.");
}

/** How to start AgentBrain itself in a background process: Node and the script, on every OS. */
function selfCommand(): { command: string; args: string[] } {
  return platformSelf();
}

/**
 * How agents' config files (MCP servers, hooks) should start AgentBrain: the
 * portable `agentbrain` command when it is on PATH, except on Windows, where
 * it is a .cmd shim that agents can't start without a shell.
 */
function configCommand(): { command: string; args: string[] } {
  return findOnPath("agentbrain") && process.platform !== "win32" ? { command: "agentbrain", args: [] } : platformSelf();
}

function gitTop(dir: string): string | null {
  try {
    return execFileSync(gitBinary(), ["rev-parse", "--show-toplevel"], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || null;
  } catch {
    return null;
  }
}

/**
 * The project to work in: the nearest AgentBrain project, else the Git
 * repository around the current folder (set up on first use). Never a home
 * folder or a folder outside any project: AgentBrain writes agent configs into
 * the project, and those must not land somewhere global.
 */
function projectRoot(): string {
  const found = findRoot(process.cwd());
  if (found && found !== os.homedir()) return found;
  const top = gitTop(process.cwd());
  if (!top || top === os.homedir()) {
    throw new Error(
      "Run AgentBrain inside a project: cd into a Git repository first (or run `git init` there). " +
        "It never sets itself up in your home folder or outside a repository.",
    );
  }
  initStore(top);
  console.log(`✓ Set up AgentBrain in ${top}`);
  return top;
}

/** `agentbrain on`: everything needed to orchestrate from here, in one idempotent step. */
async function on(): Promise<void> {
  const cwd = projectRoot();
  initStore(cwd);
  writeVault(cwd);
  const self = selfCommand();
  const config = configCommand();
  const connected = connectAgents(cwd, config.command, [...config.args, "mcp"]);
  const agents = connected.filter((r) => r.action !== "skipped").map((r) => r.agent);
  console.log(`✓ Live state for ${agents.join(", ")} (MCP)`);
  for (const r of connected.filter((r) => r.action === "skipped")) console.log(`  ! ${r.agent}: ${r.note}`);
  writeRules(cwd, cliCommand());
  try { installPostCommitHook(cwd); } catch { /* not a Git repository */ }
  const hook = installClaudeHooks(cwd, `${[config.command === "agentbrain" ? "agentbrain" : JSON.stringify(config.command), ...config.args.map((a) => JSON.stringify(a))].join(" ")} hook claude`);
  console.log(`✓ Streaming Claude Code activity (${path.relative(cwd, hook.file)})`);
  // Every connected agent with hooks streams its work live, not just Claude Code.
  const connectedIds = detectConnectors(cwd).filter((c) => c.connected).map((c) => c.id);
  for (const r of installHooksFor(cwd, connectedIds, config.command, config.args)) {
    console.log(r.error ? `  ! ${r.adapter.label} hooks: ${r.error}` : `✓ Streaming ${r.adapter.label} activity (${path.relative(cwd, r.file!)})`);
  }
  const lead = getLead(cwd);
  console.log(lead ? `✓ Lead agent: ${lead}` : "  No lead agent yet: agentbrain lead claude-code   (or pick one in the control room)");
  if (flags.share && runningUi(cwd) && !runningUi(cwd)!.share) await stopUiDaemon(cwd);
  const ui = await startUiDaemon(cwd, self.command, self.args, undefined, flags.share);
  console.log(`✓ Control room: ${ui.url}`);
  if (flags.share) console.log("✓ Shared: other machines can join with a peer token from `agentbrain peers add <name>`");
  if (!flags["no-open"]) openBrowser(ui.url);
  console.log("\nAgents already open pick up the MCP server after a restart (or a window reload in VS Code / Cursor).");
}

function vault(): void {
  const folder = writeVault(root());
  console.log(`✓ Vault written to ${folder}`);
}

function peers(action?: string, name?: string): void {
  const cwd = root();
  if (action === "add") {
    if (!name) throw new Error("Usage: agentbrain peers add <name>");
    const { token } = addPeer(cwd, name);
    console.log(`✓ Peer ${name} added. Its token is shown once:\n  ${token}\nOn that machine: agentbrain join <this control room's address> --token ${token}`);
    console.log("The token travels in clear text unless the hub address is https://; share it only on a network you trust.");
  } else if (action === "revoke") {
    if (!name) throw new Error("Usage: agentbrain peers revoke <name>");
    console.log(revokePeer(cwd, name) ? `✓ Revoked ${name}; its token no longer works` : `  No peer called ${name}`);
  } else if (!action || action === "list") {
    const list = listPeers(cwd);
    if (!list.length) console.log("No peers. Add one with `agentbrain peers add <name>`.");
    for (const p of list) console.log(`${p.name}  added ${p.createdAt}  ${p.lastSeen ? `last seen ${p.lastSeen}` : "never connected"}`);
  } else throw new Error("Usage: agentbrain peers [list | add <name> | revoke <name>]");
}

function remoteAccept(setting?: string): void {
  const cwd = root();
  const book = readJobs(cwd);
  if (setting === "on" || setting === "off") writeJobs(cwd, { ...book, accept: setting === "on" });
  else if (setting) throw new Error("Usage: agentbrain accept [on | off]");
  console.log(`Other machines ${readJobs(cwd).accept ? "may" : "may not"} start agents here.`);
}

async function join(url?: string): Promise<void> {
  const cwd = root();
  if (flags.leave) { console.log(leaveHub(cwd) ? "✓ Left the hub" : "  Not joined to a hub"); return; }
  if (!url || !flags.token) throw new Error("Usage: agentbrain join <url> --token <peer-token>");
  joinHub(cwd, url, flags.token);
  const pulled = await syncWithHub(cwd);
  console.log(`✓ Joined ${hubLink(cwd)!.url}; pulled ${pulled} other machine${pulled === 1 ? "" : "s"}. The control room keeps syncing while it runs.`);
}

function machineNameCommand(name?: string): void {
  const cwd = root();
  if (!name) return console.log(machineName(cwd));
  saveProject(cwd, { ...getProject(cwd), machine: safeName(name) });
  console.log(`✓ This machine is called ${machineName(cwd)}`);
}

function machines(): void {
  const list = remoteMachines(root()).map((m) => {
    const counts: Record<string, number> = {};
    for (const t of m.tasks) counts[t.status] = (counts[t.status] ?? 0) + 1;
    return { name: m.machine, syncedAt: m.at, tasks: counts, workers: (m.workers ?? []).map((w) => `${m.machine}:${w.id}${w.available === false ? ` (unavailable${w.note ? `: ${w.note}` : ""})` : ""}`) };
  });
  if (flags.json) return console.log(JSON.stringify(list, null, 2));
  if (!list.length) return console.log("No other machines. Join a hub with `agentbrain join <url> --token <peer-token>`.");
  for (const m of list) {
    const mins = Math.max(0, Math.round((Date.now() - Date.parse(m.syncedAt)) / 60_000));
    console.log(`${m.name}  synced ${mins} min ago  ${Object.entries(m.tasks).map(([s, n]) => `${n} ${s}`).join(", ") || "no tasks"}${m.workers.length ? `  agents: ${m.workers.join(", ")}` : ""}`);
  }
}

async function off(): Promise<void> {
  const cwd = root();
  console.log(uninstallClaudeHooks(cwd) ? "✓ Stopped streaming Claude Code activity" : "  Claude Code activity was not being streamed");
  for (const label of uninstallAllHooks(cwd)) console.log(`✓ Stopped streaming ${label} activity`);
  console.log((await stopUiDaemon(cwd)) ? "✓ Stopped the control room" : "  The control room was not running");
  console.log("Task state, memory and MCP configs are kept. `agentbrain on` turns everything back on.");
}

function lead(agent?: string): void {
  const cwd = root();
  if (flags.none) {
    setLead(cwd, null);
    console.log("✓ No lead agent: agents finish their own tasks.");
  } else if (agent) {
    console.log(`✓ Lead agent: ${setLead(cwd, agent)}. Work by other agents now waits for its review.`);
  } else {
    const current = getLead(cwd);
    console.log(current ? `Lead agent: ${current}` : "No lead agent. Set one with: agentbrain lead <agent-id>");
  }
}

/** `agentbrain local [setup | <model>]`: the Ollama worker. */
function local(arg?: string): void {
  if (arg === "setup") {
    const model = setupLocalModel(undefined, undefined, (line) => console.log(line));
    console.log(`✓ Local model ready: ${model}. Delegation can now fall back to it when hosted agents are busy or out of quota.`);
    return;
  }
  if (arg) {
    const models = ollamaModels();
    if (models && !models.some((m) => m === arg || m.replace(/:latest$/, "") === arg)) throw new Error(`Ollama has no model "${arg}". Pulled: ${models.join(", ") || "none"}`);
    setLocalModel(arg);
    console.log(`✓ Local model: ${arg}`);
    return;
  }
  const models = ollamaModels();
  if (models === null) return console.log("Ollama isn't running (or installed). Open the Ollama app, then: agentbrain local setup");
  console.log(`Local model: ${localModel() ?? "none (agentbrain local setup)"}`);
  console.log(`Pulled: ${models.join(", ") || "none"}`);
}

function permissions(mode?: string): void {
  const cwd = root();
  if (mode !== "all" && mode !== "ask") {
    const current = permissionMode(cwd);
    console.log(current === "all"
      ? "Permissions: all. Agents AgentBrain starts run without asking (agentbrain permissions ask to undo)."
      : "Permissions: ask. Each agent uses its own approval prompts (agentbrain permissions all to stop asking).");
    return;
  }
  const result = setPermissionMode(cwd, mode);
  if (mode === "all") {
    console.log("✓ Permissions: all. Claude Code, Codex, Gemini, Cursor and Copilot CLI start in their own allow-everything mode;");
    console.log("  headless runs allow every tool; background runs skip approvals and Codex's sandbox.");
  } else {
    console.log("✓ Permissions: ask. Agents use their own approval prompts again.");
  }
  if (result.vscode) console.log(`  Copilot in VS Code: ${mode === "all" ? "auto-approve on" : "auto-approve off"} in ${result.vscode}${result.worktrees ? ` and ${result.worktrees} task worktree(s)` : ""}`);
  if (result.warning) console.log(`  ${result.warning}`);
}

function council(members: string[]): void {
  const cwd = root();
  if (flags.none) {
    setCouncil(cwd, null);
    console.log("✓ Council dissolved.");
    return;
  }
  if (members.length) {
    const ids = members.flatMap((m) => m.split(",")).map((m) => m.trim()).filter(Boolean);
    const quorum = flags.quorum === undefined ? undefined : Number(flags.quorum);
    const policy = setCouncil(cwd, ids, quorum);
    console.log(`✓ Council: ${policy.reviewers.join(", ")}; a result passes with ${Math.round(policy.quorum * 100)}% of reputation weight.`);
    const f = faultTolerance(policy.reviewers.length, policy.quorum);
    console.log(`  Survives ${f} broken, compromised or hallucinating reviewer(s)${f ? "" : "; add members to tolerate one (4 members tolerate 1, 7 tolerate 2)"}.`);
    if (!getProject(cwd).checks?.length) console.log('  Tip: let AgentBrain verify results itself: agentbrain checks "npm test"');
    return;
  }
  const policy = reviewPolicy(cwd);
  if (policy.mode === "none") console.log("No reviewers: agents finish their own work. Set some with: agentbrain council <agent> <agent> <agent>");
  else console.log(`${policy.mode === "lead" ? "Lead" : "Council"}: ${policy.reviewers.join(", ")}${policy.mode === "council" ? `; quorum ${Math.round(policy.quorum * 100)}%, survives ${faultTolerance(policy.reviewers.length, policy.quorum)}` : ""}`);
  const rep = readReputation(cwd);
  for (const [id, r] of Object.entries(rep)) console.log(`  ${id.padEnd(14)} weight ${r.score.toFixed(2)}  agreed ${r.agreed}  dissented ${r.dissented}  flagged ${r.flagged}`);
}

function checks(commands: string[]): void {
  const cwd = root();
  if (flags.none) {
    setChecks(cwd, []);
    console.log("✓ No checks: reviewers rely on the agents' own reports.");
  } else if (commands.length) {
    console.log(`✓ AgentBrain runs these itself on every submitted result: ${setChecks(cwd, commands).join("; ")}`);
  } else {
    const current = getProject(cwd).checks ?? [];
    console.log(current.length ? current.join("\n") : 'No checks. Add some: agentbrain checks "npm test"');
  }
}

/** `agentbrain limit <agent> [--until <date>] | --clear`: an agent is out of quota (or back). */
function quota(name?: string): void {
  const cwd = root();
  if (!name) {
    const marks = getProject(cwd).outOfQuota ?? {};
    if (!Object.keys(marks).length) console.log("No agent is marked out of quota. Mark one: agentbrain limit <agent> [--until \"Nov 1 9:00\"]");
    for (const id of Object.keys(marks)) console.log(`${id}: ${quotaReason(cwd, id) ?? "back (the date passed)"}`);
    return;
  }
  const id = MENTIONS[name.toLowerCase()] ?? name;
  if (!listWorkers(cwd).some((w) => w.id === id)) throw new Error(`Unknown agent "${name}". Agents: ${listWorkers(cwd).map((w) => w.id).join(", ")}`);
  if (flags.clear) {
    clearOutOfQuota(cwd, id);
    console.log(`✓ ${id} is available again.`);
    return;
  }
  markOutOfQuota(cwd, id, flags.until ? new Date(flags.until) : undefined);
  console.log(`✓ ${id} is ${quotaReason(cwd, id)}. AgentBrain won't hand it work until then.`);
}

function limits(agent?: string): void {
  const cwd = root();
  const configured = getLimits(cwd);
  const target = agent ?? undefined;
  const hasFlags = flags.parallel !== undefined || flags.minutes !== undefined || flags.daily !== undefined || flags.none;
  if (hasFlags) {
    if (!target) throw new Error("Usage: agentbrain limits <agent> [--parallel N] [--minutes N] [--daily N] [--none]");
    if (flags.none) {
      setLimits(cwd, target, null);
      console.log(`✓ Cleared limits for ${target}`);
      return;
    }
    const patch = {
      ...(flags.parallel !== undefined ? { maxParallel: positiveInt("parallel", flags.parallel, 0) } : {}),
      ...(flags.minutes !== undefined ? { maxRunMinutes: positiveInt("minutes", flags.minutes, 0) } : {}),
      ...(flags.daily !== undefined ? { dailyTasks: positiveInt("daily", flags.daily, 0) } : {}),
    };
    setLimits(cwd, target, patch);
    console.log(`✓ Updated limits for ${target}`);
  }
  const ids = target ? [target] : ["default", ...Object.keys(configured).filter((id) => id !== "default")];
  const tasks = listTasks(cwd);
  for (const id of ids) {
    const values = effectiveLimits(getProject(cwd), id);
    const running = tasks.filter((task) => task.status === "running" && task.agent?.id === id).length;
    const delegated = tasks.filter((task) => task.delegatedTo?.worker === id &&
      new Date(task.delegatedTo.at).toDateString() === new Date().toDateString()).length;
    console.log(`${id}: parallel=${values.maxParallel ?? "unlimited"}, minutes=${values.maxRunMinutes ?? "unlimited"}, daily=${values.dailyTasks ?? "unlimited"} (running ${running}, delegated today ${delegated})`);
  }
}

/**
 * `agentbrain gate <ref> | exec "<command>" | fetch [prefixes] | watch [prefixes|off]`:
 * automated changes (bot branches, codemods, scripts) reviewed like agent work.
 */
function gate(what?: string, rest: string[] = []): void {
  const cwd = root();
  const show = (t: TaskState) => console.log(`${t.status === "review" ? "✓" : t.status === "blocked" ? "✗" : "·"} ${t.id} ${t.objective} — ${t.status}${t.status === "blocked" ? `: ${t.failures.at(-1)}` : ""}`);
  const prefixes = (list: string[]) => (list.length ? list.flatMap((x) => x.split(",")).map((x) => x.trim()).filter(Boolean) : undefined);
  if (!what) throw new Error('Usage: agentbrain gate <branch|commit> [--as <bot>]  |  gate exec "<command>" [--as <name>]  |  gate fetch [prefixes]  |  gate watch [prefixes|off]');
  if (what === "exec") {
    const command = rest.join(" ");
    if (!command) throw new Error('Usage: agentbrain gate exec "<command>" [--as <name>]');
    return show(gateCommand(cwd, command, flags.as ?? "script"));
  }
  if (what === "fetch") {
    const gated = gateIncoming(cwd, { ...(flags.remote ? { remote: flags.remote } : {}), ...(prefixes(rest) ? { match: prefixes(rest) } : {}) });
    if (!gated.length) console.log("No new bot branches to gate.");
    return gated.forEach(show);
  }
  if (what === "watch") {
    if (rest[0] === "off") {
      setGateWatch(cwd, null);
      return console.log("✓ The control room no longer looks for bot branches.");
    }
    const match = prefixes(rest) ?? getProject(cwd).gate?.match ?? DEFAULT_BOT_BRANCHES;
    setGateWatch(cwd, { ...(flags.remote ? { remote: flags.remote } : {}), match });
    return console.log(`✓ Every 10 minutes the control room fetches ${flags.remote ?? "origin"} and gates new branches under ${match.join(", ")}.`);
  }
  show(gateRef(cwd, what, flags.as));
}

/** `agentbrain models [<platform> [--lead <model>] [<name>=<model>...] | <platform> --clear]`: model tiers on one platform. */
function models(platform?: string, specs: string[] = []): void {
  const cwd = root();
  if (platform) {
    const id = MENTIONS[platform.toLowerCase()] ?? platform;
    if (flags.clear) setModels(cwd, id, null);
    else {
      const current = platformModels(cwd, id);
      const workers = specs.length ? specs.map((spec) => {
        const at = spec.indexOf("=");
        if (at <= 0) throw new Error(`"${spec}": give each worker model as <name>=<model>, strongest first, e.g. sonnet=sonnet haiku=haiku`);
        return { name: spec.slice(0, at).toLowerCase(), model: spec.slice(at + 1) };
      }) : current?.workers ?? [];
      if (!flags.lead && !specs.length && !flags.use) throw new Error(`Usage: agentbrain models ${id} [--lead <model>] <name>=<model>...   (strongest first)   [--use all|lead,sonnet,...]   or   agentbrain models ${id} --clear`);
      // --use all lifts the limit; a list keeps only those models (lead and/or tier names).
      const use = flags.use === undefined ? current?.use : flags.use === "all" ? undefined : flags.use.split(",").map((n) => n.trim().toLowerCase()).filter(Boolean);
      setModels(cwd, id, { lead: flags.lead ?? current?.lead, workers, ...(use ? { use } : {}) });
    }
  }
  const all = allModels(cwd);
  if (!Object.keys(all).length) {
    console.log("No model tiers. One platform, a strong lead and cheaper workers:");
    console.log("  agentbrain models claude-code --lead opus sonnet=sonnet haiku=haiku");
    console.log("  agentbrain models codex --lead gpt-5-codex mini=gpt-5-codex-mini");
    return;
  }
  for (const [p, m] of Object.entries(all)) {
    const on = (n: string) => !m.use || m.use.includes(n);
    console.log(`${p}: lead ${m.lead ?? "(its default model)"}: plans, reviews, takes escalations${on("lead") ? "" : " (not in use)"}`);
    for (const t of m.workers) console.log(`  ${p}.${t.name}: ${t.model}${on(t.name) ? "" : " (not in use)"}`);
    if (m.use) console.log(`  Using only: ${m.use.join(", ")}   (agentbrain models ${p} --use all to use every model)`);
  }
  console.log(`Work goes to the worker models; a result sent back ${ESCALATE_AFTER} times moves up to the next stronger one.`);
}

function review(taskId?: string, rest: string[] = []): void {
  const cwd = root();
  if (taskId === "focus") {
    const [agent, ...words] = rest;
    if (agent) {
      const id = MENTIONS[agent.toLowerCase()] ?? agent;
      const area = words.join(" ");
      if (!flags.clear && !area) throw new Error('Usage: agentbrain review focus <agent> "<what it reviews for>" [--paths src/auth/,src/api/]   or   <agent> --clear');
      const paths = (flags.paths ?? "").split(",").map((p) => p.trim()).filter(Boolean);
      setFocus(cwd, id, flags.clear ? null : area, paths);
      console.log(flags.clear ? `✓ ${id} is no longer a focus reviewer.` : `✓ ${id} reviews every result${paths.length ? ` that touches ${paths.join(", ")}` : ""} for ${area}, and only that.`);
    }
    const all = focusReviewers(cwd);
    if (!all.length) console.log('No focus reviewers. Add one: agentbrain review focus codex "security"');
    for (const f of all) console.log(`${f.agent}: ${f.area}${f.paths ? ` (only ${f.paths.join(", ")})` : ""}`);
    if (all.length) console.log(`A focus reviewer can send a result back over its concern; approval waits for it up to ${FOCUS_WAIT_MINUTES} minutes.`);
    return;
  }
  if (taskId === "rules") {
    const list = (value: string) => value.split(",").map((x) => x.trim()).filter((x) => x && x !== "none");
    const change: Partial<ReviewRules> = {};
    if (flags.auto !== undefined) change.autoApprove = list(flags.auto) as ChangeKind[];
    if (flags.protect !== undefined) change.protect = list(flags.protect);
    const rules = Object.keys(change).length ? setReviewRules(cwd, change) : reviewRules(cwd);
    console.log(`Land without a reviewer (checks pass, nothing flagged): ${rules.autoApprove.length ? rules.autoApprove.map((k) => `${k}-only changes`).join(", ") : "nothing"}`);
    console.log(`Only you can approve changes to: ${rules.protect.length ? rules.protect.join(", ") : "nothing protected"}`);
    return;
  }
  if (flags.verify) {
    if (!taskId) throw new Error("Usage: agentbrain review <task-id> --verify");
    const { task } = verifyTask(cwd, taskId);
    if (!flags.json) console.log(reviewSummary(cwd, task));
    return;
  }
  if (!flags.approve && flags.changes === undefined) {
    const waiting = taskId ? [getTask(cwd, taskId)] : pendingReviews(cwd);
    if (!waiting.length) console.log("Nothing is waiting for review.");
    for (const task of waiting) console.log(`${reviewSummary(cwd, task, callerId())}\n`);
    if (waiting.length) console.log('Give a verdict: agentbrain review <task-id> --approve   or   --changes "<what to fix>"');
    return;
  }
  const id = taskId ?? pendingReviews(cwd)[0]?.id;
  if (!id) throw new Error("Nothing is waiting for review.");
  const result = reviewTask(cwd, id, { verdict: flags.approve ? "approved" : "changes", reviewer: callerId() ?? "developer", notes: flags.changes });
  if (result.conflicts) {
    console.log(`✗ Main changed the same lines as ${id} in: ${result.conflicts.join(", ")}. Nothing landed; its worktree now has main's changes with conflict markers in just those files, and the task went back to be resolved.`);
    process.exitCode = 1;
  } else if (!result.outcome) {
    const t = result.tally ?? computeTally(cwd, result.task);
    console.log(`✓ Vote recorded. No decision yet: ${t.approve.toFixed(1)} approve / ${t.changes.toFixed(1)} changes of ${t.total.toFixed(1)}${t.blocked ? ` (${t.blocked})` : ""}.`);
  } else if (result.outcome === "approved") {
    console.log(`✓ Approved ${id}${result.merged ? ` and merged ${result.merged} commit(s)` : ""}. It is done.`);
  } else {
    console.log(`✓ Sent ${id} back with the notes; the next agent picks them up.`);
  }
}

async function claudeHook(): Promise<void> {
  let input = "";
  for await (const chunk of process.stdin) input += chunk;
  let payload = {};
  try { payload = JSON.parse(input); } catch { return; }
  const output = handleClaudeHook(payload);
  if (output) process.stdout.write(output);
}

/** The first time AgentBrain runs in a repo, start the control room and open it once. */
async function openOnFirstRun(cwd: string): Promise<{ url: string } | null> {
  if (flags["no-open"] || !shouldAutoOpen(cwd)) return null;
  try {
    const self = selfCommand();
    const ui = await startUiDaemon(cwd, self.command, self.args);
    openBrowser(ui.url);
    return ui;
  } catch {
    return null; // The console and init work without it.
  }
}

async function main(): Promise<void> {
  const [command, subcommand, ...rest] = positionals;
  if (flags.help) usage(0);
  // Bare `agentbrain` in a terminal opens the console: type a task, an agent takes it.
  if (!command) {
    if (!process.stdout.isTTY || !process.stdin.isTTY) usage(1);
    const cwd = projectRoot();
    await openOnFirstRun(cwd);
    await runConsole(cwd, { self: selfCommand(), config: configCommand() });
    return;
  }

  if (command === "init") {
    const cwd = process.cwd();
    initStore(cwd);
    if (flags.worktrees) {
      const project = getProject(cwd);
      project.worktreeByDefault = true;
      saveProject(cwd, project);
    }
    console.log(`✓ AgentBrain initialized${flags.worktrees ? " (every new task gets its own worktree)" : ""}`);
    console.log(`  ${brainDir(cwd)}`);
    const ui = await openOnFirstRun(cwd);
    if (ui) console.log(`\n✓ Control room: ${ui.url}`);
    console.log('\nNext: agentbrain task create "<objective>"   then   agentbrain rules');
  } else if (command === "status") {
    status();
  } else if (command === "task" && subcommand === "create") {
    const cwd = root();
    const task = createTask(cwd, createObjective);
    console.log(`✓ Created ${task.id}`);
    console.log(`  ${task.objective}`);
    const wantWorktree = flags.worktree || (getProject(cwd).worktreeByDefault && !flags["no-worktree"]);
    if (wantWorktree) printWorktree(addWorktree(cwd, task.id));
  } else if (command === "task" && subcommand === "update") {
    update();
  } else if (command === "task" && subcommand === "use") {
    if (!rest[0]) throw new Error("Usage: agentbrain task use <task-id>");
    const task = useTask(root(), rest[0]);
    console.log(`✓ Active task: ${task.id} — ${task.objective}`);
  } else if (command === "task" && (subcommand === "link" || subcommand === "unlink")) {
    if (!rest[0]) throw new Error(`Usage: agentbrain task ${subcommand} <machine>:<task-id> [--task <id>]`);
    const cwd = root();
    const task = linkTask(cwd, resolveTaskId(cwd, flags.task, callerId(), process.cwd()), rest[0], subcommand === "unlink");
    console.log(`✓ ${task.id}: ${subcommand === "link" ? "linked to" : "unlinked from"} ${rest[0]}`);
  } else if (command === "task" && subcommand === "list") {
    const cwd = root();
    if (flags.json) {
      console.log(JSON.stringify(listTasks(cwd)));
      return;
    }
    const active = getProject(cwd).activeTaskId;
    for (const task of listTasks(cwd)) {
      // One line per task: objectives can be whole paragraphs (`task show` has the rest).
      const line = task.objective.split("\n")[0];
      console.log(`${task.id === active ? "*" : " "} ${task.id}\t${task.status}\t${line.length > 120 ? `${line.slice(0, 119)}…` : line}`);
    }
  } else if (command === "checkpoint" || command === "handoff") {
    snapshot(command, subcommand);
  } else if (command === "resume") {
    resume(subcommand);
  } else if (command === "log") {
    log(subcommand);
  } else if (command === "wait") {
    await wait([subcommand, ...rest].filter((x): x is string => Boolean(x)));
  } else if (command === "export") {
    exportMarkdown(subcommand);
  } else if (command === "prune") {
    prune(subcommand);
  } else if (command === "run") {
    // `run <agent> [task]`, or `run [task] -- <command>` for a custom agent.
    if (passthrough.length) await run(undefined, subcommand);
    else await run(subcommand, rest[0]);
  } else if (command === "attach") {
    await attach(subcommand);
  } else if (command === "stop") {
    const cwd = root();
    const session = subcommand ? findSession(cwd, subcommand) : null;
    if (!session) throw new Error("Usage: agentbrain stop <session-id>");
    requestStop(cwd, session.agentId, session.sessionId);
    console.log(`✓ Asked ${session.agentId} (${session.sessionId}) to stop; it will hand off the task.`);
  } else if (command === "queue" && subcommand === "add") {
    const queue = addToQueue(root(), rest);
    console.log(`✓ Queue: ${queue.join(", ")}`);
  } else if (command === "queue" && subcommand === "remove") {
    console.log(`✓ Queue: ${removeFromQueue(root(), rest).join(", ") || "(empty)"}`);
  } else if (command === "queue" && subcommand === "list") {
    const cwd = root();
    const queue = readQueue(cwd);
    if (!queue.length) console.log("Queue is empty.");
    queue.forEach((id, i) => console.log(`${i + 1}. ${id}\t${getTask(cwd, id).status}\t${getTask(cwd, id).objective}`));
  } else if (command === "queue" && subcommand === "run") {
    await queueRun(rest[0]);
  } else if (command === "route") {
    await route(subcommand);
  } else if (command === "limits") {
    limits(subcommand);
  } else if (command === "limit") {
    quota(subcommand);
  } else if (command === "agents") {
    agents();
  } else if (command === "rules") {
    rules();
  } else if (command === "worktree" && subcommand === "add") {
    const cwd = root();
    printWorktree(addWorktree(cwd, resolveTaskId(cwd, rest[0], undefined, process.cwd())));
  } else if (command === "worktree" && subcommand === "remove") {
    const cwd = root();
    const { task, unmerged } = removeWorktree(cwd, resolveTaskId(cwd, rest[0], undefined, process.cwd()), flags.force);
    console.log(`✓ Removed the worktree for ${task.id}; branch agentbrain/${task.id} is kept.`);
    if (unmerged) console.log(`  ${unmerged} commit(s) not merged yet: git merge agentbrain/${task.id}`);
  } else if (command === "worktree" && subcommand === "merge") {
    const cwd = root();
    const { task, merged, conflicts } = mergeWorktree(cwd, resolveTaskId(cwd, rest[0], undefined, process.cwd()));
    if (conflicts.length) {
      const left = syncWorktree(cwd, task.id);
      console.log(`✗ Main changed the same lines as agentbrain/${task.id}; nothing landed:`);
      for (const file of conflicts) console.log(`  - ${file}`);
      console.log(left.length
        ? `  Its worktree now has main's changes, with conflict markers in just those files. Resolve them there, commit, and merge again.`
        : "  Its worktree is now up to date with main; merge again.");
      process.exitCode = 1;
    } else {
      console.log(`✓ Merged ${merged} commit(s) from agentbrain/${task.id} as one commit and removed its worktree.`);
    }
  } else if (command === "worktree" && subcommand === "prune") {
    const result = pruneWorktrees(root(), { branches: flags.branches, dryRun: flags["dry-run"] });
    const verb = flags["dry-run"] ? "would remove" : "removed";
    console.log(`${verb} ${result.removed.length} worktree(s)${result.removed.length ? `: ${result.removed.join(", ")}` : ""}`);
    if (flags.branches) console.log(`${flags["dry-run"] ? "would delete" : "deleted"} ${result.deletedBranches.length} merged branch(es)`);
    for (const s of result.skipped) console.log(`  kept ${s.taskId}: ${s.reason}`);
  } else if (command === "worktree" && subcommand === "list") {
    const cwd = root();
    for (const task of listTasks(cwd).filter((t) => t.worktree)) {
      console.log(`${task.id}\t${task.status}\t${task.worktree!.branch}\t${task.worktree!.path}`);
    }
  } else if (command === "plan") {
    const cwd = root();
    const goal = [subcommand, ...rest].filter(Boolean).join(" ");
    if (!goal) throw new Error('Usage: agentbrain plan "<big goal>" [--agent claude-code|codex]');
    const result = planGoal(cwd, goal, selfCommand(), flags.agent);
    console.log(`✓ ${result.worker.name} is planning ${result.task.id}; its pieces will be delegated as they are planned.`);
  } else if (command === "delegate") {
    // Scriptable delegation (the console's prompt box, for scripts and other agents).
    const cwd = root();
    const prompt = [subcommand, ...rest].filter(Boolean).join(" ");
    if (!prompt && !flags.task) throw new Error('Usage: agentbrain delegate "<what to do>" [--agent <id>] [--task <id>]');
    // Run from an agent's shell (Claude Code sets CLAUDECODE), the agent is delegating, usually on your behalf.
    const by = process.env.AGENTBRAIN_AGENT ?? (process.env.CLAUDECODE ? "claude-code" : "developer");
    const result = delegate(cwd, { ...(prompt ? { prompt } : {}), ...(flags.task ? { taskId: flags.task } : { requestedBy: by }), ...(flags.agent ? { worker: flags.agent } : {}) }, selfCommand());
    if (flags.json) console.log(JSON.stringify({ taskId: result.task.id, worker: result.worker.id, why: result.why }));
    else console.log(`✓ ${result.task.id} → ${result.worker.name} (${result.why})\n  ${result.task.objective.length > 100 ? `${result.task.objective.slice(0, 99)}…` : result.task.objective}`);
  } else if (command === "connectors") {
    connectorsList();
  } else if (command === "connect" && subcommand) {
    connectTools([subcommand, ...rest]);
  } else if (command === "disconnect" && subcommand) {
    const cwd = root();
    for (const id of [subcommand, ...rest]) console.log(disconnectConnector(cwd, id) ? `✓ Disconnected ${id}` : `  ${id} was not connected`);
  } else if (command === "connect") {
    connect();
  } else if (command === "mcp") {
    await runMcpServer(
      flags.root ?? process.cwd(),
      flags.agent && flags.session ? { id: flags.agent, sessionId: flags.session } : undefined,
    );
  } else if (command === "hooks" && (subcommand === "install" || subcommand === "uninstall")) {
    hooks(subcommand);
  } else if (command === "doctor") {
    doctor();
  } else if (command === "vault") {
    vault();
  } else if (command === "ui") {
    await ui();
  } else if (command === "notify") {
    await notify();
  } else if (command === "top") {
    if (!process.stdout.isTTY || !process.stdin.isTTY) throw new Error("agentbrain top needs a terminal.");
    await runTui(root());
  } else if (command === "on") {
    await on();
  } else if (command === "peers") {
    peers(subcommand, rest[0]);
  } else if (command === "accept") {
    remoteAccept(subcommand);
  } else if (command === "join") {
    await join(subcommand);
  } else if (command === "leave") {
    flags.leave = true;
    await join();
  } else if (command === "machines" && subcommand === "name") {
    machineNameCommand(rest[0]);
  } else if (command === "machines") {
    machines();
  } else if (command === "off") {
    await off();
  } else if (command === "permissions") {
    permissions(subcommand);
  } else if (command === "autopilot") {
    const cwd = root();
    const project = getProject(cwd);
    if (subcommand === "on" || subcommand === "off") saveProject(cwd, { ...project, autopilot: subcommand === "on" });
    else if (subcommand) throw new Error("Usage: agentbrain autopilot [on | off]");
    console.log(`Autopilot is ${getProject(cwd).autopilot === false ? "off: a stopped run waits for you" : "on: a run that fails, crashes or times out goes to the next agent"}.`);
  } else if (command === "local") {
    local(subcommand);
  } else if (command === "lead") {
    lead(subcommand);
  } else if (command === "review") {
    review(subcommand, rest);
  } else if (command === "council") {
    council([subcommand, ...rest].filter(Boolean));
  } else if (command === "checks") {
    checks([subcommand, ...rest].filter(Boolean));
  } else if (command === "message") {
    const cwd = root();
    const text = rest.join(" ");
    if (!subcommand || !text) throw new Error('Usage: agentbrain message <agent|all> "<text>"');
    const message = sendMessage(cwd, { from: callerId() ?? "developer", to: subcommand, text, ...(flags.task ? { task: flags.task } : {}) });
    deliverToChat(cwd, message);
    console.log(`✓ Sent to ${message.to === "all" ? "everyone" : message.to}.`);
  } else if (command === "context") {
    // Exactly what every agent is given for a task, whichever tool it is.
    const cwd = root();
    const id = resolveTaskId(cwd, subcommand, undefined, process.cwd());
    console.log(buildPrompt(cwd, id, cliCommand()));
  } else if (command === "gate") {
    gate(subcommand, rest);
  } else if (command === "models") {
    models(subcommand, rest);
  } else if (command === "history") {
    if (!subcommand) throw new Error("Usage: agentbrain history <file>");
    const cwd = root();
    console.log(formatHistory(fileHistory(cwd, path.resolve(process.cwd(), subcommand))));
  } else if (command === "audit") {
    const cwd = root();
    let text: string;
    if (subcommand) {
      const ranges = auditFile(cwd, path.resolve(process.cwd(), subcommand));
      text = flags.json ? JSON.stringify(ranges, null, 2) : formatFileAudit(cwd, path.resolve(process.cwd(), subcommand), ranges);
    } else {
      const since = flags.since ? new Date(flags.since) : undefined;
      if (since && Number.isNaN(since.getTime())) throw new Error(`--since "${flags.since}" isn't a date (use YYYY-MM-DD).`);
      const entries = auditTrail(cwd, since ? { since: since.toISOString() } : {});
      text = flags.json ? JSON.stringify(entries, null, 2) : formatAudit(entries, since ? `AgentBrain audit trail since ${flags.since}` : undefined);
    }
    if (flags.out) {
      fs.writeFileSync(path.resolve(process.cwd(), flags.out), `${text}\n`);
      console.log(`Wrote ${flags.out}.`);
    } else console.log(text);
  } else if (command === "recall") {
    const query = [subcommand, ...rest].filter(Boolean).join(" ");
    if (!query) throw new Error('Usage: agentbrain recall "<what you are looking for>"');
    const hits = recall(root(), query);
    if (!hits.length) console.log("Nothing in the project's memory matches.");
    for (const h of hits) console.log(`── ${h.note}\n${h.excerpt}\n`);
  } else if (command === "inbox") {
    const cwd = root();
    const me = callerId() ?? "developer";
    const unread = unreadFor(cwd, me);
    if (!unread.length) console.log("No new messages.");
    for (const m of unread) console.log(`${m.at.slice(11, 16)}  ${m.from}${m.to === "all" ? " → everyone" : ""}: ${m.text}`);
    markRead(cwd, me);
  } else if (command === "hook" && subcommand === "claude") {
    await claudeHook();
  } else if (command === "hook" && HOOK_ADAPTERS.some((a) => a.platform === subcommand)) {
    let input = "";
    for await (const chunk of process.stdin) input += chunk;
    let payload: unknown = {};
    try { payload = JSON.parse(input); } catch { /* never get in the agent's way */ }
    const reply = handlePlatformHook(subcommand!, payload);
    if (reply) process.stdout.write(reply);
  } else if (command === "hook" && subcommand === "post-commit") {
    postCommit(process.cwd());
  } else {
    usage();
  }
}

clearParentSession();
main().catch(fail);
