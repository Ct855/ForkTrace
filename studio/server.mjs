import http from "node:http";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import { Store, providers } from "./store.mjs";
const home =
  process.env.FORKTRACE_HOME ||
  path.join(
    process.env.LOCALAPPDATA || path.join(os.homedir(), ".local", "share"),
    "ForkTrace",
  );
const db = new Store(home);
const secret = "/" + randomBytes(24).toString("hex") + "/";
const files = {
  "index.html": "text/html",
  "app.js": "text/javascript",
  "style.css": "text/css",
};
const site = http.createServer(async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  );
  const send = (code, result) => {
    res.writeHead(code, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(result));
  };
  const host = "127.0.0.1:" + site.address().port;
  if (req.headers.host !== host || !req.url.startsWith(secret))
    return send(404, {});
  const name = req.url.slice(secret.length) || "index.html";
  if (req.method === "GET" && Object.hasOwn(files, name)) {
    res.writeHead(200, { "Content-Type": files[name] + "; charset=utf-8" });
    res.end(readFileSync(new URL(name, import.meta.url)));
    return;
  }
  if (
    name !== "api" ||
    req.method !== "POST" ||
    req.headers.origin !== "http://" + host ||
    req.headers["x-forktrace"] !== "1"
  )
    return send(403, {});
  try {
    let size = 0;
    const chunks = [];
    for await (const data of req) {
      size += data.length;
      if (size > 8000000) throw Error("请求过大");
      chunks.push(data);
    }
    const q = JSON.parse(Buffer.concat(chunks).toString());
    let result;
    switch (q.op) {
      case "start":
      case "load": {
        const list = db.list();
        const t = q.id
          ? db.get(q.id)
          : list.length
            ? db.get(db.position() || list[0].id)
            : db.create();
        result = {
          t,
          list: db.list(),
          position: db.position(t.id),
          models: Object.entries(providers).map(([id, p]) => ({
            id,
            name: p.name,
            key: p.key,
            model: p.model,
            enabled: !!process.env[p.key],
          })),
        };
        break;
      }
      case "focus":
        result = db.focus(q);
        break;
      case "import": {
        const messages = db.importText(q.text);
        result =
          q.confirm === true
            ? db.create(
                messages[0].content.replace(/\s+/g, " ").slice(0, 32),
                messages,
              )
            : messages;
        break;
      }
      case "new":
        result = db.create();
        break;
      case "append":
      case "fork":
      case "rename":
        result = db.mutate(q);
        break;
      case "ask":
        result = await db.ask(q);
        break;
      case "export":
        result = db.export(q);
        break;
      case "verify":
        result = db.verify(q);
        break;
      case "bind":
      case "project":
      case "snapshot":
      case "plan":
      case "restore":
        result = db.project(q);
        break;
      case "quit":
        send(200, { ok: true });
        site.close();
        return;
      default:
        throw Error("操作无效");
    }
    send(200, result);
  } catch (e) {
    send(400, { error: e.message?.slice(0, 500) || "操作失败" });
  }
});
site.on("close", () => db.close());
site.listen(0, "127.0.0.1", () => {
  const url = "http://127.0.0.1:" + site.address().port + secret;
  console.log(url);
  if (process.argv.includes("--open"))
    spawn("explorer.exe", [url], {
      windowsHide: true,
      detached: true,
      stdio: "ignore",
    }).unref();
});
