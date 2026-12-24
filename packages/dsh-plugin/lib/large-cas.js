import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { promisify } from "node:util";
import zlib from "node:zlib";

export const LARGE_MIN_BYTES = 5 * 1024 * 1024; // > 5 MB handled by LargeCasPool
export const LARGE_MAX_BYTES = 1024 * 1024 * 1024; // 1 GB hard cap per file

const CHUNK_MAGIC = Buffer.from("FTC1");
const CODEC_RAW = 0;
const CODEC_ZSTD = 1;
const CODEC_GZIP = 2;

const HAS_ZSTD =
  typeof zlib.zstdCompressSync === "function" &&
  typeof zlib.zstdDecompressSync === "function";

const zstdCompressAsync =
  HAS_ZSTD && typeof zlib.zstdCompress === "function"
    ? promisify(zlib.zstdCompress)
    : null;
const zstdDecompressAsync =
  HAS_ZSTD && typeof zlib.zstdDecompress === "function"
    ? promisify(zlib.zstdDecompress)
    : null;
const gzipAsync = promisify(zlib.gzip);
const gunzipAsync = promisify(zlib.gunzip);

// Mirror packages/core/src/git.ts excluded names so large-file scanning never leaks secrets or build trees.
const EXCLUDED_SEGMENT =
  /^(?:\.git|\.forktrace|node_modules|dist|build|\.venv|__pycache__|\.DS_Store|\.cursor|\.ssh|\.aws|\.gnupg|\.idea|\.vscode|AGENTS\.md|\.cursorrules|\.env.*|\.npmrc|\.netrc|id_(?:rsa|ed25519|ecdsa).*|.*(?:credentials|service[-_]?account|secret).*|.*\.(?:key|pem|pfx|p12|bak|log)|\.ft-tmp-.*|\.ft-pick-.*|\.ft-orig-.*|\.forktrace-frozen\.json|\.forktraceignore)$/i;

function isValidRelPath(rel) {
  if (!rel || /[\x00-\x1f\\:]/.test(rel)) return false;
  return !rel
    .split("/")
    .some(
      (s) =>
        !s ||
        s === "." ||
        s === ".." ||
        /[. ]$/.test(s) ||
        EXCLUDED_SEGMENT.test(s) ||
        /^(con|com\d|lpt\d|aux|nul|prn)(\.|$)/i.test(s),
    );
}

// Deterministic 256-entry 32-bit Gear hash table for FastCDC content-defined chunking.
const GEAR_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    const h = createHash("sha256").update(`forktrace-gear-${i}`).digest();
    table[i] = h.readUInt32LE(0);
  }
  return table;
})();

export function gitCheckIgnored(root, relPaths, fallbackGitDir = null) {
  if (!relPaths.length) return new Set();
  try {
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)),
    );
    Object.assign(env, {
      GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
    });
    const dotGit = fs.lstatSync(path.join(root, ".git"), { throwIfNoEntry: false });
    if (!dotGit || dotGit.isSymbolicLink()) {
      if (!fallbackGitDir || !fs.existsSync(fallbackGitDir)) return new Set();
      env.GIT_DIR = fallbackGitDir;
      env.GIT_WORK_TREE = root;
    } else {
      env.GIT_CEILING_DIRECTORIES = path.dirname(root);
    }
    const r = spawnSync("git", ["-c", "core.longpaths=true", "check-ignore", "--no-index", "-z", "--stdin"], {
      cwd: root,
      windowsHide: true,
      input: relPaths.join("\0") + "\0",
      env,
      maxBuffer: 16 * 1024 * 1024,
    });
    if (r.error || (r.status !== 0 && r.status !== 1)) return new Set();
    return new Set(r.stdout.toString("utf8").split("\0").filter(Boolean));
  } catch {
    return new Set();
  }
}

function globToRegExp(pattern) {
  let out = "^";
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        out += ".*";
        i += 1;
      } else {
        out += "[^/]*";
      }
    } else if (ch === "?") {
      out += "[^/]";
    } else if ("\\.[]{}()+-^$|".includes(ch)) {
      out += "\\" + ch;
    } else {
      out += ch;
    }
  }
  return new RegExp(out + "$", process.platform === "win32" ? "i" : "");
}

export function loadForktraceIgnoreMatcher(realRoot) {
  const ignoreFile = path.join(realRoot, ".forktraceignore");
  try {
    const st = fs.lstatSync(ignoreFile, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink() || !st.isFile() || st.size > 64 * 1024) {
      return () => false;
    }
    const lines = fs
      .readFileSync(ignoreFile, "utf8")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#"));
    if (!lines.length) return () => false;
    const matchers = lines.map((raw) => {
      const clean = raw.replace(/\\/g, "/").replace(/^\/+/, "");
      if (clean.endsWith("/")) {
        const prefix = clean.slice(0, -1);
        const lower = prefix.toLowerCase();
        return (rel) => {
          const cmp = process.platform === "win32" ? rel.toLowerCase() : rel;
          const p = process.platform === "win32" ? lower : prefix;
          return cmp === p || cmp.startsWith(p + "/") || cmp.split("/").includes(p);
        };
      }
      if (!clean.includes("/")) {
        const segRe = globToRegExp(clean);
        return (rel) => rel.split("/").some((seg) => segRe.test(seg));
      }
      const pathRe = globToRegExp(clean);
      return (rel) => pathRe.test(rel);
    });
    return (rel) => matchers.some((fn) => fn(rel));
  } catch {
    return () => false;
  }
}

/**
 * Safely scan regular workspace files in (minBytes, maxBytes], skipping symlinks,
 * junctions, nested git repos, hardlinks, secrets, .forktraceignore, and gitignored paths.
 */
export function scanLargeFiles(
  root,
  { minBytes = LARGE_MIN_BYTES, maxBytes = LARGE_MAX_BYTES, onFile, gitDir = null } = {},
) {
  const realRoot = fs.realpathSync(root);
  const customIgnored = loadForktraceIgnoreMatcher(realRoot);
  const candidates = [];
  const oversized = [];
  const policyIgnored = [];
  const allRegularFiles = [];

  const walk = (relDir) => {
    const absDir = relDir ? path.join(realRoot, relDir) : realRoot;
    let entries;
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const d of entries) {
      if (d.isSymbolicLink()) continue;
      const rel = relDir ? `${relDir}/${d.name}` : d.name;
      if (!isValidRelPath(rel)) continue;
      const full = path.join(realRoot, rel);
      const isPolicyIgnored = customIgnored(rel);
      if (d.isDirectory()) {
        if (fs.lstatSync(path.join(full, ".git"), { throwIfNoEntry: false })) {
          continue;
        }
        walk(rel);
      } else if (d.isFile()) {
        let st;
        try {
          st = fs.lstatSync(full, { bigint: true });
        } catch {
          continue;
        }
        if (st.isSymbolicLink() || !st.isFile() || st.nlink > 1n) continue;
        const size = Number(st.size);
        if (isPolicyIgnored) {
          policyIgnored.push({ relPath: rel, size, policyIgnored: true });
          continue;
        }
        allRegularFiles.push({ relPath: rel, size, st });
        if (size <= minBytes) continue;
        if (size > maxBytes) {
          oversized.push({ relPath: rel, size });
          continue;
        }
        candidates.push({
          relPath: rel,
          fullPath: full,
          size,
          mtimeNs: st.mtimeNs.toString(),
          ctimeNs: st.ctimeNs.toString(),
          ino: st.ino.toString(),
          dev: st.dev.toString(),
        });
      }
    }
  };

  walk("");
  allRegularFiles.sort((a, b) => a.relPath.localeCompare(b.relPath));
  const pathsToCheckIgnore = allRegularFiles.map((o) => o.relPath);
  const ignored = pathsToCheckIgnore.length
    ? gitCheckIgnored(realRoot, pathsToCheckIgnore, gitDir)
    : new Set();

  const gitIgnored = [];
  for (const item of allRegularFiles) {
    if (ignored.has(item.relPath)) {
      gitIgnored.push({ relPath: item.relPath, size: item.size, gitIgnored: true });
    } else if (typeof onFile === "function") {
      onFile(item.relPath, item.st);
    }
  }

  if (!candidates.length) {
    return { files: [], oversized, policyIgnored, gitIgnored };
  }

  const files = candidates
    .filter((c) => !ignored.has(c.relPath))
    .sort((a, b) => a.relPath.localeCompare(b.relPath));

  return { files, oversized, policyIgnored, gitIgnored };
}

/**
 * Streaming SHA-256 hash of a file (constant ~1 MB RAM even for 1 GB files).
 */
export function fileStamp(file) {
  const st = fs.lstatSync(file, { bigint: true });
  if (!st.isFile() || st.nlink !== 1n) throw new Error("ERR_UNSAFE_LARGE_FILE " + file);
  return [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join(":");
}

export async function hashFileStream(filePath, maxBytes = LARGE_MAX_BYTES) {
  const before = fileStamp(filePath);
  const result = await streamDigest(filePath, maxBytes);
  if (fileStamp(filePath) !== before) throw new Error("ERR_FILE_CHANGED 读取期间文件已变化：" + filePath);
  return result;
}

function streamDigest(filePath, maxBytes) {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    let total = 0;
    const stream = fs.createReadStream(filePath, { highWaterMark: 1024 * 1024 });
    stream.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        stream.destroy(
          new Error(`ERR_FILE_TOO_LARGE 文件超过最大支持大小 (${maxBytes} B)`),
        );
        return;
      }
      hash.update(chunk);
    });
    stream.on("error", reject);
    stream.on("end", () =>
      resolve({ sha256: hash.digest("hex"), size: total }),
    );
  });
}

function encodeChunk(rawBuf) {
  let codec = CODEC_RAW;
  let payload = rawBuf;
  if (rawBuf.length >= 1024) {
    try {
      const compressed = HAS_ZSTD
        ? zlib.zstdCompressSync(rawBuf, {
            params: { [zlib.constants.ZSTD_c_compressionLevel]: 1 },
          })
        : zlib.gzipSync(rawBuf, { level: 1 });
      // Only keep compressed payload when it actually saves >= 4% space
      if (compressed.length < Math.floor(rawBuf.length * 0.96)) {
        codec = HAS_ZSTD ? CODEC_ZSTD : CODEC_GZIP;
        payload = compressed;
      }
    } catch {
      codec = CODEC_RAW;
      payload = rawBuf;
    }
  }
  const header = Buffer.allocUnsafe(5);
  CHUNK_MAGIC.copy(header, 0);
  header[4] = codec;
  return {
    codec: codec === CODEC_ZSTD ? "zstd" : codec === CODEC_GZIP ? "gzip" : "raw",
    stored: Buffer.concat([header, payload]),
  };
}

function decodeChunk(storedBuf) {
  if (
    !storedBuf ||
    storedBuf.length < 5 ||
    !storedBuf.subarray(0, 4).equals(CHUNK_MAGIC)
  ) {
    throw new Error("ERR_CHUNK_CORRUPT 大文件分块头损坏");
  }
  const codec = storedBuf[4];
  const payload = storedBuf.subarray(5);
  if (codec === CODEC_RAW) return payload;
  if (codec === CODEC_ZSTD) {
    if (!HAS_ZSTD) throw new Error("ERR_ZSTD_UNAVAILABLE 当前 Node 运行时不支持 zstd 解压");
    return zlib.zstdDecompressSync(payload);
  }
  if (codec === CODEC_GZIP) return zlib.gunzipSync(payload);
  throw new Error(`ERR_CHUNK_CODEC 未知分块压缩格式 ${codec}`);
}

async function encodeChunkAsync(rawBuf) {
  let codec = CODEC_RAW;
  let payload = rawBuf;
  if (rawBuf.length >= 1024) {
    try {
      const compressed = zstdCompressAsync
        ? await zstdCompressAsync(rawBuf, {
            params: { [zlib.constants.ZSTD_c_compressionLevel]: 1 },
          })
        : await gzipAsync(rawBuf, { level: 1 });
      if (compressed.length < Math.floor(rawBuf.length * 0.96)) {
        codec = zstdCompressAsync ? CODEC_ZSTD : CODEC_GZIP;
        payload = compressed;
      }
    } catch {
      codec = CODEC_RAW;
      payload = rawBuf;
    }
  }
  const header = Buffer.allocUnsafe(5);
  CHUNK_MAGIC.copy(header, 0);
  header[4] = codec;
  return {
    codec: codec === CODEC_ZSTD ? "zstd" : codec === CODEC_GZIP ? "gzip" : "raw",
    stored: Buffer.concat([header, payload]),
  };
}

async function decodeChunkAsync(storedBuf) {
  if (
    !storedBuf ||
    storedBuf.length < 5 ||
    !storedBuf.subarray(0, 4).equals(CHUNK_MAGIC)
  ) {
    throw new Error("ERR_CHUNK_CORRUPT 大文件分块头损坏");
  }
  const codec = storedBuf[4];
  const payload = storedBuf.subarray(5);
  if (codec === CODEC_RAW) return payload;
  if (codec === CODEC_ZSTD) {
    if (!HAS_ZSTD) throw new Error("ERR_ZSTD_UNAVAILABLE 当前 Node 运行时不支持 zstd 解压");
    return zstdDecompressAsync
      ? zstdDecompressAsync(payload)
      : zlib.zstdDecompressSync(payload);
  }
  if (codec === CODEC_GZIP) return gunzipAsync(payload);
  throw new Error(`ERR_CHUNK_CODEC 未知分块压缩格式 ${codec}`);
}

/**
 * Streaming FastCDC chunker + content-addressed compressed chunk store for large files
 * (5 MB .. 1 GB). Bounded memory (< 16 MB peak RAM even for 1 GB files) and automatic
 * cross-turn / cross-branch chunk deduplication.
 */
// Multiple stores (including reloaded modules) can share a physical pool.
const registryKey = Symbol.for("forktrace.largeCas.liveWriters");
const writerRegistry = globalThis[registryKey] ??= new Map();

const LEASE_GRACE_MS = 10_000;
const LEASE_HEARTBEAT_MS = 60_000;
const LEASE_TIMEOUT_MS = 60 * LEASE_HEARTBEAT_MS;

function isLiveLease(raw, stat, now) {
  const { pid, startedAt, heartbeat } = raw ?? {};
  const valid = Number.isSafeInteger(pid) && pid > 0 && pid <= 0x7fffffff &&
    Number.isSafeInteger(startedAt) && startedAt > 0 && startedAt <= now + LEASE_GRACE_MS;
  // Older writers may still be publishing directly to the final path.
  if (!valid) return now - stat.mtimeMs < LEASE_GRACE_MS;
  // Legacy markers do not renew. PID liveness alone cannot detect PID reuse.
  const lastSeen = heartbeat === true ? stat.mtimeMs : startedAt;
  if (now - lastSeen >= LEASE_TIMEOUT_MS) return false;
  if (pid === process.pid) {
    // Worker threads share a PID but have independent JS registries.
    return startedAt >= now - process.uptime() * 1000 - 2000;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code !== "ESRCH";
  }
}

export class LargeCasPool {
  constructor(
    home,
    {
      minBytes = LARGE_MIN_BYTES,
      maxBytes = LARGE_MAX_BYTES,
      minChunk = 256 * 1024,
      avgChunk = 1024 * 1024,
      maxChunk = 4 * 1024 * 1024,
    } = {},
  ) {
    this.home = path.resolve(home);
    this.rootDir = path.join(this.home, "dsh-large-cas");
    this.chunksDir = path.join(this.rootDir, "chunks");
    this.manifestsDir = path.join(this.rootDir, "manifests");
    this.inflightDir = path.join(this.rootDir, "inflight");
    this.coldIndexPath = path.join(this.rootDir, "cold-chunks.json");
    this.verifiedPayloads = new Map();
    this.minBytes = minBytes;
    this.maxBytes = maxBytes;
    this.minChunk = minChunk;
    this.avgChunk = avgChunk;
    this.maxChunk = maxChunk;
    // Normalized FastCDC masks derived from avgChunk (power of two)
    const avgBits = Math.max(12, Math.round(Math.log2(avgChunk)));
    // Tighter mask before avgChunk (avgBits + 1 bits), looser mask after avgChunk (avgBits - 1 bits)
    this.maskS = ((1 << Math.min(30, avgBits + 1)) - 1) >>> 0;
    this.maskL = ((1 << Math.max(10, avgBits - 1)) - 1) >>> 0;
    fs.mkdirSync(this.chunksDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(this.manifestsDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(this.inflightDir, { recursive: true, mode: 0o700 });
    const real = fs.realpathSync.native(this.rootDir);
    this.poolKey = process.platform === "win32" ? real.toLowerCase() : real;
  }

  get activeLeases() {
    return writerRegistry.get(this.poolKey) ?? new Set();
  }

  // Separate rollback-journal DB: WAL (used by the index) would allow
  // readers during BEGIN EXCLUSIVE. Each lease owns its connection so that
  // shared locks survive nested writers, and process exit releases OS locks.
  #tryGate(exclusive) {
    const db = new DatabaseSync(path.join(this.rootDir, "pool-lock.sqlite"));
    try {
      db.exec(exclusive ? "BEGIN EXCLUSIVE" : "BEGIN; SELECT count(*) FROM sqlite_schema");
      if (db.prepare("PRAGMA journal_mode").get().journal_mode !== "delete") {
        throw new Error("ERR_POOL_LOCK 不支持的快照池锁文件模式");
      }
      return db;
    } catch (err) {
      db.close();
      if (err.errcode === 5 || err.errcode === 6) return null; // SQLITE_BUSY / SQLITE_LOCKED
      throw err;
    }
  }

  #maintenance = null;

  // Synchronous only. Acquire BEFORE reading any references; a fresh token
  // allows gc and recompression to reuse this exact exclusive transaction.
  withMaintenance(run) {
    const gate = this.#tryGate(true);
    if (!gate) return null;
    try {
      if (this.hasActiveWrites()) return null;
      this.#maintenance = Symbol();
      return run(this.#maintenance);
    } finally {
      this.#maintenance = null;
      gate.close();
    }
  }

  async withMaintenanceAsync(run) {
    const gate = this.#tryGate(true);
    if (!gate) return null;
    const token = Symbol();
    try {
      if (this.hasActiveWrites()) return null;
      this.#maintenance = token;
      return await run(token);
    } finally {
      if (this.#maintenance === token) this.#maintenance = null;
      gate.close();
    }
  }

  #readColdIndex() {
    const map = new Map();
    try {
      if (!fs.existsSync(this.coldIndexPath)) return map;
      const parsed = JSON.parse(fs.readFileSync(this.coldIndexPath, "utf8"));
      if (parsed && typeof parsed === "object") {
        for (const [id, val] of Object.entries(parsed)) {
          if (
            /^[0-9a-f]{64}$/.test(id) &&
            val &&
            Number.isInteger(val.level) &&
            Number.isInteger(val.size) &&
            val.size >= 5
          ) {
            map.set(id, { level: val.level, size: val.size });
          }
        }
      }
    } catch {
      /* rebuild cold index lazily on corruption */
    }
    return map;
  }

  #writeColdIndex(map) {
    try {
      const obj = {};
      for (const [id, val] of map) obj[id] = val;
      const tmp = `${this.coldIndexPath}.${randomUUID()}.tmp`;
      try {
        fs.writeFileSync(tmp, JSON.stringify(obj), { flag: "wx", mode: 0o600 });
        fs.renameSync(tmp, this.coldIndexPath);
      } finally {
        try {
          fs.rmSync(tmp, { force: true });
        } catch {
          /* ignore */
        }
      }
    } catch {
      /* non-fatal cache persistence */
    }
  }

  beginWriteLease(label = "ingest") {
    const id = randomUUID();
    const leaseFile = path.join(this.inflightDir, `${process.pid}-${id}.json`);
    let heartbeat;
    const lease = {
      id,
      label,
      pid: process.pid,
      startedAt: Date.now(),
      chunks: new Set(),
      manifests: new Set(),
      leaseFile,
      released: false,
      pinChunk: (chunkId) => {
        if (chunkId) lease.chunks.add(chunkId);
      },
      pinManifest: (manifestHash) => {
        if (manifestHash) lease.manifests.add(manifestHash);
      },
      release: () => {
        if (lease.released) return;
        lease.released = true;
        clearInterval(heartbeat);
        const writers = writerRegistry.get(this.poolKey);
        writers?.delete(lease);
        if (!writers?.size) writerRegistry.delete(this.poolKey);
        try {
          fs.rmSync(leaseFile, { force: true });
        } catch {
          /* stale marker recovery handles this */
        } finally {
          gate.close();
        }
      },
    };
    // A write is safe to start only after peers can see the complete marker.
    const tmp = leaseFile + ".tmp";
    fs.mkdirSync(this.inflightDir, { recursive: true, mode: 0o700 });
    const gate = this.#tryGate(false);
    if (!gate) {
      const err = new Error("ERR_POOL_BUSY 正在清理共享快照池，请在压缩完成后重试");
      err.code = "ERR_POOL_BUSY";
      throw err;
    }
    try {
      fs.writeFileSync(
        tmp,
        JSON.stringify({ id, pid: process.pid, label, startedAt: lease.startedAt, heartbeat: true }),
        { flag: "wx", mode: 0o600 },
      );
      fs.renameSync(tmp, leaseFile);
    } catch (err) {
      gate.close();
      try { fs.rmSync(tmp, { force: true }); } catch { /* preserve publication error */ }
      throw err;
    }
    if (!writerRegistry.has(this.poolKey)) writerRegistry.set(this.poolKey, new Set());
    this.activeLeases.add(lease);
    heartbeat = setInterval(() => {
      const now = new Date();
      try { fs.utimesSync(leaseFile, now, now); } catch { /* retry on next tick */ }
    }, LEASE_HEARTBEAT_MS);
    heartbeat.unref();
    return lease;
  }

  hasActiveWrites() {
    if (this.activeLeases.size > 0) return true;
    try {
      for (const file of fs.readdirSync(this.inflightDir)) {
        const temp = /^\d+-[\da-f-]{36}\.json\.tmp$/.test(file);
        if (!temp && !file.endsWith(".json")) continue;
        const full = path.join(this.inflightDir, file);
        try {
          const stat = fs.lstatSync(full);
          if (!stat.isFile()) return true;
          if (temp) {
            if (Date.now() - stat.mtimeMs >= LEASE_GRACE_MS) fs.unlinkSync(full);
            continue;
          }
          let raw;
          try {
            raw = JSON.parse(fs.readFileSync(full, "utf8"));
          } catch (err) {
            if (!(err instanceof SyntaxError)) throw err;
          }
          if (isLiveLease(raw, stat, Date.now())) return true;
          // Do not remove a marker that was renewed or replaced while checking.
          const current = fs.lstatSync(full);
          if (current.ino !== stat.ino || current.mtimeMs !== stat.mtimeMs ||
              current.ctimeMs !== stat.ctimeMs || current.size !== stat.size) return true;
          fs.unlinkSync(full);
        } catch (err) {
          if (err?.code !== "ENOENT") return true;
        }
      }
    } catch (err) {
      return err?.code !== "ENOENT";
    }
    return false;
  }

  pinChunkInActiveLeases(chunkId, explicitLease = null) {
    if (!chunkId) return;
    if (explicitLease && typeof explicitLease.pinChunk === "function") {
      explicitLease.pinChunk(chunkId);
    }
    for (const l of this.activeLeases) {
      l.chunks.add(chunkId);
    }
  }

  pinManifestInActiveLeases(manifestHash, explicitLease = null) {
    if (!manifestHash) return;
    if (explicitLease && typeof explicitLease.pinManifest === "function") {
      explicitLease.pinManifest(manifestHash);
    }
    for (const l of this.activeLeases) {
      l.manifests.add(manifestHash);
    }
  }

  chunkPath(chunkId) {
    if (!/^[0-9a-f]{64}$/.test(chunkId)) {
      throw new Error("ERR_INVALID_CHUNK_ID 非法分块哈希");
    }
    return path.join(this.chunksDir, chunkId.slice(0, 2), `${chunkId}.bin`);
  }

  manifestPath(manifestHash) {
    if (!/^[0-9a-f]{64}$/.test(manifestHash)) {
      throw new Error("ERR_INVALID_MANIFEST_ID 非法大文件清单哈希");
    }
    return path.join(this.manifestsDir, `${manifestHash}.json`);
  }

  storeChunk(rawBuf, lease = null) {
    if (!this.activeLeases.has(lease)) {
      const local = this.beginWriteLease("storeChunk");
      try { return this.storeChunk(rawBuf, local); } finally { local.release(); }
    }
    const id = createHash("sha256").update(rawBuf).digest("hex");
    this.pinChunkInActiveLeases(id, lease);
    const dest = this.chunkPath(id);
    if (fs.existsSync(dest)) {
      const st = fs.lstatSync(dest);
      if (st.isFile() && st.size >= 5) {
        return { id, len: rawBuf.length, storedLen: st.size, dedupHit: true };
      }
    }
    const { codec, stored } = encodeChunk(rawBuf);
    fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
    const tmp = path.join(path.dirname(dest), `.ft-chk-${randomUUID()}`);
    try {
      fs.writeFileSync(tmp, stored, { flag: "wx", mode: 0o600 });
      try {
        fs.renameSync(tmp, dest);
      } catch {
        // Another concurrent writer stored the identical content-addressed chunk
        if (!fs.existsSync(dest)) throw new Error("ERR_CHUNK_WRITE 无法写入大文件分块");
      }
    } finally {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        /* ignore */
      }
    }
    return {
      id,
      len: rawBuf.length,
      storedLen: stored.length,
      codec,
      dedupHit: false,
    };
  }

  readChunk(chunkId) {
    const src = this.chunkPath(chunkId);
    if (!fs.existsSync(src)) {
      throw new Error(`ERR_CHUNK_MISSING 缺少大文件分块 ${chunkId.slice(0, 12)}`);
    }
    const raw = decodeChunk(fs.readFileSync(src));
    const actual = createHash("sha256").update(raw).digest("hex");
    if (actual !== chunkId) {
      throw new Error(`ERR_CHUNK_CORRUPT 大文件分块校验失败 ${chunkId.slice(0, 12)}`);
    }
    return raw;
  }

  readManifest(manifestHash) {
    const p = this.manifestPath(manifestHash);
    if (!fs.existsSync(p)) {
      throw new Error(`ERR_MANIFEST_MISSING 缺少大文件清单 ${manifestHash.slice(0, 12)}`);
    }
    const serialized = fs.readFileSync(p, "utf8");
    if (createHash("sha256").update(serialized).digest("hex") !== manifestHash) {
      throw new Error("ERR_MANIFEST_INVALID 大文件清单校验失败");
    }
    const manifest = JSON.parse(serialized);
    if (manifest?.version !== 1 || !Array.isArray(manifest.chunks)) {
      throw new Error("ERR_MANIFEST_INVALID 大文件清单格式无效");
    }
    return manifest;
  }

  verifyManifestChunks(manifestHash, expectedFileSha256 = null, expectedSize = null) {
    const manifest = this.readManifest(manifestHash);
    if (expectedFileSha256 !== null && manifest.fileSha256 !== expectedFileSha256) {
      throw new Error(`ERR_MANIFEST_INVALID 大文件清单哈希不匹配 ${manifestHash.slice(0, 12)}`);
    }
    if (expectedSize !== null && manifest.size !== expectedSize) {
      throw new Error(`ERR_MANIFEST_INVALID 大文件清单大小不匹配 ${manifestHash.slice(0, 12)}`);
    }
    let totalLen = 0;
    for (const c of manifest.chunks) {
      if (!c?.id || !Number.isFinite(c.len) || c.len < 0) {
        throw new Error(`ERR_MANIFEST_INVALID 大文件分块项无效 ${manifestHash.slice(0, 12)}`);
      }
      const p = this.chunkPath(c.id);
      const st = fs.lstatSync(p, { throwIfNoEntry: false });
      if (!st || st.isSymbolicLink() || !st.isFile() || st.size < 5) {
        throw new Error(`ERR_CHUNK_MISSING 缺少大文件分块 ${c.id.slice(0, 12)}`);
      }
      totalLen += c.len;
    }
    if (totalLen !== manifest.size) {
      throw new Error(`ERR_MANIFEST_INVALID 大文件分块总长度不一致 ${manifestHash.slice(0, 12)}`);
    }
    return manifest;
  }

  hasCompleteManifest(manifestHash, expectedFileSha256 = null, expectedSize = null) {
    try {
      this.verifyManifestChunks(manifestHash, expectedFileSha256, expectedSize);
      return true;
    } catch {
      return false;
    }
  }

  // The structural manifest check alone cannot detect a bit flip. Only
  // reuse a successful read-back while all physical chunk stamps still match.
  payloadStamp(manifest) {
    const digest = createHash("sha256");
    for (const c of manifest.chunks) digest.update(fileStamp(this.chunkPath(c.id)) + "\n");
    return digest.digest("hex");
  }

  checkPayloadStamps(verified) {
    for (const { manifestHash, stamp } of verified) {
      if (this.payloadStamp(this.readManifest(manifestHash)) !== stamp)
        throw new Error("ERR_CHUNK_CHANGED 提交前分块发生变化");
    }
  }

  async verifySnapshotPayload(entry, source, lease, { forceRead = false } = {}) {
    const { manifestHash, fileSha256, size } = entry;
    const m = this.verifyManifestChunks(manifestHash, fileSha256, size);
    let stamp = this.payloadStamp(m);
    if (forceRead || this.verifiedPayloads.get(manifestHash) !== stamp) {
      let restored;
      try {
        restored = await this.restoreToHandleAsync(manifestHash, null);
      } catch (err) {
        // Rebuild invalid chunks only from the exact same live version. Each
        // chunk is addressed by the digest of its own replacement bytes.
        if ((await hashFileStream(source, this.maxBytes)).sha256 !== fileSha256) throw err;
        const rebuilt = await this.ingestFile(source, { lease, repair: true });
        if (rebuilt.fileSha256 !== fileSha256) throw new Error("ERR_FILE_CHANGED " + source);
        stamp = this.payloadStamp(m);
        restored = await this.restoreToHandleAsync(manifestHash, null);
      }
      if (restored.fileSha256 !== fileSha256 || restored.size !== size)
        throw new Error("ERR_LARGE_RESTORE_CORRUPT 大文件读回校验不一致");
      if (this.payloadStamp(m) !== stamp) throw new Error("ERR_CHUNK_CHANGED " + manifestHash);
      if (this.verifiedPayloads.size >= 4096) this.verifiedPayloads.clear();
      this.verifiedPayloads.set(manifestHash, stamp);
    }
    return { manifestHash, stamp, fileSha256, size };
  }

  async storeChunkAsync(rawBuf, lease = null, repair = false) {
    if (!this.activeLeases.has(lease)) {
      const local = this.beginWriteLease("storeChunkAsync");
      try { return await this.storeChunkAsync(rawBuf, local, repair); } finally { local.release(); }
    }
    const id = createHash("sha256").update(rawBuf).digest("hex");
    this.pinChunkInActiveLeases(id, lease);
    const dest = this.chunkPath(id);
    try {
      const st = await fs.promises.lstat(dest);
      if (st.isFile() && st.size >= 5) {
        if (repair) await this.readChunkAsync(id);
        return { id, len: rawBuf.length, storedLen: st.size, dedupHit: true };
      }
    } catch {
      /* not stored yet */
    }
    const { codec, stored } = await encodeChunkAsync(rawBuf);
    await fs.promises.mkdir(path.dirname(dest), { recursive: true, mode: 0o700 });
    const tmp = path.join(path.dirname(dest), `.ft-chk-${randomUUID()}`);
    try {
      await fs.promises.writeFile(tmp, stored, { flag: "wx", mode: 0o600 });
      try {
        await fs.promises.rename(tmp, dest);
      } catch {
        if (!fs.existsSync(dest)) throw new Error("ERR_CHUNK_WRITE 无法写入大文件分块");
      }
    } finally {
      try {
        await fs.promises.rm(tmp, { force: true });
      } catch {
        /* ignore */
      }
    }
    return {
      id,
      len: rawBuf.length,
      storedLen: stored.length,
      codec,
      dedupHit: false,
    };
  }

  async readChunkAsync(chunkId) {
    const src = this.chunkPath(chunkId);
    let stored;
    try {
      stored = await fs.promises.readFile(src);
    } catch {
      throw new Error(`ERR_CHUNK_MISSING 缺少大文件分块 ${chunkId.slice(0, 12)}`);
    }
    const raw = await decodeChunkAsync(stored);
    const actual = createHash("sha256").update(raw).digest("hex");
    if (actual !== chunkId) {
      throw new Error(`ERR_CHUNK_CORRUPT 大文件分块校验失败 ${chunkId.slice(0, 12)}`);
    }
    return raw;
  }

  async readManifestAsync(manifestHash) {
    const p = this.manifestPath(manifestHash);
    let serialized;
    try {
      serialized = await fs.promises.readFile(p, "utf8");
    } catch {
      throw new Error(`ERR_MANIFEST_MISSING 缺少大文件清单 ${manifestHash.slice(0, 12)}`);
    }
    if (createHash("sha256").update(serialized).digest("hex") !== manifestHash) {
      throw new Error("ERR_MANIFEST_INVALID 大文件清单校验失败");
    }
    const manifest = JSON.parse(serialized);
    if (manifest?.version !== 1 || !Array.isArray(manifest.chunks)) {
      throw new Error("ERR_MANIFEST_INVALID 大文件清单格式无效");
    }
    return manifest;
  }

  /**
   * Stream-ingest a file up to `this.maxBytes` (1 GB) using FastCDC content-defined chunking.
   * Peak RAM stays bounded (~maxChunk + 1 MB).
   */
  async ingestFile(filePath, { lease = null, repair = false } = {}) {
    const localLease = this.beginWriteLease("ingestFile");
    try {
      const st = fs.lstatSync(filePath, { bigint: true });
      if (st.isSymbolicLink() || !st.isFile() || st.nlink > 1n) {
        throw new Error("ERR_UNSAFE_LARGE_FILE 拒绝读取链接或非普通大文件");
      }
      const stamp = fileStamp(filePath);
      const initialSize = Number(st.size);
      if (initialSize > this.maxBytes) {
        throw new Error(
          `ERR_FILE_TOO_LARGE 文件大小 ${(initialSize / (1024 * 1024)).toFixed(1)} MB 超过最大限制 ${(this.maxBytes / (1024 * 1024)).toFixed(0)} MB`,
        );
      }

      const fileHash = createHash("sha256");
      const chunks = [];
      let totalBytes = 0;
      let newChunks = 0;
      let reusedChunks = 0;

      // Reusable accumulation buffer (at most maxChunk bytes)
      let accum = Buffer.allocUnsafe(this.maxChunk);
      let accumLen = 0;
      let fp = 0;

      const flushChunk = async (cutLen) => {
        const slice = Buffer.from(accum.subarray(0, cutLen));
        const meta = await this.storeChunkAsync(slice, lease ?? localLease, repair);
        if (meta.dedupHit) reusedChunks += 1;
        else newChunks += 1;
        // Only logical content belongs in the manifest digest. Legacy v1
        // manifests with the optional storedLen field remain readable.
        chunks.push({ id: meta.id, len: meta.len });
        if (cutLen < accumLen) {
          accum.copy(accum, 0, cutLen, accumLen);
          accumLen -= cutLen;
        } else {
          accumLen = 0;
        }
        fp = 0;
      };

      const { minChunk, avgChunk, maxChunk, maskS, maskL } = this;

      const stream = fs.createReadStream(filePath, { highWaterMark: 1024 * 1024 });
      for await (const data of stream) {
        totalBytes += data.length;
        if (totalBytes > this.maxBytes) {
          stream.destroy();
          throw new Error(
            `ERR_FILE_TOO_LARGE 读取期间文件超过最大限制 ${(this.maxBytes / (1024 * 1024)).toFixed(0)} MB`,
          );
        }
        fileHash.update(data);

        let offset = 0;
        while (offset < data.length) {
          const space = maxChunk - accumLen;
          const take = Math.min(space, data.length - offset);
          data.copy(accum, accumLen, offset, offset + take);
          const startPos = accumLen;
          accumLen += take;
          offset += take;

          // Scan newly appended bytes for FastCDC cutpoints (with 32-byte Gear warmup before minChunk)
          let pos = Math.max(startPos, Math.max(0, minChunk - 32));
          while (pos < accumLen) {
            const cutLimit = Math.min(accumLen, maxChunk);
            const mask = pos < avgChunk ? maskS : maskL;
            let cut = -1;
            while (pos < cutLimit) {
              fp = (((fp << 1) >>> 0) + GEAR_TABLE[accum[pos]]) >>> 0;
              pos += 1;
              if (pos >= minChunk && (fp & mask) === 0) {
                cut = pos;
                break;
              }
              if (pos === avgChunk) break;
            }
            if (cut > 0) {
              await flushChunk(cut);
              pos = Math.min(accumLen, Math.max(0, minChunk - 32));
            } else if (pos >= maxChunk) {
              await flushChunk(maxChunk);
              pos = Math.min(accumLen, Math.max(0, minChunk - 32));
            }
          }
          if (accumLen >= maxChunk) {
            await flushChunk(maxChunk);
          }
        }
      }

      if (accumLen > 0) {
        await flushChunk(accumLen);
      }

      if (totalBytes !== initialSize || fileStamp(filePath) !== stamp) {
        throw new Error("ERR_FILE_CHANGED 分块期间文件已变化：" + filePath);
      }
      const fileSha256 = fileHash.digest("hex");
      const manifest = {
        version: 1,
        fileSha256,
        size: totalBytes,
        chunks,
      };
      const serialized = JSON.stringify(manifest);
      const manifestHash = createHash("sha256").update(serialized).digest("hex");
      this.pinManifestInActiveLeases(manifestHash, lease);
      const mPath = this.manifestPath(manifestHash);
      // Compare with the exact bytes we just hashed. A present but damaged
      // manifest must be replaced at its content address for older turns too.
      const matches = async () => {
        try {
          const stat = await fs.promises.lstat(mPath);
          if (!stat.isFile()) throw new Error("ERR_MANIFEST_INVALID 清单路径不是普通文件");
          return stat.size === serialized.length && (await fs.promises.readFile(mPath, "utf8")) === serialized;
        } catch (err) {
          if (err?.code === "ENOENT") return false;
          throw err;
        }
      };
      if (!(await matches())) {
        const tmp = mPath + `.tmp-${randomUUID()}`;
        try {
          await fs.promises.writeFile(tmp, serialized, { flag: "wx", mode: 0o600 });
          try {
            await fs.promises.rename(tmp, mPath);
          } catch {
            if (!(await matches())) throw new Error("ERR_MANIFEST_WRITE 无法写入大文件清单");
          }
        } finally {
          try {
            await fs.promises.rm(tmp, { force: true });
          } catch {
            /* ignore */
          }
        }
      }

      return {
        manifestHash,
        fileSha256,
        size: totalBytes,
        chunkCount: chunks.length,
        newChunks,
        reusedChunks,
      };
    } finally {
      localLease.release();
    }
  }

  /**
   * Stream-reassemble a manifest sequentially into an already-open file descriptor,
   * verifying every chunk SHA-256 and the full-file SHA-256 on the fly.
   */
  restoreToFd(manifestHash, fd) {
    // A null descriptor performs a full read-back check without creating a file.
    const manifest = this.readManifest(manifestHash);
    const fileHash = createHash("sha256");
    let writtenBytes = 0;
    for (const c of manifest.chunks) {
      const raw = this.readChunk(c.id);
      if (raw.length !== c.len) {
        throw new Error(`ERR_CHUNK_LEN 大文件分块长度不一致 ${c.id.slice(0, 12)}`);
      }
      fileHash.update(raw);
      let pos = 0;
      while (fd !== null && pos < raw.length) {
        pos += fs.writeSync(fd, raw, pos, raw.length - pos);
      }
      writtenBytes += raw.length;
    }
    const actualSha = fileHash.digest("hex");
    if (writtenBytes !== manifest.size || actualSha !== manifest.fileSha256) {
      throw new Error("ERR_LARGE_RESTORE_CORRUPT 大文件还原校验不一致");
    }
    return { size: writtenBytes, fileSha256: actualSha, chunks: manifest.chunks.length };
  }

  /**
   * Atomically restore a large file manifest to a brand-new path (`flag: "wx"`).
   */
  restoreExclusive(manifestHash, destPath) {
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    const fd = fs.openSync(destPath, "wx");
    let closed = false;
    const closeOnce = () => {
      if (closed) return;
      closed = true;
      fs.closeSync(fd);
    };
    try {
      const res = this.restoreToFd(manifestHash, fd);
      closeOnce();
      return res;
    } catch (err) {
      try {
        closeOnce();
      } catch {
        /* ignore */
      }
      try {
        fs.unlinkSync(destPath);
      } catch {
        /* ignore */
      }
      throw err;
    }
  }

  /**
   * Non-blocking libuv-threadpool chunk reassembly with bounded sliding-window prefetch.
   * Keeps main-thread event-loop latency in the single-digit/low-tens of milliseconds even on 1 GiB files.
   */
  async restoreToHandleAsync(manifestHash, fh, { concurrency = 4, progress = null } = {}) {
    const manifest = await this.readManifestAsync(manifestHash);
    const chunks = manifest.chunks;
    const fileHash = createHash("sha256");
    let writtenBytes = 0;
    const windowSize = Math.max(1, Math.min(concurrency, chunks.length || 1));
    const queue = [];
    let nextIdx = 0;
    const enqueueNext = () => {
      if (nextIdx >= chunks.length) return;
      const c = chunks[nextIdx];
      nextIdx += 1;
      const p = this.readChunkAsync(c.id);
      p.catch(() => {});
      queue.push({ c, p });
    };
    while (queue.length < windowSize && nextIdx < chunks.length) {
      enqueueNext();
    }
    while (queue.length > 0) {
      const { c, p } = queue.shift();
      enqueueNext();
      const raw = await p;
      if (raw.length !== c.len) {
        throw new Error(`ERR_CHUNK_LEN 大文件分块长度不一致 ${c.id.slice(0, 12)}`);
      }
      if (fh !== null) {
        let pos = 0;
        while (pos < raw.length) {
          const { bytesWritten } = await fh.write(raw, pos, raw.length - pos);
          if (!bytesWritten) throw new Error("ERR_WRITE_STALLED 大文件写入未完成");
          fileHash.update(raw.subarray(pos, pos + bytesWritten));
          pos += bytesWritten;
          if (progress) {
            progress.size = writtenBytes + pos;
            progress.hash = fileHash;
          }
        }
      } else fileHash.update(raw);
      writtenBytes += raw.length;
    }
    const actualSha = (progress ? fileHash.copy() : fileHash).digest("hex");
    if (writtenBytes !== manifest.size || actualSha !== manifest.fileSha256) {
      throw new Error("ERR_LARGE_RESTORE_CORRUPT 大文件还原校验不一致");
    }
    return { size: writtenBytes, fileSha256: actualSha, chunks: chunks.length };
  }

  /**
   * Non-blocking atomic restore of a large file manifest to a brand-new path (`flag: "wx"`).
   */
  async restoreExclusiveAsync(manifestHash, destPath) {
    await fs.promises.mkdir(path.dirname(destPath), { recursive: true });
    const fh = await fs.promises.open(destPath, "wx");
    const progress = { size: 0, hash: createHash("sha256") };
    let opened;
    try {
      try {
        opened = await fh.stat({ bigint: true });
        const res = await this.restoreToHandleAsync(manifestHash, fh, { progress });
        await fh.datasync();
        return { ...res, createdId: [opened.dev, opened.ino].join(":") };
      } finally {
        await fh.close();
      }
    } catch (err) {
      // Only discard a partial file if it still contains exactly our prefix.
      try {
        const stat = fs.lstatSync(destPath, { bigint: true });
        if (opened && stat.dev === opened.dev && stat.ino === opened.ino &&
            stat.size === BigInt(progress.size)) {
          const stamp = fileStamp(destPath);
          const actual = await hashFileStream(destPath, this.maxBytes);
          if (actual.sha256 === progress.hash.digest("hex") && fileStamp(destPath) === stamp)
            fs.unlinkSync(destPath);
        }
      } catch { /* Preserve uncertain or externally edited files. */ }
      throw err;
    }
  }

  /**
   * Mark-and-sweep GC: remove unreferenced manifests and orphan chunks safely.
   */
  gc(referencedManifestHashes, { guard } = {}) {
    if (!guard || guard !== this.#maintenance) {
      return this.withMaintenance(token => {
        const refs = new Set(referencedManifestHashes || []);
        for (const hash of this.referenceProvider?.() ?? []) refs.add(hash);
        return this.gc(refs, { guard: token });
      }) ?? {
        skipped: true,
        reason: "write-in-progress",
        removedManifests: 0,
        removedChunks: 0,
        bytesFreed: 0,
      };
    }
    const keepManifests = new Set(referencedManifestHashes || []);
    const keepChunks = new Set();
    for (const lease of this.activeLeases) {
      for (const m of lease.manifests) keepManifests.add(m);
      for (const c of lease.chunks) keepChunks.add(c);
    }
    // Mark every referenced manifest before sweeping anything. An unreadable
    // or missing manifest leaves the set of reachable chunks unknown.
    for (const hash of keepManifests) {
      try {
        for (const c of this.readManifest(hash).chunks) keepChunks.add(c.id);
      } catch {
        return { skipped: true, reason: "unreadable-manifest", removedManifests: 0, removedChunks: 0, bytesFreed: 0 };
      }
    }
    let removedManifests = 0;
    let removedChunks = 0;
    let bytesFreed = 0;

    if (fs.existsSync(this.manifestsDir)) {
      for (const file of fs.readdirSync(this.manifestsDir)) {
        if (!file.endsWith(".json")) continue;
        const hash = file.slice(0, -5);
        const full = path.join(this.manifestsDir, file);
        if (!keepManifests.has(hash)) {
          try {
            bytesFreed += fs.lstatSync(full).size;
            fs.unlinkSync(full);
            removedManifests += 1;
          } catch {
            /* ignore */
          }
        }
      }
    }

    const removedChunkIds = [];
    if (fs.existsSync(this.chunksDir)) {
      for (const fan of fs.readdirSync(this.chunksDir)) {
        if (!/^[0-9a-f]{2}$/.test(fan)) continue;
        const fanDir = path.join(this.chunksDir, fan);
        for (const file of fs.readdirSync(fanDir)) {
          if (!file.endsWith(".bin")) continue;
          const id = file.slice(0, -4);
          if (keepChunks.has(id)) continue;
          const full = path.join(fanDir, file);
          try {
            bytesFreed += fs.lstatSync(full).size;
            fs.unlinkSync(full);
            removedChunks += 1;
            removedChunkIds.push(id);
          } catch {
            /* ignore */
          }
        }
      }
    }

    if (removedChunkIds.length > 0 && fs.existsSync(this.coldIndexPath)) {
      const coldMap = this.#readColdIndex();
      let pruned = false;
      for (const id of removedChunkIds) {
        if (coldMap.delete(id)) pruned = true;
      }
      if (pruned) this.#writeColdIndex(coldMap);
    }

    return { removedManifests, removedChunks, bytesFreed };
  }

  /**
   * Cold-tier recompression: upgrade compressible chunks to zstd level 6,
   * replacing on disk ONLY when the resulting file is strictly smaller,
   * and recording tested `(level, storedSize)` so already-cold chunks skip in O(1).
   */
  recompressColdChunks(referencedManifestHashes, targetLevel = 6, guard = null) {
    if (!guard || guard !== this.#maintenance) {
      return this.withMaintenance(token =>
        this.recompressColdChunks(referencedManifestHashes, targetLevel, token),
      ) ?? { skipped: true, recompressedChunks: 0, skippedColdChunks: 0, bytesSaved: 0 };
    }
    if (!HAS_ZSTD) return { recompressedChunks: 0, skippedColdChunks: 0, bytesSaved: 0 };
    const chunkIds = new Set();
    for (const hash of referencedManifestHashes || []) {
      try {
        const m = this.readManifest(hash);
        for (const c of m.chunks) chunkIds.add(c.id);
      } catch {
        /* ignore */
      }
    }
    const coldMap = this.#readColdIndex();
    let coldDirty = false;
    let recompressedChunks = 0;
    let skippedColdChunks = 0;
    let bytesSaved = 0;
    for (const id of chunkIds) {
      try {
        const p = this.chunkPath(id);
        const st = fs.lstatSync(p, { throwIfNoEntry: false });
        if (!st || !st.isFile() || st.isSymbolicLink()) continue;
        const cachedCold = coldMap.get(id);
        if (cachedCold && cachedCold.level >= targetLevel && cachedCold.size === st.size) {
          skippedColdChunks += 1;
          continue;
        }
        const storedBuf = fs.readFileSync(p);
        if (storedBuf.length < 5 || !storedBuf.subarray(0, 4).equals(CHUNK_MAGIC)) continue;
        const codec = storedBuf[4];
        if (codec === CODEC_RAW) {
          coldMap.set(id, { level: targetLevel, size: storedBuf.length });
          coldDirty = true;
          continue;
        }
        const raw = decodeChunk(storedBuf);
        if (createHash("sha256").update(raw).digest("hex") !== id) continue;
        const tighter = zlib.zstdCompressSync(raw, {
          params: { [zlib.constants.ZSTD_c_compressionLevel]: targetLevel },
        });
        if (5 + tighter.length + 32 >= storedBuf.length) {
          coldMap.set(id, { level: targetLevel, size: storedBuf.length });
          coldDirty = true;
          continue;
        }
        const header = Buffer.allocUnsafe(5);
        CHUNK_MAGIC.copy(header, 0);
        header[4] = CODEC_ZSTD;
        const nextBuf = Buffer.concat([header, tighter]);
        const tmp = path.join(path.dirname(p), `.ft-recomp-${randomUUID()}`);
        try {
          fs.writeFileSync(tmp, nextBuf, { flag: "wx", mode: 0o600 });
          fs.renameSync(tmp, p);
          recompressedChunks += 1;
          bytesSaved += storedBuf.length - nextBuf.length;
          coldMap.set(id, { level: targetLevel, size: nextBuf.length });
          coldDirty = true;
        } finally {
          try {
            fs.rmSync(tmp, { force: true });
          } catch {
            /* ignore */
          }
        }
      } catch {
        /* non-fatal */
      }
    }
    if (coldDirty) this.#writeColdIndex(coldMap);
    return { recompressedChunks, skippedColdChunks, bytesSaved };
  }

  /**
   * Async libuv-threadpool cold-tier recompression so HTTP `/compact` never blocks DSH's main event loop.
   */
  async recompressColdChunksAsync(referencedManifestHashes, targetLevel = 6, guard = null) {
    if (!guard || guard !== this.#maintenance) {
      return (await this.withMaintenanceAsync(token =>
        this.recompressColdChunksAsync(referencedManifestHashes, targetLevel, token),
      )) ?? { skipped: true, recompressedChunks: 0, skippedColdChunks: 0, bytesSaved: 0 };
    }
    if (!HAS_ZSTD || !zstdCompressAsync) {
      return { recompressedChunks: 0, skippedColdChunks: 0, bytesSaved: 0 };
    }
    const chunkIds = new Set();
    for (const hash of referencedManifestHashes || []) {
      try {
        const m = await this.readManifestAsync(hash);
        for (const c of m.chunks) chunkIds.add(c.id);
      } catch {
        /* ignore */
      }
    }
    const coldMap = this.#readColdIndex();
    let coldDirty = false;
    let recompressedChunks = 0;
    let skippedColdChunks = 0;
    let bytesSaved = 0;
    for (const id of chunkIds) {
      try {
        const p = this.chunkPath(id);
        const st = fs.lstatSync(p, { throwIfNoEntry: false });
        if (!st || !st.isFile() || st.isSymbolicLink()) continue;
        const cachedCold = coldMap.get(id);
        if (cachedCold && cachedCold.level >= targetLevel && cachedCold.size === st.size) {
          skippedColdChunks += 1;
          continue;
        }
        const storedBuf = await fs.promises.readFile(p);
        if (storedBuf.length < 5 || !storedBuf.subarray(0, 4).equals(CHUNK_MAGIC)) continue;
        const codec = storedBuf[4];
        if (codec === CODEC_RAW) {
          coldMap.set(id, { level: targetLevel, size: storedBuf.length });
          coldDirty = true;
          continue;
        }
        const raw = await decodeChunkAsync(storedBuf);
        if (createHash("sha256").update(raw).digest("hex") !== id) continue;
        const tighter = await zstdCompressAsync(raw, {
          params: { [zlib.constants.ZSTD_c_compressionLevel]: targetLevel },
        });
        if (5 + tighter.length + 32 >= storedBuf.length) {
          coldMap.set(id, { level: targetLevel, size: storedBuf.length });
          coldDirty = true;
          continue;
        }
        const header = Buffer.allocUnsafe(5);
        CHUNK_MAGIC.copy(header, 0);
        header[4] = CODEC_ZSTD;
        const nextBuf = Buffer.concat([header, tighter]);
        const tmp = path.join(path.dirname(p), `.ft-recomp-${randomUUID()}`);
        try {
          await fs.promises.writeFile(tmp, nextBuf, { flag: "wx", mode: 0o600 });
          await fs.promises.rename(tmp, p);
          recompressedChunks += 1;
          bytesSaved += storedBuf.length - nextBuf.length;
          coldMap.set(id, { level: targetLevel, size: nextBuf.length });
          coldDirty = true;
        } finally {
          try {
            await fs.promises.rm(tmp, { force: true });
          } catch {
            /* ignore */
          }
        }
      } catch {
        /* non-fatal */
      }
    }
    if (coldDirty) this.#writeColdIndex(coldMap);
    return { recompressedChunks, skippedColdChunks, bytesSaved };
  }

  stats() {
    let chunkCount = 0;
    let physicalBytes = 0;
    let manifestCount = 0;
    let logicalBytes = 0;

    if (fs.existsSync(this.chunksDir)) {
      for (const fan of fs.readdirSync(this.chunksDir)) {
        if (!/^[0-9a-f]{2}$/.test(fan)) continue;
        const fanDir = path.join(this.chunksDir, fan);
        try {
          for (const file of fs.readdirSync(fanDir)) {
            if (!file.endsWith(".bin")) continue;
            chunkCount += 1;
            physicalBytes += fs.lstatSync(path.join(fanDir, file)).size;
          }
        } catch {
          /* ignore */
        }
      }
    }

    if (fs.existsSync(this.manifestsDir)) {
      try {
        for (const file of fs.readdirSync(this.manifestsDir)) {
          if (!file.endsWith(".json")) continue;
          const full = path.join(this.manifestsDir, file);
          manifestCount += 1;
          physicalBytes += fs.lstatSync(full).size;
          try {
            const m = JSON.parse(fs.readFileSync(full, "utf8"));
            if (Number.isFinite(m?.size)) logicalBytes += m.size;
          } catch {
            /* ignore */
          }
        }
      } catch {
        /* ignore */
      }
    }

    const savedBytes = Math.max(0, logicalBytes - physicalBytes);
    const dedupPercent =
      logicalBytes > 0
        ? Math.round((savedBytes / logicalBytes) * 10000) / 100
        : 0;

    return {
      chunkCount,
      manifestCount,
      physicalBytes,
      logicalBytes,
      savedBytes,
      dedupPercent,
      minFileSizeBytes: this.minBytes,
      maxFileSizeBytes: this.maxBytes,
      zstdEnabled: HAS_ZSTD,
    };
  }
}
