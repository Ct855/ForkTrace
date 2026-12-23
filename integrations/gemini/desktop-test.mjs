import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import assert from "node:assert/strict";
import fs from "node:fs";
const url = fs
  .readFileSync(process.argv[2], "utf8")
  .split(/\r?\n/)
  .find((l) => l.startsWith("http"));
const c = new Client({ name: "forktrace-test", version: "1.0" });
try {
  await c.connect(new StreamableHTTPClientTransport(new URL(url)));
  assert.equal((await c.listTools()).tools.length, 5);
  const call = async (k, args = {}) => {
    const r = await c.callTool({ name: "forktrace_" + k, arguments: args });
    assert.ok(!r.isError);
    return JSON.parse(r.content[0].text);
  };
  assert.equal((await call("status")).branch, "fix-login");
  assert.equal((await call("get_lessons")).length, 1);
  assert.match((await call("diff")).diff, /login.js/);
  for (const picked of [true, false]) {
    const result = await call("apply", {
      token: (await call("preview")).token,
    });
    assert.equal(result.picked, picked);
    assert.match(result.auth, /login/);
  }
  console.log("MCP: 5 tools, pick + undo passed");
} finally {
  await c.close();
}
