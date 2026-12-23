import { build } from "esbuild";
import fs from "node:fs";
import path from "node:path";
const out = path.resolve("dist/forktrace");
fs.mkdirSync(out, { recursive: true });
await build({
  entryPoints: ["integrations/gemini/local.mjs"],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  banner: {
    js: "import {createRequire as makeRequire} from 'node:module';const require=makeRequire(import.meta.url);",
  },
  outfile: path.join(out, "server.mjs"),
});
const emit = (file, value) =>
  fs.writeFileSync(path.join(out, file), JSON.stringify(value, null, 2));
emit("plugin.json", {
  name: "forktrace",
  displayName: "ForkTrace",
  logo: "logo.svg",
  description:
    "本地 Git 检查点、回滚与教训、分支和文件挑取。初次启用只连接独立示例，请先查询状态核对项目。",
  version: "0.1.1",
  author: { name: "ForkTrace" },
  keywords: ["git", "snapshot", "mcp"],
  suggestedPrompts: [
    "使用 ForkTrace 查询当前绑定项目、分支和最近三个节点，只读。",
    "列出 ForkTrace 中的回滚教训，不要修改文件。",
  ],
});
emit("mcp_config.json", {
  mcpServers: {
    history: {
      command: "node",
      args: ["${PLUGIN_ROOT}/server.mjs"],
      tools: { forktrace_status: { eager: true } },
    },
  },
});
fs.copyFileSync("integrations/gemini/README.md", path.join(out, "README.md"));

fs.copyFileSync("integrations/gemini/logo.svg", path.join(out, "logo.svg"));
