window.__ModuleLoader__.load({
  id: "forktrace-dsh-plugin",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;

    const React = require("react");
    let ReactDOM = null;
    try {
      ReactDOM = require("react-dom");
    } catch {
      ReactDOM = null;
    }

    const h = React.createElement;
    const PKG = "forktrace-dsh-plugin";
    const STYLE_ID = "ft-dsh-branch-style";

    const CSS = `
.ft-dsh-action-btn {
  appearance: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  height: calc(28px + var(--dsh-content-font-delta, 0px));
  padding: 0 7px;
  border: none;
  border-radius: var(--dsw-radius-sm, 6px);
  background: transparent;
  color: var(--dsw-alias-label-tertiary, #7c7a74);
  font: 12px/1 var(--ds-font-sans, system-ui, -apple-system, sans-serif);
  cursor: pointer;
  flex: none;
  transition: background .14s ease, color .14s ease;
}
.ft-dsh-action-btn:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,.12));
  color: var(--dsw-alias-label-primary, #1f1f1f);
}
.ft-dsh-action-btn:disabled { opacity: .42; cursor: default; }
.ft-dsh-action-btn svg {
  width: calc(15px + var(--dsh-content-font-delta, 0px));
  height: calc(15px + var(--dsh-content-font-delta, 0px));
  flex: none;
}
.ft-dsh-backdrop {
  position: fixed;
  inset: 0;
  z-index: 2147483000;
  background: rgba(0, 0, 0, .44);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
  backdrop-filter: blur(2px);
}
.ft-dsh-dialog {
  width: min(600px, calc(100vw - 32px));
  max-height: calc(100vh - 44px);
  overflow: auto;
  border-radius: 14px;
  padding: 18px 20px;
  background: var(--dsw-specific-menu, #ffffff);
  color: var(--dsw-alias-label-primary, #1a1a1a);
  border: 1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.22));
  box-shadow: 0 18px 48px rgba(0, 0, 0, .28);
  font-family: var(--ds-font-sans, system-ui, -apple-system, sans-serif);
  font-size: 13px;
  line-height: 1.5;
}
body[data-ds-dark-theme] .ft-dsh-dialog {
  background: var(--dsw-specific-menu, #242320);
  color: var(--dsw-alias-label-primary, #ece8df);
  border-color: var(--dsw-alias-border-l1, #3f3d38);
}
.ft-dsh-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 10px;
}
.ft-dsh-title {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 15px;
  font-weight: 600;
}
.ft-dsh-close {
  appearance: none;
  border: none;
  background: transparent;
  color: var(--dsw-alias-label-tertiary, #888);
  font-size: 18px;
  line-height: 1;
  padding: 4px 8px;
  border-radius: 6px;
  cursor: pointer;
}
.ft-dsh-close:hover {
  background: var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,.14));
  color: var(--dsw-alias-label-primary, inherit);
}
.ft-dsh-tabs {
  display: flex;
  gap: 4px;
  padding: 3px;
  border-radius: 10px;
  background: var(--dsw-alias-bg-layer-2, rgba(127,127,127,.1));
  margin-bottom: 12px;
}
.ft-dsh-tab {
  flex: 1;
  appearance: none;
  border: none;
  background: transparent;
  color: var(--dsw-alias-label-secondary, #777);
  font: 12.5px/1.3 var(--ds-font-sans, system-ui, sans-serif);
  font-weight: 500;
  padding: 6px 10px;
  border-radius: 7px;
  cursor: pointer;
}
.ft-dsh-tab-active {
  background: var(--dsw-specific-menu, #ffffff);
  color: var(--dsw-alias-label-primary, #1a1a1a);
  box-shadow: 0 1px 3px rgba(0, 0, 0, .12);
}
body[data-ds-dark-theme] .ft-dsh-tab-active {
  background: rgba(255, 255, 255, .1);
  color: var(--dsw-alias-label-primary, #ece8df);
}
.ft-dsh-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
  padding: 8px 11px;
  border-radius: 9px;
  margin-bottom: 10px;
  font-size: 12px;
  background: rgba(37, 99, 235, .11);
  border: 1px solid rgba(37, 99, 235, .24);
}
.ft-dsh-meta {
  padding: 10px 12px;
  border-radius: 10px;
  background: var(--dsw-alias-bg-layer-2, rgba(127,127,127,.08));
  margin-bottom: 12px;
  font-size: 12px;
}
.ft-dsh-snippet {
  margin-top: 4px;
  color: var(--dsw-alias-label-secondary, #666);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.ft-dsh-badge {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 500;
  margin-top: 6px;
}
.ft-dsh-badge-ok { background: rgba(22, 163, 74, .14); color: #15803d; }
body[data-ds-dark-theme] .ft-dsh-badge-ok { color: #4ade80; }
.ft-dsh-badge-warn { background: rgba(217, 119, 6, .14); color: #b45309; }
body[data-ds-dark-theme] .ft-dsh-badge-warn { color: #fbbf24; }
.ft-dsh-badge-info { background: rgba(59, 130, 246, .14); color: #1d4ed8; }
body[data-ds-dark-theme] .ft-dsh-badge-info { color: #60a5fa; }
.ft-dsh-field { margin-bottom: 11px; }
.ft-dsh-label {
  display: block;
  font-size: 12px;
  font-weight: 500;
  margin-bottom: 4px;
  color: var(--dsw-alias-label-secondary, #555);
}
.ft-dsh-input {
  width: 100%;
  box-sizing: border-box;
  padding: 7px 10px;
  border-radius: 8px;
  border: 1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.28));
  background: transparent;
  color: inherit;
  font: 12.5px/1.4 var(--ds-font-sans, system-ui, sans-serif);
}
.ft-dsh-input-mono {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 11.5px;
}
.ft-dsh-check {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  margin: 10px 0 12px;
  cursor: pointer;
  user-select: none;
  font-size: 12.5px;
}
.ft-dsh-check input { margin-top: 2px; }
.ft-dsh-hint {
  font-size: 11px;
  color: var(--dsw-alias-label-tertiary, #888);
  margin-top: 3px;
}
.ft-dsh-err {
  padding: 8px 10px;
  border-radius: 8px;
  margin-bottom: 10px;
  font-size: 12px;
  background: rgba(220, 38, 38, .12);
  color: var(--dsw-alias-state-error-primary, #dc2626);
  word-break: break-word;
}
.ft-dsh-ok {
  padding: 8px 10px;
  border-radius: 8px;
  margin-bottom: 10px;
  font-size: 12px;
  background: rgba(22, 163, 74, .14);
  color: #15803d;
  word-break: break-word;
}
body[data-ds-dark-theme] .ft-dsh-ok { color: #4ade80; }
.ft-dsh-footer {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 14px;
}
.ft-dsh-btn {
  appearance: none;
  border-radius: 8px;
  padding: 6px 13px;
  font: 12.5px/1.2 var(--ds-font-sans, system-ui, sans-serif);
  font-weight: 500;
  cursor: pointer;
  border: 1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.28));
  background: transparent;
  color: inherit;
}
.ft-dsh-btn:hover:not(:disabled) {
  background: var(--dsw-alias-interactive-bg-hover, rgba(127,127,127,.12));
}
.ft-dsh-btn-sm { padding: 3px 8px; font-size: 11.5px; border-radius: 6px; }
.ft-dsh-btn-primary {
  border-color: transparent;
  background: var(--dsw-alias-state-business-primary, #2563eb);
  color: #ffffff;
}
.ft-dsh-btn-primary:hover:not(:disabled) {
  opacity: .92;
  background: var(--dsw-alias-state-business-primary, #1d4ed8);
}
.ft-dsh-btn:disabled { opacity: .46; cursor: not-allowed; }
.ft-dsh-list {
  margin-top: 10px;
  padding-top: 10px;
  border-top: 1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.18));
}
.ft-dsh-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 7px 9px;
  border-radius: 8px;
  font-size: 12px;
  border: 1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.15));
  margin-bottom: 6px;
}
.ft-dsh-row-actions { display: flex; align-items: center; gap: 5px; flex-wrap: wrap; }
.ft-dsh-stats {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 8px;
  margin-bottom: 12px;
}
.ft-dsh-stat {
  padding: 9px 10px;
  border-radius: 9px;
  background: var(--dsw-alias-bg-layer-2, rgba(127,127,127,.08));
}
.ft-dsh-stat-k { font-size: 11px; color: var(--dsw-alias-label-tertiary, #888); }
.ft-dsh-stat-v { font-size: 14px; font-weight: 600; margin-top: 2px; }
.ft-dsh-diff {
  margin: 6px 0 2px;
  padding: 8px 10px;
  border-radius: 8px;
  background: rgba(0, 0, 0, .06);
  font: 11px/1.45 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  white-space: pre-wrap;
  word-break: break-all;
  max-height: 180px;
  overflow: auto;
}
body[data-ds-dark-theme] .ft-dsh-diff { background: rgba(0, 0, 0, .32); }
.ft-dsh-file-card {
  padding: 8px 10px;
  border-radius: 9px;
  border: 1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.2));
  margin-bottom: 7px;
}
.ft-dsh-card {
  padding: 12px 14px;
  border-radius: 10px;
  border: 1px solid var(--dsw-alias-border-l1, rgba(127,127,127,.2));
  font-size: 12.5px;
  line-height: 1.5;
}
`;

    function ensureStyle() {
      if (typeof document === "undefined" || !document.head) return;
      if (document.getElementById(STYLE_ID)) return;
      const el = document.createElement("style");
      el.id = STYLE_ID;
      el.textContent = CSS;
      document.head.appendChild(el);
    }

    function formatBytes(n) {
      const num = Number(n || 0);
      if (num < 1024) return `${num} B`;
      if (num < 1024 * 1024) return `${(num / 1024).toFixed(1)} KB`;
      if (num < 1024 * 1024 * 1024) return `${(num / (1024 * 1024)).toFixed(2)} MB`;
      return `${(num / (1024 * 1024 * 1024)).toFixed(2)} GB`;
    }

    function formatShortTime(ts) {
      const num = Number(ts || 0);
      if (!Number.isFinite(num) || num <= 0) return "";
      try {
        const d = new Date(num);
        const pad = (v) => String(v).padStart(2, "0");
        return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
      } catch {
        return "";
      }
    }

    function shortDirLabel(dirPath) {
      const raw = String(dirPath || "").trim();
      if (!raw) return "";
      const sep = raw.includes("\\") ? "\\" : "/";
      const parts = raw.split(/[\\/]/).filter(Boolean);
      if (parts.length <= 2) return raw;
      return parts.slice(-2).join(sep);
    }

    function apiUrl(p) {
      try {
        if (typeof p !== "string" || !p.startsWith("/") || p.startsWith("//")) return p;
        const loc = typeof window !== "undefined" ? window.location.href : "";
        if (!loc) return p;
        const page = new URL(loc);
        if (typeof document !== "undefined" && document.scripts) {
          for (const s of document.scripts) {
            if (!s?.src) continue;
            try {
              const u = new URL(s.src, page);
              const idx = u.pathname.indexOf("/plugins/");
              if (u.origin === page.origin && idx > 0) {
                return u.origin + u.pathname.slice(0, idx) + p;
              }
            } catch {
              /* ignore */
            }
          }
        }
        return new URL(p, page.origin + "/").toString();
      } catch {
        return p;
      }
    }

    async function apiJson(url, options) {
      const resp = await fetch(apiUrl(url), {
        cache: "no-store",
        credentials: "same-origin",
        ...options,
      });
      const text = await resp.text();
      let data = null;
      try {
        data = text ? JSON.parse(text) : {};
      } catch {
        data = { ok: false, error: text || `HTTP ${resp.status}` };
      }
      if (!resp.ok || data?.ok === false) {
        throw new Error(data?.error || `请求失败 (${resp.status})`);
      }
      return data;
    }

    function BranchIcon({ size = 15 } = {}) {
      return h(
        "svg",
        {
          viewBox: "0 0 16 16",
          width: size,
          height: size,
          fill: "none",
          stroke: "currentColor",
          strokeWidth: 1.5,
          strokeLinecap: "round",
          strokeLinejoin: "round",
          "aria-hidden": true,
        },
        h("circle", { cx: 4, cy: 3.5, r: 1.6 }),
        h("circle", { cx: 4, cy: 12.5, r: 1.6 }),
        h("circle", { cx: 12, cy: 6.5, r: 1.6 }),
        h("path", { d: "M4 5.2v5.6" }),
        h("path", { d: "M4 9.5c0-2 2.4-3 6.2-3" }),
      );
    }

    let hostCtx = null;
    let modalState = { open: false, sessionId: "", messageId: "" };
    const modalListeners = new Set();

    function notifyModal() {
      for (const fn of modalListeners) fn(modalState);
    }
    function openForkModal(sessionId, messageId) {
      modalState = { open: true, sessionId: sessionId || "", messageId: messageId || "" };
      notifyModal();
    }
    function closeForkModal() {
      modalState = { open: false, sessionId: "", messageId: "" };
      notifyModal();
    }

    function currentSessionIdFromHost() {
      try {
        const wsSel = hostCtx?.uiWorkspace?.selection?.getSnapshot?.()?.sessionId;
        if (wsSel) return wsSel;
      } catch {
        /* ignore */
      }
      try {
        const cur = hostCtx?.sessions?.list?.getSnapshot?.()?.current;
        if (cur) return cur;
      } catch {
        /* ignore */
      }
      return "";
    }

    function waitMs(ms) {
      return new Promise((resolve) => setTimeout(resolve, ms));
    }

    function sessionKnown(sessions, sessionId) {
      try {
        const snap = sessions?.list?.getSnapshot?.();
        if (!snap || !sessionId) return false;
        if (snap.byId && Object.prototype.hasOwnProperty.call(snap.byId, sessionId)) return true;
        if (Array.isArray(snap.ids) && snap.ids.includes(sessionId)) return true;
      } catch {
        /* ignore */
      }
      return false;
    }

    async function navigateToSession(sessionId) {
      if (!sessionId) return;
      const sessions = hostCtx?.sessions || hostCtx?.get?.("sessions");
      const uiWorkspace = hostCtx?.uiWorkspace || hostCtx?.get?.("uiWorkspace");
      for (let attempt = 0; attempt < 25; attempt += 1) {
        if (!sessionKnown(sessions, sessionId) && typeof sessions?.refresh === "function") {
          try {
            await sessions.refresh();
          } catch {
            /* ignore */
          }
        }
        try {
          if (uiWorkspace && typeof uiWorkspace.openSession === "function") {
            uiWorkspace.openSession(sessionId);
            const selected = uiWorkspace?.selection?.getSnapshot?.()?.sessionId;
            if (!uiWorkspace.selection || selected === sessionId || attempt >= 3) {
              return;
            }
          } else if (sessions && typeof sessions.open === "function") {
            sessions.open(sessionId);
            return;
          }
        } catch {
          /* retry briefly while stream syncs */
        }
        await waitMs(120);
      }
    }

    function updateDirWithBranch(baseSuggested, newBranch) {
      if (!baseSuggested) return "";
      const safe = String(newBranch || "")
        .trim()
        .replace(/[^\p{L}\d_.-]+/gu, "-")
        .replace(/^-+|-+$/g, "");
      if (!safe) return baseSuggested;
      const sep = baseSuggested.includes("\\") ? "\\" : "/";
      const parts = baseSuggested.split(/[\\/]/);
      if (parts.length > 1) {
        parts[parts.length - 1] = safe;
        return parts.join(sep);
      }
      return baseSuggested;
    }

    function ForkBranchModal() {
      ensureStyle();
      const [state, setState] = React.useState(modalState);
      const [tab, setTab] = React.useState("fork");
      const [loading, setLoading] = React.useState(false);
      const [busy, setBusy] = React.useState(false);
      const [error, setError] = React.useState("");
      const [notice, setNotice] = React.useState("");
      const [info, setInfo] = React.useState(null);

      // Fork form state
      const [branchName, setBranchName] = React.useState("");
      const [copyFiles, setCopyFiles] = React.useState(true);
      const [targetDir, setTargetDir] = React.useState("");
      const [targetTouched, setTargetTouched] = React.useState(false);
      const [title, setTitle] = React.useState("");

      // Cherry-pick state
      const [pickTargetId, setPickTargetId] = React.useState("");
      const [pickData, setPickData] = React.useState(null);
      const [selectedFiles, setSelectedFiles] = React.useState({});
      const [expandedDiff, setExpandedDiff] = React.useState({});
      const [overwriteConflicts, setOverwriteConflicts] = React.useState(false);
      const [undoConflictSeen, setUndoConflictSeen] = React.useState(false);
      const [forceUndo, setForceUndo] = React.useState(false);

      // Storage report state
      const [storage, setStorage] = React.useState(null);
      const [showBrokenBranches, setShowBrokenBranches] = React.useState(false);
      const [prunePreview, setPrunePreview] = React.useState(null);

      React.useEffect(() => {
        const listener = (next) => setState({ ...next });
        modalListeners.add(listener);
        return () => modalListeners.delete(listener);
      }, []);

      const loadInspect = React.useCallback(async (sessionId, messageId) => {
        setLoading(true);
        setError("");
        setNotice("");
        setInfo(null);
        setTargetTouched(false);
        setTitle("");
        try {
          const qs =
            "sessionId=" +
            encodeURIComponent(sessionId) +
            (messageId ? "&messageId=" + encodeURIComponent(messageId) : "");
          const data = await apiJson("/dsh-forktrace/inspect?" + qs);
          setInfo(data);
          setBranchName(data.suggestedBranchName || "branch");
          setCopyFiles(Boolean(data.canCopyFiles && data.snapshot && data.snapshot.consistency !== "dirty" && data.snapshot.match !== "prior-snapshot"));
          setTargetDir(data.suggestedTargetDir || "");
          const candidate = [data.origin, ...(data.existingForks || [])].find(
            row => row?.child_session_id && !row.issue && row.snapshot_mode !== "memory-only",
          );
          setPickTargetId(candidate?.child_session_id || "");
        } catch (err) {
          setError(err?.message || String(err));
        } finally {
          setLoading(false);
        }
      }, []);

      const loadCherryPick = React.useCallback(async (childId, keepNotice = false) => {
        if (!childId) {
          setPickData(null);
          return;
        }
        setBusy(true);
        setError("");
        if (!keepNotice) setNotice("");
        setOverwriteConflicts(false);
        try {
          const data = await apiJson(
            "/dsh-forktrace/cherry-pick?childSessionId=" + encodeURIComponent(childId),
          );
          setPickData(data);
          const sel = {};
          for (const f of data.files || []) {
            if (!f.alreadyApplied && !f.conflict && f.kind !== "deleted") sel[f.path] = true;
          }
          setSelectedFiles(sel);
        } catch (err) {
          setPickData(null);
          setError(err?.message || String(err));
        } finally {
          setBusy(false);
        }
      }, []);

      const loadStorage = React.useCallback(async () => {
        setBusy(true);
        setError("");
        setPrunePreview(null);
        try {
          const data = await apiJson("/dsh-forktrace/storage");
          setStorage(data);
        } catch (err) {
          setError(err?.message || String(err));
        } finally {
          setBusy(false);
        }
      }, []);

      React.useEffect(() => {
        if (!state.open || !state.sessionId) return;
        setTab("fork");
        setPickData(null);
        setStorage(null);
        loadInspect(state.sessionId, state.messageId);
      }, [state.open, state.sessionId, state.messageId, loadInspect]);

      if (!state.open) return null;

      const switchTab = (nextTab, explicitPickId) => {
        setTab(nextTab);
        setError("");
        setNotice("");
        if (nextTab === "pick") {
          const id = explicitPickId || pickTargetId;
          if (explicitPickId) setPickTargetId(explicitPickId);
          if (id) loadCherryPick(id);
        } else if (nextTab === "storage") {
          loadStorage();
        }
      };

      const onBranchInput = (e) => {
        const val = e.target.value;
        setBranchName(val);
        if (!targetTouched && info?.suggestedTargetDir) {
          setTargetDir(updateDirWithBranch(info.suggestedTargetDir, val));
        }
      };

      const onSubmitFork = async (e) => {
        e?.preventDefault?.();
        if (busy || loading || !state.sessionId) return;
        setBusy(true);
        setError("");
        try {
          const result = await apiJson("/dsh-forktrace/fork", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              sessionId: state.sessionId,
              messageId: state.messageId || null,
              boundarySeq: info?.boundarySeq ?? null,
              branchName,
              copyFiles,
              allowLive: Boolean(copyFiles && !info.snapshot && info.isLatestTurn),
              targetDir: copyFiles ? targetDir : "",
              title,
            }),
          });
          closeForkModal();
          await navigateToSession(result.childSessionId);
        } catch (err) {
          setError(err?.message || String(err));
        } finally {
          setBusy(false);
        }
      };

      const onApplyCherryPick = async () => {
        if (!pickData || busy) return;
        const files = Object.keys(selectedFiles).filter((p) => selectedFiles[p]);
        if (!files.length) {
          setError("请至少勾选一个要挑回原目录的文件");
          return;
        }
        setBusy(true);
        setError("");
        setNotice("");
        try {
          const res = await apiJson("/dsh-forktrace/cherry-pick", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              childSessionId: pickData.childSessionId,
              files,
              expectedSourceHashes: pickData.expectedSourceHashes,
              overwriteConflicts,
            }),
          });
          const largeBackupCount = res.largeSafetyManifests
            ? Object.keys(res.largeSafetyManifests).length
            : 0;
          setNotice(
            res.appliedFiles?.length
              ? `已安全合回 ${res.appliedFiles.length} 个文件到原目录（原目录已自动存安全备份 ${res.safetyNodeId || "-"}${largeBackupCount > 0 ? `，含 ${largeBackupCount} 个大文件分块备份` : ""}）`
              : res.note || "无需写入",
          );
          await loadCherryPick(pickData.childSessionId, true);
        } catch (err) {
          setError(err?.message || String(err));
        } finally {
          setBusy(false);
        }
      };

      const onUndoCherryPick = async () => {
        if (!pickData?.lastUndoableOp || busy) return;
        setBusy(true);
        setError("");
        setNotice("");
        try {
          const res = await apiJson("/dsh-forktrace/cherry-pick/undo", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              childSessionId: pickData.childSessionId,
              txId: pickData.lastUndoableOp.txId,
              force: forceUndo,
            }),
          });
          setUndoConflictSeen(false);
          setForceUndo(false);
          setNotice(
            `已撤销来自「${res.branchName}」的合回，精确回退 ${res.undoneFiles?.length || 0} 个文件到合回前状态`,
          );
          await loadCherryPick(pickData.childSessionId, true);
        } catch (err) {
          const msg = err?.message || String(err);
          if (msg.includes("ERR_UNDO_CONFLICT")) {
            setUndoConflictSeen(true);
          }
          setError(msg);
        } finally {
          setBusy(false);
        }
      };

      const onCompact = async () => {
        setBusy(true);
        setError("");
        setNotice("");
        try {
          const res = await apiJson("/dsh-forktrace/compact", { method: "POST" });
          if (res.reason === "write-in-progress") {
            setNotice("快照或归档正在写入分块池，已自动延后本次清理以保护进行中的快照数据");
            await loadStorage();
            return;
          }
          let gitMsg;
          if (res.skipped) {
            gitMsg = `普通 Git 快照池已是紧凑状态（${formatBytes(res.afterBytes)}，已跳过冗余重打包）`;
          } else if (res.rolledBackRepack) {
            gitMsg = `普通 Git 快照池已保留更紧凑原包（${formatBytes(res.afterBytes)}）`;
          } else if ((res.deltaBytes || 0) > 0) {
            gitMsg = `普通 Git 快照池：${formatBytes(res.beforeBytes)} → ${formatBytes(res.afterBytes)}（索引微增 +${formatBytes(res.deltaBytes)}）`;
          } else {
            gitMsg = `普通 Git 快照池：扫描 ${res.reposCompacted} 仓，${formatBytes(res.beforeBytes)} → ${formatBytes(res.afterBytes)}（节省 ${formatBytes(res.savedBytes)} / ${res.savedPercent}%）`;
          }
          const lg = res.largeGc || {};
          const lgParts = [];
          if (lg.skipped) {
            lgParts.push(lg.reason === "unreadable-manifest"
              ? "有快照清单缺失或损坏，已跳过清理。请运行全仓完整性检查"
              : "正在写入，已跳过清理");
          }
          if (lg.removedChunks > 0 || lg.removedManifests > 0) {
            lgParts.push(`GC 清理 ${lg.removedChunks} 块释放 ${formatBytes(lg.bytesFreed)}`);
          }
          if (lg.recompressedChunks > 0) {
            lgParts.push(`冷块重压缩 ${lg.recompressedChunks} 块省 ${formatBytes(lg.recompressedSavedBytes)}`);
          } else if (lg.skippedColdChunks > 0) {
            lgParts.push(`已跳过 ${lg.skippedColdChunks} 个已压缩冷块`);
          }
          const lgMsg = lgParts.length ? `；大文件分块池：${lgParts.join("，")}` : "；大文件分块池无孤立分块";
          setNotice(gitMsg + lgMsg);
          await loadStorage();
        } catch (err) {
          setError(err?.message || String(err));
        } finally {
          setBusy(false);
        }
      };

      const onHealthCheck = async () => {
        setBusy(true);
        setError("");
        setNotice("");
        try {
          const res = await apiJson("/dsh-forktrace/health");
          if (res.healthy && res.staleCacheEntries?.length) {
            setNotice(`历史快照校验通过，另有 ${res.staleCacheEntries.length} 条可重建的大文件缓存失效（${res.staleCacheEntries.slice(0, 3).join("、")}）。执行 Delta 压缩可清理这些缓存。`);
          } else if (res.healthy) {
            setNotice(
              `全仓完整性检查通过：已校验 ${res.checkedCommits} 个 Git 快照提交、${res.checkedManifests} 个大文件分块清单，0 损坏`,
            );
          } else {
            setError(
              `检测到 ${res.issues?.length || 1} 处快照异常：${res.issues?.map((i) => i.error).join("；")}`,
            );
          }
        } catch (err) {
          setError(err?.message || String(err));
        } finally {
          setBusy(false);
        }
      };

      const onResolveRepairTx = async (txId, action = "acknowledge") => {
        if (!txId || busy) return;
        setBusy(true);
        setError("");
        setNotice("");
        try {
          const res = await apiJson("/dsh-forktrace/cherry-pick/resolve", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ txId, action }),
          });
          if (action === "restore_originals") {
            setNotice(
              `已自动恢复 ${res.restoredPaths?.length || 0} 个原路径文件并清理 ${res.cleanedArtifacts?.length || 0} 个暂存文件（${txId}）`,
            );
          } else {
            setNotice(`已确认并清除中断事务提示（${txId}）`);
          }
          await loadStorage();
        } catch (err) {
          setError(err?.message || String(err));
        } finally {
          setBusy(false);
        }
      };

      const onRequestPrunePreview = async () => {
        if (busy) return;
        setBusy(true);
        setError("");
        setNotice("");
        try {
          const res = await apiJson("/dsh-forktrace/branches/prune", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ dryRun: true }),
          });
          if (!res.candidates?.length) {
            setNotice("当前没有可清理的失效分支记录");
            setPrunePreview(null);
          } else {
            setPrunePreview(res);
          }
        } catch (err) {
          setError(err?.message || String(err));
        } finally {
          setBusy(false);
        }
      };

      const onConfirmPruneBrokenBranches = async () => {
        setBusy(true);
        setError("");
        setNotice("");
        try {
          const res = await apiJson("/dsh-forktrace/branches/prune", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ dryRun: false }),
          });
          setPrunePreview(null);
          setNotice(
            `已清理 ${res.removedCount} 条失效分支索引记录（对话历史与共享池引用快照均已安全保留）`,
          );
          await loadStorage();
        } catch (err) {
          setError(err?.message || String(err));
        } finally {
          setBusy(false);
        }
      };

      const onRebuildBranch = async (branch) => {
        setBusy(true);
        setError("");
        setNotice("");
        try {
          const res = await apiJson("/dsh-forktrace/branches/rebuild", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ childSessionId: branch.child_session_id }),
          });
          setNotice(
            `已从快照成功重建分支「${res.branchName}」（还原 ${res.restoredFiles} 个文件 → ${res.targetCwd}）`,
          );
          await loadStorage();
        } catch (err) {
          setError(err?.message || String(err));
        } finally {
          setBusy(false);
        }
      };

      const onFreezeOrThaw = async (branch) => {
        setBusy(true);
        setError("");
        setNotice("");
        const isFrozen = branch.status === "frozen";
        try {
          const res = await apiJson(
            isFrozen ? "/dsh-forktrace/thaw" : "/dsh-forktrace/freeze",
            {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ childSessionId: branch.child_session_id }),
            },
          );
          setNotice(
            isFrozen
              ? `已恢复分支「${branch.branch_name}」的 ${res.restoredFiles} 个文件到工作目录`
              : `已归档分支「${branch.branch_name}」，释放 ${formatBytes(res.bytesReclaimed)} 磁盘空间（仍可直接挑回好代码）` +
                (res.oversizedFiles?.length ? `，${res.oversizedFiles.length} 个超限文件保留在目录中` : ""),
          );
          await loadStorage();
        } catch (err) {
          setError(err?.message || String(err));
        } finally {
          setBusy(false);
        }
      };

      const pickCandidates = (() => {
        const seenIds = new Set();
        const list = [];
        for (const row of [info?.origin, ...(info?.existingForks || [])]) {
          if (
            row?.child_session_id &&
            !row.issue &&
            row.snapshot_mode !== "memory-only" &&
            !seenIds.has(row.child_session_id)
          ) {
            seenIds.add(row.child_session_id);
            list.push(row);
          }
        }
        return list;
      })();
      const hasPickCandidate = Boolean(pickTargetId || pickCandidates.length > 0);

      const dialog = h(
        "div",
        {
          className: "ft-dsh-backdrop",
          onMouseDown: (e) => {
            if (e.target === e.currentTarget && !busy) closeForkModal();
          },
        },
        h(
          "div",
          { className: "ft-dsh-dialog" },
          h(
            "div",
            { className: "ft-dsh-head" },
            h(
              "div",
              { className: "ft-dsh-title" },
              h(BranchIcon, { size: 17 }),
              "ForkTrace 对话与文件分支",
            ),
            h(
              "button",
              {
                type: "button",
                className: "ft-dsh-close",
                "aria-label": "关闭",
                disabled: busy,
                onClick: closeForkModal,
              },
              "×",
            ),
          ),
          h(
            "div",
            { className: "ft-dsh-tabs" },
            h(
              "button",
              {
                type: "button",
                className: "ft-dsh-tab" + (tab === "fork" ? " ft-dsh-tab-active" : ""),
                onClick: () => switchTab("fork"),
              },
              "新建分支",
            ),
            h(
              "button",
              {
                type: "button",
                className: "ft-dsh-tab" + (tab === "pick" ? " ft-dsh-tab-active" : ""),
                onClick: () => switchTab("pick"),
              },
              "挑回好代码",
            ),
            h(
              "button",
              {
                type: "button",
                className: "ft-dsh-tab" + (tab === "storage" ? " ft-dsh-tab-active" : ""),
                onClick: () => switchTab("storage"),
              },
              "省空间与分支管理",
            ),
          ),
          error ? h("div", { className: "ft-dsh-err" }, error) : null,
          notice ? h("div", { className: "ft-dsh-ok" }, notice) : null,

          // TAB 1: FORK
          tab === "fork"
            ? h(
                "form",
                { onSubmit: onSubmitFork },
                info?.origin
                  ? h(
                      "div",
                      { className: "ft-dsh-banner" },
                      h(
                        "span",
                        null,
                        `当前处于分支「${info.origin.branch_name}」（源自第 ${info.origin.parent_turn ?? "?"} 轮）`,
                      ),
                      h(
                        "div",
                        { className: "ft-dsh-row-actions" },
                        !info.origin.issue && info.origin.snapshot_mode !== "memory-only"
                          ? h(
                              "button",
                              {
                                type: "button",
                                className: "ft-dsh-btn ft-dsh-btn-sm ft-dsh-btn-primary",
                                onClick: () => switchTab("pick", info.origin.child_session_id),
                              },
                              "挑回好代码",
                            )
                          : null,
                        h(
                          "button",
                          {
                            type: "button",
                            className: "ft-dsh-btn ft-dsh-btn-sm",
                            onClick: () => {
                              closeForkModal();
                              navigateToSession(info.origin.parent_session_id);
                            },
                          },
                          "返回原对话",
                        ),
                      ),
                    )
                  : null,
                loading
                  ? h("div", { className: "ft-dsh-meta" }, "正在读取该轮对话节点与文件快照状态…")
                  : info
                    ? h(
                        React.Fragment,
                        null,
                        h(
                          "div",
                          { className: "ft-dsh-meta" },
                          h(
                            "div",
                            null,
                            h("strong", null, `第 ${info.turn} 轮`),
                            ` · 事件边界 #${info.boundarySeq}`,
                            info.cwd ? ` · 目录：${info.cwd}` : "",
                          ),
                          info.assistantSnippet
                            ? h("div", { className: "ft-dsh-snippet" }, "回复摘要：" + info.assistantSnippet)
                            : null,
                          info.canCopyFiles
                            ? info.snapshot?.consistency === "dirty" || info.snapshot?.match === "prior-snapshot" || (!info.snapshot && !info.isLatestTurn)
                              ? h("div", { className: "ft-dsh-badge ft-dsh-badge-warn" },
                                  "未确认本轮文件版本（有并发修改或缺少精确快照），只能分叉对话记忆")
                              : info.snapshot
                              ? h(
                                  React.Fragment,
                                  null,
                                  h(
                                    "div",
                                    { className: "ft-dsh-badge ft-dsh-badge-ok" },
                                    `已命中该轮历史文件快照 (${info.snapshot.nodeId})${
                                      info.snapshot.largeFilesCount > 0
                                        ? `（含 ${info.snapshot.largeFilesCount} 个大文件，共 ${formatBytes(info.snapshot.largeFilesBytes)}）`
                                        : ""
                                    }`,
                                  ),
                                  info.snapshot.consistency === "retried"
                                    ? h(
                                        "div",
                                        { className: "ft-dsh-badge ft-dsh-badge-warn", style: { marginLeft: 6 } },
                                        "捕获期间有文件变化，已重试。文件可能晚于本轮结束时间。",
                                      )
                                    : null,
                                )
                              : h(
                                  "div",
                                  { className: "ft-dsh-badge ft-dsh-badge-warn" },
                                  "无本轮历史快照。勾选搬运文件后将使用当前目录内容。",
                                )
                            : h(
                                "div",
                                { className: "ft-dsh-badge ft-dsh-badge-warn" },
                                "当前对话未绑定具体项目目录 · 仅分叉对话记忆",
                              ),
                        ),
                        h(
                          "div",
                          { className: "ft-dsh-field" },
                          h("label", { className: "ft-dsh-label" }, "分支名称"),
                          h("input", {
                            className: "ft-dsh-input",
                            type: "text",
                            value: branchName,
                            onChange: onBranchInput,
                            placeholder: "例如 fix-auth-v2",
                            disabled: busy,
                          }),
                        ),
                        h(
                          "label",
                          { className: "ft-dsh-check" },
                          h("input", {
                            type: "checkbox",
                            checked: copyFiles,
                            disabled: busy || !info.canCopyFiles || info.snapshot?.consistency === "dirty" || info.snapshot?.match === "prior-snapshot" || (!info.snapshot && !info.isLatestTurn),
                            onChange: (e) => setCopyFiles(e.target.checked),
                          }),
                          h(
                            "span",
                            null,
                            "同时将文件搬运到独立分支目录（共享增量快照池去重，随时可归档释放磁盘空间）",
                          ),
                        ),
                        copyFiles && info.canCopyFiles
                          ? h(
                              "div",
                              { className: "ft-dsh-field" },
                              h("label", { className: "ft-dsh-label" }, "新分支工作目录"),
                              h("input", {
                                className: "ft-dsh-input ft-dsh-input-mono",
                                type: "text",
                                value: targetDir,
                                onChange: (e) => {
                                  setTargetTouched(true);
                                  setTargetDir(e.target.value);
                                },
                                disabled: busy,
                              }),
                              h(
                                "div",
                                { className: "ft-dsh-hint" },
                                "支持最大 1 GB 大文件 FastCDC 流式分块回溯，自动跳过 >1 GB 文件、.git、node_modules 与 .env/密钥；原目录文件零改动。",
                              ),
                            )
                          : null,
                        h(
                          "div",
                          { className: "ft-dsh-field" },
                          h("label", { className: "ft-dsh-label" }, "新对话标题（可选）"),
                          h("input", {
                            className: "ft-dsh-input",
                            type: "text",
                            value: title,
                            onChange: (e) => setTitle(e.target.value),
                            placeholder: `[分支:${branchName || "fork"}] ${info.title || "原对话"}`,
                            disabled: busy,
                          }),
                        ),
                        Array.isArray(info.existingForks) && info.existingForks.length > 0
                          ? h(
                              "div",
                              { className: "ft-dsh-list" },
                              h("div", { className: "ft-dsh-label" }, `此对话已有 ${info.existingForks.length} 个分支`),
                              ...info.existingForks.slice(0, 5).map((item) =>
                                h(
                                  "div",
                                  { key: item.child_session_id, className: "ft-dsh-row" },
                                  h(
                                    "span",
                                    null,
                                    `${item.branch_name} · 第 ${item.parent_turn ?? "?"} 轮 · ${
                                      item.issue || (item.status === "frozen"
                                        ? "已归档(省空间)"
                                        : formatBytes(item.currentDiskBytes))
                                    }`,
                                  ),
                                  h(
                                    "div",
                                    { className: "ft-dsh-row-actions" },
                                    !item.issue && item.snapshot_mode !== "memory-only"
                                      ? h(
                                          "button",
                                          {
                                            type: "button",
                                            className: "ft-dsh-btn ft-dsh-btn-sm",
                                            onClick: () => switchTab("pick", item.child_session_id),
                                          },
                                          "挑回代码",
                                        )
                                      : null,
                                    h(
                                      "button",
                                      {
                                        type: "button",
                                        className: "ft-dsh-btn ft-dsh-btn-sm",
                                        onClick: () => {
                                          closeForkModal();
                                          navigateToSession(item.child_session_id);
                                        },
                                      },
                                      "打开",
                                    ),
                                  ),
                                ),
                              ),
                            )
                          : null,
                      )
                    : null,
                h(
                  "div",
                  { className: "ft-dsh-footer" },
                  h(
                    "button",
                    { type: "button", className: "ft-dsh-btn", disabled: busy, onClick: closeForkModal },
                    "取消",
                  ),
                  h(
                    "button",
                    {
                      type: "submit",
                      className: "ft-dsh-btn ft-dsh-btn-primary",
                      disabled: busy || loading || !info,
                    },
                    busy ? "正在创建分支…" : "创建分支并进入新对话",
                  ),
                ),
              )
            : null,

          // TAB 2: CHERRY-PICK GOOD CODE BACK TO SOURCE
          tab === "pick"
            ? h(
                "div",
                null,
                !hasPickCandidate && !pickData
                  ? h(
                      "div",
                      { className: "ft-dsh-meta" },
                      "当前对话没有可挑回的文件分支。请在「省空间与分支管理」查看目录状态或选择其他分支。",
                    )
                  : busy && !pickData
                    ? h("div", { className: "ft-dsh-meta" }, "正在计算分支改动与冲突检测…")
                    : pickData
                      ? h(
                          React.Fragment,
                          null,
                          h(
                            "div",
                            { className: "ft-dsh-meta" },
                            pickCandidates.length > 1
                              ? h(
                                  "div",
                                  { style: { marginBottom: 8 } },
                                  h(
                                    "label",
                                    { className: "ft-dsh-label" },
                                    `切换要挑回的分支（本会话共 ${pickCandidates.length} 个可用分支）`,
                                  ),
                                  h(
                                    "select",
                                    {
                                      className: "ft-dsh-input",
                                      disabled: busy,
                                      value: pickData.childSessionId || pickTargetId,
                                      onChange: (e) => {
                                        const nextId = e.target.value;
                                        setPickTargetId(nextId);
                                        loadCherryPick(nextId);
                                      },
                                    },
                                    ...pickCandidates.map((c) =>
                                      h(
                                        "option",
                                        { key: c.child_session_id, value: c.child_session_id },
                                        `${c.branch_name} · 第 ${c.parent_turn ?? "?"} 轮${
                                          c.status === "frozen" ? "（已归档）" : ""
                                        }${c.created_at ? " · " + formatShortTime(c.created_at) : ""}`,
                                      ),
                                    ),
                                  ),
                                )
                              : null,
                            h(
                              "div",
                              null,
                              h("strong", null, `分支「${pickData.branchName}」`),
                              ` → 合回原目录：${pickData.sourceCwd}`,
                            ),
                            h(
                              "div",
                              {
                                className:
                                  "ft-dsh-badge " +
                                  (pickData.branchStatus === "frozen"
                                    ? "ft-dsh-badge-info"
                                    : "ft-dsh-badge-ok"),
                              },
                              pickData.branchStatus === "frozen"
                                ? "直接从归档压缩快照读取，无需解压整个目录"
                                : "仅显示分支内相对分叉基线实际改动的文件",
                            ),
                          ),
                          pickData.lastUndoableOp
                            ? h(
                                "div",
                                { className: "ft-dsh-banner" },
                                h(
                                  "div",
                                  null,
                                  `可撤销上次合回：来自「${pickData.lastUndoableOp.branchName}」（${pickData.lastUndoableOp.filesCount} 个文件）`,
                                  undoConflictSeen
                                    ? h(
                                        "label",
                                        { className: "ft-dsh-check", style: { margin: "6px 0 0" } },
                                        h("input", {
                                          type: "checkbox",
                                          checked: forceUndo,
                                          onChange: (e) => setForceUndo(e.target.checked),
                                        }),
                                        h("span", null, "确认强制撤销（覆盖合回后对这些文件的手动修改）"),
                                      )
                                    : null,
                                ),
                                h(
                                  "button",
                                  {
                                    type: "button",
                                    className: "ft-dsh-btn ft-dsh-btn-sm",
                                    disabled: busy,
                                    onClick: onUndoCherryPick,
                                  },
                                  "撤销上一次合回",
                                ),
                              )
                            : null,
                          pickData.oversizedFiles?.length
                            ? h("div", { className: "ft-dsh-meta" },
                                "以下文件因忽略规则或超出 1 GB 上限已跳过，不会删除原目录文件：" +
                                pickData.oversizedFiles.slice(0, 8).map(f => f.relPath).join("、") +
                                (pickData.oversizedFiles.length > 8 ? ` 等 ${pickData.oversizedFiles.length} 项` : ""))
                            : null,
                          pickData.files.some((f) => f.kind === "deleted" && !f.alreadyApplied)
                            ? h("div", { className: "ft-dsh-hint", style: { marginBottom: 8 } },
                                "安全保护：「删除」类改动默认不勾选，确认需要同步删除原目录对应文件后再手动勾选。")
                            : null,
                          pickData.files.length === 0
                            ? h("div", { className: "ft-dsh-meta" }, "当前没有可挑回的文件改动。")
                            : h(
                                React.Fragment,
                                null,
                                ...pickData.files.map((f) =>
                                  h(
                                    "div",
                                    { key: f.path, className: "ft-dsh-file-card" },
                                    h(
                                      "div",
                                      {
                                        style: {
                                          display: "flex",
                                          alignItems: "center",
                                          justifyContent: "space-between",
                                          gap: 8,
                                        },
                                      },
                                      h(
                                        "label",
                                        {
                                          style: {
                                            display: "flex",
                                            alignItems: "center",
                                            gap: 7,
                                            cursor: f.alreadyApplied ? "default" : "pointer",
                                          },
                                        },
                                        h("input", {
                                          type: "checkbox",
                                          disabled: f.alreadyApplied || busy,
                                          checked: Boolean(selectedFiles[f.path]),
                                          onChange: (e) =>
                                            setSelectedFiles((prev) => ({
                                              ...prev,
                                              [f.path]: e.target.checked,
                                            })),
                                        }),
                                        h("span", { className: "ft-dsh-input-mono" }, f.path),
                                        h(
                                          "span",
                                          {
                                            className:
                                              "ft-dsh-badge " +
                                              (f.conflict
                                                ? "ft-dsh-badge-warn"
                                                : f.alreadyApplied
                                                  ? "ft-dsh-badge-info"
                                                  : "ft-dsh-badge-ok"),
                                            style: { marginTop: 0 },
                                          },
                                          f.alreadyApplied
                                            ? "已一致"
                                            : f.sourceIgnored
                                              ? "冲突(原目录已忽略)"
                                              : f.conflict
                                                ? "冲突(原目录也改过)"
                                                : f.kind === "added"
                                                  ? "新增"
                                                  : f.kind === "deleted"
                                                    ? "删除"
                                                    : "修改",
                                        ),
                                        f.large
                                          ? h(
                                              "span",
                                              {
                                                className: "ft-dsh-badge ft-dsh-badge-info",
                                                style: { marginTop: 0 },
                                              },
                                              f.bytes > 0
                                                ? `大文件 · ${formatBytes(f.bytes)}`
                                                : "大文件",
                                            )
                                          : null,
                                      ),
                                      h(
                                        "button",
                                        {
                                          type: "button",
                                          className: "ft-dsh-btn ft-dsh-btn-sm",
                                          onClick: () =>
                                            setExpandedDiff((prev) => ({
                                              ...prev,
                                              [f.path]: !prev[f.path],
                                            })),
                                        },
                                        expandedDiff[f.path] ? "收起差异" : "看差异",
                                      ),
                                    ),
                                    expandedDiff[f.path]
                                      ? h("pre", { className: "ft-dsh-diff" }, f.diff || "(无文本差异)")
                                      : null,
                                  ),
                                ),
                                pickData.files.some((f) => f.conflict && selectedFiles[f.path])
                                  ? h(
                                      "label",
                                      { className: "ft-dsh-check" },
                                      h("input", {
                                        type: "checkbox",
                                        checked: overwriteConflicts,
                                        onChange: (e) => setOverwriteConflicts(e.target.checked),
                                      }),
                                      h(
                                        "span",
                                        null,
                                        "确认覆盖冲突文件（写入前会自动为原目录保存安全快照备份）",
                                      ),
                                    )
                                  : null,
                              ),
                          h(
                            "div",
                            { className: "ft-dsh-footer" },
                            h(
                              "button",
                              {
                                type: "button",
                                className: "ft-dsh-btn",
                                disabled: busy,
                                onClick: () => loadCherryPick(pickData.childSessionId),
                              },
                              "刷新差异",
                            ),
                            h(
                              "button",
                              {
                                type: "button",
                                className: "ft-dsh-btn ft-dsh-btn-primary",
                                disabled:
                                  busy ||
                                  !Object.keys(selectedFiles).some((k) => selectedFiles[k]),
                                onClick: onApplyCherryPick,
                              },
                              busy ? "正在合回…" : "安全合回选中文件到原目录",
                            ),
                          ),
                        )
                      : null,
              )
            : null,

          // TAB 3: STORAGE DEDUP & BRANCH FREEZE/THAW
          tab === "storage"
            ? h(
                "div",
                null,
                storage
                  ? (() => {
                      const isCurrentSessionBranch = (b) =>
                        Boolean(
                          state.sessionId &&
                            (b.parent_session_id === state.sessionId ||
                              b.child_session_id === state.sessionId),
                        );
                      const sortCurrentFirst = (arr) =>
                        [...arr].sort((a, b) => {
                          const ca = isCurrentSessionBranch(a) ? 1 : 0;
                          const cb = isCurrentSessionBranch(b) ? 1 : 0;
                          if (ca !== cb) return cb - ca;
                          return Number(b.created_at || 0) - Number(a.created_at || 0);
                        });
                      const healthyBranches = sortCurrentFirst(
                        (storage.branches || []).filter((b) => !b.issue),
                      );
                      const brokenBranches = sortCurrentFirst([
                        ...(storage.branches || []).filter((b) => Boolean(b.issue)),
                        ...(storage.supersededBranches || []),
                      ]);
                      const formatBranchMeta = (b) => {
                        const parts = [];
                        if (b.parent_turn != null) parts.push(`源自第 ${b.parent_turn} 轮`);
                        const t = formatShortTime(b.created_at);
                        if (t) parts.push(t);
                        const dirShort = shortDirLabel(b.target_cwd);
                        if (dirShort && b.snapshot_mode !== "memory-only") parts.push(dirShort);
                        return parts.join(" · ");
                      };
                      return h(
                        React.Fragment,
                        null,
                        ...(storage.repairTransactions || []).map(op =>
                          h(
                            "div",
                            {
                              className: "ft-dsh-err",
                              key: op.txId,
                              style: {
                                display: "flex",
                                alignItems: "center",
                                justifyContent: "space-between",
                                gap: 10,
                                flexWrap: "wrap",
                              },
                            },
                            h(
                              "span",
                              { style: { flex: "1 1 320px" } },
                              "分支「" +
                                op.branchName +
                                "」合回或撤销中断。目录：" +
                                op.sourceCwd +
                                (Array.isArray(op.artifacts) && op.artifacts.length > 0
                                  ? "（" +
                                    op.artifacts
                                      .slice(0, 3)
                                      .map((a) =>
                                        a.backupFile
                                          ? `${a.backupFile} → ${a.path}${a.destMissing ? "[原路径暂空]" : ""}`
                                          : a.path,
                                      )
                                      .join("；") +
                                    "）"
                                  : "") +
                                "。操作编号 " +
                                op.txId,
                            ),
                            h(
                              "div",
                              { className: "ft-dsh-row-actions" },
                              Array.isArray(op.artifacts) &&
                                op.artifacts.some((a) => a.backupFile || a.stageFile)
                                ? h(
                                    "button",
                                    {
                                      type: "button",
                                      className: "ft-dsh-btn ft-dsh-btn-sm ft-dsh-btn-primary",
                                      disabled: busy,
                                      onClick: () => onResolveRepairTx(op.txId, "restore_originals"),
                                    },
                                    "一键恢复原文件并清理暂存",
                                  )
                                : null,
                              h(
                                "button",
                                {
                                  type: "button",
                                  className: "ft-dsh-btn ft-dsh-btn-sm",
                                  disabled: busy,
                                  onClick: () => onResolveRepairTx(op.txId, "acknowledge"),
                                },
                                "已手动核对，清除提示",
                              ),
                            ),
                          )
                        ),
                        h(
                          "div",
                          { className: "ft-dsh-stats" },
                          h(
                            "div",
                            { className: "ft-dsh-stat" },
                            h("div", { className: "ft-dsh-stat-k" }, "活跃分支占用"),
                            h("div", { className: "ft-dsh-stat-v" }, formatBytes(storage.activeBranchesBytes)),
                          ),
                          h(
                            "div",
                            { className: "ft-dsh-stat" },
                            h("div", { className: "ft-dsh-stat-k" }, "已归档目录残留"),
                            h("div", { className: "ft-dsh-stat-v" }, formatBytes(storage.frozenResidualBytes || 0)),
                          ),
                          h(
                            "div",
                            { className: "ft-dsh-stat" },
                            h("div", { className: "ft-dsh-stat-k" }, "普通增量快照池"),
                            h(
                              "div",
                              { className: "ft-dsh-stat-v" },
                              formatBytes(storage.gitPoolBytes ?? storage.pool?.totalSnapshotBytes),
                            ),
                          ),
                          h(
                            "div",
                            { className: "ft-dsh-stat" },
                            h("div", { className: "ft-dsh-stat-k" }, "大文件共享分块池"),
                            h(
                              "div",
                              { className: "ft-dsh-stat-v" },
                              formatBytes(storage.largePoolBytes ?? storage.largePool?.physicalBytes),
                            ),
                          ),
                          h(
                            "div",
                            { className: "ft-dsh-stat" },
                            h("div", { className: "ft-dsh-stat-k" }, "归档已释放空间"),
                            h("div", { className: "ft-dsh-stat-v" }, formatBytes(storage.reclaimedBytes)),
                          ),
                          h(
                            "div",
                            { className: "ft-dsh-stat" },
                            h("div", { className: "ft-dsh-stat-k" }, "当前总占用"),
                            h(
                              "div",
                              { className: "ft-dsh-stat-v" },
                              formatBytes(
                                storage.currentTotalDiskBytes ??
                                  ((storage.activeBranchesBytes || 0) +
                                    (storage.frozenResidualBytes || 0) +
                                    (storage.totalPoolBytes || 0)),
                              ),
                            ),
                          ),
                        ),
                        h(
                          "div",
                          { className: "ft-dsh-meta" },
                          h(
                            "div",
                            {
                              style: {
                                display: "flex",
                                alignItems: "center",
                                justifyContent: "space-between",
                                gap: 8,
                                flexWrap: "wrap",
                              },
                            },
                            h(
                              "span",
                              null,
                              `内核 CoW 零拷贝：${storage.cowSupported ? "已启用" : "NTFS 模式（共享增量池去重）"} · 松散对象：${storage.pool?.looseObjects ?? 0}`,
                            ),
                            h(
                              "div",
                              { className: "ft-dsh-row-actions" },
                              h(
                                "button",
                                {
                                  type: "button",
                                  className: "ft-dsh-btn ft-dsh-btn-sm",
                                  disabled: busy,
                                  onClick: onHealthCheck,
                                },
                                "完整性检查",
                              ),
                              h(
                                "button",
                                {
                                  type: "button",
                                  className: "ft-dsh-btn ft-dsh-btn-sm ft-dsh-btn-primary",
                                  disabled: busy,
                                  onClick: onCompact,
                                },
                                busy ? "处理中…" : "立即 Delta 压缩",
                              ),
                            ),
                          ),
                          storage.largePool
                            ? h(
                                "div",
                                { className: "ft-dsh-hint", style: { marginTop: 6 } },
                                `大文件流式分块池（5 MB–${formatBytes(storage.largePool.maxFileSizeBytes || 1073741824)}）：实占 ${formatBytes(storage.largePool.physicalBytes)} · 逻辑 ${formatBytes(storage.largePool.logicalBytes)} · 去重 ${storage.largePool.dedupPercent}% · ${storage.largePool.chunkCount} 块${storage.largePool.zstdEnabled ? " · zstd" : ""}`,
                              )
                            : null,
                        ),
                        healthyBranches.length
                          ? h(
                              "div",
                              null,
                              ...healthyBranches.map((b) =>
                                h(
                                  "div",
                                  {
                                    key: b.child_session_id,
                                    className: "ft-dsh-row",
                                    title: b.target_cwd || "",
                                  },
                                  h(
                                    "div",
                                    null,
                                    h(
                                      "div",
                                      { style: { display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" } },
                                      h("strong", null, b.branch_name),
                                      isCurrentSessionBranch(b)
                                        ? h(
                                            "span",
                                            {
                                              className: "ft-dsh-badge ft-dsh-badge-info",
                                              style: { marginTop: 0, padding: "1px 6px", fontSize: 10.5 },
                                            },
                                            "当前对话",
                                          )
                                        : null,
                                    ),
                                    h(
                                      "div",
                                      { className: "ft-dsh-hint" },
                                      (b.snapshot_mode === "memory-only"
                                        ? "仅记忆分叉"
                                        : b.status === "frozen"
                                          ? `已归档（省下 ${formatBytes(b.frozen_reclaimed_bytes)}${
                                              (b.frozenResidualBytes || 0) > 4096
                                                ? ` · 目录残留 ${formatBytes(b.frozenResidualBytes)}`
                                                : ""
                                            }）· 仍可挑回代码`
                                          : `活跃 · 占用 ${formatBytes(b.currentDiskBytes)}`) +
                                        (formatBranchMeta(b) ? ` · ${formatBranchMeta(b)}` : ""),
                                    ),
                                  ),
                                  h(
                                    "div",
                                    { className: "ft-dsh-row-actions" },
                                    b.snapshot_mode !== "memory-only"
                                      ? h(
                                          "button",
                                          {
                                            type: "button",
                                            className: "ft-dsh-btn ft-dsh-btn-sm",
                                            disabled: busy,
                                            onClick: () => switchTab("pick", b.child_session_id),
                                          },
                                          "挑回",
                                        )
                                      : null,
                                    b.snapshot_mode !== "memory-only"
                                      ? h(
                                          "button",
                                          {
                                            type: "button",
                                            className: "ft-dsh-btn ft-dsh-btn-sm",
                                            disabled: busy,
                                            onClick: () => onFreezeOrThaw(b),
                                          },
                                          b.status === "frozen" ? "恢复目录" : "归档省空间",
                                        )
                                      : null,
                                    h(
                                      "button",
                                      {
                                        type: "button",
                                        className: "ft-dsh-btn ft-dsh-btn-sm",
                                        onClick: () => {
                                          closeForkModal();
                                          navigateToSession(b.child_session_id);
                                        },
                                      },
                                      "打开",
                                    ),
                                  ),
                                ),
                              ),
                            )
                          : !brokenBranches.length
                            ? h("div", { className: "ft-dsh-meta" }, "暂无已创建的分支记录。")
                            : null,
                        brokenBranches.length > 0
                          ? h(
                              "div",
                              { className: "ft-dsh-list" },
                              h(
                                "div",
                                {
                                  style: {
                                    display: "flex",
                                    alignItems: "center",
                                    justifyContent: "space-between",
                                    gap: 8,
                                    marginBottom: 6,
                                  },
                                },
                                h(
                                  "button",
                                  {
                                    type: "button",
                                    className: "ft-dsh-btn ft-dsh-btn-sm",
                                    onClick: () => setShowBrokenBranches((v) => !v),
                                  },
                                  `${showBrokenBranches ? "收起" : "展开"} ${brokenBranches.length} 条失效/目录丢失记录`,
                                ),
                                h(
                                  "button",
                                  {
                                    type: "button",
                                    className: "ft-dsh-btn ft-dsh-btn-sm",
                                    disabled: busy,
                                    onClick: onRequestPrunePreview,
                                  },
                                  "清理失效记录",
                                ),
                              ),
                              prunePreview && prunePreview.candidates?.length
                                ? h(
                                    "div",
                                    { className: "ft-dsh-banner", style: { marginBottom: 8 } },
                                    h(
                                      "span",
                                      { style: { flex: "1 1 280px" } },
                                      `确认移除 ${prunePreview.candidates.length} 条失效分支索引？（其中 ${
                                        prunePreview.candidates.filter((c) => c.canRebuildFromSnapshot).length
                                      } 条仍可从快照重建；不会删除对话记录与共享池快照）`,
                                    ),
                                    h(
                                      "div",
                                      { className: "ft-dsh-row-actions" },
                                      h(
                                        "button",
                                        {
                                          type: "button",
                                          className: "ft-dsh-btn ft-dsh-btn-sm ft-dsh-btn-primary",
                                          disabled: busy,
                                          onClick: onConfirmPruneBrokenBranches,
                                        },
                                        "确认清理",
                                      ),
                                      h(
                                        "button",
                                        {
                                          type: "button",
                                          className: "ft-dsh-btn ft-dsh-btn-sm",
                                          disabled: busy,
                                          onClick: () => setPrunePreview(null),
                                        },
                                        "取消",
                                      ),
                                    ),
                                  )
                                : null,
                              h(
                                "div",
                                { className: "ft-dsh-hint", style: { marginBottom: 6 } },
                                "清理仅移除分支索引，不会删除对话记录与其他分支仍在引用的共享快照。",
                              ),
                              showBrokenBranches
                                ? h(
                                    "div",
                                    null,
                                    ...brokenBranches.map((b) =>
                                      h(
                                        "div",
                                        {
                                          key: b.child_session_id,
                                          className: "ft-dsh-row",
                                          title: b.target_cwd || "",
                                        },
                                        h(
                                          "div",
                                          null,
                                          h(
                                            "div",
                                            { style: { display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" } },
                                            h("strong", null, b.branch_name),
                                            isCurrentSessionBranch(b)
                                              ? h(
                                                  "span",
                                                  {
                                                    className: "ft-dsh-badge ft-dsh-badge-info",
                                                    style: { marginTop: 0, padding: "1px 6px", fontSize: 10.5 },
                                                  },
                                                  "当前对话",
                                                )
                                              : null,
                                          ),
                                          h(
                                            "div",
                                            { className: "ft-dsh-hint" },
                                            (b.issue || "历史记录 · 目录已由新分支使用") +
                                              (formatBranchMeta(b) ? ` · ${formatBranchMeta(b)}` : ""),
                                          ),
                                        ),
                                        h(
                                          "div",
                                          { className: "ft-dsh-row-actions" },
                                          (b.can_rebuild || b.frozen_sha || b.last_coherent_sha || b.base_sha) &&
                                            b.snapshot_mode !== "memory-only"
                                            ? h(
                                                "button",
                                                {
                                                  type: "button",
                                                  className: "ft-dsh-btn ft-dsh-btn-sm",
                                                  disabled: busy,
                                                  onClick: () => onRebuildBranch(b),
                                                },
                                                "从快照重建",
                                              )
                                            : null,
                                          h(
                                            "button",
                                            {
                                              type: "button",
                                              className: "ft-dsh-btn ft-dsh-btn-sm",
                                              onClick: () => {
                                                closeForkModal();
                                                navigateToSession(b.child_session_id);
                                              },
                                            },
                                            "打开对话",
                                          ),
                                        ),
                                      ),
                                    ),
                                  )
                                : null,
                            )
                          : null,
                      );
                    })()
                  : h("div", { className: "ft-dsh-meta" }, "正在统计分支存储占用…"),
                h(
                  "div",
                  { className: "ft-dsh-footer" },
                  h(
                    "button",
                    { type: "button", className: "ft-dsh-btn", onClick: closeForkModal },
                    "关闭",
                  ),
                ),
              )
            : null,
        ),
      );

      if (typeof document !== "undefined" && document.body && ReactDOM?.createPortal) {
        return ReactDOM.createPortal(dialog, document.body);
      }
      return dialog;
    }

    function AssistantBranchAction(props) {
      ensureStyle();
      const sessionId = props?.sessionId || currentSessionIdFromHost();
      const messageId = props?.messageId || "";

      return h(
        "button",
        {
          type: "button",
          className: "ft-dsh-action-btn",
          title: "从本条回复新建对话与文件分支 / 挑回代码 / 归档省空间 (ForkTrace)",
          "aria-label": "从本条回复新建对话与文件分支",
          disabled: !sessionId,
          onClick: (e) => {
            e?.preventDefault?.();
            e?.stopPropagation?.();
            if (!sessionId) return;
            openForkModal(sessionId, messageId);
          },
        },
        h(BranchIcon, { size: 15 }),
        h("span", null, "分支+文件"),
      );
    }

    class SafeBoundary extends React.Component {
      constructor(props) {
        super(props);
        this.state = { failed: false };
      }
      static getDerivedStateFromError() {
        return { failed: true };
      }
      componentDidCatch(err) {
        try {
          console.error("[forktrace-dsh-plugin] UI error:", err);
        } catch {
          /* ignore */
        }
      }
      render() {
        if (this.state.failed) return null;
        return this.props.children || null;
      }
    }

    function SafeAction(props) {
      return h(SafeBoundary, null, h(AssistantBranchAction, props));
    }

    function SafeOverlay() {
      return h(SafeBoundary, null, h(ForkBranchModal));
    }

    function PluginInfoCard({ view } = {}) {
      ensureStyle();
      if (view === "summary") {
        return h("span", null, "ForkTrace · DeepSeek Harness 对话与文件分支 · v0.4.9");
      }
      return h(
        "div",
        { className: "ft-dsh-card" },
        h("strong", null, "ForkTrace 对话与文件同步分叉插件"),
        h(
          "p",
          { style: { margin: "6px 0 0" } },
          "支持最大 1 GB 大文件 FastCDC 流式分块回溯（Racy-safe 零读取缓存 + 冷热分层 zstd）、归档/恢复断电崩溃自动恢复、多文件原子合回与一键撤销、6 维真实空间统计及全仓完整性检查。",
        ),
      );
    }

    exports.name = PKG;
    exports.inject = ["slots"];
    exports.apply = function apply(ctx) {
      hostCtx = ctx;
      ctx.inject(["sessions", "uiWorkspace"], (scope) => {
        hostCtx = scope;
      });
      if (!ctx?.slots) return;

      const safeRegister = (slotName, spec, component) => {
        const doReg = () => {
          try {
            return ctx.slots.register({ name: slotName, ...spec }, component);
          } catch (err) {
            console.warn("[forktrace-dsh-plugin] register failed:", slotName, err?.message || err);
          }
        };
        if (typeof ctx.slots.inject === "function") {
          ctx.slots.inject(slotName, doReg);
        } else {
          doReg();
        }
      };

      safeRegister(
        "conversation.chat.assistant-actions",
        {
          id: "forktrace-branch-action",
          order: 26,
          inject: (sessionId) => ({ sessionId }),
        },
        SafeAction,
      );

      safeRegister(
        "shell.overlay",
        {
          id: "forktrace-branch-modal",
          order: 65,
        },
        SafeOverlay,
      );

      safeRegister(
        "plugins.row.config",
        {
          key: PKG + "#forktrace-branch",
        },
        PluginInfoCard,
      );
    };

    return module.exports;
  },
});
