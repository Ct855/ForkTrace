import fs from "node:fs";
import path from "node:path";
import { ForkTrace } from "../../dist/core/src/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
export function sample(dir, persistent = false) {
  const repo = path.join(dir, "example");
  const fresh = !persistent || !fs.existsSync(path.join(dir, "ready"));
  fs.mkdirSync(repo, { recursive: true });
  const ft = new ForkTrace(repo, dir);
  if (fresh) {
    const write = (file, text) =>
      fs.writeFileSync(path.join(repo, file), text + "\n");

    write(
      "auth.js",
      'export const allow = (url, token) => url === "/login" || !!token;',
    );
    write("login.js", 'export const title = "登录";');
    const root = ft.init();
    write("auth.js", "export const allow = (url, token) => !!token;");
    write("login.js", 'export const title = "欢迎回来";');
    const bad = ft.checkpoint("试验一：登录文案更新，但匿名访问失败");
    const apply = (req) => ft.execute(req, ft.preview(req).token);
    apply({
      action: "rollback",
      target: root.id,
      branch: "fix-login",
      reason:
        "匿名访问 /login 返回 401。更改鉴权时保留公共路由并验证匿名登录。",
    });

    if (persistent) fs.writeFileSync(path.join(dir, "ready"), "v1");
  }
  const { nodes } = ft.status();
  const root = nodes[0],
    bad = nodes[1];
  const pick = { action: "pick", target: bad.id, files: ["login.js"] };
  let writes = 0;
  const status = () => {
    const s = ft.status();
    return {
      project: "ForkTrace sample only",
      branch: s.branch,
      current: s.current,
      nodes: s.nodes
        .filter((n) => n.kind !== "safety")
        .slice(-8)
        .map(({ id, label, parent, source }) => ({
          id,
          label,
          parent,
          source,
        })),
      picked: s.nodes.find((n) => n.id === s.current)?.kind === "pick",
      login: fs.readFileSync(path.join(repo, "login.js"), "utf8").trim(),
      auth: fs.readFileSync(path.join(repo, "auth.js"), "utf8").trim(),
    };
  };

  const actions = {
    status,
    get_lessons: () => ft.status().lessons,
    diff: () => ({ diff: ft.diff(root.id, bad.id) }),
    preview: () => {
      const req = status().picked ? { action: "undo" } : pick;
      return { action: req.action, ...ft.preview(req) };
    },
    apply: ({ token }) => {
      if (writes >= 30) throw Error();
      ft.execute(status().picked ? { action: "undo" } : pick, token);
      writes++;
      return status();
    },
  };
  return { call: (name, args) => actions[name](args), close: () => ft.close() };
}
export function build(call) {
  const m = new McpServer({ name: "ForkTrace", version: "0.2.0" });
  function tool(name, description, inputSchema, readonly = true) {
    m.registerTool(
      "forktrace_" + name,
      {
        description,
        inputSchema,
        annotations: {
          readOnlyHint: readonly,
          destructiveHint: !readonly,
          openWorldHint: false,
        },
      },
      async (args) => {
        try {
          const data = await call(name, args);

          return { content: [{ type: "text", text: JSON.stringify(data) }] };
        } catch {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: "Sample operation failed. Refresh status and preview again.",
              },
            ],
          };
        }
      },
    );
  }

  tool(
    "status",
    "Read current branch, files and snapshot ID for the isolated ForkTrace login demo. Check the workspace mode before comparing across clients.",
    {},
  );
  tool(
    "get_lessons",
    "Read the recorded login rollback lesson in the demo.",
    {},
  );
  tool("diff", "Read the changes in the failed login experiment.", {});
  tool(
    "preview",
    "Preview picking login.js or undoing the pick. Returns a token, no files changed.",
    {},
  );
  tool(
    "apply",
    "After explicit user confirmation, apply a preview token in this disposable demo only.",
    { token: z.string().length(64) },
    false,
  );
  return m;
}
