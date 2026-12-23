import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
const client = new Client({ name: "forktrace-handoff", version: "0.2.0" });
try {
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [fileURLToPath(new URL("./stdio.mjs", import.meta.url))],
      env: process.env,
    }),
  );
  const read = async (name) => {
    const r = await client.callTool({
      name: "forktrace_" + name,
      arguments: {},
    });
    if (r.isError) throw new Error("读取示例失败");
    return JSON.parse(r.content[0].text);
  };
  const status = await read("status");
  const lessons = await read("get_lessons");
  if (
    status.mode !== lessons.mode ||
    status.result.project !== "ForkTrace sample only"
  )
    throw Error("示例切换中，请重试");
  const s = status.result;
  const content = [
    "# ForkTrace 跨助手交接 · 登录示例",
    "",
    "以下为示例项目的只读摘要，没有授予文件访问权限。请分析这次回滚并提出下一步验证建议。",
    "",
    "- 生成时间 " + new Date().toLocaleString("zh-CN"),
    "- 来源 " +
      (status.mode === "shared-live-demo" ? "共享演示" : "本地离线示例"),
    "- 分支 " + s.branch,
    "- 当前节点 " + s.current,
    "- 登录文案 " + (s.picked ? "已从试验分支取回" : "尚未取回"),
    "- 影响范围 auth.js、login.js",
    "",
    "## 最近的回滚教训",
    "",
    ...lessons.result.map((l) => "> " + l.reason),
    "",
    "目标是保留匿名访问 /login 的能力，并单独复用登录文案。",
    "",
  ].join("\n");
  const uri = new URL("../../dist/ForkTrace-Context.md", import.meta.url);
  if (
    fs.existsSync(uri) &&
    (!fs.lstatSync(uri).isFile() || fs.lstatSync(uri).nlink > 1)
  )
    throw Error("无法安全覆盖输出");
  fs.writeFileSync(uri, content);
  console.log(content);
} finally {
  await client.close();
}
