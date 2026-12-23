import fs from "node:fs";
import { active } from "./link.mjs";
const cfg = active();
if (
  !cfg?.remote ||
  !/^https:\/\/[a-z0-9-]+\.trycloudflare\.com\/[a-f0-9]{64}\/mcp$/.test(
    cfg.remote,
  ) ||
  new URL(cfg.remote).pathname !== new URL(cfg.local).pathname
) {
  console.error(
    "当前没有有效的共享 HTTPS 地址，请先启动 ForkTrace-Gemini.cmd 并等到 Connected。",
  );
  process.exit(1);
}
if (process.argv.includes("--check"))
  console.log("有效至", new Date(cfg.expires).toLocaleString());
else console.log(cfg.remote);
