import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createTask, updateTask } from "../src/core/actions.js";
import { delegate } from "../src/core/delegate.js";
import { collectResults, pruneRemoteBranches, serveJobs } from "../src/core/remote.js";
import { pendingReviews } from "../src/core/review.js";
import { sharedContext } from "../src/core/context.js";
import { addPeer, linkTask, hubLink, joinHub, listPeers, localMachineData, machineName, readJobs, writeJobs, remoteMachines, revokePeer, safeName, syncWithHub } from "../src/core/peers.js";
import { getProject, getTask, initStore, saveProject } from "../src/core/store.js";
import { startUiServer } from "../src/ui/server.js";
import { tempRepo } from "./helpers.js";

describe("peers", () => {
  it("syncs tasks both ways through a shared hub, and revoking cuts a peer off", async () => {
    const hub = tempRepo("ab-hub-"); initStore(hub); createTask(hub, "Hub task");
    const peer = tempRepo("ab-peer-"); initStore(peer); createTask(peer, "Peer task");
    const server = await startUiServer(hub, { port: 0, share: true });
    const url = server.url.split("#")[0];
    try {
      const { token } = addPeer(hub, "laptop");
      expect(fs.readFileSync(path.join(hub, ".agentbrain", "peers.json"), "utf8")).not.toContain(token);
      expect((await fetch(`${url}api/peer/sync`, { method: "POST", body: "{}", headers: { "x-agentbrain-peer": "0".repeat(48) } })).status).toBe(403);
      joinHub(peer, url, token);
      expect(hubLink(peer)?.url).toBe(url.replace(/\/$/, ""));
      expect(await syncWithHub(peer)).toBe(1);
      expect(remoteMachines(peer)[0].tasks.map((t) => t.objective)).toContain("Hub task");
      expect(remoteMachines(hub).map((m) => m.machine)).toEqual(["laptop"]);
      expect(remoteMachines(hub)[0].tasks.map((t) => t.objective)).toContain("Peer task");
      expect(listPeers(hub)[0].lastSeen).toBeTruthy();
      expect(revokePeer(hub, "laptop")).toBe(true);
      await expect(syncWithHub(peer)).rejects.toThrow(/rejected/);
      expect(remoteMachines(hub)).toEqual([]);
    } finally { await server.close(); }
  });

  it("uses the machine name chosen in the project, and rejects invalid names", () => {
    const root = tempRepo("ab-name-"); initStore(root);
    const saved = process.env.AGENTBRAIN_MACHINE;
    delete process.env.AGENTBRAIN_MACHINE;
    try {
      saveProject(root, { ...getProject(root), machine: "studio" });
      expect(machineName(root)).toBe("studio");
      expect(() => safeName("../x")).toThrow(/Invalid machine name/);
    } finally {
      if (saved !== undefined) process.env.AGENTBRAIN_MACHINE = saved;
    }
  });

  it("takes its machine name from the hub, without AGENTBRAIN_MACHINE", async () => {
    const hub = tempRepo("ab-hub-"); initStore(hub);
    const peer = tempRepo("ab-peer-"); initStore(peer);
    const server = await startUiServer(hub, { port: 0, share: true });
    const saved = process.env.AGENTBRAIN_MACHINE;
    delete process.env.AGENTBRAIN_MACHINE;
    try {
      const { token } = addPeer(hub, "laptop2");
      joinHub(peer, server.url.split("#")[0], token);
      await syncWithHub(peer);
      expect(hubLink(peer)?.name).toBe("laptop2");
      expect(machineName(peer)).toBe("laptop2");
      expect(localMachineData(peer).machine).toBe("laptop2");
    } finally {
      if (saved !== undefined) process.env.AGENTBRAIN_MACHINE = saved;
      await server.close();
    }
  });

  it("redacts secrets before anything leaves the machine", () => {
    const peer = tempRepo("ab-peer-"); initStore(peer);
    createTask(peer, `Use ghp_${"a".repeat(36)} to push`);
    expect(JSON.stringify(localMachineData(peer))).not.toContain("ghp_a");
    // Agents that can't take work are listed too, so other machines can see why.
    for (const w of localMachineData(peer).workers) expect(typeof w.available).toBe("boolean");
  });

  it("rejects bad machine names and duplicates", () => {
    const hub = tempRepo("ab-hub-"); initStore(hub);
    expect(() => addPeer(hub, "../x")).toThrow();
    addPeer(hub, "a");
    expect(() => addPeer(hub, "a")).toThrow(/already exists/);
  });
});

describe("remote work", () => {
  it("runs a task on another machine, which pushes a branch the originator fetches for review", async () => {
    const sh = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" });
    const hub = tempRepo("ab-hub-"); initStore(hub);
    const bare = fs.mkdtempSync(path.join(os.tmpdir(), "ab-origin-"));
    sh(bare, "init", "-q", "--bare", "--initial-branch=main");
    sh(hub, "remote", "add", "origin", bare); sh(hub, "push", "-q", "origin", "main");
    const peerDir = fs.mkdtempSync(path.join(os.tmpdir(), "ab-clone-"));
    sh(peerDir, "clone", "-q", bare, "."); initStore(peerDir);
    const server = await startUiServer(hub, { port: 0, share: true });
    const self = { command: "true", args: [] };
    // One process plays both machines, so the peer only takes its name while it serves jobs.
    const serve = (dir: string) => { process.env.AGENTBRAIN_MACHINE = "laptop"; try { serveJobs(dir, self); } finally { delete process.env.AGENTBRAIN_MACHINE; } };
    try {
      const { token } = addPeer(hub, "laptop");
      joinHub(peerDir, server.url.split("#")[0], token);
      await syncWithHub(peerDir);
      const { task } = delegate(hub, { prompt: "Add a file", worker: "laptop:any" }, self);
      await syncWithHub(peerDir);
      serve(peerDir);
      expect(readJobs(peerDir).taken).toEqual({}); // not accepting yet
      writeJobs(peerDir, { ...readJobs(peerDir), accept: true });
      serve(peerDir);
      const [taken] = Object.values(readJobs(peerDir).taken);
      const wt = getTask(peerDir, taken).worktree!.path;
      fs.writeFileSync(path.join(wt, "new.txt"), "hi\n");
      sh(wt, "add", "-A"); sh(wt, "commit", "-qm", "Add file");
      const mainBefore = sh(peerDir, "rev-parse", "main").trim();
      updateTask(peerDir, taken, { status: "review" });
      expect(pendingReviews(peerDir)).toEqual([]); // never reviewed on the machine that worked for another
      serve(peerDir);
      const closed = getTask(peerDir, taken);
      expect(closed.status).toBe("done");
      expect(closed.nextAction).toMatch(/^Returned to .* as agentbrain\/remote\//);
      expect(closed.objective).toMatch(/^From /);
      expect(sh(peerDir, "rev-parse", "main").trim()).toBe(mainBefore);
      await syncWithHub(peerDir);
      collectResults(hub);
      const done = getTask(hub, task.id);
      expect(done.status).toBe("review");
      expect(done.review?.worker).toBe("laptop:any");
      expect(fs.readFileSync(path.join(done.worktree!.path, "new.txt"), "utf8")).toBe("hi\n");
      expect(sh(hub, "ls-remote", "--heads", "origin")).toMatch(/agentbrain\/remote\//);
      updateTask(hub, task.id, { status: "done" });
      pruneRemoteBranches(hub);
      expect(sh(hub, "ls-remote", "--heads", "origin")).not.toMatch(/agentbrain\/remote/);
      expect(readJobs(hub).out[0].branch).toBeUndefined();
    } finally { await server.close(); }
  }, 30_000);
});

describe("linked tasks", () => {
  it("shows a linked remote task in the brief, says when it is unseen, and validates links", async () => {
    const hub = tempRepo("ab-link-"); initStore(hub);
    const { token } = addPeer(hub, "laptop");
    const server = await startUiServer(hub, { port: 0, share: true });
    const peer = tempRepo("ab-link-peer-"); initStore(peer); const remote = createTask(peer, "Build the remote half");
    try {
      joinHub(peer, server.url.split("#")[0], token);
      await syncWithHub(peer);
    } finally { await server.close(); }
    const task = createTask(hub, "Local half");
    linkTask(hub, task.id, `laptop:${remote.id}`);
    linkTask(hub, task.id, "ghost:t1");
    const brief = sharedContext(hub, { taskId: task.id });
    expect(brief).toContain("Linked work on other machines");
    expect(brief).toContain("Build the remote half");
    expect(brief).toContain("status \"idle\"");
    expect(brief).toContain("ghost:t1: not seen in the last sync");
    expect(() => linkTask(hub, task.id, "../x:t")).toThrow();
    expect(() => linkTask(hub, task.id, `laptop:${remote.id}`)).toThrow(/already/);
    expect(linkTask(hub, task.id, "ghost:t1", true).links).toHaveLength(1);
  });
});
