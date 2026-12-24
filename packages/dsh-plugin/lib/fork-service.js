import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  isEligibleProjectDir,
  sanitizeBranchName,
  suggestBranchTargetDir,
} from "./store.js";

function getService(ctx, key) {
  if (!ctx) return undefined;
  if (typeof ctx.get === "function") {
    try {
      const s = ctx.get(key);
      if (s !== undefined) return s;
    } catch {
      /* ignore */
    }
  }
  return ctx[key];
}

function asEventList(events) {
  if (Array.isArray(events)) return events;
  if (events && typeof events[Symbol.iterator] === "function") {
    try {
      return [...events];
    } catch {
      return [];
    }
  }
  return [];
}

function disposeResource(res) {
  try {
    res?.[Symbol.dispose]?.();
  } catch {
    /* ignore */
  }
}

export function extractText(content) {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  const parts = [];
  const fallback = [];
  for (const block of content) {
    if (!block) continue;
    if (typeof block === "string") {
      parts.push(block);
      continue;
    }
    if (typeof block.text !== "string") continue;
    if (block.type === "text") {
      parts.push(block.text);
    } else if (!block.type || block.type === "output_text") {
      fallback.push(block.text);
    }
  }
  return parts.join("").trim() || fallback.join("").trim();
}

export function resolveSessionCwd(ctx, sessionOrHeader, events = []) {
  const wd = getService(ctx, "workingDirectory");
  if (wd && typeof wd.get === "function" && sessionOrHeader && !sessionOrHeader.isHeaderOnly) {
    try {
      const resolved = wd.get(sessionOrHeader);
      if (typeof resolved === "string" && resolved.trim()) return resolved.trim();
    } catch {
      /* ignore */
    }
  }
  const list = asEventList(events);
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const ev = list[i];
    if (ev?.type === "workspace-root/change" && typeof ev.data?.cwd === "string" && ev.data.cwd.trim()) {
      return ev.data.cwd.trim();
    }
  }
  const header = sessionOrHeader?.header || sessionOrHeader;
  if (typeof header?.cwd === "string" && header.cwd.trim()) {
    return header.cwd.trim();
  }
  return "";
}

export function resolveSessionTitle(events = [], header = {}) {
  const list = asEventList(events);
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const ev = list[i];
    if (ev?.type === "session/title" && typeof ev.data?.title === "string" && ev.data.title.trim()) {
      return ev.data.title.trim();
    }
  }
  if (typeof header?.title === "string" && header.title.trim()) {
    return header.title.trim();
  }
  return "";
}

export function assistantMessageId(ev) {
  return ev?.data?.message?.id ?? ev?.data?.id ?? ev?.data?.messageId ?? null;
}

export function lastAssistantMessageInTurn(events, turnEndSeq) {
  const list = asEventList(events);
  let startSeq = -1;
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const ev = list[i];
    if (!ev || ev.seq >= turnEndSeq) continue;
    if (ev.type === "turn/start" || ev.type === "turn/end") {
      startSeq = ev.seq;
      break;
    }
  }
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const ev = list[i];
    if (!ev || ev.seq > turnEndSeq || ev.seq <= startSeq) continue;
    if (ev.type === "assistant/message") {
      return {
        seq: ev.seq,
        messageId: assistantMessageId(ev),
        snippet: extractText(ev.data?.message?.content ?? ev.data?.content).slice(0, 120),
      };
    }
  }
  return null;
}

/**
 * Resolve the clean fork boundary seq for a given messageId (or explicit seq).
 * Prefers the closing `turn/end` seq immediately enclosing that assistant message so
 * the forked session always starts on a clean, settled turn boundary.
 */
export function resolveForkPoint(events, { messageId = null, seq = null } = {}) {
  const list = asEventList(events);
  if (!list.length) {
    throw new Error("ERR_SESSION_EMPTY 当前会话没有可分叉的记录");
  }

  let anchorIdx = -1;
  if (messageId) {
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const ev = list[i];
      if (!ev) continue;
      if (ev.type === "assistant/message" && assistantMessageId(ev) === messageId) {
        anchorIdx = i;
        break;
      }
    }
    if (anchorIdx < 0 && !Number.isSafeInteger(seq)) {
      throw new Error(
        `ERR_MESSAGE_NOT_FOUND 未在会话日志中匹配到消息 ${messageId}，已拒绝操作以防分叉错轮次`,
      );
    }
  }
  if (anchorIdx < 0 && Number.isSafeInteger(seq)) {
    anchorIdx = list.findIndex((ev) => ev?.seq === seq);
  }
  if (anchorIdx < 0 && !messageId) {
    // Fallback to latest completed turn/end only when caller did not target a specific messageId
    for (let i = list.length - 1; i >= 0; i -= 1) {
      if (list[i]?.type === "turn/end") {
        anchorIdx = i;
        break;
      }
    }
  }
  if (anchorIdx < 0) {
    throw new Error("ERR_FORK_POINT_NOT_FOUND 未找到对应的已结束对话轮次");
  }

  const anchor = list[anchorIdx];
  let boundaryIdx = anchorIdx;
  let turn = null;

  if (anchor.type === "turn/end") {
    turn = Number.isFinite(Number(anchor.data?.turn)) ? Number(anchor.data.turn) : null;
  } else {
    // Walk forward to find the closing turn/end of this turn.
    for (let i = anchorIdx + 1; i < list.length; i += 1) {
      const ev = list[i];
      if (ev?.type === "turn/end") {
        boundaryIdx = i;
        turn = Number.isFinite(Number(ev.data?.turn)) ? Number(ev.data.turn) : null;
        break;
      }
      if (ev?.type === "turn/start") {
        // Next turn started without an explicit turn/end — stop before it.
        break;
      }
    }
    // Check whether this anchor sits inside an open/still-running turn.
    if (boundaryIdx === anchorIdx) {
      let hasOpenTurn = false;
      for (let i = anchorIdx; i >= 0; i -= 1) {
        if (list[i]?.type === "turn/start") {
          hasOpenTurn = true;
          break;
        }
        if (list[i]?.type === "turn/end") break;
      }
      if (hasOpenTurn) {
        let closedLater = false;
        for (let i = anchorIdx + 1; i < list.length; i += 1) {
          if (list[i]?.type === "turn/end") {
            closedLater = true;
            break;
          }
        }
        if (!closedLater) {
          throw new Error("ERR_TURN_IN_PROGRESS 该轮对话仍在进行中，请等待本轮完成后再建分支");
        }
      }
    }
  }

  const boundaryEvent = list[boundaryIdx];
  const boundarySeq = Number(boundaryEvent.seq);
  if (!Number.isSafeInteger(boundarySeq) || list[boundarySeq]?.seq !== boundarySeq) {
    throw new Error(`ERR_INVALID_BOUNDARY 无法定位连续事件边界 seq=${String(boundaryEvent.seq)}`);
  }

  // Derive messageId, assistant snippet, and the user prompt of this turn
  let resolvedMsgId = messageId || null;
  let assistantSnippet = "";
  let userSnippet = "";
  let turnStartSeq = -1;
  for (let i = boundaryIdx - 1; i >= 0; i -= 1) {
    const ev = list[i];
    if (!ev) continue;
    if (ev.type === "turn/end") break;
    if (ev.type === "turn/start") {
      turnStartSeq = ev.seq;
      if (turn === null && Number.isFinite(Number(ev.data?.turn))) {
        turn = Number(ev.data.turn);
      }
    }
    if (ev.type === "assistant/message" && !assistantSnippet) {
      if (!resolvedMsgId) resolvedMsgId = assistantMessageId(ev);
      if (turn === null && Number.isFinite(Number(ev.data?.turn))) {
        turn = Number(ev.data.turn);
      }
      assistantSnippet = extractText(ev.data?.message?.content ?? ev.data?.content).slice(0, 140);
    }
    if (ev.type === "user/message" && !userSnippet) {
      const txt = extractText(ev.data?.content ?? ev.data?.message?.content);
      if (txt) userSnippet = txt.slice(0, 120);
    }
  }

  // Count completed turns up to boundarySeq if turn number wasn't explicit
  if (turn === null) {
    let count = 0;
    for (let i = 0; i <= boundaryIdx; i += 1) {
      if (list[i]?.type === "turn/end") count += 1;
    }
    turn = count > 0 ? count : 1;
  }

  return {
    boundarySeq,
    turn,
    turnStartSeq,
    messageId: resolvedMsgId,
    assistantSnippet,
    userSnippet,
    totalEvents: list.length,
    isLatestTurn: boundaryIdx === list.length - 1 || list.slice(boundaryIdx + 1).every((e) => !["turn/start", "user/message", "turn/end"].includes(e?.type)),
  };
}

async function openSourceSession(ctx, sessionId) {
  const sessionQuery = getService(ctx, "sessionQuery");
  if (sessionQuery && typeof sessionQuery.observeSession === "function") {
    const observed = await sessionQuery.observeSession(sessionId);
    return {
      source: observed,
      events: asEventList(observed?.events),
      header: observed?.header || {},
      data: observed?.data,
      dispose: () => disposeResource(observed),
    };
  }
  const sessions = getService(ctx, "sessions");
  const live = sessions?.get?.(sessionId);
  if (live) {
    return {
      source: live,
      events: asEventList(live.snapshotEvents?.() ?? live.events),
      header: live.header || {},
      data: live.data ?? live,
      dispose: () => {},
    };
  }
  throw new Error(`ERR_SESSION_NOT_FOUND 找不到会话 ${sessionId}`);
}

export async function inspectForkPoint(
  ctx,
  store,
  { sessionId, messageId = null, seq = null, waitForSnapshot = null },
) {
  if (!sessionId) throw new Error("ERR_MISSING_SESSION 缺少 sessionId");
  const opened = await openSourceSession(ctx, sessionId);
  try {
    const point = resolveForkPoint(opened.events, { messageId, seq });
    const live = getService(ctx, "sessions")?.get?.(sessionId);
    const cwd = resolveSessionCwd(ctx, live || { header: opened.header, isHeaderOnly: true }, opened.events);
    if (cwd && typeof waitForSnapshot === "function") {
      await waitForSnapshot(cwd);
    }
    const title = resolveSessionTitle(opened.events, opened.header);
    const canCopyFiles = isEligibleProjectDir(cwd);
    const snapshot = store.findSnapshotForTurn(sessionId, {
      messageId: point.messageId,
      seq: point.boundarySeq,
      turn: point.turn,
    });
    const snapshotLarge = snapshot
      ? store.getLargeTurnSnapshots(sessionId, snapshot.seq)
      : [];
    const existingForks = store.listForksForSession(sessionId);
    const takenNames = new Set(
      existingForks
        .filter((f) => !f.superseded && !f.issue)
        .map((f) => String(f.branch_name || "").toLowerCase()),
    );
    const baseBranchName = sanitizeBranchName(`turn-${point.turn}`);
    let suggestedBranchName = baseBranchName;
    let nameSuffix = 2;
    while (takenNames.has(suggestedBranchName.toLowerCase())) {
      suggestedBranchName = sanitizeBranchName(`${baseBranchName}-${nameSuffix}`);
      nameSuffix += 1;
    }
    const suggestedTargetDir = canCopyFiles
      ? suggestBranchTargetDir(cwd, suggestedBranchName)
      : "";
    const origin = store.getForkOrigin(sessionId);

    return {
      ok: true,
      sessionId,
      title,
      cwd,
      canCopyFiles,
      boundarySeq: point.boundarySeq,
      turn: point.turn,
      messageId: point.messageId,
      assistantSnippet: point.assistantSnippet,
      userSnippet: point.userSnippet,
      isLatestTurn: point.isLatestTurn,
      snapshot: snapshot
        ? {
            match: snapshot.match,
            nodeId: snapshot.node_id,
            sha: snapshot.sha,
            label: snapshot.label,
            consistency: snapshot.consistency || "clean",
            createdAt: snapshot.created_at,
            largeFilesCount: snapshotLarge.length,
            largeFilesBytes: snapshotLarge.reduce((s, e) => s + (e.size || 0), 0),
          }
        : null,
      suggestedBranchName,
      suggestedTargetDir,
      existingForks,
      origin,
    };
  } finally {
    opened.dispose();
  }
}

let cachedInstallModelSelection;
async function loadInstallModelSelection() {
  if (cachedInstallModelSelection !== undefined) return cachedInstallModelSelection;
  try {
    const mod = await import("@deepseek-ai/dsh-agent");
    if (typeof mod?.installModelSelection === "function") {
      cachedInstallModelSelection = mod.installModelSelection;
      return cachedInstallModelSelection;
    }
  } catch {
    /* Try resolving from running DSH host's node_modules */
  }
  const searchSeeds = [process.argv[1], process.cwd()].filter(Boolean);
  for (const seed of searchSeeds) {
    let dir = path.dirname(path.resolve(seed));
    for (let depth = 0; depth < 8; depth += 1) {
      const candidate = path.join(
        dir,
        "node_modules",
        "@deepseek-ai",
        "dsh-agent",
        "lib",
        "index.js",
      );
      if (fs.existsSync(candidate)) {
        try {
          const mod = await import(pathToFileURL(candidate).href);
          if (typeof mod?.installModelSelection === "function") {
            cachedInstallModelSelection = mod.installModelSelection;
            return cachedInstallModelSelection;
          }
        } catch {
          /* keep searching */
        }
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  cachedInstallModelSelection = null;
  return cachedInstallModelSelection;
}

async function composeForkAgent(ctx, source, liveSession) {
  const presets = getService(ctx, "agentPresets");
  const installModelSelection = await loadInstallModelSelection();

  let requestedPreset;
  try {
    if (liveSession && typeof presets?.presetForSession === "function") {
      requestedPreset = presets.presetForSession(liveSession) ?? undefined;
    }
  } catch {
    /* ignore */
  }
  if (requestedPreset === undefined && typeof source?.header?.agentPreset === "string") {
    requestedPreset = source.header.agentPreset;
  }

  if (!presets || typeof presets.resolve !== "function" || typeof presets.mount !== "function") {
    return {
      presetId: requestedPreset,
      setup: installModelSelection
        ? (agentCtx) => {
            installModelSelection(agentCtx);
          }
        : undefined,
    };
  }

  let resolvedId = requestedPreset;
  try {
    const resolved = await presets.resolve(requestedPreset);
    if (resolved?.id) resolvedId = resolved.id;
  } catch {
    /* fallback to requestedPreset if resolve fails */
  }

  return {
    presetId: resolvedId,
    setup: async (agentCtx) => {
      if (installModelSelection) installModelSelection(agentCtx);
      if (resolvedId) await presets.mount(agentCtx, resolvedId);
    },
  };
}

export async function executeForkBranch(
  ctx,
  store,
  {
    sessionId,
    messageId = null,
    boundarySeq = null,
    branchName = "",
    copyFiles = true,
    allowLive = false,
    targetDir = "",
    title = "",
    waitForSnapshot = null,
  },
) {
  if (!sessionId) throw new Error("ERR_MISSING_SESSION 缺少 sessionId");
  const safeBranch = sanitizeBranchName(branchName);
  const opened = await openSourceSession(ctx, sessionId);

  try {
    const point = resolveForkPoint(opened.events, {
      messageId,
      seq: Number.isSafeInteger(boundarySeq) ? boundarySeq : null,
    });
    const live = getService(ctx, "sessions")?.get?.(sessionId);
    const sourceCwd = resolveSessionCwd(
      ctx,
      live || { header: opened.header, isHeaderOnly: true },
      opened.events,
    );
    if (copyFiles && sourceCwd && typeof waitForSnapshot === "function") {
      await waitForSnapshot(sourceCwd);
    }
    const parentTitle = resolveSessionTitle(opened.events, opened.header) || "原对话";

    let effectiveCwd = sourceCwd;
    let materialized = null;
    let targetExistedBefore = false;
    let forkRecorded = false;
    let snapshotMode = "memory-only";
    let sourceNodeId = null;

    try {
    if (copyFiles) {
      if (!isEligibleProjectDir(sourceCwd)) {
        throw new Error(
          "ERR_NO_PROJECT_CWD 当前对话未绑定可复制的项目目录，请取消勾选「同时搬运文件」后仅分叉对话记忆",
        );
      }
      const snapshot = store.findSnapshotForTurn(sessionId, {
        messageId: point.messageId,
        seq: point.boundarySeq,
        turn: point.turn,
      });
      if (snapshot?.consistency === "dirty" || snapshot?.match === "prior-snapshot" ||
          (!snapshot && (!point.isLatestTurn || !allowLive))) {
        throw new Error("ERR_SNAPSHOT_UNCERTAIN 无法确认该轮文件版本，请仅分叉对话记忆");
      }
      sourceNodeId = snapshot?.node_id ?? null;
      const sourceTurnSeq = snapshot?.seq ?? null;
      const desiredTarget = targetDir?.trim()
        ? path.resolve(targetDir.trim())
        : suggestBranchTargetDir(sourceCwd, safeBranch);
      targetExistedBefore = fs.existsSync(desiredTarget);

      materialized = await store.materializeBranchFiles({
        sourceCwd,
        sourceNodeId,
        sourceTurnSeq,
        targetDir: desiredTarget,
        branchName: safeBranch,
        parentSessionId: sessionId,
        parentTurn: point.turn,
      });
      effectiveCwd = materialized.targetDir;
      snapshotMode = sourceNodeId ? "historical-snapshot" : "live-workspace-copy";
    }

    const childId = `session-${randomUUID()}`;
    const agents = getService(ctx, "agents");
    const defaultModelSvc = getService(ctx, "agentDefaultModel");
    const modelSelection =
      typeof defaultModelSvc?.currentSelection === "function"
        ? defaultModelSvc.currentSelection()
        : {};
    const { presetId, setup } = await composeForkAgent(ctx, opened.source, live);

    if (!opened.data || typeof opened.data.fork !== "function") {
      throw new Error("ERR_FORK_UNSUPPORTED 当前 DeepSeek Harness 会话对象不支持原生分叉");
    }

    const forkMeta = {
      ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
      ...(presetId ? { agentPreset: presetId } : {}),
    };

    const childData = await opened.data.fork(childId, {
      at: point.boundarySeq,
      meta: forkMeta,
    });

    let childAgent = null;
    if (agents && typeof agents.createFromData === "function") {
      const handle = await agents.createFromData(childData, {
        mode: "create",
        agentOptions: {
          ...(modelSelection?.provider ? { provider: modelSelection.provider } : {}),
          ...(modelSelection?.model ? { model: modelSelection.model } : {}),
        },
        ...(setup ? { setup } : {}),
      });
      // DSH 0.3 returns AgentHandle. Some hosts expose the Agent directly.
      childAgent = handle?.agent ?? handle;
    } else {
      throw new Error("ERR_AGENTS_UNAVAILABLE 无法访问 ctx.agents.createFromData");
    }

    // Explicitly move workingDirectory projection if files were branched into a new folder,
    // so any inherited workspace-root/change event in parent history is cleanly superseded.
    if (copyFiles && effectiveCwd) {
      const wd = getService(ctx, "workingDirectory");
      if (wd && typeof wd.set === "function") {
        try {
          await wd.set(childAgent, effectiveCwd);
        } catch {
          // Fallback: append workspace-root/change directly if workingDirectory.set is unavailable
          try {
            childAgent?.session?.append?.("workspace-root/change", { cwd: effectiveCwd });
          } catch {
            /* ignore */
          }
        }
      }
    }

    // Set a clear branch title using official sessionTitle.rename (supersedes auto-title),
    // falling back to session/title with valid DSH 0.3 schema { source: { kind: "user" } }.
    const branchTitle =
      String(title || "").trim() || `[分支:${safeBranch}] ${parentTitle}`.slice(0, 80);
    const sessionTitleSvc = getService(ctx, "sessionTitle");
    const childSession = childAgent?.session ?? getService(ctx, "sessions")?.get?.(childId);
    let renamed = false;
    if (childSession && typeof sessionTitleSvc?.rename === "function") {
      try {
        await sessionTitleSvc.rename(childSession, branchTitle);
        renamed = true;
      } catch {
        // The child already exists. Preserve it even if the title service fails.
      }
    }
    if (!renamed && typeof childSession?.append === "function") {
      try {
        await childSession.append("session/title", {
          title: branchTitle,
          messageSeqs: [],
          source: { kind: "user" },
        });
        renamed = true;
      } catch {
        /* report the partial success below */
      }
    }
    if (!renamed) ctx.logger?.warn?.("[forktrace-dsh-plugin] 分支已创建，但未能设置会话标题");

    // Attach to matching workspace in DSH sidebar
    let workspaceId = null;
    const workspaceRegistry = getService(ctx, "workspaceRegistry");
    if (workspaceRegistry && effectiveCwd && fs.existsSync(effectiveCwd)) {
      const wsTitle = copyFiles
        ? `${path.basename(sourceCwd)} · ${safeBranch}`
        : path.basename(effectiveCwd);
      let ws;
      if (typeof workspaceRegistry.create === "function") {
        ws = await workspaceRegistry.create(effectiveCwd, wsTitle);
      }
      if (ws && typeof ws.attachSession === "function") {
        await ws.attachSession(childId);
        workspaceId = ws.id ?? ws.record?.id ?? null;
      }
    }

    // Seed turn snapshot index for the child branch so future forks from this branch have an exact baseline
    if (copyFiles && materialized?.childProject) {
      try {
        store.db
          .prepare(
            `INSERT OR REPLACE INTO turn_snapshots
              (session_id, seq, turn, message_id, cwd, project_id, node_id, sha, label, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            childId,
            point.boundarySeq,
            point.turn,
            point.messageId,
            effectiveCwd,
            materialized.childProject.projectId,
            materialized.childProject.nodeId,
            materialized.childProject.sha,
            materialized.childProject.label,
            Date.now(),
          );
        if (Array.isArray(materialized.largeEntries)) {
          store.saveLargeTurnSnapshots(childId, point.boundarySeq, materialized.largeEntries);
        }
      } catch {
        /* ignore */
      }
    }

    store.recordFork({
      childSessionId: childId,
      parentSessionId: sessionId,
      parentSeq: point.boundarySeq,
      parentTurn: point.turn,
      parentMessageId: point.messageId,
      branchName: safeBranch,
      sourceCwd,
      targetCwd: effectiveCwd,
      snapshotMode,
      sourceNodeId,
      status: "active",
      baseNodeId: materialized?.childProject?.nodeId ?? null,
      baseSha: materialized?.childProject?.sha ?? null,
      childSnapHome: materialized?.childSnapHome ?? null,
      sourceSnapHome: materialized?.sourceSnapHome ?? null,
      materializedBytes: materialized?.materializedBytes ?? 0,
      largeEntries: materialized?.largeEntries ?? [],
      largeFilesCount: materialized?.largeFilesCount ?? 0,
    });
    forkRecorded = true;

    return {
      ok: true,
      childSessionId: childId,
      workspaceId,
      branchName: safeBranch,
      title: renamed ? branchTitle : null,
      titleApplied: renamed,
      boundarySeq: point.boundarySeq,
      turn: point.turn,
      sourceCwd,
      targetDir: effectiveCwd,
      snapshotMode,
      sourceNodeId,
      materializedFiles: materialized ? materialized.files.length : 0,
      largeFilesCount: materialized ? materialized.largeFilesCount : 0,
      oversizedFiles: materialized ? materialized.oversizedFiles : [],
      materializedBytes: materialized ? materialized.materializedBytes : 0,
      cowClonedFiles: materialized ? materialized.cowClonedFiles : 0,
      skippedFiles: materialized ? materialized.skipped.length : 0,
    };
    } catch (err) {
      if (!forkRecorded && materialized && typeof store.cleanupFailedMaterialization === "function") {
        store.cleanupFailedMaterialization(materialized, targetExistedBefore);
      }
      throw err;
    }
  } finally {
    opened.dispose();
  }
}
