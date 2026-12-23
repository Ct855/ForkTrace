import fs from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { build, sample } from "./demo.mjs";
import { home, active } from "./link.mjs";
import { DatabaseSync } from "node:sqlite";
let offline;
function local() {
  if (offline) return offline;
  fs.mkdirSync(home, { recursive: true });
  const lock = new DatabaseSync(path.join(home, "init.db"));
  try {
    lock.exec("PRAGMA busy_timeout=20000; BEGIN IMMEDIATE");
    offline = sample(path.join(home, "offline"), true);
    return offline;
  } finally {
    lock.close();
  }
}
const server = build(async (name, args) => {
  const cfg = active();
  let data;
  if (cfg) {
    const client = new Client({ name: "forktrace-local", version: "0.2.0" });
    try {
      await client.connect(
        new StreamableHTTPClientTransport(new URL(cfg.local), {
          requestInit: {
            redirect: "error",
            signal: AbortSignal.timeout(25000),
          },
        }),
      );
      const result = await client.callTool({
        name: "forktrace_" + name,
        arguments: args,
      });
      if (result.isError) throw Error();
      data = JSON.parse(result.content[0].text);
    } finally {
      await client.close();
    }
  } else data = local().call(name, args);
  return {
    mode: cfg ? "shared-live-demo" : "local-offline-demo",
    result: data,
  };
});
await server.connect(new StdioServerTransport());
