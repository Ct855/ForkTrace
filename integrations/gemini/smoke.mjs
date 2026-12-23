import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
const root = path.resolve(process.argv[2] || "dist/forktrace");
const m = JSON.parse(
  fs.readFileSync(path.join(root, "mcp_config.json"), "utf8"),
).mcpServers.history;
const test = process.argv[3] !== "--read-only";
const home = test
  ? fs.mkdtempSync(path.join(os.tmpdir(), "ft-gemini-"))
  : undefined;
const c = new Client({ name: "forktrace-integration-test", version: "1.0" });
const transport = new StdioClientTransport({
  command: m.command,
  args: m.args.map((a) => a.replace("${PLUGIN_ROOT}", root)),
  env: { ...process.env, ...(test ? { FORKTRACE_HOME: home } : {}) },
});
try {
  await c.connect(transport);
  const list = (await c.listTools()).tools;
  assert.equal(list.length, 10);
  const call = async (name, args = {}) => {
    const r = await c.callTool({ name: "forktrace_" + name, arguments: args });
    assert.ok(!r.isError, r.content[0].text);
    return JSON.parse(r.content[0].text);
  };
  const state = await call("status");
  const lessons = await call("get_lessons");
  console.log({
    tools: list.length,
    branch: state.branch,
    nodes: state.nodes.length,
    lessons: lessons.length,
    sample: path.basename(state.workspace) === "Gemini-Sample",
  });
  if (test) {
    assert.equal(state.branch, "fix-login");
    assert.equal(lessons.length, 1);
    const req = { target: state.heads.main, files: ["login.js"] };
    const { token } = await call("cherry_pick", req);
    await call("cherry_pick", { ...req, token });
    const read = (p) => fs.readFileSync(path.join(state.workspace, p), "utf8");
    assert.match(read("login.js"), /欢迎回来/);
    assert.match(read("auth.js"), /login/);
    const preview = await call("undo");
    await call("undo", { token: preview.token });
    assert.doesNotMatch(read("login.js"), /欢迎回来/);
    console.log("pick + undo passed");
  }
} finally {
  await c.close();
  if (home) fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 });
}
