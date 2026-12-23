import { DatabaseSync } from "node:sqlite";
import { randomUUID as uuid, createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ForkTrace } from "../dist/core/src/index.js";

function check(value, msg) {
  if (!value) throw Error(msg);
}
const stale = "内容已更新，请刷新页面后重试";
const text = (s, max = 60000) => {
  check(
    typeof s === "string" && s.trim() && s.length <= max,
    "请输入有效内容，最多 " + max + " 个字符",
  );
  return s.trim();
};
export const providers = {
  deepseek: {
    name: "DeepSeek",
    model: "deepseek-flash",
    key: "DEEPSEEK_API_KEY",
    url: "https://api.deepseek.com/chat/completions",
  },
  openai: {
    name: "OpenAI",
    model: "gpt-4.1-mini",
    key: "OPENAI_API_KEY",
    url: "https://api.openai.com/v1/chat/completions",
  },
  gemini: {
    name: "Gemini",
    model: "gemini-helium",
    key: "GEMINI_API_KEY",
    url: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
  },
};
export function lineage(thread, head) {
  const out = [],
    nodes = new Map(thread.messages.map((m) => [m.id, m]));
  while (head) {
    const m = nodes.get(head);
    check(m && out.length < nodes.size, "对话链损坏，已停止");
    out.push(m);
    head = m.parent;
  }
  return out.reverse();
}
const digest = (data) =>
  createHash("sha256").update(JSON.stringify(data)).digest("hex");
export class Store {
  constructor(home) {
    this.home = home;
    fs.mkdirSync(home, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path.join(home, "studio.db"));
    this.db.exec(
      "PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS positions(thread TEXT PRIMARY KEY,branch TEXT,seq INTEGER); CREATE TABLE IF NOT EXISTS threads(id TEXT PRIMARY KEY, title TEXT NOT NULL, rev INTEGER NOT NULL, updated INTEGER NOT NULL, data TEXT NOT NULL)",
    );
  }
  close() {
    this.db.close();
  }
  list() {
    return this.db
      .prepare(
        "SELECT id,title,updated FROM threads ORDER BY updated DESC,rowid DESC",
      )
      .all();
  }
  position(id) {
    return id
      ? this.db.prepare("SELECT branch FROM positions WHERE thread=?").get(id)
          ?.branch
      : this.db
          .prepare("SELECT thread FROM positions ORDER BY seq DESC LIMIT 1")
          .get()?.thread;
  }
  focus(q) {
    const { t, b } = this.selection(q);
    this.db
      .prepare(
        "INSERT OR REPLACE INTO positions SELECT ?,?,coalesce(max(seq),0)+1 FROM positions",
      )
      .run(t.id, b.id);
    return { ok: true };
  }
  importText(raw) {
    const source = text(raw, 1000000);
    let messages = [];
    if (source.startsWith("{") || source.startsWith("[")) {
      const data = JSON.parse(source);
      if (data.payload) {
        check(
          data.payload.version === "0.3" &&
            data.sha256 === digest(data.payload),
          "JSON 校验失败",
        );
        messages = data.payload.messages;
      } else messages = Array.isArray(data) ? data : data.messages;
    } else {
      for (const line of source.split(/\r?\n/)) {
        const match = line.match(
          /^(用户|我|user|助手|AI|assistant|ChatGPT|Gemini|DeepSeek|Claude)[：:]\s*(.*)$/i,
        );
        if (match) {
          const role = /^(我|用户|user)$/i.test(match[1])
            ? "user"
            : "assistant";
          messages.push({ role, content: match[2], author: match[1] });
        } else if (messages.length) messages.at(-1).content += "\n" + line;
        else throw Error("请用「用户：」或「我：」开始第一条消息");
      }
    }
    check(
      Array.isArray(messages) && messages.length && messages.length <= 1000,
      "请导入 1 至 1000 条消息",
    );
    return messages.map((m, i) => {
      check(
        m.role === (i % 2 ? "assistant" : "user"),
        "第 " + (i + 1) + " 条消息角色不符，请让用户和助手交替发言",
      );
      return {
        role: m.role,
        author: i % 2 ? text(m.author || "导入回答", 80) : "我",
        content: text(m.content, i % 2 ? 120000 : 40000),
      };
    });
  }
  create(title = "新对话", messages = []) {
    const branch = {
      id: uuid(),
      name: "主线",
      head: null,
      source: null,
      base: null,
    };
    const t = {
      id: uuid(),
      title: text(title, 80),
      rev: 1,
      branches: [branch],
      messages: [],
      project: null,
      links: [],
    };
    for (const m of messages) {
      const id = uuid();
      t.messages.push({ ...m, id, parent: branch.head, created: Date.now() });
      branch.head = id;
    }
    this.db
      .prepare("INSERT INTO threads VALUES(?,?,?,?,?)")
      .run(t.id, t.title, 1, Date.now(), JSON.stringify(t));
    return t;
  }
  get(id) {
    const row = this.db.prepare("SELECT data FROM threads WHERE id=?").get(id);
    check(row, "对话不存在");
    return JSON.parse(row.data);
  }
  save(t) {
    const rev = t.rev++;
    const r = this.db
      .prepare(
        "UPDATE threads SET title=?,rev=?,updated=?,data=? WHERE id=? AND rev=?",
      )
      .run(t.title, t.rev, Date.now(), JSON.stringify(t), t.id, rev);
    check(r.changes === 1, stale);
    return t;
  }
  selection(q) {
    const t = this.get(q.id),
      b = t.branches.find((a) => a.id === q.branch);
    check(b && b.head === q.head, stale);
    return { t, b, chain: lineage(t, b.head) };
  }
  mutate(q) {
    const { t, b, chain } = this.selection(q);
    if (q.op === "append") {
      const role = chain.at(-1)?.role === "user" ? "assistant" : "user";
      check(role === q.role, stale);
      const m = {
        id: uuid(),
        parent: b.head,
        role,
        content: text(q.content, role === "user" ? 40000 : 120000),
        author: role === "user" ? "我" : text(q.author || "手动记录", 80),
        created: Date.now(),
      };
      if (!t.messages.length && t.title === "新对话")
        t.title = m.content.replace(/\s+/g, " ").slice(0, 32);
      t.messages.push(m);
      b.head = m.id;
    } else if (q.op === "fork") {
      const point = q.at === null ? null : chain.find((m) => m.id === q.at);
      check(point !== undefined, "分叉点不在当前对话路径上");
      const name = text(q.name, 48);
      check(!t.branches.some((x) => x.name === name), "已有同名路线");
      const head = point?.id ?? null;
      const next = uuid();
      const inherited = new Set(lineage(t, head).map((m) => m.id));
      for (const x of t.links)
        if (x.routes.includes(b.id) && inherited.has(x.message))
          x.routes.push(next);
      t.branches.push({ id: next, name, head, base: head, source: b.id });
    } else if (q.op === "rename") {
      check(t.rev === q.rev, stale);
      if (q.kind === "thread") t.title = text(q.name, 80);
      else {
        const name = text(q.name, 48);
        check(
          !t.branches.some((x) => x.id !== b.id && x.name === name),
          "已有同名路线",
        );
        b.name = name;
      }
    } else throw Error("操作无效");
    return this.save(t);
  }
  // Only this list goes to providers. No thread title, siblings, project files, or lessons.
  context(q) {
    const { chain } = this.selection(q);
    return chain.map(({ role, content }) => ({ role, content }));
  }
  async ask(q, send = fetch) {
    const p = Object.hasOwn(providers, q.provider) && providers[q.provider];
    check(p && process.env[p.key], "未设置模型环境变量");
    const messages = this.context(q);
    check(messages.at(-1)?.role === "user", "请先写下问题");
    check(q.confirm === true, "请确认发送范围");
    const model = text(q.model || p.model, 80);
    check(/^[\w.:-]+$/.test(model), "模型名称无效");
    let r;
    try {
      r = await send(p.url, {
        method: "POST",
        headers: {
          Authorization: "Bearer " + process.env[p.key],
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ model, messages, stream: false }),
        signal: AbortSignal.timeout(120000),
        redirect: "error",
      });
    } catch {
      throw Error(
        "连接模型失败或超时。问题已在本地保存，可更换模型或手动录入回答。",
      );
    }
    check(
      r.ok,
      "模型请求失败 HTTP " +
        r.status +
        "，请检查模型名称、密钥或额度。问题已保留。",
    );
    const answer = (await r.json()).choices?.[0]?.message?.content;
    check(
      typeof answer === "string" && answer.trim(),
      "模型没有返回文字，问题仍已保留",
    );
    return this.mutate({
      ...q,
      op: "append",
      role: "assistant",
      content: answer,
      author: p.name + " · " + model,
    });
  }
  export(q) {
    const { t, b, chain } = this.selection(q);
    const payload = {
      version: "0.3",
      conversation_id: t.id,
      revision: t.rev,
      branch_id: b.id,
      head: b.head,
      project_id: t.project?.id ?? null,
      messages: chain.map(({ id, role, content, author }) => ({
        id,
        role,
        content,
        author,
      })),
      snapshots: t.links
        .filter(
          (x) =>
            x.routes.includes(b.id) && chain.some((m) => m.id === x.message),
        )
        .map(({ message, sha, node }) => ({ message, sha, node })),
    };
    return { payload, sha256: digest(payload) };
  }
  verify(q) {
    const expected = this.export(q),
      bundle = q.bundle;
    check(
      bundle?.payload && bundle.sha256 === digest(bundle.payload),
      "交接包校验失败",
    );
    check(bundle.sha256 === expected.sha256, "该包与当前路线或版本不一致");
    return { ok: true };
  }
  project(q) {
    const { t, b, chain } = this.selection(q);
    check(t.rev === q.rev, stale);
    if (q.op === "bind") {
      check(!t.project && q.confirm === true, "请确认首次绑定");
      const root = text(q.root, 600);
      check(
        path.isAbsolute(root) &&
          !root.startsWith("\\\\") &&
          !root.startsWith("//"),
        "请选择本地绝对路径",
      );
      const f = new ForkTrace(root, this.home);
      try {
        f.init();
        const info = f.identity();
        t.project = { id: info.project_id, path: f.root };
        return this.save(t);
      } finally {
        f.close();
      }
    }
    check(t.project, "此对话尚未绑定项目");
    const f = new ForkTrace(t.project.path, this.home);
    try {
      const info = f.identity();
      check(info.project_id === t.project.id, "项目身份不匹配，未执行操作");
      if (q.op === "project") {
        const s = f.status();
        return {
          current: s.current,
          branch: s.branch,
          rev: s.revision,
          dirty: s.dirty.length,
          skipped: s.skipped.length,
          undo: !!s.undo,
          nodes: s.nodes.map(({ id, sha, kind, label }) => ({
            id,
            sha,
            kind,
            label,
          })),
        };
      }
      if (q.op === "snapshot") {
        check(b.head && q.confirm === true, "请先选择要关联的消息");
        const n = f.checkpoint(text(q.label, 80), t.project.id);
        t.links.push({
          routes: [b.id],
          message: b.head,
          node: n.id,
          sha: n.sha,
          label: n.label,
        });
        return this.save(t);
      }
      check(["plan", "restore"].includes(q.op), "操作无效");
      const s = f.status();
      const target = s.nodes.find((n) => n.id === q.node);
      check(
        q.undo === true ||
          (target &&
            t.links.some(
              (x) =>
                x.routes.includes(b.id) &&
                x.node === target.id &&
                x.sha === target.sha &&
                chain.some((m) => m.id === x.message),
            )),
        "当前路线没有关联该快照",
      );
      const request =
        q.undo === true
          ? { action: "undo" }
          : { action: "checkout", target: q.node };
      if (q.op === "plan")
        return {
          ...f.preview(request),
          project: t.project.id,
          rev: s.revision,
        };
      check(
        q.confirm === true &&
          q.project === t.project.id &&
          s.revision === q.stateRev,
        "预览已失效，请重新确认",
      );
      const result = f.execute(request, text(q.token, 100));
      return { safety: result.safety };
    } finally {
      f.close();
    }
  }
}
