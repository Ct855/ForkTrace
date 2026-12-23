import { makeServer } from "./server.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ForkTrace } from "../../core/src/index.js";
if (!process.argv[2]) throw Error("请显式指定已初始化的项目目录");
await makeServer(new ForkTrace(process.argv[2])).connect(
  new StdioServerTransport(),
);
