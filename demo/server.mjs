import http from "node:http";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { ForkTrace } from "../dist/core/src/index.js";
const page = fs.readFileSync(new URL("index.html", import.meta.url));
const key = "/" + randomUUID() + "/";
const demoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ForkTrace-lab-"));
const project = path.join(demoRoot, "auth-demo");
fs.mkdirSync(project);
const put = (name, text) =>
  fs.writeFileSync(path.join(project, name), text + "\n");
const get = (name) => fs.readFileSync(path.join(project, name), "utf8");
const baseAuth =
  'export function allow(route, token) {\n  return route === "/login" || !!token;\n}';
const goodAuth =
  'export function allow(route, token) {\n  const isPublic = route === "/login";\n  return isPublic || Boolean(token);\n}';
const badAuth =
  "export function allow(route, token) {\n  return Boolean(token);\n}";
const plain = 'export const login = {\n  title: "登录",\n  submit: "确认"\n};';
const pretty =
  'export const login = {\n  title: "欢迎回来",\n  submit: "登录账户",\n  hint: "请使用你的工作邮箱"\n};';
const ft = new ForkTrace(project, demoRoot);
put("auth.js", baseAuth);
put("login.js", plain);
const root = ft.init();
put("routes.js", 'export const publicRoutes = ["/login"];');
const start = ft.checkpoint("接入登录页面");
put("auth.js", badAuth);
put("login.js", pretty);
const bad = ft.checkpoint("收紧鉴权，改进登录文案");
let stage = 0,
  serial = 0,
  selected = "login.js";
const rollback = () => ({
  action: "rollback",
  target: start.id,
  branch: "fix-login-" + (serial + 1),
  reason:
    "匿名访问 /login 返回 401。调整鉴权时要保留公共路由，并重跑匿名登录测试。",
});
const pick = { action: "pick", target: bad.id, files: ["login.js"] };
const run = (r) => ft.execute(r, ft.preview(r).token);
function step() {
  if (stage === 0) {
    run(rollback());
    serial++;
  } else if (stage === 1) {
    put("auth.js", goodAuth);
    ft.checkpoint("为公共路由保留匿名访问");
  } else if (stage === 2) run(pick);
  else if (stage === 3) {
    run({ action: "undo" });
    stage = 2;
    return;
  }
  stage++;
}
step();
step();
async function state() {
  const status = ft.status();
  const auth = get("auth.js");
  if (![baseAuth, badAuth, goodAuth].includes(auth.trim()))
    throw Error("示例代码已被外部更改，请重开演示");
  const { allow } = await import(
    "data:text/javascript," + encodeURIComponent(auth)
  );
  const nodes = status.nodes.filter((n) => n.kind !== "safety").slice(0, 3);
  if (stage >= 2)
    nodes.push(
      ...status.nodes.filter(
        (n) =>
          n.branch === status.branch &&
          n.kind !== "safety" &&
          n.kind !== "pick",
      ),
    );
  if (stage === 3)
    nodes.push(status.nodes.find((n) => n.id === status.current));
  return {
    stage,
    branch: status.branch,
    nodes,
    current: status.current,
    backup: status.nodes.filter((n) => n.kind === "safety").length,
    lesson: stage === 0 ? null : status.lessons[0],
    tests: [
      allow("/login", ""),
      !allow("/account", ""),
      allow("/account", "demo"),
    ],
    files: { "login.js": get("login.js"), "auth.js": auth },
    source: { "login.js": pretty, "auth.js": badAuth },
    diff: ft.diff(start.id, status.current),
  };
}
let busy = false,
  url;
const app = http.createServer(async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; frame-ancestors 'none'",
  );
  const end = (code, data) => {
    res.writeHead(code, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(data));
  };
  if (req.headers.host !== url.host || !req.url.startsWith(key))
    return end(404, {});
  const action = req.url.slice(key.length);
  if (!action && req.method === "GET") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(page);
    return;
  }
  if (
    req.method !== "POST" ||
    req.headers.origin !== url.origin ||
    req.headers["x-demo"] !== "1"
  )
    return end(403, {});
  if (busy) return end(409, { error: "演示正在执行，请稍候" });
  busy = true;
  try {
    if (action === "replay") {
      run({ action: "checkout", target: bad.id });
      stage = 0;
    } else if (action === "next-" + stage) step();
    else if (action !== "state") throw Error("状态已更新，请刷新页面");
    end(200, await state());
  } catch (e) {
    end(400, { error: e.message });
  } finally {
    busy = false;
  }
});
app.listen(0, "127.0.0.1", () => {
  url = new URL("http://127.0.0.1:" + app.address().port + key);
  console.log(url.href);
  if (process.argv.includes("--open"))
    spawn("explorer.exe", [url.href], {
      windowsHide: true,
      detached: true,
      stdio: "ignore",
    }).unref();
});
function cleanup() {
  ft.close();
  fs.rmSync(demoRoot, { recursive: true, force: true, maxRetries: 3 });
}
process.on("exit", cleanup);
process.once("SIGINT", () => process.exit(0));
process.once("SIGTERM", () => process.exit(0));
