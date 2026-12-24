import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { loadForkTraceClass } from "./core-loader.js";
import { SharedCasPool, measureDirBytes, probeVolumeCow } from "./cas-pool.js";
import {
  LARGE_MAX_BYTES,
  LARGE_MIN_BYTES,
  LargeCasPool,
  gitCheckIgnored,
  hashFileStream,
  fileStamp,
  scanLargeFiles,
  loadForktraceIgnoreMatcher,
} from "./large-cas.js";

const FROZEN_MARKER = ".forktrace-frozen.json";
const MANIFEST_TABLES = ["large_turn_snapshots", "large_branch_baselines", "large_safety_backups"];

function dirIdentityHash(dir) {
  const real = fs.realpathSync(dir);
  const st = fs.statSync(real, { bigint: true });
  const key = [
    process.platform === "win32" ? real.toLowerCase() : real,
    st.dev,
    st.ino,
    st.birthtimeNs,
  ].join("|");
  return createHash("sha256").update(key).digest("hex").slice(0, 24);
}

function projectIgnore(root) {
  const matches = loadForktraceIgnoreMatcher(root);
  return rel => {
    if (rel === ".forktraceignore") return false; // keep policy with the branch
    if (/^\.ft-(?:orig|pick)-/.test(path.basename(rel)) || rel === FROZEN_MARKER) return true;
    return matches(rel);
  };
}

function directoryKey(dir) {
  let key = path.resolve(dir);
  try { key = fs.realpathSync.native(key); } catch { /* missing directory */ }
  return process.platform === "win32" ? key.toLowerCase() : key;
}

// Never follow links (including dangling links and Windows junctions) beneath a workspace.
function checkedFile(root, rel, createParents = false, created = []) {
  const parts = rel.split("/");
  const unsafe = () => new Error("ERR_UNSAFE_PATH 不安全的文件路径：" + rel);
  if (!path.isAbsolute(root) || path.isAbsolute(rel) ||
      parts.some(p => !p || p === "." || p === ".." || p.toLowerCase() === ".git" ||
        /[\x00-\x1f\\:]/.test(p) || /[. ]$/.test(p) || /^(con|com\d|lpt\d|aux|nul|prn)(\.|$)/i.test(p))) throw unsafe();
  let file = path.resolve(root);
  const base = fs.lstatSync(file);
  if (base.isSymbolicLink() || !base.isDirectory()) throw unsafe();
  for (const [i, part] of parts.entries()) {
    file = path.join(file, part);
    const parent = i < parts.length - 1;
    const st = fs.lstatSync(file, { throwIfNoEntry: false });
    if (st?.isSymbolicLink()) throw unsafe();
    if (parent) {
      if (st && !st.isDirectory()) throw unsafe();
      if (!st && createParents) {
        fs.mkdirSync(file);
        created.push(file);
      }
      if (fs.lstatSync(path.join(file, ".git"), { throwIfNoEntry: false })) throw unsafe();
    } else if (st && (!st.isFile() || st.nlink > 1)) throw unsafe();
  }
  return file;
}

// Recovery runs synchronously during startup. Bound memory even for multi-GiB batches.
function fileId(st) {
  // Windows can inherit the old creation time on rename. Compare volume and file ID plus content.
  return [st.dev, st.ino].join(":");
}

function fingerprint(file, expected) {
  const st = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!st) return { hash: null, id: null };
  if (!st.isFile() || st.nlink !== 1n) throw new Error("ERR_UNSAFE_PATH " + file);
  const large = expected?.startsWith("sha256:");
  const hash = createHash(large ? "sha256" : "sha1");
  if (!large) hash.update("blob " + st.size + "\0");
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.allocUnsafe(Math.max(1, Number(st.size > 1048576n ? 1048576n : st.size)));
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) hash.update(buf.subarray(0, n));
    const end = fs.lstatSync(file, { bigint: true });
    if (fileId(end) !== fileId(st) || st.ctimeNs !== end.ctimeNs || st.mtimeNs !== end.mtimeNs ||
        st.size !== end.size) throw new Error("ERR_FILE_CHANGED " + file);
    return { hash: (large ? "sha256:" : "") + hash.digest("hex"), id: fileId(st) };
  } finally { fs.closeSync(fd); }
}

function checkVersion(file, hash, id) {
  const current = fingerprint(file, hash);
  if (current.hash !== hash || (id && current.id !== id)) {
    throw new Error("ERR_SOURCE_CHANGED 已保留外部修改：" + file);
  }
  return current.id;
}

/**
 * Avoid blocking the main event loop with redundant synchronous multi-hundred-MB reads
 * during normal in-process commitBatch when an async stream just verified the exact fileStamp.
 * Falls back to full `checkVersion` whenever no trustedStamp exists or metadata changed.
 */
function checkFastOrFull(file, expectedHash, expectedId = null, trustedStamp = null) {
  if (
    trustedStamp &&
    typeof expectedHash === "string" &&
    expectedHash.startsWith("sha256:")
  ) {
    const st = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (!st) throw new Error("ERR_SOURCE_CHANGED 已保留外部修改：" + file);
    if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1n) {
      throw new Error("ERR_UNSAFE_PATH " + file);
    }
    const nowId = fileId(st);
    const nowStamp = [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join(":");
    if (nowStamp === trustedStamp && (!expectedId || nowId === expectedId)) {
      return nowId;
    }
  }
  return checkVersion(file, expectedHash, expectedId);
}

function filesEqualBoundedSync(fileA, fileB) {
  const stA = fs.lstatSync(fileA, { bigint: true });
  const stB = fs.lstatSync(fileB, { bigint: true });
  if (!stA.isFile() || !stB.isFile() || stA.isSymbolicLink() || stB.isSymbolicLink()) return false;
  if (stA.size !== stB.size) return false;
  if (stA.size === 0n) return true;
  const chunkLen = Number(stA.size > 1048576n ? 1048576n : stA.size);
  const bufA = Buffer.allocUnsafe(chunkLen);
  const bufB = Buffer.allocUnsafe(chunkLen);
  const fdA = fs.openSync(fileA, "r");
  let fdB = null;
  try {
    fdB = fs.openSync(fileB, "r");
    let pos = 0;
    const total = Number(stA.size);
    while (pos < total) {
      const toRead = Math.min(chunkLen, total - pos);
      const nA = fs.readSync(fdA, bufA, 0, toRead, pos);
      const nB = fs.readSync(fdB, bufB, 0, toRead, pos);
      if (nA !== nB || nA <= 0) return false;
      if (!bufA.subarray(0, nA).equals(bufB.subarray(0, nB))) return false;
      pos += nA;
    }
    return true;
  } finally {
    fs.closeSync(fdA);
    if (fdB !== null) fs.closeSync(fdB);
  }
}

async function verifyFileHashAsync(
  file,
  expectedHash,
  expectedId = null,
  maxBytes = LARGE_MAX_BYTES,
) {
  if (expectedHash === null) {
    if (fs.lstatSync(file, { throwIfNoEntry: false })) {
      throw new Error("ERR_SOURCE_CHANGED 已保留外部修改：" + file);
    }
    return { id: null, stamp: null };
  }
  const st = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!st) throw new Error("ERR_SOURCE_CHANGED 已保留外部修改：" + file);
  if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1n) {
    throw new Error("ERR_UNSAFE_PATH " + file);
  }
  const startId = fileId(st);
  if (expectedId && startId !== expectedId) {
    throw new Error("ERR_SOURCE_CHANGED 已保留外部修改：" + file);
  }
  const stamp = fileStamp(file);
  if (typeof expectedHash === "string" && expectedHash.startsWith("sha256:")) {
    const h = await hashFileStream(file, maxBytes);
    const actual = "sha256:" + h.sha256;
    const postStamp = fileStamp(file);
    if (actual !== expectedHash || postStamp !== stamp) {
      throw new Error("ERR_SOURCE_CHANGED 已保留外部修改：" + file);
    }
    return { id: startId, stamp: postStamp };
  }
  const checkedId = checkVersion(file, expectedHash, expectedId);
  return { id: checkedId, stamp: fileStamp(file) };
}

// Keep export ownership in memory for both the file phase and subsequent
// session setup. Do not serialize local journal paths into API responses.
const exportJournals = new WeakMap();

function newExportJournal(root) {
  return { rootId: dirIdentityHash(root), files: new Map(), dirs: [] };
}

function checkExportRoot(root, journal) {
  if (fs.lstatSync(root).isSymbolicLink() || dirIdentityHash(root) !== journal.rootId)
    throw new Error("ERR_TARGET_CHANGED 导出目录已被替换");
}

async function verifyExport(root, journal, maxBytes) {
  checkExportRoot(root, journal);
  for (const [rel, item] of journal.files) {
    const full = checkedFile(root, rel);
    const verified = await verifyFileHashAsync(full, item.hash, item.id, maxBytes);
    item.stamp = verified.stamp;
  }
  checkExportStamps(root, journal);
}

function checkExportStamps(root, journal) {
  checkExportRoot(root, journal);
  for (const [rel, item] of journal.files) {
    if (fileStamp(checkedFile(root, rel)) !== item.stamp)
      throw new Error("ERR_TARGET_CHANGED 导出期间文件已变化：" + rel);
  }
}

function removeCreatedDirs(root, dirs) {
  for (const dir of [...dirs].reverse()) {
    const rel = path.relative(root, dir).split(path.sep).join("/");
    if (!rel || rel.startsWith("../") || rel === ".." || path.isAbsolute(rel)) continue;
    try {
      checkedFile(root, rel + "/.ft-dir-check");
      fs.rmdirSync(dir); // only empty directories explicitly created by this transaction
    } catch { /* keep populated or inaccessible directories */ }
  }
}

function rollbackBatch(op) {
  const root = op.source_cwd;
  if (!op.source_snap_home || path.basename(op.source_snap_home) !== dirIdentityHash(root))
    throw new Error("ERR_SOURCE_REPLACED 原目录身份已变化");
  const items = JSON.parse(op.items_json);
  const pending = [];
  const stageTampered = [];
  for (const [i, it] of items.entries()) {
    const dest = checkedFile(root, it.path);
    const local = (p, prefix) => {
      if (!p) return null;
      const expected = path.join(path.dirname(dest), prefix + op.tx_id + "-" + i);
      if (p !== expected) throw new Error("ERR_UNSAFE_PATH " + p);
      return expected;
    };
    const backup = local(it.backupTmpPath, ".ft-orig-");
    const stage = local(it.stageTmpPath, ".ft-pick-");
    const hasBackup = backup && fs.lstatSync(backup, { throwIfNoEntry: false });
    const hasStage = stage && fs.lstatSync(stage, { throwIfNoEntry: false });
    let stageValid = false;
    if (hasStage) {
      try {
        checkVersion(stage, it.afterHash, it.afterId);
        stageValid = true;
      } catch (err) {
        stageTampered.push(err);
      }
    }
    if (hasBackup) checkVersion(backup, it.beforeHash, it.beforeId);
    const placed = (hasBackup || it.beforeHash === null) && !hasStage &&
      Boolean(fs.lstatSync(dest, { throwIfNoEntry: false }));
    if (placed) checkVersion(dest, it.afterHash, it.afterId);
    else checkVersion(dest, hasBackup ? null : it.beforeHash, hasBackup ? null : it.beforeId);
    pending.push({ it, dest, backup, stage, hasBackup, hasStage, stageValid, placed });
  }
  // Validate the complete destination/backup batch before touching even the first destination.
  for (const { it, dest, backup, stage, hasBackup, hasStage, stageValid, placed } of pending.reverse()) {
    checkedFile(root, it.path);
    if (placed) {
      checkVersion(dest, it.afterHash, it.afterId);
      fs.unlinkSync(dest);
    }
    if (hasBackup) {
      checkVersion(backup, it.beforeHash, it.beforeId);
      checkVersion(dest, null);
      fs.renameSync(backup, dest);
    }
    if (hasStage && stageValid) {
      checkVersion(stage, it.afterHash, it.afterId);
      fs.unlinkSync(stage);
    }
  }
  removeCreatedDirs(root, JSON.parse(op.created_dirs_json || "[]"));
  if (stageTampered.length > 0) {
    throw stageTampered[0];
  }
}


function verifyDestination(root, item, createParents = false) {
  const dest = checkedFile(root, item.path, createParents);
  const actual = fs.existsSync(dest) ? gitBlobHash(fs.readFileSync(dest)) : null;
  if (actual !== item.currentSourceOid) {
    throw new Error("ERR_SOURCE_CHANGED 原目录文件已变化，请重新预览：" + item.path);
  }
  return dest;
}

async function verifyLargeDestination(root, item, maxBytes, createParents = false) {
  const dest = checkedFile(root, item.path, createParents);
  let actual = null;
  if (fs.existsSync(dest)) {
    const h = await hashFileStream(dest, maxBytes);
    actual = "sha256:" + h.sha256;
  }
  if (actual !== item.currentSourceOid) {
    throw new Error("ERR_SOURCE_CHANGED 原目录大文件已变化，请重新预览：" + item.path);
  }
  return dest;
}

async function verifyLargeWithStamp(root, item, maxBytes) {
  const dest = checkedFile(root, item.path, false);
  if (!fs.existsSync(dest)) {
    if (item.currentSourceOid !== null) {
      throw new Error("ERR_SOURCE_CHANGED 原目录大文件已变化，请重新预览：" + item.path);
    }
    return { dest, beforeId: null, beforeStamp: null };
  }
  const st = fs.lstatSync(dest, { bigint: true });
  if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1n) {
    throw new Error("ERR_UNSAFE_PATH " + dest);
  }
  const stamp = fileStamp(dest);
  const h = await hashFileStream(dest, maxBytes);
  if ("sha256:" + h.sha256 !== item.currentSourceOid || fileStamp(dest) !== stamp) {
    throw new Error("ERR_SOURCE_CHANGED 原目录大文件已变化，请重新预览：" + item.path);
  }
  return { dest, beforeId: fileId(st), beforeStamp: stamp };
}

function gitBlobHash(buf) {
  return createHash("sha1")
    .update("blob " + buf.length + "\0")
    .update(buf)
    .digest("hex");
}

function isBinaryBuffer(buf) {
  if (!buf || !buf.length) return false;
  const limit = Math.min(buf.length, 4096);
  for (let i = 0; i < limit; i += 1) {
    if (buf[i] === 0) return true;
  }
  return false;
}

/**
 * Compact line-level unified diff preview (LCS-based for small/medium text files,
 * bounded to keep UI payloads snappy).
 */
export function buildLineDiff(beforeBuf, afterBuf, maxLines = 120) {
  if (isBinaryBuffer(beforeBuf) || isBinaryBuffer(afterBuf)) {
    return `[二进制文件] 原 ${beforeBuf ? beforeBuf.length : 0} B -> 分支 ${afterBuf ? afterBuf.length : 0} B`;
  }
  const a = beforeBuf ? beforeBuf.toString("utf8").split(/\r?\n/) : [];
  const b = afterBuf ? afterBuf.toString("utf8").split(/\r?\n/) : [];
  if (a.length * b.length > 250000) {
    return `[文件较大：原 ${a.length} 行 -> 分支 ${b.length} 行，已省略逐行预览]`;
  }
  // LCS DP table
  const m = a.length;
  const n = b.length;
  const dp = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      if (a[i] === b[j]) dp[i][j] = dp[i + 1][j + 1] + 1;
      else dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
    }
  }
  const ops = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      ops.push({ t: " ", line: a[i] });
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push({ t: "-", line: a[i] });
      i += 1;
    } else {
      ops.push({ t: "+", line: b[j] });
      j += 1;
    }
  }
  while (i < m) ops.push({ t: "-", line: a[i++] });
  while (j < n) ops.push({ t: "+", line: b[j++] });

  // Keep changed lines plus +/-2 lines of context
  const keep = new Uint8Array(ops.length);
  for (let k = 0; k < ops.length; k += 1) {
    if (ops[k].t !== " ") {
      for (let d = Math.max(0, k - 2); d <= Math.min(ops.length - 1, k + 2); d += 1) {
        keep[d] = 1;
      }
    }
  }
  const out = [];
  let skipping = false;
  for (let k = 0; k < ops.length; k += 1) {
    if (!keep[k]) {
      if (!skipping && out.length > 0) {
        out.push("  ...");
        skipping = true;
      }
      continue;
    }
    skipping = false;
    out.push(ops[k].t + " " + ops[k].line);
    if (out.length >= maxLines) {
      out.push("  ...(更多差异已截断)");
      break;
    }
  }
  return out.join("\n");
}

export function defaultForkTraceHome() {
  return (
    process.env.FORKTRACE_HOME ||
    path.join(
      process.env.LOCALAPPDATA || path.join(os.homedir(), ".local", "share"),
      "ForkTrace",
    )
  );
}

export function sanitizeBranchName(raw) {
  const cleaned = String(raw || "")
    .trim()
    .replace(/[^\p{L}\d_.-]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return cleaned || `fork-${Date.now().toString(36).slice(-5)}`;
}

export function suggestBranchTargetDir(sourceCwd, branchName) {
  const canonical = fs.existsSync(sourceCwd)
    ? fs.realpathSync(sourceCwd)
    : path.resolve(sourceCwd);
  const parent = path.dirname(canonical);
  const base = path.basename(canonical) || "workspace";
  const safeBranch = sanitizeBranchName(branchName);
  const forksRoot = path.join(parent, `${base}-forks`);
  let candidate = path.join(forksRoot, safeBranch);
  let suffix = 2;
  while (fs.existsSync(candidate)) {
    candidate = path.join(forksRoot, `${safeBranch}-${suffix}`);
    suffix += 1;
  }
  return candidate;
}

export function isEligibleProjectDir(dir) {
  if (!dir || typeof dir !== "string") return false;
  try {
    const real = fs.realpathSync(dir);
    if (!fs.statSync(real).isDirectory()) return false;
    if (real === path.parse(real).root || real === os.homedir()) return false;
    if (real.split(path.sep).some((seg) => seg.toLowerCase() === ".git"))
      return false;
    return true;
  } catch {
    return false;
  }
}

export class BranchIndexStore {
  constructor(home = defaultForkTraceHome(), options = {}) {
    this.home = path.resolve(home);
    this.racyWindowMs = Number.isFinite(options.racyWindowMs) ? options.racyWindowMs : 2500;
    fs.mkdirSync(this.home, { recursive: true, mode: 0o700 });
    this.cas = new SharedCasPool(this.home);
    this.largeCas = new LargeCasPool(this.home, {
      minBytes: options.largeMinBytes ?? LARGE_MIN_BYTES,
      maxBytes: options.largeMaxBytes ?? LARGE_MAX_BYTES,
      ...(options.minChunk ? { minChunk: options.minChunk } : {}),
      ...(options.avgChunk ? { avgChunk: options.avgChunk } : {}),
      ...(options.maxChunk ? { maxChunk: options.maxChunk } : {}),
    });
    this.dbPath = path.join(this.home, "dsh-branch-index.db");
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec("PRAGMA busy_timeout=5000;");
    this.db.exec("PRAGMA journal_mode=WAL;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS turn_snapshots (
        session_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        turn INTEGER,
        message_id TEXT,
        cwd TEXT NOT NULL,
        project_id TEXT NOT NULL,
        node_id TEXT NOT NULL,
        sha TEXT NOT NULL,
        label TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (session_id, seq)
      );
      CREATE INDEX IF NOT EXISTS idx_turn_snapshots_msg
        ON turn_snapshots(session_id, message_id);
      CREATE TABLE IF NOT EXISTS branch_forks (
        child_session_id TEXT PRIMARY KEY,
        parent_session_id TEXT NOT NULL,
        parent_seq INTEGER NOT NULL,
        parent_turn INTEGER,
        parent_message_id TEXT,
        branch_name TEXT NOT NULL,
        source_cwd TEXT,
        target_cwd TEXT,
        snapshot_mode TEXT NOT NULL,
        source_node_id TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_branch_forks_parent
        ON branch_forks(parent_session_id, created_at DESC);
      CREATE TABLE IF NOT EXISTS large_stat_cache (
        dir_id TEXT NOT NULL,
        rel_path TEXT NOT NULL,
        size INTEGER NOT NULL,
        mtime_ns TEXT NOT NULL,
        ino TEXT NOT NULL,
        manifest_hash TEXT NOT NULL,
        file_sha256 TEXT NOT NULL,
        PRIMARY KEY (dir_id, rel_path)
      );
      CREATE TABLE IF NOT EXISTS large_turn_snapshots (
        session_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        rel_path TEXT NOT NULL,
        manifest_hash TEXT NOT NULL,
        file_sha256 TEXT NOT NULL,
        size INTEGER NOT NULL,
        PRIMARY KEY (session_id, seq, rel_path)
      );
      CREATE TABLE IF NOT EXISTS large_branch_baselines (
        child_session_id TEXT NOT NULL,
        stage TEXT NOT NULL,
        rel_path TEXT NOT NULL,
        manifest_hash TEXT NOT NULL,
        file_sha256 TEXT NOT NULL,
        size INTEGER NOT NULL,
        PRIMARY KEY (child_session_id, stage, rel_path)
      );
      CREATE TABLE IF NOT EXISTS large_safety_backups (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source_cwd TEXT NOT NULL,
        rel_path TEXT NOT NULL,
        manifest_hash TEXT NOT NULL,
        file_sha256 TEXT NOT NULL,
        size INTEGER NOT NULL,
        branch_name TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS branch_tx_journal (
        child_session_id TEXT NOT NULL,
        op TEXT NOT NULL,
        rel_path TEXT NOT NULL,
        dev TEXT,
        ino TEXT,
        created_dirs_json TEXT,
        PRIMARY KEY (child_session_id, op, rel_path)
      );
      CREATE TABLE IF NOT EXISTS cherry_pick_ops (
        tx_id TEXT PRIMARY KEY,
        child_session_id TEXT NOT NULL,
        branch_name TEXT NOT NULL,
        source_cwd TEXT NOT NULL,
        source_snap_home TEXT,
        safety_node_id TEXT,
        status TEXT NOT NULL,
        items_json TEXT NOT NULL,
        created_dirs_json TEXT,
        created_at INTEGER NOT NULL,
        undone_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_cherry_pick_ops_source
        ON cherry_pick_ops(source_cwd, created_at DESC);
    `);
    for (const table of MANIFEST_TABLES) {
      this.db.exec(`CREATE INDEX IF NOT EXISTS idx_${table}_payload ON ${table}(file_sha256, size, manifest_hash)`);
    }
    this.largeCas.referenceProvider = () => this.collectReferencedLargeManifests();
    this.activePoolWritePromises = new Set();
    this.ensureMigrations();
    this.lastRecoveryReport = this.recoverPendingTransitions();
  }

  hasActivePoolWrites() {
    return this.activePoolWritePromises.size > 0 || this.largeCas.hasActiveWrites();
  }

  async withPoolWriteLock(label, fn) {
    // Queue automatic captures briefly behind compaction. Interactive writes
    // fail before touching files so callers can retry with a fresh preview.
    let lease;
    const deadline = Date.now() + 5000;
    for (;;) {
      try {
        lease = this.largeCas.beginWriteLease(label);
        break;
      } catch (err) {
        if (err.code !== "ERR_POOL_BUSY" || label !== "captureTurnSnapshot" || Date.now() >= deadline) throw err;
        await new Promise(resolve => setTimeout(resolve, 50));
      }
    }
    let resolveDone;
    const tracker = new Promise((resolve) => {
      resolveDone = resolve;
    });
    this.activePoolWritePromises.add(tracker);
    try {
      return await fn(lease);
    } finally {
      lease.release();
      this.activePoolWritePromises.delete(tracker);
      resolveDone();
    }
  }

  async waitForPoolWrites(timeoutMs = 30000) {
    const deadline = Date.now() + timeoutMs;
    while (this.activePoolWritePromises.size > 0) {
      const pending = [...this.activePoolWritePromises];
      let timer;
      try {
        await Promise.race([
          Promise.allSettled(pending),
          new Promise((_, reject) => {
            timer = setTimeout(
              () =>
                reject(
                  new Error("ERR_POOL_BUSY 正在写入快照或归档数据，请稍后再执行压缩"),
                ),
              Math.max(0, deadline - Date.now()),
            );
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    }
  }

  readSnapStateNodes(snapHome) {
    if (!snapHome || !fs.existsSync(snapHome)) return [];
    for (const sub of ["w", "workspaces"]) {
      const wsRoot = path.join(snapHome, sub);
      if (!fs.existsSync(wsRoot)) continue;
      try {
        for (const entry of fs.readdirSync(wsRoot, { withFileTypes: true })) {
          if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
          const stateDbPath = path.join(wsRoot, entry.name, "state.db");
          if (!fs.existsSync(stateDbPath)) continue;
          let sdb = null;
          try {
            sdb = new DatabaseSync(stateDbPath);
            const row = sdb.prepare("SELECT v FROM kv WHERE k = 'state'").get();
            if (!row?.v) continue;
            const parsed = JSON.parse(row.v);
            if (Array.isArray(parsed?.nodes)) return parsed.nodes;
          } catch {
            /* ignore */
          } finally {
            try { sdb?.close(); } catch { /* ignore */ }
          }
        }
      } catch {
        /* ignore */
      }
    }
    return [];
  }

  migrateLegacyBranchCoherence() {
    let rows = [];
    try {
      rows = this.forkRows();
    } catch {
      return;
    }
    const insCoherent = this.db.prepare(
      `INSERT INTO large_branch_baselines
        (child_session_id, stage, rel_path, manifest_hash, file_sha256, size)
       VALUES (?, 'coherent', ?, ?, ?, ?)`,
    );
    const delCoherent = this.db.prepare(
      "DELETE FROM large_branch_baselines WHERE child_session_id = ? AND stage = 'coherent'",
    );
    const delFrozenStage = this.db.prepare(
      "DELETE FROM large_branch_baselines WHERE child_session_id = ? AND stage = 'frozen'",
    );

    for (const row of rows) {
      if (!row || row.snapshot_mode === "memory-only" || row.last_coherent_sha) continue;

      const shadowGit = this.findShadowGitInSnapHome(row.child_snap_home);
      if (row.frozen_sha) {
        if (shadowGit) {
          try {
            this.cas.compactRepo(shadowGit);
          } catch {
            /* ignore */
          }
        }
        const gitOk = this.cas.verifyCommitTree(row.frozen_sha, shadowGit);
        if (!gitOk.ok) continue;

        let frozenLarge = this.getLargeBranchStage(row.child_session_id, "frozen");
        const hasRecordedFrozen =
          Number(row.frozen_large_recorded || 0) === 1 || row.frozen_oversized_json !== null;
        if (frozenLarge.length === 0 && !hasRecordedFrozen) {
          frozenLarge = this.getLargeBranchStage(row.child_session_id, "base");
        }
        let manifestsComplete = true;
        let maxManifestMtime = 0;
        for (const e of frozenLarge) {
          if (!this.largeCas.hasCompleteManifest(e.manifestHash, e.fileSha256, e.size)) {
            manifestsComplete = false;
            break;
          }
          try {
            const mSt = fs.lstatSync(this.largeCas.manifestPath(e.manifestHash));
            maxManifestMtime = Math.max(maxManifestMtime, Math.floor(mSt.mtimeMs));
          } catch {
            /* ignore */
          }
        }
        if (!manifestsComplete) continue;

        const latestTurn = this.db
          .prepare(
            `SELECT seq, node_id, sha, created_at FROM turn_snapshots
             WHERE session_id = ? AND consistency != 'dirty'
             ORDER BY created_at DESC, seq DESC LIMIT 1`,
          )
          .get(row.child_session_id);
        const nodes = this.readSnapStateNodes(row.child_snap_home);
        const frozenIdx = row.frozen_node_id
          ? nodes.findIndex((n) => n.id === row.frozen_node_id)
          : nodes.findIndex((n) => n.sha === row.frozen_sha);
        const frozenNodeCreated =
          frozenIdx >= 0 ? Number(nodes[frozenIdx]?.created || 0) : 0;

        let markerFrozenAt = 0;
        if (row.target_cwd) {
          try {
            const markerFile = path.join(row.target_cwd, FROZEN_MARKER);
            if (fs.existsSync(markerFile)) {
              const parsed = JSON.parse(fs.readFileSync(markerFile, "utf8"));
              const ts = Date.parse(parsed?.frozenAt || "");
              if (Number.isFinite(ts)) markerFrozenAt = ts;
            }
          } catch {
            /* ignore */
          }
        }

        let coherentAt;
        if (row.status !== "active") {
          coherentAt = Math.max(
            Date.now(),
            Number(latestTurn?.created_at || 0) + 1,
            markerFrozenAt,
            frozenNodeCreated,
            maxManifestMtime,
            Number(row.created_at || 0),
            1,
          );
        } else {
          let inferredAt = Math.max(
            frozenNodeCreated,
            maxManifestMtime,
            Number(row.created_at || 0),
            1,
          );
          if (latestTurn) {
            const turnIdx = latestTurn.node_id
              ? nodes.findIndex((n) => n.id === latestTurn.node_id)
              : -1;
            const frozenIsNewerNode = frozenIdx >= 0 && turnIdx >= 0 && frozenIdx > turnIdx;
            const turnIsInitialSeed =
              nodes.length > 0 &&
              frozenIdx === nodes.length - 1 &&
              Number(latestTurn.seq) <= Number(row.parent_seq || 0);
            if (
              frozenIsNewerNode ||
              turnIsInitialSeed ||
              inferredAt >= Number(latestTurn.created_at || 0)
            ) {
              inferredAt = Math.max(inferredAt, Number(latestTurn.created_at || 0) + 1);
            }
          }
          coherentAt = inferredAt;
        }

        this.db.exec("BEGIN IMMEDIATE");
        try {
          delCoherent.run(row.child_session_id);
          for (const e of frozenLarge) {
            insCoherent.run(
              row.child_session_id,
              e.relPath,
              e.manifestHash,
              e.fileSha256,
              e.size,
            );
          }
          if (row.status === "active") {
            // Legacy v0.4.0-v0.4.2 thawed branch left stale frozen_* pointers behind:
            // clean them ONLY AFTER verified coherent state has been persisted.
            this.db
              .prepare(
                `UPDATE branch_forks
                 SET last_coherent_sha = ?,
                     last_coherent_at = ?,
                     frozen_node_id = NULL,
                     frozen_sha = NULL,
                     frozen_oversized_json = NULL,
                     frozen_large_recorded = 0
                 WHERE child_session_id = ?`,
              )
              .run(row.frozen_sha, coherentAt, row.child_session_id);
            delFrozenStage.run(row.child_session_id);
          } else {
            this.db
              .prepare(
                `UPDATE branch_forks
                 SET last_coherent_sha = ?,
                     last_coherent_at = ?,
                     frozen_large_recorded = 1
                 WHERE child_session_id = ?`,
              )
              .run(row.frozen_sha, coherentAt, row.child_session_id);
          }
          this.db.exec("COMMIT");
        } catch {
          this.db.exec("ROLLBACK");
        }
        continue;
      }

      if (row.base_sha) {
        const gitOk = this.cas.verifyCommitTree(row.base_sha, shadowGit);
        if (!gitOk.ok) continue;
        const baseLarge = this.getLargeBranchStage(row.child_session_id, "base");
        if (
          !baseLarge.every((e) =>
            this.largeCas.hasCompleteManifest(e.manifestHash, e.fileSha256, e.size),
          )
        ) {
          continue;
        }
        this.db.exec("BEGIN IMMEDIATE");
        try {
          const existingCoherent = this.getLargeBranchStage(row.child_session_id, "coherent");
          if (existingCoherent.length === 0 && baseLarge.length > 0) {
            for (const e of baseLarge) {
              insCoherent.run(
                row.child_session_id,
                e.relPath,
                e.manifestHash,
                e.fileSha256,
                e.size,
              );
            }
          }
          this.db
            .prepare(
              `UPDATE branch_forks
               SET last_coherent_sha = ?,
                   last_coherent_at = ?
               WHERE child_session_id = ?`,
            )
            .run(row.base_sha, Math.max(1, Number(row.created_at || 0)), row.child_session_id);
          this.db.exec("COMMIT");
        } catch {
          this.db.exec("ROLLBACK");
        }
      }
    }
  }

  ensureMigrations() {
    const forkCols = new Set(
      this.db.prepare("PRAGMA table_info(branch_forks)").all().map((c) => c.name),
    );
    const forkAdditions = [
      ["status", "TEXT NOT NULL DEFAULT 'active'"],
      ["base_node_id", "TEXT"],
      ["base_sha", "TEXT"],
      ["frozen_node_id", "TEXT"],
      ["frozen_sha", "TEXT"],
      ["frozen_reclaimed_bytes", "INTEGER NOT NULL DEFAULT 0"],
      ["child_snap_home", "TEXT"],
      ["source_snap_home", "TEXT"],
      ["materialized_bytes", "INTEGER NOT NULL DEFAULT 0"],
      ["large_files_count", "INTEGER NOT NULL DEFAULT 0"],
      ["frozen_oversized_json", "TEXT"],
      ["frozen_large_recorded", "INTEGER NOT NULL DEFAULT 0"],
      ["last_coherent_sha", "TEXT"],
      ["last_coherent_at", "INTEGER NOT NULL DEFAULT 0"],
      ["repair_reason", "TEXT"],
    ];
    for (const [col, def] of forkAdditions) {
      if (!forkCols.has(col)) {
        this.db.exec(`ALTER TABLE branch_forks ADD COLUMN ${col} ${def};`);
      }
    }

    const cacheCols = new Set(
      this.db.prepare("PRAGMA table_info(large_stat_cache)").all().map((c) => c.name),
    );
    for (const [col, def] of [
      ["ctime_ns", "TEXT NOT NULL DEFAULT ''"],
      ["dev", "TEXT NOT NULL DEFAULT ''"],
      ["verified_at_ms", "INTEGER NOT NULL DEFAULT 0"],
    ]) {
      if (!cacheCols.has(col)) {
        this.db.exec(`ALTER TABLE large_stat_cache ADD COLUMN ${col} ${def};`);
      }
    }

    const snapCols = new Set(
      this.db.prepare("PRAGMA table_info(turn_snapshots)").all().map((c) => c.name),
    );
    if (!snapCols.has("consistency")) {
      this.db.exec("ALTER TABLE turn_snapshots ADD COLUMN consistency TEXT NOT NULL DEFAULT 'clean';");
    }
    this.migrateLegacyBranchCoherence();
  }

  close() {
    try {
      this.db.close();
    } catch {
      /* ignore */
    }
  }

  snapshotHomeFor(dir) {
    const id = dirIdentityHash(dir);
    const legacyHome = path.join(this.home, "dsh-snapshots", id);
    const snapHome = fs.existsSync(legacyHome)
      ? legacyHome
      : path.join(this.home, "s", id);
    fs.mkdirSync(snapHome, { recursive: true, mode: 0o700 });
    return snapHome;
  }

  async openForkTrace(dir, snapHome = null) {
    const ForkTrace = await loadForkTraceClass();
    const resolvedHome = snapHome || this.snapshotHomeFor(dir);
    const ft = new ForkTrace(dir, resolvedHome, projectIgnore);
    try {
      ft.attachAlternateObjects(this.cas.objectsDir);
    } catch {
      /* alternate optional before first shadow.git init */
    }
    return { ft, snapHome: resolvedHome };
  }

  findShadowGitInSnapHome(snapHome) {
    if (!snapHome || !fs.existsSync(snapHome)) return null;
    for (const sub of ["w", "workspaces"]) {
      const wsRoot = path.join(snapHome, sub);
      if (!fs.existsSync(wsRoot)) continue;
      try {
        for (const entry of fs.readdirSync(wsRoot, { withFileTypes: true })) {
          if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
          const candidate = path.join(wsRoot, entry.name, "shadow.git");
          if (fs.existsSync(candidate)) return candidate;
        }
      } catch {
        /* ignore */
      }
    }
    return null;
  }

  writeFrozenMarkerAtomic(targetCwd, payload) {
    const dest = path.join(targetCwd, FROZEN_MARKER);
    const tmp = path.join(targetCwd, `.ft-tmp-marker-${randomUUID()}`);
    const content = JSON.stringify(payload, null, 2) + "\n";
    try {
      fs.writeFileSync(tmp, content, { encoding: "utf8", flag: "wx", flush: true });
      fs.renameSync(tmp, dest);
    } finally {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        /* ignore */
      }
    }
  }

  pruneArchivedParents(rootDir, paths) {
    const dirs = new Set();
    for (const rel of paths) {
      const parts = rel.split("/");
      parts.pop();
      while (parts.length) {
        dirs.add(path.join(rootDir, ...parts));
        parts.pop();
      }
    }
    removeCreatedDirs(rootDir, [...dirs].sort((a, b) => a.length - b.length));
  }

  primeLargeStatCache(dir, relPath, manifestHash, fileSha256) {
    try {
      const full = checkedFile(dir, relPath);
      const st = fs.lstatSync(full, { bigint: true });
      if (!st.isFile() || st.isSymbolicLink()) return;
      const dirId = dirIdentityHash(dir);
      this.db
        .prepare(
          `INSERT OR REPLACE INTO large_stat_cache
            (dir_id, rel_path, size, mtime_ns, ino, manifest_hash, file_sha256, ctime_ns, dev, verified_at_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          dirId,
          relPath,
          Number(st.size),
          st.mtimeNs.toString(),
          st.ino.toString(),
          manifestHash,
          fileSha256,
          st.ctimeNs.toString(),
          st.dev.toString(),
          Date.now(),
        );
    } catch {
      /* cache is advisory */
    }
  }

  async ingestWorkspaceLargeFiles(dir, { verifyContent = false, lease = null } = {}) {
    const { files, oversized, policyIgnored = [], gitIgnored = [] } = scanLargeFiles(dir, {
      minBytes: this.largeCas.minBytes,
      maxBytes: this.largeCas.maxBytes,
      gitDir: this.cas.gitDir,
    });
    const dirId = dirIdentityHash(dir);
    const getCache = this.db.prepare(
      `SELECT size, mtime_ns, ctime_ns, ino, dev, verified_at_ms, manifest_hash, file_sha256
       FROM large_stat_cache WHERE dir_id = ? AND rel_path = ?`,
    );
    const putCache = this.db.prepare(
      `INSERT OR REPLACE INTO large_stat_cache
        (dir_id, rel_path, size, mtime_ns, ino, manifest_hash, file_sha256, ctime_ns, dev, verified_at_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    const pinCachedManifest = (manifestHash, expectedSha, expectedSize) => {
      try {
        const m = this.largeCas.verifyManifestChunks(manifestHash, expectedSha, expectedSize);
        this.largeCas.pinManifestInActiveLeases(manifestHash, lease);
        for (const c of m.chunks) {
          this.largeCas.pinChunkInActiveLeases(c.id, lease);
        }
        return true;
      } catch {
        return false;
      }
    };

    const entries = [];
    let cacheHits = 0;
    let zeroReadHits = 0;
    let hashChecks = 0;
    const nowMs = Date.now();

    for (const f of files) {
      const cached = getCache.get(dirId, f.relPath);
      const metaMatch =
        cached &&
        cached.size === f.size &&
        cached.mtime_ns === f.mtimeNs &&
        cached.ctime_ns === f.ctimeNs &&
        cached.ino === f.ino &&
        cached.dev === f.dev &&
        cached.ctime_ns !== "" &&
        pinCachedManifest(cached.manifest_hash, cached.file_sha256, f.size);

      if (metaMatch) {
        const ctimeMs = Number(BigInt(f.ctimeNs) / 1_000_000n);
        const mtimeMs = Number(BigInt(f.mtimeNs) / 1_000_000n);
        const latestTouchMs = Math.max(ctimeMs, mtimeMs);
        const isRacy =
          verifyContent ||
          (this.racyWindowMs > 0 &&
            (cached.verified_at_ms <= 0 ||
              Math.abs(cached.verified_at_ms - latestTouchMs) < this.racyWindowMs ||
              nowMs - latestTouchMs < this.racyWindowMs));

        if (!isRacy) {
          // Cold untouched file with identical 5-tuple (size, mtimeNs, ctimeNs, ino, dev): 0 bytes read!
          cacheHits += 1;
          zeroReadHits += 1;
          entries.push({
            relPath: f.relPath,
            manifestHash: cached.manifest_hash,
            fileSha256: cached.file_sha256,
            size: f.size,
          });
          continue;
        }

        // Inside racy window or explicit destructive-op verification: stream-hash to confirm
        hashChecks += 1;
        const digest = await hashFileStream(f.fullPath, this.largeCas.maxBytes);
        if (digest.sha256 === cached.file_sha256) {
          cacheHits += 1;
          if (nowMs - latestTouchMs >= this.racyWindowMs) {
            // Danger window has passed: promote entry out of racy state so future turns do 0 disk reads
            putCache.run(
              dirId,
              f.relPath,
              f.size,
              f.mtimeNs,
              f.ino,
              cached.manifest_hash,
              cached.file_sha256,
              f.ctimeNs,
              f.dev,
              Date.now(),
            );
          }
          entries.push({
            relPath: f.relPath,
            manifestHash: cached.manifest_hash,
            fileSha256: cached.file_sha256,
            size: f.size,
          });
          continue;
        }
      }

      const ingested = await this.largeCas.ingestFile(f.fullPath, { lease });
      const stAfter = fs.lstatSync(f.fullPath, { bigint: true });
      putCache.run(
        dirId,
        f.relPath,
        ingested.size,
        stAfter.mtimeNs.toString(),
        stAfter.ino.toString(),
        ingested.manifestHash,
        ingested.fileSha256,
        stAfter.ctimeNs.toString(),
        stAfter.dev.toString(),
        Date.now(),
      );
      entries.push({
        relPath: f.relPath,
        manifestHash: ingested.manifestHash,
        fileSha256: ingested.fileSha256,
        size: ingested.size,
      });
    }
    // Prune stale stat-cache rows for large files that no longer exist in this directory
    const present = new Set(entries.map((e) => e.relPath));
    const existingRows = this.db
      .prepare("SELECT rel_path FROM large_stat_cache WHERE dir_id = ?")
      .all(dirId);
    const delCache = this.db.prepare(
      "DELETE FROM large_stat_cache WHERE dir_id = ? AND rel_path = ?",
    );
    for (const row of existingRows) {
      if (!present.has(row.rel_path)) delCache.run(dirId, row.rel_path);
    }
    return { entries, oversized, policyIgnored, gitIgnored, cacheHits, zeroReadHits, hashChecks };
  }

  saveLargeTurnSnapshots(sessionId, seq, entries) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare("DELETE FROM large_turn_snapshots WHERE session_id = ? AND seq = ?")
        .run(sessionId, seq);
      const ins = this.db.prepare(
        `INSERT INTO large_turn_snapshots
          (session_id, seq, rel_path, manifest_hash, file_sha256, size)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );
      for (const e of entries) {
        ins.run(sessionId, seq, e.relPath, e.manifestHash, e.fileSha256, e.size);
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  getLargeTurnSnapshots(sessionId, seq) {
    if (!sessionId || !Number.isSafeInteger(seq)) return [];
    return this.db
      .prepare(
        `SELECT rel_path AS relPath, manifest_hash AS manifestHash,
                file_sha256 AS fileSha256, size
         FROM large_turn_snapshots
         WHERE session_id = ? AND seq = ?
         ORDER BY rel_path ASC`,
      )
      .all(sessionId, seq);
  }

  saveLargeBranchStage(childSessionId, stage, entries) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(
          "DELETE FROM large_branch_baselines WHERE child_session_id = ? AND stage = ?",
        )
        .run(childSessionId, stage);
      const ins = this.db.prepare(
        `INSERT INTO large_branch_baselines
          (child_session_id, stage, rel_path, manifest_hash, file_sha256, size)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );
      for (const e of entries) {
        ins.run(childSessionId, stage, e.relPath, e.manifestHash, e.fileSha256, e.size);
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  getLargeBranchStage(childSessionId, stage) {
    if (!childSessionId) return [];
    return this.db
      .prepare(
        `SELECT rel_path AS relPath, manifest_hash AS manifestHash,
                file_sha256 AS fileSha256, size
         FROM large_branch_baselines
         WHERE child_session_id = ? AND stage = ?
         ORDER BY rel_path ASC`,
      )
      .all(childSessionId, stage);
  }

  async hashSourceLarge(sourceCwd, relPath) {
    const dest = checkedFile(sourceCwd, relPath);
    if (!fs.existsSync(dest)) return { exists: false, sha256: null, size: 0 };
    const st = fs.lstatSync(dest, { bigint: true });
    if (st.isSymbolicLink() || !st.isFile() || st.nlink > 1n) {
      throw new Error("ERR_UNSAFE_PATH 不安全的文件路径：" + relPath);
    }
    const streamed = await hashFileStream(dest, this.largeCas.maxBytes);
    return { exists: true, sha256: streamed.sha256, size: streamed.size };
  }

  workspaceSignature(root) {
    const digest = createHash("sha256");
    scanLargeFiles(root, {
      minBytes: this.largeCas.minBytes,
      maxBytes: this.largeCas.maxBytes,
      gitDir: this.cas.gitDir,
      onFile: (rel, st) => digest.update([rel, st.size, st.mtimeNs, st.ctimeNs, st.dev, st.ino].join("\0") + "\0"),
    });
    return digest.digest("hex");
  }

  async captureTurnSnapshot({
    sessionId,
    seq,
    turn = null,
    messageId = null,
    cwd,
    label,
    turnIsCurrent = null,
  }) {
    if (!sessionId || !Number.isSafeInteger(seq) || !isEligibleProjectDir(cwd)) {
      return null;
    }
    // Establish the first observation before yielding to another turn.
    const initialVersion = this.workspaceSignature(cwd);
    const snapshotResult = await this.withPoolWriteLock("captureTurnSnapshot", async (lease) => {
      const { ft } = await this.openForkTrace(cwd);
      try {
        let node;
        let largeScan;
        let consistency = "clean";

        // Consistency fence: verify small-file tree & large-file stamps did not mutate mid-capture.
        // Automatically retry once if a concurrent edit occurred during large-file streaming.
        for (let attempt = 1; attempt <= 2; attempt += 1) {
          const preLargeSig = attempt === 1 ? initialVersion : this.workspaceSignature(ft.root);
          let initialized = false;
          try {
            const st = ft.status();
            initialized = true;
            if (st.dirty.length > 0) {
              node = ft.checkpoint(
                label || `DSH 对话轮次 ${turn ?? seq}`,
                st.project_id,
              );
            } else {
              // Zero-redundancy Merkle reuse: workspace tree unchanged -> reuse existing node
              node = st.nodes.find((n) => n.id === st.current) || st.nodes.at(-1);
            }
          } catch (err) {
            if (!initialized && String(err?.message || "").includes("未找到节点")) {
              node = ft.init();
              try { ft.attachAlternateObjects(this.cas.objectsDir); } catch { /* ignore */ }
            } else {
              throw err;
            }
          }

          // Stream-ingest large files (> 5 MB .. <= 1 GB) BEFORE committing turn_snapshots
          largeScan = await this.ingestWorkspaceLargeFiles(ft.root, { lease });

          const postSt = ft.status();
          const postLargeSig = this.workspaceSignature(ft.root);
          if (postSt.dirty.length === 0 && postLargeSig === preLargeSig) {
            consistency = attempt === 1 ? "clean" : "retried";
            break;
          }
          consistency = "dirty";
        }

        // Pre-commit integrity gate: refuse to commit a 'clean' snapshot if any Git object or FastCDC chunk is missing!
        const shadowGit = path.join(ft.storage, "shadow.git");
        const gitVerified = this.cas.verifyCommitTree(node.sha, shadowGit);
        if (!gitVerified.ok) {
          throw new Error("ERR_SNAPSHOT_CORRUPT 快照对象不完整：" + gitVerified.error);
        }
        const verified = [];
        for (const e of largeScan.entries) {
          verified.push(await this.largeCas.verifySnapshotPayload(e, checkedFile(ft.root, e.relPath), lease));
        }
        // Recheck earlier entries and the turn fence after the last async read.
        this.checkVerifiedPayloads(verified);
        if (turnIsCurrent && !turnIsCurrent()) consistency = "dirty";

        const identity = ft.identity();
        const forkMeta = this.db
          .prepare("SELECT last_coherent_at FROM branch_forks WHERE child_session_id = ?")
          .get(sessionId);
        const now = Math.max(Date.now(), Number(forkMeta?.last_coherent_at || 0));
        const resolvedLabel = label || node.label || `turn-${turn ?? seq}`;
        this.db.exec("BEGIN IMMEDIATE");
        try {
          this.db
            .prepare(
              `INSERT OR REPLACE INTO turn_snapshots
                (session_id, seq, turn, message_id, cwd, project_id, node_id, sha, label, created_at, consistency)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              sessionId,
              seq,
              turn,
              messageId,
              ft.root,
              identity.project_id,
              node.id,
              node.sha,
              resolvedLabel,
              now,
              consistency,
            );
          this.db
            .prepare("DELETE FROM large_turn_snapshots WHERE session_id = ? AND seq = ?")
            .run(sessionId, seq);
          const insLarge = this.db.prepare(
            `INSERT INTO large_turn_snapshots
              (session_id, seq, rel_path, manifest_hash, file_sha256, size)
             VALUES (?, ?, ?, ?, ?, ?)`,
          );
          for (const e of largeScan.entries) {
            insLarge.run(sessionId, seq, e.relPath, e.manifestHash, e.fileSha256, e.size);
          }
          this.db.exec("COMMIT");
        } catch (err) {
          this.db.exec("ROLLBACK");
          throw err;
        }

        return {
          sessionId,
          seq,
          turn,
          messageId,
          cwd: ft.root,
          projectId: identity.project_id,
          nodeId: node.id,
          sha: node.sha,
          label: resolvedLabel,
          consistency,
          largeFilesCount: largeScan.entries.length,
          zeroReadHits: largeScan.zeroReadHits,
          oversizedFiles: largeScan.oversized,
          createdAt: now,
        };
      } finally {
        ft.close();
      }
    });

    // Periodically delta-pack loose objects into shared CAS pool when no concurrent pool writes are active
    if (!this.hasActivePoolWrites()) {
      try {
        this.cas.maybeAutoCompact(120);
      } catch {
        /* non-fatal */
      }
    }
    return snapshotResult;
  }

  findSnapshotForTurn(sessionId, { messageId = null, seq = null, turn = null } = {}) {
    if (!sessionId) return null;
    if (messageId) {
      const byMsg = this.db
        .prepare(
          `SELECT * FROM turn_snapshots
           WHERE session_id = ? AND message_id = ?
           ORDER BY seq DESC LIMIT 1`,
        )
        .get(sessionId, messageId);
      if (byMsg) return { ...byMsg, match: "exact-message" };
    }
    if (Number.isSafeInteger(seq)) {
      const exactSeq = this.db
        .prepare(
          `SELECT * FROM turn_snapshots
           WHERE session_id = ? AND seq = ?
           LIMIT 1`,
        )
        .get(sessionId, seq);
      if (exactSeq) return { ...exactSeq, match: "exact-seq" };
    }
    if (Number.isSafeInteger(turn)) {
      const byTurn = this.db
        .prepare(
          `SELECT * FROM turn_snapshots
           WHERE session_id = ? AND turn = ?
           ORDER BY seq DESC LIMIT 1`,
        )
        .get(sessionId, turn);
      if (byTurn) return { ...byTurn, match: "exact-turn" };
    }
    if (Number.isSafeInteger(seq)) {
      const prior = this.db
        .prepare(
          `SELECT * FROM turn_snapshots
           WHERE session_id = ? AND seq <= ?
           ORDER BY seq DESC LIMIT 1`,
        )
        .get(sessionId, seq);
      if (prior) return { ...prior, match: "prior-snapshot" };
    }
    return null;
  }

  cleanupFailedMaterialization(info, targetExistedBefore = false) {
    const journal = exportJournals.get(info);
    if (!journal) return [];
    exportJournals.delete(info);
    const root = info.targetDir;
    const retained = [];
    try { checkExportRoot(root, journal); } catch { return [root]; }
    try {
      this.db.prepare("DELETE FROM large_stat_cache WHERE dir_id = ?").run(journal.rootId);
    } catch { /* leave stale cache rows for later maintenance */ }
    for (const [rel, item] of [...journal.files].reverse()) {
      try {
        const full = checkedFile(root, rel);
        if (!fs.lstatSync(full, { throwIfNoEntry: false })) continue;
        checkVersion(full, item.hash, item.id);
        fs.unlinkSync(full);
      } catch { retained.push(rel); }
    }
    removeCreatedDirs(root, journal.dirs);
    this.pruneArchivedParents(root, [...journal.files.keys()]);
    if (!targetExistedBefore) {
      try {
        checkExportRoot(root, journal);
        fs.rmdirSync(root); // Fails safely if a foreign file remains.
      } catch { /* keep nonempty or replaced directories */ }
    }
    if (journal.createdHome && !retained.length) {
      const owned = this.forkRows().some(r => r.child_snap_home &&
        directoryKey(r.child_snap_home) === directoryKey(journal.createdHome));
      if (!owned) {
        try { fs.rmSync(journal.createdHome, { recursive: true, force: true }); }
        catch { /* preserve original export error */ }
      }
    }
    return retained;
  }

  async exportLargeEntries(root, journal, entries, cloneSource = null) {
    let cloned = 0;
    for (const entry of entries) {
      checkExportRoot(root, journal);
      const rel = entry.relPath;
      const dest = checkedFile(root, rel, true, journal.dirs);
      const expected = "sha256:" + entry.fileSha256;
      const existing = journal.files.get(rel);
      if (existing) {
        // A custom threshold below the Git limit may put one file in both stores.
        checkVersion(dest, existing.hash, existing.id);
        await verifyFileHashAsync(dest, expected, existing.id, this.largeCas.maxBytes);
        continue;
      }
      if (fs.lstatSync(dest, { throwIfNoEntry: false }))
        throw new Error("ERR_EXPORT_CONFLICT 目标文件已存在，已保留：" + rel);
      let id;
      if (cloneSource) {
        const src = checkedFile(cloneSource, rel);
        if (fs.existsSync(src) && fs.statSync(src).size === entry.size &&
            (await this.hashSourceLarge(cloneSource, rel)).sha256 === entry.fileSha256) {
          try {
            fs.copyFileSync(src, dest, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE_FORCE);
            id = fileId(fs.lstatSync(dest, { bigint: true }));
            cloned++;
          } catch (err) {
            if (fs.existsSync(dest)) throw err;
          }
        }
      }
      if (!id) {
        const restored = await this.largeCas.restoreExclusiveAsync(entry.manifestHash, dest);
        id = restored.createdId;
      }
      if (!id) throw new Error("ERR_EXPORT_CONFLICT 文件身份未知：" + rel);
      journal.files.set(rel, { hash: expected, id });
    }
    return cloned;
  }

  async materializeBranchFiles({
    sourceCwd,
    sourceNodeId = null,
    sourceTurnSeq = null,
    targetDir,
    branchName,
    parentSessionId,
    parentTurn = null,
  }) {
    if (!isEligibleProjectDir(sourceCwd)) {
      throw new Error("ERR_SOURCE_INVALID 当前会话目录不是有效的项目目录");
    }
    // A removed directory releases its name, even for a previously frozen branch.
    const key = directoryKey(targetDir);
    const owner = this.forkRows().find(r => r.target_cwd && r.snapshot_mode !== "memory-only"
      && directoryKey(r.target_cwd) === key);
    if (owner && fs.lstatSync(targetDir, { throwIfNoEntry: false })) {
      throw new Error("ERR_BRANCH_TARGET_IN_USE 分支目录已被占用，请选择其他目录");
    }
    const resolvedTarget = path.resolve(targetDir);
    const targetExistedBefore = fs.existsSync(resolvedTarget);
    const { ft: srcFt, snapHome: sourceSnapHome } = await this.openForkTrace(sourceCwd);
    let exported = null;
    let journal;
    let cowClonedFiles = 0;
    let largeEntries = [];
    let oversizedFiles = [];
    const small = new Map();
    const cowOk = Boolean(fs.constants.COPYFILE_FICLONE_FORCE && probeVolumeCow(path.dirname(resolvedTarget)));
    const exportOptions = {
      onFile: (rel, hash, stat) => small.set(rel, { hash, id: fileId(stat) }),
      tryClone: (rel, dest, oid) => {
        if (!cowOk) return false;
        try {
          const src = checkedFile(srcFt.root, rel);
          const st = fs.lstatSync(src, { throwIfNoEntry: false });
          if (!st || st.size > LARGE_MIN_BYTES || gitBlobHash(fs.readFileSync(src)) !== oid) return false;
          fs.copyFileSync(src, dest, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE_FORCE);
          cowClonedFiles++;
          return true;
        } catch { return false; } // Normal export still requires exclusive creation.
      },
    };
    let childSnapHome = null;

    try {
      try {
        if (sourceNodeId) {
          let saved = null;
          if (parentSessionId && Number.isSafeInteger(sourceTurnSeq)) {
            saved = this.db
              .prepare(
                "SELECT session_id, seq, cwd, project_id, node_id, sha, consistency FROM turn_snapshots WHERE session_id=? AND seq=?",
              )
              .get(parentSessionId, sourceTurnSeq);
            if (!saved || saved.node_id !== sourceNodeId || saved.consistency === "dirty" ||
                directoryKey(saved.cwd) !== directoryKey(sourceCwd)) {
              throw new Error("ERR_SNAPSHOT_UNCERTAIN 该轮文件快照不可用，请重新预览");
            }
            const ignore = projectIgnore(srcFt.root);
            largeEntries = this.getLargeTurnSnapshots(parentSessionId, sourceTurnSeq).filter(e => !ignore(e.relPath));
            // Pre-flight verify all historical large-file chunks BEFORE creating targetDir or exporting small files!
            for (const entry of largeEntries) {
              this.largeCas.verifyManifestChunks(entry.manifestHash, entry.fileSha256, entry.size);
            }
          } else if (parentSessionId) {
            const candidate = this.db
              .prepare(
                "SELECT session_id, seq, cwd, project_id, node_id, sha, consistency FROM turn_snapshots WHERE session_id=? AND node_id=? AND consistency != 'dirty' ORDER BY seq DESC LIMIT 1",
              )
              .get(parentSessionId, sourceNodeId);
            if (candidate && directoryKey(candidate.cwd) === directoryKey(sourceCwd)) {
              saved = candidate;
            }
          }
          try {
            exported = srcFt.exportSnapshot(targetDir, sourceNodeId, exportOptions);
          } catch (exportErr) {
            const msg = exportErr?.message || String(exportErr);
            if (!saved?.sha || !/未找到节点|ERR_PROJECT_MISMATCH/.test(msg)) {
              throw exportErr;
            }
            exported = this.exportDetachedTurnSnapshot({
              saved,
              sourceRoot: srcFt.root,
              sourceSnapHome,
              targetDir: resolvedTarget,
              targetExistedBefore,
              exportOptions,
            });
          }
        } else {
          const liveLarge = await this.withPoolWriteLock("materializeLiveLarge", (lease) =>
            this.ingestWorkspaceLargeFiles(srcFt.root, { lease }),
          );
          largeEntries = liveLarge.entries;
          oversizedFiles = liveLarge.oversized;
          for (const entry of largeEntries) {
            this.largeCas.verifyManifestChunks(entry.manifestHash, entry.fileSha256, entry.size);
          }
          exported = srcFt.exportSnapshot(targetDir, "__live__", exportOptions);
        }
        journal = newExportJournal(exported.targetDir);
        journal.files = small;
        exportJournals.set(exported, journal);
        if (small.size !== exported.files.length)
          throw new Error("ERR_EXPORT_INCOMPLETE 未能确认普通文件归属，请检查核心模块版本");
        cowClonedFiles += await this.exportLargeEntries(
          exported.targetDir, journal, largeEntries, cowOk ? srcFt.root : null,
        );
        await verifyExport(exported.targetDir, journal, this.largeCas.maxBytes);
      } finally {
        srcFt.close();
      }

      const materializedBytes = measureDirBytes(exported.targetDir);

      // Initialize an independent ForkTrace ledger on the new branch directory,
      // linked to the shared CAS object pool so zero duplicate blobs are stored!
      const expectedHome = path.join(this.home, "s", journal.rootId);
      const existed = fs.existsSync(expectedHome);
      const openedChild = await this.openForkTrace(exported.targetDir);
      if (!existed && openedChild.snapHome === expectedHome) journal.createdHome = expectedHome;
      const childFt = openedChild.ft;
      childSnapHome = openedChild.snapHome;
      let childInit;
      try {
        const rootNode = childFt.init();
        try { childFt.attachAlternateObjects(this.cas.objectsDir); } catch { /* ignore */ }
        const label = `分支 ${branchName}（源自 ${parentSessionId.slice(0, 14)}${parentTurn != null ? ` 第 ${parentTurn} 轮` : ""}）`;
        const identity = childFt.identity();
        childInit = {
          projectId: identity.project_id,
          nodeId: rootNode.id,
          sha: rootNode.sha,
          label,
          snapHome: childSnapHome,
        };
      } finally {
        childFt.close();
      }

      // Compact into shared CAS pool so child shadow.git stays near 0 bytes
      if (!this.hasActivePoolWrites()) {
        try {
          this.cas.maybeAutoCompact(80);
        } catch {
          /* ignore */
        }
      }

      checkExportStamps(exported.targetDir, journal);
      for (const entry of largeEntries) {
        this.primeLargeStatCache(exported.targetDir, entry.relPath, entry.manifestHash, entry.fileSha256);
      }
      const result = {
        ...exported,
        sourceSnapHome,
        childSnapHome,
        materializedBytes,
        cowClonedFiles,
        largeEntries,
        largeFilesCount: largeEntries.length,
        oversizedFiles,
        childProject: childInit,
      };
      exportJournals.set(result, journal);
      return result;
    } catch (err) {
      if (exported) {
        const kept = this.cleanupFailedMaterialization(exported, targetExistedBefore);
        if (kept.length) err.message += "，已保留外部修改：" + kept.join("、");
      }
      throw err;
    }
  }

  recordFork(record) {
    const now = Date.now();
    const baseSha = record.baseSha ?? null;
    this.db
      .prepare(
        `INSERT OR REPLACE INTO branch_forks
          (child_session_id, parent_session_id, parent_seq, parent_turn, parent_message_id,
           branch_name, source_cwd, target_cwd, snapshot_mode, source_node_id, created_at,
           status, base_node_id, base_sha, child_snap_home, source_snap_home, materialized_bytes,
           large_files_count, last_coherent_sha, last_coherent_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.childSessionId,
        record.parentSessionId,
        record.parentSeq,
        record.parentTurn ?? null,
        record.parentMessageId ?? null,
        record.branchName,
        record.sourceCwd ?? null,
        record.targetCwd ?? null,
        record.snapshotMode,
        record.sourceNodeId ?? null,
        now,
        record.status ?? "active",
        record.baseNodeId ?? null,
        baseSha,
        record.childSnapHome ?? null,
        record.sourceSnapHome ?? null,
        record.materializedBytes ?? 0,
        record.largeFilesCount ?? (Array.isArray(record.largeEntries) ? record.largeEntries.length : 0),
        baseSha,
        baseSha ? now : 0,
      );
    if (Array.isArray(record.largeEntries)) {
      this.saveLargeBranchStage(record.childSessionId, "base", record.largeEntries);
      this.saveLargeBranchStage(record.childSessionId, "coherent", record.largeEntries);
    }
    return { ...record, createdAt: now };
  }

  forkRows() {
    return this.db.prepare("SELECT * FROM branch_forks ORDER BY created_at DESC, rowid DESC").all();
  }

  /**
   * Automatic startup recovery for power-loss / crash interrupted transitions:
   * - `cherry_pick_ops(status='applying')` -> rolls back swapped `.ft-orig-*` files
   * - `branch_forks(status='freezing')` -> verifies snapshot/chunks and rolls forward to `frozen` (or `needs_repair`)
   * - `branch_forks(status='thawing')` -> rolls back `(dev, ino)` journaled files and restores `frozen` (or `needs_repair`)
   * - `branch_forks(status='frozen')` with missing `.forktrace-frozen.json` -> rebuilds marker when directory is clean & verified
   */
  recoverPendingTransitions() {
    const report = {
      recoveredFreezing: [],
      recoveredThawing: [],
      rebuiltMarkers: [],
      rolledBackCherryPicks: [],
      markedNeedsRepair: [],
    };

    // Both forward and reverse swaps have durable before/after versions.
    const pendingPicks = this.db.prepare(
      "SELECT * FROM cherry_pick_ops WHERE status IN ('applying','undoing') ORDER BY created_at DESC"
    ).all();
    for (const op of pendingPicks) {
      try {
        rollbackBatch(op);
        this.db.prepare("UPDATE cherry_pick_ops SET status='rolled_back' WHERE tx_id=?").run(op.tx_id);
        report.rolledBackCherryPicks.push(op.tx_id);
      } catch (err) {
        this.db.prepare("UPDATE cherry_pick_ops SET status='needs_repair' WHERE tx_id=?").run(op.tx_id);
        report.markedNeedsRepair.push({ txId: op.tx_id, reason: err.message });
      }
    }

    // 2. Recover interrupted freeze/thaw transitions & missing markers on owned directories
    const seen = new Set();
    for (const row of this.forkRows()) {
      const dir = row.snapshot_mode === "memory-only" ? null : row.target_cwd;
      const key = dir && directoryKey(dir);
      const superseded = key && seen.has(key);
      if (key) seen.add(key);
      if (superseded || !dir) continue;

      const verifyFrozenSnapshot = () => {
        if (!row.frozen_sha) return { ok: false, error: "缺少归档快照 SHA" };
        const shadowGit = this.findShadowGitInSnapHome(row.child_snap_home);
        const gitOk = this.cas.verifyCommitTree(row.frozen_sha, shadowGit);
        if (!gitOk.ok) return gitOk;
        const largeRows = this.getLargeBranchStage(row.child_session_id, "frozen");
        for (const e of largeRows) {
          try {
            const v = this.largeCas.restoreToFd(e.manifestHash, null);
            if (v.fileSha256 !== e.fileSha256) {
              return { ok: false, error: `大文件分块哈希不匹配 ${e.relPath}` };
            }
          } catch (err) {
            return { ok: false, error: err?.message || String(err) };
          }
        }
        const versions = new Map(gitOk.blobs);
        for (const e of largeRows) versions.set(e.relPath, "sha256:" + e.fileSha256);
        return { ok: true, largeCount: largeRows.length, versions };
      };

      const markRepair = (reason) => {
        this.db
          .prepare(
            "UPDATE branch_forks SET status = 'needs_repair', repair_reason = ? WHERE child_session_id = ?",
          )
          .run(reason, row.child_session_id);
        report.markedNeedsRepair.push({ childSessionId: row.child_session_id, reason });
      };

      if (row.status === "freezing") {
        if (!fs.existsSync(dir)) {
          markRepair("归档中断且分支目录已不存在");
          continue;
        }
        try {
          if (row.child_snap_home && path.basename(row.child_snap_home) !== dirIdentityHash(dir)) {
            markRepair("归档中断且分支目录身份已变化");
            continue;
          }
          const snapCheck = verifyFrozenSnapshot();
          if (!snapCheck.ok) {
            markRepair("归档中断且快照校验失败：" + snapCheck.error);
            continue;
          }
          const oversized = JSON.parse(row.frozen_oversized_json || "[]");
          const skipped = new Set(oversized.map((o) => o.relPath));
          const jRows = this.db
            .prepare(
              "SELECT rel_path, dev, ino FROM branch_tx_journal WHERE child_session_id = ? AND op = 'freeze'",
            )
            .all(row.child_session_id);
          const ready = [];
          for (const j of jRows) {
            if (skipped.has(j.rel_path)) continue;
            const full = checkedFile(dir, j.rel_path);
            const now = fs.lstatSync(full, { bigint: true, throwIfNoEntry: false });
            if (!now) continue;
            const hash = snapCheck.versions.get(j.rel_path);
            if (!hash || (j.dev && (now.dev.toString() !== j.dev || now.ino.toString() !== j.ino)))
              throw new Error("归档中断后文件身份变化：" + j.rel_path);
            ready.push({ rel: j.rel_path, hash, id: checkVersion(full, hash) });
          }
          for (const f of ready) {
            const full = checkedFile(dir, f.rel);
            checkVersion(full, f.hash, f.id);
            fs.rmSync(full, { force: true });
          }
          try {
            this.db
              .prepare("DELETE FROM large_stat_cache WHERE dir_id = ?")
              .run(dirIdentityHash(dir));
          } catch {
            /* ignore */
          }
          this.pruneArchivedParents(dir, jRows.filter(j => !skipped.has(j.rel_path)).map(j => j.rel_path));
          this.writeFrozenMarkerAtomic(dir, {
            frozen: true,
            childSessionId: row.child_session_id,
            branchName: row.branch_name,
            frozenNodeId: row.frozen_node_id,
            frozenSha: row.frozen_sha,
            frozenLargeFiles: snapCheck.largeCount,
            oversizedFiles: oversized,
            frozenAt: new Date().toISOString(),
            recoveredFromCrash: true,
            note: "此分支文件已归档至 ForkTrace 共享增量快照池（含大文件 FastCDC 分块），可在 DeepSeek Harness 插件中一键恢复或挑回好代码。",
          });
          const afterBytes = measureDirBytes(dir);
          const beforeRecorded = Number(row.frozen_reclaimed_bytes || 0);
          const reclaimed = Math.max(0, beforeRecorded - afterBytes);
          this.db.exec("BEGIN IMMEDIATE");
          try {
            this.db
              .prepare(
                `UPDATE branch_forks
                 SET status = 'frozen', frozen_reclaimed_bytes = ?, repair_reason = NULL
                 WHERE child_session_id = ?`,
              )
              .run(reclaimed, row.child_session_id);
            this.db
              .prepare("DELETE FROM branch_tx_journal WHERE child_session_id = ? AND op = 'freeze'")
              .run(row.child_session_id);
            this.db.exec("COMMIT");
          } catch (err) {
            this.db.exec("ROLLBACK");
            throw err;
          }
          report.recoveredFreezing.push(row.child_session_id);
        } catch (err) {
          markRepair("归档自动完成失败：" + (err?.message || String(err)));
        }
        continue;
      }

      if (row.status === "thawing") {
        if (!fs.existsSync(dir)) {
          markRepair("恢复中断且分支目录已不存在");
          continue;
        }
        try {
          if (row.child_snap_home && path.basename(row.child_snap_home) !== dirIdentityHash(dir)) {
            markRepair("恢复中断且分支目录身份已变化");
            continue;
          }
          const snapCheck = verifyFrozenSnapshot();
          if (!snapCheck.ok) {
            markRepair("恢复中断且归档快照校验失败：" + snapCheck.error);
            continue;
          }
          const jRows = this.db
            .prepare(
              `SELECT rel_path, dev, ino, created_dirs_json
               FROM branch_tx_journal
               WHERE child_session_id = ? AND op = 'thaw'
               ORDER BY rowid DESC`,
            )
            .all(row.child_session_id);
          let createdDirs = [];
          const ready = [];
          for (const j of jRows) {
            if (j.rel_path === "__dirs__") {
              try {
                createdDirs = JSON.parse(j.created_dirs_json || "[]");
              } catch {
                createdDirs = [];
              }
              continue;
            }
            const file = checkedFile(dir, j.rel_path);
            const now = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
            if (!now) continue;
            if (now.dev.toString() !== j.dev || now.ino.toString() !== j.ino) {
              throw new Error(`恢复中断后文件已被外部修改：${j.rel_path}`);
            }
            const hash = snapCheck.versions.get(j.rel_path);
            if (!hash) throw new Error("无法确定恢复文件的原始内容：" + j.rel_path);
            ready.push({ rel: j.rel_path, hash, id: checkVersion(file, hash) });
          }
          for (const f of ready) {
            const full = checkedFile(dir, f.rel);
            checkVersion(full, f.hash, f.id);
            fs.unlinkSync(full);
          }
          removeCreatedDirs(dir, createdDirs);
          const markerPath = path.join(dir, FROZEN_MARKER);
          if (!fs.existsSync(markerPath)) {
            const oversized = JSON.parse(row.frozen_oversized_json || "[]");
            this.writeFrozenMarkerAtomic(dir, {
              frozen: true,
              childSessionId: row.child_session_id,
              branchName: row.branch_name,
              frozenNodeId: row.frozen_node_id,
              frozenSha: row.frozen_sha,
              frozenLargeFiles: snapCheck.largeCount,
              oversizedFiles: oversized,
              frozenAt: new Date().toISOString(),
              recoveredFromCrash: true,
              note: "此分支文件已归档至 ForkTrace 共享增量快照池（含大文件 FastCDC 分块），可在 DeepSeek Harness 插件中一键恢复或挑回好代码。",
            });
          }
          this.db.exec("BEGIN IMMEDIATE");
          try {
            this.db
              .prepare(
                "UPDATE branch_forks SET status = 'frozen', repair_reason = NULL WHERE child_session_id = ?",
              )
              .run(row.child_session_id);
            this.db
              .prepare("DELETE FROM branch_tx_journal WHERE child_session_id = ? AND op = 'thaw'")
              .run(row.child_session_id);
            this.db.exec("COMMIT");
          } catch (err) {
            this.db.exec("ROLLBACK");
            throw err;
          }
          report.recoveredThawing.push(row.child_session_id);
        } catch (err) {
          markRepair(err?.message || String(err));
        }
        continue;
      }

      if (row.status === "frozen" && fs.existsSync(dir)) {
        const markerPath = path.join(dir, FROZEN_MARKER);
        if (!fs.existsSync(markerPath)) {
          try {
            if (row.child_snap_home && path.basename(row.child_snap_home) !== dirIdentityHash(dir)) {
              continue;
            }
            const oversized = JSON.parse(row.frozen_oversized_json || "[]");
            const allowedRel = new Set(oversized.map((o) => o.relPath));
            let hasUnexpected = false;
            const checkClean = (relDir) => {
              const abs = relDir ? path.join(dir, relDir) : dir;
              for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
                const rel = relDir ? `${relDir}/${e.name}` : e.name;
                if (e.isSymbolicLink()) {
                  hasUnexpected = true;
                  return;
                }
                if (e.isDirectory()) checkClean(rel);
                else if (!allowedRel.has(rel)) {
                  hasUnexpected = true;
                  return;
                }
              }
            };
            checkClean("");
            if (hasUnexpected) continue;
            const snapCheck = verifyFrozenSnapshot();
            if (!snapCheck.ok) continue;
            this.writeFrozenMarkerAtomic(dir, {
              frozen: true,
              childSessionId: row.child_session_id,
              branchName: row.branch_name,
              frozenNodeId: row.frozen_node_id,
              frozenSha: row.frozen_sha,
              frozenLargeFiles: snapCheck.largeCount,
              oversizedFiles: oversized,
              frozenAt: new Date().toISOString(),
              rebuiltMarker: true,
              note: "此分支归档标记已由 ForkTrace 从数据库与完整快照自动重建。",
            });
            report.rebuiltMarkers.push(row.child_session_id);
          } catch {
            /* let resolveForks report marker unavailable */
          }
        }
      }
    }

    return report;
  }

  // Resolve ownership across all sessions before filtering or limiting results.
  resolveForks(match, limit = Infinity) {
    const seen = new Set();
    const result = [];
    const sessionsWithTurns = new Set(
      this.db
        .prepare("SELECT DISTINCT session_id FROM turn_snapshots WHERE consistency != 'dirty'")
        .all()
        .map((r) => r.session_id),
    );
    for (const row of this.forkRows()) {
      const dir = row.snapshot_mode === "memory-only" ? null : row.target_cwd;
      const key = dir && directoryKey(dir);
      const duplicate = key && seen.has(key);
      if (key) seen.add(key);
      if (!match(row)) continue;
      let issue = null;
      if (duplicate) issue = "历史记录 · 目录已由新分支使用";
      else if (row.status === "needs_repair") {
        issue = "状态异常需修复 · " + (row.repair_reason || "前次归档或恢复中断");
      } else if (row.status === "freezing" || row.status === "thawing") {
        issue = row.status === "freezing" ? "正在归档中" : "正在恢复中";
      } else if (dir) {
        try {
          const id = dirIdentityHash(dir);
          const marker = path.join(dir, FROZEN_MARKER);
          if (row.child_snap_home && path.basename(row.child_snap_home) !== id) {
            issue = "目录已被替换";
          } else if (row.status === "frozen" || fs.existsSync(marker)) {
            const data = JSON.parse(fs.readFileSync(marker, "utf8"));
            if (row.status !== "frozen" || data.childSessionId !== row.child_session_id ||
                data.frozenNodeId !== row.frozen_node_id || data.frozenSha !== row.frozen_sha) {
              issue = "归档标记与分支不匹配";
            }
          }
        } catch {
          issue = fs.existsSync(dir) ? "目录或归档标记不可用" : "目录已丢失";
        }
      }
      const actualDiskBytes = !issue && dir && fs.existsSync(dir) ? measureDirBytes(dir) : 0;
      const canRebuild =
        row.snapshot_mode !== "memory-only" &&
        Boolean(
          row.frozen_sha ||
            row.last_coherent_sha ||
            row.base_sha ||
            sessionsWithTurns.has(row.child_session_id),
        );
      result.push({
        ...row,
        issue,
        superseded: Boolean(duplicate),
        can_rebuild: canRebuild,
        currentDiskBytes: !issue && dir && row.status !== "frozen" ? actualDiskBytes : 0,
        frozenResidualBytes: !issue && dir && row.status === "frozen" ? actualDiskBytes : 0,
        actualDiskBytes,
      });
      if (result.length >= limit) break;
    }
    return result;
  }

  listForksForSession(parentSessionId) {
    return parentSessionId ? this.resolveForks(r => r.parent_session_id === parentSessionId, 30) : [];
  }

  listAllForks(limit = 50) {
    return this.resolveForks(() => true).filter(r => !r.superseded).slice(0, limit);
  }

  getForkOrigin(childSessionId) {
    return this.resolveForks(r => r.child_session_id === childSessionId, 1)[0] ?? null;
  }

  requireOwnedFork(childSessionId) {
    const rec = this.getForkOrigin(childSessionId);
    if (!rec) throw new Error("ERR_FORK_NOT_FOUND 找不到该分支记录");
    if (rec.issue) throw new Error("ERR_BRANCH_UNAVAILABLE " + rec.issue);
    return rec;
  }

  /**
   * Freeze a branch directory: capture its final state into the delta-compressed shared CAS pool,
   * then delete the working-tree files in target_cwd to reclaim ~100% disk space.
   * The branch remains fully cherry-pickable and thawable at any time!
   */
  async freezeBranch(childSessionId) {
    const rec = this.requireOwnedFork(childSessionId);
    if (rec.snapshot_mode === "memory-only" || !rec.target_cwd) {
      throw new Error("ERR_MEMORY_ONLY_BRANCH 仅记忆分叉没有独立目录可归档");
    }
    if (rec.status === "frozen") {
      return {
        ok: true,
        alreadyFrozen: true,
        childSessionId,
        frozenNodeId: rec.frozen_node_id,
        bytesReclaimed: rec.frozen_reclaimed_bytes,
      };
    }
    if (!fs.existsSync(rec.target_cwd)) {
      throw new Error("ERR_TARGET_MISSING 分支目录已不存在");
    }

    const snapHome = rec.child_snap_home || this.snapshotHomeFor(rec.target_cwd);
    const freezePrepared = await this.withPoolWriteLock("freezeBranch", async (lease) => {
      const { ft } = await this.openForkTrace(rec.target_cwd, snapHome);
      let finalNode;
      const versions = new Map();
      const identities = new Map();
      let baselineSmallPaths = [];
      try {
        let st;
        try {
          st = ft.status();
        } catch {
          ft.init();
          st = ft.status();
        }
        if (st.dirty.length > 0) {
          finalNode = ft.checkpoint(`归档前最终快照 · ${rec.branch_name}`, st.project_id);
        } else {
          finalNode = st.nodes.find((n) => n.id === st.current) || st.nodes.at(-1);
        }
        for (const e of ft.readSnapshotTree(finalNode.id).entries) {
          versions.set(e.path, e.oid);
          identities.set(e.path, fs.lstatSync(checkedFile(rec.target_cwd, e.path), { bigint: true }));
        }
        if (rec.base_node_id && st.nodes.some((n) => n.id === rec.base_node_id)) {
          baselineSmallPaths = ft.readSnapshotTree(rec.base_node_id).entries.map((e) => e.path);
        }
      } finally {
        ft.close();
      }

      // Ensure final snapshot objects are safely delta-packed into shared CAS pool BEFORE deleting files
      const branchShadowGit = path.join(ft.storage, "shadow.git");
      await this.cas.compactRepoAsync(branchShadowGit);
      const gitVerified = await this.cas.verifyCommitTreeAsync(finalNode.sha, branchShadowGit);
      if (!gitVerified.ok) throw new Error("ERR_SNAPSHOT_CORRUPT " + gitVerified.error);

      if (baselineSmallPaths.length === 0 && rec.base_sha) {
        const verifiedBase = await this.cas.verifyCommitTreeAsync(rec.base_sha, branchShadowGit);
        if (verifiedBase.ok) {
          baselineSmallPaths = (verifiedBase.blobs || []).map(([p]) => p);
        }
      }
      const baselineLargePaths = this.getLargeBranchStage(childSessionId, "base").map(
        (e) => e.relPath,
      );
      const baselineCandidates = [
        ...new Set([...baselineSmallPaths, ...baselineLargePaths]),
      ];

      // Capture current large files (> 5 MB .. <= 1 GB) into streaming FastCDC pool BEFORE deleting them
      const largeFreeze = await this.ingestWorkspaceLargeFiles(rec.target_cwd, {
        verifyContent: true,
        lease,
      });
      // Verify both the stored chunks and the live content before removing any files.
      const stamps = new Map();
      const verified = [];
      for (const entry of largeFreeze.entries) {
        const file = checkedFile(rec.target_cwd, entry.relPath);
        const stamp = fileStamp(file);
        // A custom streaming threshold below the Git limit can include the same file
        // in both snapshots. Require the original Git version to still match.
        if (versions.has(entry.relPath)) {
          checkVersion(file, versions.get(entry.relPath), fileId(identities.get(entry.relPath)));
        }
        verified.push(await this.largeCas.verifySnapshotPayload(entry, file, lease, { forceRead: true }));
        const live = await hashFileStream(file, this.largeCas.maxBytes);
        if (live.sha256 !== entry.fileSha256 ||
            fileStamp(file) !== stamp) throw new Error("ERR_FILE_CHANGED 归档校验失败：" + entry.relPath);
        stamps.set(entry.relPath, stamp);
        versions.set(entry.relPath, "sha256:" + entry.fileSha256);
        identities.set(entry.relPath, fs.lstatSync(file, { bigint: true }));
      }

      this.checkVerifiedPayloads(verified);
      this.requireOwnedFork(childSessionId);
      const beforeBytes = measureDirBytes(rec.target_cwd);
      const allToRemove = [...versions.keys()];
      const preservedMap = new Map(
        [
          ...(largeFreeze.oversized || []),
          ...(largeFreeze.policyIgnored || []),
          ...(largeFreeze.gitIgnored || []),
        ].map((f) => [f.relPath, f]),
      );
      // Persist ignore judgments for ALL baseline paths (even files already removed from disk)
      // so pre-archive and post-archive cherry-pick previews stay 100% consistent.
      if (baselineCandidates.length > 0) {
        const branchPolicyIgnore = projectIgnore(rec.target_cwd);
        const baselineGitIgnored = gitCheckIgnored(
          rec.target_cwd,
          baselineCandidates,
          this.cas.gitDir,
        );
        for (const rel of baselineCandidates) {
          if (preservedMap.has(rel)) continue;
          if (branchPolicyIgnore(rel)) {
            preservedMap.set(rel, { relPath: rel, size: 0, policyIgnored: true });
          } else if (baselineGitIgnored.has(rel)) {
            preservedMap.set(rel, { relPath: rel, size: 0, gitIgnored: true });
          }
        }
      }
      const preservedOnFreeze = [...preservedMap.values()];
      const skipped = new Set(preservedOnFreeze.map((f) => f.relPath));
      const filesToRemove = allToRemove.filter((rel) => !skipped.has(rel));
      for (const rel of filesToRemove) {
        const file = checkedFile(rec.target_cwd, rel);
        if (stamps.has(rel)) {
          if (fileStamp(file) !== stamps.get(rel)) throw new Error("ERR_FILE_CHANGED 归档前文件已变化：" + rel);
        } else {
          checkVersion(file, versions.get(rel), fileId(identities.get(rel)));
        }
      }

      // Persist FREEZING state + verified snapshot IDs + journal BEFORE deleting any workspace file!
      const oversizedJson = JSON.stringify(preservedOnFreeze);
      const latestTurnRow = this.db
        .prepare("SELECT MAX(created_at) AS maxAt FROM turn_snapshots WHERE session_id = ?")
        .get(childSessionId);
      const freezeCoherentAt = Math.max(
        Date.now(),
        Number(rec.last_coherent_at || 0),
        Number(latestTurnRow?.maxAt || 0) + 1,
      );
      this.db.exec("BEGIN IMMEDIATE");
      try {
        this.db
          .prepare("DELETE FROM large_branch_baselines WHERE child_session_id = ? AND stage IN ('frozen', 'coherent')")
          .run(childSessionId);
        const insBase = this.db.prepare(
          `INSERT INTO large_branch_baselines
            (child_session_id, stage, rel_path, manifest_hash, file_sha256, size)
           VALUES (?, ?, ?, ?, ?, ?)`,
        );
        for (const e of largeFreeze.entries) {
          insBase.run(childSessionId, "frozen", e.relPath, e.manifestHash, e.fileSha256, e.size);
          insBase.run(childSessionId, "coherent", e.relPath, e.manifestHash, e.fileSha256, e.size);
        }
        this.db
          .prepare("DELETE FROM branch_tx_journal WHERE child_session_id = ? AND op = 'freeze'")
          .run(childSessionId);
        const insJournal = this.db.prepare(
          `INSERT INTO branch_tx_journal (child_session_id, op, rel_path, dev, ino) VALUES (?, 'freeze', ?, ?, ?)`,
        );
        for (const rel of filesToRemove) {
          const st = identities.get(rel);
          insJournal.run(childSessionId, rel, st.dev.toString(), st.ino.toString());
        }
        this.db
          .prepare(
            `UPDATE branch_forks
             SET status = 'freezing',
                 frozen_node_id = ?,
                 frozen_sha = ?,
                 frozen_reclaimed_bytes = ?,
                 child_snap_home = ?,
                 large_files_count = ?,
                 frozen_oversized_json = ?,
                 frozen_large_recorded = 1,
                 last_coherent_sha = ?,
                 last_coherent_at = ?,
                 repair_reason = NULL
             WHERE child_session_id = ?`,
          )
          .run(
            finalNode.id,
            finalNode.sha,
            beforeBytes,
            snapHome,
            largeFreeze.entries.length,
            oversizedJson,
            finalNode.sha,
            freezeCoherentAt,
            childSessionId,
          );
        this.db.exec("COMMIT");
      } catch (err) {
        this.db.exec("ROLLBACK");
        throw err;
      }

      return {
        finalNode,
        largeFreeze,
        stamps,
        versions,
        identities,
        beforeBytes,
        preservedOnFreeze,
        filesToRemove,
      };
    });

    const {
      finalNode,
      largeFreeze,
      stamps,
      versions,
      identities,
      beforeBytes,
      preservedOnFreeze,
      filesToRemove,
    } = freezePrepared;

    try {
      for (const rel of filesToRemove) {
        const full = checkedFile(rec.target_cwd, rel);
        if (stamps.has(rel)) {
          if (fileStamp(full) !== stamps.get(rel)) throw new Error("ERR_FILE_CHANGED 归档期间文件变化：" + rel);
          await fs.promises.unlink(full);
        } else {
          checkVersion(full, versions.get(rel), fileId(identities.get(rel)));
          fs.rmSync(full, { force: true });
        }
      }
    } catch (err) {
      this.db.prepare("UPDATE branch_forks SET status='needs_repair', repair_reason=? WHERE child_session_id=?")
        .run("归档未完成，已保留现场：" + err.message, childSessionId);
      throw err;
    }
    try {
      this.db
        .prepare("DELETE FROM large_stat_cache WHERE dir_id = ?")
        .run(dirIdentityHash(rec.target_cwd));
    } catch {
      /* ignore */
    }
    this.pruneArchivedParents(rec.target_cwd, filesToRemove);

    // Atomically write frozen marker before flipping DB status from FREEZING -> FROZEN
    this.writeFrozenMarkerAtomic(rec.target_cwd, {
      frozen: true,
      childSessionId,
      branchName: rec.branch_name,
      frozenNodeId: finalNode.id,
      frozenSha: finalNode.sha,
      frozenLargeFiles: largeFreeze.entries.length,
      oversizedFiles: preservedOnFreeze,
      frozenAt: new Date().toISOString(),
      note: "此分支文件已归档至 ForkTrace 共享增量快照池（含大文件 FastCDC 分块），可在 DeepSeek Harness 插件中一键恢复或挑回好代码。",
    });

    const afterBytes = measureDirBytes(rec.target_cwd);
    const bytesReclaimed = Math.max(0, beforeBytes - afterBytes);

    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(
          `UPDATE branch_forks
           SET status = 'frozen',
               frozen_reclaimed_bytes = ?,
               repair_reason = NULL
           WHERE child_session_id = ?`,
        )
        .run(bytesReclaimed, childSessionId);
      this.db
        .prepare("DELETE FROM branch_tx_journal WHERE child_session_id = ? AND op = 'freeze'")
        .run(childSessionId);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }

    return {
      ok: true,
      childSessionId,
      branchName: rec.branch_name,
      frozenNodeId: finalNode.id,
      frozenLargeFiles: largeFreeze.entries.length,
      bytesReclaimed,
      frozenResidualBytes: afterBytes,
      oversizedFiles: largeFreeze.oversized,
      targetCwd: rec.target_cwd,
    };
  }

  /**
   * Thaw (restore) a frozen branch directory back to disk from the shared CAS pool
   * and streaming FastCDC large-file pool with persistent crash journal + atomic rollback.
   */
  async thawBranch(childSessionId) {
    const rec = this.requireOwnedFork(childSessionId);
    if (rec.status !== "frozen" || !rec.frozen_node_id) {
      return {
        ok: true,
        alreadyActive: true,
        childSessionId,
        targetCwd: rec.target_cwd,
      };
    }
    const snapHome = rec.child_snap_home;
    if (!snapHome || !rec.target_cwd) {
      throw new Error("ERR_SNAPSHOT_UNAVAILABLE 缺少归档快照存储路径");
    }
    const markerPath = path.join(rec.target_cwd, FROZEN_MARKER);

    const marker = fs.readFileSync(markerPath);
    let markerData = {};
    try {
      markerData = JSON.parse(marker.toString("utf8"));
    } catch {
      markerData = {};
    }
    const dbOversized = (() => {
      try {
        return JSON.parse(rec.frozen_oversized_json || "[]");
      } catch {
        return [];
      }
    })();
    const preservedOversized = new Set(
      [...(markerData.oversizedFiles || []), ...dbOversized]
        .map((o) => o?.relPath)
        .filter(Boolean),
    );
    const { ft } = await this.openForkTrace(rec.target_cwd, snapHome);
    const largeEntries = this.getLargeBranchStage(childSessionId, "frozen");
    const written = [];
    const created = [];
    let enteredThawing = false;
    let removedMarker = false;
    let transaction = false;
    try {
      const tree = ft.readSnapshotTree(rec.frozen_node_id);
      const smallEntriesToRestore = tree.entries.filter((e) => !preservedOversized.has(e.path));
      this.requireOwnedFork(childSessionId);
      const smallPaths = new Set(smallEntriesToRestore.map((e) => e.path));
      for (const { path: rel } of smallEntriesToRestore) {
        if (fs.existsSync(checkedFile(rec.target_cwd, rel))) {
          throw new Error("ERR_RESTORE_CONFLICT 恢复目标已存在：" + rel);
        }
      }
      for (const entry of largeEntries) {
        if (smallPaths.has(entry.relPath) || preservedOversized.has(entry.relPath)) continue;
        if (fs.existsSync(checkedFile(rec.target_cwd, entry.relPath))) {
          throw new Error("ERR_RESTORE_CONFLICT 恢复目标已存在：" + entry.relPath);
        }
      }

      // Enter THAWING state persistently before creating any directory or file
      this.db.exec("BEGIN IMMEDIATE");
      try {
        this.db
          .prepare("DELETE FROM branch_tx_journal WHERE child_session_id = ? AND op = 'thaw'")
          .run(childSessionId);
        this.db
          .prepare("UPDATE branch_forks SET status = 'thawing', repair_reason = NULL WHERE child_session_id = ?")
          .run(childSessionId);
        this.db.exec("COMMIT");
        enteredThawing = true;
      } catch (err) {
        this.db.exec("ROLLBACK");
        throw err;
      }

      const insThawFile = this.db.prepare(
        `INSERT OR REPLACE INTO branch_tx_journal
          (child_session_id, op, rel_path, dev, ino, created_dirs_json)
         VALUES (?, 'thaw', ?, ?, ?, NULL)`,
      );
      const syncCreatedDirs = () => {
        this.db
          .prepare(
            `INSERT OR REPLACE INTO branch_tx_journal
              (child_session_id, op, rel_path, dev, ino, created_dirs_json)
             VALUES (?, 'thaw', '__dirs__', NULL, NULL, ?)`,
          )
          .run(childSessionId, JSON.stringify(created));
      };

      for (const { path: rel } of smallEntriesToRestore) {
        const fileData = ft.readSnapshotFile(rel, rec.frozen_node_id);
        if (!fileData) throw new Error("ERR_SNAPSHOT_UNAVAILABLE 归档文件不可读：" + rel);
        const prevDirCount = created.length;
        const dest = checkedFile(rec.target_cwd, rel, true, created);
        if (created.length !== prevDirCount) syncCreatedDirs();
        const fd = fs.openSync(dest, "wx");
        try {
          const st = fs.fstatSync(fd, { bigint: true });
          // Register the exclusive creation in memory + SQLite journal BEFORE writing bytes
          written.push({ rel, stat: st });
          insThawFile.run(childSessionId, rel, st.dev.toString(), st.ino.toString());
          fs.writeFileSync(fd, fileData.bytes);
          written.at(-1).hash = fileData.oid || gitBlobHash(fileData.bytes);
        } finally {
          fs.closeSync(fd);
        }
      }
      for (const entry of largeEntries) {
        if (smallPaths.has(entry.relPath) || preservedOversized.has(entry.relPath)) continue;
        const prevDirCount = created.length;
        const dest = checkedFile(rec.target_cwd, entry.relPath, true, created);
        if (created.length !== prevDirCount) syncCreatedDirs();
        const fh = await fs.promises.open(dest, "wx");
        try {
          const st = await fh.stat({ bigint: true });
          written.push({ rel: entry.relPath, stat: st });
          insThawFile.run(childSessionId, entry.relPath, st.dev.toString(), st.ino.toString());
          await this.largeCas.restoreToHandleAsync(entry.manifestHash, fh);
          await fh.datasync();
          written.at(-1).hash = "sha256:" + entry.fileSha256;
        } finally {
          await fh.close();
        }
        this.primeLargeStatCache(
          rec.target_cwd,
          entry.relPath,
          entry.manifestHash,
          entry.fileSha256,
        );
      }
      this.db.exec("BEGIN IMMEDIATE");
      transaction = true;
      const currentRow = this.getForkOrigin(childSessionId);
      if (!currentRow || currentRow.superseded || currentRow.status !== "thawing") {
        throw new Error("ERR_BRANCH_UNAVAILABLE 恢复期间分支状态发生冲突");
      }
      const latestTurnRow = this.db
        .prepare("SELECT MAX(created_at) AS maxAt FROM turn_snapshots WHERE session_id = ?")
        .get(childSessionId);
      const thawCoherentAt = Math.max(
        Date.now(),
        Number(currentRow.last_coherent_at || 0),
        Number(latestTurnRow?.maxAt || 0) + 1,
      );
      const thawCoherentSha =
        currentRow.frozen_sha || rec.frozen_sha || currentRow.last_coherent_sha || null;
      this.db
        .prepare("DELETE FROM large_branch_baselines WHERE child_session_id = ? AND stage = 'coherent'")
        .run(childSessionId);
      const insCoherent = this.db.prepare(
        `INSERT INTO large_branch_baselines
          (child_session_id, stage, rel_path, manifest_hash, file_sha256, size)
         VALUES (?, 'coherent', ?, ?, ?, ?)`,
      );
      for (const entry of largeEntries) {
        insCoherent.run(
          childSessionId,
          entry.relPath,
          entry.manifestHash,
          entry.fileSha256,
          entry.size,
        );
      }
      this.db.prepare(
        `UPDATE branch_forks
         SET status = 'active',
             last_coherent_sha = COALESCE(?, last_coherent_sha),
             last_coherent_at = ?,
             frozen_node_id = NULL,
             frozen_sha = NULL,
             frozen_oversized_json = NULL,
             frozen_large_recorded = 0,
             frozen_reclaimed_bytes = 0,
             repair_reason = NULL
         WHERE child_session_id = ?`,
      ).run(thawCoherentSha, thawCoherentAt, childSessionId);
      this.db
        .prepare("DELETE FROM large_branch_baselines WHERE child_session_id = ? AND stage = 'frozen'")
        .run(childSessionId);
      this.db
        .prepare("DELETE FROM branch_tx_journal WHERE child_session_id = ? AND op = 'thaw'")
        .run(childSessionId);
      fs.unlinkSync(markerPath);
      removedMarker = true;
      this.db.exec("COMMIT");
      transaction = false;
    } catch (error) {
      const failures = [];
      const clean = fn => {
        try { fn(); } catch (e) { failures.push(e); }
      };
      if (transaction) clean(() => this.db.exec("ROLLBACK"));
      if (removedMarker) clean(() => fs.writeFileSync(markerPath, marker, { flag: "wx" }));
      for (const { rel, stat, hash } of written.reverse()) clean(() => {
        const file = checkedFile(rec.target_cwd, rel);
        const now = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
        if (!now) return;
        if (now.dev !== stat.dev || now.ino !== stat.ino) throw new Error("文件已被替换：" + rel);
        if (hash) checkVersion(file, hash, fileId(stat));
        fs.unlinkSync(file);
      });
      for (const dir of created.reverse()) clean(() => fs.rmdirSync(dir));
      if (enteredThawing) {
        clean(() => {
          if (failures.length === 0) {
            this.db
              .prepare("UPDATE branch_forks SET status = 'frozen', repair_reason = NULL WHERE child_session_id = ?")
              .run(childSessionId);
            this.db
              .prepare("DELETE FROM branch_tx_journal WHERE child_session_id = ? AND op = 'thaw'")
              .run(childSessionId);
          } else {
            this.db
              .prepare("UPDATE branch_forks SET status = 'needs_repair', repair_reason = ? WHERE child_session_id = ?")
              .run("恢复回滚未完全清理：" + error.message, childSessionId);
          }
        });
      }
      if (failures.length) throw new AggregateError([error, ...failures],
        "ERR_RESTORE_ROLLBACK 恢复未完成，部分文件清理失败：" + error.message);
      throw error;
    } finally {
      ft.close();
    }

    const restoredSmallPaths = new Set(written.map((w) => w.rel));
    for (const entry of largeEntries) {
      if (!restoredSmallPaths.has(entry.relPath)) continue;
      this.primeLargeStatCache(
        rec.target_cwd,
        entry.relPath,
        entry.manifestHash,
        entry.fileSha256,
      );
    }

    const restoredFiles = written.length;

    return {
      ok: true,
      childSessionId,
      branchName: rec.branch_name,
      restoredFiles,
      restoredLargeFiles: largeEntries.length,
      targetCwd: rec.target_cwd,
    };
  }

  /**
   * Compare a branch's current (or frozen!) files — including large files up to 1 GB —
   * against its fork baseline, returning ONLY changed files + diffs + conflict check.
   */
  async inspectCherryPick(childSessionId) {
    const rec = this.requireOwnedFork(childSessionId);
    if (rec.snapshot_mode === "memory-only" || !rec.target_cwd || !rec.source_cwd) {
      throw new Error("ERR_MEMORY_ONLY_BRANCH 仅记忆分叉没有独立文件改动");
    }
    if (!fs.existsSync(rec.source_cwd)) {
      throw new Error("ERR_SOURCE_MISSING 原项目目录已不存在");
    }

    if (rec.source_snap_home && path.basename(rec.source_snap_home) !== dirIdentityHash(rec.source_cwd)) {
      throw new Error("ERR_SOURCE_REPLACED 原项目目录已被替换，无法安全合回");
    }
    const childSnapHome = rec.child_snap_home || this.snapshotHomeFor(rec.target_cwd);
    const { ft: childFt } = await this.openForkTrace(rec.target_cwd, childSnapHome);
    let baseMap = new Map();
    let branchMap = new Map(); // rel -> { oid, bytes }
    try {
      const st = childFt.status();
      const hasLocalBase =
        rec.base_node_id && st.nodes.some((n) => n.id === rec.base_node_id);
      if (hasLocalBase) {
        const baseTree = childFt.readSnapshotTree(rec.base_node_id);
        for (const e of baseTree.entries) baseMap.set(e.path, e.oid);
      } else if (rec.base_sha) {
        // Rebuilt branch has a fresh child_snap_home ledger: read the original fork baseline
        // directly by commit SHA from the shared CAS pool!
        const shadowGit = this.findShadowGitInSnapHome(childSnapHome);
        const verifiedBase = this.cas.verifyCommitTree(rec.base_sha, shadowGit);
        if (!verifiedBase.ok) {
          throw new Error("ERR_BASE_MISSING 找不到分支基线快照：" + verifiedBase.error);
        }
        for (const [relPath, oid] of verifiedBase.blobs || []) {
          baseMap.set(relPath, oid);
        }
      } else {
        const fallbackBaseId = st.nodes[0]?.id;
        if (!fallbackBaseId) throw new Error("ERR_BASE_MISSING 找不到分支基线快照");
        const baseTree = childFt.readSnapshotTree(fallbackBaseId);
        for (const e of baseTree.entries) baseMap.set(e.path, e.oid);
      }

      if (rec.status === "frozen" && rec.frozen_node_id) {
        const frozenTree = childFt.readSnapshotTree(rec.frozen_node_id);
        for (const e of frozenTree.entries) {
          const f = childFt.readSnapshotFile(e.path, rec.frozen_node_id);
          if (f) branchMap.set(e.path, { oid: e.oid, bytes: f.bytes });
        }
      } else {
        // Capture current live state of the branch without mutating committed history
        const headNode = st.nodes.find((n) => n.id === st.current) || st.nodes.at(-1);
        const headTree = childFt.readSnapshotTree(headNode.id);
        const livePaths = new Set(headTree.entries.map((e) => e.path));
        for (const d of st.dirty) livePaths.add(d.path);
        for (const rel of livePaths) {
          if (rel === FROZEN_MARKER) continue;
          const full = checkedFile(rec.target_cwd, rel);
          if (fs.existsSync(full) && fs.lstatSync(full).isFile()) {
            const stFile = fs.lstatSync(full);
            if (stFile.size > this.largeCas.minBytes) continue; // Handled by large-file path below
            const bytes = fs.readFileSync(full);
            branchMap.set(rel, { oid: gitBlobHash(bytes), bytes });
          }
        }
      }
    } finally {
      childFt.close();
    }

    // Large files (> 5 MB .. <= 1 GB): base vs current/frozen branch
    const largeBaseMap = new Map(
      this.getLargeBranchStage(childSessionId, "base").map((e) => [e.relPath, e]),
    );
    const frozen = rec.status === "frozen";
    const scan = frozen
      ? scanLargeFiles(rec.target_cwd, {
          minBytes: this.largeCas.minBytes,
          maxBytes: this.largeCas.maxBytes,
          gitDir: this.cas.gitDir,
        })
      : await this.withPoolWriteLock("inspectCherryPick", (lease) =>
          this.ingestWorkspaceLargeFiles(rec.target_cwd, { lease }),
        );
    const largeBranchEntries = frozen ? this.getLargeBranchStage(childSessionId, "frozen") : scan.entries;
    // Excluded files (oversized, .forktraceignore, or .gitignore) are NEVER deletions!
    // Preserve exclusions even if a user later moves an excluded file away from a frozen branch.
    const skipped = new Map(
      [
        ...(scan.oversized || []),
        ...(scan.policyIgnored || []),
        ...(scan.gitIgnored || []),
      ].map((f) => [f.relPath, f]),
    );
    if (frozen) {
      try {
        const dbExcluded = JSON.parse(rec.frozen_oversized_json || "[]");
        for (const f of dbExcluded) {
          if (f?.relPath) skipped.set(f.relPath, f);
        }
      } catch {
        /* ignore */
      }
      const marker = JSON.parse(fs.readFileSync(path.join(rec.target_cwd, FROZEN_MARKER), "utf8"));
      for (const f of marker.oversizedFiles || []) skipped.set(f.relPath, f);
    } else if (fs.existsSync(rec.target_cwd)) {
      const baselineCandidates = [...new Set([...baseMap.keys(), ...largeBaseMap.keys()])];
      if (baselineCandidates.length > 0) {
        const branchGitIgnored = gitCheckIgnored(
          rec.target_cwd,
          baselineCandidates,
          this.cas.gitDir,
        );
        for (const rel of branchGitIgnored) {
          if (!skipped.has(rel)) {
            skipped.set(rel, { relPath: rel, size: 0, gitIgnored: true });
          }
        }
      }
    }
    const largeBranchMap = new Map(largeBranchEntries.map((e) => [e.relPath, e]));

    const sourceIgnored = projectIgnore(rec.source_cwd);
    const branchIgnored = projectIgnore(rec.target_cwd);
    const allCandidatePaths = [
      ...new Set([
        ...baseMap.keys(),
        ...branchMap.keys(),
        ...largeBaseMap.keys(),
        ...largeBranchMap.keys(),
      ]),
    ];
    const sourceGitIgnored =
      allCandidatePaths.length > 0
        ? gitCheckIgnored(rec.source_cwd, allCandidatePaths, this.cas.gitDir)
        : new Set();
    const allSmallPaths = [...new Set([...baseMap.keys(), ...branchMap.keys()])].sort();
    const changed = [];
    const expectedSourceHashes = Object.create(null);

    for (const rel of allSmallPaths) {
      if (skipped.has(rel) || sourceIgnored(rel) || branchIgnored(rel)) continue;
      // Skip paths whose branch version is currently a large file (handled via streaming LargeCasPool)
      if (largeBranchMap.has(rel)) continue;
      if (largeBaseMap.has(rel) && !branchMap.has(rel)) continue;

      const baseLarge = largeBaseMap.get(rel) ?? null;
      const baseOid = baseMap.get(rel) ?? null;
      const branchEntry = branchMap.get(rel) ?? null;
      const branchOid = branchEntry?.oid ?? null;
      if (!baseLarge && baseOid === branchOid) continue;

      const isSourceGitIgnored = sourceGitIgnored.has(rel);
      const srcFull = checkedFile(rec.source_cwd, rel);
      const srcExists = fs.existsSync(srcFull) && fs.lstatSync(srcFull).isFile();
      if (srcExists && fs.lstatSync(srcFull).size > this.largeCas.minBytes) {
        // Source file is large while branch version is small or deleted -> use streaming hash safely
        const h = await this.hashSourceLarge(rec.source_cwd, rel);
        const currentSourceOid = "sha256:" + h.sha256;
        expectedSourceHashes[rel] = currentSourceOid;
        const baseLargeOid = baseLarge ? "sha256:" + baseLarge.fileSha256 : null;
        const rawDiff = `[原目录文件为大文件 (${(h.size / (1024 * 1024)).toFixed(2)} MB) -> 分支版本 ${branchEntry?.bytes?.length ?? 0} B]`;
        changed.push({
          path: rel,
          kind: branchOid ? "modified" : "deleted",
          large: true,
          branchIsSmall: Boolean(branchOid),
          baseOid: baseLargeOid ?? baseOid,
          branchOid,
          currentSourceOid,
          alreadyApplied: false,
          sourceIgnored: isSourceGitIgnored,
          conflict: isSourceGitIgnored || (baseLargeOid ? currentSourceOid !== baseLargeOid : true),
          bytes: branchEntry?.bytes?.length ?? 0,
          diff: isSourceGitIgnored
            ? `[原目录 .gitignore 已忽略此路径，默认禁止覆盖]\n${rawDiff}`
            : rawDiff,
        });
        continue;
      }

      const srcBytes = srcExists ? fs.readFileSync(srcFull) : null;
      const currentSourceOid = srcBytes ? gitBlobHash(srcBytes) : null;
      expectedSourceHashes[rel] = currentSourceOid;

      const kind =
        !baseOid && !baseLarge && branchOid
          ? "added"
          : (baseOid || baseLarge) && !branchOid
            ? "deleted"
            : "modified";
      const alreadyApplied = currentSourceOid === branchOid;
      const conflict =
        !alreadyApplied &&
        (isSourceGitIgnored || (baseLarge ? true : currentSourceOid !== baseOid));
      const rawDiff = alreadyApplied
        ? "(原目录内容已与分支一致)"
        : buildLineDiff(srcBytes, branchEntry?.bytes ?? null, 100);
      const diff =
        !alreadyApplied && isSourceGitIgnored
          ? `[原目录 .gitignore 已忽略此路径，默认禁止覆盖]\n${rawDiff}`
          : rawDiff;

      changed.push({
        path: rel,
        kind,
        large: false,
        baseOid: baseLarge ? "sha256:" + baseLarge.fileSha256 : baseOid,
        branchOid,
        currentSourceOid,
        alreadyApplied,
        sourceIgnored: isSourceGitIgnored,
        conflict,
        bytes: branchEntry?.bytes?.length ?? 0,
        diff,
      });
    }

    // Streaming large-file diff & conflict check (never calls readFileSync on > 5 MB files!)
    const allLargePaths = [
      ...new Set([...largeBaseMap.keys(), ...largeBranchMap.keys()]),
    ].sort();

    for (const rel of allLargePaths) {
      if (skipped.has(rel) || sourceIgnored(rel) || branchIgnored(rel)) continue;
      const baseLarge = largeBaseMap.get(rel) ?? null;
      const branchLarge = largeBranchMap.get(rel) ?? null;
      if (!branchLarge && branchMap.has(rel)) continue; // Shrank to small file, handled above
      const baseSmallOid = !baseLarge && baseMap.has(rel) ? baseMap.get(rel) : null;
      const baseOid = baseLarge
        ? "sha256:" + baseLarge.fileSha256
        : baseSmallOid
          ? "small:" + baseSmallOid
          : null;
      const branchOid = branchLarge ? "sha256:" + branchLarge.fileSha256 : null;
      if (baseOid === branchOid) continue; // Unchanged large file

      const isSourceGitIgnored = sourceGitIgnored.has(rel);
      const srcInfo = await this.hashSourceLarge(rec.source_cwd, rel);
      const currentSourceOid = srcInfo.exists ? "sha256:" + srcInfo.sha256 : null;
      expectedSourceHashes[rel] = currentSourceOid;

      const kind =
        !baseOid && branchOid
          ? "added"
          : baseOid && !branchOid
            ? "deleted"
            : "modified";
      const alreadyApplied = currentSourceOid === branchOid;
      let sourceMatchesBase = currentSourceOid === baseOid;
      if (!sourceMatchesBase && baseSmallOid && srcInfo.exists && srcInfo.size <= this.largeCas.minBytes) {
        const smallSrcBytes = fs.readFileSync(checkedFile(rec.source_cwd, rel));
        sourceMatchesBase = gitBlobHash(smallSrcBytes) === baseSmallOid;
      }
      const conflict = !alreadyApplied && (isSourceGitIgnored || !sourceMatchesBase);
      const sizeMb = ((branchLarge?.size ?? 0) / (1024 * 1024)).toFixed(2);
      const srcMb = ((srcInfo.size ?? 0) / (1024 * 1024)).toFixed(2);
      const rawDiff = alreadyApplied
        ? "(原目录大文件内容已与分支一致)"
        : kind === "deleted"
          ? `[大文件删除 · 原目录 ${srcMb} MB]`
          : kind === "added"
            ? `[大文件新增 · ${sizeMb} MB · FastCDC 流式分块校验]`
            : `[大文件修改 · 原目录 ${srcMb} MB -> 分支 ${sizeMb} MB · FastCDC 流式分块校验]`;
      const diff =
        !alreadyApplied && isSourceGitIgnored
          ? `[原目录 .gitignore 已忽略此路径，默认禁止覆盖]\n${rawDiff}`
          : rawDiff;

      changed.push({
        path: rel,
        kind,
        large: true,
        branchManifestHash: branchLarge?.manifestHash ?? null,
        baseOid,
        branchOid,
        currentSourceOid,
        alreadyApplied,
        sourceIgnored: isSourceGitIgnored,
        conflict,
        bytes: branchLarge?.size ?? 0,
        diff,
      });
    }

    changed.sort((a, b) => a.path.localeCompare(b.path));

    return {
      ok: true,
      childSessionId,
      branchName: rec.branch_name,
      branchStatus: rec.status,
      sourceCwd: rec.source_cwd,
      targetCwd: rec.target_cwd,
      oversizedFiles: [...skipped.values()],
      files: changed,
      expectedSourceHashes,
      lastUndoableOp: this.getLastUndoableCherryPick(rec.source_cwd),
    };
  }

  // Apply and undo share a write-ahead log. An interrupted undo is rolled
  // back to the committed state, so the original operation remains retryable.
  async commitBatch({ id, root, snapHome, child, name, safety, plans, dirs, undoOf = null }) {
    const log = this.db;
    const pending = undoOf ? "undoing" : "applying";
    let items;
    const trustedBeforeStamps = new Map();
    const trustedAfterStamps = new Map();
    const verifiedBackupStamps = new Map();
    try {
      items = plans.map(p => {
        const dest = checkedFile(root, p.item.path);
        const beforeId = checkFastOrFull(dest, p.beforeHash, p.beforeId, p.beforeStamp);
        if (p.beforeStamp) trustedBeforeStamps.set(p.item.path, p.beforeStamp);
        const afterId = p.stageTmpPath
          ? checkFastOrFull(p.stageTmpPath, p.afterHash, p.afterId, p.afterStamp)
          : null;
        if (p.stageTmpPath && p.afterStamp) trustedAfterStamps.set(p.item.path, p.afterStamp);
        if (p.backupTmpPath) checkVersion(p.backupTmpPath, null);
        return {
          path: p.item.path, kind: p.item.kind, large: Boolean(p.item.branchManifestHash || String(p.beforeHash || "").startsWith("sha256:") || String(p.afterHash || "").startsWith("sha256:")),
          beforeHash: p.beforeHash, afterHash: p.afterHash, beforeId, afterId,
          beforeLargeManifest: p.beforeLargeManifest || null,
          destPath: dest, stageTmpPath: p.stageTmpPath, backupTmpPath: p.backupTmpPath,
        };
      });
      log.prepare(`INSERT INTO cherry_pick_ops
        (tx_id, child_session_id, branch_name, source_cwd, source_snap_home, safety_node_id,
         status, items_json, created_dirs_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, child, name, root, snapHome, safety, pending, JSON.stringify(items), JSON.stringify(dirs), Date.now());
    } catch (err) {
      for (const p of plans) if (p.stageTmpPath) {
        try { fs.rmSync(p.stageTmpPath, { force: true }); } catch { /* preserve original error */ }
      }
      removeCreatedDirs(root, dirs);
      throw err;
    }

    try {
      for (const it of items) {
        const dest = checkedFile(root, it.path);
        const preStamp = trustedBeforeStamps.get(it.path) || null;
        checkFastOrFull(dest, it.beforeHash, it.beforeId, preStamp);
        if (it.backupTmpPath) {
          fs.renameSync(dest, it.backupTmpPath);
          if (preStamp) {
            const preParts = preStamp.split(":");
            const postSt = fs.lstatSync(it.backupTmpPath, { bigint: true });
            if (
              postSt.dev.toString() !== preParts[0] ||
              postSt.ino.toString() !== preParts[1] ||
              postSt.size.toString() !== preParts[2] ||
              postSt.mtimeNs.toString() !== preParts[3]
            ) {
              throw new Error("ERR_SOURCE_CHANGED 原文件在替换前发生并发修改：" + it.path);
            }
          }
        }
        if (it.stageTmpPath) {
          checkFastOrFull(
            it.stageTmpPath,
            it.afterHash,
            it.afterId,
            trustedAfterStamps.get(it.path) || null,
          );
          checkVersion(dest, null);
          fs.renameSync(it.stageTmpPath, dest);
        }
      }

      // Cryptographically verify placed destinations & backups asynchronously BEFORE marking committed.
      // Catches sub-millisecond open-handle writes and stage tampering without blocking the event loop.
      const verifyTasks = [];
      for (const it of items) {
        const dest = checkedFile(root, it.path);
        if (it.backupTmpPath) {
          verifyTasks.push(
            verifyFileHashAsync(it.backupTmpPath, it.beforeHash, it.beforeId, this.largeCas.maxBytes).then(
              (res) => {
                if (res.stamp) verifiedBackupStamps.set(it.backupTmpPath, res.stamp);
              },
            ),
          );
        }
        if (it.stageTmpPath) {
          verifyTasks.push(
            verifyFileHashAsync(dest, it.afterHash, it.afterId, this.largeCas.maxBytes),
          );
        }
      }
      if (verifyTasks.length > 0) {
        const settled = await Promise.allSettled(verifyTasks);
        const firstRejected = settled.find((s) => s.status === "rejected");
        if (firstRejected) throw firstRejected.reason;
      }

      log.exec("BEGIN IMMEDIATE");
      try {
        if (undoOf) {
          const updated = log.prepare("UPDATE cherry_pick_ops SET status='undone', undone_at=? WHERE tx_id=? AND status='committed'")
            .run(Date.now(), undoOf);
          if (updated.changes !== 1) throw new Error("ERR_UNDO_CONFLICT 原操作状态已改变");
        }
        log.prepare("UPDATE cherry_pick_ops SET status=? WHERE tx_id=?")
          .run(undoOf ? "undo_complete" : "committed", id);
        log.exec("COMMIT");
      } catch (err) { log.exec("ROLLBACK"); throw err; }
    } catch (err) {
      try {
        rollbackBatch(log.prepare("SELECT * FROM cherry_pick_ops WHERE tx_id=?").get(id));
        log.prepare("UPDATE cherry_pick_ops SET status='rolled_back' WHERE tx_id=?").run(id);
      } catch (failure) {
        log.prepare("UPDATE cherry_pick_ops SET status='needs_repair' WHERE tx_id=?").run(id);
        throw new AggregateError([err, failure], "ERR_CHERRY_PICK_ROLLBACK 已保留现场：" + failure.message);
      }
      throw err;
    }

    for (const it of items) if (it.backupTmpPath) {
      try {
        checkFastOrFull(
          it.backupTmpPath,
          it.beforeHash,
          it.beforeId,
          verifiedBackupStamps.get(it.backupTmpPath) || null,
        );
        fs.unlinkSync(it.backupTmpPath);
      } catch { /* Never discard a backup whose identity or content changed. */ }
    }
  }


  getLastUndoableCherryPick(sourceCwd) {
    if (!sourceCwd) return null;
    const key = directoryKey(sourceCwd);
    const rows = this.db
      .prepare(
        "SELECT * FROM cherry_pick_ops WHERE status = 'committed' ORDER BY created_at DESC, rowid DESC LIMIT 20",
      )
      .all();
    const row = rows.find((r) => directoryKey(r.source_cwd) === key);
    if (!row) return null;
    let items = [];
    try {
      items = JSON.parse(row.items_json || "[]");
    } catch {
      items = [];
    }
    return {
      txId: row.tx_id,
      childSessionId: row.child_session_id,
      branchName: row.branch_name,
      sourceCwd: row.source_cwd,
      filesCount: items.length,
      files: items.map((i) => i.path),
      createdAt: row.created_at,
    };
  }

  /**
   * Safely apply selected good files (small OR large up to 1 GB, active OR frozen!)
   * as an all-or-nothing multi-file transaction:
   *   1. Full pre-flight validation (optimistic lock + conflict + symlink/junction checks)
   *   2. Full pre-write safety backup (shadow Git + LargeCasPool)
   *   3. Stage ALL target files to `.ft-pick-<txId>-*` (disk-full / corrupt chunks fail before touching source!)
   *   4. Unified TOCTOU verification across all selected destinations
   *   5. Persistent `cherry_pick_ops` log + same-volume `.ft-orig-*` backup-swap with instant full rollback on any failure
   */
  async applyCherryPick(
    childSessionId,
    { files = [], expectedSourceHashes = {}, overwriteConflicts = false } = {},
  ) {
    if (!Array.isArray(files) || files.length === 0) {
      throw new Error("ERR_NO_FILES 请至少选择一个要挑回的文件");
    }
    const inspected = await this.inspectCherryPick(childSessionId);
    const byPath = new Map(inspected.files.map((f) => [f.path, f]));
    const selected = [];
    for (const rel of new Set(files)) {
      if (inspected.oversizedFiles.some((f) => f.relPath === rel)) {
        throw new Error("ERR_FILE_TOO_LARGE 超限文件不能挑回：" + rel);
      }
      const item = byPath.get(rel);
      if (!item) throw new Error(`ERR_FILE_NOT_CHANGED 文件 ${rel} 在该分支中未改动`);
      if (
        !expectedSourceHashes ||
        typeof expectedSourceHashes !== "object" ||
        Array.isArray(expectedSourceHashes) ||
        !Object.hasOwn(expectedSourceHashes, rel)
      ) {
        throw new Error("ERR_SOURCE_HASH_REQUIRED 缺少原文件预览哈希，请重新预览：" + rel);
      }
      if (expectedSourceHashes[rel] !== item.currentSourceOid) {
        throw new Error(
          `ERR_SOURCE_CHANGED 原目录文件 ${rel} 在预览后已被修改，请重新预览后再合回`,
        );
      }
      if (item.alreadyApplied) continue;
      if (item.conflict && !overwriteConflicts) {
        if (item.sourceIgnored) {
          throw new Error(
            `ERR_CONFLICT 原目录文件 ${rel} 已被原目录 .gitignore 忽略，默认禁止覆盖；请勾选「允许覆盖冲突文件」确认后再合回`,
          );
        }
        throw new Error(
          `ERR_CONFLICT 原目录文件 ${rel} 自建分支后也有新改动，请勾选「允许覆盖冲突文件」确认后再合回`,
        );
      }
      selected.push(item);
    }

    if (selected.length === 0) {
      return {
        ok: true,
        txId: null,
        appliedFiles: [],
        safetyNodeId: null,
        sourceCwd: inspected.sourceCwd,
        note: "所选文件与原目录内容已经一致，无需写入",
      };
    }

    // Phase 1: Full pre-flight path & hash verification across ALL selected files (0 mutations)
    for (const item of selected) {
      if (item.large) {
        await verifyLargeDestination(inspected.sourceCwd, item, this.largeCas.maxBytes, false);
      } else {
        verifyDestination(inspected.sourceCwd, item, false);
      }
    }

    // Phase 2: Complete pre-write safety backup of source_cwd (small files, gitignored/cross-threshold files, and large files)
    const rec = this.requireOwnedFork(childSessionId);
    const srcSnapHome = rec.source_snap_home || this.snapshotHomeFor(inspected.sourceCwd);
    const { safetyNodeId, largeSafetyManifests } = await this.withPoolWriteLock(
      "cherryPickBackup",
      async (lease) => {
        const { ft: srcFt } = await this.openForkTrace(inspected.sourceCwd, srcSnapHome);
        let nodeId = null;
        const verifiedGitBackups = new Set();
        try {
          let st;
          try {
            st = srcFt.status();
          } catch {
            srcFt.init();
            st = srcFt.status();
          }
          const safety =
            st.dirty.length > 0
              ? srcFt.checkpoint(`挑回前安全备份 · 分支 ${rec.branch_name}`, st.project_id)
              : st.nodes.find((n) => n.id === st.current) || st.nodes.at(-1);
          nodeId = safety?.id ?? null;

          if (nodeId) {
            const safetyTree = new Map(
              srcFt.readSnapshotTree(nodeId).entries.map((e) => [e.path, e.oid]),
            );
            for (const item of selected) {
              if (
                item.currentSourceOid === null ||
                String(item.currentSourceOid).startsWith("sha256:")
              ) {
                continue;
              }
              if (safetyTree.get(item.path) === item.currentSourceOid) {
                const snapBlob = srcFt.readSnapshotFile(item.path, nodeId);
                if (snapBlob && gitBlobHash(snapBlob.bytes) === item.currentSourceOid) {
                  verifiedGitBackups.add(item.path);
                }
              }
            }
          }
        } finally {
          srcFt.close();
        }

        const manifests = {};
        const verified = [];
        const srcDirId = dirIdentityHash(inspected.sourceCwd);
        const getSrcLargeCache = this.db.prepare(
          `SELECT size, mtime_ns, ino, manifest_hash, file_sha256
           FROM large_stat_cache WHERE dir_id = ? AND rel_path = ?`,
        );
        const insLargeBackup = this.db.prepare(
          `INSERT INTO large_safety_backups
            (source_cwd, rel_path, manifest_hash, file_sha256, size, branch_name, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        );

        // Every overwritten or deleted file NOT already backed up in safetyNodeId
        // (including > 5 MB large files, forced source-gitignored files, and cross-threshold files)
        // MUST be backed up into LargeCasPool and verified readable before any source write!
        for (const item of selected) {
          if (item.currentSourceOid === null || verifiedGitBackups.has(item.path)) continue;
          const srcFile = checkedFile(inspected.sourceCwd, item.path);
          if (!fs.existsSync(srcFile)) {
            throw new Error("ERR_SOURCE_CHANGED 原目录文件已变化，请重新预览：" + item.path);
          }
          const st = fs.lstatSync(srcFile, { bigint: true });
          if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1n) {
            throw new Error("ERR_UNSAFE_PATH " + srcFile);
          }
          let size = Number(st.size);
          let manifestHash;
          let fileSha256;
          const isSha256Expected = String(item.currentSourceOid).startsWith("sha256:");
          const cached = isSha256Expected ? getSrcLargeCache.get(srcDirId, item.path) : null;
          if (
            cached &&
            "sha256:" + cached.file_sha256 === item.currentSourceOid &&
            cached.size === size &&
            cached.mtime_ns === st.mtimeNs.toString() &&
            cached.ino === st.ino.toString() &&
            this.largeCas.hasCompleteManifest(cached.manifest_hash, cached.file_sha256, size)
          ) {
            manifestHash = cached.manifest_hash;
            fileSha256 = cached.file_sha256;
            const m = this.largeCas.verifyManifestChunks(manifestHash, fileSha256, size);
            this.largeCas.pinManifestInActiveLeases(manifestHash, lease);
            for (const c of m.chunks) this.largeCas.pinChunkInActiveLeases(c.id, lease);
          } else {
            const backed = await this.largeCas.ingestFile(srcFile, { lease });
            manifestHash = backed.manifestHash;
            fileSha256 = backed.fileSha256;
            size = backed.size;
          }

          verified.push(await this.largeCas.verifySnapshotPayload(
            { manifestHash, fileSha256, size }, srcFile, lease, { forceRead: true },
          ));
          if (isSha256Expected) {
            if ("sha256:" + fileSha256 !== item.currentSourceOid) {
              throw new Error(
                "ERR_SAFETY_BACKUP_INCOMPLETE 大文件安全备份校验失败：" + item.path,
              );
            }
          } else {
            const m = this.largeCas.verifyManifestChunks(manifestHash, fileSha256, size);
            const sha1 = createHash("sha1").update("blob " + m.size + "\0");
            const sha256 = createHash("sha256");
            let total = 0;
            for (const c of m.chunks) {
              const raw = await this.largeCas.readChunkAsync(c.id);
              if (raw.length !== c.len) {
                throw new Error(
                  "ERR_SAFETY_BACKUP_INCOMPLETE 安全备份分块长度异常：" + item.path,
                );
              }
              sha1.update(raw);
              sha256.update(raw);
              total += raw.length;
            }
            if (
              total !== m.size ||
              sha256.digest("hex") !== fileSha256 ||
              sha1.digest("hex") !== item.currentSourceOid
            ) {
              throw new Error(
                "ERR_SAFETY_BACKUP_INCOMPLETE 原文件安全备份校验不一致：" + item.path,
              );
            }
          }

          manifests[item.path] = manifestHash;
          insLargeBackup.run(
            inspected.sourceCwd,
            item.path,
            manifestHash,
            fileSha256,
            size,
            rec.branch_name,
            Date.now(),
          );
        }

        this.checkVerifiedPayloads(verified);
        // Mandatory completeness gate: abort entire cherry-pick if ANY overwritten/deleted file lacks a readable backup
        for (const item of selected) {
          if (item.currentSourceOid === null) continue;
          const ok =
            verifiedGitBackups.has(item.path) ||
            (typeof manifests[item.path] === "string" &&
              this.largeCas.hasCompleteManifest(manifests[item.path]));
          if (!ok) {
            throw new Error(
              `ERR_SAFETY_BACKUP_INCOMPLETE 安全备份不完整，已中止整批合回：${item.path}`,
            );
          }
        }

        return { safetyNodeId: nodeId, largeSafetyManifests: manifests };
      },
    );

    // Phase 3: Stage ALL new/modified payloads into `.ft-pick-<txId>-<idx>` before touching any source file
    const txId = `cp-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
    const childSnapHome = rec.child_snap_home || this.snapshotHomeFor(rec.target_cwd);
    const { ft: childFt } = await this.openForkTrace(rec.target_cwd, childSnapHome);
    const plans = [];
    const createdDirs = [];
    const cleanupStageAndDirs = () => {
      for (const p of plans) {
        if (p.stageTmpPath) {
          try { fs.rmSync(p.stageTmpPath, { force: true }); } catch { /* ignore */ }
        }
      }
      for (const dir of [...createdDirs].reverse()) {
        try { fs.rmdirSync(dir); } catch { /* ignore */ }
      }
    };

    try {
      for (let idx = 0; idx < selected.length; idx += 1) {
        const item = selected[idx];
        const dest = checkedFile(
          inspected.sourceCwd,
          item.path,
          item.kind !== "deleted",
          createdDirs,
        );
        const backupTmpPath =
          item.currentSourceOid !== null
            ? path.join(path.dirname(dest), `.ft-orig-${txId}-${idx}`)
            : null;

        if (item.kind === "deleted") {
          plans.push({
            item,
            destPath: dest,
            stageTmpPath: null,
            backupTmpPath,
            beforeHash: item.currentSourceOid,
            afterHash: null,
            beforeLargeManifest: largeSafetyManifests[item.path] || null,
          });
          continue;
        }

        const stageTmpPath = path.join(path.dirname(dest), `.ft-pick-${txId}-${idx}`);
        let afterHash = null;
        let afterId = null;
        let afterStamp = null;

        if (item.large) {
          if (item.branchManifestHash) {
            const restored = await this.largeCas.restoreExclusiveAsync(
              item.branchManifestHash,
              stageTmpPath,
            );
            afterHash = "sha256:" + restored.fileSha256;
            const stageSt = fs.lstatSync(stageTmpPath, { bigint: true });
            afterId = fileId(stageSt);
            afterStamp = fileStamp(stageTmpPath);
          } else if (item.branchIsSmall) {
            let smallBytes;
            if (rec.status === "frozen" && rec.frozen_node_id) {
              const data = childFt.readSnapshotFile(item.path, rec.frozen_node_id);
              if (!data) throw new Error(`ERR_BLOB_MISSING 无法读取归档文件 ${item.path}`);
              smallBytes = data.bytes;
            } else {
              smallBytes = fs.readFileSync(checkedFile(rec.target_cwd, item.path));
            }
            fs.writeFileSync(stageTmpPath, smallBytes, { flag: "wx", flush: true });
            afterHash = gitBlobHash(smallBytes);
          } else {
            throw new Error(`ERR_BLOB_MISSING 无法读取分支大文件 ${item.path}`);
          }
        } else {
          let bytes;
          if (rec.status === "frozen" && rec.frozen_node_id) {
            const data = childFt.readSnapshotFile(item.path, rec.frozen_node_id);
            if (!data) throw new Error(`ERR_BLOB_MISSING 无法读取归档文件 ${item.path}`);
            bytes = data.bytes;
          } else {
            bytes = fs.readFileSync(checkedFile(rec.target_cwd, item.path));
          }
          fs.writeFileSync(stageTmpPath, bytes, { flag: "wx", flush: true });
          afterHash = gitBlobHash(bytes);
        }

        plans.push({
          item,
          destPath: dest,
          stageTmpPath,
          backupTmpPath,
          beforeHash: item.currentSourceOid,
          afterHash,
          afterId,
          afterStamp,
          beforeLargeManifest: largeSafetyManifests[item.path] || null,
        });
      }

      // Phase 4: Unified pre-swap TOCTOU verification across ALL selected files
      for (const p of plans) {
        if (p.item.large) {
          const v = await verifyLargeWithStamp(inspected.sourceCwd, p.item, this.largeCas.maxBytes);
          p.beforeId = v.beforeId;
          p.beforeStamp = v.beforeStamp;
        } else {
          verifyDestination(inspected.sourceCwd, p.item, false);
        }
      }
    } catch (err) {
      cleanupStageAndDirs();
      childFt.close();
      throw err;
    }
    childFt.close();

    await this.commitBatch({
      id: txId, root: inspected.sourceCwd, snapHome: srcSnapHome,
      child: childSessionId, name: rec.branch_name, safety: safetyNodeId, plans, dirs: createdDirs,
    });
    for (const p of plans) {
      if (p.item.large && p.item.branchManifestHash && p.item.branchOid?.startsWith("sha256:")) {
        this.primeLargeStatCache(
          inspected.sourceCwd,
          p.item.path,
          p.item.branchManifestHash,
          p.item.branchOid.slice(7),
        );
      }
    }

    const appliedFiles = plans.map((p) => ({
      path: p.item.path,
      kind: p.item.kind,
      large: Boolean(p.item.large),
    }));

    return {
      ok: true,
      txId,
      appliedFiles,
      safetyNodeId,
      largeSafetyManifests,
      sourceCwd: inspected.sourceCwd,
      lastUndoableOp: this.getLastUndoableCherryPick(inspected.sourceCwd),
    };
  }

  /**
   * One-click atomic undo of the most recent committed cherry-pick on a source workspace.
   * Checks reverse optimistic locks (`afterHash`) so post-merge manual edits are never clobbered.
   */
  async undoLastCherryPick({
    sourceCwd = null,
    childSessionId = null,
    txId = null,
    force = false,
  } = {}) {
    let op = null;
    if (txId) {
      op = this.db
        .prepare("SELECT * FROM cherry_pick_ops WHERE tx_id = ? AND status = 'committed'")
        .get(txId);
    } else {
      let targetSource = sourceCwd;
      if (!targetSource && childSessionId) {
        const forkRow = this.db
          .prepare("SELECT source_cwd FROM branch_forks WHERE child_session_id = ?")
          .get(childSessionId);
        targetSource = forkRow?.source_cwd || null;
        if (!targetSource) throw new Error("ERR_FORK_NOT_FOUND 分支不存在");
      }
      if (targetSource) {
        const key = directoryKey(targetSource);
        op = this.db
          .prepare(
            "SELECT * FROM cherry_pick_ops WHERE status = 'committed' ORDER BY created_at DESC, rowid DESC LIMIT 20",
          )
          .all()
          .find((r) => directoryKey(r.source_cwd) === key);
      } else {
        op = this.db
          .prepare(
            "SELECT * FROM cherry_pick_ops WHERE status = 'committed' ORDER BY created_at DESC, rowid DESC LIMIT 1",
          )
          .get();
      }
    }

    if (!op) {
      throw new Error("ERR_NOTHING_TO_UNDO 当前没有可撤销的合回记录");
    }
    if (!fs.existsSync(op.source_cwd)) {
      throw new Error("ERR_SOURCE_MISSING 原项目目录已不存在");
    }
    if (
      op.source_snap_home &&
      path.basename(op.source_snap_home) !== dirIdentityHash(op.source_cwd)
    ) {
      throw new Error("ERR_SOURCE_REPLACED 原项目目录已被替换，无法安全撤销");
    }

    const items = JSON.parse(op.items_json || "[]");
    if (!items.length) {
      this.db
        .prepare("UPDATE cherry_pick_ops SET status = 'undone', undone_at = ? WHERE tx_id = ?")
        .run(Date.now(), op.tx_id);
      return { ok: true, txId: op.tx_id, undoneFiles: [] };
    }

    // Reverse optimistic-lock check: verify files in source_cwd still match `afterHash`
    for (const it of items) {
      const dest = checkedFile(op.source_cwd, it.path, false);
      let currentHash = null;
      let undoBeforeId = null;
      let undoBeforeStamp = null;
      if (fs.existsSync(dest)) {
        const st = fs.lstatSync(dest, { bigint: true });
        if (Number(st.size) > this.largeCas.minBytes || String(it.afterHash || "").startsWith("sha256:")) {
          const stamp = fileStamp(dest);
          const h = await hashFileStream(dest, this.largeCas.maxBytes);
          currentHash = "sha256:" + h.sha256;
          undoBeforeId = fileId(st);
          undoBeforeStamp = stamp;
        } else {
          currentHash = gitBlobHash(fs.readFileSync(dest));
        }
      }
      it.undoBefore = currentHash;
      it.undoBeforeId = undoBeforeId;
      it.undoBeforeStamp = undoBeforeStamp;
      if (!force && currentHash !== (it.afterHash ?? null)) {
        throw new Error(
          `ERR_UNDO_CONFLICT 合回后原目录文件 ${it.path} 已被再次修改，请确认强制撤销后再回退`,
        );
      }
    }

    const undoUid = `undo-${randomUUID().slice(0, 8)}`;
    const srcSnapHome = op.source_snap_home || this.snapshotHomeFor(op.source_cwd);
    const { ft: srcFt } = await this.openForkTrace(op.source_cwd, srcSnapHome);
    const plans = [];
    const createdDirs = [];
    const cleanupUndoStage = () => {
      for (const p of plans) {
        if (p.stageTmpPath) {
          try { fs.rmSync(p.stageTmpPath, { force: true }); } catch { /* ignore */ }
        }
      }
      for (const d of [...createdDirs].reverse()) {
        try { fs.rmdirSync(d); } catch { /* ignore */ }
      }
    };

    try {
      for (let idx = 0; idx < items.length; idx += 1) {
        const it = items[idx];
        const shouldRestoreFile = it.beforeHash !== null && it.beforeHash !== undefined;
        const dest = checkedFile(op.source_cwd, it.path, shouldRestoreFile, createdDirs);
        const backupTmpPath = fs.existsSync(dest)
          ? path.join(path.dirname(dest), `.ft-orig-${undoUid}-${idx}`)
          : null;

        if (!shouldRestoreFile) {
          // File was added by cherry-pick -> undo removes it
          plans.push({ it, destPath: dest, stageTmpPath: null, backupTmpPath, afterId: null, afterStamp: null });
          continue;
        }

        const stageTmpPath = path.join(path.dirname(dest), `.ft-pick-${undoUid}-${idx}`);
        let afterId = null;
        let afterStamp = null;
        if (it.beforeLargeManifest) {
          await this.largeCas.restoreExclusiveAsync(it.beforeLargeManifest, stageTmpPath);
          const stageSt = fs.lstatSync(stageTmpPath, { bigint: true });
          afterId = fileId(stageSt);
          afterStamp = fileStamp(stageTmpPath);
        } else {
          if (!op.safety_node_id) {
            throw new Error(`ERR_SNAPSHOT_UNAVAILABLE 缺少合回前安全快照，无法还原 ${it.path}`);
          }
          const orig = srcFt.readSnapshotFile(it.path, op.safety_node_id);
          if (!orig) {
            throw new Error(`ERR_BLOB_MISSING 安全备份中未找到原文件 ${it.path}`);
          }
          fs.writeFileSync(stageTmpPath, orig.bytes, { flag: "wx", flush: true });
        }
        plans.push({ it, destPath: dest, stageTmpPath, backupTmpPath, afterId, afterStamp });
      }
    } catch (err) {
      cleanupUndoStage();
      srcFt.close();
      throw err;
    }
    srcFt.close();

    await this.commitBatch({
      id: undoUid, root: op.source_cwd, snapHome: srcSnapHome,
      child: op.child_session_id, name: op.branch_name, safety: op.safety_node_id,
      undoOf: op.tx_id, dirs: createdDirs,
      plans: plans.map(p => ({
        ...p,
        item: p.it,
        beforeHash: p.it.undoBefore,
        beforeId: p.it.undoBeforeId,
        beforeStamp: p.it.undoBeforeStamp,
        afterHash: p.it.beforeHash,
      })),
    });
    for (const p of plans) {
      if (p.it.beforeLargeManifest && p.it.beforeHash?.startsWith("sha256:")) {
        this.primeLargeStatCache(
          op.source_cwd,
          p.it.path,
          p.it.beforeLargeManifest,
          p.it.beforeHash.slice(7),
        );
      }
    }
    removeCreatedDirs(op.source_cwd, JSON.parse(op.created_dirs_json || "[]"));

    return {
      ok: true,
      txId: op.tx_id,
      branchName: op.branch_name,
      sourceCwd: op.source_cwd,
      undoneFiles: plans.map((p) => ({
        path: p.it.path,
        action: p.stageTmpPath ? "restored" : "removed",
      })),
      nextUndoableOp: this.getLastUndoableCherryPick(op.source_cwd),
    };
  }

  repairTransactions() {
    const rows = this.db.prepare(
      "SELECT tx_id AS txId, branch_name AS branchName, source_cwd AS sourceCwd, items_json AS itemsJson FROM cherry_pick_ops WHERE status='needs_repair' ORDER BY created_at DESC"
    ).all();
    return rows.map(({ itemsJson, ...rest }) => {
      let artifacts = [];
      try {
        const items = JSON.parse(itemsJson || "[]");
        for (const it of items) {
          const hasOrig = Boolean(it.backupTmpPath && fs.lstatSync(it.backupTmpPath, { throwIfNoEntry: false }));
          const hasPick = Boolean(it.stageTmpPath && fs.lstatSync(it.stageTmpPath, { throwIfNoEntry: false }));
          const hasDest = Boolean(it.destPath && fs.lstatSync(it.destPath, { throwIfNoEntry: false }));
          if (hasOrig || hasPick || !hasDest) {
            artifacts.push({
              path: it.path,
              backupFile: hasOrig ? path.basename(it.backupTmpPath) : null,
              stageFile: hasPick ? path.basename(it.stageTmpPath) : null,
              destMissing: !hasDest,
            });
          }
        }
      } catch {
        artifacts = [];
      }
      return { ...rest, artifacts };
    });
  }

  /**
   * Resolve a `needs_repair` cherry-pick / undo transaction:
   * - `action === "acknowledge"` (default): mark resolved ONLY after all `.ft-orig-*` / `.ft-pick-*` artifacts are manually cleared.
   * - `action === "restore_originals"`: safely restore preserved `.ft-orig-*` backups back to empty original paths
   *   (refusing with `ERR_REPAIR_CONFLICT` if both exist with differing bytes) and clean `.ft-pick-*` stage files.
   */
  resolveRepairTransaction(txId, { action = "acknowledge" } = {}) {
    if (!txId) throw new Error("ERR_MISSING_TX 缺少操作编号 txId");
    const op = this.db
      .prepare("SELECT * FROM cherry_pick_ops WHERE tx_id = ? AND status = 'needs_repair'")
      .get(txId);
    if (!op) {
      throw new Error("ERR_TX_NOT_FOUND 找不到待确认处理的中断事务：" + txId);
    }
    const items = JSON.parse(op.items_json || "[]");
    const restoredPaths = [];
    const cleanedArtifacts = [];

    if (action === "restore_originals") {
      const rootSt = fs.lstatSync(op.source_cwd, { throwIfNoEntry: false });
      if (!rootSt || rootSt.isSymbolicLink() || !rootSt.isDirectory()) {
        throw new Error("ERR_SOURCE_MISSING 原项目目录不可用：" + op.source_cwd);
      }
      const repairPlans = [];
      for (const it of items) {
        const bExists = Boolean(
          it.backupTmpPath && fs.lstatSync(it.backupTmpPath, { throwIfNoEntry: false }),
        );
        const dest = checkedFile(op.source_cwd, it.path, bExists);
        const destDir = path.dirname(dest);
        const validateArtifact = (cand, expectedPrefix) => {
          if (!cand) return null;
          const resolved = path.resolve(cand);
          if (
            path.dirname(resolved) !== destDir ||
            !path.basename(resolved).startsWith(expectedPrefix)
          ) {
            throw new Error("ERR_UNSAFE_PATH 临时文件路径不匹配：" + path.basename(resolved));
          }
          const st = fs.lstatSync(resolved, { bigint: true, throwIfNoEntry: false });
          if (!st) return null;
          if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1n) {
            throw new Error("ERR_UNSAFE_PATH 拒绝操作非普通临时文件：" + path.basename(resolved));
          }
          return resolved;
        };
        const backupFile = validateArtifact(it.backupTmpPath, ".ft-orig-");
        const stageFile = validateArtifact(it.stageTmpPath, ".ft-pick-");
        const destSt = fs.lstatSync(dest, { bigint: true, throwIfNoEntry: false });
        if (destSt && (destSt.isSymbolicLink() || !destSt.isFile() || destSt.nlink !== 1n)) {
          throw new Error("ERR_UNSAFE_PATH 原路径不是普通文件：" + it.path);
        }
        const hasDest = Boolean(destSt);
        if (backupFile && hasDest && !filesEqualBoundedSync(backupFile, dest)) {
          throw new Error(
            `ERR_REPAIR_CONFLICT 原路径与备份同时存在且内容不同（${it.path}），请先手动比对合并后再清除提示`,
          );
        }
        repairPlans.push({ path: it.path, dest, hasDest, backupFile, stageFile });
      }

      for (const p of repairPlans) {
        if (p.backupFile && !p.hasDest) {
          fs.renameSync(p.backupFile, p.dest);
          restoredPaths.push(p.path);
        } else if (p.backupFile && p.hasDest) {
          fs.unlinkSync(p.backupFile);
          cleanedArtifacts.push(path.basename(p.backupFile));
        }
        if (p.stageFile) {
          fs.unlinkSync(p.stageFile);
          cleanedArtifacts.push(path.basename(p.stageFile));
        }
      }
      removeCreatedDirs(op.source_cwd, JSON.parse(op.created_dirs_json || "[]"));
    } else if (action !== "acknowledge") {
      throw new Error("ERR_INVALID_REPAIR_ACTION 不支持的修复操作：" + action);
    }

    const remaining = [];
    for (const it of items) {
      for (const candidate of [it.backupTmpPath, it.stageTmpPath]) {
        if (candidate && fs.lstatSync(candidate, { throwIfNoEntry: false })) {
          remaining.push(path.basename(candidate));
        }
      }
    }
    if (remaining.length > 0) {
      throw new Error(
        `ERR_ARTIFACTS_REMAIN 请先备份并移走或清理原目录中残留的临时文件后再标记已处理：${remaining.slice(0, 3).join("、")}`,
      );
    }
    this.db
      .prepare("UPDATE cherry_pick_ops SET status = 'resolved' WHERE tx_id = ?")
      .run(txId);
    return { ok: true, txId, action, restoredPaths, cleanedArtifacts };
  }

  getStorageReport(sessionId = null) {
    const pool = this.cas.stats();
    const largePool = this.largeCas.stats();
    const allResolved = this.resolveForks((r) => !sessionId || r.parent_session_id === sessionId);
    const branches = allResolved.filter((r) => !r.superseded);
    const brokenBranches = allResolved.filter((r) => Boolean(r.issue) || r.superseded);
    const activeBranchesBytes = branches
      .filter((b) => !b.issue && b.status !== "frozen")
      .reduce((s, b) => s + (b.currentDiskBytes || 0), 0);
    const frozenResidualBytes = branches
      .filter((b) => !b.issue && b.status === "frozen")
      .reduce((s, b) => s + (b.frozenResidualBytes || 0), 0);
    const reclaimedBytes = branches.reduce(
      (s, b) => s + (!b.issue && b.status === "frozen" ? Number(b.frozen_reclaimed_bytes || 0) : 0),
      0,
    );
    const gitPoolBytes = pool.totalSnapshotBytes;
    const largePoolBytes = largePool.physicalBytes;
    const totalPoolBytes = gitPoolBytes + largePoolBytes;
    const currentTotalDiskBytes = activeBranchesBytes + frozenResidualBytes + totalPoolBytes;
    const logicalTotalBytes = currentTotalDiskBytes + reclaimedBytes;
    const cowSupported = probeVolumeCow(this.home);
    return {
      ok: true,
      pool,
      largePool,
      gitPoolBytes,
      largePoolBytes,
      totalPoolBytes,
      activeBranchesBytes,
      frozenResidualBytes,
      reclaimedBytes,
      currentTotalDiskBytes,
      logicalTotalBytes,
      brokenBranchesCount: brokenBranches.length,
      cowSupported,
      recovery: this.lastRecoveryReport,
      repairTransactions: this.repairTransactions(),
      branches,
      supersededBranches: allResolved.filter((r) => r.superseded),
    };
  }

  // Older manifests encoded compressed sizes. After recompression the same
  // bytes can hash to a new manifest. Only relink broken historical references
  // when the replacement was read back and matches BOTH content and size.
  checkVerifiedPayloads(verified) {
    this.largeCas.checkPayloadStamps(verified);
    if (!verified.length) return;
    const candidates = this.db.prepare(MANIFEST_TABLES.map(table =>
      `SELECT manifest_hash FROM ${table} WHERE file_sha256 = $sha AND size = $size AND manifest_hash <> $hash`
    ).join(" UNION "));
    const repairs = new Map();
    for (const entry of verified) {
      const { fileSha256, size, manifestHash } = entry;
      for (const { manifest_hash: old } of candidates.all({ $sha: fileSha256, $size: size, $hash: manifestHash })) {
        if (!this.largeCas.hasCompleteManifest(old, fileSha256, size)) repairs.set(old, entry);
      }
    }
    if (!repairs.size) return;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const [old, { manifestHash, fileSha256, size }] of repairs) {
        for (const table of [...MANIFEST_TABLES, "large_stat_cache"]) {
          this.db.prepare(`UPDATE ${table} SET manifest_hash = ?
            WHERE manifest_hash = ? AND file_sha256 = ? AND size = ?`)
            .run(manifestHash, old, fileSha256, size);
        }
        // Undo records keep a second copy of the safety manifest address.
        const rows = this.db.prepare("SELECT tx_id, items_json FROM cherry_pick_ops WHERE instr(items_json, ?) > 0");
        for (const row of rows.all(old)) {
          const items = JSON.parse(row.items_json);
          let changed = false;
          for (const item of items) {
            if (item.beforeLargeManifest !== old) continue;
            if (item.beforeHash?.startsWith("sha256:") && item.beforeHash !== "sha256:" + fileSha256) continue;
            item.beforeLargeManifest = manifestHash;
            changed = true;
          }
          if (changed) this.db.prepare("UPDATE cherry_pick_ops SET items_json = ? WHERE tx_id = ?")
            .run(JSON.stringify(items), row.tx_id);
        }
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  durableLargeManifests() {
    const refs = new Set();
    for (const table of MANIFEST_TABLES) {
      for (const r of this.db.prepare(`SELECT DISTINCT manifest_hash FROM ${table}`).all()) {
        refs.add(r.manifest_hash);
      }
    }
    for (const r of this.db
      .prepare(
        "SELECT items_json FROM cherry_pick_ops WHERE status IN ('committed','applying','undoing','needs_repair')",
      )
      .all()) {
      try {
        for (const it of JSON.parse(r.items_json || "[]")) {
          if (it?.beforeLargeManifest) refs.add(it.beforeLargeManifest);
        }
      } catch {
        /* ignore */
      }
    }
    return refs;
  }

  // Health checks and GC must agree on which preview rows can be rebuilt.
  inspectLargeCache(durable) {
    const valid = new Set(), stale = [];
    const rows = this.db.prepare("SELECT dir_id, rel_path, manifest_hash, file_sha256, size FROM large_stat_cache");
    for (const row of rows.iterate()) {
      if (durable.has(row.manifest_hash)) continue;
      if (this.largeCas.hasCompleteManifest(row.manifest_hash, row.file_sha256, row.size)) {
        valid.add(row.manifest_hash);
      } else {
        stale.push(row);
      }
    }
    return { valid, stale };
  }

  collectReferencedLargeManifests({ pruneCache = false } = {}) {
    const refs = this.durableLargeManifests();
    const { valid, stale } = this.inspectLargeCache(refs);
    for (const hash of valid) refs.add(hash);
    // Delete only matching cache rows. Durable references still reach the
    // sweep, which must abort if any historical manifest is unreadable.
    if (pruneCache && stale.length) {
      const drop = this.db.prepare(`DELETE FROM large_stat_cache WHERE dir_id = ? AND rel_path = ?
        AND manifest_hash = ? AND file_sha256 = ? AND size = ?`);
      for (const r of stale) drop.run(r.dir_id, r.rel_path, r.manifest_hash, r.file_sha256, r.size);
    }
    return refs;
  }

  compactPool({ rejectOnBusy = false } = {}) {
    const result = this.largeCas.withMaintenance(guard => {
      const gitCompact = this.cas.compactAll();
      const refs = this.collectReferencedLargeManifests({ pruneCache: true });
      const gcRes = this.largeCas.gc(refs, { guard });
      const recompressRes = gcRes.skipped
        ? { recompressedChunks: 0, skippedColdChunks: 0, bytesSaved: 0 }
        : this.largeCas.recompressColdChunks(refs, 6, guard);
      const largeGc = {
        ...gcRes,
        recompressedChunks: recompressRes.recompressedChunks,
        skippedColdChunks: recompressRes.skippedColdChunks ?? 0,
        recompressedSavedBytes: recompressRes.bytesSaved,
        totalLargeSavedBytes: gcRes.bytesFreed + recompressRes.bytesSaved,
      };
      return {
        ...gitCompact,
        gitCompact,
        largeGc,
        totalNetSavedBytes: (gitCompact.netSavedBytes ?? 0) + largeGc.totalLargeSavedBytes,
      };
    });
    if (result) return result;
    return this.busyCompaction(rejectOnBusy);
  }

  busyCompaction(rejectOnBusy) {
    if (rejectOnBusy) {
      throw new Error("ERR_POOL_BUSY 快照池正在写入或清理，请稍后再执行 Delta 压缩");
    }
    const poolStats = this.cas.stats();
    const gitCompact = {
      ok: true,
      skipped: true,
      reason: "write-in-progress",
      rolledBackRepack: false,
      reposCompacted: 0,
      beforeBytes: poolStats.totalSnapshotBytes,
      afterBytes: poolStats.totalSnapshotBytes,
      deltaBytes: 0,
      netSavedBytes: 0,
      grewBytes: 0,
      savedBytes: 0,
      savedPercent: 0,
      netPercent: 0,
    };
    const largeGc = {
      skipped: true,
      reason: "write-in-progress",
      removedManifests: 0,
      removedChunks: 0,
      bytesFreed: 0,
      recompressedChunks: 0,
      recompressedSavedBytes: 0,
      totalLargeSavedBytes: 0,
    };
    return {
      ...gitCompact,
      gitCompact,
      largeGc,
      totalNetSavedBytes: 0,
    };
  }

  async compactPoolAsync({ timeoutMs = 30000 } = {}) {
    await this.waitForPoolWrites(timeoutMs);
    const result = await this.largeCas.withMaintenanceAsync(async (guard) => {
      const gitCompact = await this.cas.compactAllAsync();
      const refs = this.collectReferencedLargeManifests({ pruneCache: true });
      const gcRes = this.largeCas.gc(refs, { guard });
      const recompressRes = gcRes.skipped
        ? { recompressedChunks: 0, skippedColdChunks: 0, bytesSaved: 0 }
        : await this.largeCas.recompressColdChunksAsync(refs, 6, guard);
      const largeGc = {
        ...gcRes,
        recompressedChunks: recompressRes.recompressedChunks,
        skippedColdChunks: recompressRes.skippedColdChunks ?? 0,
        recompressedSavedBytes: recompressRes.bytesSaved,
        totalLargeSavedBytes: gcRes.bytesFreed + recompressRes.bytesSaved,
      };
      return {
        ...gitCompact,
        gitCompact,
        largeGc,
        totalNetSavedBytes: (gitCompact.netSavedBytes ?? 0) + largeGc.totalLargeSavedBytes,
      };
    });
    if (result) return result;
    return this.busyCompaction(true);
  }

  /**
   * Preview or remove broken / superseded branch management records without touching
   * DSH conversation logs, parent turn snapshots, or shared CAS blobs referenced elsewhere.
   */
  pruneBrokenForks({ sessionId = null, childSessionIds = null, dryRun = false } = {}) {
    const idFilter = Array.isArray(childSessionIds) && childSessionIds.length > 0
      ? new Set(childSessionIds)
      : null;
    const all = this.resolveForks((r) => !sessionId || r.parent_session_id === sessionId);
    const candidates = all.filter(
      (r) =>
        !["freezing", "thawing", "needs_repair"].includes(r.status) &&
        (Boolean(r.issue) || r.superseded) &&
        (!idFilter || idFilter.has(r.child_session_id)),
    );

    let snapshotRepos;
    const items = candidates.map((r) => {
      snapshotRepos ??= this.cas.listSnapshotRepos();
      const plan = this.selectBranchRebuildSnapshot(r, snapshotRepos, { readOnly: true });
      const largeOk = plan.largeEntries.every((e) =>
        this.largeCas.hasCompleteManifest(e.manifestHash, e.fileSha256, e.size),
      );
      return {
        childSessionId: r.child_session_id,
        branchName: r.branch_name,
        targetCwd: r.target_cwd,
        issue: r.issue || (r.superseded ? "历史记录 · 目录已由新分支使用" : null),
        canRebuildFromSnapshot: Boolean(plan.sha && plan.gitOk && largeOk),
      };
    });

    if (dryRun || items.length === 0) {
      return {
        ok: true,
        dryRun: Boolean(dryRun),
        removedCount: 0,
        candidates: items,
        impactNote:
          "仅清理分支管理索引与该分支独享的大文件基线记录；不会删除对话记录、原项目快照或其他分支共享的分块数据。",
      };
    }

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const delFork = this.db.prepare("DELETE FROM branch_forks WHERE child_session_id = ?");
      const delLarge = this.db.prepare(
        "DELETE FROM large_branch_baselines WHERE child_session_id = ?",
      );
      const delJournal = this.db.prepare(
        "DELETE FROM branch_tx_journal WHERE child_session_id = ?",
      );
      for (const it of items) {
        delFork.run(it.childSessionId);
        delLarge.run(it.childSessionId);
        delJournal.run(it.childSessionId);
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }

    return {
      ok: true,
      dryRun: false,
      removedCount: items.length,
      removed: items,
      impactNote: "已移除失效分支索引记录（未删除对话历史；孤立分块可在下次点击 Delta 压缩时回收）。",
    };
  }

  selectBranchRebuildSnapshot(raw, snapshotRepos = null, { readOnly = false } = {}) {
    const childSessionId = raw.child_session_id;
    let sha = null;
    let nodeId = null;
    let turnRow = null;
    let largeEntries = [];
    const useFrozen = raw.status !== "active" && Boolean(raw.frozen_sha);
    if (useFrozen) {
      sha = raw.frozen_sha;
      nodeId = raw.frozen_node_id || null;
      largeEntries = this.getLargeBranchStage(childSessionId, "frozen");
      const hasRecordedFrozenStage =
        Number(raw.frozen_large_recorded || 0) === 1 || raw.frozen_oversized_json !== null;
      if (largeEntries.length === 0 && !hasRecordedFrozenStage) {
        // Legacy pre-v0.3.1 archive compatibility fallback only
        largeEntries = this.getLargeBranchStage(childSessionId, "base");
      }
    } else {
      const latestTurn = this.db
        .prepare(
          `SELECT session_id, seq, cwd, project_id, node_id, sha, created_at FROM turn_snapshots
           WHERE session_id = ? AND consistency != 'dirty'
           ORDER BY created_at DESC, seq DESC LIMIT 1`,
        )
        .get(childSessionId);
      const lastCoherentAt = Number(raw.last_coherent_at || 0);
      if (latestTurn?.sha && latestTurn.created_at >= lastCoherentAt) {
        sha = latestTurn.sha;
        nodeId = latestTurn.node_id || null;
        turnRow = latestTurn;
        const ignore = raw.target_cwd && fs.existsSync(raw.target_cwd)
          ? projectIgnore(raw.target_cwd)
          : () => false;
        largeEntries = this.getLargeTurnSnapshots(childSessionId, latestTurn.seq).filter(
          (e) => !ignore(e.relPath),
        );
      } else if (raw.last_coherent_sha) {
        sha = raw.last_coherent_sha;
        largeEntries = this.getLargeBranchStage(childSessionId, "coherent");
      } else {
        sha = raw.base_sha;
        nodeId = raw.base_node_id || null;
        largeEntries = this.getLargeBranchStage(childSessionId, "base");
      }
    }

    let shadowGit = this.findShadowGitInSnapHome(raw.child_snap_home);
    let gitOk = sha ? this.cas.verifyCommitTree(sha, shadowGit, { readOnly }).ok : false;
    if (!gitOk && sha) {
      const repos = snapshotRepos ?? this.cas.listSnapshotRepos();
      let storedRepo = turnRow ? this.findStoredTurnRepo(turnRow, repos) : null;
      if (!storedRepo && raw.target_cwd) {
        storedRepo = this.findStoredNodeRepo(raw.target_cwd, nodeId, sha, repos);
      }
      if (storedRepo && this.cas.verifyCommitTree(sha, storedRepo, { readOnly: true }).ok) {
        shadowGit = storedRepo;
        gitOk = true;
      }
    }
    return { sha, largeEntries, shadowGit, gitOk };
  }

  /**
   * Rebuild a missing, replaced, or needs_repair branch directory cleanly from its
   * latest verified snapshot (`frozen_sha` or `base_sha`) + FastCDC large-file manifests.
   */
  async rebuildBranchFromSnapshot(childSessionId, { targetDir = "" } = {}) {
    const raw = this.db
      .prepare("SELECT * FROM branch_forks WHERE child_session_id = ?")
      .get(childSessionId);
    if (!raw) throw new Error("ERR_FORK_NOT_FOUND 找不到该分支记录");
    if (raw.snapshot_mode === "memory-only") {
      throw new Error("ERR_MEMORY_ONLY_BRANCH 仅记忆分叉没有快照可重建");
    }

    const oldShadowGit = this.findShadowGitInSnapHome(raw.child_snap_home);
    if (oldShadowGit) {
      // Promote all historical refs (including original base_sha and turn snapshots) into shared CAS
      this.cas.compactRepo(oldShadowGit);
    }

    const { sha, largeEntries, shadowGit } = this.selectBranchRebuildSnapshot(raw);
    if (!sha) {
      throw new Error("ERR_SNAPSHOT_UNAVAILABLE 该分支缺少可重建的快照哈希");
    }
    if (shadowGit && shadowGit !== oldShadowGit) {
      this.cas.compactRepo(shadowGit);
    }
    const smallFiles = this.cas.readCommitFiles(sha, shadowGit);
    for (const entry of largeEntries) {
      const check = await this.largeCas.restoreToHandleAsync(entry.manifestHash, null);
      if (check.fileSha256 !== entry.fileSha256) {
        throw new Error(`ERR_SNAPSHOT_CORRUPT 大文件分块校验失败：${entry.relPath}`);
      }
    }

    let desiredDir = targetDir?.trim() ? path.resolve(targetDir.trim()) : "";
    if (!desiredDir) {
      if (raw.target_cwd && !fs.existsSync(raw.target_cwd)) {
        desiredDir = path.resolve(raw.target_cwd);
      } else {
        desiredDir = suggestBranchTargetDir(
          raw.source_cwd || raw.target_cwd,
          `${raw.branch_name}-rebuilt`,
        );
      }
    }

    if (raw.source_cwd && fs.existsSync(raw.source_cwd)) {
      const srcReal = directoryKey(raw.source_cwd);
      const dstKey = directoryKey(desiredDir);
      if (dstKey === srcReal || dstKey.startsWith(srcReal + path.sep)) {
        throw new Error("ERR_TARGET_INSIDE_SOURCE 重建目录不能位于原项目目录内部");
      }
    }

    const desiredKey = directoryKey(desiredDir);
    const otherOwner = this.forkRows().find(
      (r) =>
        r.child_session_id !== childSessionId &&
        r.target_cwd &&
        r.snapshot_mode !== "memory-only" &&
        directoryKey(r.target_cwd) === desiredKey &&
        fs.existsSync(r.target_cwd),
    );
    if (otherOwner) {
      throw new Error("ERR_BRANCH_TARGET_IN_USE 目标目录已被其他分支占用");
    }

    const existed = fs.existsSync(desiredDir);
    if (existed) {
      const st = fs.lstatSync(desiredDir);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new Error("ERR_UNSAFE_PATH 目标路径不是普通目录");
      }
      if (fs.readdirSync(desiredDir).length > 0) {
        throw new Error("ERR_TARGET_NOT_EMPTY 重建目标目录非空，请指定新的空目录");
      }
    } else {
      fs.mkdirSync(desiredDir, { recursive: true });
    }

    const journal = newExportJournal(desiredDir);
    const transaction = { targetDir: desiredDir };
    exportJournals.set(transaction, journal);
    try {
      for (const f of smallFiles) {
        const dest = checkedFile(desiredDir, f.path, true, journal.dirs);
        const fd = fs.openSync(dest, "wx");
        try {
          const stat = fs.fstatSync(fd, { bigint: true });
          const item = { id: fileId(stat), hash: f.oid };
          journal.files.set(f.path, item);
          try {
            fs.writeFileSync(fd, f.bytes);
            fs.fsyncSync(fd);
          } catch (error) {
            // On a short write only the prefix actually written belongs to us.
            const size = fs.fstatSync(fd).size;
            item.hash = gitBlobHash(f.bytes.subarray(0, size));
            throw error;
          }
        } finally { fs.closeSync(fd); }
      }
      await this.exportLargeEntries(desiredDir, journal, largeEntries);
      await verifyExport(desiredDir, journal, this.largeCas.maxBytes);
      const expectedHome = path.join(this.home, "s", journal.rootId);
      if (!fs.existsSync(expectedHome)) journal.createdHome = expectedHome;
      const { ft: newFt, snapHome: newSnapHome } = await this.openForkTrace(desiredDir);
      let rootNode;
      try {
        rootNode = newFt.init();
        try { newFt.attachAlternateObjects(this.cas.objectsDir); } catch { /* ignore */ }
      } finally {
        newFt.close();
      }

      checkExportStamps(desiredDir, journal);
      for (const entry of largeEntries) {
        this.primeLargeStatCache(desiredDir, entry.relPath, entry.manifestHash, entry.fileSha256);
      }

      const materializedBytes = measureDirBytes(desiredDir);
      const rebuiltAt = Date.now();
      this.db.exec("BEGIN IMMEDIATE");
      try {
        this.db
          .prepare(
            `UPDATE branch_forks
             SET target_cwd = ?,
                 child_snap_home = ?,
                 status = 'active',
                 base_node_id = COALESCE(base_node_id, ?),
                 base_sha = COALESCE(base_sha, ?),
                 frozen_node_id = NULL,
                 frozen_sha = NULL,
                 frozen_oversized_json = NULL,
                 frozen_large_recorded = 0,
                 frozen_reclaimed_bytes = 0,
                 last_coherent_sha = ?,
                 last_coherent_at = ?,
                 materialized_bytes = ?,
                 large_files_count = ?,
                 repair_reason = NULL
             WHERE child_session_id = ?`,
          )
          .run(
            fs.realpathSync(desiredDir),
            newSnapHome,
            rootNode.id,
            rootNode.sha,
            sha,
            rebuiltAt,
            materializedBytes,
            largeEntries.length,
            childSessionId,
          );
        this.db
          .prepare("DELETE FROM large_branch_baselines WHERE child_session_id = ? AND stage IN ('frozen', 'coherent')")
          .run(childSessionId);
        const insCoherent = this.db.prepare(
          `INSERT INTO large_branch_baselines
            (child_session_id, stage, rel_path, manifest_hash, file_sha256, size)
           VALUES (?, 'coherent', ?, ?, ?, ?)`,
        );
        for (const e of largeEntries) {
          insCoherent.run(childSessionId, e.relPath, e.manifestHash, e.fileSha256, e.size);
        }
        this.db
          .prepare("DELETE FROM branch_tx_journal WHERE child_session_id = ?")
          .run(childSessionId);
        this.db.exec("COMMIT");
      } catch (err) {
        this.db.exec("ROLLBACK");
        throw err;
      }
    } catch (err) {
      const kept = this.cleanupFailedMaterialization(transaction, existed);
      if (kept.length) err.message += "，已保留外部修改：" + kept.join("、");
      throw err;
    }

    return {
      ok: true,
      childSessionId,
      branchName: raw.branch_name,
      targetCwd: fs.realpathSync(desiredDir),
      restoredFiles: journal.files.size,
      restoredLargeFiles: largeEntries.length,
    };
  }

  // Earlier versions stored a project directly under home/workspaces/<path digest>.
  // After deletion or recreation the current directory identity no longer locates
  // its old ledger. Only trust a ledger bound to this exact project, node and SHA.
  inspectStoredRepoCandidates(cwdPath, snapshotRepos) {
    const cwd = path.resolve(cwdPath);
    const digest = createHash("sha256")
      .update(process.platform === "win32" ? cwd.toLowerCase() : cwd)
      .digest("hex");
    return [
      ...new Set([
        path.join(this.home, "workspaces", digest, "shadow.git"),
        path.join(this.home, "w", digest.slice(0, 16), "shadow.git"),
        ...snapshotRepos.filter((repo) => {
          const key = path.basename(path.dirname(repo));
          return key === digest || key === digest.slice(0, 16);
        }),
      ]),
    ];
  }

  readVerifiedLedgerState(repo) {
    let ledger;
    try {
      let dir = this.home;
      const safe = path
        .relative(this.home, repo)
        .split(path.sep)
        .every((part) => {
          dir = path.join(dir, part);
          const st = fs.lstatSync(dir, { throwIfNoEntry: false });
          return st?.isDirectory() && !st.isSymbolicLink();
        });
      if (!safe) return null;
      const dbPath = path.join(path.dirname(repo), "state.db");
      if (!fs.lstatSync(dbPath, { throwIfNoEntry: false })?.isFile()) return null;
      ledger = new DatabaseSync(dbPath, { readOnly: true });
      const row = ledger.prepare("SELECT v FROM kv WHERE k = 'state'").get();
      if (!row?.v) return null;
      return JSON.parse(row.v);
    } catch {
      return null;
    } finally {
      ledger?.close();
    }
  }

  findStoredTurnRepo(turn, snapshotRepos) {
    for (const repo of this.inspectStoredRepoCandidates(turn.cwd, snapshotRepos)) {
      const state = this.readVerifiedLedgerState(repo);
      if (
        state &&
        state.project_id === turn.project_id &&
        Array.isArray(state.nodes) &&
        state.nodes.some((n) => n.id === turn.node_id && n.sha === turn.sha)
      ) {
        return repo;
      }
    }
    return null;
  }

  findStoredNodeRepo(cwdPath, nodeId, sha, snapshotRepos) {
    if (!cwdPath || !sha) return null;
    for (const repo of this.inspectStoredRepoCandidates(cwdPath, snapshotRepos)) {
      const state = this.readVerifiedLedgerState(repo);
      if (
        state &&
        Array.isArray(state.nodes) &&
        state.nodes.some((n) => (!nodeId || n.id === nodeId) && n.sha === sha)
      ) {
        return repo;
      }
    }
    return null;
  }

  resolveTurnSnapshotRepo(turn, currentSnapHome = null) {
    const snapshotRepos = this.cas.listSnapshotRepos();
    let sawConflictingOwner = false;
    for (const repo of this.inspectStoredRepoCandidates(turn.cwd, snapshotRepos)) {
      const state = this.readVerifiedLedgerState(repo);
      if (!state || !Array.isArray(state.nodes)) continue;
      if (state.nodes.some((n) => n.id === turn.node_id && n.sha === turn.sha)) {
        if (state.project_id === turn.project_id) {
          if (this.cas.verifyCommitTree(turn.sha, repo, { readOnly: true }).ok) {
            return repo;
          }
        } else {
          sawConflictingOwner = true;
        }
      }
    }
    if (sawConflictingOwner) return null;
    const currentShadow = this.findShadowGitInSnapHome(currentSnapHome);
    if (this.cas.verifyCommitTree(turn.sha, currentShadow, { readOnly: true }).ok) {
      return currentShadow || this.cas.gitDir;
    }
    return null;
  }

  exportDetachedTurnSnapshot({
    saved,
    sourceRoot,
    sourceSnapHome = null,
    targetDir,
    targetExistedBefore = false,
    exportOptions = {},
  }) {
    if (!targetDir || !path.isAbsolute(targetDir)) {
      throw new Error("ERR_TARGET_INVALID 目标目录必须是绝对路径");
    }
    const target = path.resolve(targetDir);
    if (target === path.parse(target).root || target === os.homedir()) {
      throw new Error("ERR_TARGET_INVALID 不能导出到根目录或用户主目录");
    }
    const relFromRoot = path.relative(sourceRoot, target);
    if (
      relFromRoot === "" ||
      (!relFromRoot.startsWith(".." + path.sep) &&
        relFromRoot !== ".." &&
        !path.isAbsolute(relFromRoot))
    ) {
      throw new Error("ERR_TARGET_INSIDE_SOURCE 目标目录不能在原项目目录内部");
    }
    const relToRoot = path.relative(target, sourceRoot);
    if (
      !relToRoot.startsWith(".." + path.sep) &&
      relToRoot !== ".." &&
      !path.isAbsolute(relToRoot)
    ) {
      throw new Error("ERR_TARGET_CONTAINS_SOURCE 目标目录不能包含原项目目录");
    }
    if (fs.existsSync(target)) {
      const st = fs.lstatSync(target);
      if (!st.isDirectory() || st.isSymbolicLink()) {
        throw new Error("ERR_TARGET_NOT_DIR 目标路径不是普通目录");
      }
      if (fs.readdirSync(target).length > 0) {
        throw new Error("ERR_TARGET_NOT_EMPTY 目标目录已存在且非空");
      }
    }

    const repo = this.resolveTurnSnapshotRepo(saved, sourceSnapHome);
    if (!repo) {
      throw new Error("ERR_SNAPSHOT_UNCERTAIN 该轮文件快照不可用，请重新预览");
    }

    const rawFiles = this.cas.readCommitFiles(saved.sha, repo);
    const ignored = projectIgnore(sourceRoot);
    const skipped = [];
    const entriesToWrite = [];
    for (const f of rawFiles) {
      if (ignored(f.path)) {
        skipped.push(f.path);
        continue;
      }
      entriesToWrite.push(f);
    }

    if (!fs.existsSync(target)) {
      fs.mkdirSync(target, { recursive: true });
    }
    const tmpJournal = newExportJournal(target);
    const failTx = { targetDir: target };
    exportJournals.set(failTx, tmpJournal);
    const written = [];
    try {
      for (const f of entriesToWrite) {
        checkExportRoot(target, tmpJournal);
        const dest = checkedFile(target, f.path, true, tmpJournal.dirs);
        let stat;
        if (exportOptions.tryClone?.(f.path, dest, f.oid)) {
          stat = fs.lstatSync(dest, { bigint: true });
          tmpJournal.files.set(f.path, { id: fileId(stat), hash: f.oid });
        } else {
          const fd = fs.openSync(dest, "wx");
          try {
            stat = fs.fstatSync(fd, { bigint: true });
            const item = { id: fileId(stat), hash: f.oid };
            tmpJournal.files.set(f.path, item);
            try {
              fs.writeFileSync(fd, f.bytes);
              fs.fsyncSync(fd);
            } catch (writeErr) {
              const size = fs.fstatSync(fd).size;
              item.hash = gitBlobHash(f.bytes.subarray(0, size));
              throw writeErr;
            }
          } finally {
            fs.closeSync(fd);
          }
        }
        exportOptions.onFile?.(f.path, f.oid, stat);
        written.push(f.path);
      }
      exportJournals.delete(failTx);
    } catch (err) {
      this.cleanupFailedMaterialization(failTx, targetExistedBefore);
      throw err;
    }

    return {
      project_id: saved.project_id,
      nodeId: saved.node_id,
      sha: saved.sha,
      mode: "snapshot",
      files: written.sort(),
      skipped,
      targetDir: fs.realpathSync(target),
    };
  }

  /**
   * Full repository & chunk pool integrity check across turn snapshots, branches, and large manifests.
   */
  checkHealth() {
    const issues = this.repairTransactions().map(op => ({
      kind: "cherry-pick", label: op.txId, error: "合回或撤销中断，需核对原目录和保留的备份文件 " + op.sourceCwd,
    }));
    let checkedCommits = 0;
    let checkedManifests = 0;

    const checkedShas = new Set();
    let snapshotRepos;
    const verifyShaOnce = (sha, snapHome, contextLabel, turn = null) => {
      if (!sha || checkedShas.has(sha)) return;
      checkedShas.add(sha);
      checkedCommits += 1;
      const shadowGit = this.findShadowGitInSnapHome(snapHome);
      let res = this.cas.verifyCommitTree(sha, shadowGit);
      if (!res.ok && turn) {
        snapshotRepos ??= this.cas.listSnapshotRepos();
        const storedRepo = this.findStoredTurnRepo(turn, snapshotRepos);
        if (storedRepo && storedRepo !== shadowGit) {
          res = this.cas.verifyCommitTree(sha, storedRepo, { readOnly: true });
        }
      }
      if (!res.ok) {
        issues.push({ kind: "git-snapshot", label: contextLabel, sha, error: res.error });
      }
    };

    for (const s of this.db.prepare("SELECT session_id, seq, cwd, sha, project_id, node_id FROM turn_snapshots").all()) {
      const snapHome = fs.existsSync(s.cwd) ? this.snapshotHomeFor(s.cwd) : null;
      verifyShaOnce(s.sha, snapHome, `turn_snapshot:${s.session_id}#${s.seq}`, s);
    }

    for (const b of this.forkRows()) {
      if (b.status === "needs_repair") {
        issues.push({ kind: "branch", label: b.branch_name, error: b.repair_reason || "分支需要人工核对" });
      }
      if (b.base_sha) verifyShaOnce(b.base_sha, b.child_snap_home, `branch_base:${b.branch_name}`);
      if (b.frozen_sha) verifyShaOnce(b.frozen_sha, b.child_snap_home, `branch_frozen:${b.branch_name}`);
      if (b.last_coherent_sha) {
        verifyShaOnce(b.last_coherent_sha, b.child_snap_home, `branch_coherent:${b.branch_name}`);
      }
    }

    const manifests = this.durableLargeManifests();
    const staleCacheEntries = this.inspectLargeCache(manifests).stale.map(row => row.rel_path);

    for (const mHash of manifests) {
      checkedManifests += 1;
      try {
        this.largeCas.restoreToFd(mHash, null);
      } catch (err) {
        issues.push({
          kind: "large-manifest",
          manifestHash: mHash,
          error: err?.message || String(err),
        });
      }
    }

    return {
      ok: true,
      healthy: issues.length === 0,
      checkedCommits,
      checkedManifests,
      staleCacheEntries,
      issues,
    };
  }

  /**
   * Non-blocking async repository & large-chunk integrity check for HTTP `/dsh-forktrace/health`,
   * keeping DeepSeek Harness's main event loop responsive even across multi-GiB snapshot pools.
   */
  async checkHealthAsync() {
    const issues = this.repairTransactions().map((op) => ({
      kind: "cherry-pick",
      label: op.txId,
      error: "合回或撤销中断，需核对原目录和保留的备份文件 " + op.sourceCwd,
    }));
    let checkedCommits = 0;
    let checkedManifests = 0;

    const checkedShas = new Set();
    let snapshotRepos;
    const verifyShaOnce = async (sha, snapHome, contextLabel, turn = null) => {
      if (!sha || checkedShas.has(sha)) return;
      checkedShas.add(sha);
      checkedCommits += 1;
      const shadowGit = this.findShadowGitInSnapHome(snapHome);
      let res = await this.cas.verifyCommitTreeAsync(sha, shadowGit);
      if (!res.ok && turn) {
        snapshotRepos ??= this.cas.listSnapshotRepos();
        const storedRepo = this.findStoredTurnRepo(turn, snapshotRepos);
        if (storedRepo && storedRepo !== shadowGit) {
          res = await this.cas.verifyCommitTreeAsync(sha, storedRepo, { readOnly: true });
        }
      }
      if (!res.ok) {
        issues.push({ kind: "git-snapshot", label: contextLabel, sha, error: res.error });
      }
    };

    for (const s of this.db
      .prepare("SELECT session_id, seq, cwd, sha, project_id, node_id FROM turn_snapshots")
      .all()) {
      const snapHome = fs.existsSync(s.cwd) ? this.snapshotHomeFor(s.cwd) : null;
      await verifyShaOnce(s.sha, snapHome, `turn_snapshot:${s.session_id}#${s.seq}`, s);
    }

    for (const b of this.forkRows()) {
      if (b.status === "needs_repair") {
        issues.push({
          kind: "branch",
          label: b.branch_name,
          error: b.repair_reason || "分支需要人工核对",
        });
      }
      if (b.base_sha) await verifyShaOnce(b.base_sha, b.child_snap_home, `branch_base:${b.branch_name}`);
      if (b.frozen_sha) await verifyShaOnce(b.frozen_sha, b.child_snap_home, `branch_frozen:${b.branch_name}`);
      if (b.last_coherent_sha) {
        await verifyShaOnce(b.last_coherent_sha, b.child_snap_home, `branch_coherent:${b.branch_name}`);
      }
    }

    const manifests = this.durableLargeManifests();
    const staleCacheEntries = this.inspectLargeCache(manifests).stale.map((row) => row.rel_path);

    for (const mHash of manifests) {
      checkedManifests += 1;
      try {
        await this.largeCas.restoreToHandleAsync(mHash, null);
      } catch (err) {
        issues.push({
          kind: "large-manifest",
          manifestHash: mHash,
          error: err?.message || String(err),
        });
      }
    }

    return {
      ok: true,
      healthy: issues.length === 0,
      checkedCommits,
      checkedManifests,
      staleCacheEntries,
      issues,
    };
  }
}
