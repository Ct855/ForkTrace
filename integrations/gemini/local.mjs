import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { ForkTrace } from "../../packages/core/src/index.ts";
import { makeServer } from "../../packages/mcp-server/src/server.ts";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
const home =
  process.env.FORKTRACE_HOME ||
  path.join(
    process.env.LOCALAPPDATA || path.join(os.homedir(), ".local", "share"),
    "ForkTrace",
  );
const binding = path.join(home, "gemini-project.json");
const demo = path.join(home, "Gemini-Sample");
fs.mkdirSync(home, { recursive: true });
let project = demo;
if (fs.existsSync(binding)) {
  const config = JSON.parse(fs.readFileSync(binding, "utf8"));
  if (!path.isAbsolute(config.workspace))
    throw Error("workspace 必须是已初始化项目的绝对路径");
  project = config.workspace;
} else if (!fs.existsSync(demo)) {
  fs.mkdirSync(demo);
  const sample = new ForkTrace(demo, home);
  try {
    const put = (file, content) =>
      fs.writeFileSync(path.join(demo, file), content + "\n", { flag: "wx" });
    put(
      "auth.js",
      'export const allowed = (url, token) => url === "/login" || Boolean(token);',
    );
    put("login.js", 'export const title = "登录";');
    const start = sample.init();
    fs.writeFileSync(
      path.join(demo, "auth.js"),
      "export const allowed = (url, token) => Boolean(token);\n",
    );
    fs.writeFileSync(
      path.join(demo, "login.js"),
      'export const title = "欢迎回来";\n',
    );
    sample.checkpoint("登录文案更新，匿名访问失败");
    const req = {
      action: "rollback",
      target: start.id,
      branch: "fix-login",
      reason: "匿名访问 /login 被拒绝。调整鉴权后要测试公共路由。",
    };
    sample.execute(req, sample.preview(req).token);
  } finally {
    sample.close();
  }
}
const ft = new ForkTrace(project, home);
ft.status();
const server = makeServer(ft);
await server.connect(new StdioServerTransport());
