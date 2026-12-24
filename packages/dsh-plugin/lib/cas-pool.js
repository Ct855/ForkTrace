import { createHash, randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

function repoTag(repoDir) {
  return createHash("sha256").update(path.resolve(repoDir)).digest("hex").slice(0, 24);
}

const cowProbeCache = new Map();

function gitEnv(gitDir) {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)),
  );
  Object.assign(env, {
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_DIR: gitDir,
  });
  return env;
}

function runGit(gitDir, args) {
  const r = spawnSync("git", ["-c", "gc.auto=0", "-c", "core.longpaths=true", ...args], {
    windowsHide: true,
    input: "",
    env: gitEnv(gitDir),
    maxBuffer: 32 * 1024 * 1024,
  });
  if (r.error) throw r.error;
  if (r.status !== 0) {
    throw new Error(`git ${args[0]} failed: ${r.stderr.toString().slice(0, 300)}`);
  }
  return r.stdout;
}

function runGitAsync(gitDir, args, input = null) {
  return new Promise((resolve, reject) => {
    const hasInput = input !== null && input !== undefined;
    const child = spawn("git", ["-c", "gc.auto=0", "-c", "core.longpaths=true", ...args], {
      windowsHide: true,
      stdio: [hasInput ? "pipe" : "ignore", "pipe", "pipe"],
      env: gitEnv(gitDir),
    });
    const out = [];
    const err = [];
    child.stdout.on("data", (d) => out.push(d));
    child.stderr.on("data", (d) => err.push(d));
    child.on("error", reject);
    if (hasInput) {
      child.stdin.on("error", () => {});
      child.stdin.end(input);
    }
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`git ${args[0]} failed: ${Buffer.concat(err).toString("utf8").slice(0, 300)}`));
        return;
      }
      resolve(Buffer.concat(out));
    });
  });
}

export function measureDirBytes(dir) {
  if (!dir || !fs.existsSync(dir)) return 0;
  let total = 0;
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (e.isSymbolicLink()) continue;
      const full = path.join(cur, e.name);
      if (e.isDirectory()) {
        stack.push(full);
      } else if (e.isFile()) {
        try {
          total += fs.lstatSync(full).size;
        } catch {
          /* ignore */
        }
      }
    }
  }
  return total;
}

/**
 * Probe once per volume whether OS-level Copy-on-Write (COPYFILE_FICLONE_FORCE)
 * is supported (APFS, Btrfs, XFS, Windows ReFS/Dev Drive).
 */
export function probeVolumeCow(dir) {
  if (!dir) return false;
  const rootKey = path.parse(path.resolve(dir)).root.toLowerCase();
  if (cowProbeCache.has(rootKey)) return cowProbeCache.get(rootKey);
  const flag = fs.constants?.COPYFILE_FICLONE_FORCE;
  if (!flag) {
    cowProbeCache.set(rootKey, false);
    return false;
  }
  let supported = false;
  const parent = fs.existsSync(dir) ? dir : path.dirname(dir);
  if (!fs.existsSync(parent)) return false;
  const probeA = path.join(parent, `.ft-cow-a-${process.pid}-${Date.now()}`);
  const probeB = path.join(parent, `.ft-cow-b-${process.pid}-${Date.now()}`);
  try {
    fs.writeFileSync(probeA, "cow-probe");
    fs.copyFileSync(probeA, probeB, flag);
    supported = true;
  } catch {
    supported = false;
  } finally {
    try { fs.rmSync(probeA, { force: true }); } catch { /* ignore */ }
    try { fs.rmSync(probeB, { force: true }); } catch { /* ignore */ }
  }
  cowProbeCache.set(rootKey, supported);
  return supported;
}

/**
 * Shared Content-Addressed Store (`dsh-cas.git`) backed by Git packfile sliding-window
 * delta compression. Every DSH snapshot repo links to `cas.objectsDir` via Git
 * `objects/info/alternates`, eliminating cross-branch blob duplication.
 */
export class SharedCasPool {
  constructor(home) {
    this.home = path.resolve(home);
    this.gitDir = path.join(this.home, "dsh-cas.git");
    this.objectsDir = path.join(this.gitDir, "objects");
    this.ensureInit();
  }

  ensureInit() {
    if (!fs.existsSync(this.gitDir)) {
      fs.mkdirSync(this.home, { recursive: true, mode: 0o700 });
      runGit(this.gitDir, ["init", "-q", "--bare", "--object-format=sha1", this.gitDir]);
    }
  }

  /**
   * Link a shadow.git repo to the shared CAS object pool via objects/info/alternates.
   */
  linkRepo(shadowGitDir) {
    this.ensureInit();
    if (!shadowGitDir || !fs.existsSync(shadowGitDir)) return;
    const infoDir = path.join(shadowGitDir, "objects", "info");
    fs.mkdirSync(infoDir, { recursive: true });
    const altFile = path.join(infoDir, "alternates");
    const target = fs.realpathSync(this.objectsDir);
    const existing = fs.existsSync(altFile)
      ? fs
          .readFileSync(altFile, "utf8")
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean)
      : [];
    if (!existing.includes(target)) {
      existing.push(target);
      fs.writeFileSync(altFile, existing.join("\n") + "\n", "utf8");
    }
  }

  removeWritable(targetPath) {
    try {
      const st = fs.lstatSync(targetPath, { throwIfNoEntry: false });
      if (!st) return;
      if (st.isDirectory() && !st.isSymbolicLink()) {
        for (const entry of fs.readdirSync(targetPath)) {
          this.removeWritable(path.join(targetPath, entry));
        }
      } else if (!st.isSymbolicLink()) {
        try {
          fs.chmodSync(targetPath, 0o600);
        } catch {
          /* ignore */
        }
      }
      fs.rmSync(targetPath, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }

  cleanupStalePackBackups() {
    try {
      for (const entry of fs.readdirSync(this.home, { withFileTypes: true })) {
        if (!entry.name.startsWith(".ft-pack-bak-") || entry.isSymbolicLink()) continue;
        this.removeWritable(path.join(this.home, entry.name));
      }
    } catch {
      /* ignore */
    }
  }

  /**
   * Find all shadow.git repos under `<home>/s/` and legacy `<home>/{dsh-snapshots,workspaces,w}/`.
   */
  listSnapshotRepos() {
    const repos = [];
    const walk = (dir, depth) => {
      if (depth > 4) return;
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (!e.isDirectory() || e.isSymbolicLink()) continue;
        const full = path.join(dir, e.name);
        if (e.name === "shadow.git") {
          repos.push(full);
        } else {
          walk(full, depth + 1);
        }
      }
    };
    for (const sub of ["s", "dsh-snapshots", "workspaces", "w"]) {
      const root = path.join(this.home, sub);
      if (fs.existsSync(root)) walk(root, 0);
    }
    return repos;
  }

  countLooseObjects(gitDir) {
    const objDir = path.join(gitDir, "objects");
    if (!fs.existsSync(objDir)) return 0;
    let count = 0;
    try {
      for (const fan of fs.readdirSync(objDir)) {
        if (!/^[0-9a-f]{2}$/.test(fan)) continue;
        count += fs.readdirSync(path.join(objDir, fan)).length;
      }
    } catch {
      /* ignore */
    }
    return count;
  }

  countPackFiles(gitDir) {
    const packDir = path.join(gitDir, "objects", "pack");
    if (!fs.existsSync(packDir)) return 0;
    try {
      return fs.readdirSync(packDir).filter((f) => f.endsWith(".pack")).length;
    } catch {
      return 0;
    }
  }

  /**
   * Synchronously verify that a commit SHA, its root tree, and every referenced blob
   * exist and are readable in shadowGitDir / shared CAS pool.
   */
  verifyCommitTree(sha, shadowGitDir = null, { readOnly = false } = {}) {
    if (!readOnly) this.ensureInit();
    if (!sha || !/^[0-9a-f]{40}$/i.test(sha)) {
      return { ok: false, error: "无效的快照 SHA" };
    }
    const targetGit = shadowGitDir && fs.existsSync(shadowGitDir) ? shadowGitDir : this.gitDir;
    if (!readOnly && targetGit !== this.gitDir) {
      try {
        this.linkRepo(targetGit);
      } catch {
        /* ignore */
      }
    }
    try {
      const treeOut = runGit(targetGit, ["ls-tree", "-r", "-z", sha]);
      const entries = treeOut.toString("utf8").split("\0").filter(Boolean);
      const oids = [];
      const blobs = [];
      for (const entry of entries) {
        const tabIdx = entry.indexOf("\t");
        if (tabIdx < 0) continue;
        const parts = entry.slice(0, tabIdx).trim().split(/\s+/);
        const oid = parts[2];
        if (oid && /^[0-9a-f]{40}$/i.test(oid)) {
          oids.push(oid);
          blobs.push([entry.slice(tabIdx + 1), oid]);
        }
      }
      if (oids.length > 0) {
        const check = spawnSync("git", ["-c", "gc.auto=0", "-c", "core.longpaths=true", "cat-file", "--batch-check"], {
          windowsHide: true,
          input: oids.join("\n") + "\n",
          env: gitEnv(targetGit),
          maxBuffer: 32 * 1024 * 1024,
        });
        if (check.error || check.status !== 0) {
          return { ok: false, error: "无法校验 Git 对象完整性" };
        }
        const lines = check.stdout.toString("utf8").split(/\r?\n/).filter(Boolean);
        if (lines.length !== oids.length || lines.some((l) => l.endsWith(" missing"))) {
          return { ok: false, error: "快照中存在缺失的 Git 对象" };
        }
      }
      return { ok: true, blobCount: oids.length, blobs };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  }

  /**
   * Non-blocking async equivalent of `verifyCommitTree` so health checks and branch freezes
   * do not block DeepSeek Harness's main Node.js event loop.
   */
  async verifyCommitTreeAsync(sha, shadowGitDir = null, { readOnly = false } = {}) {
    if (!readOnly) this.ensureInit();
    if (!sha || !/^[0-9a-f]{40}$/i.test(sha)) {
      return { ok: false, error: "无效的快照 SHA" };
    }
    const targetGit = shadowGitDir && fs.existsSync(shadowGitDir) ? shadowGitDir : this.gitDir;
    if (!readOnly && targetGit !== this.gitDir) {
      try {
        this.linkRepo(targetGit);
      } catch {
        /* ignore */
      }
    }
    try {
      const treeOut = await runGitAsync(targetGit, ["ls-tree", "-r", "-z", sha]);
      const entries = treeOut.toString("utf8").split("\0").filter(Boolean);
      const oids = [];
      const blobs = [];
      for (const entry of entries) {
        const tabIdx = entry.indexOf("\t");
        if (tabIdx < 0) continue;
        const parts = entry.slice(0, tabIdx).trim().split(/\s+/);
        const oid = parts[2];
        if (oid && /^[0-9a-f]{40}$/i.test(oid)) {
          oids.push(oid);
          blobs.push([entry.slice(tabIdx + 1), oid]);
        }
      }
      if (oids.length > 0) {
        let checkOut;
        try {
          checkOut = await runGitAsync(targetGit, ["cat-file", "--batch-check"], oids.join("\n") + "\n");
        } catch {
          return { ok: false, error: "无法校验 Git 对象完整性" };
        }
        const lines = checkOut.toString("utf8").split(/\r?\n/).filter(Boolean);
        if (lines.length !== oids.length || lines.some((l) => l.endsWith(" missing"))) {
          return { ok: false, error: "快照中存在缺失的 Git 对象" };
        }
      }
      return { ok: true, blobCount: oids.length, blobs };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  }

  /**
   * Read all files `{ path, oid, bytes }` from a commit SHA inside shadowGitDir / shared CAS,
   * independent of whether the original working directory still exists on disk.
   */
  readCommitFiles(sha, shadowGitDir = null) {
    const check = this.verifyCommitTree(sha, shadowGitDir);
    if (!check.ok) {
      throw new Error("ERR_SNAPSHOT_CORRUPT " + check.error);
    }
    const targetGit = shadowGitDir && fs.existsSync(shadowGitDir) ? shadowGitDir : this.gitDir;
    const treeOut = runGit(targetGit, ["ls-tree", "-r", "-z", sha]);
    const entries = treeOut.toString("utf8").split("\0").filter(Boolean);
    const files = [];
    for (const entry of entries) {
      const tabIdx = entry.indexOf("\t");
      if (tabIdx < 0) continue;
      const relPath = entry.slice(tabIdx + 1);
      const oid = entry.slice(0, tabIdx).trim().split(/\s+/)[2];
      if (!oid || !relPath) continue;
      const bytes = runGit(targetGit, ["cat-file", "blob", oid]);
      files.push({ path: relPath, oid, bytes });
    }
    return files;
  }

  /**
   * Return the most recently created ForkTrace node commit SHA in a shadow.git repo, or null.
   */
  latestNodeSha(shadowGitDir) {
    if (!shadowGitDir || !fs.existsSync(shadowGitDir)) return null;
    try {
      const out = runGit(shadowGitDir, [
        "for-each-ref",
        "--sort=-creatordate",
        "--format=%(objectname)",
        "--count=1",
        "refs/forktrace/nodes",
      ])
        .toString("utf8")
        .trim();
      return /^[0-9a-f]{40}$/i.test(out) ? out : null;
    } catch {
      return null;
    }
  }

  /**
   * Fast targeted compaction for a single shadow.git repo (used during branch freeze):
   * promotes its refs into shared CAS, delta-repacks CAS, and shrinks the repo with --local.
   */
  compactRepo(repoDir) {
    this.ensureInit();
    if (!repoDir || !fs.existsSync(repoDir)) return;
    this.linkRepo(repoDir);
    const tag = repoTag(repoDir);
    try {
      runGit(this.gitDir, [
        "fetch",
        "--no-tags", "--no-write-fetch-head",
        "--quiet",
        repoDir,
        `+refs/forktrace/*:refs/cas/${tag}/*`,
      ]);
      runGit(this.gitDir, ["repack", "-a", "-d", "-q", "--window=20", "--depth=10"]);
      runGit(repoDir, ["repack", "-a", "-d", "-l", "-q"]);
    } catch {
      /* ignore empty repo */
    }
  }

  async compactRepoAsync(repoDir) {
    this.ensureInit();
    if (!repoDir || !fs.existsSync(repoDir)) return;
    this.linkRepo(repoDir);
    const tag = repoTag(repoDir);
    try {
      await runGitAsync(this.gitDir, [
        "fetch",
        "--no-tags", "--no-write-fetch-head",
        "--quiet",
        repoDir,
        `+refs/forktrace/*:refs/cas/${tag}/*`,
      ]);
      await runGitAsync(this.gitDir, ["repack", "-a", "-d", "-q", "--window=20", "--depth=10"]);
      await runGitAsync(repoDir, ["repack", "-a", "-d", "-l", "-q"]);
    } catch {
      /* ignore empty repo */
    }
  }

  /**
   * Promote objects from all snapshot shadow.git repos into the single shared CAS pool,
   * run sliding-window delta compression (`repack -a -d --window=50 --depth=10`),
   * roll back pack rewrite if it increased size without eliminating loose objects,
   * and report honest signed byte deltas (never masking negative gains as 0).
   */
  compactAll() {
    this.ensureInit();
    this.cleanupStalePackBackups();
    const repos = this.listSnapshotRepos();
    const beforeBytes =
      measureDirBytes(this.gitDir) +
      repos.reduce((sum, r) => sum + measureDirBytes(r), 0);

    let looseBefore = this.countLooseObjects(this.gitDir);
    let multiPackSubRepo = false;
    for (const r of repos) {
      looseBefore += this.countLooseObjects(r);
      if (this.countPackFiles(r) > 1) multiPackSubRepo = true;
    }
    const casPacksBefore = this.countPackFiles(this.gitDir);

    let refsAllSynced = true;
    if (looseBefore === 0 && casPacksBefore <= 1 && !multiPackSubRepo) {
      for (const r of repos) {
        try {
          const tag = repoTag(r);
          const subRefs = runGit(r, [
            "for-each-ref",
            "--format=%(refname:lstrip=2)=%(objectname)",
            "refs/forktrace",
          ])
            .toString("utf8")
            .trim();
          const casRefs = runGit(this.gitDir, [
            "for-each-ref",
            "--format=%(refname:lstrip=3)=%(objectname)",
            `refs/cas/${tag}`,
          ])
            .toString("utf8")
            .trim();
          if (subRefs !== casRefs) {
            refsAllSynced = false;
            break;
          }
        } catch {
          /* ignore uninitialized repo */
        }
      }
    } else {
      refsAllSynced = false;
    }

    // Smart no-op: already fully synced & packed into <=1 shared CAS pack with zero loose objects
    if (looseBefore === 0 && casPacksBefore <= 1 && !multiPackSubRepo && refsAllSynced) {
      return {
        ok: true,
        skipped: true,
        reason: "already-compact",
        rolledBackRepack: false,
        reposCompacted: repos.length,
        beforeBytes,
        afterBytes: beforeBytes,
        deltaBytes: 0,
        netSavedBytes: 0,
        grewBytes: 0,
        savedBytes: 0,
        savedPercent: 0,
        netPercent: 0,
      };
    }

    let reposCompacted = 0;
    for (let i = 0; i < repos.length; i += 1) {
      const repoDir = repos[i];
      try {
        this.linkRepo(repoDir);
        const refPrefix = "refs/cas/" + repoTag(repoDir);
        // Fetch all ForkTrace node refs into shared CAS so delta packing sees every version across branches
        runGit(this.gitDir, [
          "fetch",
          "--no-tags", "--no-write-fetch-head",
          "--quiet",
          repoDir,
          `+refs/forktrace/*:${refPrefix}/*`,
        ]);
        reposCompacted += 1;
      } catch {
        /* empty or uninitialized repo */
      }
    }

    // 1. Repack shared CAS pool FIRST so all promoted objects are indexed in `dsh-cas.git/objects/pack/*.idx`.
    // If CAS had 0 loose objects before repack, back up its pack dir and keep the smaller result if `repack -f` grew.
    const casLooseNow = this.countLooseObjects(this.gitDir);
    const packDir = path.join(this.gitDir, "objects", "pack");
    const canRollbackCasPack = casLooseNow === 0 && fs.existsSync(packDir);
    const backupPackDir = canRollbackCasPack
      ? path.join(this.home, `.ft-pack-bak-${randomUUID()}`)
      : null;
    let rolledBackRepack = false;

    try {
      if (backupPackDir) {
        fs.mkdirSync(backupPackDir, { recursive: true, mode: 0o700 });
        for (const f of fs.readdirSync(packDir)) {
          fs.copyFileSync(path.join(packDir, f), path.join(backupPackDir, f));
        }
      }
      const casBeforeRepack = measureDirBytes(this.gitDir);
      try {
        runGit(this.gitDir, [
          "repack",
          "-a",
          "-d",
          "-q",
          "-f",
          "--window=50",
          "--depth=10",
        ]);
      } catch {
        /* empty pool */
      }
      const casAfterRepack = measureDirBytes(this.gitDir);
      if (backupPackDir && casAfterRepack > casBeforeRepack) {
        for (const f of fs.readdirSync(packDir)) {
          const fp = path.join(packDir, f);
          try {
            fs.chmodSync(fp, 0o600);
          } catch {
            /* ignore */
          }
          fs.rmSync(fp, { force: true });
        }
        for (const f of fs.readdirSync(backupPackDir)) {
          fs.copyFileSync(path.join(backupPackDir, f), path.join(packDir, f));
        }
        rolledBackRepack = true;
      }
    } finally {
      if (backupPackDir) {
        this.removeWritable(backupPackDir);
      }
    }

    // 2. Now shrink each workspace shadow.git using `--local` + `prune-packed` so objects
    // indexed in `dsh-cas.git/objects/pack/*.idx` are dropped from every branch repo!
    for (const repoDir of repos) {
      if (this.countLooseObjects(repoDir) === 0 && this.countPackFiles(repoDir) === 0) {
        continue;
      }
      try {
        this.linkRepo(repoDir);
        runGit(repoDir, ["repack", "-a", "-d", "-l", "-q"]);
        runGit(repoDir, ["prune-packed", "-q"]);
      } catch {
        /* ignore */
      }
    }

    const afterBytes =
      measureDirBytes(this.gitDir) +
      repos.reduce((sum, r) => sum + measureDirBytes(r), 0);
    const deltaBytes = afterBytes - beforeBytes;
    const netSavedBytes = beforeBytes - afterBytes;
    const grewBytes = Math.max(0, deltaBytes);
    const savedBytes = Math.max(0, netSavedBytes);
    const savedPercent =
      beforeBytes > 0 ? Math.round((savedBytes / beforeBytes) * 10000) / 100 : 0;
    const netPercent =
      beforeBytes > 0 ? Math.round((netSavedBytes / beforeBytes) * 10000) / 100 : 0;

    return {
      ok: true,
      skipped: false,
      rolledBackRepack,
      reposCompacted,
      beforeBytes,
      afterBytes,
      deltaBytes,
      netSavedBytes,
      grewBytes,
      savedBytes,
      savedPercent,
      netPercent,
    };
  }

  /**
   * Non-blocking async equivalent of `compactAll()` using `runGitAsync` so HTTP `/compact`
   * does not stall DeepSeek Harness's main event loop during Git fetch / repack.
   */
  async compactAllAsync() {
    this.ensureInit();
    this.cleanupStalePackBackups();
    const repos = this.listSnapshotRepos();
    const beforeBytes =
      measureDirBytes(this.gitDir) +
      repos.reduce((sum, r) => sum + measureDirBytes(r), 0);

    let looseBefore = this.countLooseObjects(this.gitDir);
    let multiPackSubRepo = false;
    for (const r of repos) {
      looseBefore += this.countLooseObjects(r);
      if (this.countPackFiles(r) > 1) multiPackSubRepo = true;
    }
    const casPacksBefore = this.countPackFiles(this.gitDir);

    let refsAllSynced = true;
    if (looseBefore === 0 && casPacksBefore <= 1 && !multiPackSubRepo) {
      for (const r of repos) {
        try {
          const tag = repoTag(r);
          const subRefs = (
            await runGitAsync(r, [
              "for-each-ref",
              "--format=%(refname:lstrip=2)=%(objectname)",
              "refs/forktrace",
            ])
          )
            .toString("utf8")
            .trim();
          const casRefs = (
            await runGitAsync(this.gitDir, [
              "for-each-ref",
              "--format=%(refname:lstrip=3)=%(objectname)",
              `refs/cas/${tag}`,
            ])
          )
            .toString("utf8")
            .trim();
          if (subRefs !== casRefs) {
            refsAllSynced = false;
            break;
          }
        } catch {
          /* ignore uninitialized repo */
        }
      }
    } else {
      refsAllSynced = false;
    }

    if (looseBefore === 0 && casPacksBefore <= 1 && !multiPackSubRepo && refsAllSynced) {
      return {
        ok: true,
        skipped: true,
        reason: "already-compact",
        rolledBackRepack: false,
        reposCompacted: repos.length,
        beforeBytes,
        afterBytes: beforeBytes,
        deltaBytes: 0,
        netSavedBytes: 0,
        grewBytes: 0,
        savedBytes: 0,
        savedPercent: 0,
        netPercent: 0,
      };
    }

    let reposCompacted = 0;
    for (const repoDir of repos) {
      try {
        this.linkRepo(repoDir);
        const refPrefix = "refs/cas/" + repoTag(repoDir);
        await runGitAsync(this.gitDir, [
          "fetch",
          "--no-tags",
          "--no-write-fetch-head",
          "--quiet",
          repoDir,
          `+refs/forktrace/*:${refPrefix}/*`,
        ]);
        reposCompacted += 1;
      } catch {
        /* empty or uninitialized repo */
      }
    }

    const casLooseNow = this.countLooseObjects(this.gitDir);
    const packDir = path.join(this.gitDir, "objects", "pack");
    const canRollbackCasPack = casLooseNow === 0 && fs.existsSync(packDir);
    const backupPackDir = canRollbackCasPack
      ? path.join(this.home, `.ft-pack-bak-${randomUUID()}`)
      : null;
    let rolledBackRepack = false;

    try {
      if (backupPackDir) {
        fs.mkdirSync(backupPackDir, { recursive: true, mode: 0o700 });
        for (const f of fs.readdirSync(packDir)) {
          fs.copyFileSync(path.join(packDir, f), path.join(backupPackDir, f));
        }
      }
      const casBeforeRepack = measureDirBytes(this.gitDir);
      try {
        await runGitAsync(this.gitDir, [
          "repack",
          "-a",
          "-d",
          "-q",
          "-f",
          "--window=50",
          "--depth=10",
        ]);
      } catch {
        /* empty pool */
      }
      const casAfterRepack = measureDirBytes(this.gitDir);
      if (backupPackDir && casAfterRepack > casBeforeRepack) {
        for (const f of fs.readdirSync(packDir)) {
          const fp = path.join(packDir, f);
          try {
            fs.chmodSync(fp, 0o600);
          } catch {
            /* ignore */
          }
          fs.rmSync(fp, { force: true });
        }
        for (const f of fs.readdirSync(backupPackDir)) {
          fs.copyFileSync(path.join(backupPackDir, f), path.join(packDir, f));
        }
        rolledBackRepack = true;
      }
    } finally {
      if (backupPackDir) {
        this.removeWritable(backupPackDir);
      }
    }

    for (const repoDir of repos) {
      if (this.countLooseObjects(repoDir) === 0 && this.countPackFiles(repoDir) === 0) {
        continue;
      }
      try {
        this.linkRepo(repoDir);
        await runGitAsync(repoDir, ["repack", "-a", "-d", "-l", "-q"]);
        await runGitAsync(repoDir, ["prune-packed", "-q"]);
      } catch {
        /* ignore */
      }
    }

    const afterBytes =
      measureDirBytes(this.gitDir) +
      repos.reduce((sum, r) => sum + measureDirBytes(r), 0);
    const deltaBytes = afterBytes - beforeBytes;
    const netSavedBytes = beforeBytes - afterBytes;
    const grewBytes = Math.max(0, deltaBytes);
    const savedBytes = Math.max(0, netSavedBytes);
    const savedPercent =
      beforeBytes > 0 ? Math.round((savedBytes / beforeBytes) * 10000) / 100 : 0;
    const netPercent =
      beforeBytes > 0 ? Math.round((netSavedBytes / beforeBytes) * 10000) / 100 : 0;

    return {
      ok: true,
      skipped: false,
      rolledBackRepack,
      reposCompacted,
      beforeBytes,
      afterBytes,
      deltaBytes,
      netSavedBytes,
      grewBytes,
      savedBytes,
      savedPercent,
      netPercent,
    };
  }

  /**
   * Auto-compact lazily when total loose objects exceed threshold.
   */
  maybeAutoCompact(looseThreshold = 120) {
    const repos = this.listSnapshotRepos();
    let loose = this.countLooseObjects(this.gitDir);
    for (const r of repos) loose += this.countLooseObjects(r);
    if (loose >= looseThreshold) {
      return this.compactAll();
    }
    return null;
  }

  stats() {
    this.ensureInit();
    const repos = this.listSnapshotRepos();
    const casBytes = measureDirBytes(this.gitDir);
    const shadowBytes = repos.reduce((sum, r) => sum + measureDirBytes(r), 0);
    let looseObjects = this.countLooseObjects(this.gitDir);
    for (const r of repos) looseObjects += this.countLooseObjects(r);
    return {
      casBytes,
      shadowBytes,
      totalSnapshotBytes: casBytes + shadowBytes,
      repoCount: repos.length,
      looseObjects,
    };
  }
}
