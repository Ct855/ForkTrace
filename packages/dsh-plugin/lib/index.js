import fs from "node:fs";
import { BranchIndexStore, defaultForkTraceHome, isEligibleProjectDir } from "./store.js";
import {
  executeForkBranch,
  inspectForkPoint,
  lastAssistantMessageInTurn,
  resolveSessionCwd,
} from "./fork-service.js";

export const name = "forktrace-dsh-plugin";
export const inject = [];

function isLocalHostname(rawHost) {
  const host = String(rawHost || "").trim().toLowerCase();
  if (!host) return false;
  const clean = host.startsWith("[")
    ? host.slice(1, host.indexOf("]"))
    : host.split(":")[0];
  return clean === "127.0.0.1" || clean === "localhost" || clean === "::1";
}

function allowLocalRequest(request, response) {
  if (!isLocalHostname(request.headers?.host)) {
    sendJson(response, 403, { ok: false, error: "仅允许本机请求" });
    return false;
  }
  const origin = request.headers?.origin;
  if (origin) {
    if (origin === "null") {
      sendJson(response, 403, { ok: false, error: "拒绝空 Origin" });
      return false;
    }
    try {
      const u = new URL(origin);
      const isDshApp = u.protocol === "dsh-app:";
      if (!isDshApp && !isLocalHostname(u.hostname)) {
        sendJson(response, 403, { ok: false, error: "拒绝非本机 Origin" });
        return false;
      }
    } catch {
      sendJson(response, 403, { ok: false, error: "非法 Origin" });
      return false;
    }
  }
  return true;
}

function sendJson(response, status, payload) {
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  response.end(body);
}

async function readJsonBody(request, maxBytes = 256 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of request) {
    total += chunk.length;
    if (total > maxBytes) throw new Error("请求体过大");
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

export function apply(ctx, config = {}) {
  const enabled = config?.enabled !== false;
  if (!enabled) return;

  const autoSnapshot = config?.autoSnapshotOnTurnEnd !== false;
  const store = new BranchIndexStore(config?.home || defaultForkTraceHome(), {
    ...(Number.isFinite(config?.largeMinBytes) ? { largeMinBytes: config.largeMinBytes } : {}),
    ...(Number.isFinite(config?.largeMaxBytes) ? { largeMaxBytes: config.largeMaxBytes } : {}),
    ...(Number.isFinite(config?.minChunk) ? { minChunk: config.minChunk } : {}),
    ...(Number.isFinite(config?.avgChunk) ? { avgChunk: config.avgChunk } : {}),
    ...(Number.isFinite(config?.maxChunk) ? { maxChunk: config.maxChunk } : {}),
    ...(Number.isFinite(config?.racyWindowMs) ? { racyWindowMs: config.racyWindowMs } : {}),
  });
  ctx.effect(() => () => store.close(), "forktrace: close index store");

  // Serialize snapshots per workspace directory so rapid turn endings never collide
  const snapshotQueues = new Map();
  const activeSnapshotMeta = new Map();
  let snapshotEventsSeen = 0;
  let lastSnapshot = null;
  let lastSnapshotError = null;
  const generations = new Map();
  const queueKeyFor = (cwd) => {
    let key = String(cwd || "").trim();
    try { key = fs.realpathSync.native(key); } catch { /* invalid directories are checked separately */ }
    return process.platform === "win32" ? key.toLowerCase() : key;
  };
  const enqueueSnapshot = (cwd, task, meta = {}) => {
    const key = queueKeyFor(cwd);
    const prev = snapshotQueues.get(key);
    const generation = generations.get(key);
    const start = () => task(() => generations.get(key) === generation);
    activeSnapshotMeta.set(key, {
      cwd,
      sessionId: meta.sessionId || null,
      turn: meta.turn ?? null,
      startedAt: Date.now(),
    });
    const next = (prev ? prev.then(start, start) : start()).finally(() => {
      if (snapshotQueues.get(key) === next) {
        snapshotQueues.delete(key);
        activeSnapshotMeta.delete(key);
      }
    });
    snapshotQueues.set(key, next);
    return next;
  };
  const waitForWorkspaceSnapshot = async (cwd, timeoutMs = 15000) => {
    const key = queueKeyFor(cwd);
    const deadline = Date.now() + timeoutMs;
    while (snapshotQueues.has(key)) {
      let timer;
      try {
        await Promise.race([
          snapshotQueues.get(key),
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error("ERR_SNAPSHOT_PENDING 快照尚未完成，请稍后重新打开分支窗口")), Math.max(0, deadline - Date.now()));
          }),
        ]);
      } finally { clearTimeout(timer); }
    }
  };
  const waitForAllSnapshots = async (timeoutMs = 30000) => {
    const deadline = Date.now() + timeoutMs;
    while (snapshotQueues.size > 0) {
      const pending = [...snapshotQueues.values()];
      let timer;
      try {
        await Promise.race([
          Promise.allSettled(pending),
          new Promise((_, reject) => {
            timer = setTimeout(
              () => reject(new Error("ERR_POOL_BUSY 快照正在写入中，请等待完成后再执行 Delta 压缩")),
              Math.max(0, deadline - Date.now()),
            );
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    }
  };

  if (autoSnapshot) {
    ctx.on("session/event", (session, event) => {
      if (!session || !["turn/start", "turn/end"].includes(event?.type)) return;
      const sessionId = session.id || session.header?.id;
      if (!sessionId) return;
      const events = typeof session.snapshotEvents === "function"
        ? session.snapshotEvents()
        : [];
      const cwd = resolveSessionCwd(ctx, session, events);
      if (!isEligibleProjectDir(cwd)) return;
      const key = queueKeyFor(cwd);
      generations.set(key, Symbol());
      if (event.type === "turn/start") return;
      snapshotEventsSeen += 1;

      const turn = Number.isFinite(Number(event.data?.turn))
        ? Number(event.data.turn)
        : null;
      const seq = Number(event.seq);
      const lastMsg = lastAssistantMessageInTurn(events, seq);
      const label = `DSH 第 ${turn ?? seq} 轮${lastMsg?.snippet ? " · " + lastMsg.snippet.slice(0, 28) : ""}`;

      enqueueSnapshot(
        cwd,
        async (turnIsCurrent) => {
          try {
            const snap = await store.captureTurnSnapshot({
              turnIsCurrent,
              sessionId,
              seq,
              turn,
              messageId: lastMsg?.messageId ?? null,
              cwd,
              label,
            });
            if (snap) {
              lastSnapshot = snap;
              lastSnapshotError = null;
            }
          } catch (err) {
            lastSnapshotError = err?.message || String(err);
            ctx.logger?.warn?.("[forktrace-dsh-plugin] auto snapshot skipped:", lastSnapshotError);
          }
        },
        { sessionId, turn },
      );
    });
  }

  // Register localhost HTTP routes on DSH webServer
  ctx.inject(["webServer"], (host) => {
    const disposers = [];
    const registerRoute = (spec, label) => {
      const dispose = host.webServer.register(
        {
          ...spec,
          handler: async (request, response) => {
            if (!allowLocalRequest(request, response)) return;
            return spec.handler(request, response);
          },
        },
        label,
      );
      if (typeof dispose === "function") disposers.push(dispose);
    };

    registerRoute(
      {
        kind: "exact",
        path: "/dsh-forktrace/status",
        handler: async (request, response) => {
          if (request.method !== "GET") {
            response.writeHead(405, { allow: "GET" });
            response.end();
            return;
          }
          sendJson(response, 200, {
            ok: true,
            plugin: name,
            version: "0.4.9",
            autoSnapshot,
            home: store.home,
            maxFileSizeBytes: store.largeCas.maxBytes,
            snapshotEventsSeen,
            pendingSnapshotsCount: snapshotQueues.size,
            activeSnapshots: [...activeSnapshotMeta.values()],
            recovery: store.lastRecoveryReport,
            lastSnapshot,
            lastSnapshotError,
          });
        },
      },
      "forktrace: status",
    );

    registerRoute(
      {
        kind: "exact",
        path: "/dsh-forktrace/inspect",
        handler: async (request, response) => {
          if (request.method !== "GET") {
            response.writeHead(405, { allow: "GET" });
            response.end();
            return;
          }
          try {
            const url = new URL(request.url, "http://127.0.0.1");
            const sessionId = String(url.searchParams.get("sessionId") || "").trim();
            const messageId = String(url.searchParams.get("messageId") || "").trim() || null;
            const seqRaw = url.searchParams.get("seq");
            const seq = seqRaw !== null && seqRaw !== "" ? Number(seqRaw) : null;
            const result = await inspectForkPoint(ctx, store, {
              sessionId,
              messageId,
              seq: Number.isSafeInteger(seq) ? seq : null,
              waitForSnapshot: waitForWorkspaceSnapshot,
            });
            sendJson(response, 200, result);
          } catch (err) {
            sendJson(response, 400, {
              ok: false,
              error: err?.message || String(err),
            });
          }
        },
      },
      "forktrace: inspect",
    );

    registerRoute(
      {
        kind: "exact",
        path: "/dsh-forktrace/snapshot",
        handler: async (request, response) => {
          if (request.method !== "POST") {
            response.writeHead(405, { allow: "POST" });
            response.end();
            return;
          }
          try {
            const body = await readJsonBody(request);
            const sessionId = String(body?.sessionId || "").trim();
            const messageId = body?.messageId ? String(body.messageId) : null;
            const inspect = await inspectForkPoint(ctx, store, {
              sessionId,
              messageId,
              seq: Number.isSafeInteger(body?.seq) ? body.seq : null,
              waitForSnapshot: waitForWorkspaceSnapshot,
            });
            if (!inspect.canCopyFiles) {
              sendJson(response, 400, {
                ok: false,
                error: "当前对话未绑定有效的本地项目目录",
              });
              return;
            }
            if (!inspect.isLatestTurn || (inspect.snapshot && inspect.snapshot.match !== "prior-snapshot")) {
              throw new Error("ERR_SNAPSHOT_PROTECTED 只能为尚无快照的最新轮次补拍当前目录");
            }
            const snap = await enqueueSnapshot(inspect.cwd, (turnIsCurrent) =>
              store.captureTurnSnapshot({
                turnIsCurrent,
                sessionId,
                seq: inspect.boundarySeq,
                turn: inspect.turn,
                messageId: inspect.messageId,
                cwd: inspect.cwd,
                label: body?.label || `手动快照 · 第 ${inspect.turn} 轮`,
              }),
            );
            sendJson(response, 200, { ok: true, snapshot: snap });
          } catch (err) {
            sendJson(response, 400, {
              ok: false,
              error: err?.message || String(err),
            });
          }
        },
      },
      "forktrace: snapshot",
    );

    registerRoute(
      {
        kind: "exact",
        path: "/dsh-forktrace/fork",
        handler: async (request, response) => {
          if (request.method !== "POST") {
            response.writeHead(405, { allow: "POST" });
            response.end();
            return;
          }
          try {
            const body = await readJsonBody(request);
            const result = await executeForkBranch(ctx, store, {
              sessionId: String(body?.sessionId || "").trim(),
              messageId: body?.messageId ? String(body.messageId) : null,
              boundarySeq: Number.isSafeInteger(body?.boundarySeq)
                ? body.boundarySeq
                : null,
              branchName: String(body?.branchName || ""),
              copyFiles: body?.copyFiles !== false,
              allowLive: !autoSnapshot || body?.allowLive === true,
              targetDir: String(body?.targetDir || ""),
              title: String(body?.title || ""),
              waitForSnapshot: waitForWorkspaceSnapshot,
            });
            sendJson(response, 200, result);
          } catch (err) {
            sendJson(response, 400, {
              ok: false,
              error: err?.message || String(err),
            });
          }
        },
      },
      "forktrace: fork",
    );

    registerRoute(
      {
        kind: "exact",
        path: "/dsh-forktrace/storage",
        handler: async (request, response) => {
          if (request.method !== "GET") {
            response.writeHead(405, { allow: "GET" });
            response.end();
            return;
          }
          try {
            const url = new URL(request.url, "http://127.0.0.1");
            const sessionId = String(url.searchParams.get("sessionId") || "").trim() || null;
            sendJson(response, 200, store.getStorageReport(sessionId));
          } catch (err) {
            sendJson(response, 400, { ok: false, error: err?.message || String(err) });
          }
        },
      },
      "forktrace: storage",
    );

    registerRoute(
      {
        kind: "exact",
        path: "/dsh-forktrace/compact",
        handler: async (request, response) => {
          if (request.method !== "POST") {
            response.writeHead(405, { allow: "POST" });
            response.end();
            return;
          }
          try {
            await waitForAllSnapshots();
            sendJson(response, 200, await store.compactPoolAsync());
          } catch (err) {
            sendJson(response, 400, { ok: false, error: err?.message || String(err) });
          }
        },
      },
      "forktrace: compact",
    );

    registerRoute(
      {
        kind: "exact",
        path: "/dsh-forktrace/freeze",
        handler: async (request, response) => {
          if (request.method !== "POST") {
            response.writeHead(405, { allow: "POST" });
            response.end();
            return;
          }
          try {
            const body = await readJsonBody(request);
            const childSessionId = String(body?.childSessionId || "").trim();
            sendJson(response, 200, await store.freezeBranch(childSessionId));
          } catch (err) {
            sendJson(response, 400, { ok: false, error: err?.message || String(err) });
          }
        },
      },
      "forktrace: freeze",
    );

    registerRoute(
      {
        kind: "exact",
        path: "/dsh-forktrace/thaw",
        handler: async (request, response) => {
          if (request.method !== "POST") {
            response.writeHead(405, { allow: "POST" });
            response.end();
            return;
          }
          try {
            const body = await readJsonBody(request);
            const childSessionId = String(body?.childSessionId || "").trim();
            sendJson(response, 200, await store.thawBranch(childSessionId));
          } catch (err) {
            sendJson(response, 400, { ok: false, error: err?.message || String(err) });
          }
        },
      },
      "forktrace: thaw",
    );

    registerRoute(
      {
        kind: "exact",
        path: "/dsh-forktrace/cherry-pick",
        handler: async (request, response) => {
          if (request.method === "GET") {
            try {
              const url = new URL(request.url, "http://127.0.0.1");
              const childSessionId = String(url.searchParams.get("childSessionId") || "").trim();
              sendJson(response, 200, await store.inspectCherryPick(childSessionId));
            } catch (err) {
              sendJson(response, 400, { ok: false, error: err?.message || String(err) });
            }
            return;
          }
          if (request.method === "POST") {
            try {
              const body = await readJsonBody(request);
              const childSessionId = String(body?.childSessionId || "").trim();
              const result = await store.applyCherryPick(childSessionId, {
                files: Array.isArray(body?.files) ? body.files : [],
                expectedSourceHashes: body?.expectedSourceHashes || {},
                overwriteConflicts: body?.overwriteConflicts === true,
              });
              sendJson(response, 200, result);
            } catch (err) {
              sendJson(response, 400, { ok: false, error: err?.message || String(err) });
            }
            return;
          }
          response.writeHead(405, { allow: "GET, POST" });
          response.end();
        },
      },
      "forktrace: cherry-pick",
    );

    registerRoute(
      {
        kind: "exact",
        path: "/dsh-forktrace/cherry-pick/undo",
        handler: async (request, response) => {
          if (request.method !== "POST") {
            response.writeHead(405, { allow: "POST" });
            response.end();
            return;
          }
          try {
            const body = await readJsonBody(request);
            const result = await store.undoLastCherryPick({
              sourceCwd: body?.sourceCwd ? String(body.sourceCwd).trim() : null,
              childSessionId: body?.childSessionId ? String(body.childSessionId).trim() : null,
              txId: body?.txId ? String(body.txId).trim() : null,
              force: body?.force === true,
            });
            sendJson(response, 200, result);
          } catch (err) {
            sendJson(response, 400, { ok: false, error: err?.message || String(err) });
          }
        },
      },
      "forktrace: cherry-pick undo",
    );

    registerRoute(
      {
        kind: "exact",
        path: "/dsh-forktrace/cherry-pick/resolve",
        handler: async (request, response) => {
          if (request.method !== "POST") {
            response.writeHead(405, { allow: "POST" });
            response.end();
            return;
          }
          try {
            const body = await readJsonBody(request);
            const txId = String(body?.txId || "").trim();
            const action = body?.action ? String(body.action).trim() : "acknowledge";
            sendJson(response, 200, store.resolveRepairTransaction(txId, { action }));
          } catch (err) {
            sendJson(response, 400, { ok: false, error: err?.message || String(err) });
          }
        },
      },
      "forktrace: resolve interrupted cherry-pick",
    );

    registerRoute(
      {
        kind: "exact",
        path: "/dsh-forktrace/branches/prune",
        handler: async (request, response) => {
          if (request.method !== "POST") {
            response.writeHead(405, { allow: "POST" });
            response.end();
            return;
          }
          try {
            const body = await readJsonBody(request);
            const result = store.pruneBrokenForks({
              sessionId: body?.sessionId ? String(body.sessionId).trim() : null,
              childSessionIds: Array.isArray(body?.childSessionIds) ? body.childSessionIds : null,
              dryRun: body?.dryRun === true,
            });
            sendJson(response, 200, result);
          } catch (err) {
            sendJson(response, 400, { ok: false, error: err?.message || String(err) });
          }
        },
      },
      "forktrace: prune broken branches",
    );

    registerRoute(
      {
        kind: "exact",
        path: "/dsh-forktrace/branches/rebuild",
        handler: async (request, response) => {
          if (request.method !== "POST") {
            response.writeHead(405, { allow: "POST" });
            response.end();
            return;
          }
          try {
            const body = await readJsonBody(request);
            const childSessionId = String(body?.childSessionId || "").trim();
            const targetDir = body?.targetDir ? String(body.targetDir).trim() : "";
            const result = await store.rebuildBranchFromSnapshot(childSessionId, { targetDir });
            sendJson(response, 200, result);
          } catch (err) {
            sendJson(response, 400, { ok: false, error: err?.message || String(err) });
          }
        },
      },
      "forktrace: rebuild branch from snapshot",
    );

    registerRoute(
      {
        kind: "exact",
        path: "/dsh-forktrace/health",
        handler: async (request, response) => {
          if (request.method !== "GET") {
            response.writeHead(405, { allow: "GET" });
            response.end();
            return;
          }
          try {
            sendJson(response, 200, await store.checkHealthAsync());
          } catch (err) {
            sendJson(response, 400, { ok: false, error: err?.message || String(err) });
          }
        },
      },
      "forktrace: health check",
    );

    host.effect(
      () => () => {
        for (const dispose of disposers) {
          try {
            dispose();
          } catch {
            /* ignore */
          }
        }
      },
      "forktrace: unregister routes",
    );
  });
}
