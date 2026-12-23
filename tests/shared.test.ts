import { test, expect } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
test("两个本地 MCP 客户端与 HTTP 客户端共享数据，过期切换离线示例", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ft-cross-test-"));
  const env = { ...process.env, FORKTRACE_DEMO_HOME: home };
  const server = spawn(
    process.execPath,
    ["integrations/gemini/desktop.mjs", "--share"],
    { env, windowsHide: true, stdio: ["ignore", "pipe", "inherit"] },
  );
  const clients: Client[] = [];
  async function connect(url?: string) {
    const c = new Client({ name: "cross-test", version: "1.0" });
    clients.push(c);
    await c.connect(
      url
        ? new StreamableHTTPClientTransport(new URL(url))
        : new StdioClientTransport({
            command: process.execPath,
            args: ["integrations/shared/stdio.mjs"],
            env: env as Record<string, string>,
          }),
    );
    return async (key: string, args: Record<string, unknown> = {}) => {
      const r = await c.callTool({ name: "forktrace_" + key, arguments: args });
      expect(r.isError).toBeFalsy();
      return JSON.parse((r.content as any)[0].text);
    };
  }
  try {
    const line = await once(server.stdout, "data");
    const remote = await connect(String(line[0]).trim());
    const a = await connect(),
      b = await connect();
    const start = await remote("status");
    expect((await a("status")).result.current).toEqual(start.current);
    const plan = await b("preview");
    const { result } = await a("apply", { token: plan.result.token });
    expect(result.picked).toBe(true);
    expect((await remote("status")).current).toEqual(result.current);
    await remote("apply", { token: (await remote("preview")).token });
    expect((await b("status")).result.picked).toBe(false);
    const file = path.join(home, "active.json");
    const cfg = JSON.parse(fs.readFileSync(file, "utf8"));
    fs.writeFileSync(file, JSON.stringify({ ...cfg, expires: 0 }));
    const local = await a("status");
    expect(local.mode).toBe("local-offline-demo");
    expect(local.result.current).not.toBe(start.current);
    expect((await b("status")).result.current).toBe(local.result.current);
  } finally {
    await Promise.all(clients.map((c) => c.close()));
    if (server.exitCode === null) {
      const exit = once(server, "exit");
      server.kill();
      await exit;
    }
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  }
}, 90000);
