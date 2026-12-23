import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { build, sample } from "../shared/demo.mjs";
import { publish, unpublish } from "../shared/link.mjs";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ForkTrace-Shared-"));
const ft = sample(dir);
const key = "/" + randomBytes(32).toString("hex") + "/mcp";
let count = 0;
let tunnel;
const server = createServer(async (req, res) => {
  if (req.url !== key) {
    res.writeHead(404);
    res.end();
    return;
  }
  if (req.method !== "POST") {
    res.writeHead(405, { Allow: "POST" });
    res.end();
    return;
  }
  if (++count > 600) {
    res.writeHead(429);
    res.end();
    return;
  }
  let length = 0;
  const chunks = [];
  try {
    for await (const b of req) {
      length += b.length;
      if (length > 65536) {
        res.writeHead(413);
        res.end();
        return;
      }
      chunks.push(b);
    }
    const data = JSON.parse(Buffer.concat(chunks).toString());
    if (Array.isArray(data)) throw Error();
    const m = build((name, args) => {
      console.log("call", name);
      return ft.call(name, args);
    });
    const t = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    res.on("close", () => {
      void m.close();
    });
    await m.connect(t);
    console.log(
      "mcp",
      String(data.method)
        .replace(/[^a-z_/]/gi, "")
        .slice(0, 40),
    );
    await t.handleRequest(req, res, data);
  } catch {
    if (!res.headersSent) res.writeHead(400);
    res.end();
  }
});
const close = () => {
  server.close();
  if (tunnel) tunnel.kill();
  unpublish();
  ft.close();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 2 });
  process.exit();
};
process.once("SIGINT", close);
process.once("SIGTERM", close);
setTimeout(close, 3600000);
server.listen(0, "127.0.0.1", () => {
  const origin = "http://127.0.0.1:" + server.address().port;
  if (process.argv.includes("--share") || process.argv.includes("--tunnel"))
    publish(origin + key);
  if (!process.argv.includes("--tunnel")) {
    console.log(origin + key);
    return;
  }
  console.log("Expires", new Date(Date.now() + 3600000).toISOString());
  tunnel = spawn(
    path.resolve("dist/tools/cloudflared.exe"),
    ["tunnel", "--no-autoupdate", "--protocol", "http2", "--url", origin],
    { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] },
  );
  tunnel.stderr.on("data", (chunk) => {
    const line = chunk.toString();
    const host = line.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
    if (host) {
      publish(origin + key, host[0] + key);
      console.log(host[0] + key);
    }
    if (line.includes("Registered tunnel connection")) console.log("Connected");
    if (line.includes("ERR") || line.includes("failed"))
      console.log(line.replace(/https?:\/\/\S+/g, "[url]").slice(-350));
  });
  tunnel.once("exit", close);
});
