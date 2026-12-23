import { test, expect, beforeEach, afterEach, vi } from "vitest";
import { ForkTrace, type Request } from "../packages/core/src/index.js";
import * as fs from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
let base: string, dir: string, ft: ForkTrace;
const put = (p: string, b: string | Buffer) =>
  fs.writeFileSync(path.join(dir, p), b);
const get = (p: string) => fs.readFileSync(path.join(dir, p), "utf8");
const run = (r: Request) => ft.execute(r, ft.preview(r).token);
const git = (...args: string[]) =>
  execFileSync("git", args, { cwd: dir, windowsHide: true }).toString();
beforeEach(() => {
  base = fs.mkdtempSync(path.join(tmpdir(), "forktrace-test-"));
  dir = path.join(base, "测试 project");
  fs.mkdirSync(dir);
  ft = new ForkTrace(dir, base);
}, 30000);
afterEach(() => {
  vi.restoreAllMocks();
  ft.close();
  fs.rmSync(base, { recursive: true, force: true });
});
test("真实仓库、暂存区、跨分支挑取、撤销、gc 持久性", () => {
  git("init", "-q");
  put("a", "1");
  put("b", "1");
  git("add", "-A");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@local",
    "commit",
    "-qm",
    "base",
  );
  put("a", "staged");
  git("add", "a");
  put("a", "1");
  const status = git("status", "--short"),
    index = git("ls-files", "-s"),
    head = git("rev-parse", "HEAD");
  const root = ft.init();
  put("a", "bad");
  put("b", "2");
  const bad = ft.checkpoint("失败版本");
  git("--git-dir=" + path.join(ft.storage, "shadow.git"), "gc", "--prune=now");
  expect(ft.doctor().verified).toBe(2);
  run({
    action: "rollback",
    target: root.id,
    branch: "替代方案",
    reason: "401",
  });
  expect([get("a"), get("b")]).toEqual(["1", "1"]);
  expect(git("status", "--short")).toBe(status);
  expect(git("ls-files", "-s")).toBe(index);
  expect(git("rev-parse", "HEAD")).toBe(head);
  put("c", "new");
  const good = ft.checkpoint("修复");
  const pick = run({ action: "pick", target: bad.id, files: ["b"] });
  expect([get("a"), get("b"), get("c")]).toEqual(["1", "2", "new"]);
  expect(pick.node.parent).toBe(good.id);
  expect(pick.node.source).toBe(bad.id);
  expect(ft.status().heads.main).toBe(bad.id);
  run({ action: "undo" });
  expect(get("b")).toBe("1");
  expect(ft.status().lessons[0].reason).toBe("401");
  expect(fs.readFileSync(ft.exportLessons().file, "utf8")).toContain("401");
}, 60000);
test("预览过期、未保存改动、删除与新增、忽略文件、敏感文件", () => {
  put(".env", "xxx");
  put(".gitignore", "ignored.txt\n");
  put("ignored.txt", "ignore");
  put("中文 file", "ok\r\n");
  const root = ft.init();
  expect(root.skipped).toEqual(expect.arrayContaining([".env", "ignored.txt"]));
  const req = { action: "rollback", target: root.id } as const;
  const plan = ft.preview(req);
  put("added", "new");
  fs.unlinkSync(path.join(dir, "中文 file"));
  expect(() => ft.execute(req, plan.token)).toThrow(/预览/);
  run(req);
  expect(get("中文 file")).toBe("ok\r\n");
  expect(get(".env")).toBe("xxx");
  expect(get("ignored.txt")).toBe("ignore");
  run({ action: "undo" });
  expect(get("added")).toBe("new");
}, 30000);
test("保护大文件和越界路径", () => {
  put("a", "tiny");
  const root = ft.init();
  put("a", Buffer.alloc(6291456));
  expect(ft.checkpoint("large").skipped).toContain("a");
  expect(() => ft.preview({ action: "rollback", target: root.id })).toThrow(
    /保护/,
  );
  expect(() =>
    ft.preview({
      action: "pick",
      target: ft.status().current,
      files: ["../a"],
    }),
  ).toThrow(/路径/);
  expect(fs.statSync(path.join(dir, "a")).size).toBe(6291456);
}, 30000);
test("故障注入：第一次文件写入后中断，重开服务撤回", () => {
  put("a", "0");
  put("b", "0");
  const root = ft.init();
  put("a", "1");
  put("b", "1");
  const method = (ft as any).apply.bind(ft);
  vi.spyOn(ft as any, "apply").mockImplementationOnce((c) => {
    method(c);
    throw Error("故障");
  });
  expect(() => run({ action: "rollback", target: root.id })).toThrow(/故障/);
  ft.close();
  ft = new ForkTrace(dir, base);
  expect(() => ft.status()).toThrow(/recover/);
  expect(ft.recover().recovered).toBe(true);
  expect([get("a"), get("b")]).toEqual(["1", "1"]);
}, 30000);
test("三方合并与冲突拒绝", () => {
  put("a", "1\n2\n3\n4\n5\n");
  const root = ft.init();
  put("a", "first\n2\n3\n4\n5\n");
  const src = ft.checkpoint("source");
  run({ action: "branch", target: root.id, branch: "new" });
  put("a", "1\n2\n3\n4\nlast\n");
  ft.checkpoint("ours");
  const pick: Request = { action: "pick", target: src.id, files: ["a"] };
  run(pick);
  expect(get("a")).toBe("first\n2\n3\n4\nlast\n");
  put("a", "conflict\n2\n3\n4\n5\n");
  ft.checkpoint("conflict");
  expect(ft.preview(pick).conflicts).toEqual(["a"]);
  expect(() => run(pick)).toThrow(/冲突/);
  expect(get("a")).toContain("conflict");
}, 30000);

test("目录联接保护，外部文件保持不变", () => {
  const sub = path.join(dir, "lib");
  fs.mkdirSync(sub);
  put("lib/a", "base");
  const root = ft.init();
  const external = path.join(base, "outside");
  fs.renameSync(sub, external);
  fs.writeFileSync(path.join(external, "a"), "external");
  fs.symlinkSync(external, sub, "junction");
  expect(() => ft.preview({ action: "rollback", target: root.id })).toThrow();
  expect(get("lib/a")).toBe("external");
}, 30000);
test("批量保存 500 个文件及跨进程串行化", async () => {
  for (let i = 0; i < 500; i++) put("file " + i + ".txt", "内容 " + i);
  const now = Date.now();
  ft.init();
  console.log("500 文件首次快照耗时 ms", Date.now() - now);
  const exec = (await import("node:util")).promisify(
    (await import("node:child_process")).execFile,
  );
  const worker = `
    import { ForkTrace } from "./packages/dsh-plugin/lib/core.bundle.mjs";
    const ft = new ForkTrace(process.argv[1], process.argv[2]);
    try { ft.checkpoint(process.argv[3]); } finally { ft.close(); }
  `;
  await Promise.all(
    ["one", "two"].map((label) =>
      exec(
        process.execPath,
        ["--input-type=module", "-e", worker, dir, base, label],
        { windowsHide: true },
      ),
    ),
  );
  const s = ft.status();
  expect(s.nodes.length).toBe(3);
  expect(s.nodes[2].parent).toBe(s.nodes[1].id);
  expect(s.dirty).toEqual([]);
}, 30000);
