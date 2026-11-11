import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { startUiServer } from "../src/ui/server.js";
import { codeRebuilt } from "../src/ui/daemon.js";
import { createTask } from "../src/core/actions.js";
import { setModels } from "../src/core/models.js";
import { initStore, saveSession } from "../src/core/store.js";
import { sessionControl } from "../src/core/headless.js";
import { addToQueue } from "../src/core/queue.js";
import { tempRepo } from "./helpers.js";

async function request(base: string, route: string, options: RequestInit = {}): Promise<Response> {
  return fetch(`${base}${route}`, options);
}

function requestWithHost(port: string, host: string, token: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const request = http.request({ hostname: "127.0.0.1", port, path: "/api/snapshot", headers: { host, "x-agentbrain-token": token } }, (response) => {
      response.resume();
      response.on("end", () => resolve(response.statusCode ?? 0));
    });
    request.on("error", reject);
    request.end();
  });
}

describe("local UI server", () => {
  it("protects and serves the live dashboard APIs", async () => {
    const repo = tempRepo("agentbrain-ui-");
    initStore(repo);
    const task = createTask(repo, "Build the live dashboard");
    const queued = createTask(repo, "Queued dashboard follow-up");
    addToQueue(repo, [queued.id]);
    const sessionId = "ui-session";
    saveSession(repo, {
      schemaVersion: "0.1",
      agentId: "test-agent",
      sessionId,
      taskId: task.id,
      startedAt: new Date().toISOString(),
      mode: "headless",
      pid: process.pid,
      transcript: path.join(repo, "transcript.log"),
    });
    const server = await startUiServer(repo, { port: 0 });
    try {
      const url = new URL(server.url);
      const base = `http://127.0.0.1:${url.port}`;
      const token = url.hash.slice("#token=".length);
      expect((await request(base, "/api/snapshot")).status).toBe(403);
      expect(await requestWithHost(url.port, `example.com:${url.port}`, token)).toBe(403);
      // A token header whose JS string length matches but whose UTF-8 byte length
      // doesn't (a multi-byte character) must be rejected, not crash the server.
      const sameLengthDifferentBytes = `${"a".repeat(token.length - 1)}é`;
      expect(sameLengthDifferentBytes.length).toBe(token.length);
      expect((await request(base, "/api/snapshot", { headers: { "x-agentbrain-token": sameLengthDifferentBytes } })).status).toBe(403);
      expect((await request(base, "/api/snapshot", { headers: { "x-agentbrain-token": token } })).status).toBe(200);
      const snapshot = await (await request(base, "/api/snapshot", { headers: { "x-agentbrain-token": token } })).json() as { tasks: { id: string }[]; queue: { id: string; objective: string; status: string }[] };
      expect(snapshot.tasks.map((item) => item.id)).toContain(task.id);
      expect(snapshot.queue).toEqual([{ id: queued.id, objective: "Queued dashboard follow-up", status: "idle" }]);
      const connectors = await (await request(base, "/api/connectors?all=1", { headers: { "x-agentbrain-token": token } })).json() as { id: string; kind: string; capability: string }[];
      expect(connectors.map((item) => item.id)).toContain("vscode");
      expect(connectors.some((item) => item.kind === "terminal" && item.capability === "start")).toBe(true);
      const message = await request(base, "/api/message", {
        method: "POST",
        headers: { "x-agentbrain-token": token },
        body: JSON.stringify({ sessionId, text: "Please continue" }),
      });
      expect(message.status).toBe(200);
      expect(fs.readFileSync(sessionControl(repo, "test-agent", sessionId).inbox, "utf8")).toContain("Please continue");
      const close = await request(base, "/api/close", {
        method: "POST",
        headers: { "x-agentbrain-token": token },
        body: JSON.stringify({ taskId: task.id, reason: "Accidental task" }),
      });
      expect(close.status).toBe(200);
      const closed = await (await request(base, "/api/snapshot", { headers: { "x-agentbrain-token": token } })).json() as { tasks: { id: string; status: string; completed: string[] }[] };
      expect(closed.tasks.find((item) => item.id === task.id)).toMatchObject({ status: "done" });
      expect(closed.tasks.find((item) => item.id === task.id)?.completed).toContain("Closed manually: Accidental task");
      const page = await request(base, "/");
      expect(page.status).toBe(200);
      const html = await page.text();
      expect(html).toContain("AgentBrain");
      expect(html).toContain("Connectors");
      expect(html).toContain("/api/connectors");
      expect(html).toContain('data-open="\'+esc(t.id)+\'"');
    } finally {
      await server.close();
    }
  });

  it("lists a tier worker, with its model, in the snapshot", async () => {
    const repo = tempRepo("agentbrain-ui-");
    initStore(repo);
    setModels(repo, "claude-code", { lead: "opus", workers: [{ name: "haiku", model: "haiku" }] });
    const server = await startUiServer(repo, { port: 0 });
    try {
      const url = new URL(server.url);
      const base = `http://127.0.0.1:${url.port}`;
      const token = url.hash.slice("#token=".length);
      const snapshot = await (await request(base, "/api/snapshot", { headers: { "x-agentbrain-token": token } })).json() as { workers: { id: string; name: string; model?: string; available: boolean }[] };
      const tier = snapshot.workers.find((w) => w.id === "claude-code.haiku");
      expect(tier).toMatchObject({ id: "claude-code.haiku", model: "haiku" });
      expect(typeof tier?.name).toBe("string");
      expect(typeof tier?.available).toBe("boolean");
    } finally {
      await server.close();
    }
  });

  it("falls back to a free port when the default is busy, and still accepts its own token", async () => {
    const repo = tempRepo("agentbrain-ui-");
    initStore(repo);
    createTask(repo, "Port fallback");
    const blocker = http.createServer(() => {});
    await new Promise<void>((resolve) => blocker.once("error", () => resolve()).listen(4747, "127.0.0.1", () => resolve()));
    const server = await startUiServer(repo);
    try {
      const url = new URL(server.url);
      expect(url.port).not.toBe("4747");
      const token = url.hash.replace("#token=", "");
      const response = await request(url.origin, "/api/snapshot", { headers: { "x-agentbrain-token": token } });
      expect(response.status).toBe(200);
      expect((await response.json()).tasks[0].objective).toBe("Port fallback");
      expect((await request(url.origin, "/api/snapshot", { headers: { "x-agentbrain-token": "x".repeat(48) } })).status).toBe(403);
    } finally {
      await server.close();
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });

  it("rejects file paths outside the repository", async () => {
    const repo = tempRepo("agentbrain-ui-");
    initStore(repo);
    const testFile = path.join(repo, "test.txt");
    fs.writeFileSync(testFile, "test content");
    execFileSync("git", ["init"], { cwd: repo });
    execFileSync("git", ["add", "test.txt"], { cwd: repo });
    execFileSync("git", ["commit", "-m", "test"], { cwd: repo, env: { ...process.env, GIT_AUTHOR_NAME: "test", GIT_AUTHOR_EMAIL: "test@test.com", GIT_COMMITTER_NAME: "test", GIT_COMMITTER_EMAIL: "test@test.com" } });
    const server = await startUiServer(repo, { port: 0 });
    try {
      const url = new URL(server.url);
      const base = `http://127.0.0.1:${url.port}`;
      const token = url.hash.slice("#token=".length);
      expect((await request(base, "/api/audit?file=../../etc/passwd", { headers: { "x-agentbrain-token": token } })).status).toBe(400);
      expect((await request(base, "/api/audit?file=/etc/passwd", { headers: { "x-agentbrain-token": token } })).status).toBe(400);
      expect((await request(base, "/api/audit?file=a/../../etc/passwd", { headers: { "x-agentbrain-token": token } })).status).toBe(400);
      expect((await request(base, "/api/history?file=../../etc/passwd", { headers: { "x-agentbrain-token": token } })).status).toBe(400);
      expect((await request(base, "/api/history?file=/etc/passwd", { headers: { "x-agentbrain-token": token } })).status).toBe(400);
      expect((await request(base, "/api/history?file=a/../../etc/passwd", { headers: { "x-agentbrain-token": token } })).status).toBe(400);
      const auditResp = await request(base, "/api/audit?file=test.txt", { headers: { "x-agentbrain-token": token } });
      expect(auditResp.status).toBe(200);
      const historyResp = await request(base, "/api/history?file=test.txt", { headers: { "x-agentbrain-token": token } });
      expect(historyResp.status).toBe(200);
    } finally {
      await server.close();
    }
  });
});

describe("codeRebuilt", () => {
  it("is false until the mtime moves away from the startup mtime", () => {
    expect(codeRebuilt(100, undefined, { mtimeMs: 100, size: 10 })).toBe(false);
    expect(codeRebuilt(100, { mtimeMs: 100, size: 10 }, { mtimeMs: 100, size: 10 })).toBe(false);
  });

  it("is false on the first poll after the mtime changes, with nothing to compare yet", () => {
    expect(codeRebuilt(100, undefined, { mtimeMs: 200, size: 50 })).toBe(false);
  });

  it("is false while the file is still being written (size still changing)", () => {
    expect(codeRebuilt(100, { mtimeMs: 200, size: 30 }, { mtimeMs: 200, size: 50 })).toBe(false);
  });

  it("is true once the new mtime and size hold across two consecutive polls", () => {
    expect(codeRebuilt(100, { mtimeMs: 200, size: 50 }, { mtimeMs: 200, size: 50 })).toBe(true);
  });

  it("is false if the mtime changes again between polls, even with a matching size", () => {
    expect(codeRebuilt(100, { mtimeMs: 200, size: 50 }, { mtimeMs: 300, size: 50 })).toBe(false);
  });
});

describe("peer management", () => {
  it("adds and revokes a machine behind the UI token", async () => {
    const repo = tempRepo();
    initStore(repo);
    const server = await startUiServer(repo, { port: 0 });
    try {
      const url = new URL(server.url);
      const base = `http://127.0.0.1:${url.port}`;
      const headers = { "x-agentbrain-token": url.hash.slice("#token=".length) };
      const send = (route: string, name: string, h: Record<string, string> = headers) => request(base, route, { method: "POST", headers: h, body: JSON.stringify({ name }) });
      expect((await send("/api/peers/add", "laptop", {})).status).toBe(403);
      expect((await send("/api/peers/add", "bad name!")).status).toBe(400);
      const added = await (await send("/api/peers/add", "laptop")).json() as { name: string; token: string };
      expect(added.name).toBe("laptop");
      expect(added.token.length).toBeGreaterThan(20);
      const peers = async () => (await (await request(base, "/api/machines", { headers })).json() as { peers: { name: string }[] }).peers;
      expect((await peers()).map((p) => p.name)).toEqual(["laptop"]);
      expect((await send("/api/peers/revoke", "laptop", {})).status).toBe(403);
      expect(await (await send("/api/peers/revoke", "laptop")).json()).toEqual({ ok: true });
      expect(await peers()).toEqual([]);
    } finally {
      await server.close();
    }
  });
});
