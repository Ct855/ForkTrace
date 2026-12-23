import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";

export type Tree = Map<string, string>;
export const hash = (b: Buffer) =>
  createHash("sha1")
    .update("blob " + b.length + "\0")
    .update(b)
    .digest("hex");
const excluded =
  /^(?:\.git|\.forktrace|node_modules|dist|build|\.venv|__pycache__|\.DS_Store|\.cursor|\.ssh|\.aws|\.gnupg|\.idea|\.vscode|AGENTS\.md|\.cursorrules|\.env.*|\.npmrc|\.netrc|id_(?:rsa|ed25519|ecdsa).*|.*(?:credentials|service[-_]?account|secret).*|.*\.(?:key|pem|pfx|p12|db|sqlite\d?|bak|log)|\.ft-tmp-.*)$/i;
export function valid(p: string) {
  if (
    !p ||
    /[\x00-\x1f\\:]/.test(p) ||
    p
      .split("/")
      .some(
        (s) =>
          !s ||
          s === "." ||
          s === ".." ||
          /[. ]$/.test(s) ||
          excluded.test(s) ||
          /^(con|com\d|lpt\d|aux|nul|prn)(\.|$)/i.test(s),
      )
  )
    throw Error("不支持或受保护的路径 " + p);
}
const sizeLimit = 5 * 1024 * 1024;
export class Shadow {
  dir: string;
  env: NodeJS.ProcessEnv;
  constructor(
    public root: string,
    public storage: string,
    private readonly ignoreFactory?: (root: string) => (rel: string) => boolean,
  ) {
    this.dir = path.join(storage, "shadow.git");
    this.env = Object.fromEntries(
      Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)),
    );
    Object.assign(this.env, {
      GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
      GIT_AUTHOR_NAME: "ForkTrace",
      GIT_AUTHOR_EMAIL: "local@forktrace.dev",
      GIT_COMMITTER_NAME: "ForkTrace",
      GIT_COMMITTER_EMAIL: "local@forktrace.dev",
    });
    if (!fs.existsSync(this.dir))
      this.run(["init", "-q", "--bare", "--object-format=sha1", this.dir]);
    Object.assign(this.env, {
      GIT_DIR: this.dir,
      GIT_WORK_TREE: root,
      GIT_INDEX_FILE: path.join(storage, "capture-index"),
    });
  }
  attachAlternate(objectsDir: string) {
    if (!objectsDir) return;
    const target = fs.realpathSync(objectsDir);
    const infoDir = path.join(this.dir, "objects", "info");
    fs.mkdirSync(infoDir, { recursive: true });
    const altFile = path.join(infoDir, "alternates");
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
  repack() {
    this.run(["repack", "-a", "-d", "-q", "--window=20", "--depth=10"]);
  }
  run(args: string[], input?: Buffer | string, allowed = [0]) {
    const r = spawnSync(
      "git",
      [
        "-c",
        "gc.auto=0",
        "-c",
        "core.longpaths=true",
        "-c",
        "core.hooksPath=" + path.join(this.storage, "disabled-hooks"),
        ...args,
      ],
      {
        cwd: this.root,
        windowsHide: true,
        input,
        env: this.env,
        maxBuffer: 64 * 1024 * 1024,
      },
    );
    if (r.error) throw r.error;
    if (!allowed.includes(r.status ?? -1))
      throw Error("git " + args[0] + " " + r.stderr.toString().slice(0, 500));
    return r.stdout;
  }
  str(...args: string[]) {
    return this.run(args).toString().trim();
  }
  ignored(paths: string[]) {
    if (!paths.length) return new Set<string>();
    return new Set(
      this.run(
        ["check-ignore", "--no-index", "-z", "--stdin"],
        paths.join("\0") + "\0",
        [0, 1],
      )
        .toString()
        .split("\0")
        .filter(Boolean),
    );
  }
  // Re-check each path before writes. Never traverse a symlink or nested repo.
  read(p: string): Buffer | undefined {
    valid(p);
    let file = this.root;
    const parts = p.split("/");
    for (const [i, part] of parts.entries()) {
      file = path.join(file, part);
      const st = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!st) return;
      if (st.isSymbolicLink()) throw Error("链接路径 " + p);
      if (i < parts.length - 1) {
        if (!st.isDirectory() || fs.existsSync(path.join(file, ".git")))
          throw Error("路径冲突 " + p);
      } else {
        if (!st.isFile() || st.size > sizeLimit || st.nlink > 1)
          throw Error("受保护文件 " + p);
        return fs.readFileSync(file);
      }
    }
  }
  scan(save = false) {
    const skipped: string[] = [],
      paths: string[] = [],
      tree: Tree = new Map();
    const excludedByProject = this.ignoreFactory?.(this.root);
    const walk = (dir: string) => {
      for (const d of fs.readdirSync(path.join(this.root, dir), {
        withFileTypes: true,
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
    const pending: string[] = [];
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
      if (!bytes) throw Error("扫描时文件已变动 " + p);
      const oid = hash(bytes);
      if (
        save &&
        !fs.existsSync(
          path.join(this.dir, "objects", oid.slice(0, 2), oid.slice(2)),
        )
      ) {
        pending.push(p);
      }
      tree.set(p, oid);
    }
    // Deduplicate against packfiles and shared CAS alternates in one batch call.
    let toWrite = pending;
    if (pending.length) {
      const checkInput = pending.map((p) => tree.get(p) + "\n").join("");
      const checkOut = this.run(
        ["cat-file", "--batch-check=%(objecttype)"],
        checkInput,
        [0],
      )
        .toString()
        .trim()
        .split(/\r?\n/);
      toWrite = pending.filter((_, i) => checkOut[i] !== "blob");
    }
    // One Git process per batch. Reconcile the bytes Git read with the scanner.
    if (toWrite.length) {
      const oids = this.run(
        ["hash-object", "--no-filters", "-w", "--stdin-paths"],
        toWrite.map((p) => "./" + p + "\n").join(""),
      )
        .toString()
        .trim()
        .split("\n");
      if (toWrite.some((p, i) => oids[i] !== tree.get(p)))
        throw Error("写入快照期间内容已变动，请重试");
    }
    return { tree, skipped };
  }
  commit(id: string, tree: Tree, label: string, parent?: string) {
    this.run(["read-tree", "--empty"]);
    if (tree.size)
      this.run(
        ["update-index", "-z", "--index-info"],
        [...tree].map(([p, oid]) => "100644 " + oid + "\t" + p + "\0").join(""),
      );
    const t = this.str("write-tree");
    const sha = this.run(
      ["commit-tree", t, ...(parent ? ["-p", parent] : [])],
      label + "\n",
    )
      .toString()
      .trim();
    this.run(["update-ref", "refs/forktrace/nodes/" + id, sha]);
    return sha;
  }
  tree(sha: string) {
    const ret: Tree = new Map();
    for (const row of this.run(["ls-tree", "-rz", sha])
      .toString()
      .split("\0")
      .filter(Boolean)) {
      const [info, p] = row.split("\t");
      valid(p);
      ret.set(p, info.split(" ")[2]);
    }
    return ret;
  }
  blob(oid: string) {
    if (!/^[a-f0-9]{40}$/.test(oid)) throw Error("无效对象 ID");
    const b = this.run(["cat-file", "blob", oid]);
    if (hash(b) !== oid) throw Error("对象损坏");
    return b;
  }
  // merge-file works only on three regular text files; conflicts never touch the workspace.
  merge(base: string, ours: string, theirs: string) {
    const dir = fs.mkdtempSync(path.join(tmpdir(), "ft-merge-"));
    try {
      const files = [ours, base, theirs].map((o, i) => {
        const b = this.blob(o);
        if (b.includes(0)) throw Error("二进制文件需要手动合并");
        const f = path.join(dir, String(i));
        fs.writeFileSync(f, b);
        return f;
      });
      const r = spawnSync("git", ["merge-file", "-p", ...files], {
        windowsHide: true,
        env: this.env,
        maxBuffer: 16 * 1024 * 1024,
      });
      if (r.status !== 0 || r.stdout.length > sizeLimit)
        throw Error("文件冲突");
      return this.run(["hash-object", "-w", "--stdin"], r.stdout)
        .toString()
        .trim();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}
