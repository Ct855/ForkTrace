import { syncBuiltinESMExports } from "node:module";
import { spawnSync } from "node:child_process";
import ts from "typescript";
import { extractText } from "../packages/dsh-plugin/lib/fork-service.js";
import { vi, describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { Readable } from "node:stream";
import { apply as applyDshPlugin } from "../packages/dsh-plugin/lib/index.js";

const tempDirs: string[] = [];
function mkTemp(prefix: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

function createMockHost(sessionId: string, cwd: string) {
  const events: any[] = [];
  const listeners = new Map<string, Set<(...args: any[]) => void>>();
  const routes = new Map<string, (req: any, res: any) => Promise<void> | void>();
  const effects: Array<() => void> = [];
  const forkCalls: any[] = [];
  const createdAgents: any[] = [];
  const mountedPresets: string[] = [];
  const renamedTitles: Array<{ sessionId: string; title: string }> = [];
  const wdMoves: Array<{ sessionId: string; cwd: string }> = [];
  const workspaces = new Map<string, { id: string; path: string; title: string; sessionIds: string[] }>();

  const sessionObj = {
    id: sessionId,
    header: { id: sessionId, cwd, title: "重构登录流程" },
    snapshotEvents: () => [...events],
    append: (type: string, data: any) => {
      const ev = { seq: events.length, type, data, time: Date.now() };
      events.push(ev);
      for (const fn of listeners.get("session/event") || []) {
        fn(sessionObj, ev);
      }
      return ev;
    },
    data: {
      fork: async (childId: string, options: any) => {
        forkCalls.push({ childId, options });
        return {
          id: childId,
          header: { id: childId, cwd: options?.meta?.cwd ?? cwd },
          inheritedAt: options?.at,
          appended: [] as any[],
        };
      },
    },
  };

  const ctx: any = {
    logger: { warn: () => {}, info: () => {} },
    on(eventName: string, fn: (...args: any[]) => void) {
      if (!listeners.has(eventName)) listeners.set(eventName, new Set());
      listeners.get(eventName)!.add(fn);
      return () => listeners.get(eventName)?.delete(fn);
    },
    effect(fn: () => any) {
      const dispose = fn();
      if (typeof dispose === "function") effects.push(dispose);
      return dispose;
    },
    inject(_deps: string[], cb: (host: any) => void) {
      cb(ctx);
    },
    get(key: string) {
      return ctx[key];
    },
    webServer: {
      register(spec: { path: string; handler: any }) {
        routes.set(spec.path, spec.handler);
        return () => routes.delete(spec.path);
      },
    },
    sessions: {
      get: (id: string) => (id === sessionId ? sessionObj : undefined),
    },
    sessionQuery: {
      observeSession: async (id: string) => {
        if (id !== sessionId) throw new Error("not found");
        return {
          header: sessionObj.header,
          events: [...events],
          data: sessionObj.data,
          [Symbol.dispose]() {},
        };
      },
    },
    agentDefaultModel: {
      currentSelection: () => ({ provider: "deepseek-account", model: "deepseek-chat" }),
    },
    agentPresets: {
      presetForSession: () => "coding-default",
      resolve: async (id?: string) => ({ id: id || "coding-default" }),
      mount: async (_agentCtx: any, id: string) => {
        mountedPresets.push(id);
      },
    },
    sessionTitle: {
      rename: (sess: any, title: string) => {
        renamedTitles.push({ sessionId: sess.id, title });
      },
    },
    agents: {
      createFromData: async (childData: any, options: any) => {
        if (typeof options?.setup === "function") {
          await options.setup({ id: childData.id });
        }
        const childSession = {
          id: childData.id,
          header: childData.header,
          appended: childData.appended,
          append: (type: string, data: any) => {
            childData.appended.push({ type, data });
          },
        };
        const agent = { id: childData.id, session: childSession, options };
        createdAgents.push(agent);
        return agent;
      },
    },
    workingDirectory: {
      get: (sess: any) => sess?.header?.cwd ?? cwd,
      set: async (agent: any, targetDir: string) => {
        wdMoves.push({ sessionId: agent.id, cwd: targetDir });
        agent.session.header.cwd = targetDir;
        return targetDir;
      },
    },
    workspaceRegistry: {
      create: async (dirPath: string, title: string) => {
        const canonical = fs.realpathSync(dirPath);
        let rec = workspaces.get(canonical);
        if (!rec) {
          rec = { id: `ws-${workspaces.size + 1}`, path: canonical, title, sessionIds: [] };
          workspaces.set(canonical, rec);
        }
        return {
          id: rec.id,
          record: rec,
          attachSession: async (sid: string) => {
            rec!.sessionIds.push(sid);
          },
        };
      },
    },
  };

  async function callRoute(
    method: string,
    urlPath: string,
    body?: any,
    headers: Record<string, string> = { host: "127.0.0.1:41234" },
  ) {
    const u = new URL(urlPath, "http://127.0.0.1");
    const handler = routes.get(u.pathname);
    if (!handler) throw new Error(`Route not found: ${u.pathname}`);
    const payload = body !== undefined ? Buffer.from(JSON.stringify(body), "utf8") : Buffer.alloc(0);
    const req = Readable.from(payload.length ? [payload] : []) as any;
    req.method = method;
    req.url = urlPath;
    req.headers = headers;

    let statusCode = 200;
    let rawBody = "";
    const res = {
      writeHead(code: number) {
        statusCode = code;
      },
      end(chunk?: string) {
        if (chunk) rawBody += chunk;
      },
    };
    await handler(req, res);
    return {
      status: statusCode,
      body: rawBody ? JSON.parse(rawBody) : null,
    };
  }

  return {
    ctx,
    sessionObj,
    forkCalls,
    createdAgents,
    mountedPresets,
    renamedTitles,
    wdMoves,
    workspaces,
    callRoute,
    dispose: () => {
      for (const fn of effects) fn();
    },
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("Timed out waiting for condition");
    await new Promise((r) => setTimeout(r, 30));
  }
}

describe("forktrace-dsh-plugin", () => {
  it("auto-snapshots turns and forks historical Turn 1 files + conversation into an isolated branch", async () => {
    const home = mkTemp("ft-dsh-home-");
    const sandbox = mkTemp("ft-dsh-sandbox-");
    const projectDir = path.join(sandbox, "my-app");
    fs.mkdirSync(projectDir, { recursive: true });
    fs.writeFileSync(path.join(projectDir, "app.ts"), "export const ver = 'v1';\n");
    fs.writeFileSync(path.join(projectDir, ".env"), "SECRET=do-not-copy\n");

    const host = createMockHost("session-main-1", projectDir);
    applyDshPlugin(host.ctx, { enabled: true, autoSnapshotOnTurnEnd: true, home });

    try {
      // Turn 1 (seq 0..3) using real DSH 0.3.0-rc.4 nested message.id payload shape
      host.sessionObj.append("turn/start", { turn: 1 });
      host.sessionObj.append("user/message", { id: "u-1", content: [{ type: "text", text: "实现 v1" }] });
      host.sessionObj.append("assistant/message", {
        turn: 1,
        step: 1,
        message: { id: "msg-1", content: [{ type: "text", text: "已完成 v1 版本" }] },
      });
      host.sessionObj.append("turn/end", { turn: 1 });

      // Poll inspect until Turn 1 snapshot is persisted
      let inspect1: any;
      const startPoll = Date.now();
      while (Date.now() - startPoll < 4000) {
        const res = await host.callRoute("GET", "/dsh-forktrace/inspect?sessionId=session-main-1&messageId=msg-1");
        if (res.body?.snapshot?.match === "exact-message") {
          inspect1 = res.body;
          break;
        }
        await new Promise((r) => setTimeout(r, 40));
      }
      expect(inspect1).toBeTruthy();
      expect(inspect1.boundarySeq).toBe(3);
      expect(inspect1.turn).toBe(1);
      expect(inspect1.canCopyFiles).toBe(true);

      // Turn 2 mutates files (seq 4..7)
      fs.writeFileSync(path.join(projectDir, "app.ts"), "export const ver = 'v2-broken';\n");
      fs.writeFileSync(path.join(projectDir, "extra.ts"), "export const oops = true;\n");
      host.sessionObj.append("turn/start", { turn: 2 });
      host.sessionObj.append("user/message", { id: "u-2", content: [{ type: "text", text: "改坏试试" }] });
      host.sessionObj.append("assistant/message", {
        turn: 2,
        step: 1,
        message: { id: "msg-2", content: [{ type: "text", text: "改成 v2-broken" }] },
      });
      host.sessionObj.append("turn/end", { turn: 2 });

      // Wait for Turn 2 snapshot
      const startPoll2 = Date.now();
      while (Date.now() - startPoll2 < 4000) {
        const res = await host.callRoute("GET", "/dsh-forktrace/inspect?sessionId=session-main-1&messageId=msg-2");
        if (res.body?.snapshot?.match === "exact-message") break;
        await new Promise((r) => setTimeout(r, 40));
      }

      // Now fork from Turn 1 (msg-1) even though Turn 2 already mutated the workspace!
      const targetDir = path.join(sandbox, "my-app-forks", "try-alt");
      const forkRes = await host.callRoute("POST", "/dsh-forktrace/fork", {
        sessionId: "session-main-1",
        messageId: "msg-1",
        branchName: "try-alt",
        copyFiles: true,
        targetDir,
      });

      expect(forkRes.status).toBe(200);
      expect(forkRes.body.ok).toBe(true);
      expect(forkRes.body.snapshotMode).toBe("historical-snapshot");
      expect(forkRes.body.boundarySeq).toBe(3);
      expect(forkRes.body.turn).toBe(1);

      // New branch directory has EXACT Turn 1 files, NOT Turn 2 files, and NO secrets
      const canonicalTarget = fs.realpathSync(targetDir);
      expect(fs.readFileSync(path.join(canonicalTarget, "app.ts"), "utf8")).toBe("export const ver = 'v1';\n");
      expect(fs.existsSync(path.join(canonicalTarget, "extra.ts"))).toBe(false);
      expect(fs.existsSync(path.join(canonicalTarget, ".env"))).toBe(false);

      // Original project directory remains untouched at Turn 2
      expect(fs.readFileSync(path.join(projectDir, "app.ts"), "utf8")).toBe("export const ver = 'v2-broken';\n");
      expect(fs.existsSync(path.join(projectDir, "extra.ts"))).toBe(true);

      // Native DSH session fork called at exact Turn 1 boundary with new cwd
      expect(host.forkCalls).toHaveLength(1);
      expect(host.forkCalls[0].options.at).toBe(3);
      expect(host.forkCalls[0].options.meta.cwd).toBe(canonicalTarget);

      // Working directory moved, preset mounted, title renamed, and workspace attached
      expect(host.wdMoves).toEqual([{ sessionId: forkRes.body.childSessionId, cwd: canonicalTarget }]);
      expect(host.mountedPresets).toEqual(["coding-default"]);
      expect(host.renamedTitles).toEqual([
        { sessionId: forkRes.body.childSessionId, title: "[分支:try-alt] 重构登录流程" },
      ]);
      expect(host.workspaces.get(canonicalTarget)?.sessionIds).toContain(forkRes.body.childSessionId);

      // Inspect now lists the newly created branch
      const afterInspect = await host.callRoute(
        "GET",
        "/dsh-forktrace/inspect?sessionId=session-main-1&messageId=msg-1",
      );
      expect(afterInspect.body.existingForks.length).toBe(1);
      expect(afterInspect.body.existingForks[0].branch_name).toBe("try-alt");
    } finally {
      host.dispose();
    }
  });

  it("supports memory-only fork and live-workspace fallback, and blocks unsafe targets & remote hosts", async () => {
    const home = mkTemp("ft-dsh-home-");
    const sandbox = mkTemp("ft-dsh-sandbox-");
    const projectDir = path.join(sandbox, "repo");
    fs.mkdirSync(projectDir, { recursive: true });
    fs.writeFileSync(path.join(projectDir, "index.js"), "console.log('hi');\n");
    fs.writeFileSync(path.join(projectDir, ".env.local"), "TOKEN=abc\n");

    const host = createMockHost("session-legacy", projectDir);
    // Disable autoSnapshot to simulate a session that existed prior to plugin install
    applyDshPlugin(host.ctx, { enabled: true, autoSnapshotOnTurnEnd: false, home });

    try {
      host.sessionObj.append("turn/start", { turn: 1 });
      host.sessionObj.append("user/message", { id: "u-1", content: "hello" });
      host.sessionObj.append("assistant/message", { id: "a-1", content: "world" });
      host.sessionObj.append("turn/end", { turn: 1 });

      // 1. Remote host header rejected
      const forbidden = await host.callRoute(
        "GET",
        "/dsh-forktrace/status",
        undefined,
        { host: "evil.example.com" },
      );
      expect(forbidden.status).toBe(403);

      // 2. Reject target inside source directory
      const insideErr = await host.callRoute("POST", "/dsh-forktrace/fork", {
        sessionId: "session-legacy",
        messageId: "a-1",
        branchName: "bad",
        copyFiles: true,
        targetDir: path.join(projectDir, "nested-fork"),
      });
      expect(insideErr.status).toBe(400);
      expect(insideErr.body.error).toContain("ERR_TARGET_INSIDE_SOURCE");

      // 3. Reject non-empty existing target directory
      const nonEmpty = path.join(sandbox, "existing");
      fs.mkdirSync(nonEmpty, { recursive: true });
      fs.writeFileSync(path.join(nonEmpty, "keep.txt"), "do not overwrite");
      const nonEmptyErr = await host.callRoute("POST", "/dsh-forktrace/fork", {
        sessionId: "session-legacy",
        messageId: "a-1",
        branchName: "bad2",
        copyFiles: true,
        targetDir: nonEmpty,
      });
      expect(nonEmptyErr.status).toBe(400);
      expect(nonEmptyErr.body.error).toContain("ERR_TARGET_NOT_EMPTY");

      // 4. Live-workspace fallback copies safe files and skips secrets
      const liveTarget = path.join(sandbox, "repo-live-copy");
      const liveRes = await host.callRoute("POST", "/dsh-forktrace/fork", {
        sessionId: "session-legacy",
        messageId: "a-1",
        branchName: "live-fork",
        copyFiles: true,
        targetDir: liveTarget,
      });
      expect(liveRes.status).toBe(200);
      expect(liveRes.body.snapshotMode).toBe("live-workspace-copy");
      expect(fs.readFileSync(path.join(liveTarget, "index.js"), "utf8")).toBe("console.log('hi');\n");
      expect(fs.existsSync(path.join(liveTarget, ".env.local"))).toBe(false);

      // 5. Memory-only fork keeps original cwd without copying files
      const memRes = await host.callRoute("POST", "/dsh-forktrace/fork", {
        sessionId: "session-legacy",
        messageId: "a-1",
        branchName: "mem-only",
        copyFiles: false,
      });
      expect(memRes.status).toBe(200);
      expect(memRes.body.snapshotMode).toBe("memory-only");
      expect(memRes.body.materializedFiles).toBe(0);
      expect(memRes.body.targetDir).toBe(projectDir);

      // 6. Rejects unknown messageId instead of silently falling back to latest turn
      const missingMsg = await host.callRoute("GET", "/dsh-forktrace/inspect?sessionId=session-legacy&messageId=non-existent-id");
      expect(missingMsg.status).toBe(400);
      expect(missingMsg.body.error).toContain("ERR_MESSAGE_NOT_FOUND");

      // 7. Rejects forking an open in-progress turn
      host.sessionObj.append("turn/start", { turn: 2 });
      host.sessionObj.append("user/message", { id: "u-2", content: "running..." });
      host.sessionObj.append("assistant/message", { id: "a-running", content: "partial" });
      const runningErr = await host.callRoute("POST", "/dsh-forktrace/fork", {
        sessionId: "session-legacy",
        messageId: "a-running",
        branchName: "too-early",
        copyFiles: false,
      });
      expect(runningErr.status).toBe(400);
      expect(runningErr.body.error).toContain("ERR_TURN_IN_PROGRESS");
    } finally {
      host.dispose();
    }
  });

  it("compacts shared CAS delta pool, freezes/thaws branch disk space, and cherry-picks good code safely even from frozen branches", async () => {
    const home = mkTemp("ft-dsh-home-");
    const sandbox = mkTemp("ft-dsh-sandbox-");
    const projectDir = path.join(sandbox, "big-app");
    fs.mkdirSync(projectDir, { recursive: true });
    // Create a repetitive multi-KB text file so delta compression has real material to compress
    const baseBody = Array.from({ length: 400 }, (_, i) => `export const line_${i} = "shared-payload-${i}";`).join("\n") + "\n";
    fs.writeFileSync(path.join(projectDir, "big.ts"), baseBody);
    fs.writeFileSync(path.join(projectDir, "shared.ts"), "export const mode = 'orig';\n");

    const host = createMockHost("session-opt", projectDir);
    applyDshPlugin(host.ctx, { enabled: true, autoSnapshotOnTurnEnd: true, home });

    try {
      // Turn 1 snapshot
      host.sessionObj.append("turn/start", { turn: 1 });
      host.sessionObj.append("user/message", { id: "u-1", content: [{ type: "text", text: "init" }] });
      host.sessionObj.append("assistant/message", {
        turn: 1,
        step: 1,
        message: { id: "m-1", content: [{ type: "text", text: "ok" }] },
      });
      host.sessionObj.append("turn/end", { turn: 1 });

      const t0 = Date.now();
      while (Date.now() - t0 < 4000) {
        const res = await host.callRoute("GET", "/dsh-forktrace/inspect?sessionId=session-opt&messageId=m-1");
        if (res.body?.snapshot?.match === "exact-message") break;
        await new Promise((r) => setTimeout(r, 40));
      }

      // Create branch from Turn 1
      const branchDir = path.join(sandbox, "big-app-forks", "feat-good");
      const forkRes = await host.callRoute("POST", "/dsh-forktrace/fork", {
        sessionId: "session-opt",
        messageId: "m-1",
        branchName: "feat-good",
        copyFiles: true,
        targetDir: branchDir,
      });
      expect(forkRes.status).toBe(200);
      const childId = forkRes.body.childSessionId;

      // In branch: modify big.ts slightly (good fix), add good-helper.ts, and modify shared.ts
      fs.writeFileSync(path.join(branchDir, "big.ts"), baseBody + "export const fix = true;\n");
      fs.writeFileSync(path.join(branchDir, "good-helper.ts"), "export const help = () => 42;\n");
      fs.writeFileSync(path.join(branchDir, "shared.ts"), "export const mode = 'branch-edit';\n");

      // Meanwhile in original dir: also edit shared.ts to simulate a conflict!
      fs.writeFileSync(path.join(projectDir, "shared.ts"), "export const mode = 'main-edit';\n");

      // 1. Compact shared CAS pool (delta compression across parent & child repos)
      const compactRes = await host.callRoute("POST", "/dsh-forktrace/compact");
      expect(compactRes.status).toBe(200);
      expect(compactRes.body.ok).toBe(true);
      expect(compactRes.body.reposCompacted).toBeGreaterThanOrEqual(2);

      // 2. Freeze branch -> reclaims disk space by removing working files while preserving compressed snapshot
      const freezeRes = await host.callRoute("POST", "/dsh-forktrace/freeze", {
        childSessionId: childId,
      });
      expect(freezeRes.status).toBe(200);
      expect(freezeRes.body.bytesReclaimed).toBeGreaterThan(10000);
      expect(fs.existsSync(path.join(branchDir, "big.ts"))).toBe(false);
      expect(fs.existsSync(path.join(branchDir, "good-helper.ts"))).toBe(false);

      // 3. Cherry-pick inspect works DIRECTLY on the frozen branch (without thawing!)
      const pickInspect = await host.callRoute(
        "GET",
        "/dsh-forktrace/cherry-pick?childSessionId=" + encodeURIComponent(childId),
      );
      expect(pickInspect.status).toBe(200);
      expect(pickInspect.body.branchStatus).toBe("frozen");
      const byPath = new Map<string, any>(pickInspect.body.files.map((f: any) => [f.path, f]));
      expect(byPath.get("big.ts")?.kind).toBe("modified");
      expect(byPath.get("big.ts")?.conflict).toBe(false);
      expect(byPath.get("good-helper.ts")?.kind).toBe("added");
      expect(byPath.get("shared.ts")?.conflict).toBe(true);

      expect(pickInspect.body.expectedSourceHashes["good-helper.ts"]).toBeNull();
      for (const hashes of [{}, { "good-helper.ts": null }]) {
        const missing = await host.callRoute("POST", "/dsh-forktrace/cherry-pick", {
          childSessionId: childId, files: ["good-helper.ts", "big.ts"], expectedSourceHashes: hashes,
        });
        expect(missing.body.error).toContain("ERR_SOURCE_HASH_REQUIRED");
        expect(fs.existsSync(path.join(projectDir, "good-helper.ts"))).toBe(false);
      }

      // 4. Reject conflicting file unless overwriteConflicts=true
      const conflictErr = await host.callRoute("POST", "/dsh-forktrace/cherry-pick", {
        childSessionId: childId,
        files: ["shared.ts"],
        expectedSourceHashes: pickInspect.body.expectedSourceHashes,
        overwriteConflicts: false,
      });
      expect(conflictErr.status).toBe(400);
      expect(conflictErr.body.error).toContain("ERR_CONFLICT");

      // 5. Safely cherry-pick ONLY good-helper.ts and big.ts from the frozen branch into original dir
      const pickApply = await host.callRoute("POST", "/dsh-forktrace/cherry-pick", {
        childSessionId: childId,
        files: ["good-helper.ts", "big.ts"],
        expectedSourceHashes: pickInspect.body.expectedSourceHashes,
      });
      expect(pickApply.status).toBe(200);
      expect(pickApply.body.appliedFiles).toHaveLength(2);
      expect(pickApply.body.safetyNodeId).toBeTruthy();
      expect(fs.readFileSync(path.join(projectDir, "good-helper.ts"), "utf8")).toBe("export const help = () => 42;\n");
      expect(fs.readFileSync(path.join(projectDir, "big.ts"), "utf8")).toContain("export const fix = true;");
      // Conflicting shared.ts in original dir remained untouched!
      expect(fs.readFileSync(path.join(projectDir, "shared.ts"), "utf8")).toBe("export const mode = 'main-edit';\n");

      // 6. Optimistic lock rejects stale expectedSourceHashes after original dir changed
      const staleErr = await host.callRoute("POST", "/dsh-forktrace/cherry-pick", {
        childSessionId: childId,
        files: ["shared.ts"],
        expectedSourceHashes: { "shared.ts": "0000000000000000000000000000000000000000" },
        overwriteConflicts: true,
      });
      expect(staleErr.status).toBe(400);
      expect(staleErr.body.error).toContain("ERR_SOURCE_CHANGED");

      // A file created after archival must survive a restore attempt.
      const collision = path.join(branchDir, "shared.ts");
      fs.writeFileSync(collision, "do not overwrite");
      const protectedRestore = await host.callRoute("POST", "/dsh-forktrace/thaw", {
        childSessionId: childId,
      });
      expect(protectedRestore.body.error).toContain("ERR_RESTORE_CONFLICT");
      expect(fs.existsSync(path.join(branchDir, ".forktrace-frozen.json"))).toBe(true);
      expect(fs.existsSync(path.join(branchDir, "big.ts"))).toBe(false);
      expect(fs.readFileSync(collision, "utf8")).toBe("do not overwrite");
      fs.unlinkSync(collision);

      // 7. Thaw restores all frozen branch files byte-for-byte back to branchDir
      const thawRes = await host.callRoute("POST", "/dsh-forktrace/thaw", {
        childSessionId: childId,
      });
      expect(thawRes.status).toBe(200);
      expect(thawRes.body.restoredFiles).toBe(3);
      expect(fs.readFileSync(path.join(branchDir, "big.ts"), "utf8")).toBe(baseBody + "export const fix = true;\n");
      expect(fs.readFileSync(path.join(branchDir, "good-helper.ts"), "utf8")).toBe("export const help = () => 42;\n");

      // 8. Storage report returns live metrics
      const storageRes = await host.callRoute("GET", "/dsh-forktrace/storage");
      expect(storageRes.status).toBe(200);
      expect(storageRes.body.pool.repoCount).toBeGreaterThanOrEqual(2);
      expect(storageRes.body.branches.length).toBeGreaterThanOrEqual(1);
    } finally {
      host.dispose();
    }
  }, 25000);

  it("loads client.js in DSH __ModuleLoader__ and registers assistant-actions + overlay slots", () => {
    const clientCode = fs.readFileSync(
      path.resolve("packages/dsh-plugin/client.js"),
      "utf8",
    );
    let loadedMod: any = null;
    const registeredSlots: any[] = [];

    const mockReact = {
      Fragment: Symbol("Fragment"),
      Component: class {},
      createElement: (...args: any[]) => ({ args }),
      useState: (init: any) => [init, () => {}],
      useEffect: () => {},
    };

    const sandbox: any = {
      window: {
        __ModuleLoader__: {
          load({ id, factory }: any) {
            expect(id).toBe("forktrace-dsh-plugin");
            loadedMod = factory((reqId: string) => {
              if (reqId === "react") return mockReact;
              if (reqId === "react-dom") return { createPortal: (node: any) => node };
              throw new Error("unexpected require " + reqId);
            });
          },
        },
      },
      console,
      URL,
      encodeURIComponent,
      setTimeout,
    };

    vm.runInNewContext(clientCode, sandbox);
    expect(loadedMod).toBeTruthy();
    expect(loadedMod.name).toBe("forktrace-dsh-plugin");
    expect(typeof loadedMod.apply).toBe("function");

    const mockCtx = {
      inject: (_deps: string[], fn: any) => fn(mockCtx),
      slots: {
        inject: (_name: string, fn: any) => fn(),
        register: (spec: any, comp: any) => {
          registeredSlots.push({ spec, comp });
          return () => {};
        },
      },
    };
    loadedMod.apply(mockCtx);

    const names = registeredSlots.map((r) => r.spec.name);
    expect(names).toContain("conversation.chat.assistant-actions");
    expect(names).toContain("shell.overlay");
    expect(names).toContain("plugins.row.config");
  });
});

import { BranchIndexStore } from "../packages/dsh-plugin/lib/store.js";
import {
  LARGE_MAX_BYTES,
  LARGE_MIN_BYTES,
  LargeCasPool,
  hashFileStream,
  scanLargeFiles,
} from "../packages/dsh-plugin/lib/large-cas.js";
import { createHash } from "node:crypto";

it("counts reused paths once and blocks stale operations across sessions", async () => {
  const root = mkTemp("ft-reused-");
  const store = new BranchIndexStore(path.join(root, "home"));
  const dir = path.join(root, "branch");
  fs.mkdirSync(dir);
  const record = (id: string, targetCwd = dir) => store.recordFork({
    childSessionId: id, branchName: "test", parentSessionId: "parent-" + id,
    parentSeq: 1, targetCwd, snapshotMode: "historical-snapshot",
    childSnapHome: store.snapshotHomeFor(dir),
  });
  try {
    record("old");
    record("new", process.platform === "win32" ? dir.toUpperCase() : dir);
    fs.writeFileSync(path.join(dir, "sample"), "12345");
    const report = store.getStorageReport();
    expect(report.activeBranchesBytes).toBe(5);
    expect(report.branches.map(b => b.child_session_id)).toEqual(["new"]);
    expect(store.getStorageReport("parent-old").activeBranchesBytes).toBe(0);
    expect(store.getForkOrigin("old").superseded).toBe(true);
    await expect(store.freezeBranch("old")).rejects.toThrow("ERR_BRANCH_UNAVAILABLE");
    await expect(store.thawBranch("old")).rejects.toThrow("ERR_BRANCH_UNAVAILABLE");
    await expect(store.inspectCherryPick("old")).rejects.toThrow("ERR_BRANCH_UNAVAILABLE");
    fs.writeFileSync(path.join(dir, ".forktrace-frozen.json"), '{"childSessionId":"old"}');
    await expect(store.freezeBranch("new")).rejects.toThrow("ERR_BRANCH_UNAVAILABLE");
    fs.renameSync(dir, dir + "-prior");
    expect(store.getForkOrigin("new").issue).toContain("丢失");
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "keep"), "safe");
    await expect(store.freezeBranch("new")).rejects.toThrow("ERR_BRANCH_UNAVAILABLE");
    expect(fs.readFileSync(path.join(dir, "keep"), "utf8")).toBe("safe");
  } finally { store.close(); }
});

it("retains success and backup details through the automatic diff refresh", async () => {
  const client = fs.readFileSync("packages/dsh-plugin/client.js", "utf8");
  const ast = ts.createSourceFile("client.js", client, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const handlers = new Map<string, string>();
  function visit(node: ts.Node) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      handlers.set(node.name.text, node.initializer.getText(ast));
    }
    ts.forEachChild(node, visit);
  }
  visit(ast);
  const handler = (name: string) => "const " + name + " = " + handlers.get(name) + ";";
  let notice = "";
  const noop = () => {};
  const run = vm.runInNewContext(
    handler("loadCherryPick") + handler("onApplyCherryPick") +
    " (async () => { await onApplyCherryPick(); return loadCherryPick; })()", {
      React: { useCallback: (f: Function) => f },
      pickData: { childSessionId: "branch" }, busy: false, overwriteConflicts: false,
      selectedFiles: { a: true, b: true },
      setNotice: (value: string) => { notice = value; },
      setError: noop, setBusy: noop, setPickData: noop, setSelectedFiles: noop,
      setOverwriteConflicts: noop,
      apiJson: async (_url: string, opts?: any) => opts?.method === "POST"
        ? { appliedFiles: ["a", "b"], safetyNodeId: "backup-id" } : { files: [] },
    });
  const reload = await run;
  expect(notice).toContain("已安全合回 2 个文件");
  expect(notice).toContain("backup-id");
  await reload("other");
  expect(notice).toBe("");
});

it("excludes reasoning from previews including reasoning-only turns", () => {
  const privateBlock = { type: "reasoning", text: "private" };
  expect(extractText([privateBlock, "A", { type: "text", text: "B" }, { text: "old" }])).toBe("AB");
  expect(extractText([privateBlock])).toBe("");
  expect(extractText([privateBlock, { text: "legacy" }])).toBe("legacy");
});

it("rolls back partial writes, retries, protects junctions and reuses deleted archives", async () => {
  const root = mkTemp("ft-recovery-");
  const store = new BranchIndexStore(path.join(root, "home"));
  const sourceCwd = path.join(root, "src");
  const targetDir = path.join(root, "branch");
  const outside = path.join(root, "outside");
  fs.mkdirSync(sourceCwd);
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(sourceCwd, "base.txt"), "base");
  const options = { sourceCwd, targetDir, branchName: "retry", parentSessionId: "parent" };
  const create = async (childSessionId: string) => {
    const copy = await store.materializeBranchFiles(options);
    store.recordFork({ ...options, ...copy, childSessionId, parentSeq: 1,
      targetCwd: targetDir, baseNodeId: copy.childProject.nodeId, snapshotMode: "live-workspace-copy" });
  };
  try {
    const { ft } = await store.openForkTrace(sourceCwd);
    try { ft.init(); } finally { ft.close(); }
    await create("first");
    fs.mkdirSync(path.join(targetDir, "a"));
    for (const file of ["1", "2", "3"]) fs.writeFileSync(path.join(targetDir, "a", file), "ok");
    await store.freezeBranch("first");
    const marker = path.join(targetDir, ".forktrace-frozen.json");
    const original = fs.readFileSync(marker);
    const realWrite = fs.writeFileSync;
    let calls = 0;
    const spy = vi.spyOn(fs, "writeFileSync").mockImplementation((file, data, opts) => {
      if (typeof file === "number" && ++calls === 3) {
        realWrite(file, "partial");
        throw Error("injected disk error");
      }
      realWrite(file, data, opts);
    });
    try {
      await expect(store.thawBranch("first")).rejects.toThrow("injected disk error");
    } finally { spy.mockRestore(); }
    expect(fs.readdirSync(targetDir)).toEqual([".forktrace-frozen.json"]);
    expect(fs.readFileSync(marker)).toEqual(original);
    expect(store.getForkOrigin("first").status).toBe("frozen");
    expect((await store.thawBranch("first")).restoredFiles).toBe(4);
    const preview = await store.inspectCherryPick("first");
    const apply = () => store.applyCherryPick("first", {
      files: ["a/1"], expectedSourceHashes: preview.expectedSourceHashes,
    });
    const link = path.join(sourceCwd, "a");
    fs.symlinkSync(outside, link, "junction");
    try {
      await expect(apply()).rejects.toThrow("ERR_UNSAFE_PATH");
      expect(fs.readdirSync(outside)).toEqual([]);
    } finally { fs.unlinkSync(link); }
    // Simulate a concurrent edit after the temporary file is written.
    const changed = path.join(sourceCwd, "a", "1");
    const lateWrite = vi.spyOn(fs, "writeFileSync").mockImplementation((file, data, opts) => {
      realWrite(file, data, opts);
      if (typeof file === "string" && path.basename(file).startsWith(".ft-pick-")) {
        realWrite(changed, "concurrent edit");
      }
    });
    try {
      await expect(apply()).rejects.toThrow("ERR_SOURCE_CHANGED");
    } finally { lateWrite.mockRestore(); }
    expect(fs.readFileSync(changed, "utf8")).toBe("concurrent edit");
    expect(fs.readdirSync(link)).toEqual(["1"]);
    await store.freezeBranch("first");
    await expect(create("blocked")).rejects.toThrow("ERR_BRANCH_TARGET_IN_USE");
    fs.unlinkSync(marker);
    fs.rmdirSync(targetDir);
    await create("second");
    expect(store.getForkOrigin("first").superseded).toBe(true);
    await expect(store.thawBranch("first")).rejects.toThrow("ERR_BRANCH_UNAVAILABLE");
    expect(fs.readFileSync(path.join(targetDir, "base.txt"), "utf8")).toBe("base");
  } finally { store.close(); }
}, 30000);

function makeDeterministicBuffer(size: number, seed = 0x12345678) {
  const buf = Buffer.allocUnsafe(size);
  let x = seed >>> 0;
  let i = 0;
  for (; i + 4 <= size; i += 4) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    buf.writeUInt32LE(x >>> 0, i);
  }
  while (i < size) {
    buf[i] = (x + i) & 0xff;
    i += 1;
  }
  return buf;
}

function sha256File(filePath: string) {
  return createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

describe("forktrace-dsh-plugin 1 GB streaming FastCDC large files", () => {
  it("supports >5 MB multi-turn historical rollback, FastCDC chunk dedup, freeze/thaw rollback, and frozen large-file cherry-pick", async () => {
    const home = mkTemp("ft-dsh-large-home-");
    const sandbox = mkTemp("ft-dsh-large-sandbox-");
    const projectDir = path.join(sandbox, "media-app");
    fs.mkdirSync(projectDir, { recursive: true });

    // Create a real ~6.5 MB file (> core's 5 MB Git limit) with pseudo-random body + compressible tail
    const v1 = makeDeterministicBuffer(6_500_000, 0x9e3779b9);
    v1.fill(0x41, 6_000_000, 6_500_000);
    const v1Sha = createHash("sha256").update(v1).digest("hex");
    fs.writeFileSync(path.join(projectDir, "dataset.bin"), v1);
    fs.writeFileSync(path.join(projectDir, "notes.txt"), "turn-1\n");

    const host = createMockHost("session-large-1", projectDir);
    applyDshPlugin(host.ctx, { enabled: true, autoSnapshotOnTurnEnd: true, home });

    try {
      // Status reports v0.4.9 and 1 GB hard cap
      const statusRes = await host.callRoute("GET", "/dsh-forktrace/status");
      expect(statusRes.status).toBe(200);
      expect(statusRes.body.version).toBe("0.4.9");
      expect(statusRes.body.maxFileSizeBytes).toBe(1024 * 1024 * 1024);

      // Turn 1: snapshot captures both notes.txt and 6.5 MB dataset.bin (v1)
      host.sessionObj.append("turn/start", { turn: 1 });
      host.sessionObj.append("user/message", { id: "lu-1", content: [{ type: "text", text: "save v1 dataset" }] });
      host.sessionObj.append("assistant/message", {
        turn: 1,
        step: 1,
        message: { id: "lm-1", content: [{ type: "text", text: "saved dataset v1" }] },
      });
      host.sessionObj.append("turn/end", { turn: 1 });

      let inspect1: any = null;
      const t1 = Date.now();
      while (Date.now() - t1 < 10000) {
        const res = await host.callRoute("GET", "/dsh-forktrace/inspect?sessionId=session-large-1&messageId=lm-1");
        if (res.body?.snapshot?.match === "exact-message") {
          inspect1 = res.body;
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(inspect1).toBeTruthy();
      expect(inspect1.snapshot.largeFilesCount).toBe(1);
      expect(inspect1.snapshot.largeFilesBytes).toBe(v1.length);

      // Turn 2: modify only 4 KB near the end of dataset.bin (v2) + add another 5.4 MB file
      const v2 = Buffer.from(v1);
      Buffer.from("TURN-2-PATCH-" + "Z".repeat(4000)).copy(v2, 6_100_000);
      const v2Sha = createHash("sha256").update(v2).digest("hex");
      expect(v2Sha).not.toBe(v1Sha);
      fs.writeFileSync(path.join(projectDir, "dataset.bin"), v2);
      fs.writeFileSync(path.join(projectDir, "notes.txt"), "turn-2\n");
      const turn2Only = makeDeterministicBuffer(5_400_000, 0x517cc1b7);
      fs.writeFileSync(path.join(projectDir, "turn2-only.bin"), turn2Only);

      host.sessionObj.append("turn/start", { turn: 2 });
      host.sessionObj.append("user/message", { id: "lu-2", content: [{ type: "text", text: "patch dataset v2" }] });
      host.sessionObj.append("assistant/message", {
        turn: 2,
        step: 1,
        message: { id: "lm-2", content: [{ type: "text", text: "updated dataset v2" }] },
      });
      host.sessionObj.append("turn/end", { turn: 2 });

      const t2 = Date.now();
      let ready2 = false;
      while (Date.now() - t2 < 10000) {
        const res = await host.callRoute("GET", "/dsh-forktrace/inspect?sessionId=session-large-1&messageId=lm-2");
        if (res.body?.snapshot?.match === "exact-message") {
          expect(res.body.snapshot.largeFilesCount).toBe(2);
          ready2 = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(ready2).toBe(true);

      // FastCDC chunk deduplication: v2 shares almost all chunks with v1!
      const storageAfterT2 = await host.callRoute("GET", "/dsh-forktrace/storage");
      expect(storageAfterT2.status).toBe(200);
      expect(storageAfterT2.body.largePool.maxFileSizeBytes).toBe(LARGE_MAX_BYTES);
      expect(storageAfterT2.body.largePool.manifestCount).toBe(3);
      expect(storageAfterT2.body.largePool.logicalBytes).toBe(v1.length + v2.length + turn2Only.length);
      expect(storageAfterT2.body.largePool.physicalBytes).toBeLessThan(v1.length + turn2Only.length + 2_000_000);
      expect(storageAfterT2.body.largePool.dedupPercent).toBeGreaterThan(25);

      // Fork from Turn 1 -> MUST materialize exact Turn 1 dataset.bin (v1), NOT v2, and NOT turn2-only.bin
      const branchDir = path.join(sandbox, "media-app-forks", "back-to-v1");
      const forkRes = await host.callRoute("POST", "/dsh-forktrace/fork", {
        sessionId: "session-large-1",
        messageId: "lm-1",
        branchName: "back-to-v1",
        copyFiles: true,
        targetDir: branchDir,
      });
      expect(forkRes.status).toBe(200);
      expect(forkRes.body.snapshotMode).toBe("historical-snapshot");
      expect(forkRes.body.largeFilesCount).toBe(1);
      const childId = forkRes.body.childSessionId;

      expect(fs.readFileSync(path.join(branchDir, "notes.txt"), "utf8")).toBe("turn-1\n");
      expect(sha256File(path.join(branchDir, "dataset.bin"))).toBe(v1Sha);
      expect(fs.existsSync(path.join(branchDir, "turn2-only.bin"))).toBe(false);
      // Original workspace stays untouched at Turn 2
      expect(sha256File(path.join(projectDir, "dataset.bin"))).toBe(v2Sha);
      expect(fs.existsSync(path.join(projectDir, "turn2-only.bin"))).toBe(true);

      // Edit dataset.bin in the branch + add a brand-new 5.3 MB file
      const vBranch = Buffer.from(v1);
      Buffer.from("BRANCH-IMPROVEMENT-" + "B".repeat(2048)).copy(vBranch, 100_000);
      const vBranchSha = createHash("sha256").update(vBranch).digest("hex");
      fs.writeFileSync(path.join(branchDir, "dataset.bin"), vBranch);
      const branchNew = makeDeterministicBuffer(5_300_000, 0x243f6a88);
      const branchNewSha = createHash("sha256").update(branchNew).digest("hex");
      fs.writeFileSync(path.join(branchDir, "branch-new.bin"), branchNew);

      // Freeze branch -> reclaims > 11 MB of disk space while preserving both large files in FastCDC pool
      const freezeRes = await host.callRoute("POST", "/dsh-forktrace/freeze", {
        childSessionId: childId,
      });
      expect(freezeRes.status).toBe(200);
      expect(freezeRes.body.frozenLargeFiles).toBe(2);
      expect(freezeRes.body.bytesReclaimed).toBeGreaterThan(11_000_000);
      expect(fs.existsSync(path.join(branchDir, "dataset.bin"))).toBe(false);
      expect(fs.existsSync(path.join(branchDir, "branch-new.bin"))).toBe(false);

      // Cherry-pick inspect works directly on frozen branch large files
      const pickInspect = await host.callRoute(
        "GET",
        "/dsh-forktrace/cherry-pick?childSessionId=" + encodeURIComponent(childId),
      );
      expect(pickInspect.status).toBe(200);
      expect(pickInspect.body.branchStatus).toBe("frozen");
      const byPath = new Map<string, any>(pickInspect.body.files.map((f: any) => [f.path, f]));
      expect(byPath.get("dataset.bin")?.large).toBe(true);
      expect(byPath.get("dataset.bin")?.kind).toBe("modified");
      expect(byPath.get("dataset.bin")?.conflict).toBe(true);
      expect(pickInspect.body.expectedSourceHashes["dataset.bin"]).toBe("sha256:" + v2Sha);
      expect(byPath.get("branch-new.bin")?.large).toBe(true);
      expect(byPath.get("branch-new.bin")?.kind).toBe("added");
      expect(byPath.get("branch-new.bin")?.conflict).toBe(false);
      expect(pickInspect.body.expectedSourceHashes["branch-new.bin"]).toBeNull();

      // Conflict & hash guards work identically for large files
      const conflictErr = await host.callRoute("POST", "/dsh-forktrace/cherry-pick", {
        childSessionId: childId,
        files: ["dataset.bin"],
        expectedSourceHashes: pickInspect.body.expectedSourceHashes,
        overwriteConflicts: false,
      });
      expect(conflictErr.status).toBe(400);
      expect(conflictErr.body.error).toContain("ERR_CONFLICT");

      const staleErr = await host.callRoute("POST", "/dsh-forktrace/cherry-pick", {
        childSessionId: childId,
        files: ["dataset.bin"],
        expectedSourceHashes: { "dataset.bin": "sha256:0000" },
        overwriteConflicts: true,
      });
      expect(staleErr.status).toBe(400);
      expect(staleErr.body.error).toContain("ERR_SOURCE_CHANGED");

      // Apply added branch-new.bin cleanly + conflicting dataset.bin with overwriteConflicts: true
      const applyRes = await host.callRoute("POST", "/dsh-forktrace/cherry-pick", {
        childSessionId: childId,
        files: ["branch-new.bin", "dataset.bin"],
        expectedSourceHashes: pickInspect.body.expectedSourceHashes,
        overwriteConflicts: true,
      });
      expect(applyRes.status).toBe(200);
      expect(applyRes.body.appliedFiles).toHaveLength(2);
      expect(applyRes.body.largeSafetyManifests["dataset.bin"]).toMatch(/^[0-9a-f]{64}$/);
      expect(sha256File(path.join(projectDir, "branch-new.bin"))).toBe(branchNewSha);
      expect(sha256File(path.join(projectDir, "dataset.bin"))).toBe(vBranchSha);

      // Compact & GC preserves safety backup manifest of overwritten v2 dataset.bin
      const compactRes = await host.callRoute("POST", "/dsh-forktrace/compact");
      expect(compactRes.status).toBe(200);
      expect(compactRes.body.largeGc).toBeTruthy();
      const backupPool = new LargeCasPool(home);
      const backupManifest = backupPool.readManifest(applyRes.body.largeSafetyManifests["dataset.bin"]);
      expect(backupManifest.fileSha256).toBe(v2Sha);

      // Thaw rollback on injected mid-stream large-file write error leaves frozen directory intact
      const realPromisesOpen = fs.promises.open.bind(fs.promises);
      let writeCalls = 0;
      const openSpy = vi.spyOn(fs.promises, "open").mockImplementation(async (...args: any[]) => {
        const fh = await (realPromisesOpen as any)(...args);
        const realWrite = fh.write.bind(fh);
        fh.write = (async (...wArgs: any[]) => {
          if (++writeCalls === 3) throw new Error("injected large-file disk error");
          return realWrite(...wArgs);
        }) as any;
        return fh;
      });
      try {
        const failedThaw = await host.callRoute("POST", "/dsh-forktrace/thaw", {
          childSessionId: childId,
        });
        expect(failedThaw.status).toBe(400);
        expect(failedThaw.body.error).toContain("injected large-file disk error");
      } finally {
        openSpy.mockRestore();
      }
      expect(fs.readdirSync(branchDir)).toEqual([".forktrace-frozen.json"]);

      // Retry thaw succeeds and restores small + large files byte-for-byte
      const thawRes = await host.callRoute("POST", "/dsh-forktrace/thaw", {
        childSessionId: childId,
      });
      expect(thawRes.status).toBe(200);
      expect(thawRes.body.restoredLargeFiles).toBe(2);
      expect(sha256File(path.join(branchDir, "dataset.bin"))).toBe(vBranchSha);
      expect(sha256File(path.join(branchDir, "branch-new.bin"))).toBe(branchNewSha);
    } finally {
      host.dispose();
    }
  }, 45000);

  it("enforces the 1 GB hard cap, skips oversized files safely, handles size-boundary crossing, and GC cleans orphans", async () => {
    expect(LARGE_MIN_BYTES).toBe(5 * 1024 * 1024);
    expect(LARGE_MAX_BYTES).toBe(1024 * 1024 * 1024);

    const root = mkTemp("ft-large-limit-");
    const home = path.join(root, "home");
    const workspace = path.join(root, "ws");
    fs.mkdirSync(workspace, { recursive: true });

    // Exercise cap, FastCDC multi-chunking, adaptive zstd/raw codec, and GC with small fast bounds
    const pool = new LargeCasPool(home, {
      minBytes: 4096,
      maxBytes: 128 * 1024,
      minChunk: 4096,
      avgChunk: 16384,
      maxChunk: 65536,
    });

    const okBuf = makeDeterministicBuffer(96 * 1024, 0xabcdef01);
    const okPath = path.join(workspace, "ok.bin");
    const oversizedPath = path.join(workspace, "too-big.bin");
    fs.writeFileSync(okPath, okBuf);
    fs.writeFileSync(oversizedPath, Buffer.alloc(200 * 1024, 0x55));

    const scanned = scanLargeFiles(workspace, { minBytes: 4096, maxBytes: 128 * 1024 });
    expect(scanned.files.map((f) => f.relPath)).toEqual(["ok.bin"]);
    expect(scanned.oversized).toEqual([{ relPath: "too-big.bin", size: 200 * 1024 }]);

    await expect(pool.ingestFile(oversizedPath)).rejects.toThrow("ERR_FILE_TOO_LARGE");
    await expect(hashFileStream(oversizedPath, 128 * 1024)).rejects.toThrow("ERR_FILE_TOO_LARGE");

    const ingested = await pool.ingestFile(okPath);
    expect(ingested.chunkCount).toBeGreaterThanOrEqual(2);
    const restoredPath = path.join(root, "restored.bin");
    pool.restoreExclusive(ingested.manifestHash, restoredPath);
    expect(fs.readFileSync(restoredPath).equals(okBuf)).toBe(true);

    // Mark-and-sweep GC deletes unreferenced manifests & orphan chunks
    const gcRes = pool.gc(new Set());
    expect(gcRes.removedManifests).toBe(1);
    expect(gcRes.removedChunks).toBe(ingested.chunkCount);
    expect(gcRes.bytesFreed).toBeGreaterThan(0);

    // Size-boundary crossing: large file shrinks to small in branch, cherry-picks back cleanly without Buffer leak
    const store = new BranchIndexStore(path.join(root, "store-home"), {
      largeMinBytes: 4096,
      largeMaxBytes: 128 * 1024,
      minChunk: 2048,
      avgChunk: 8192,
      maxChunk: 32768,
    });
    const srcDir = path.join(root, "src");
    const brDir = path.join(root, "br");
    fs.mkdirSync(srcDir, { recursive: true });
    fs.writeFileSync(path.join(srcDir, "morph.dat"), makeDeterministicBuffer(16 * 1024, 0x7777));
    fs.writeFileSync(path.join(srcDir, "keep.txt"), "hello\n");
    try {
      const copy = await store.materializeBranchFiles({
        sourceCwd: srcDir,
        targetDir: brDir,
        branchName: "shrink",
        parentSessionId: "p-1",
      });
      store.recordFork({
        childSessionId: "c-1",
        parentSessionId: "p-1",
        parentSeq: 1,
        branchName: "shrink",
        sourceCwd: srcDir,
        targetCwd: brDir,
        snapshotMode: "live-workspace-copy",
        baseNodeId: copy.childProject.nodeId,
        baseSha: copy.childProject.sha,
        childSnapHome: copy.childSnapHome,
        sourceSnapHome: copy.sourceSnapHome,
        largeEntries: copy.largeEntries,
      });

      // Shrink morph.dat from 16 KB (large) to 12 B (small) in branch; source remains unchanged
      fs.writeFileSync(path.join(brDir, "morph.dat"), "tiny-now-12b");
      const preview = await store.inspectCherryPick("c-1");
      const item = preview.files.find((f: any) => f.path === "morph.dat");
      expect(item).toBeTruthy();
      expect(item.kind).toBe("modified");
      expect(item.conflict).toBe(false);
      expect(Object.hasOwn(item, "branchSmallBytes")).toBe(false);

      const applied = await store.applyCherryPick("c-1", {
        files: ["morph.dat"],
        expectedSourceHashes: preview.expectedSourceHashes,
      });
      expect(applied.appliedFiles).toHaveLength(1);
      expect(fs.readFileSync(path.join(srcDir, "morph.dat"), "utf8")).toBe("tiny-now-12b");
    } finally {
      store.close();
    }
  }, 30000);
});

it("does not treat over-limit files as deletions or reuse stale same-stat content", async () => {
  const root = mkTemp("ft-large-safety-");
  const store = new BranchIndexStore(path.join(root, "home"), { largeMaxBytes: 8 * 1024 * 1024 });
  const sourceCwd = path.join(root, "source");
  const targetDir = path.join(root, "branch");
  const args = { sourceCwd, targetDir, branchName: "safe", parentSessionId: "p" };
  fs.mkdirSync(sourceCwd);
  const old = Buffer.alloc(6 * 1024 * 1024, 1);
  const fresh = Buffer.alloc(old.length, 2);
  const stamp = 1700000000;
  const set = (dir: string, data: Buffer) => {
    const file = path.join(dir, "edited.bin");
    fs.writeFileSync(file, data);
    fs.utimesSync(file, stamp, stamp);
  };
  set(sourceCwd, old);
  fs.writeFileSync(path.join(sourceCwd, "small.txt"), "keep");
  fs.writeFileSync(path.join(sourceCwd, "large.bin"), old);
  try {
    const copy = await store.materializeBranchFiles(args);
    store.recordFork({ ...args, ...copy, childSessionId: "c", parentSeq: 1,
      targetCwd: targetDir, baseNodeId: copy.childProject.nodeId, snapshotMode: "live-workspace-copy" });
    const snap = (seq: number) => store.captureTurnSnapshot({
      sessionId: "c", seq, turn: seq, cwd: targetDir, label: "test",
    });
    set(targetDir, old);
    await snap(1);
    set(targetDir, fresh);
    await snap(2);
    const get = (seq: number) => store.getLargeTurnSnapshots("c", seq)
      .find(e => e.relPath === "edited.bin").fileSha256;
    expect(get(2)).not.toBe(get(1));
    const names = ["large.bin", "small.txt"];
    for (const name of names) fs.truncateSync(path.join(targetDir, name), 8 * 1024 * 1024 + 1);
    const verify = async () => {
      const preview = await store.inspectCherryPick("c");
      expect(preview.files.map(f => f.path)).toEqual(["edited.bin"]);
      expect(preview.oversizedFiles.map(f => f.relPath).sort()).toEqual(names);
      await expect(store.applyCherryPick("c", { files: names,
        expectedSourceHashes: preview.expectedSourceHashes, overwriteConflicts: true,
      })).rejects.toThrow("ERR_FILE_TOO_LARGE");
      expect(fs.readFileSync(path.join(sourceCwd, "small.txt"), "utf8")).toBe("keep");
      expect(fs.readFileSync(path.join(sourceCwd, "large.bin")).equals(old)).toBe(true);
    };
    await verify();
    const final = Buffer.alloc(old.length, 3);
    set(targetDir, final);
    await store.freezeBranch("c");
    await verify();
    await store.thawBranch("c");
    expect(fs.readFileSync(path.join(targetDir, "edited.bin")).equals(final)).toBe(true);
    for (const name of names) expect(fs.statSync(path.join(targetDir, name)).size).toBe(8 * 1024 * 1024 + 1);
  } finally { store.close(); }
}, 30000);

describe("forktrace-dsh-plugin v0.4.0 reliability, crash recovery & large-repo performance", () => {
  it("recovers automatically from interrupted FREEZING, interrupted THAWING, and missing frozen marker on restart", async () => {
    const root = mkTemp("ft-v040-crash-");
    const home = path.join(root, "home");
    const srcDir = path.join(root, "src");
    const branchDir = path.join(root, "branch");
    fs.mkdirSync(srcDir, { recursive: true });

    const smallCfg = {
      largeMinBytes: 8 * 1024,
      largeMaxBytes: 128 * 1024,
      minChunk: 2048,
      avgChunk: 8192,
      maxChunk: 32768,
    };

    const largeBuf = makeDeterministicBuffer(24 * 1024, 0x424242);
    const oversizedBuf = Buffer.alloc(160 * 1024, 0x7e);
    fs.writeFileSync(path.join(srcDir, "a.txt"), "alpha\n");
    fs.writeFileSync(path.join(srcDir, "sub.txt"), "beta\n");
    fs.writeFileSync(path.join(srcDir, "model.bin"), largeBuf);

    let store = new BranchIndexStore(home, smallCfg);
    try {
      const copy = await store.materializeBranchFiles({
        sourceCwd: srcDir,
        targetDir: branchDir,
        branchName: "crash-test",
        parentSessionId: "p-crash",
      });
      store.recordFork({
        childSessionId: "c-crash",
        parentSessionId: "p-crash",
        parentSeq: 1,
        branchName: "crash-test",
        sourceCwd: srcDir,
        targetCwd: branchDir,
        snapshotMode: "live-workspace-copy",
        baseNodeId: copy.childProject.nodeId,
        baseSha: copy.childProject.sha,
        childSnapHome: copy.childSnapHome,
        sourceSnapHome: copy.sourceSnapHome,
        largeEntries: copy.largeEntries,
      });

      // Add an oversized file that must survive freeze & crash recovery
      fs.writeFileSync(path.join(branchDir, "limit.bin"), oversizedBuf);

      // 1. Freeze normally first so valid frozen snapshot + large chunks exist, then simulate a crash
      // mid-FREEZING (half the files still present, no marker written, status='freezing' + journal rows)
      await store.freezeBranch("c-crash");
      const markerPath = path.join(branchDir, ".forktrace-frozen.json");
      fs.unlinkSync(markerPath);
      fs.writeFileSync(path.join(branchDir, "sub.txt"), "beta\n");
      store.db
        .prepare("UPDATE branch_forks SET status = 'freezing' WHERE child_session_id = 'c-crash'")
        .run();
      store.db
        .prepare("INSERT INTO branch_tx_journal (child_session_id, op, rel_path) VALUES ('c-crash', 'freeze', 'sub.txt')")
        .run();
      store.close();

      // Reopen store -> constructor automatically rolls FREEZING forward after verifying snapshot!
      store = new BranchIndexStore(home, smallCfg);
      expect(store.lastRecoveryReport.recoveredFreezing).toContain("c-crash");
      expect(store.getForkOrigin("c-crash").status).toBe("frozen");
      expect(store.getForkOrigin("c-crash").issue).toBeNull();
      expect(fs.existsSync(path.join(branchDir, "sub.txt"))).toBe(false);
      expect(fs.existsSync(markerPath)).toBe(true);
      expect(fs.statSync(path.join(branchDir, "limit.bin")).size).toBe(oversizedBuf.length);

      // 2. Missing marker on a clean frozen directory (containing only the known oversized file) auto-rebuilds
      fs.unlinkSync(markerPath);
      store.close();
      store = new BranchIndexStore(home, smallCfg);
      expect(store.lastRecoveryReport.rebuiltMarkers).toContain("c-crash");
      expect(fs.existsSync(markerPath)).toBe(true);
      expect(store.getForkOrigin("c-crash").issue).toBeNull();

      // 3. Simulate power loss mid-THAWING: 1 restored file written & journaled, plus 1 user-created file
      const partialFile = path.join(branchDir, "a.txt");
      fs.writeFileSync(partialFile, "alpha\n");
      const stPartial = fs.lstatSync(partialFile, { bigint: true });
      const userFile = path.join(branchDir, "my-notes.md");
      fs.writeFileSync(userFile, "do-not-delete-user-work");
      store.db
        .prepare("UPDATE branch_forks SET status = 'thawing' WHERE child_session_id = 'c-crash'")
        .run();
      store.db
        .prepare(
          "INSERT INTO branch_tx_journal (child_session_id, op, rel_path, dev, ino) VALUES ('c-crash', 'thaw', 'a.txt', ?, ?)",
        )
        .run(stPartial.dev.toString(), stPartial.ino.toString());
      store.close();

      store = new BranchIndexStore(home, smallCfg);
      expect(store.lastRecoveryReport.recoveredThawing).toContain("c-crash");
      expect(store.getForkOrigin("c-crash").status).toBe("frozen");
      expect(fs.existsSync(partialFile)).toBe(false);
      // User-created file and oversized file are 100% preserved!
      expect(fs.readFileSync(userFile, "utf8")).toBe("do-not-delete-user-work");
      expect(fs.statSync(path.join(branchDir, "limit.bin")).size).toBe(oversizedBuf.length);
      fs.unlinkSync(userFile);

      // Branch can still thaw completely cleanly afterwards
      const thawed = await store.thawBranch("c-crash");
      expect(thawed.restoredFiles).toBe(3);
      expect(fs.readFileSync(path.join(branchDir, "a.txt"), "utf8")).toBe("alpha\n");
      expect(fs.readFileSync(path.join(branchDir, "model.bin")).equals(largeBuf)).toBe(true);
    } finally {
      store.close();
    }
  }, 30000);

  it("rolls back all files atomically when multi-file cherry-pick fails mid-batch and supports one-click undo", async () => {
    const root = mkTemp("ft-v040-atomic-pick-");
    const home = path.join(root, "home");
    const srcDir = path.join(root, "src");
    const branchDir = path.join(root, "branch");
    fs.mkdirSync(srcDir, { recursive: true });

    const smallCfg = {
      largeMinBytes: 8 * 1024,
      largeMaxBytes: 128 * 1024,
      minChunk: 2048,
      avgChunk: 8192,
      maxChunk: 32768,
    };

    const origLarge = makeDeterministicBuffer(20 * 1024, 0x1111);
    const branchLarge = makeDeterministicBuffer(20 * 1024, 0x2222);

    fs.writeFileSync(path.join(srcDir, "A.cpp"), "int a = 1;\n");
    fs.writeFileSync(path.join(srcDir, "B.cpp"), "int b = 1;\n");
    fs.writeFileSync(path.join(srcDir, "C.cpp"), "int c = 1;\n");
    fs.writeFileSync(path.join(srcDir, "legacy.cpp"), "int old_code = 1;\n");
    fs.writeFileSync(path.join(srcDir, "weights.bin"), origLarge);

    const store = new BranchIndexStore(home, smallCfg);
    try {
      const copy = await store.materializeBranchFiles({
        sourceCwd: srcDir,
        targetDir: branchDir,
        branchName: "multi-pick",
        parentSessionId: "p-mp",
      });
      store.recordFork({
        childSessionId: "c-mp",
        parentSessionId: "p-mp",
        parentSeq: 1,
        branchName: "multi-pick",
        sourceCwd: srcDir,
        targetCwd: branchDir,
        snapshotMode: "live-workspace-copy",
        baseNodeId: copy.childProject.nodeId,
        baseSha: copy.childProject.sha,
        childSnapHome: copy.childSnapHome,
        sourceSnapHome: copy.sourceSnapHome,
        largeEntries: copy.largeEntries,
      });

      // Modify 3 small files, add 1 new nested file, delete 1 file, and modify 1 large file in branch
      fs.writeFileSync(path.join(branchDir, "A.cpp"), "int a = 2;\n");
      fs.writeFileSync(path.join(branchDir, "B.cpp"), "int b = 2;\n");
      fs.writeFileSync(path.join(branchDir, "C.cpp"), "int c = 2;\n");
      fs.mkdirSync(path.join(branchDir, "mod"), { recursive: true });
      fs.writeFileSync(path.join(branchDir, "mod", "E.cpp"), "int e = 99;\n");
      fs.unlinkSync(path.join(branchDir, "legacy.cpp"));
      fs.writeFileSync(path.join(branchDir, "weights.bin"), branchLarge);

      const preview = await store.inspectCherryPick("c-mp");
      const allPaths = ["A.cpp", "B.cpp", "C.cpp", "legacy.cpp", "mod/E.cpp", "weights.bin"];
      expect(preview.files.map((f: any) => f.path)).toEqual(allPaths);

      // Inject failure on the 7th renameSync during Phase 5 swap (after several files already swapped!)
      const realRename = fs.renameSync;
      let swapRenames = 0;
      const renameSpy = vi.spyOn(fs, "renameSync").mockImplementation((oldP: any, newP: any) => {
        const baseOld = path.basename(String(oldP));
        const baseNew = path.basename(String(newP));
        if (baseOld.startsWith(".ft-pick-") || baseNew.startsWith(".ft-orig-")) {
          if (++swapRenames === 6) {
            throw new Error("EBUSY: simulated locked file mid-batch");
          }
        }
        return realRename(oldP, newP);
      });

      try {
        await expect(
          store.applyCherryPick("c-mp", {
            files: allPaths,
            expectedSourceHashes: preview.expectedSourceHashes,
          }),
        ).rejects.toThrow("EBUSY");
      } finally {
        renameSpy.mockRestore();
      }

      // Every single file in srcDir rolled back to 100% original state; zero temp artifacts remain!
      expect(fs.readFileSync(path.join(srcDir, "A.cpp"), "utf8")).toBe("int a = 1;\n");
      expect(fs.readFileSync(path.join(srcDir, "B.cpp"), "utf8")).toBe("int b = 1;\n");
      expect(fs.readFileSync(path.join(srcDir, "C.cpp"), "utf8")).toBe("int c = 1;\n");
      expect(fs.readFileSync(path.join(srcDir, "legacy.cpp"), "utf8")).toBe("int old_code = 1;\n");
      expect(fs.existsSync(path.join(srcDir, "mod", "E.cpp"))).toBe(false);
      expect(fs.readFileSync(path.join(srcDir, "weights.bin")).equals(origLarge)).toBe(true);
      expect(fs.readdirSync(srcDir).some((n) => n.startsWith(".ft-"))).toBe(false);

      // Now apply all 6 changes cleanly
      const applied = await store.applyCherryPick("c-mp", {
        files: allPaths,
        expectedSourceHashes: preview.expectedSourceHashes,
      });
      expect(applied.appliedFiles).toHaveLength(6);
      expect(applied.lastUndoableOp?.filesCount).toBe(6);
      expect(fs.readFileSync(path.join(srcDir, "A.cpp"), "utf8")).toBe("int a = 2;\n");
      expect(fs.existsSync(path.join(srcDir, "legacy.cpp"))).toBe(false);
      expect(fs.readFileSync(path.join(srcDir, "mod", "E.cpp"), "utf8")).toBe("int e = 99;\n");
      expect(fs.readFileSync(path.join(srcDir, "weights.bin")).equals(branchLarge)).toBe(true);

      // Reverse optimistic lock blocks undo if user manually edited A.cpp after cherry-pick
      fs.writeFileSync(path.join(srcDir, "A.cpp"), "int a = 3; // manual edit\n");
      await expect(store.undoLastCherryPick({ childSessionId: "c-mp" })).rejects.toThrow(
        "ERR_UNDO_CONFLICT",
      );
      expect(fs.readFileSync(path.join(srcDir, "A.cpp"), "utf8")).toBe("int a = 3; // manual edit\n");

      // Undo with force=true restores modified, deleted, added, and large files back to exact pre-merge state!
      const undone = await store.undoLastCherryPick({ childSessionId: "c-mp", force: true });
      expect(undone.undoneFiles).toHaveLength(6);
      expect(fs.readFileSync(path.join(srcDir, "A.cpp"), "utf8")).toBe("int a = 1;\n");
      expect(fs.readFileSync(path.join(srcDir, "B.cpp"), "utf8")).toBe("int b = 1;\n");
      expect(fs.readFileSync(path.join(srcDir, "C.cpp"), "utf8")).toBe("int c = 1;\n");
      expect(fs.readFileSync(path.join(srcDir, "legacy.cpp"), "utf8")).toBe("int old_code = 1;\n");
      expect(fs.existsSync(path.join(srcDir, "mod"))).toBe(false);
      expect(fs.readFileSync(path.join(srcDir, "weights.bin")).equals(origLarge)).toBe(true);
    } finally {
      store.close();
    }
  }, 30000);

  it("achieves 0-byte disk reads on cold cached large files, honors .forktraceignore, fences mid-capture mutations, and manages residuals/rebuilds", async () => {
    const root = mkTemp("ft-v040-perf-");
    const home = path.join(root, "home");
    const projectDir = path.join(root, "game-proj");
    fs.mkdirSync(path.join(projectDir, "raw-art"), { recursive: true });

    // .forktraceignore excludes raw-art/ and *.psd from scanning
    fs.writeFileSync(path.join(projectDir, ".forktraceignore"), "# raw assets\nraw-art/\n*.psd\n");
    fs.writeFileSync(path.join(projectDir, "raw-art", "skip.bin"), Buffer.alloc(24 * 1024, 0xaa));
    fs.writeFileSync(path.join(projectDir, "poster.psd"), Buffer.alloc(24 * 1024, 0xbb));

    // Highly compressible large asset (exercises cold zstd-6 recompression too) + small code file
    const coldAsset = Buffer.from("GODOT-SCENE-BLOCK-".repeat(2000)); // ~36 KB
    fs.writeFileSync(path.join(projectDir, "level.scn"), coldAsset);
    fs.writeFileSync(path.join(projectDir, "main.gd"), "extends Node\n");

    const host = createMockHost("session-v040", projectDir);
    applyDshPlugin(host.ctx, {
      enabled: true,
      autoSnapshotOnTurnEnd: false,
      home,
      largeMinBytes: 8 * 1024,
      largeMaxBytes: 128 * 1024,
      minChunk: 4096,
      avgChunk: 16384,
      maxChunk: 65536,
      racyWindowMs: 40,
    });

    try {
      const store = new BranchIndexStore(home, {
        largeMinBytes: 8 * 1024,
        largeMaxBytes: 128 * 1024,
        minChunk: 4096,
        avgChunk: 16384,
        maxChunk: 65536,
        racyWindowMs: 40,
      });
      try {
        // 1. .forktraceignore skipped raw-art/skip.bin & poster.psd; only level.scn is tracked
        const first = await store.ingestWorkspaceLargeFiles(projectDir);
        expect(first.entries.map((e: any) => e.relPath)).toEqual(["level.scn"]);

        // Wait past 40ms racy window, run once to promote entry to settled state, then verify 0 disk reads!
        await new Promise((r) => setTimeout(r, 60));
        await store.ingestWorkspaceLargeFiles(projectDir);

        const streamSpy = vi.spyOn(fs, "createReadStream");
        try {
          const coldScan = await store.ingestWorkspaceLargeFiles(projectDir);
          expect(coldScan.cacheHits).toBe(1);
          expect(coldScan.zeroReadHits).toBe(1);
          expect(coldScan.hashChecks).toBe(0);
          expect(streamSpy).not.toHaveBeenCalled();
        } finally {
          streamSpy.mockRestore();
        }

        // 2. Snapshot consistency fence: mutate main.gd mid-capture -> automatically retries and marks "retried"
        const origIngest = store.ingestWorkspaceLargeFiles.bind(store);
        let mutatedOnce = false;
        const ingestSpy = vi
          .spyOn(store, "ingestWorkspaceLargeFiles")
          .mockImplementation(async (dir: string, opts?: any) => {
            const res = await origIngest(dir, opts);
            if (!mutatedOnce) {
              mutatedOnce = true;
              fs.writeFileSync(path.join(projectDir, "main.gd"), "extends Node\nvar mid = 1\n");
            }
            return res;
          });
        let snapRes: any;
        try {
          snapRes = await store.captureTurnSnapshot({
            sessionId: "session-v040",
            seq: 3,
            turn: 1,
            messageId: "g-1",
            cwd: projectDir,
            label: "turn-1",
          });
        } finally {
          ingestSpy.mockRestore();
        }
        expect(snapRes.consistency).toBe("retried");
      } finally {
        store.close();
      }

      // 3. Fork branch, add oversized residual (>128 KB), freeze -> verify frozenResidualBytes & currentTotalDiskBytes
      host.sessionObj.append("turn/start", { turn: 1 });
      host.sessionObj.append("user/message", { id: "u-1", content: "start" });
      host.sessionObj.append("assistant/message", {
        turn: 1,
        step: 1,
        message: { id: "g-1", content: [{ type: "text", text: "ready" }] },
      });
      host.sessionObj.append("turn/end", { turn: 1 });

      const b1Dir = path.join(root, "game-proj-forks", "b1");
      const b2Dir = path.join(root, "game-proj-forks", "b2");
      const f1 = await host.callRoute("POST", "/dsh-forktrace/fork", {
        sessionId: "session-v040",
        messageId: "g-1",
        branchName: "b1",
        copyFiles: true,
        targetDir: b1Dir,
      });
      const f2 = await host.callRoute("POST", "/dsh-forktrace/fork", {
        sessionId: "session-v040",
        messageId: "g-1",
        branchName: "b2",
        copyFiles: true,
        targetDir: b2Dir,
      });
      expect(f1.status).toBe(200);
      expect(f2.status).toBe(200);

      fs.writeFileSync(path.join(b1Dir, "huge.pak"), Buffer.alloc(150 * 1024, 0x33));
      const fr1 = await host.callRoute("POST", "/dsh-forktrace/freeze", {
        childSessionId: f1.body.childSessionId,
      });
      expect(fr1.body).toMatchObject({ ok: true });
      expect(fr1.status).toBe(200);

      const stReport = await host.callRoute("GET", "/dsh-forktrace/storage");
      expect(stReport.body.frozenResidualBytes).toBeGreaterThanOrEqual(150 * 1024);
      expect(stReport.body.currentTotalDiskBytes).toBe(
        stReport.body.activeBranchesBytes +
          stReport.body.frozenResidualBytes +
          stReport.body.totalPoolBytes,
      );

      // 4. Compaction never inflates & skips redundant second run
      const c1 = await host.callRoute("POST", "/dsh-forktrace/compact");
      expect(c1.status).toBe(200);
      const c2 = await host.callRoute("POST", "/dsh-forktrace/compact");
      expect(c2.status).toBe(200);
      expect(c2.body.skipped).toBe(true);
      expect(c2.body.deltaBytes).toBe(0);

      // 5. Manually delete b2Dir -> rebuild b2 from snapshot; then delete again -> prune broken record; health check passes
      fs.rmSync(b2Dir, { recursive: true, force: true });
      const stBroken = await host.callRoute("GET", "/dsh-forktrace/storage");
      expect(stBroken.body.brokenBranchesCount).toBe(1);

      const rebuilt = await host.callRoute("POST", "/dsh-forktrace/branches/rebuild", {
        childSessionId: f2.body.childSessionId,
      });
      expect(rebuilt.status).toBe(200);
      expect(fs.readFileSync(path.join(rebuilt.body.targetCwd, "level.scn")).equals(coldAsset)).toBe(true);
      expect(fs.readFileSync(path.join(rebuilt.body.targetCwd, "main.gd"), "utf8")).toContain("var mid = 1");

      fs.rmSync(rebuilt.body.targetCwd, { recursive: true, force: true });
      const pruned = await host.callRoute("POST", "/dsh-forktrace/branches/prune", {
        dryRun: false,
      });
      expect(pruned.status).toBe(200);
      expect(pruned.body.removedCount).toBe(1);

      const health = await host.callRoute("GET", "/dsh-forktrace/health");
      expect(health.status).toBe(200);
      expect(health.body.healthy).toBe(true);
      expect(health.body.checkedCommits).toBeGreaterThanOrEqual(2);
      expect(health.body.checkedManifests).toBeGreaterThanOrEqual(1);
    } finally {
      host.dispose();
    }
  }, 40000);
});

describe("v0.4.1 recovery boundaries", () => {
  async function fixture() {
    const root = mkTemp("ft-041-");
    const home = path.join(root, "home");
    const src = path.join(root, "src");
    const branch = path.join(root, "branch");
    fs.mkdirSync(src);
    for (const name of ["a.txt", "b.txt"]) fs.writeFileSync(path.join(src, name), "main");
    fs.mkdirSync(path.join(src, "pre-existing-empty"));
    fs.mkdirSync(path.join(src, "art"));
    fs.writeFileSync(path.join(src, ".forktraceignore"), "art/\n*.psd\n");
    fs.writeFileSync(path.join(src, "art", "note.txt"), "excluded");
    fs.writeFileSync(path.join(src, "small.psd"), "excluded");
    const store = new BranchIndexStore(home);
    const opts = { sourceCwd: src, targetDir: branch, branchName: "sample", parentSessionId: "parent" };
    try {
      const snap = await store.captureTurnSnapshot({ sessionId: "parent", seq: 1, turn: 1, cwd: src });
      const copy = await store.materializeBranchFiles({ ...opts, sourceNodeId: snap.nodeId, sourceTurnSeq: 1 });
      store.recordFork({ ...opts, ...copy, childSessionId: "child", parentSeq: 1, targetCwd: branch,
        snapshotMode: "historical-snapshot", baseNodeId: copy.childProject.nodeId, baseSha: copy.childProject.sha });
      for (const name of ["a.txt", "b.txt"]) fs.writeFileSync(path.join(branch, name), "branch");
    } finally { store.close(); }
    return { root, home, src, branch };
  }

  it.each(["apply", "undo", "freeze", "thaw"])("handles an interrupted %s in a fresh process", async mode => {
    const { root, home, src, branch } = await fixture();
    const proc = spawnSync(process.execPath, ["tests/dsh-interrupt.mjs", mode, root], {
      encoding: "utf8", timeout: 30000, windowsHide: true,
    });
    expect(proc.status, proc.stderr).toBe(mode === "freeze" ? 71 : mode === "thaw" ? 73 : 72);
    const dest = mode === "freeze" || mode === "thaw"
      ? path.join(branch, fs.readdirSync(branch).find(n => n.endsWith(".txt"))!)
      : path.join(src, "a.txt");
    if (mode !== "undo") fs.writeFileSync(dest, "user change after interruption");
    const store = new BranchIndexStore(home);
    try {
      if (mode === "undo") {
        const read = () => ["a.txt","b.txt"].map(n => fs.readFileSync(path.join(src,n),"utf8"));
        expect(read()).toEqual(["branch", "branch"]);
        expect(store.lastRecoveryReport.rolledBackCherryPicks).toHaveLength(1);
        await store.undoLastCherryPick({ childSessionId: "child" });
        expect(read()).toEqual(["main", "main"]);
        expect(fs.existsSync(path.join(src, "pre-existing-empty"))).toBe(true);
        expect(fs.readdirSync(src).filter(n => n.startsWith(".ft-"))).toEqual([]);
      } else {
        expect(store.lastRecoveryReport.markedNeedsRepair).toHaveLength(1);
        expect(fs.readFileSync(dest, "utf8")).toBe("user change after interruption");
        expect(store.checkHealth().healthy).toBe(false);
        if (mode === "apply") {
          expect(store.getStorageReport().repairTransactions).toMatchObject([{ branchName: "sample", sourceCwd: src }]);
          expect(fs.readdirSync(src).some(n => n.startsWith(".ft-orig-"))).toBe(true);
          expect(store.db.prepare("SELECT status FROM cherry_pick_ops").get().status).toBe("needs_repair");
        } else expect(store.getForkOrigin("child").status).toBe("needs_repair");
      }
    } finally { store.close(); }
  }, 50000);

  it("filters small assets and rejects same-size small edits while freezing", async () => {
    const { home, branch } = await fixture();
    const store = new BranchIndexStore(home);
    try {
      expect(fs.existsSync(path.join(branch, "art", "note.txt"))).toBe(false);
      expect(fs.existsSync(path.join(branch, "small.psd"))).toBe(false);
      const ingest = store.ingestWorkspaceLargeFiles.bind(store);
      vi.spyOn(store,"ingestWorkspaceLargeFiles").mockImplementationOnce(async (dir, opts) => {
        const result = await ingest(dir,opts);
        fs.writeFileSync(path.join(branch,"a.txt"), "latest");
        return result;
      });
      await expect(store.freezeBranch("child")).rejects.toThrow("ERR_SOURCE_CHANGED");
      expect(store.getForkOrigin("child").status).toBe("active");
      expect(fs.readFileSync(path.join(branch,"a.txt"),"utf8")).toBe("latest");
      expect(fs.readFileSync(path.join(branch,"b.txt"),"utf8")).toBe("branch");

      // A file may grow past the streaming threshold between the two scans.
      const grown = Buffer.alloc(5 * 1024 * 1024 + 1, 7);
      vi.spyOn(store, "ingestWorkspaceLargeFiles").mockImplementationOnce(async (dir, opts) => {
        fs.writeFileSync(path.join(branch, "a.txt"), grown);
        return ingest(dir, opts);
      });
      await expect(store.freezeBranch("child")).rejects.toThrow("ERR_SOURCE_CHANGED");
      expect(store.getForkOrigin("child").status).toBe("active");
      expect(fs.readFileSync(path.join(branch, "a.txt")).equals(grown)).toBe(true);
    } finally { store.close(); }
  }, 30000);

  it("reports a pending snapshot at the deadline without copying live files", async () => {
    const root = mkTemp("ft-041-");
    const src = path.join(root, "project");
    fs.mkdirSync(src);
    const host = createMockHost("slow", src);
    applyDshPlugin(host.ctx, { enabled: true, home: path.join(root, "home") });
    let finish!: () => void;
    const pending = new Promise<null>(resolve => { finish = () => resolve(null); });
    const spy = vi.spyOn(BranchIndexStore.prototype, "captureTurnSnapshot").mockImplementationOnce(() => pending);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      host.sessionObj.append("turn/start", { turn: 1 });
      host.sessionObj.append("assistant/message", { id: "slow-a", content: "hello" });
      host.sessionObj.append("turn/end", { turn: 1 });
      const result = host.callRoute("GET", "/dsh-forktrace/inspect?sessionId=slow&messageId=slow-a");
      await vi.advanceTimersByTimeAsync(15001);
      expect((await result).body.error).toContain("ERR_SNAPSHOT_PENDING");
      finish();
      vi.useRealTimers();
      const fork = await host.callRoute("POST", "/dsh-forktrace/fork", {
        sessionId: "slow", messageId: "slow-a", copyFiles: true, branchName: "late", targetDir: path.join(root, "late"),
      });
      expect(fork.body.error).toContain("ERR_SNAPSHOT_UNCERTAIN");
      expect(fs.existsSync(path.join(root, "late"))).toBe(false);
    } finally {
      finish();
      vi.useRealTimers();
      spy.mockRestore();
      host.dispose();
    }
  });

  it("prevents a new turn from silently changing the previous turn's file branch", async () => {
    const root = mkTemp("ft-041-");
    const src = path.join(root, "project");
    fs.mkdirSync(src);
    fs.writeFileSync(path.join(src, "a.txt"), "first");
    const host = createMockHost("queued", src);
    applyDshPlugin(host.ctx, { enabled: true, home: path.join(root, "home") });
    try {
      host.sessionObj.append("turn/start", { turn: 1 });
      host.sessionObj.append("user/message", { id: "q", content: "hello" });
      host.sessionObj.append("assistant/message", { id: "a", content: "first" });
      host.sessionObj.append("turn/end", { turn: 1 });
      host.sessionObj.append("turn/start", { turn: 2 });
      fs.writeFileSync(path.join(src, "a.txt"), "second");
      const inspect = await host.callRoute("GET", "/dsh-forktrace/inspect?sessionId=queued&messageId=a");
      expect(inspect.body.snapshot.consistency).toBe("dirty");
      expect(inspect.body.isLatestTurn).toBe(false);
      const overwrite = await host.callRoute("POST", "/dsh-forktrace/snapshot", {sessionId:"queued",messageId:"a"});
      expect(overwrite.body.error).toContain("ERR_SNAPSHOT_PROTECTED");
      const fork = await host.callRoute("POST", "/dsh-forktrace/fork",
        {sessionId:"queued",messageId:"a",copyFiles:true,branchName:"unsafe",targetDir:path.join(root,"late")});
      expect(fork.body.error).toContain("ERR_SNAPSHOT_UNCERTAIN");
      expect(fs.existsSync(path.join(root,"late"))).toBe(false);
    } finally { host.dispose(); }
  }, 30000);
});

describe("v0.4.2 audit fixes", () => {
  it("supports cherry-picking small and large changes from a rebuilt branch without missing base_node_id", async () => {
    const root = mkTemp("ft-042-rebuild-cp-");
    const home = path.join(root, "home");
    const src = path.join(root, "project");
    fs.mkdirSync(src, { recursive: true });

    const baseAsset = makeDeterministicBuffer(20_000, 0x11112222);
    const branchAsset = makeDeterministicBuffer(22_000, 0x33334444);
    fs.writeFileSync(path.join(src, "main.ts"), "export const v = 1;\n");
    fs.writeFileSync(path.join(src, "asset.bin"), baseAsset);

    const host = createMockHost("rebuild-cp-session", src);
    applyDshPlugin(host.ctx, {
      enabled: true,
      autoSnapshotOnTurnEnd: true,
      home,
      largeMinBytes: 8192,
      minChunk: 2048,
      avgChunk: 4096,
      maxChunk: 8192,
    });

    try {
      host.sessionObj.append("turn/start", { turn: 1 });
      host.sessionObj.append("user/message", { id: "u1", content: "init" });
      host.sessionObj.append("assistant/message", { id: "a1", content: "done" });
      host.sessionObj.append("turn/end", { turn: 1 });

      const inspectFork = await host.callRoute(
        "GET",
        "/dsh-forktrace/inspect?sessionId=rebuild-cp-session&messageId=a1",
      );
      expect(inspectFork.status).toBe(200);
      expect(inspectFork.body.snapshot.consistency).toBe("clean");

      const forkRes = await host.callRoute("POST", "/dsh-forktrace/fork", {
        sessionId: "rebuild-cp-session",
        messageId: "a1",
        branchName: "rebuilt-feature",
        copyFiles: true,
        targetDir: path.join(root, "branch-rebuilt"),
      });
      expect(forkRes.status).toBe(200);
      const childId = forkRes.body.childSessionId;
      const branchDir = forkRes.body.targetDir;

      // Modify small file, add a new small file, and update large file before freezing
      fs.writeFileSync(path.join(branchDir, "main.ts"), "export const v = 2;\n");
      fs.writeFileSync(path.join(branchDir, "helper.ts"), "export const ok = true;\n");
      fs.writeFileSync(path.join(branchDir, "asset.bin"), branchAsset);

      const frozen = await host.callRoute("POST", "/dsh-forktrace/freeze", {
        childSessionId: childId,
      });
      expect(frozen.status).toBe(200);

      // Simulate user deleting the branch directory on disk, then rebuilding it from snapshot
      fs.rmSync(branchDir, { recursive: true, force: true });
      const rebuilt = await host.callRoute("POST", "/dsh-forktrace/branches/rebuild", {
        childSessionId: childId,
      });
      expect(rebuilt.status).toBe(200);
      const rebuiltDir = rebuilt.body.targetCwd;

      // Make one more edit inside the rebuilt branch directory
      fs.writeFileSync(path.join(rebuiltDir, "post-rebuild.ts"), "export const rebuilt = 1;\n");

      const cpInspect = await host.callRoute(
        "GET",
        `/dsh-forktrace/cherry-pick?childSessionId=${encodeURIComponent(childId)}`,
      );
      expect(cpInspect.status, JSON.stringify(cpInspect.body)).toBe(200);
      expect(cpInspect.body.files.map((f: any) => f.path)).toEqual([
        "asset.bin",
        "helper.ts",
        "main.ts",
        "post-rebuild.ts",
      ]);

      const cpApply = await host.callRoute("POST", "/dsh-forktrace/cherry-pick", {
        childSessionId: childId,
        files: ["asset.bin", "helper.ts", "main.ts", "post-rebuild.ts"],
        expectedSourceHashes: cpInspect.body.expectedSourceHashes,
      });
      expect(cpApply.status, JSON.stringify(cpApply.body)).toBe(200);
      expect(fs.readFileSync(path.join(src, "main.ts"), "utf8")).toBe("export const v = 2;\n");
      expect(fs.readFileSync(path.join(src, "helper.ts"), "utf8")).toBe("export const ok = true;\n");
      expect(fs.readFileSync(path.join(src, "post-rebuild.ts"), "utf8")).toBe("export const rebuilt = 1;\n");
      expect(fs.readFileSync(path.join(src, "asset.bin")).equals(branchAsset)).toBe(true);
    } finally {
      host.dispose();
    }
  }, 35000);

  it("ignores .gitignore noise in workspaceSignature and preserves same-turn 'retried' without locking out fork", async () => {
    const root = mkTemp("ft-042-sig-");
    const home = path.join(root, "home");
    const src = path.join(root, "project");
    fs.mkdirSync(path.join(src, "target"), { recursive: true });
    fs.writeFileSync(path.join(src, ".gitignore"), "target/\n*.tmp\n");
    fs.writeFileSync(path.join(src, "app.ts"), "export const step = 1;\n");
    fs.writeFileSync(path.join(src, "target", "build.cache"), "cache-v1");
    fs.writeFileSync(path.join(src, "scratch.tmp"), "tmp-v1");

    // 1. Background writes to .gitignore paths during snapshot capture must NOT trigger retry or dirty
    const directStore = new BranchIndexStore(home);
    try {
      const origIngest = directStore.ingestWorkspaceLargeFiles.bind(directStore);
      let calls = 0;
      vi.spyOn(directStore, "ingestWorkspaceLargeFiles").mockImplementation(async (dir, opts) => {
        calls += 1;
        fs.writeFileSync(path.join(src, "target", "build.cache"), `cache-v${calls + 1}`);
        fs.writeFileSync(path.join(src, "scratch.tmp"), `tmp-v${calls + 1}`);
        return origIngest(dir, opts);
      });
      const snap = await directStore.captureTurnSnapshot({
        sessionId: "sig-direct",
        seq: 1,
        turn: 1,
        cwd: src,
        turnIsCurrent: () => true,
      });
      expect(snap?.consistency).toBe("clean");
      expect(calls).toBe(1);
    } finally {
      vi.restoreAllMocks();
      directStore.close();
    }

    // 2. A single mid-capture tracked edit while still on the same turn must record "retried" (not "dirty") and allow forking
    const origProtoIngest = BranchIndexStore.prototype.ingestWorkspaceLargeFiles;
    let mutatedOnce = false;
    const protoSpy = vi
      .spyOn(BranchIndexStore.prototype, "ingestWorkspaceLargeFiles")
      .mockImplementation(async function (this: any, dir: string, opts?: any) {
        const res = await origProtoIngest.call(this, dir, opts);
        if (!mutatedOnce) {
          mutatedOnce = true;
          fs.writeFileSync(path.join(src, "app.ts"), "export const step = '1b';\n");
        }
        return res;
      });

    const host = createMockHost("same-turn-retry", src);
    applyDshPlugin(host.ctx, { enabled: true, autoSnapshotOnTurnEnd: true, home: path.join(root, "home2") });
    try {
      host.sessionObj.append("turn/start", { turn: 1 });
      host.sessionObj.append("user/message", { id: "ru1", content: "edit app" });
      host.sessionObj.append("assistant/message", { id: "ra1", content: "edited" });
      host.sessionObj.append("turn/end", { turn: 1 });

      const inspectRes = await host.callRoute(
        "GET",
        "/dsh-forktrace/inspect?sessionId=same-turn-retry&messageId=ra1",
      );
      expect(inspectRes.status).toBe(200);
      expect(inspectRes.body.snapshot.consistency).toBe("retried");

      const forkRes = await host.callRoute("POST", "/dsh-forktrace/fork", {
        sessionId: "same-turn-retry",
        messageId: "ra1",
        branchName: "retry-allowed",
        copyFiles: true,
        targetDir: path.join(root, "branch-retried"),
      });
      expect(forkRes.status, JSON.stringify(forkRes.body)).toBe(200);
      expect(fs.readFileSync(path.join(forkRes.body.targetDir, "app.ts"), "utf8")).toBe(
        "export const step = '1b';\n",
      );
    } finally {
      protoSpy.mockRestore();
      host.dispose();
    }
  }, 30000);

  it("blocks resolving needs_repair cherry-pick transactions until .ft-* artifacts are removed, then restores healthy status", async () => {
    const root = mkTemp("ft-041-resolve-");
    const home = path.join(root, "home");
    const src = path.join(root, "src");
    const branch = path.join(root, "branch");
    fs.mkdirSync(src, { recursive: true });
    for (const name of ["a.txt", "b.txt"]) fs.writeFileSync(path.join(src, name), "main");

    const seedStore = new BranchIndexStore(home);
    try {
      const snap = await seedStore.captureTurnSnapshot({ sessionId: "parent", seq: 1, turn: 1, cwd: src });
      const copy = await seedStore.materializeBranchFiles({
        sourceCwd: src,
        targetDir: branch,
        branchName: "repair-demo",
        parentSessionId: "parent",
        sourceNodeId: snap.nodeId,
        sourceTurnSeq: 1,
      });
      seedStore.recordFork({
        sourceCwd: src,
        targetDir: branch,
        targetCwd: branch,
        branchName: "repair-demo",
        parentSessionId: "parent",
        childSessionId: "child",
        parentSeq: 1,
        snapshotMode: "historical-snapshot",
        baseNodeId: copy.childProject.nodeId,
        baseSha: copy.childProject.sha,
        ...copy,
      });
      for (const name of ["a.txt", "b.txt"]) fs.writeFileSync(path.join(branch, name), "branch");
    } finally {
      seedStore.close();
    }

    const proc = spawnSync(process.execPath, ["tests/dsh-interrupt.mjs", "apply", root], {
      encoding: "utf8",
      timeout: 30000,
      windowsHide: true,
    });
    expect(proc.status, proc.stderr).toBe(72);
    // Simulate external user edit after crash so automatic rollback refuses to clobber and marks needs_repair
    fs.writeFileSync(path.join(src, "a.txt"), "manual user edit");

    const host = createMockHost("parent", src);
    applyDshPlugin(host.ctx, { enabled: true, home });
    try {
      const storage1 = await host.callRoute("GET", "/dsh-forktrace/storage");
      expect(storage1.status).toBe(200);
      expect(storage1.body.repairTransactions).toHaveLength(1);
      const txId = storage1.body.repairTransactions[0].txId;

      const health1 = await host.callRoute("GET", "/dsh-forktrace/health");
      expect(health1.body.healthy).toBe(false);

      // Must reject while .ft-orig-* / .ft-pick-* temp files are still present
      const blocked = await host.callRoute("POST", "/dsh-forktrace/cherry-pick/resolve", { txId });
      expect(blocked.status).toBe(400);
      expect(blocked.body.error).toContain("ERR_ARTIFACTS_REMAIN");

      // User inspects and removes leftover .ft-* temporary files
      for (const entry of fs.readdirSync(src)) {
        if (entry.startsWith(".ft-orig-") || entry.startsWith(".ft-pick-")) {
          fs.rmSync(path.join(src, entry), { force: true });
        }
      }

      const resolved = await host.callRoute("POST", "/dsh-forktrace/cherry-pick/resolve", { txId });
      expect(resolved.status, JSON.stringify(resolved.body)).toBe(200);
      expect(resolved.body.ok).toBe(true);

      const storage2 = await host.callRoute("GET", "/dsh-forktrace/storage");
      expect(storage2.body.repairTransactions).toEqual([]);

      const health2 = await host.callRoute("GET", "/dsh-forktrace/health");
      expect(health2.body.healthy).toBe(true);
    } finally {
      host.dispose();
    }
  }, 40000);

  it("performs zero synchronous fs.readSync calls when applying and undoing large-file cherry-picks", async () => {
    const root = mkTemp("ft-042-zeroreadsync-");
    const home = path.join(root, "home");
    const src = path.join(root, "src");
    const branch = path.join(root, "branch");
    fs.mkdirSync(src, { recursive: true });

    const origLarge = makeDeterministicBuffer(32_768, 0xaabbccdd);
    const nextLarge = makeDeterministicBuffer(34_816, 0xeeff0011);
    fs.writeFileSync(path.join(src, "readme.txt"), "keep\n");
    fs.writeFileSync(path.join(src, "weights.bin"), origLarge);

    const store = new BranchIndexStore(home, {
      largeMinBytes: 8192,
      minChunk: 2048,
      avgChunk: 4096,
      maxChunk: 8192,
    });
    try {
      const snap = await store.captureTurnSnapshot({ sessionId: "p", seq: 1, turn: 1, cwd: src });
      const copy = await store.materializeBranchFiles({
        sourceCwd: src,
        targetDir: branch,
        branchName: "fast-large-cp",
        parentSessionId: "p",
        sourceNodeId: snap!.nodeId,
        sourceTurnSeq: 1,
      });
      store.recordFork({
        sourceCwd: src,
        targetDir: branch,
        targetCwd: branch,
        branchName: "fast-large-cp",
        parentSessionId: "p",
        childSessionId: "c-large",
        parentSeq: 1,
        snapshotMode: "historical-snapshot",
        baseNodeId: copy.childProject.nodeId,
        baseSha: copy.childProject.sha,
        ...copy,
      });

      fs.writeFileSync(path.join(branch, "weights.bin"), nextLarge);
      const preview = await store.inspectCherryPick("c-large");
      expect(preview.files.map((f: any) => f.path)).toEqual(["weights.bin"]);

      const origCommitBatch = store.commitBatch.bind(store);
      let commitReadSyncCalls = 0;
      let commitOpenSyncCalls = 0;
      vi.spyOn(store, "commitBatch").mockImplementation(async (args: any) => {
        const readSpy = vi.spyOn(fs, "readSync");
        const openSpy = vi.spyOn(fs, "openSync");
        try {
          return await origCommitBatch(args);
        } finally {
          commitReadSyncCalls += readSpy.mock.calls.length;
          commitOpenSyncCalls += openSpy.mock.calls.length;
          readSpy.mockRestore();
          openSpy.mockRestore();
        }
      });

      const applied = await store.applyCherryPick("c-large", {
        files: ["weights.bin"],
        expectedSourceHashes: preview.expectedSourceHashes,
      });
      expect(applied.ok).toBe(true);
      expect(commitReadSyncCalls).toBe(0);
      expect(commitOpenSyncCalls).toBe(0);
      expect(fs.readFileSync(path.join(src, "weights.bin")).equals(nextLarge)).toBe(true);

      const undone = await store.undoLastCherryPick({ childSessionId: "c-large" });
      expect(undone.ok).toBe(true);
      expect(commitReadSyncCalls).toBe(0);
      expect(commitOpenSyncCalls).toBe(0);
      expect(fs.readFileSync(path.join(src, "weights.bin")).equals(origLarge)).toBe(true);
    } finally {
      store.close();
    }
  }, 30000);
});

describe("v0.4.3 data safety & non-blocking fixes", () => {
  it("never misclassifies .gitignore-excluded large or small files as deleted in active or frozen branches", async () => {
    const root = mkTemp("ft-043-ignore-");
    const home = path.join(root, "home");
    const src = path.join(root, "src");
    const branch = path.join(root, "branch");
    fs.mkdirSync(src, { recursive: true });

    const origWeights = makeDeterministicBuffer(24_576, 0x10203040);
    const branchWeights = makeDeterministicBuffer(24_576, 0x50607080);
    fs.writeFileSync(path.join(src, "info.txt"), "v1\n");
    fs.writeFileSync(path.join(src, "local.cfg"), "orig-cfg\n");
    fs.writeFileSync(path.join(src, "weights.bin"), origWeights);

    const store = new BranchIndexStore(home, {
      largeMinBytes: 8192,
      minChunk: 2048,
      avgChunk: 4096,
      maxChunk: 8192,
    });
    try {
      const snap = await store.captureTurnSnapshot({ sessionId: "p", seq: 1, turn: 1, cwd: src });
      const copy = await store.materializeBranchFiles({
        sourceCwd: src,
        targetDir: branch,
        branchName: "ignore-safe",
        parentSessionId: "p",
        sourceNodeId: snap!.nodeId,
        sourceTurnSeq: 1,
      });
      store.recordFork({
        sourceCwd: src,
        targetDir: branch,
        targetCwd: branch,
        branchName: "ignore-safe",
        parentSessionId: "p",
        childSessionId: "c-ign",
        parentSeq: 1,
        snapshotMode: "historical-snapshot",
        baseNodeId: copy.childProject.nodeId,
        baseSha: copy.childProject.sha,
        ...copy,
      });

      fs.writeFileSync(path.join(branch, "info.txt"), "v2\n");
      fs.writeFileSync(path.join(branch, "local.cfg"), "branch-cfg\n");
      fs.writeFileSync(path.join(branch, "weights.bin"), branchWeights);
      fs.writeFileSync(path.join(branch, ".gitignore"), "weights.bin\nlocal.cfg\n");

      const activePreview = await store.inspectCherryPick("c-ign");
      expect(activePreview.files.map((f: any) => [f.path, f.kind])).toEqual([
        [".gitignore", "added"],
        ["info.txt", "modified"],
      ]);

      await store.freezeBranch("c-ign");
      expect(fs.existsSync(path.join(branch, "weights.bin"))).toBe(true);

      const frozenPreview = await store.inspectCherryPick("c-ign");
      expect(frozenPreview.files.map((f: any) => [f.path, f.kind])).toEqual([
        [".gitignore", "added"],
        ["info.txt", "modified"],
      ]);

      const defaultFiles = frozenPreview.files
        .filter((f: any) => !f.alreadyApplied && !f.conflict && f.kind !== "deleted")
        .map((f: any) => f.path);
      await store.applyCherryPick("c-ign", {
        files: defaultFiles,
        expectedSourceHashes: frozenPreview.expectedSourceHashes,
      });
      expect(fs.readFileSync(path.join(src, "weights.bin")).equals(origWeights)).toBe(true);
      expect(fs.readFileSync(path.join(src, "local.cfg"), "utf8")).toBe("orig-cfg\n");
      expect(fs.readFileSync(path.join(src, "info.txt"), "utf8")).toBe("v2\n");
    } finally {
      store.close();
    }
  }, 30000);

  it("does not resurrect deleted large files when rebuilding an archived branch with zero remaining large files", async () => {
    const root = mkTemp("ft-043-empty-frozen-");
    const home = path.join(root, "home");
    const src = path.join(root, "src");
    const branch = path.join(root, "branch");
    fs.mkdirSync(src, { recursive: true });

    fs.writeFileSync(path.join(src, "info.txt"), "1");
    fs.writeFileSync(path.join(src, "weights.bin"), makeDeterministicBuffer(20_480, 0x11));

    const store = new BranchIndexStore(home, {
      largeMinBytes: 8192,
      minChunk: 2048,
      avgChunk: 4096,
      maxChunk: 8192,
    });
    try {
      const snap = await store.captureTurnSnapshot({ sessionId: "p", seq: 1, turn: 1, cwd: src });
      const copy = await store.materializeBranchFiles({
        sourceCwd: src,
        targetDir: branch,
        branchName: "del-large",
        parentSessionId: "p",
        sourceNodeId: snap!.nodeId,
        sourceTurnSeq: 1,
      });
      store.recordFork({
        sourceCwd: src,
        targetDir: branch,
        targetCwd: branch,
        branchName: "del-large",
        parentSessionId: "p",
        childSessionId: "c-del",
        parentSeq: 1,
        snapshotMode: "historical-snapshot",
        baseNodeId: copy.childProject.nodeId,
        baseSha: copy.childProject.sha,
        ...copy,
      });

      fs.writeFileSync(path.join(branch, "info.txt"), "2");
      fs.unlinkSync(path.join(branch, "weights.bin"));
      await store.freezeBranch("c-del");

      const before = await store.inspectCherryPick("c-del");
      expect(before.files.map((f: any) => [f.path, f.kind])).toEqual([
        ["info.txt", "modified"],
        ["weights.bin", "deleted"],
      ]);

      fs.rmSync(branch, { recursive: true, force: true });
      const rebuilt = await store.rebuildBranchFromSnapshot("c-del");
      expect(fs.readFileSync(path.join(rebuilt.targetCwd, "info.txt"), "utf8")).toBe("2");
      expect(fs.existsSync(path.join(rebuilt.targetCwd, "weights.bin"))).toBe(false);

      const after = await store.inspectCherryPick("c-del");
      expect(after.files.map((f: any) => [f.path, f.kind])).toEqual([
        ["info.txt", "modified"],
        ["weights.bin", "deleted"],
      ]);
    } finally {
      store.close();
    }
  }, 30000);

  it("rebuilds small and large files from the exact same turn snapshot across active, post-thaw, and post-thaw-updated branches", async () => {
    const root = mkTemp("ft-043-coherent-");
    const home = path.join(root, "home");
    const src = path.join(root, "src");
    const branchA = path.join(root, "branch-a");
    const branchB = path.join(root, "branch-b");
    fs.mkdirSync(src, { recursive: true });

    const bufV1 = makeDeterministicBuffer(20_480, 1);
    const bufV2 = makeDeterministicBuffer(20_480, 2);
    const bufV3 = makeDeterministicBuffer(20_480, 3);
    fs.writeFileSync(path.join(src, "info.txt"), "1");
    fs.writeFileSync(path.join(src, "weights.bin"), bufV1);

    const store = new BranchIndexStore(home, {
      largeMinBytes: 8192,
      minChunk: 2048,
      avgChunk: 4096,
      maxChunk: 8192,
    });
    try {
      const snap = await store.captureTurnSnapshot({ sessionId: "p", seq: 1, turn: 1, cwd: src });

      // Scenario A: Active branch updates both small & large to V2 -> turn snapshot -> directory lost -> rebuild
      const copyA = await store.materializeBranchFiles({
        sourceCwd: src,
        targetDir: branchA,
        branchName: "active-v2",
        parentSessionId: "p",
        sourceNodeId: snap!.nodeId,
        sourceTurnSeq: 1,
      });
      store.recordFork({
        sourceCwd: src,
        targetDir: branchA,
        targetCwd: branchA,
        branchName: "active-v2",
        parentSessionId: "p",
        childSessionId: "ca",
        parentSeq: 1,
        snapshotMode: "historical-snapshot",
        baseNodeId: copyA.childProject.nodeId,
        baseSha: copyA.childProject.sha,
        ...copyA,
      });
      fs.writeFileSync(path.join(branchA, "info.txt"), "2");
      fs.writeFileSync(path.join(branchA, "weights.bin"), bufV2);
      await store.captureTurnSnapshot({ sessionId: "ca", seq: 5, turn: 2, cwd: branchA });
      fs.rmSync(branchA, { recursive: true, force: true });
      const rebuiltA = await store.rebuildBranchFromSnapshot("ca");
      expect(fs.readFileSync(path.join(rebuiltA.targetCwd, "info.txt"), "utf8")).toBe("2");
      expect(fs.readFileSync(path.join(rebuiltA.targetCwd, "weights.bin")).equals(bufV2)).toBe(true);

      // Scenario B: V1 -> V2 -> freeze -> thaw -> (immediate loss recovers V2) -> V3 + turn snapshot -> loss recovers V3
      const copyB = await store.materializeBranchFiles({
        sourceCwd: src,
        targetDir: branchB,
        branchName: "thawed-v3",
        parentSessionId: "p",
        sourceNodeId: snap!.nodeId,
        sourceTurnSeq: 1,
      });
      store.recordFork({
        sourceCwd: src,
        targetDir: branchB,
        targetCwd: branchB,
        branchName: "thawed-v3",
        parentSessionId: "p",
        childSessionId: "cb",
        parentSeq: 1,
        snapshotMode: "historical-snapshot",
        baseNodeId: copyB.childProject.nodeId,
        baseSha: copyB.childProject.sha,
        ...copyB,
      });
      fs.writeFileSync(path.join(branchB, "info.txt"), "2");
      fs.writeFileSync(path.join(branchB, "weights.bin"), bufV2);
      await store.freezeBranch("cb");
      await store.thawBranch("cb");

      // Lose immediately after thaw before any new turn -> recovers V2 coherently
      fs.rmSync(branchB, { recursive: true, force: true });
      const rebuiltB2 = await store.rebuildBranchFromSnapshot("cb");
      expect(fs.readFileSync(path.join(rebuiltB2.targetCwd, "info.txt"), "utf8")).toBe("2");
      expect(fs.readFileSync(path.join(rebuiltB2.targetCwd, "weights.bin")).equals(bufV2)).toBe(true);

      // Continue to V3 + turn snapshot -> lose dir -> recovers V3 (never stale V2!)
      fs.writeFileSync(path.join(rebuiltB2.targetCwd, "info.txt"), "3");
      fs.writeFileSync(path.join(rebuiltB2.targetCwd, "weights.bin"), bufV3);
      await store.captureTurnSnapshot({ sessionId: "cb", seq: 9, turn: 3, cwd: rebuiltB2.targetCwd });
      fs.rmSync(rebuiltB2.targetCwd, { recursive: true, force: true });
      const rebuiltB3 = await store.rebuildBranchFromSnapshot("cb");
      expect(fs.readFileSync(path.join(rebuiltB3.targetCwd, "info.txt"), "utf8")).toBe("3");
      expect(fs.readFileSync(path.join(rebuiltB3.targetCwd, "weights.bin")).equals(bufV3)).toBe(true);
    } finally {
      store.close();
    }
  }, 40000);

  it("detects concurrent open-handle backup writes and stage-file tampering before committing", async () => {
    for (const mode of ["backup", "stage"] as const) {
      const root = mkTemp(`ft-043-race-${mode}-`);
      const home = path.join(root, "home");
      const src = path.join(root, "src");
      const branch = path.join(root, "branch");
      fs.mkdirSync(src, { recursive: true });

      const v1 = Buffer.alloc(20_480, 1);
      const v2 = Buffer.alloc(20_480, 2);
      fs.writeFileSync(path.join(src, "weights.bin"), v1);

      const store = new BranchIndexStore(home, {
        largeMinBytes: 8192,
        minChunk: 2048,
        avgChunk: 4096,
        maxChunk: 8192,
      });
      try {
        const snap = await store.captureTurnSnapshot({ sessionId: "p", seq: 1, turn: 1, cwd: src });
        const copy = await store.materializeBranchFiles({
          sourceCwd: src,
          targetDir: branch,
          branchName: "race",
          parentSessionId: "p",
          sourceNodeId: snap!.nodeId,
          sourceTurnSeq: 1,
        });
        store.recordFork({
          sourceCwd: src,
          targetDir: branch,
          targetCwd: branch,
          branchName: "race",
          parentSessionId: "p",
          childSessionId: "cr",
          parentSeq: 1,
          snapshotMode: "historical-snapshot",
          baseNodeId: copy.childProject.nodeId,
          baseSha: copy.childProject.sha,
          ...copy,
        });
        fs.writeFileSync(path.join(branch, "weights.bin"), v2);

        const preview = await store.inspectCherryPick("cr");
        const srcWeights = path.join(src, "weights.bin");
        const origRename = fs.renameSync;
        let openFd: number | null = mode === "backup" ? fs.openSync(srcWeights, "r+") : null;
        let capturedBackup = "";
        const renameSpy = vi.spyOn(fs, "renameSync").mockImplementation((a: any, b: any) => {
          if (String(a) === srcWeights && path.basename(String(b)).startsWith(".ft-orig-")) {
            capturedBackup = String(b);
            if (mode === "backup" && openFd !== null) {
              fs.writeSync(openFd, Buffer.from([42]), 0, 1, 0);
              fs.fsyncSync(openFd);
              fs.closeSync(openFd);
              openFd = null;
            } else if (mode === "stage") {
              const stageName = fs.readdirSync(src).find((n) => n.startsWith(".ft-pick-"))!;
              fs.writeFileSync(path.join(src, stageName), Buffer.alloc(20_480, 42));
            }
          }
          return origRename(a, b);
        });

        try {
          await expect(
            store.applyCherryPick("cr", {
              files: ["weights.bin"],
              expectedSourceHashes: preview.expectedSourceHashes,
            }),
          ).rejects.toThrow("ERR_CHERRY_PICK_ROLLBACK");
        } finally {
          renameSpy.mockRestore();
          if (openFd !== null) fs.closeSync(openFd);
        }

        const opRow: any = store.db.prepare("SELECT status FROM cherry_pick_ops").get();
        expect(opRow.status).toBe("needs_repair");
        if (mode === "backup") {
          expect(fs.existsSync(capturedBackup)).toBe(true);
          expect(fs.readFileSync(capturedBackup)[0]).toBe(42);
        } else {
          // Original file in src was restored to Version 1, never polluted with Version 42!
          expect(fs.readFileSync(srcWeights)[0]).toBe(1);
        }
      } finally {
        store.close();
      }
    }
  }, 30000);

  it("uses async threadpool large-file restore and supports deep storage/project paths", async () => {
    const root = mkTemp("ft-043-deep-");
    const deepSeg = "nested_segment_alpha_beta_gamma_delta_0123456789";
    const home = path.join(root, deepSeg, deepSeg, "home");
    const src = path.join(root, deepSeg, deepSeg, "workspace");
    const branch = path.join(root, deepSeg, deepSeg, "branch");
    fs.mkdirSync(path.join(src, deepSeg), { recursive: true });

    const deepRel = `${deepSeg}/module.ts`;
    fs.writeFileSync(path.join(src, deepRel), "export const ok = 1;\n");
    fs.writeFileSync(path.join(src, "bundle.bin"), makeDeterministicBuffer(24_576, 0x77));

    const store = new BranchIndexStore(home, {
      largeMinBytes: 8192,
      minChunk: 2048,
      avgChunk: 4096,
      maxChunk: 8192,
    });
    try {
      const syncRestoreSpy = vi.spyOn(store.largeCas, "restoreExclusive");
      const asyncRestoreSpy = vi.spyOn(store.largeCas, "restoreExclusiveAsync");

      const snap = await store.captureTurnSnapshot({ sessionId: "p", seq: 1, turn: 1, cwd: src });
      expect(snap?.consistency).toBe("clean");

      const copy = await store.materializeBranchFiles({
        sourceCwd: src,
        targetDir: branch,
        branchName: "deep-async",
        parentSessionId: "p",
        sourceNodeId: snap!.nodeId,
        sourceTurnSeq: 1,
      });
      store.recordFork({
        sourceCwd: src,
        targetDir: branch,
        targetCwd: branch,
        branchName: "deep-async",
        parentSessionId: "p",
        childSessionId: "cd",
        parentSeq: 1,
        snapshotMode: "historical-snapshot",
        baseNodeId: copy.childProject.nodeId,
        baseSha: copy.childProject.sha,
        ...copy,
      });

      fs.writeFileSync(path.join(branch, deepRel), "export const ok = 2;\n");
      fs.writeFileSync(path.join(branch, "bundle.bin"), makeDeterministicBuffer(24_576, 0x88));

      const preview = await store.inspectCherryPick("cd");
      await store.applyCherryPick("cd", {
        files: [deepRel, "bundle.bin"],
        expectedSourceHashes: preview.expectedSourceHashes,
      });
      await store.undoLastCherryPick({ childSessionId: "cd" });

      expect(syncRestoreSpy).toHaveBeenCalledTimes(0);
      expect(asyncRestoreSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(fs.readFileSync(path.join(src, deepRel), "utf8")).toBe("export const ok = 1;\n");
    } finally {
      store.close();
    }
  }, 30000);
});

describe("v0.4.4 pool concurrency, source gitignore backups & legacy archive migration", () => {
  it("protects in-flight FastCDC chunks from concurrent compactPool GC and cleans up failed historical exports", async () => {
    const root = mkTemp("ft-044-gc-race-");
    const home = path.join(root, "home");
    const src = path.join(root, "src");
    const branch = path.join(root, "branch");
    fs.mkdirSync(src, { recursive: true });

    fs.writeFileSync(path.join(src, "info.txt"), "1");
    fs.writeFileSync(path.join(src, "weights.bin"), makeDeterministicBuffer(32_768, 0x101));

    const store = new BranchIndexStore(home, {
      largeMinBytes: 8192,
      minChunk: 2048,
      avgChunk: 4096,
      maxChunk: 8192,
    });
    try {
      const snap1 = await store.captureTurnSnapshot({ sessionId: "p", seq: 1, turn: 1, cwd: src });
      const copy = await store.materializeBranchFiles({
        sourceCwd: src,
        targetDir: branch,
        branchName: "gc-safe",
        parentSessionId: "p",
        sourceNodeId: snap1!.nodeId,
        sourceTurnSeq: 1,
      });
      store.recordFork({
        sourceCwd: src,
        targetDir: branch,
        targetCwd: branch,
        branchName: "gc-safe",
        parentSessionId: "p",
        childSessionId: "c-gc",
        parentSeq: 1,
        snapshotMode: "historical-snapshot",
        baseNodeId: copy.childProject.nodeId,
        baseSha: copy.childProject.sha,
        ...copy,
      });

      const videoBuf = makeDeterministicBuffer(196_608, 0x99aabbcc);
      fs.writeFileSync(path.join(branch, "info.txt"), "2");
      fs.writeFileSync(path.join(branch, "video.bin"), videoBuf);

      // Inject mid-ingest compactPool() AND direct largeCas.gc() right after several chunks land on disk
      const origStoreChunkAsync = store.largeCas.storeChunkAsync.bind(store.largeCas);
      let chunkWrites = 0;
      let midCompactRes: any = null;
      let midDirectGcRes: any = null;
      const chunkSpy = vi
        .spyOn(store.largeCas, "storeChunkAsync")
        .mockImplementation(async (...args: any[]) => {
          const meta = await (origStoreChunkAsync as any)(...args);
          chunkWrites += 1;
          if (chunkWrites === 8) {
            midCompactRes = store.compactPool();
            midDirectGcRes = store.largeCas.gc(store.collectReferencedLargeManifests());
          }
          return meta;
        });

      let savedTurn: any;
      try {
        savedTurn = await store.captureTurnSnapshot({
          sessionId: "c-gc",
          seq: 9,
          turn: 2,
          cwd: branch,
        });
      } finally {
        chunkSpy.mockRestore();
      }

      expect(chunkWrites).toBeGreaterThanOrEqual(8);
      expect(midCompactRes?.skipped).toBe(true);
      expect(midCompactRes?.largeGc?.removedChunks).toBe(0);
      expect(midDirectGcRes?.removedChunks).toBe(0);
      expect(savedTurn?.consistency).toBe("clean");
      expect(store.checkHealth().healthy).toBe(true);

      const restoreDir = path.join(root, "restore-ok");
      await store.materializeBranchFiles({
        sourceCwd: branch,
        sourceNodeId: savedTurn.nodeId,
        sourceTurnSeq: 9,
        parentSessionId: "c-gc",
        branchName: "restore-ok",
        targetDir: restoreDir,
      });
      expect(fs.readFileSync(path.join(restoreDir, "video.bin")).equals(videoBuf)).toBe(true);

      // Simulate missing chunk corruption and confirm materializeBranchFiles leaves zero partial files or folder
      const largeTurnEntries = store.getLargeTurnSnapshots("c-gc", 9);
      const videoEntry = largeTurnEntries.find((e: any) => e.relPath === "video.bin")!;
      const videoManifest = store.largeCas.readManifest(videoEntry.manifestHash);
      const victimChunkPath = store.largeCas.chunkPath(videoManifest.chunks[0].id);
      fs.unlinkSync(victimChunkPath);

      expect(store.checkHealth().healthy).toBe(false);
      const failedTarget = path.join(root, "restore-failed");
      await expect(
        store.materializeBranchFiles({
          sourceCwd: branch,
          sourceNodeId: savedTurn.nodeId,
          sourceTurnSeq: 9,
          parentSessionId: "c-gc",
          branchName: "restore-failed",
          targetDir: failedTarget,
        }),
      ).rejects.toThrow("ERR_CHUNK_MISSING");
      expect(fs.existsSync(failedTarget)).toBe(false);
    } finally {
      store.close();
    }
  }, 30000);

  it("blocks default overwrite of source-.gitignore files and preserves full undo backups on forced or cross-threshold cherry-picks", async () => {
    const root = mkTemp("ft-044-src-ignore-");
    const home = path.join(root, "home");
    const src = path.join(root, "src");
    const branch = path.join(root, "branch");
    fs.mkdirSync(src, { recursive: true });

    const w1 = makeDeterministicBuffer(24_576, 0x1111);
    const w2 = makeDeterministicBuffer(24_576, 0x2222);
    fs.writeFileSync(path.join(src, "info.txt"), "v1\n");
    fs.writeFileSync(path.join(src, "keep.txt"), "k1\n");
    fs.writeFileSync(path.join(src, "weights.bin"), w1);

    const store = new BranchIndexStore(home, {
      largeMinBytes: 8192,
      minChunk: 2048,
      avgChunk: 4096,
      maxChunk: 8192,
    });
    try {
      const snap = await store.captureTurnSnapshot({ sessionId: "p", seq: 1, turn: 1, cwd: src });
      const copy = await store.materializeBranchFiles({
        sourceCwd: src,
        targetDir: branch,
        branchName: "src-ign",
        parentSessionId: "p",
        sourceNodeId: snap!.nodeId,
        sourceTurnSeq: 1,
      });
      store.recordFork({
        sourceCwd: src,
        targetDir: branch,
        targetCwd: branch,
        branchName: "src-ign",
        parentSessionId: "p",
        childSessionId: "c-si",
        parentSeq: 1,
        snapshotMode: "historical-snapshot",
        baseNodeId: copy.childProject.nodeId,
        baseSha: copy.childProject.sha,
        ...copy,
      });

      // Modify small, normal, and large files in branch (also grow info.txt or shrink weights in cross-threshold check)
      fs.writeFileSync(path.join(branch, "info.txt"), "v2\n");
      fs.writeFileSync(path.join(branch, "keep.txt"), "k2\n");
      fs.writeFileSync(path.join(branch, "weights.bin"), w2);

      // Source workspace adds .gitignore ignoring info.txt and weights.bin
      fs.writeFileSync(path.join(src, ".gitignore"), "info.txt\nweights.bin\n");

      const preview = await store.inspectCherryPick("c-si");
      const infoItem = preview.files.find((f: any) => f.path === "info.txt")!;
      const weightsItem = preview.files.find((f: any) => f.path === "weights.bin")!;
      const keepItem = preview.files.find((f: any) => f.path === "keep.txt")!;
      expect(infoItem.sourceIgnored).toBe(true);
      expect(infoItem.conflict).toBe(true);
      expect(weightsItem.sourceIgnored).toBe(true);
      expect(weightsItem.conflict).toBe(true);
      expect(keepItem.sourceIgnored).toBe(false);
      expect(keepItem.conflict).toBe(false);

      // Default selection excludes source-gitignored files
      const defaults = preview.files
        .filter((f: any) => !f.alreadyApplied && !f.conflict && f.kind !== "deleted")
        .map((f: any) => f.path);
      expect(defaults).toEqual(["keep.txt"]);

      // Attempting to apply info.txt without overwriteConflicts is rejected
      await expect(
        store.applyCherryPick("c-si", {
          files: ["info.txt"],
          expectedSourceHashes: preview.expectedSourceHashes,
        }),
      ).rejects.toThrow("ERR_CONFLICT");
      expect(fs.readFileSync(path.join(src, "info.txt"), "utf8")).toBe("v1\n");

      // Forced cherry-pick (overwriteConflicts: true) backs up gitignored small & large files and supports 100% undo
      const forcedOp = await store.applyCherryPick("c-si", {
        files: ["info.txt", "keep.txt", "weights.bin"],
        expectedSourceHashes: preview.expectedSourceHashes,
        overwriteConflicts: true,
      });
      expect(fs.readFileSync(path.join(src, "info.txt"), "utf8")).toBe("v2\n");
      expect(fs.readFileSync(path.join(src, "keep.txt"), "utf8")).toBe("k2\n");
      expect(fs.readFileSync(path.join(src, "weights.bin")).equals(w2)).toBe(true);

      await store.undoLastCherryPick({ txId: forcedOp.txId });
      expect(fs.readFileSync(path.join(src, "info.txt"), "utf8")).toBe("v1\n");
      expect(fs.readFileSync(path.join(src, "keep.txt"), "utf8")).toBe("k1\n");
      expect(fs.readFileSync(path.join(src, "weights.bin")).equals(w1)).toBe(true);
    } finally {
      store.close();
    }
  }, 30000);

  it("migrates legacy pre-v0.4.3 archives (frozen, pre-thawed, and seeded) so rebuild never reverts to V1", async () => {
    for (const mode of ["legacyFrozen", "legacyActive", "legacySeed"] as const) {
      const root = mkTemp(`ft-044-${mode}-`);
      const home = path.join(root, "home");
      const src = path.join(root, "src");
      const branch = path.join(root, "branch");
      fs.mkdirSync(src, { recursive: true });

      const v1 = makeDeterministicBuffer(20_480, 1);
      const v2 = makeDeterministicBuffer(20_480, 2);
      const v3 = makeDeterministicBuffer(20_480, 3);
      fs.writeFileSync(path.join(src, "info.txt"), "1");
      fs.writeFileSync(path.join(src, "weights.bin"), v1);

      let store = new BranchIndexStore(home, {
        largeMinBytes: 8192,
        minChunk: 2048,
        avgChunk: 4096,
        maxChunk: 8192,
      });
      try {
        const snap = await store.captureTurnSnapshot({ sessionId: "p", seq: 1, turn: 1, cwd: src });
        const copy = await store.materializeBranchFiles({
          sourceCwd: src,
          targetDir: branch,
          branchName: mode,
          parentSessionId: "p",
          sourceNodeId: snap!.nodeId,
          sourceTurnSeq: 1,
        });
        store.recordFork({
          sourceCwd: src,
          targetDir: branch,
          targetCwd: branch,
          branchName: mode,
          parentSessionId: "p",
          childSessionId: "c-leg",
          parentSeq: 1,
          snapshotMode: "historical-snapshot",
          baseNodeId: copy.childProject.nodeId,
          baseSha: copy.childProject.sha,
          ...copy,
        });
        if (mode === "legacySeed") {
          await store.captureTurnSnapshot({ sessionId: "c-leg", seq: 1, turn: 1, cwd: branch });
        }

        fs.writeFileSync(path.join(branch, "info.txt"), "2");
        fs.writeFileSync(path.join(branch, "weights.bin"), v2);
        await store.freezeBranch("c-leg");

        // Downgrade DB state in-place to exact v0.4.0 post-freeze (or v0.4.0 post-thaw) layout:
        // - last_coherent_sha = NULL, last_coherent_at = 0, frozen_large_recorded = 0
        // - no 'coherent' rows in large_branch_baselines
        // - for legacyActive: thaw files in v0.4.0 style (status='active', keeping frozen_sha & 'frozen' stage!)
        if (mode === "legacyActive") {
          const frozenRow: any = store.db
            .prepare("SELECT frozen_node_id, frozen_sha, frozen_oversized_json FROM branch_forks WHERE child_session_id = 'c-leg'")
            .get();
          const frozenLarge = store.getLargeBranchStage("c-leg", "frozen");
          await store.thawBranch("c-leg");
          // Restore v0.4.0 post-thaw DB state where frozen_sha & stage='frozen' remained and coherent was absent
          store.saveLargeBranchStage("c-leg", "frozen", frozenLarge);
          store.db
            .prepare(
              `UPDATE branch_forks
               SET frozen_node_id = ?,
                   frozen_sha = ?,
                   frozen_oversized_json = ?,
                   frozen_large_recorded = 0,
                   last_coherent_sha = NULL,
                   last_coherent_at = 0
               WHERE child_session_id = 'c-leg'`,
            )
            .run(frozenRow.frozen_node_id, frozenRow.frozen_sha, frozenRow.frozen_oversized_json);
          store.db
            .prepare("DELETE FROM large_branch_baselines WHERE child_session_id = 'c-leg' AND stage = 'coherent'")
            .run();
        } else {
          store.db
            .prepare(
              `UPDATE branch_forks
               SET frozen_large_recorded = 0,
                   last_coherent_sha = NULL,
                   last_coherent_at = 0
               WHERE child_session_id = 'c-leg'`,
            )
            .run();
          store.db
            .prepare("DELETE FROM large_branch_baselines WHERE child_session_id = 'c-leg' AND stage = 'coherent'")
            .run();
        }

        // Reopen with v0.4.4 migration
        store.close();
        store = new BranchIndexStore(home, {
          largeMinBytes: 8192,
          minChunk: 2048,
          avgChunk: 4096,
          maxChunk: 8192,
        });
        if (mode !== "legacyActive") {
          await store.thawBranch("c-leg");
        }

        expect(store.getForkOrigin("c-leg")?.last_coherent_sha).toBeTruthy();
        fs.rmSync(branch, { recursive: true, force: true });
        const rebuilt = await store.rebuildBranchFromSnapshot("c-leg");
        expect(fs.readFileSync(path.join(rebuilt.targetCwd, "info.txt"), "utf8")).toBe("2");
        expect(fs.readFileSync(path.join(rebuilt.targetCwd, "weights.bin")).equals(v2)).toBe(true);
        expect(store.checkHealth().healthy).toBe(true);

        // Further edits to V3 after rebuild still advance cleanly to V3
        fs.writeFileSync(path.join(rebuilt.targetCwd, "info.txt"), "3");
        fs.writeFileSync(path.join(rebuilt.targetCwd, "weights.bin"), v3);
        await store.captureTurnSnapshot({
          sessionId: "c-leg",
          seq: 12,
          turn: 3,
          cwd: rebuilt.targetCwd,
        });
        fs.rmSync(rebuilt.targetCwd, { recursive: true, force: true });
        const rebuiltV3 = await store.rebuildBranchFromSnapshot("c-leg");
        expect(fs.readFileSync(path.join(rebuiltV3.targetCwd, "info.txt"), "utf8")).toBe("3");
        expect(fs.readFileSync(path.join(rebuiltV3.targetCwd, "weights.bin")).equals(v3)).toBe(true);
      } finally {
        store.close();
      }
    }
  }, 45000);

  it("keeps cherry-pick diff identical before and after archiving when ignored files were removed from disk", async () => {
    const root = mkTemp("ft-044-missing-ignored-");
    const home = path.join(root, "home");
    const src = path.join(root, "src");
    const branch = path.join(root, "branch");
    fs.mkdirSync(src, { recursive: true });

    fs.writeFileSync(path.join(src, "info.txt"), "1");
    fs.writeFileSync(path.join(src, "weights.bin"), makeDeterministicBuffer(20_480, 1));

    const store = new BranchIndexStore(home, {
      largeMinBytes: 8192,
      minChunk: 2048,
      avgChunk: 4096,
      maxChunk: 8192,
    });
    try {
      const snap = await store.captureTurnSnapshot({ sessionId: "p", seq: 1, turn: 1, cwd: src });
      const copy = await store.materializeBranchFiles({
        sourceCwd: src,
        targetDir: branch,
        branchName: "missing-ign",
        parentSessionId: "p",
        sourceNodeId: snap!.nodeId,
        sourceTurnSeq: 1,
      });
      store.recordFork({
        sourceCwd: src,
        targetDir: branch,
        targetCwd: branch,
        branchName: "missing-ign",
        parentSessionId: "p",
        childSessionId: "c-mi",
        parentSeq: 1,
        snapshotMode: "historical-snapshot",
        baseNodeId: copy.childProject.nodeId,
        baseSha: copy.childProject.sha,
        ...copy,
      });

      fs.writeFileSync(path.join(branch, ".gitignore"), "info.txt\nweights.bin\n");
      fs.unlinkSync(path.join(branch, "info.txt"));
      fs.unlinkSync(path.join(branch, "weights.bin"));

      const beforeFreeze = (await store.inspectCherryPick("c-mi")).files.map((f: any) => [
        f.path,
        f.kind,
      ]);
      expect(beforeFreeze).toEqual([[".gitignore", "added"]]);

      await store.freezeBranch("c-mi");

      const afterFreeze = (await store.inspectCherryPick("c-mi")).files.map((f: any) => [
        f.path,
        f.kind,
      ]);
      expect(afterFreeze).toEqual(beforeFreeze);
    } finally {
      store.close();
    }
  }, 30000);

  it("handles cross-threshold backups, aborts batch on incomplete backup, and serializes HTTP /compact behind active writes", async () => {
    const root = mkTemp("ft-044-threshold-gate-");
    const home = path.join(root, "home");
    const src = path.join(root, "src");
    const branch = path.join(root, "branch");
    fs.mkdirSync(src, { recursive: true });

    // grow.bin starts small (2 KB) and grows to large (20 KB) in branch;
    // shrink.bin starts large (20 KB) and shrinks to small (512 B) in branch.
    const growV1 = makeDeterministicBuffer(2048, 0xaa);
    const growV2 = makeDeterministicBuffer(20_480, 0xbb);
    const shrinkV1 = makeDeterministicBuffer(20_480, 0xcc);
    const shrinkV2 = makeDeterministicBuffer(512, 0xdd);
    fs.writeFileSync(path.join(src, "grow.bin"), growV1);
    fs.writeFileSync(path.join(src, "shrink.bin"), shrinkV1);
    fs.writeFileSync(path.join(src, ".gitignore"), "grow.bin\nshrink.bin\n");

    const store = new BranchIndexStore(home, {
      largeMinBytes: 8192,
      minChunk: 2048,
      avgChunk: 4096,
      maxChunk: 8192,
    });
    try {
      // Remove .gitignore temporarily to fork initial baseline with both files tracked, then re-add in src
      fs.unlinkSync(path.join(src, ".gitignore"));
      const snap = await store.captureTurnSnapshot({ sessionId: "p", seq: 1, turn: 1, cwd: src });
      const copy = await store.materializeBranchFiles({
        sourceCwd: src,
        targetDir: branch,
        branchName: "cross-threshold",
        parentSessionId: "p",
        sourceNodeId: snap!.nodeId,
        sourceTurnSeq: 1,
      });
      store.recordFork({
        sourceCwd: src,
        targetDir: branch,
        targetCwd: branch,
        branchName: "cross-threshold",
        parentSessionId: "p",
        childSessionId: "c-ct",
        parentSeq: 1,
        snapshotMode: "historical-snapshot",
        baseNodeId: copy.childProject.nodeId,
        baseSha: copy.childProject.sha,
        ...copy,
      });

      fs.writeFileSync(path.join(branch, "grow.bin"), growV2);
      fs.writeFileSync(path.join(branch, "shrink.bin"), shrinkV2);
      fs.writeFileSync(path.join(src, ".gitignore"), "grow.bin\nshrink.bin\n");

      const preview = await store.inspectCherryPick("c-ct");
      expect(preview.files.every((f: any) => f.sourceIgnored && f.conflict)).toBe(true);

      // Inject backup corruption on one file -> entire multi-file cherry-pick must abort with 0 source changes
      const badManifestSpy = vi
        .spyOn(store.largeCas, "hasCompleteManifest")
        .mockReturnValue(false);
      try {
        await expect(
          store.applyCherryPick("c-ct", {
            files: ["grow.bin", "shrink.bin"],
            expectedSourceHashes: preview.expectedSourceHashes,
            overwriteConflicts: true,
          }),
        ).rejects.toThrow("ERR_SAFETY_BACKUP_INCOMPLETE");
      } finally {
        badManifestSpy.mockRestore();
      }
      expect(fs.readFileSync(path.join(src, "grow.bin")).equals(growV1)).toBe(true);
      expect(fs.readFileSync(path.join(src, "shrink.bin")).equals(shrinkV1)).toBe(true);

      // Normal forced cherry-pick + undo across both threshold directions restores exact original bytes
      const op = await store.applyCherryPick("c-ct", {
        files: ["grow.bin", "shrink.bin"],
        expectedSourceHashes: preview.expectedSourceHashes,
        overwriteConflicts: true,
      });
      expect(fs.readFileSync(path.join(src, "grow.bin")).equals(growV2)).toBe(true);
      expect(fs.readFileSync(path.join(src, "shrink.bin")).equals(shrinkV2)).toBe(true);

      // compactPoolAsync waits cleanly for an active pool write lease to finish before compacting
      let writeFinished = false;
      const bgWrite = store.withPoolWriteLock("simulatedWrite", async () => {
        await new Promise((r) => setTimeout(r, 60));
        writeFinished = true;
      });
      const asyncCompact = await store.compactPoolAsync();
      await bgWrite;
      expect(writeFinished).toBe(true);
      expect(asyncCompact.reason).not.toBe("write-in-progress");

      await store.undoLastCherryPick({ txId: op.txId });
      expect(fs.readFileSync(path.join(src, "grow.bin")).equals(growV1)).toBe(true);
      expect(fs.readFileSync(path.join(src, "shrink.bin")).equals(shrinkV1)).toBe(true);
    } finally {
      store.close();
    }
  }, 30000);
});

describe("v0.4.5 export ownership and snapshot integrity", () => {
  const fixture = async (large = true) => {
    const root = mkTemp("ft-045-");
    const src = path.join(root, "src");
    const home = path.join(root, "home");
    const dest = path.join(root, "dest");
    fs.mkdirSync(src);
    fs.writeFileSync(path.join(src, "note.txt"), "original text");
    if (large) fs.writeFileSync(path.join(src, "z.bin"), makeDeterministicBuffer(6 * 1024 * 1024));
    const store = new BranchIndexStore(home);
    const save = (seq: number) => store.captureTurnSnapshot({ sessionId: "p", seq, turn: seq, cwd: src });
    const s = await save(1);
    const copy = (snap = s) => store.materializeBranchFiles({
      sourceCwd: src, parentSessionId: "p", sourceNodeId: snap.nodeId,
      sourceTurnSeq: snap.seq, branchName: "verify", targetDir: dest,
    });
    return { store, home, src, dest, save, copy };
  };

  it("does not discard an external edit when a later export fails", async () => {
    const { store, src, dest, copy } = await fixture();
    try {
      // Change the live file so even a CoW-capable volume must use the archived chunks.
      fs.unlinkSync(path.join(src, "z.bin"));
      const edited = path.join(dest, "note.txt");
      vi.spyOn(store.largeCas, "restoreExclusiveAsync").mockImplementationOnce(async () => {
        fs.writeFileSync(edited, "saved by user");
        throw Error("read failed");
      });
      await expect(copy()).rejects.toThrow("read failed");
      expect(fs.readFileSync(edited, "utf8")).toBe("saved by user");
    } finally { store.close(); }
  }, 30000);

  it("refuses late same-name files and preserves them on rollback", async () => {
    const { store, dest, copy } = await fixture();
    try {
      const real = store.exportLargeEntries.bind(store);
      const other = path.join(dest, "z.bin");
      vi.spyOn(store, "exportLargeEntries").mockImplementationOnce(async (...args) => {
        fs.writeFileSync(other, "external data", { flag: "wx" });
        return real(...args);
      });
      await expect(copy()).rejects.toThrow("ERR_EXPORT_CONFLICT");
      expect(fs.readFileSync(other, "utf8")).toBe("external data");
      expect(fs.existsSync(path.join(dest, "note.txt"))).toBe(false);
    } finally { store.close(); }
  }, 30000);

  it("checks all exported bytes before returning and preserves late edits after handoff", async () => {
    const { store, dest, copy } = await fixture(false);
    try {
      const real = store.exportLargeEntries.bind(store);
      const edited = path.join(dest, "note.txt");
      vi.spyOn(store, "exportLargeEntries").mockImplementationOnce(async (...args) => {
        const n = await real(...args);
        fs.writeFileSync(edited, "modified text");
        return n;
      });
      await expect(copy()).rejects.toThrow("ERR_SOURCE_CHANGED");
      expect(fs.readFileSync(edited, "utf8")).toBe("modified text");
      fs.unlinkSync(edited);
      const result = await copy();
      fs.writeFileSync(edited, "changed after export");
      store.cleanupFailedMaterialization(result, true);
      expect(fs.readFileSync(edited, "utf8")).toBe("changed after export");
    } finally { store.close(); }
  }, 30000);

  it("rolls back short writes and allows retry into the same directory", async () => {
    const { store, src, dest, copy } = await fixture(false);
    const real = fs.writeFileSync;
    let injected = false;
    // Disable cloning even on volumes supporting block clones.
    fs.writeFileSync(path.join(src, "note.txt"), "later version");
    const spy = vi.spyOn(fs, "writeFileSync").mockImplementation((file, data, opts) => {
      if (!injected && typeof file === "number" && Buffer.isBuffer(data) && data.toString() === "original text") {
        injected = true;
        real(file, data.subarray(0, 4));
        throw Error("simulated ENOSPC");
      }
      real(file, data, opts);
    });
    try {
      syncBuiltinESMExports();
      await expect(copy()).rejects.toThrow("simulated ENOSPC");
      expect(injected).toBe(true);
      expect(fs.existsSync(dest)).toBe(false);
      await copy();
      expect(fs.readFileSync(path.join(dest, "note.txt"), "utf8")).toBe("original text");
    } finally { spy.mockRestore(); syncBuiltinESMExports(); store.close(); }
  }, 30000);

  it("shares the pool writer registry between independent stores and releases it after exceptions", async () => {
    const { store, home } = await fixture(false);
    const peer = new BranchIndexStore(home);
    try {
      await expect(store.withPoolWriteLock("test", async () => {
        expect(peer.hasActivePoolWrites()).toBe(true);
        expect(peer.compactPool().largeGc.skipped).toBe(true);
        expect(peer.largeCas.gc(new Set()).skipped).toBe(true);
        await expect(peer.compactPoolAsync()).rejects.toThrow("ERR_POOL_BUSY");
        throw Error("writer stopped");
      })).rejects.toThrow("writer stopped");
      expect(peer.hasActivePoolWrites()).toBe(false);
      expect(peer.compactPool().largeGc.skipped).not.toBe(true);
    } finally { peer.close(); store.close(); }
  }, 30000);

  it("repairs same-length chunk corruption and refuses to commit if repair fails", async () => {
    const { store, src, dest, save, copy } = await fixture();
    try {
      const e = store.getLargeTurnSnapshots("p", 1)[0];
      const m = store.largeCas.readManifest(e.manifestHash);
      const file = store.largeCas.chunkPath(m.chunks[0].id);
      const corrupt = () => {
        const data = fs.readFileSync(file);
        data[data.length - 1] ^= 1;
        fs.writeFileSync(file, data);
      };
      corrupt();
      expect(store.checkHealth().healthy).toBe(false);
      const next = await save(2);
      expect(store.checkHealth().healthy).toBe(true);
      await copy(next);
      expect(fs.readFileSync(path.join(dest, "z.bin")).equals(fs.readFileSync(path.join(src, "z.bin")))).toBe(true);
      corrupt();
      const ingest = store.largeCas.ingestFile.bind(store.largeCas);
      vi.spyOn(store.largeCas, "ingestFile").mockImplementation(async (p, opts) => {
        if (opts?.repair) throw Error("repair unavailable");
        return ingest(p, opts);
      });
      await expect(save(3)).rejects.toThrow("repair unavailable");
      expect(store.db.prepare("SELECT seq FROM turn_snapshots WHERE session_id='p' AND seq=3").get()).toBeUndefined();
    } finally { store.close(); }
  }, 40000);
});

describe("v0.4.6 lease recovery and CAS repair", () => {
  const age = (file: string) => {
    const dayAgo = new Date(Date.now() - 86400000);
    fs.utimesSync(file, dayAgo, dayAgo);
  };

  it("defers GC for fresh malformed markers, then recovers truncated and invalid leases", async () => {
    const store = new BranchIndexStore(mkTemp("ft-046-truncated-"));
    try {
      for (const text of ["", "{", '{"pid":-1}', '{"pid":1e40}']) {
        const file = path.join(store.largeCas.inflightDir, "99999-truncated.json");
        fs.writeFileSync(file, text);
        await expect(store.compactPoolAsync()).rejects.toThrow("ERR_POOL_BUSY");
        age(file);
        expect((await store.compactPoolAsync()).largeGc.skipped).not.toBe(true);
        expect(fs.existsSync(file)).toBe(false);
      }
    } finally { store.close(); }
  });

  it("expires a reused legacy PID but keeps a recently renewed long-running foreign lease", () => {
    const store = new BranchIndexStore(mkTemp("ft-046-pid-"));
    try {
      const pid = process.ppid;
      const file = path.join(store.largeCas.inflightDir, pid + "-old.json");
      const stale = { pid, startedAt: Date.now() - 86400000 };
      fs.writeFileSync(file, JSON.stringify(stale));
      expect(store.hasActivePoolWrites()).toBe(false);
      expect(fs.existsSync(file)).toBe(false);
      fs.writeFileSync(file, JSON.stringify({ ...stale, heartbeat: true }));
      expect(store.hasActivePoolWrites()).toBe(true);
      age(file);
      expect(store.hasActivePoolWrites()).toBe(false);
    } finally { store.close(); }
  });

  it("renews a long-running lease and stops the heartbeat on release", () => {
    const store = new BranchIndexStore(mkTemp("ft-046-heartbeat-"));
    vi.useFakeTimers();
    const cas = store.largeCas;
    const lease = cas.beginWriteLease();
    try {
      const start = fs.statSync(lease.leaseFile).mtimeMs;
      vi.advanceTimersByTime(65 * 60 * 1000);
      expect(fs.statSync(lease.leaseFile).mtimeMs - start).toBeGreaterThan(3600000);
      lease.release();
      expect(vi.getTimerCount()).toBe(0);
      expect(cas.hasActiveWrites()).toBe(false);
    } finally { lease.release(); vi.useRealTimers(); store.close(); }
  });

  it("publishes leases atomically and aborts a write when publication fails", () => {
    const store = new BranchIndexStore(mkTemp("ft-046-atomic-"));
    const cas = store.largeCas;
    const spy = vi.spyOn(fs, "renameSync").mockImplementationOnce((tmp, file) => {
      expect(JSON.parse(fs.readFileSync(tmp, "utf8")).pid).toBe(process.pid);
      expect(fs.existsSync(file)).toBe(false);
      throw Error("publish failed");
    });
    try {
      expect(() => cas.beginWriteLease()).toThrow("publish failed");
      expect(cas.hasActiveWrites()).toBe(false);
      expect(fs.readdirSync(cas.inflightDir)).toEqual([]);
    } finally { spy.mockRestore(); store.close(); }
  });

  const flip = (file: string) => {
    const b = fs.readFileSync(file);
    b[b.length - 1] ^= 1;
    fs.writeFileSync(file, b);
  };
  const fixture = async () => {
    const root = mkTemp("ft-046-");
    const src = path.join(root, "src"), dest = path.join(root, "dest");
    fs.mkdirSync(src);
    const original = makeDeterministicBuffer(6 * 1024 * 1024, 123);
    fs.writeFileSync(path.join(src, "z.bin"), original);
    fs.writeFileSync(path.join(src, "note.txt"), "keep");
    const store = new BranchIndexStore(path.join(root, "home"));
    const save = (seq: number) => store.captureTurnSnapshot({ sessionId: "p", seq, turn: seq, cwd: src });
    const snap = await save(1);
    const entry = store.getLargeTurnSnapshots("p", 1)[0];
    const cas = store.largeCas;
    const manifest = cas.manifestPath(entry.manifestHash);
    const chunk = cas.chunkPath(cas.readManifest(entry.manifestHash).chunks[0].id);
    const fork = async () => {
      const opts = { sourceCwd: src, parentSessionId: "p", sourceNodeId: snap.nodeId,
        sourceTurnSeq: 1, branchName: "repair", targetDir: dest };
      const copy = await store.materializeBranchFiles(opts);
      store.recordFork({ ...opts, ...copy, targetCwd: dest, childSessionId: "c", parentSeq: 1,
        baseNodeId: copy.childProject.nodeId, baseSha: copy.childProject.sha, snapshotMode: "historical-snapshot" });
    };
    return { store, cas, src, dest, original, save, entry, manifest, chunk, fork };
  };

  it("recreates a corrupt manifest at its original address and keeps old turns readable", async () => {
    const { store, save, manifest, entry, fork, dest, original } = await fixture();
    try {
      const intact = fs.readFileSync(manifest);
      flip(manifest);
      expect((await save(2)).consistency).toBe("clean");
      expect(fs.readFileSync(manifest).equals(intact)).toBe(true);
      expect(store.getLargeTurnSnapshots("p", 2)[0].manifestHash).toBe(entry.manifestHash);
      await fork();
      expect(fs.readFileSync(path.join(dest, "z.bin")).equals(original)).toBe(true);
    } finally { store.close(); }
  }, 30000);

  it("retains chunks while a referenced manifest is unreadable or missing", async () => {
    const { store, manifest, chunk } = await fixture();
    try {
      flip(manifest);
      expect(store.compactPool().largeGc.skipped).toBe(true);
      expect(fs.existsSync(chunk)).toBe(true);
      fs.unlinkSync(manifest);
      expect(store.compactPool().largeGc.skipped).toBe(true);
      expect(fs.existsSync(chunk)).toBe(true);
    } finally { store.close(); }
  }, 30000);

  it("repairs a bit flip before freezing a cached file, then thaws the original bytes", async () => {
    const { store, dest, original, chunk, fork } = await fixture();
    try {
      await fork();
      flip(chunk);
      await store.freezeBranch("c");
      expect(fs.existsSync(path.join(dest, "z.bin"))).toBe(false);
      await store.thawBranch("c");
      expect(fs.readFileSync(path.join(dest, "z.bin")).equals(original)).toBe(true);
      expect(store.checkHealth().healthy).toBe(true);
    } finally { store.close(); }
  }, 30000);

  it("leaves live files untouched if the damaged chunks cannot be repaired", async () => {
    const { store, cas, src, dest, original, chunk, fork } = await fixture();
    try {
      await fork();
      flip(chunk);
      const ingest = cas.ingestFile.bind(cas);
      vi.spyOn(cas, "ingestFile").mockImplementation(async (file, opts) => {
        if (opts?.repair) throw Error("repair unavailable");
        return ingest(file, opts);
      });
      await expect(store.freezeBranch("c")).rejects.toThrow("repair unavailable");
      expect(fs.readFileSync(path.join(dest, "z.bin")).equals(original)).toBe(true);
      expect(fs.readFileSync(path.join(dest, "note.txt"), "utf8")).toBe("keep");
      fs.writeFileSync(path.join(dest, "z.bin"), "new");
      const preview = await store.inspectCherryPick("c");
      await expect(store.applyCherryPick("c", {
        files: ["z.bin"], expectedSourceHashes: preview.expectedSourceHashes,
      })).rejects.toThrow("repair unavailable");
      expect(fs.readFileSync(path.join(src, "z.bin")).equals(original)).toBe(true);
      expect(fs.readFileSync(path.join(dest, "z.bin"), "utf8")).toBe("new");
      expect(store.hasActivePoolWrites()).toBe(false);
    } finally { store.close(); }
  }, 30000);

  it("repairs corrupt source backup chunks even with no stat cache, then undoes the pick", async () => {
    const { store, src, dest, original, chunk, fork } = await fixture();
    try {
      await fork();
      fs.writeFileSync(path.join(dest, "z.bin"), "short replacement");
      await store.freezeBranch("c");
      const preview = await store.inspectCherryPick("c");
      store.db.exec("DELETE FROM large_stat_cache");
      flip(chunk);
      const op = await store.applyCherryPick("c", {
        files: ["z.bin"], expectedSourceHashes: preview.expectedSourceHashes,
      });
      expect(fs.readFileSync(path.join(src, "z.bin"), "utf8")).toBe("short replacement");
      await store.undoLastCherryPick({ txId: op.txId });
      expect(fs.readFileSync(path.join(src, "z.bin")).equals(original)).toBe(true);
      expect(store.checkHealth().healthy).toBe(true);
    } finally { store.close(); }
  }, 30000);
});

describe("v0.4.7 cross-process maintenance and stable manifests", () => {
  const fixture = async () => {
    const root = mkTemp("ft-047-");
    const home = path.join(root, "home"), src = path.join(root, "src");
    fs.mkdirSync(src);
    const file = path.join(src, "weights.bin");
    const bytes = Buffer.alloc(6 * 1024 ** 2, 65);
    for (let i = 0; i < bytes.length; i += 64) bytes.writeUInt32LE(i % 160000, i);
    fs.writeFileSync(file, bytes);
    fs.writeFileSync(path.join(src, "note.txt"), "original");
    const store = new BranchIndexStore(home);
    const save = (seq: number) => store.captureTurnSnapshot({ sessionId: "p", seq, turn: seq, cwd: src });
    const snap = await save(1);
    const entry = store.getLargeTurnSnapshots("p", 1)[0];
    const dest = path.join(root, "branch");
    const fork = async () => {
      const opts = { sourceCwd: src, parentSessionId: "p", sourceNodeId: snap.nodeId,
        sourceTurnSeq: 1, branchName: "repair", targetDir: dest };
      const copy = await store.materializeBranchFiles(opts);
      store.recordFork({ ...opts, ...copy, targetCwd: dest, childSessionId: "c", parentSeq: 1,
        baseNodeId: copy.childProject.nodeId, baseSha: copy.childProject.sha, snapshotMode: "historical-snapshot" });
    };
    return { store, cas: store.largeCas, home, src, file, bytes, save, entry, dest, fork };
  };

  it("blocks a child process starting a freeze after GC has collected references, then allows retry", async () => {
    const { store, cas, home, dest, fork } = await fixture();
    try {
      await fork();
      const changed = Buffer.alloc(6 * 1024 ** 2, 37);
      const file = path.join(dest, "weights.bin");
      fs.writeFileSync(file, changed);
      const run = () => spawnSync(process.execPath, ["--no-warnings", "--input-type=module", "-e", `
        import { BranchIndexStore } from "./packages/dsh-plugin/lib/store.js";
        const store = new BranchIndexStore(process.argv[1]);
        try { await store.freezeBranch("c"); console.log("frozen"); }
        catch (err) { if (err.code !== "ERR_POOL_BUSY") throw err; console.log(err.code); }
        finally { store.close(); }
      `, home], { encoding: "utf8", windowsHide: true, timeout: 15000 });
      const gc = cas.gc.bind(cas);
      let result: ReturnType<typeof run> | undefined;
      vi.spyOn(cas, "gc").mockImplementationOnce((...args) => {
        result = run();
        return gc(...args);
      });
      store.compactPool();
      expect(result?.status).toBe(0);
      expect(result?.stdout.trim()).toBe("ERR_POOL_BUSY");
      expect(fs.readFileSync(file).equals(changed)).toBe(true);
      expect(run().stdout.trim()).toBe("frozen");
      store.compactPool();
      await store.thawBranch("c");
      expect(fs.readFileSync(file).equals(changed)).toBe(true);
      expect(store.checkHealth().healthy).toBe(true);
    } finally { store.close(); }
  }, 40000);

  it("excludes new writes throughout compaction and releases locks on exceptions and process exit", () => {
    const home = mkTemp("ft-047-lock-");
    const a = new BranchIndexStore(home), b = new BranchIndexStore(home);
    try {
      const write = b.largeCas.beginWriteLease("held");
      try {
        // The OS lock still protects data if a heartbeat marker disappears.
        fs.unlinkSync(write.leaseFile);
        const child = spawnSync(process.execPath, ["--no-warnings", "--input-type=module", "-e", `
          import { LargeCasPool } from "./packages/dsh-plugin/lib/large-cas.js";
          console.log(new LargeCasPool(process.argv[1]).gc(new Set()).skipped);
        `, home], { encoding: "utf8", windowsHide: true, timeout: 5000 });
        expect(child.stdout.trim()).toBe("true");
      } finally { write.release(); }
      vi.spyOn(a, "collectReferencedLargeManifests").mockImplementationOnce(() => {
        expect(() => b.largeCas.beginWriteLease()).toThrow("ERR_POOL_BUSY");
        expect(b.largeCas.gc(new Set()).skipped).toBe(true);
        throw Error("injected collection error");
      });
      expect(() => a.compactPool()).toThrow("injected collection error");
      const child = spawnSync(process.execPath, ["--no-warnings", "--input-type=module", "-e", `
        import { LargeCasPool } from "./packages/dsh-plugin/lib/large-cas.js";
        new LargeCasPool(process.argv[1]).withMaintenance(() => process.exit(23));
      `, home], { windowsHide: true, timeout: 5000 });
      expect(child.status).toBe(23);
      b.largeCas.beginWriteLease().release();
      expect(a.compactPool().largeGc.skipped).not.toBe(true);
    } finally { b.close(); a.close(); }
  });

  it("keeps the manifest address stable across recompression, corruption and recapture", async () => {
    const { store, cas, file, bytes, save, entry, dest, fork } = await fixture();
    try {
      const manifest = cas.manifestPath(entry.manifestHash);
      const original = fs.readFileSync(manifest);
      expect(cas.readManifest(entry.manifestHash).chunks[0]).not.toHaveProperty("storedLen");
      const compact = store.compactPool();
      if (cas.stats().zstdEnabled) expect(compact.largeGc.recompressedChunks).toBeGreaterThan(0);
      fs.writeFileSync(manifest, "{");
      await save(2);
      expect(store.getLargeTurnSnapshots("p", 2)[0].manifestHash).toBe(entry.manifestHash);
      expect(fs.readFileSync(manifest).equals(original)).toBe(true);
      fs.unlinkSync(file);
      await fork();
      expect(fs.readFileSync(path.join(dest, "weights.bin")).equals(bytes)).toBe(true);
      expect(store.checkHealth().healthy).toBe(true);
    } finally { store.close(); }
  }, 30000);

  it("repairs legacy references only with verified, identical file contents", async () => {
    const { store, cas, file, bytes, save, entry, dest, fork } = await fixture();
    try {
      const m = cas.readManifest(entry.manifestHash);
      for (const c of m.chunks) c.storedLen = fs.statSync(cas.chunkPath(c.id)).size;
      const legacy = JSON.stringify(m);
      const hash = createHash("sha256").update(legacy).digest("hex");
      fs.writeFileSync(cas.manifestPath(hash), legacy);
      for (const table of ["large_stat_cache", "large_turn_snapshots"]) {
        store.db.prepare("UPDATE " + table + " SET manifest_hash = ?").run(hash);
      }
      store.compactPool();
      expect(store.checkHealth().healthy).toBe(true);
      fs.writeFileSync(cas.manifestPath(hash), "{");
      fs.writeFileSync(file, Buffer.alloc(bytes.length, 13));
      await save(2);
      expect(store.getLargeTurnSnapshots("p", 1)[0].manifestHash).toBe(hash);
      expect(store.compactPool().largeGc.skipped).toBe(true);
      fs.writeFileSync(file, bytes);
      await save(3);
      expect(store.getLargeTurnSnapshots("p", 1)[0].manifestHash).toBe(entry.manifestHash);
      expect(store.compactPool().largeGc.skipped).not.toBe(true);
      fs.unlinkSync(file);
      await fork();
      expect(fs.readFileSync(path.join(dest, "weights.bin")).equals(bytes)).toBe(true);
      expect(store.checkHealth().healthy).toBe(true);
    } finally { store.close(); }
  }, 40000);

  it("reports and evicts cache-only damage while retaining unreadable durable references", async () => {
    const { store, cas, dest, fork, entry } = await fixture();
    try {
      await fork();
      const changed = Buffer.alloc(6 * 1024 ** 2, 17);
      const file = path.join(dest, "weights.bin");
      fs.writeFileSync(file, changed);
      await store.inspectCherryPick("c");
      const hash = store.db.prepare("SELECT manifest_hash FROM large_stat_cache WHERE manifest_hash <> ?")
        .get(entry.manifestHash).manifest_hash;
      fs.unlinkSync(cas.manifestPath(hash));
      expect(store.checkHealth().staleCacheEntries).toEqual(["weights.bin"]);
      expect(store.compactPool().largeGc.skipped).not.toBe(true);
      expect(store.checkHealth().staleCacheEntries).toEqual([]);
      expect(fs.readFileSync(file).equals(changed)).toBe(true);
      await store.inspectCherryPick("c");
      expect(cas.hasCompleteManifest(hash)).toBe(true);
      store.db.prepare("UPDATE large_stat_cache SET size = size + 1 WHERE manifest_hash = ?").run(hash);
      expect(store.checkHealth().staleCacheEntries).toEqual(["weights.bin"]);
      expect(store.compactPool().largeGc.skipped).not.toBe(true);
      expect(store.checkHealth().staleCacheEntries).toEqual([]);
      fs.unlinkSync(cas.manifestPath(entry.manifestHash));
      expect(store.checkHealth().healthy).toBe(false);
      expect(store.compactPool().largeGc.reason).toBe("unreadable-manifest");
    } finally { store.close(); }
  }, 30000);
});

describe("DSH desktop branch titles and historical snapshot health", () => {
  it("unwraps the DSH AgentHandle and renames the actual live session", async () => {
    const root = mkTemp("ft-handle-");
    const project = path.join(root, "project");
    const target = path.join(root, "branch");
    fs.mkdirSync(project);
    fs.writeFileSync(path.join(project, "app.txt"), "v1");
    const host = createMockHost("main", project);
    const create = host.ctx.agents.createFromData;
    host.ctx.agents.createFromData = async (...args: any[]) => ({
      agent: await create(...args),
      dispose: vi.fn(),
    });
    const rename = vi.fn(async (session: any, title: string) => {
      await new Promise(resolve => setTimeout(resolve, 5));
      host.renamedTitles.push({ sessionId: session.id, title });
    });
    host.ctx.sessionTitle.rename = rename;
    applyDshPlugin(host.ctx, { home: path.join(root, "home"), autoSnapshotOnTurnEnd: false });
    try {
      host.sessionObj.append("turn/start", { turn: 1 });
      host.sessionObj.append("assistant/message", { id: "a1", content: "OK" });
      host.sessionObj.append("turn/end", { turn: 1 });
      const title = "[分支:turn-1] 分支回溯实测";
      const res = await host.callRoute("POST", "/dsh-forktrace/fork", {
        sessionId: "main", messageId: "a1", branchName: "turn-1", copyFiles: true, targetDir: target, title,
      });
      expect(res.status).toBe(200);
      expect(res.body.titleApplied).toBe(true);
      expect(rename).toHaveBeenCalledWith(host.createdAgents[0].session, title);
      expect(host.renamedTitles).toEqual([{ sessionId: res.body.childSessionId, title }]);
      expect(host.wdMoves).toEqual([{ sessionId: res.body.childSessionId, cwd: fs.realpathSync(target) }]);
      expect(host.createdAgents[0].session.appended).toHaveLength(0);
    } finally { host.dispose(); }
  });

  it("falls back to a user title event after asynchronous rename failure", async () => {
    const root = mkTemp("ft-title-event-");
    const host = createMockHost("main", root);
    host.ctx.sessionTitle.rename = async () => { throw Error("title service offline"); };
    applyDshPlugin(host.ctx, { home: path.join(root, "home"), autoSnapshotOnTurnEnd: false });
    try {
      host.sessionObj.append("turn/start", { turn: 1 });
      host.sessionObj.append("assistant/message", { id: "a1", content: "OK" });
      host.sessionObj.append("turn/end", { turn: 1 });
      const res = await host.callRoute("POST", "/dsh-forktrace/fork", {
        sessionId: "main", messageId: "a1", branchName: "alt", copyFiles: false,
      });
      expect(res.status).toBe(200);
      expect(res.body.titleApplied).toBe(true);
      expect(host.createdAgents[0].session.appended).toEqual([{
        type: "session/title",
        data: { title: "[分支:alt] 重构登录流程", source: { kind: "user" }, messageSeqs: [] },
      }]);
    } finally { host.dispose(); }
  });

  it.each(["legacy", "current"])("checks %s ledgers after workspace removal without hiding damaged snapshots", async mode => {
    const root = mkTemp("ft-detached-turn-");
    const home = path.join(root, "home");
    const project = path.join(root, "source");
    fs.mkdirSync(project);
    const cwd = fs.realpathSync(project);
    const content = "unique-test-contents";
    fs.writeFileSync(path.join(project, "data.txt"), content);
    const store = new BranchIndexStore(home);
    try {
      const key = process.platform === "win32" ? cwd.toLowerCase() : cwd;
      const digest = createHash("sha256").update(key).digest("hex");
      if (mode === "legacy") fs.mkdirSync(path.join(home, "workspaces", digest), { recursive: true });
      const { ft } = await store.openForkTrace(cwd, mode === "legacy" ? home : undefined);
      const repo = path.join(ft.storage, "shadow.git");
      try {
        const node = ft.init();
        store.db.prepare(`INSERT INTO turn_snapshots
          (session_id,seq,turn,cwd,project_id,node_id,sha,label,created_at)
          VALUES ('parent',1,1,?,?,?,?,?,?)`)
          .run(cwd, ft.identity().project_id, node.id, node.sha, "initial", Date.now());
      } finally { ft.close(); }
      fs.renameSync(project, path.join(root, "moved"));
      expect(store.checkHealth()).toMatchObject({ healthy: true, checkedCommits: 1 });
      expect(fs.existsSync(project)).toBe(false);
      fs.mkdirSync(project);
      expect(store.checkHealth().healthy).toBe(true);
      const blob = createHash("sha1").update("blob " + content.length + "\0" + content).digest("hex");
      const file = path.join(repo, "objects", blob.slice(0, 2), blob.slice(2));
      fs.renameSync(file, file + ".missing");
      expect(store.checkHealth()).toMatchObject({ healthy: false, issues: [{ kind: "git-snapshot" }] });
      fs.renameSync(file + ".missing", file);
      store.db.prepare("UPDATE turn_snapshots SET project_id='wrong-project'").run();
      expect(store.checkHealth().healthy).toBe(false);
    } finally { store.close(); }
  });

  it.each(["legacy", "current"])("exports historical turn snapshots after %s workspace deletion and recreation", async mode => {
    const root = mkTemp("ft-recreated-export-");
    const home = path.join(root, "home");
    const project = path.join(root, "source");
    fs.mkdirSync(project, { recursive: true });
    const cwd = fs.realpathSync(project);
    fs.writeFileSync(path.join(project, "app.txt"), "VERSION=1");
    const largeV1 = Buffer.alloc(16_384, 0x31);
    fs.writeFileSync(path.join(project, "weights.bin"), largeV1);

    const store = new BranchIndexStore(home, {
      largeMinBytes: 8192,
      minChunk: 2048,
      avgChunk: 4096,
      maxChunk: 8192,
    });
    try {
      let nodeId: string;
      if (mode === "legacy") {
        const key = process.platform === "win32" ? cwd.toLowerCase() : cwd;
        const digest = createHash("sha256").update(key).digest("hex");
        fs.mkdirSync(path.join(home, "workspaces", digest), { recursive: true });
        const { ft } = await store.openForkTrace(cwd, home);
        try {
          const node = ft.init();
          nodeId = node.id;
          store.db
            .prepare(
              `INSERT INTO turn_snapshots
                (session_id,seq,turn,message_id,cwd,project_id,node_id,sha,label,created_at)
               VALUES ('parent',20,1,'m1',?,?,?,?,?,?)`,
            )
            .run(cwd, ft.identity().project_id, node.id, node.sha, "turn-1", Date.now());
        } finally {
          ft.close();
        }
      } else {
        const snap = await store.captureTurnSnapshot({
          sessionId: "parent",
          seq: 20,
          turn: 1,
          messageId: "m1",
          cwd,
        });
        nodeId = snap.nodeId;
      }

      // Delete original folder and recreate at the exact same path with new NTFS identity & new content
      fs.rmSync(project, { recursive: true, force: true });
      fs.mkdirSync(project, { recursive: true });
      fs.writeFileSync(path.join(project, "app.txt"), "VERSION=2-RECREATED");
      fs.writeFileSync(path.join(project, "bad.txt"), "UNWANTED");

      expect(store.checkHealth().healthy).toBe(true);

      const branchDir = path.join(root, "branch-t1");
      const out = await store.materializeBranchFiles({
        sourceCwd: project,
        sourceNodeId: nodeId,
        sourceTurnSeq: 20,
        targetDir: branchDir,
        branchName: "turn-1",
        parentSessionId: "parent",
        parentTurn: 1,
      });
      expect(fs.readFileSync(path.join(out.targetDir, "app.txt"), "utf8")).toBe("VERSION=1");
      expect(fs.existsSync(path.join(out.targetDir, "bad.txt"))).toBe(false);
      expect(fs.readFileSync(path.join(out.targetDir, "weights.bin")).equals(largeV1)).toBe(true);

      // Tampering project_id must still reject export even after workspace recreation
      store.db.prepare("UPDATE turn_snapshots SET project_id = 'tampered-project' WHERE session_id = 'parent'").run();
      await expect(
        store.materializeBranchFiles({
          sourceCwd: project,
          sourceNodeId: nodeId,
          sourceTurnSeq: 20,
          targetDir: path.join(root, "branch-tampered"),
          branchName: "tampered",
          parentSessionId: "parent",
          parentTurn: 1,
        }),
      ).rejects.toThrow(/ERR_SNAPSHOT_UNCERTAIN/);
    } finally {
      store.close();
    }
  });

  it("rebuilds legacy workspaces/<digest> branches with null child_snap_home/base_sha and cleans read-only pack backups", async () => {
    const root = mkTemp("ft-legacy-rebuild-");
    const home = path.join(root, "home");
    const branchCwd = path.join(root, "ft-dsh-test-forks", "turn-2");
    fs.mkdirSync(branchCwd, { recursive: true });
    const realBranchCwd = fs.realpathSync(branchCwd);
    fs.writeFileSync(path.join(realBranchCwd, "note.txt"), "legacy-turn-2-ok");

    const store = new BranchIndexStore(home);
    try {
      const key = process.platform === "win32" ? realBranchCwd.toLowerCase() : realBranchCwd;
      const digest = createHash("sha256").update(key).digest("hex");
      fs.mkdirSync(path.join(home, "workspaces", digest), { recursive: true });
      const { ft } = await store.openForkTrace(realBranchCwd, home);
      let node: any;
      let projectId: string;
      try {
        node = ft.init();
        projectId = ft.identity().project_id;
      } finally {
        ft.close();
      }

      const now = Date.now();
      store.db
        .prepare(
          `INSERT INTO turn_snapshots
            (session_id,seq,turn,cwd,project_id,node_id,sha,label,created_at)
           VALUES ('child-legacy',64,2,?,?,?,?,?,?)`,
        )
        .run(realBranchCwd, projectId, node.id, node.sha, "turn-2", now);
      store.db
        .prepare(
          `INSERT INTO branch_forks
            (child_session_id,parent_session_id,parent_seq,parent_turn,branch_name,source_cwd,target_cwd,snapshot_mode,source_node_id,created_at,status)
           VALUES ('child-legacy','parent-legacy',20,1,'turn-2',?,?, 'historical-snapshot','n0',?,'active')`,
        )
        .run(path.join(root, "ft-dsh-test"), realBranchCwd, now - 1000);

      // Remove legacy branch directory from disk
      fs.rmSync(realBranchCwd, { recursive: true, force: true });

      const report = store.getStorageReport();
      const broken = report.branches.find((b: any) => b.child_session_id === "child-legacy");
      expect(broken?.can_rebuild).toBe(true);

      const prunePreview = store.pruneBrokenForks({ dryRun: true });
      expect(prunePreview.candidates).toEqual([
        expect.objectContaining({
          childSessionId: "child-legacy",
          canRebuildFromSnapshot: true,
        }),
      ]);

      // Rebuild BEFORE compaction directly from legacy workspaces/<digest>/shadow.git
      const rebuiltDir = path.join(root, "rebuilt-before-compact");
      const rebuilt = await store.rebuildBranchFromSnapshot("child-legacy", { targetDir: rebuiltDir });
      expect(rebuilt.ok).toBe(true);
      expect(fs.readFileSync(path.join(rebuilt.targetCwd, "note.txt"), "utf8")).toBe("legacy-turn-2-ok");

      // Create a stale read-only .ft-pack-bak-* directory (simulating Windows Git 0o444 pack files)
      const staleBak = path.join(home, ".ft-pack-bak-readonly-test");
      fs.mkdirSync(staleBak, { recursive: true });
      const roFile = path.join(staleBak, "pack-test.pack");
      fs.writeFileSync(roFile, "readonly-pack");
      fs.chmodSync(roFile, 0o444);

      const compacted = store.compactPool();
      expect(compacted.ok).toBe(true);
      expect(fs.existsSync(staleBak)).toBe(false);
      expect(store.cas.verifyCommitTree(node.sha, null, { readOnly: true }).ok).toBe(true);
      expect(store.checkHealth().healthy).toBe(true);
    } finally {
      store.close();
    }
  });
});

describe("async maintenance, cold-chunk skip index, one-click repair, and branch disambiguation", () => {
  it("runs async health checks without sync chunk reads and skips already-cold chunks in O(1)", async () => {
    const root = mkTemp("ft-cold-skip-");
    const project = path.join(root, "project");
    const home = path.join(root, "home");
    fs.mkdirSync(project, { recursive: true });
    fs.writeFileSync(path.join(project, "app.txt"), "hello-v1");
    // Highly compressible payload so zstd level 6 shrinks chunks strictly > 32 bytes vs level 1
    const compressible = Buffer.alloc(64 * 1024);
    for (let i = 0; i < compressible.length; i += 1) {
      compressible[i] = (i * 7 + ((i >> 7) & 15)) & 0x3f;
    }
    fs.writeFileSync(path.join(project, "model.bin"), compressible);

    const host = createMockHost("main", project);
    applyDshPlugin(host.ctx, {
      home,
      autoSnapshotOnTurnEnd: true,
      largeMinBytes: 8192,
      minChunk: 4096,
      avgChunk: 8192,
      maxChunk: 16384,
    });

    try {
      host.sessionObj.append("turn/start", { turn: 1 });
      host.sessionObj.append("assistant/message", { id: "a1", content: "ok" });
      host.sessionObj.append("turn/end", { turn: 1 });

      // Wait for turn/end background snapshot
      await new Promise((r) => setTimeout(r, 250));

      // 1st async compaction recompresses chunks to cold level 6
      const c1 = await host.callRoute("POST", "/dsh-forktrace/compact");
      expect(c1.status).toBe(200);
      expect(c1.body.largeGc.skippedColdChunks).toBe(0);

      // 2nd async compaction skips all already-cold chunks without reading any .bin chunk file!
      const origReadFile = fs.promises.readFile;
      let chunkReadsOnSecondCompact = 0;
      const readFileSpy = vi.spyOn(fs.promises, "readFile").mockImplementation(async (p: any, ...rest: any[]) => {
        if (typeof p === "string" && p.endsWith(".bin")) chunkReadsOnSecondCompact += 1;
        return origReadFile(p, ...rest);
      });
      try {
        const c2 = await host.callRoute("POST", "/dsh-forktrace/compact");
        expect(c2.status).toBe(200);
        expect(c2.body.largeGc.recompressedChunks).toBe(0);
        expect(c2.body.largeGc.skippedColdChunks).toBeGreaterThan(0);
        expect(chunkReadsOnSecondCompact).toBe(0);
      } finally {
        readFileSpy.mockRestore();
      }

      // Async health check route performs ZERO synchronous fs.readFileSync calls on .bin chunks
      const origReadFileSync = fs.readFileSync;
      let syncBinReads = 0;
      const syncSpy = vi.spyOn(fs, "readFileSync").mockImplementation((p: any, ...rest: any[]) => {
        if (typeof p === "string" && p.endsWith(".bin")) syncBinReads += 1;
        return origReadFileSync(p, ...(rest as any));
      });
      try {
        const h1 = await host.callRoute("GET", "/dsh-forktrace/health");
        expect(h1.status).toBe(200);
        expect(h1.body.healthy).toBe(true);
        expect(h1.body.checkedManifests).toBe(1);
        expect(syncBinReads).toBe(0);
      } finally {
        syncSpy.mockRestore();
      }
    } finally {
      host.dispose();
    }
  });

  it("supports one-click restore_originals on needs_repair transactions and blocks conflicting edits", async () => {
    const root = mkTemp("ft-oneclick-repair-");
    const project = path.join(root, "project");
    const home = path.join(root, "home");
    fs.mkdirSync(project, { recursive: true });
    fs.writeFileSync(path.join(project, "a.txt"), "orig-a");
    fs.writeFileSync(path.join(project, "b.txt"), "orig-b");

    const host = createMockHost("main", project);
    applyDshPlugin(host.ctx, { home, autoSnapshotOnTurnEnd: false });
    const store = new BranchIndexStore(home);
    try {
      const tx1 = "cp-repair-1";
      const bakA = path.join(project, `.ft-orig-${tx1}-0`);
      const pickA = path.join(project, `.ft-pick-${tx1}-0`);
      const pickB = path.join(project, `.ft-pick-${tx1}-1`);

      // Simulate interrupted swap: a.txt moved to .ft-orig-* (with external edit!) and dest missing; b.txt intact with leftover .ft-pick-*
      fs.unlinkSync(path.join(project, "a.txt"));
      fs.writeFileSync(bakA, "external-user-edit-a");
      fs.writeFileSync(pickA, "branch-a");
      fs.writeFileSync(pickB, "branch-b");

      store.db
        .prepare(
          `INSERT INTO cherry_pick_ops
            (tx_id, child_session_id, branch_name, source_cwd, status, items_json, created_dirs_json, created_at)
           VALUES (?, 'c1', 'fix-1', ?, 'needs_repair', ?, '[]', ?)`,
        )
        .run(
          tx1,
          fs.realpathSync(project),
          JSON.stringify([
            { path: "a.txt", destPath: path.join(project, "a.txt"), backupTmpPath: bakA, stageTmpPath: pickA },
            { path: "b.txt", destPath: path.join(project, "b.txt"), backupTmpPath: null, stageTmpPath: pickB },
          ]),
          Date.now(),
        );

      // Default acknowledge still refuses while artifacts exist
      const blocked = await host.callRoute("POST", "/dsh-forktrace/cherry-pick/resolve", { txId: tx1 });
      expect(blocked.status).toBe(400);
      expect(blocked.body.error).toContain("ERR_ARTIFACTS_REMAIN");

      // One-click restore_originals restores external edit back to a.txt and cleans both .ft-pick-* stage files
      const repaired = await host.callRoute("POST", "/dsh-forktrace/cherry-pick/resolve", {
        txId: tx1,
        action: "restore_originals",
      });
      expect(repaired.status).toBe(200);
      expect(repaired.body.restoredPaths).toEqual(["a.txt"]);
      expect(fs.readFileSync(path.join(project, "a.txt"), "utf8")).toBe("external-user-edit-a");
      expect(fs.readFileSync(path.join(project, "b.txt"), "utf8")).toBe("orig-b");
      expect(fs.existsSync(bakA)).toBe(false);
      expect(fs.existsSync(pickA)).toBe(false);
      expect(fs.existsSync(pickB)).toBe(false);

      // If BOTH dest and .ft-orig-* exist with different bytes, restore_originals MUST refuse without overwriting either!
      const tx2 = "cp-repair-conflict";
      const bakConflict = path.join(project, `.ft-orig-${tx2}-0`);
      fs.writeFileSync(bakConflict, "version-in-backup");
      fs.writeFileSync(path.join(project, "a.txt"), "different-version-at-dest");
      store.db
        .prepare(
          `INSERT INTO cherry_pick_ops
            (tx_id, child_session_id, branch_name, source_cwd, status, items_json, created_dirs_json, created_at)
           VALUES (?, 'c1', 'fix-1', ?, 'needs_repair', ?, '[]', ?)`,
        )
        .run(
          tx2,
          fs.realpathSync(project),
          JSON.stringify([
            { path: "a.txt", destPath: path.join(project, "a.txt"), backupTmpPath: bakConflict, stageTmpPath: null },
          ]),
          Date.now(),
        );

      const conflictRes = await host.callRoute("POST", "/dsh-forktrace/cherry-pick/resolve", {
        txId: tx2,
        action: "restore_originals",
      });
      expect(conflictRes.status).toBe(400);
      expect(conflictRes.body.error).toContain("ERR_REPAIR_CONFLICT");
      expect(fs.readFileSync(path.join(project, "a.txt"), "utf8")).toBe("different-version-at-dest");
      expect(fs.readFileSync(bakConflict, "utf8")).toBe("version-in-backup");
    } finally {
      store.close();
      host.dispose();
    }
  });

  it("auto-deduplicates suggestedBranchName across multiple forks of the same turn", async () => {
    const root = mkTemp("ft-dedup-name-");
    const project = path.join(root, "project");
    const home = path.join(root, "home");
    fs.mkdirSync(project, { recursive: true });
    fs.writeFileSync(path.join(project, "index.txt"), "v1");

    const host = createMockHost("main", project);
    applyDshPlugin(host.ctx, { home, autoSnapshotOnTurnEnd: true });
    try {
      host.sessionObj.append("turn/start", { turn: 1 });
      host.sessionObj.append("assistant/message", { id: "a1", content: "done" });
      host.sessionObj.append("turn/end", { turn: 1 });
      await new Promise((r) => setTimeout(r, 200));

      const i1 = await host.callRoute("GET", "/dsh-forktrace/inspect?sessionId=main&messageId=a1");
      expect(i1.status).toBe(200);
      expect(i1.body.suggestedBranchName).toBe("turn-1");

      const f1 = await host.callRoute("POST", "/dsh-forktrace/fork", {
        sessionId: "main",
        messageId: "a1",
        branchName: i1.body.suggestedBranchName,
        copyFiles: true,
        targetDir: i1.body.suggestedTargetDir,
      });
      expect(f1.status).toBe(200);

      const i2 = await host.callRoute("GET", "/dsh-forktrace/inspect?sessionId=main&messageId=a1");
      expect(i2.status).toBe(200);
      expect(i2.body.suggestedBranchName).toBe("turn-1-2");
      expect(path.basename(i2.body.suggestedTargetDir)).toBe("turn-1-2");
    } finally {
      host.dispose();
    }
  });
});
