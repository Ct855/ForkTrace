import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
const client = new Client({ name: "integration-test", version: "1" });
try {
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [fileURLToPath(new URL("./stdio.mjs", import.meta.url))],
      env: process.env,
    }),
  );
  const tools = (await client.listTools()).tools;
  assert.equal(tools.length, 5);
  for (const name of ["status", "get_lessons", "preview"]) {
    const res = await client.callTool({
      name: "forktrace_" + name,
      arguments: {},
    });
    assert(!res.isError, res.content[0].text);
    const { mode, result } = JSON.parse(res.content[0].text);
    console.log(
      name,
      mode,
      result.current || result[0]?.reason || result.action,
    );
  }
} finally {
  await client.close();
}
