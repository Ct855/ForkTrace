import { test, expect } from "vitest";
import { spawnSync } from "node:child_process";
import path from "node:path";
import os from "node:os";
import fs from "node:fs";
import { createRequire } from "node:module";
const require = createRequire(path.resolve("packages/mcp-server/package.json"));
const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const {
  StdioClientTransport,
} = require("@modelcontextprotocol/sdk/client/stdio.js");
test("CLI 初始化，MCP stdio 调用与资源读取", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ft-protocol-"));
  const dir = path.join(home, "src");
  fs.mkdirSync(dir);
  const file = path.join(dir, "hello.txt");
  fs.writeFileSync(file, "old");
  const env = { ...process.env, FORKTRACE_HOME: home };
  const init = spawnSync(
    process.execPath,
    ["dist/cli/src/index.js", "-w", dir, "init"],
    { env, windowsHide: true },
  );
  const target = JSON.parse(init.stdout.toString()).id;
  const c = new Client({ name: "test", version: "1.0" });
  try {
    await c.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: ["dist/mcp-server/src/index.js", dir],
        env,
      }),
    );
    const tools = (await c.listTools()).tools;
    expect(tools.some((t: any) => t.name === "forktrace_checkpoint")).toBe(
      true,
    );
    fs.writeFileSync(file, "new");
    const call = async (name: string, args: object) => {
      const result = await c.callTool({
        name: "forktrace_" + name,
        arguments: args,
      });
      expect(result.isError).toBeFalsy();
      return JSON.parse(result.content[0].text);
    };
    await call("checkpoint", { label: "broken" });
    const args = { target, reason: "regression" };
    const { token } = await call("rollback", args);
    expect(fs.readFileSync(file, "utf8")).toBe("new");
    await call("rollback", { ...args, token });
    expect(fs.readFileSync(file, "utf8")).toBe("old");
    const r = await c.readResource({ uri: "forktrace://lessons/active" });
    expect(r.contents[0].text).toContain("regression");
  } finally {
    await c.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  }
}, 30000);
