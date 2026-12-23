// packages/core/src/index.ts
import * as fs2 from "node:fs";
import * as path2 from "node:path";
import { homedir } from "node:os";
import { randomUUID, createHash as createHash2 } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

// packages/core/src/git.ts
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";
var hash = (b) => createHash("sha1").update("blob " + b.length + "\0").update(b).digest("hex");
var excluded = /^(?:\.git|\.forktrace|node_modules|dist|build|\.venv|__pycache__|\.DS_Store|\.cursor|\.ssh|\.aws|\.gnupg|\.idea|\.vscode|AGENTS\.md|\.cursorrules|\.env.*|\.npmrc|\.netrc|id_(?:rsa|ed25519|ecdsa).*|.*(?:credentials|service[-_]?account|secret).*|.*\.(?:key|pem|pfx|p12|db|sqlite\d?|bak|log)|\.ft-tmp-.*)$/i;
function valid(p) {
  if (!p || /[\x00-\x1f\\:]/.test(p) || p.split("/").some(
    (s) => !s || s === "." || s === ".." || /[. ]$/.test(s) || excluded.test(s) || /^(con|com\d|lpt\d|aux|nul|prn)(\.|$)/i.test(s)
  ))
    throw Error("\u4E0D\u652F\u6301\u6216\u53D7\u4FDD\u62A4\u7684\u8DEF\u5F84 " + p);
}
var sizeLimit = 5 * 1024 * 1024;
var Shadow = class {
  constructor(root, storage, ignoreFactory) {
    this.root = root;
    this.storage = storage;
    this.ignoreFactory = ignoreFactory;
    this.dir = path.join(storage, "shadow.git");
    this.env = Object.fromEntries(
      Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k))
    );
    Object.assign(this.env, {
      GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
      GIT_AUTHOR_NAME: "ForkTrace",
      GIT_AUTHOR_EMAIL: "local@forktrace.dev",
      GIT_COMMITTER_NAME: "ForkTrace",
      GIT_COMMITTER_EMAIL: "local@forktrace.dev"
    });
    if (!fs.existsSync(this.dir))
      this.run(["init", "-q", "--bare", "--object-format=sha1", this.dir]);
    Object.assign(this.env, {
      GIT_DIR: this.dir,
      GIT_WORK_TREE: root,
      GIT_INDEX_FILE: path.join(storage, "capture-index")
    });
  }
  root;
  storage;
  ignoreFactory;
  dir;
  env;
  attachAlternate(objectsDir) {
    if (!objectsDir) return;
    const target = fs.realpathSync(objectsDir);
    const infoDir = path.join(this.dir, "objects", "info");
    fs.mkdirSync(infoDir, { recursive: true });
    const altFile = path.join(infoDir, "alternates");
    const existing = fs.existsSync(altFile) ? fs.readFileSync(altFile, "utf8").split(/\r?\n/).map((s) => s.trim()).filter(Boolean) : [];
    if (!existing.includes(target)) {
      existing.push(target);
      fs.writeFileSync(altFile, existing.join("\n") + "\n", "utf8");
    }
  }
  repack() {
    this.run(["repack", "-a", "-d", "-q", "--window=20", "--depth=10"]);
  }
  run(args, input, allowed = [0]) {
    const r = spawnSync(
      "git",
      [
        "-c",
        "gc.auto=0",
        "-c",
        "core.longpaths=true",
        "-c",
        "core.hooksPath=" + path.join(this.storage, "disabled-hooks"),
        ...args
      ],
      {
        cwd: this.root,
        windowsHide: true,
        input,
        env: this.env,
        maxBuffer: 64 * 1024 * 1024
      }
    );
    if (r.error) throw r.error;
    if (!allowed.includes(r.status ?? -1))
      throw Error("git " + args[0] + " " + r.stderr.toString().slice(0, 500));
    return r.stdout;
  }
  str(...args) {
    return this.run(args).toString().trim();
  }
  ignored(paths) {
    if (!paths.length) return /* @__PURE__ */ new Set();
    return new Set(
      this.run(
        ["check-ignore", "--no-index", "-z", "--stdin"],
        paths.join("\0") + "\0",
        [0, 1]
      ).toString().split("\0").filter(Boolean)
    );
  }
  // Re-check each path before writes. Never traverse a symlink or nested repo.
  read(p) {
    valid(p);
    let file = this.root;
    const parts = p.split("/");
    for (const [i, part] of parts.entries()) {
      file = path.join(file, part);
      const st = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!st) return;
      if (st.isSymbolicLink()) throw Error("\u94FE\u63A5\u8DEF\u5F84 " + p);
      if (i < parts.length - 1) {
        if (!st.isDirectory() || fs.existsSync(path.join(file, ".git")))
          throw Error("\u8DEF\u5F84\u51B2\u7A81 " + p);
      } else {
        if (!st.isFile() || st.size > sizeLimit || st.nlink > 1)
          throw Error("\u53D7\u4FDD\u62A4\u6587\u4EF6 " + p);
        return fs.readFileSync(file);
      }
    }
  }
  scan(save = false) {
    const skipped = [], paths = [], tree = /* @__PURE__ */ new Map();
    const excludedByProject = this.ignoreFactory?.(this.root);
    const walk = (dir) => {
      for (const d of fs.readdirSync(path.join(this.root, dir), {
        withFileTypes: true
      })) {
        const p = dir + d.name;
        try {
          valid(p);
        } catch {
          skipped.push(p);
          continue;
        }
        if (excludedByProject?.(p) || d.isSymbolicLink()) {
          skipped.push(p);
          continue;
        }
        if (d.isDirectory()) {
          if (fs.existsSync(path.join(this.root, p, ".git"))) skipped.push(p);
          else walk(p + "/");
        } else if (d.isFile()) paths.push(p);
        else skipped.push(p);
      }
    };
    walk("");
    const pending = [];
    const ignored = this.ignored(paths);
    for (const p of paths) {
      if (ignored.has(p)) {
        skipped.push(p);
        continue;
      }
      const st = fs.lstatSync(path.join(this.root, p));
      if (st.size > sizeLimit || st.nlink > 1) {
        skipped.push(p);
        continue;
      }
      const bytes = this.read(p);
      if (!bytes) throw Error("\u626B\u63CF\u65F6\u6587\u4EF6\u5DF2\u53D8\u52A8 " + p);
      const oid = hash(bytes);
      if (save && !fs.existsSync(
        path.join(this.dir, "objects", oid.slice(0, 2), oid.slice(2))
      )) {
        pending.push(p);
      }
      tree.set(p, oid);
    }
    let toWrite = pending;
    if (pending.length) {
      const checkInput = pending.map((p) => tree.get(p) + "\n").join("");
      const checkOut = this.run(
        ["cat-file", "--batch-check=%(objecttype)"],
        checkInput,
        [0]
      ).toString().trim().split(/\r?\n/);
      toWrite = pending.filter((_, i) => checkOut[i] !== "blob");
    }
    if (toWrite.length) {
      const oids = this.run(
        ["hash-object", "--no-filters", "-w", "--stdin-paths"],
        toWrite.map((p) => "./" + p + "\n").join("")
      ).toString().trim().split("\n");
      if (toWrite.some((p, i) => oids[i] !== tree.get(p)))
        throw Error("\u5199\u5165\u5FEB\u7167\u671F\u95F4\u5185\u5BB9\u5DF2\u53D8\u52A8\uFF0C\u8BF7\u91CD\u8BD5");
    }
    return { tree, skipped };
  }
  commit(id, tree, label, parent) {
    this.run(["read-tree", "--empty"]);
    if (tree.size)
      this.run(
        ["update-index", "-z", "--index-info"],
        [...tree].map(([p, oid]) => "100644 " + oid + "	" + p + "\0").join("")
      );
    const t = this.str("write-tree");
    const sha = this.run(
      ["commit-tree", t, ...parent ? ["-p", parent] : []],
      label + "\n"
    ).toString().trim();
    this.run(["update-ref", "refs/forktrace/nodes/" + id, sha]);
    return sha;
  }
  tree(sha) {
    const ret = /* @__PURE__ */ new Map();
    for (const row of this.run(["ls-tree", "-rz", sha]).toString().split("\0").filter(Boolean)) {
      const [info, p] = row.split("	");
      valid(p);
      ret.set(p, info.split(" ")[2]);
    }
    return ret;
  }
  blob(oid) {
    if (!/^[a-f0-9]{40}$/.test(oid)) throw Error("\u65E0\u6548\u5BF9\u8C61 ID");
    const b = this.run(["cat-file", "blob", oid]);
    if (hash(b) !== oid) throw Error("\u5BF9\u8C61\u635F\u574F");
    return b;
  }
  // merge-file works only on three regular text files; conflicts never touch the workspace.
  merge(base, ours, theirs) {
    const dir = fs.mkdtempSync(path.join(tmpdir(), "ft-merge-"));
    try {
      const files = [ours, base, theirs].map((o, i) => {
        const b = this.blob(o);
        if (b.includes(0)) throw Error("\u4E8C\u8FDB\u5236\u6587\u4EF6\u9700\u8981\u624B\u52A8\u5408\u5E76");
        const f = path.join(dir, String(i));
        fs.writeFileSync(f, b);
        return f;
      });
      const r = spawnSync("git", ["merge-file", "-p", ...files], {
        windowsHide: true,
        env: this.env,
        maxBuffer: 16 * 1024 * 1024
      });
      if (r.status !== 0 || r.stdout.length > sizeLimit)
        throw Error("\u6587\u4EF6\u51B2\u7A81");
      return this.run(["hash-object", "-w", "--stdin"], r.stdout).toString().trim();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
};

// packages/core/src/index.ts
function changes(a, b) {
  return [.../* @__PURE__ */ new Set([...a.keys(), ...b.keys()])].sort().filter((p) => a.get(p) !== b.get(p)).map((path3) => ({ path: path3, before: a.get(path3), after: b.get(path3) }));
}
var uid = () => randomUUID().slice(0, 12);
var digest = (s) => createHash2("sha256").update(s).digest("hex");
function name(s) {
  if (!/^[\p{L}\d_.-]{1,64}$/u.test(s) || s in Object.prototype)
    throw Error("\u5206\u652F\u540D\u65E0\u6548");
  return s;
}
var ForkTrace = class {
  constructor(dir, home = process.env.FORKTRACE_HOME || path2.join(
    process.env.LOCALAPPDATA || path2.join(homedir(), ".local", "share"),
    "ForkTrace"
  ), ignoreFactory) {
    this.ignoreFactory = ignoreFactory;
    this.root = fs2.realpathSync(dir);
    if (this.root.split(path2.sep).some((p) => p.toLowerCase() === ".git") || !fs2.statSync(this.root).isDirectory() || this.root === path2.parse(this.root).root || this.root === homedir())
      throw Error("\u8BF7\u9009\u62E9\u5177\u4F53\u9879\u76EE\u76EE\u5F55");
    const rootDigest = digest(
      process.platform === "win32" ? this.root.toLowerCase() : this.root
    );
    const legacyStorage = path2.resolve(home, "workspaces", rootDigest);
    this.storage = fs2.existsSync(legacyStorage) ? legacyStorage : path2.resolve(home, "w", rootDigest.slice(0, 16));
    if (!path2.relative(this.root, this.storage).startsWith(".." + path2.sep) && !path2.isAbsolute(path2.relative(this.root, this.storage)))
      throw Error("\u5B58\u50A8\u76EE\u5F55\u5FC5\u987B\u5728\u9879\u76EE\u5916");
    fs2.mkdirSync(this.storage, { recursive: true, mode: 448 });
    this.mutex = new DatabaseSync(path2.join(this.storage, "mutex.db"));
    this.db = new DatabaseSync(path2.join(this.storage, "state.db"));
    this.mutex.exec("PRAGMA busy_timeout=5000");
  }
  ignoreFactory;
  root;
  storage;
  db;
  mutex;
  git;
  state;
  close() {
    this.mutex.close();
    this.db.close();
  }
  directoryId() {
    const st = fs2.statSync(this.root, { bigint: true });
    return [st.dev, st.ino, st.birthtimeNs].join("-");
  }
  lock(work, recovery = false) {
    this.mutex.exec("BEGIN IMMEDIATE");
    try {
      this.db.exec(
        "PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS kv(k TEXT PRIMARY KEY,v TEXT NOT NULL)"
      );
      this.git = new Shadow(this.root, this.storage, this.ignoreFactory);
      const data = this.get("state");
      this.state = data ? JSON.parse(data) : {
        project_id: randomUUID(),
        directory_id: this.directoryId(),
        branch: "main",
        heads: {},
        nodes: [],
        lessons: [],
        revision: 0
      };
      if (data && !this.state.project_id) {
        this.state.project_id = randomUUID();
        this.state.directory_id = this.directoryId();
        this.set("state", this.state);
      }
      if (this.state.directory_id !== this.directoryId())
        throw Error("ERR_PROJECT_MISMATCH \u9879\u76EE\u76EE\u5F55\u5DF2\u66F4\u6362\uFF0C\u5DF2\u62D2\u7EDD\u64CD\u4F5C");
      if (this.get("pending") && !recovery)
        throw Error("\u5B58\u5728\u4E2D\u65AD\u64CD\u4F5C\uFF0C\u8BF7\u6267\u884C recover \u64A4\u56DE\u672A\u5B8C\u6210\u7684\u5199\u5165");
      return work();
    } finally {
      this.mutex.exec("ROLLBACK");
    }
  }
  get(key) {
    return this.db.prepare("SELECT v FROM kv WHERE k=?").get(key)?.v;
  }
  set(key, value) {
    this.db.prepare("INSERT OR REPLACE INTO kv VALUES(?,?)").run(key, JSON.stringify(value));
  }
  save(done = false) {
    this.state.revision++;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.set("state", this.state);
      if (done) this.db.exec("DELETE FROM kv WHERE k='pending'");
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
  node(id) {
    const n = this.state.nodes.find(
      (n2) => n2.id === (id || this.state.heads[this.state.branch])
    );
    if (!n) throw Error("\u672A\u627E\u5230\u8282\u70B9\uFF0C\u8BF7\u68C0\u67E5 ID \u6216\u5148 init");
    return n;
  }
  add(label, kind, tree, skipped, parent, extra = {}) {
    const id = uid();
    const node = {
      id,
      label,
      kind,
      branch: this.state.branch,
      parent: parent?.id ?? null,
      sha: this.git.commit(id, tree, label, parent?.sha),
      created: Date.now(),
      skipped,
      ...extra
    };
    this.state.nodes.push(node);
    return node;
  }
  init() {
    return this.lock(() => {
      if (this.state.nodes.length) return this.node();
      const { tree, skipped } = this.git.scan(true);
      const root = this.add("\u521D\u59CB\u72B6\u6001", "root", tree, skipped, void 0);
      this.state.heads.main = root.id;
      this.save();
      return root;
    });
  }
  identity() {
    return this.lock(() => {
      if (!this.state.nodes.length)
        throw Error("ERR_PROJECT_UNBOUND \u5F53\u524D\u76EE\u5F55\u672A\u521D\u59CB\u5316");
      return {
        project_id: this.state.project_id,
        state_rev: this.state.revision,
        current: this.node().id
      };
    });
  }
  checkpoint(label, expectedProject) {
    return this.lock(() => {
      if (expectedProject && expectedProject !== this.state.project_id)
        throw Error("ERR_PROJECT_MISMATCH");
      if (!label?.trim()) throw Error("\u8BF7\u586B\u5199\u5FEB\u7167\u540D");
      const head = this.node();
      const { tree, skipped } = this.git.scan(true);
      const n = this.add(label, "checkpoint", tree, skipped, head);
      this.state.heads[this.state.branch] = n.id;
      delete this.state.undo;
      this.save();
      return n;
    });
  }
  status() {
    return this.lock(() => {
      const head = this.node(), { tree, skipped } = this.git.scan();
      return {
        ...this.state,
        current: head.id,
        dirty: changes(this.git.tree(head.sha), tree),
        skipped,
        storage: this.storage
      };
    });
  }
  diff(a, b) {
    return this.lock(
      () => this.git.run([
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--no-color",
        this.node(a).sha,
        this.node(b).sha,
        "--"
      ]).toString()
    );
  }
  doctor() {
    return this.lock(() => {
      this.node();
      for (const n of this.state.nodes) {
        if (this.git.str("rev-parse", "refs/forktrace/nodes/" + n.id) !== n.sha)
          throw Error("\u5F15\u7528\u5F02\u5E38 " + n.id);
      }
      this.git.run(["fsck", "--full", "--no-dangling"]);
      return {
        ok: true,
        verified: this.state.nodes.length,
        storage: this.storage
      };
    });
  }
  exportSnapshot(targetDir, nodeId, options = {}) {
    return this.lock(() => {
      if (!targetDir || !path2.isAbsolute(targetDir))
        throw Error("ERR_TARGET_INVALID \u76EE\u6807\u76EE\u5F55\u5FC5\u987B\u662F\u7EDD\u5BF9\u8DEF\u5F84");
      const target = path2.resolve(targetDir);
      if (target === path2.parse(target).root || target === homedir())
        throw Error("ERR_TARGET_INVALID \u4E0D\u80FD\u5BFC\u51FA\u5230\u6839\u76EE\u5F55\u6216\u7528\u6237\u4E3B\u76EE\u5F55");
      const relFromRoot = path2.relative(this.root, target);
      if (relFromRoot === "" || !relFromRoot.startsWith(".." + path2.sep) && relFromRoot !== ".." && !path2.isAbsolute(relFromRoot))
        throw Error("ERR_TARGET_INSIDE_SOURCE \u76EE\u6807\u76EE\u5F55\u4E0D\u80FD\u5728\u539F\u9879\u76EE\u76EE\u5F55\u5185\u90E8");
      const relToRoot = path2.relative(target, this.root);
      if (!relToRoot.startsWith(".." + path2.sep) && relToRoot !== ".." && !path2.isAbsolute(relToRoot))
        throw Error("ERR_TARGET_CONTAINS_SOURCE \u76EE\u6807\u76EE\u5F55\u4E0D\u80FD\u5305\u542B\u539F\u9879\u76EE\u76EE\u5F55");
      if (fs2.existsSync(target)) {
        const st = fs2.lstatSync(target);
        if (!st.isDirectory() || st.isSymbolicLink())
          throw Error("ERR_TARGET_NOT_DIR \u76EE\u6807\u8DEF\u5F84\u4E0D\u662F\u666E\u901A\u76EE\u5F55");
        if (fs2.readdirSync(target).length > 0)
          throw Error("ERR_TARGET_NOT_EMPTY \u76EE\u6807\u76EE\u5F55\u5DF2\u5B58\u5728\u4E14\u975E\u7A7A");
      }
      const liveMode = nodeId === "__live__";
      let files = [];
      let skipped = [];
      let resolvedNodeId = null;
      let sha = null;
      const targetExisted = fs2.existsSync(target);
      const writtenPaths = [];
      const createdDirs = [];
      const ensureParentDir = (dir) => {
        const rel = path2.relative(target, dir);
        if (!rel || rel === ".") return;
        let cur = target;
        for (const seg of rel.split(path2.sep)) {
          if (!seg) continue;
          cur = path2.join(cur, seg);
          if (!fs2.existsSync(cur)) {
            fs2.mkdirSync(cur);
            createdDirs.push(cur);
          }
          const parent = fs2.lstatSync(cur);
          if (parent.isSymbolicLink() || !parent.isDirectory())
            throw Error("ERR_UNSAFE_PATH \u76EE\u6807\u7236\u76EE\u5F55\u5DF2\u53D8\u5316 " + cur);
        }
      };
      const discard = (dest, stat, matches) => {
        try {
          const now = fs2.lstatSync(dest, { bigint: true });
          if (!now.isFile() || now.nlink !== 1n || now.dev !== stat.dev || now.ino !== stat.ino || now.size > 5n * 1024n * 1024n) return;
          if (!matches(fs2.readFileSync(dest))) return;
          const end = fs2.lstatSync(dest, { bigint: true });
          if (end.dev === now.dev && end.ino === now.ino && end.ctimeNs === now.ctimeNs && end.mtimeNs === now.mtimeNs && end.size === now.size) fs2.unlinkSync(dest);
        } catch {
        }
      };
      const writeEntry = (rel, bytes, oid) => {
        const dest = path2.join(target, rel);
        ensureParentDir(path2.dirname(dest));
        let stat;
        if (options.tryClone?.(rel, dest, oid)) {
          stat = fs2.lstatSync(dest, { bigint: true });
        } else {
          const fd = fs2.openSync(dest, "wx");
          let opened;
          try {
            try {
              stat = opened = fs2.fstatSync(fd, { bigint: true });
              fs2.writeFileSync(fd, bytes);
            } finally {
              fs2.closeSync(fd);
            }
          } catch (err) {
            if (opened) discard(dest, opened, (b) => b.length <= bytes.length && bytes.subarray(0, b.length).equals(b));
            throw err;
          }
        }
        writtenPaths.push({ dest, stat, oid });
        options.onFile?.(rel, oid, stat);
        files.push(rel);
      };
      if (!targetExisted) {
        fs2.mkdirSync(target, { recursive: true });
      }
      try {
        if (liveMode) {
          const scanned = this.git.scan(false);
          skipped = scanned.skipped;
          for (const rel of scanned.tree.keys()) {
            valid(rel);
            const bytes = this.git.read(rel);
            if (!bytes) continue;
            writeEntry(rel, bytes, hash(bytes));
          }
        } else {
          const n = this.node(nodeId);
          resolvedNodeId = n.id;
          sha = n.sha;
          skipped = [...n.skipped];
          const tree = this.git.tree(n.sha);
          const ignored = this.ignoreFactory?.(this.root);
          for (const [rel, oid] of tree.entries()) {
            if (ignored?.(rel)) {
              skipped.push(rel);
              continue;
            }
            valid(rel);
            const bytes = this.git.blob(oid);
            writeEntry(rel, bytes, oid);
          }
        }
      } catch (err) {
        for (const { dest, stat, oid } of writtenPaths.reverse()) {
          discard(dest, stat, (b) => hash(b) === oid);
        }
        for (const d of createdDirs.reverse()) {
          try {
            fs2.rmdirSync(d);
          } catch {
          }
        }
        if (!targetExisted) {
          try {
            fs2.rmdirSync(target);
          } catch {
          }
        }
        throw err;
      }
      return {
        project_id: this.state.project_id,
        nodeId: resolvedNodeId,
        sha,
        mode: liveMode ? "live-workspace" : "snapshot",
        files: files.sort(),
        skipped,
        targetDir: fs2.realpathSync(target)
      };
    });
  }
  readSnapshotTree(nodeId) {
    return this.lock(() => {
      const n = this.node(nodeId);
      const tree = this.git.tree(n.sha);
      const entries = [];
      for (const [p, oid] of tree.entries()) {
        entries.push({ path: p, oid });
      }
      entries.sort((a, b) => a.path.localeCompare(b.path));
      return { nodeId: n.id, sha: n.sha, entries, skipped: [...n.skipped] };
    });
  }
  readSnapshotFile(relPath, nodeId) {
    return this.lock(() => {
      valid(relPath);
      const n = this.node(nodeId);
      const tree = this.git.tree(n.sha);
      const oid = tree.get(relPath);
      if (!oid) return null;
      return { oid, bytes: this.git.blob(oid) };
    });
  }
  attachAlternateObjects(objectsDir) {
    return this.lock(() => {
      this.git.attachAlternate(objectsDir);
      return { ok: true };
    });
  }
  repack() {
    return this.lock(() => {
      this.git.repack();
      return { ok: true };
    });
  }
  dismiss(id) {
    return this.lock(() => {
      const l = this.state.lessons.find((l2) => l2.id === id);
      if (!l) throw Error("\u6559\u8BAD\u4E0D\u5B58\u5728");
      l.active = false;
      this.save();
      return l;
    });
  }
  exportLessons() {
    return this.lock(() => {
      this.node();
      const content = [
        "# ForkTrace \u56DE\u6EDA\u8BB0\u5F55",
        "",
        "\u4EE5\u4E0B\u4E3A\u7528\u6237\u8BB0\u5F55\u7684\u73B0\u8C61\uFF0C\u4E0D\u4EE3\u8868\u5DF2\u9A8C\u8BC1\u7684\u6839\u56E0\u3002",
        ""
      ];
      for (const l of this.state.lessons.filter((l2) => l2.active).slice(0, 10)) {
        content.push(
          "## " + l.id + " \xB7 " + new Date(l.created).toISOString(),
          "",
          "    " + l.reason,
          "",
          ...l.files.map((p) => "    " + p),
          ""
        );
      }
      const file = path2.join(this.storage, "lessons.md");
      const temp = file + "." + randomUUID();
      fs2.writeFileSync(temp, content.join("\n"), { flag: "wx", mode: 384 });
      fs2.renameSync(temp, file);
      return { file };
    });
  }
  plan(req) {
    const s = this.state, head = this.node(), undo = s.undo;
    if (req.action === "undo" && !undo) throw Error("\u6CA1\u6709\u53EF\u64A4\u9500\u7684\u64CD\u4F5C");
    if (req.action !== "undo" && !req.target) throw Error("\u8BF7\u6307\u5B9A\u8282\u70B9 ID");
    const src = this.node(req.action === "undo" ? undo.id : req.target);
    const { tree, skipped } = this.git.scan();
    const source = this.git.tree(src.sha);
    if (req.action === "pick" && changes(this.git.tree(head.sha), tree).length)
      throw Error("\u6311\u53D6\u524D\u8BF7\u5148\u4FDD\u5B58\u5F53\u524D\u4FEE\u6539\u4E3A\u5FEB\u7167");
    let dest = source, branch = s.branch;
    const conflicts = [];
    if (req.action === "pick") {
      if (!src.parent || !req.files?.length)
        throw Error("\u8BF7\u9009\u62E9\u975E\u6839\u8282\u70B9\u548C\u6587\u4EF6");
      const base = this.git.tree(this.node(src.parent).sha);
      dest = new Map(tree);
      for (const p of new Set(req.files)) {
        valid(p);
        const a = base.get(p), b = tree.get(p), c = source.get(p);
        if (a === c) throw Error("\u6765\u6E90\u8282\u70B9\u6CA1\u6709\u4FEE\u6539 " + p);
        if (src.skipped.includes(p) || this.node(src.parent).skipped.includes(p))
          throw Error("\u6765\u6E90\u5FEB\u7167\u672A\u5B8C\u6574\u4FDD\u5B58 " + p);
        if (b === c) continue;
        if (a === b) {
          if (c) dest.set(p, c);
          else dest.delete(p);
        } else if (a && b && c) {
          try {
            dest.set(p, this.git.merge(a, b, c));
          } catch {
            conflicts.push(p);
          }
        } else conflicts.push(p);
      }
    } else if (req.action === "undo") branch = undo.branch;
    else if (req.action === "branch" || req.branch) {
      branch = name(req.branch || "");
      if (Object.hasOwn(s.heads, branch)) throw Error("\u5206\u652F\u5DF2\u5B58\u5728");
    } else if (req.action === "checkout") {
      branch = Object.keys(s.heads).find((k) => s.heads[k] === src.id) ?? "explore-" + src.id + "-" + s.revision;
      if (s.heads[branch] && s.heads[branch] !== src.id)
        throw Error("\u8BF7\u663E\u5F0F\u521B\u5EFA\u65B0\u5206\u652F");
    }
    if (req.action === "rollback") {
      let p = head;
      while (p && p.id !== src.id)
        p = p.parent ? this.node(p.parent) : void 0;
      if (!p) throw Error("\u53EA\u80FD\u56DE\u6EDA\u81F3\u7956\u5148\uFF0C\u8DE8\u5206\u652F\u8BF7\u7528 checkout");
    }
    const delta = changes(tree, dest);
    const ignored = this.git.ignored(delta.map((c) => c.path));
    for (const c of delta) {
      if (ignored.has(c.path) || skipped.includes(c.path) || req.action !== "pick" && src.skipped.some((p) => p === c.path || c.path.startsWith(p + "/")))
        throw Error("\u53D7\u4FDD\u62A4\u8DEF\u5F84\u51B2\u7A81 " + c.path);
      const now = this.git.read(c.path);
      if ((now && hash(now)) !== c.before) throw Error("\u6587\u4EF6\u5DF2\u53D8\u5316 " + c.path);
    }
    const token = digest(
      JSON.stringify([
        s.project_id,
        s.revision,
        req.action,
        src.id,
        branch,
        req.reason ?? "",
        req.files ?? [],
        [...tree].sort(),
        skipped.sort(),
        delta,
        conflicts
      ])
    );
    return {
      head,
      src,
      tree,
      dest,
      skipped,
      preview: { branch, changes: delta, conflicts, token }
    };
  }
  preview(req) {
    return this.lock(() => this.plan(req).preview);
  }
  apply(c) {
    const p = c.path, full = path2.join(this.root, p);
    const prev = this.git.read(p);
    if ((prev && hash(prev)) !== c.before) throw Error("\u68C0\u6D4B\u5230\u5E76\u53D1\u4FEE\u6539 " + p);
    if (!c.after) {
      fs2.unlinkSync(full);
      return;
    }
    const data = this.git.blob(c.after);
    fs2.mkdirSync(path2.dirname(full), { recursive: true });
    const tmp = path2.join(path2.dirname(full), ".ft-tmp-" + randomUUID());
    try {
      fs2.writeFileSync(tmp, data, {
        flag: "wx",
        mode: prev ? fs2.statSync(full).mode : 384,
        flush: true
      });
      const now = this.git.read(p);
      if ((now && hash(now)) !== c.before) throw Error("\u5199\u5165\u524D\u6587\u4EF6\u5DF2\u53D8\u5316 " + p);
      if (!prev) {
        fs2.linkSync(tmp, full);
        fs2.unlinkSync(tmp);
      } else fs2.renameSync(tmp, full);
    } finally {
      fs2.rmSync(tmp, { force: true });
    }
  }
  recover() {
    return this.lock(() => {
      const raw = this.get("pending");
      if (!raw) return { recovered: false };
      const journal = JSON.parse(raw);
      for (const c of [...journal.changes].reverse()) {
        const b = this.git.read(c.path), actual = b && hash(b);
        if (actual === c.before) continue;
        if (actual !== c.after)
          throw Error("\u4E2D\u65AD\u540E\u6587\u4EF6\u5DF2\u88AB\u5916\u90E8\u4FEE\u6539\uFF0C\u8BF7\u624B\u52A8\u6838\u5BF9 " + c.path);
        this.apply({ path: c.path, before: c.after, after: c.before });
      }
      this.save(true);
      return { recovered: true, safety: journal.safety };
    }, true);
  }
  execute(req, token) {
    return this.lock(() => {
      const { head, src, tree, dest, skipped, preview } = this.plan(req);
      if (!token || preview.token !== token)
        throw Error("\u9884\u89C8\u5DF2\u5931\u6548\uFF0C\u8BF7\u91CD\u65B0\u9884\u89C8");
      if (preview.conflicts.length)
        throw Error("\u5B58\u5728\u51B2\u7A81\uFF0C\u672A\u5199\u5165 " + preview.conflicts.join(", "));
      const captured = this.git.scan(true);
      if (changes(tree, captured.tree).length)
        throw Error("\u5B89\u5168\u5FEB\u7167\u671F\u95F4\u6587\u4EF6\u5DF2\u53D8\u5316");
      const s = this.state, oldBranch = s.branch;
      const safety = this.add(
        "\u64CD\u4F5C\u524D\u5907\u4EFD \xB7 " + req.action,
        "safety",
        tree,
        skipped,
        head
      );
      for (const c of preview.changes) {
        if (c.before) this.git.blob(c.before);
        if (c.after) this.git.blob(c.after);
      }
      this.save();
      this.set("pending", { safety: safety.id, changes: preview.changes });
      for (const c of preview.changes) this.apply(c);
      const result = this.git.scan();
      if (changes(result.tree, dest).length)
        throw Error("\u6062\u590D\u7ED3\u679C\u4E0E\u8BA1\u5212\u4E0D\u4E00\u81F4\uFF0C\u8BF7\u8FD0\u884C recover");
      s.branch = preview.branch;
      let n = src;
      if (req.action === "pick") {
        n = this.add(
          "\u6311\u53D6 " + req.files.join(", "),
          "pick",
          dest,
          result.skipped,
          head,
          { source: src.id, files: req.files }
        );
      } else if (req.action === "undo") {
        const old = this.node(src.parent);
        n = changes(this.git.tree(old.sha), dest).length ? this.add("\u6062\u590D\u64CD\u4F5C\u524D\u73B0\u573A", "restored", dest, result.skipped, old) : old;
      }
      if (req.action === "rollback" && req.reason?.trim()) {
        const reason = req.reason.trim().replace(/[\r\n]+/g, " ").slice(0, 400);
        const failure = changes(this.git.tree(head.sha), tree).length ? safety : head;
        s.lessons.unshift({
          id: uid(),
          from: failure.id,
          safety_node_id: safety.id,
          failure_sha: failure.sha,
          target: src.id,
          reason,
          files: preview.changes.map((c) => c.path),
          active: true,
          created: Date.now()
        });
      }
      s.heads[s.branch] = n.id;
      s.undo = { id: safety.id, branch: oldBranch };
      this.save(true);
      return {
        node: n,
        safety: safety.id,
        branch: s.branch,
        changes: preview.changes
      };
    });
  }
};
export {
  ForkTrace
};
