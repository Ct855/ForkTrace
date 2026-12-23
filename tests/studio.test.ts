import { test, expect, vi } from "vitest";
import { Store } from "../studio/store.mjs";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { ForkTrace } from "../packages/core/src/index.js";
import { execFileSync } from "node:child_process";
function setup() {
  const home = fs.mkdtempSync(path.join(tmpdir(), "studio-test-"));
  let db = new Store(home),
    t = db.create();
  let bid = t.branches[0].id;
  const query = () => ({
    id: t.id,
    rev: t.rev,
    branch: bid,
    head: t.branches.find((b) => b.id === bid).head,
  });
  const mutate = (data) => {
    t = db.mutate({ ...query(), ...data });
    return t;
  };
  const append = (role: string, content: string) =>
    mutate({ op: "append", role, content }).branches.find((b) => b.id === bid)
      .head;
  const fork = (at: string | null, name: string) => {
    bid = mutate({ op: "fork", at, name }).branches.at(-1).id;
    return bid;
  };
  const project = (data) => {
    const r = db.project({ ...query(), ...data });
    if (r.branches) t = r;
    return r;
  };
  return {
    home,
    query,
    append,
    fork,
    project,
    get db() {
      return db;
    },
    switch(id) {
      bid = id;
    },
    restart() {
      db.close();
      db = new Store(home);
      t = db.get(t.id);
    },
    cleanup() {
      db.close();
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 2 });
    },
  };
}
test("重答、改问、追问保持父链隔离，校验包不含兄弟节点", async () => {
  const x = setup();
  try {
    const a = x.query().branch;
    const common = x.append("user", "问题");
    const secret = randomUUID();
    const old = x.append("assistant", secret);
    x.append("user", "后续专属问题");
    x.append("assistant", "后续专属回答");
    const branch = x.fork(common, "同题重答");
    const q = x.query();
    expect(x.db.context(q)).toEqual([{ role: "user", content: "问题" }]);
    vi.stubEnv("DEEPSEEK_API_KEY", "test-only");
    let body;
    const updated = await x.db.ask(
      { ...q, provider: "deepseek", confirm: true },
      async (_, opts) => {
        body = JSON.parse(opts.body);
        return {
          ok: true,
          json: async () => ({
            choices: [{ message: { content: "独立回答" } }],
          }),
        };
      },
    );
    expect(body.messages).toEqual([{ role: "user", content: "问题" }]);
    x.restart();
    x.append("user", "追问");
    const bundle = x.db.export(x.query());
    expect(JSON.stringify(bundle)).not.toContain(secret);
    expect(x.db.verify({ ...x.query(), bundle })).toEqual({ ok: true });
    bundle.payload.messages[0].content = "tamper";
    expect(() => x.db.verify({ ...x.query(), bundle })).toThrow("校验失败");
    expect(() =>
      x.db.mutate({
        ...q,
        op: "append",
        role: "assistant",
        content: "迟到的回答",
      }),
    ).toThrow("刷新");
    expect(() => x.fork(old, "非法跳转")).toThrow("分叉点");
    x.switch(a);
    x.fork(old, "从回答分叉");
    expect(x.db.context(x.query()).map((m) => m.content)).toEqual([
      "问题",
      secret,
    ]);
    x.fork(null, "完全改写");
    x.append("user", "新问题");
    expect(x.db.context(x.query())).toEqual([
      { role: "user", content: "新问题" },
    ]);
    x.switch(branch);
    x.restart();
    expect(x.db.context(x.query()).map((m) => m.content)).toEqual([
      "问题",
      "独立回答",
      "追问",
    ]);
  } finally {
    vi.unstubAllEnvs();
    x.cleanup();
  }
});
test("绑定项目、切对话不改磁盘、拒绝旧预览、恢复与撤销", () => {
  const x = setup();
  try {
    const repo = path.join(x.home, "repo");
    fs.mkdirSync(repo);
    execFileSync("git", ["init", "-q"], { cwd: repo });
    const file = path.join(repo, "sample.txt");
    fs.writeFileSync(file, "old");
    const q = x.append("user", "start");
    const bound = x.project({ op: "bind", root: repo, confirm: true });
    const snap = x.project({ op: "snapshot", label: "capture", confirm: true })
      .links[0];
    fs.writeFileSync(file, "new");
    x.append("assistant", "change");
    x.fork(q, "B");
    x.restart();
    expect(x.db.export(x.query()).payload.project_id).toBe(bound.project.id);
    expect(fs.readFileSync(file, "utf8")).toBe("new");
    const preview = () => x.project({ op: "plan", node: snap.node });
    const apply = (p) =>
      x.project({
        op: "restore",
        node: snap.node,
        token: p.token,
        stateRev: p.rev,
        project: p.project,
        confirm: true,
      });
    const p = preview();
    fs.writeFileSync(file, "concurrent");
    expect(() => apply(p)).toThrow(/失效/);
    expect(fs.readFileSync(file, "utf8")).toBe("concurrent");
    apply(preview());
    expect(fs.readFileSync(file, "utf8")).toBe("old");
    const undo = x.project({ op: "plan", undo: true });
    x.project({
      op: "restore",
      undo: true,
      token: undo.token,
      stateRev: undo.rev,
      project: undo.project,
      confirm: true,
    });
    expect(fs.readFileSync(file, "utf8")).toBe("concurrent");
  } finally {
    x.cleanup();
  }
}, 60000);
test("失败教训分别定位已保存的实验与未保存的现场", () => {
  const x = setup(),
    repo = path.join(x.home, "repo");
  fs.mkdirSync(repo);
  const f = new ForkTrace(repo, x.home);
  try {
    const file = path.join(repo, "a");
    fs.writeFileSync(file, "old");
    const root = f.init();
    for (const saved of [true, false]) {
      fs.writeFileSync(file, randomUUID());
      const failure = saved ? f.checkpoint("bad") : null;
      const req = {
        action: "rollback" as const,
        target: root.id,
        reason: randomUUID(),
      };
      const r = f.execute(req, f.preview(req).token);
      const l = f.status().lessons[0];
      expect(l.from).toBe(failure?.id ?? r.safety);
      expect(l.safety_node_id).toBe(r.safety);
      expect(
        f.preview({ action: "pick", target: l.from, files: ["a"] }).changes,
      ).toHaveLength(1);
    }
  } finally {
    f.close();
    x.cleanup();
  }
}, 60000);

test("导入只复制当前路线文字，进程重启后定位上次分支", () => {
  const x = setup();
  try {
    const messages = x.db.importText("用户：Q1\nGemini：A1\n用户：Q2");
    expect(messages.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
    expect(() => x.db.importText("用户：a\n用户：b")).toThrow("角色");
    const q = x.append("user", "Q1");
    x.append("assistant", "原回答");
    const id = x.fork(q, "重答");
    x.append("assistant", "独立答案");
    x.db.focus(x.query());
    const data = x.db.export(x.query());
    x.restart();
    expect(x.db.position(x.db.position())).toBe(id);
    const imported = x.db.create(
      "新对话",
      x.db.importText(JSON.stringify(data)),
    );
    expect(imported.project).toBeNull();
    expect(imported.messages.map((m) => m.content)).toEqual(["Q1", "独立答案"]);
    expect(imported.messages[0].id).not.toEqual(q);
  } finally {
    x.cleanup();
  }
});
