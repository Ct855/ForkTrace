import * as fs from "node:fs";
import * as path from "node:path";
import { homedir } from "node:os";
import { randomUUID, createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { Shadow, hash, valid, type Tree } from "./git.js";

export type NodeInfo = {
  id: string;
  parent: string | null;
  branch: string;
  label: string;
  kind: string;
  sha: string;
  created: number;
  skipped: string[];
  source?: string;
  files?: string[];
};
type Lesson = {
  id: string;
  from: string;
  safety_node_id?: string;
  failure_sha?: string;
  target: string;
  reason: string;
  files: string[];
  active: boolean;
  created: number;
};
type State = {
  project_id: string;
  directory_id: string;
  branch: string;
  heads: Record<string, string>;
  nodes: NodeInfo[];
  lessons: Lesson[];
  undo?: { id: string; branch: string };
  revision: number;
};
type Change = { path: string; before?: string; after?: string };
type Pending = { safety: string; changes: Change[] };
export type Request = {
  action: "rollback" | "checkout" | "branch" | "pick" | "undo";
  target?: string;
  branch?: string;
  files?: string[];
  reason?: string;
};
function changes(a: Tree, b: Tree): Change[] {
  return [...new Set([...a.keys(), ...b.keys()])]
    .sort()
    .filter((p) => a.get(p) !== b.get(p))
    .map((path) => ({ path, before: a.get(path), after: b.get(path) }));
}
const uid = () => randomUUID().slice(0, 12);
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
function name(s: string) {
  if (!/^[\p{L}\d_.-]{1,64}$/u.test(s) || s in Object.prototype)
    throw Error("分支名无效");
  return s;
}
export class ForkTrace {
  readonly root: string;
  readonly storage: string;
  private db: DatabaseSync;
  private mutex: DatabaseSync;
  private git!: Shadow;
  private state!: State;
  constructor(
    dir: string,
    home = process.env.FORKTRACE_HOME ||
      path.join(
        process.env.LOCALAPPDATA || path.join(homedir(), ".local", "share"),
        "ForkTrace",
      ),
    private readonly ignoreFactory?: (root: string) => (rel: string) => boolean,
  ) {
    this.root = fs.realpathSync(dir);
    if (
      this.root.split(path.sep).some((p) => p.toLowerCase() === ".git") ||
      !fs.statSync(this.root).isDirectory() ||
      this.root === path.parse(this.root).root ||
      this.root === homedir()
    )
      throw Error("请选择具体项目目录");
    const rootDigest = digest(
      process.platform === "win32" ? this.root.toLowerCase() : this.root,
    );
    const legacyStorage = path.resolve(home, "workspaces", rootDigest);
    this.storage = fs.existsSync(legacyStorage)
      ? legacyStorage
      : path.resolve(home, "w", rootDigest.slice(0, 16));
    if (
      !path.relative(this.root, this.storage).startsWith(".." + path.sep) &&
      !path.isAbsolute(path.relative(this.root, this.storage))
    )
      throw Error("存储目录必须在项目外");
    fs.mkdirSync(this.storage, { recursive: true, mode: 0o700 });
    this.mutex = new DatabaseSync(path.join(this.storage, "mutex.db"));
    this.db = new DatabaseSync(path.join(this.storage, "state.db"));
    this.mutex.exec("PRAGMA busy_timeout=5000");
  }
  close() {
    this.mutex.close();
    this.db.close();
  }
  private directoryId() {
    const st = fs.statSync(this.root, { bigint: true });
    return [st.dev, st.ino, st.birthtimeNs].join("-");
  }
  private lock<T>(work: () => T, recovery = false) {
    this.mutex.exec("BEGIN IMMEDIATE");
    try {
      this.db.exec(
        "PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS kv(k TEXT PRIMARY KEY,v TEXT NOT NULL)",
      );
      this.git = new Shadow(this.root, this.storage, this.ignoreFactory);
      const data = this.get("state");
      this.state = data
        ? JSON.parse(data)
        : {
            project_id: randomUUID(),
            directory_id: this.directoryId(),
            branch: "main",
            heads: {},
            nodes: [],
            lessons: [],
            revision: 0,
          };
      if (data && !this.state.project_id) {
        this.state.project_id = randomUUID();
        this.state.directory_id = this.directoryId();
        this.set("state", this.state);
      }
      if (this.state.directory_id !== this.directoryId())
        throw Error("ERR_PROJECT_MISMATCH 项目目录已更换，已拒绝操作");
      if (this.get("pending") && !recovery)
        throw Error("存在中断操作，请执行 recover 撤回未完成的写入");
      return work();
    } finally {
      this.mutex.exec("ROLLBACK");
    }
  }
  private get(key: string) {
    return this.db.prepare("SELECT v FROM kv WHERE k=?").get(key)?.v as
      string | undefined;
  }
  private set(key: string, value: unknown) {
    this.db
      .prepare("INSERT OR REPLACE INTO kv VALUES(?,?)")
      .run(key, JSON.stringify(value));
  }
  private save(done = false) {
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
  private node(id?: string) {
    const n = this.state.nodes.find(
      (n) => n.id === (id || this.state.heads[this.state.branch]),
    );
    if (!n) throw Error("未找到节点，请检查 ID 或先 init");
    return n;
  }
  private add(
    label: string,
    kind: string,
    tree: Tree,
    skipped: string[],
    parent: NodeInfo | undefined,
    extra: Partial<NodeInfo> = {},
  ) {
    const id = uid();
    const node: NodeInfo = {
      id,
      label,
      kind,
      branch: this.state.branch,
      parent: parent?.id ?? null,
      sha: this.git.commit(id, tree, label, parent?.sha),
      created: Date.now(),
      skipped,
      ...extra,
    };
    this.state.nodes.push(node);
    return node;
  }
  init() {
    return this.lock(() => {
      if (this.state.nodes.length) return this.node();
      const { tree, skipped } = this.git.scan(true);
      const root = this.add("初始状态", "root", tree, skipped, undefined);
      this.state.heads.main = root.id;
      this.save();
      return root;
    });
  }
  identity() {
    return this.lock(() => {
      if (!this.state.nodes.length)
        throw Error("ERR_PROJECT_UNBOUND 当前目录未初始化");
      return {
        project_id: this.state.project_id,
        state_rev: this.state.revision,
        current: this.node().id,
      };
    });
  }
  checkpoint(label: string, expectedProject?: string) {
    return this.lock(() => {
      if (expectedProject && expectedProject !== this.state.project_id)
        throw Error("ERR_PROJECT_MISMATCH");
      if (!label?.trim()) throw Error("请填写快照名");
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
      const head = this.node(),
        { tree, skipped } = this.git.scan();
      return {
        ...this.state,
        current: head.id,
        dirty: changes(this.git.tree(head.sha), tree),
        skipped,
        storage: this.storage,
      };
    });
  }
  diff(a: string, b: string) {
    return this.lock(() =>
      this.git
        .run([
          "diff",
          "--no-ext-diff",
          "--no-textconv",
          "--no-color",
          this.node(a).sha,
          this.node(b).sha,
          "--",
        ])
        .toString(),
    );
  }
  doctor() {
    return this.lock(() => {
      this.node();
      for (const n of this.state.nodes) {
        if (this.git.str("rev-parse", "refs/forktrace/nodes/" + n.id) !== n.sha)
          throw Error("引用异常 " + n.id);
      }
      this.git.run(["fsck", "--full", "--no-dangling"]);
      return {
        ok: true,
        verified: this.state.nodes.length,
        storage: this.storage,
      };
    });
  }
  exportSnapshot(
    targetDir: string,
    nodeId?: string,
    options: {
      onFile?: (rel: string, oid: string, stat: fs.BigIntStats) => void;
      tryClone?: (rel: string, dest: string, oid: string) => boolean;
    } = {},
  ) {
    return this.lock(() => {
      if (!targetDir || !path.isAbsolute(targetDir))
        throw Error("ERR_TARGET_INVALID 目标目录必须是绝对路径");
      const target = path.resolve(targetDir);
      if (target === path.parse(target).root || target === homedir())
        throw Error("ERR_TARGET_INVALID 不能导出到根目录或用户主目录");
      const relFromRoot = path.relative(this.root, target);
      if (
        relFromRoot === "" ||
        (!relFromRoot.startsWith(".." + path.sep) &&
          relFromRoot !== ".." &&
          !path.isAbsolute(relFromRoot))
      )
        throw Error("ERR_TARGET_INSIDE_SOURCE 目标目录不能在原项目目录内部");
      const relToRoot = path.relative(target, this.root);
      if (
        !relToRoot.startsWith(".." + path.sep) &&
        relToRoot !== ".." &&
        !path.isAbsolute(relToRoot)
      )
        throw Error("ERR_TARGET_CONTAINS_SOURCE 目标目录不能包含原项目目录");
      if (fs.existsSync(target)) {
        const st = fs.lstatSync(target);
        if (!st.isDirectory() || st.isSymbolicLink())
          throw Error("ERR_TARGET_NOT_DIR 目标路径不是普通目录");
        if (fs.readdirSync(target).length > 0)
          throw Error("ERR_TARGET_NOT_EMPTY 目标目录已存在且非空");
      }
      const liveMode = nodeId === "__live__";
      let files: string[] = [];
      let skipped: string[] = [];
      let resolvedNodeId: string | null = null;
      let sha: string | null = null;
      const targetExisted = fs.existsSync(target);
      const writtenPaths: { dest: string; stat: fs.BigIntStats; oid: string }[] = [];
      const createdDirs: string[] = [];
      const ensureParentDir = (dir: string) => {
        const rel = path.relative(target, dir);
        if (!rel || rel === ".") return;
        let cur = target;
        for (const seg of rel.split(path.sep)) {
          if (!seg) continue;
          cur = path.join(cur, seg);
          if (!fs.existsSync(cur)) {
            fs.mkdirSync(cur);
            createdDirs.push(cur);
          }
          const parent = fs.lstatSync(cur);
          if (parent.isSymbolicLink() || !parent.isDirectory())
            throw Error("ERR_UNSAFE_PATH 目标父目录已变化 " + cur);
        }
      };
      // Own the handle before the first write. Never unlink a replacement or a
      // file edited by another process during a failed export.
      const discard = (dest: string, stat: fs.BigIntStats, matches: (bytes: Buffer) => boolean) => {
        try {
          const now = fs.lstatSync(dest, { bigint: true });
          if (!now.isFile() || now.nlink !== 1n || now.dev !== stat.dev ||
              now.ino !== stat.ino || now.size > 5n * 1024n * 1024n) return;
          if (!matches(fs.readFileSync(dest))) return;
          const end = fs.lstatSync(dest, { bigint: true });
          if (end.dev === now.dev && end.ino === now.ino && end.ctimeNs === now.ctimeNs &&
              end.mtimeNs === now.mtimeNs && end.size === now.size) fs.unlinkSync(dest);
        } catch { /* Keep files whose ownership cannot be established. */ }
      };
      const writeEntry = (rel: string, bytes: Buffer, oid: string) => {
        const dest = path.join(target, rel);
        ensureParentDir(path.dirname(dest));
        let stat: fs.BigIntStats;
        if (options.tryClone?.(rel, dest, oid)) {
          stat = fs.lstatSync(dest, { bigint: true });
        } else {
          const fd = fs.openSync(dest, "wx");
          let opened: fs.BigIntStats | undefined;
          try {
            try {
              stat = opened = fs.fstatSync(fd, { bigint: true });
              fs.writeFileSync(fd, bytes);
            } finally { fs.closeSync(fd); }
          } catch (err) {
            if (opened) discard(dest, opened, b =>
              b.length <= bytes.length && bytes.subarray(0, b.length).equals(b));
            throw err;
          }
        }
        writtenPaths.push({ dest, stat, oid });
        options.onFile?.(rel, oid, stat);
        files.push(rel);
      };
      if (!targetExisted) {
        fs.mkdirSync(target, { recursive: true });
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
            if (ignored?.(rel)) { skipped.push(rel); continue; }
            valid(rel);
            const bytes = this.git.blob(oid);
            writeEntry(rel, bytes, oid);
          }
        }
      } catch (err) {
        for (const { dest, stat, oid } of writtenPaths.reverse()) {
          discard(dest, stat, b => hash(b) === oid);
        }
        for (const d of createdDirs.reverse()) {
          try { fs.rmdirSync(d); } catch { /* ignore */ }
        }
        if (!targetExisted) {
          try { fs.rmdirSync(target); } catch { /* ignore */ }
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
        targetDir: fs.realpathSync(target),
      };
    });
  }
  readSnapshotTree(nodeId?: string) {
    return this.lock(() => {
      const n = this.node(nodeId);
      const tree = this.git.tree(n.sha);
      const entries: Array<{ path: string; oid: string }> = [];
      for (const [p, oid] of tree.entries()) {
        entries.push({ path: p, oid });
      }
      entries.sort((a, b) => a.path.localeCompare(b.path));
      return { nodeId: n.id, sha: n.sha, entries, skipped: [...n.skipped] };
    });
  }
  readSnapshotFile(relPath: string, nodeId?: string) {
    return this.lock(() => {
      valid(relPath);
      const n = this.node(nodeId);
      const tree = this.git.tree(n.sha);
      const oid = tree.get(relPath);
      if (!oid) return null;
      return { oid, bytes: this.git.blob(oid) };
    });
  }
  attachAlternateObjects(objectsDir: string) {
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
  dismiss(id: string) {
    return this.lock(() => {
      const l = this.state.lessons.find((l) => l.id === id);
      if (!l) throw Error("教训不存在");
      l.active = false;
      this.save();
      return l;
    });
  }
  exportLessons() {
    return this.lock(() => {
      this.node();
      const content = [
        "# ForkTrace 回滚记录",
        "",
        "以下为用户记录的现象，不代表已验证的根因。",
        "",
      ];
      for (const l of this.state.lessons.filter((l) => l.active).slice(0, 10)) {
        content.push(
          "## " + l.id + " · " + new Date(l.created).toISOString(),
          "",
          "    " + l.reason,
          "",
          ...l.files.map((p) => "    " + p),
          "",
        );
      }
      const file = path.join(this.storage, "lessons.md");
      const temp = file + "." + randomUUID();
      fs.writeFileSync(temp, content.join("\n"), { flag: "wx", mode: 0o600 });
      fs.renameSync(temp, file);
      return { file };
    });
  }
  private plan(req: Request) {
    const s = this.state,
      head = this.node(),
      undo = s.undo;
    if (req.action === "undo" && !undo) throw Error("没有可撤销的操作");
    if (req.action !== "undo" && !req.target) throw Error("请指定节点 ID");
    const src = this.node(req.action === "undo" ? undo!.id : req.target);
    const { tree, skipped } = this.git.scan();
    const source = this.git.tree(src.sha);
    if (req.action === "pick" && changes(this.git.tree(head.sha), tree).length)
      throw Error("挑取前请先保存当前修改为快照");
    let dest = source,
      branch = s.branch;
    const conflicts: string[] = [];
    if (req.action === "pick") {
      if (!src.parent || !req.files?.length)
        throw Error("请选择非根节点和文件");
      const base = this.git.tree(this.node(src.parent).sha);
      dest = new Map(tree);
      for (const p of new Set(req.files)) {
        valid(p);
        const a = base.get(p),
          b = tree.get(p),
          c = source.get(p);
        if (a === c) throw Error("来源节点没有修改 " + p);
        if (
          src.skipped.includes(p) ||
          this.node(src.parent).skipped.includes(p)
        )
          throw Error("来源快照未完整保存 " + p);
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
    } else if (req.action === "undo") branch = undo!.branch;
    else if (req.action === "branch" || req.branch) {
      branch = name(req.branch || "");
      if (Object.hasOwn(s.heads, branch)) throw Error("分支已存在");
    } else if (req.action === "checkout") {
      branch =
        Object.keys(s.heads).find((k) => s.heads[k] === src.id) ??
        "explore-" + src.id + "-" + s.revision;
      if (s.heads[branch] && s.heads[branch] !== src.id)
        throw Error("请显式创建新分支");
    }
    if (req.action === "rollback") {
      let p: NodeInfo | undefined = head;
      while (p && p.id !== src.id)
        p = p.parent ? this.node(p.parent) : undefined;
      if (!p) throw Error("只能回滚至祖先，跨分支请用 checkout");
    }
    const delta = changes(tree, dest);
    const ignored = this.git.ignored(delta.map((c) => c.path));
    for (const c of delta) {
      if (
        ignored.has(c.path) ||
        skipped.includes(c.path) ||
        (req.action !== "pick" &&
          src.skipped.some((p) => p === c.path || c.path.startsWith(p + "/")))
      )
        throw Error("受保护路径冲突 " + c.path);
      const now = this.git.read(c.path);
      if ((now && hash(now)) !== c.before) throw Error("文件已变化 " + c.path);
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
        conflicts,
      ]),
    );
    return {
      head,
      src,
      tree,
      dest,
      skipped,
      preview: { branch, changes: delta, conflicts, token },
    };
  }
  preview(req: Request) {
    return this.lock(() => this.plan(req).preview);
  }
  private apply(c: Change) {
    const p = c.path,
      full = path.join(this.root, p);
    const prev = this.git.read(p);
    if ((prev && hash(prev)) !== c.before) throw Error("检测到并发修改 " + p);
    if (!c.after) {
      fs.unlinkSync(full);
      return;
    }
    const data = this.git.blob(c.after);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    const tmp = path.join(path.dirname(full), ".ft-tmp-" + randomUUID());
    try {
      fs.writeFileSync(tmp, data, {
        flag: "wx",
        mode: prev ? fs.statSync(full).mode : 0o600,
        flush: true,
      });
      const now = this.git.read(p);
      if ((now && hash(now)) !== c.before) throw Error("写入前文件已变化 " + p);
      if (!prev) {
        fs.linkSync(tmp, full);
        fs.unlinkSync(tmp);
      } else fs.renameSync(tmp, full);
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  }
  recover() {
    return this.lock(() => {
      const raw = this.get("pending");
      if (!raw) return { recovered: false };
      const journal: Pending = JSON.parse(raw);
      for (const c of [...journal.changes].reverse()) {
        const b = this.git.read(c.path),
          actual = b && hash(b);
        if (actual === c.before) continue;
        if (actual !== c.after)
          throw Error("中断后文件已被外部修改，请手动核对 " + c.path);
        this.apply({ path: c.path, before: c.after, after: c.before });
      }
      this.save(true);
      return { recovered: true, safety: journal.safety };
    }, true);
  }
  execute(req: Request, token: string) {
    return this.lock(() => {
      const { head, src, tree, dest, skipped, preview } = this.plan(req);
      if (!token || preview.token !== token)
        throw Error("预览已失效，请重新预览");
      if (preview.conflicts.length)
        throw Error("存在冲突，未写入 " + preview.conflicts.join(", "));
      const captured = this.git.scan(true);
      if (changes(tree, captured.tree).length)
        throw Error("安全快照期间文件已变化");
      const s = this.state,
        oldBranch = s.branch;
      const safety = this.add(
        "操作前备份 · " + req.action,
        "safety",
        tree,
        skipped,
        head,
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
        throw Error("恢复结果与计划不一致，请运行 recover");
      s.branch = preview.branch;
      let n = src;
      if (req.action === "pick") {
        n = this.add(
          "挑取 " + req.files!.join(", "),
          "pick",
          dest,
          result.skipped,
          head,
          { source: src.id, files: req.files },
        );
      } else if (req.action === "undo") {
        const old = this.node(src.parent!);
        n = changes(this.git.tree(old.sha), dest).length
          ? this.add("恢复操作前现场", "restored", dest, result.skipped, old)
          : old;
      }
      if (req.action === "rollback" && req.reason?.trim()) {
        const reason = req.reason
          .trim()
          .replace(/[\r\n]+/g, " ")
          .slice(0, 400);
        const failure = changes(this.git.tree(head.sha), tree).length
          ? safety
          : head;
        s.lessons.unshift({
          id: uid(),
          from: failure.id,
          safety_node_id: safety.id,
          failure_sha: failure.sha,
          target: src.id,
          reason,
          files: preview.changes.map((c) => c.path),
          active: true,
          created: Date.now(),
        });
      }
      s.heads[s.branch] = n.id;
      s.undo = { id: safety.id, branch: oldBranch };
      this.save(true);
      return {
        node: n,
        safety: safety.id,
        branch: s.branch,
        changes: preview.changes,
      };
    });
  }
}
