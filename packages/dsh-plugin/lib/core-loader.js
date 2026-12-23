import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
let cachedForkTrace = null;

export async function loadForkTraceClass() {
  if (cachedForkTrace) return cachedForkTrace;
  const candidates = [
    path.join(here, "core.bundle.mjs"),
    path.resolve(here, "../../../dist/core/src/index.js"),
  ];
  if (process.env.FORKTRACE_CORE_PATH) {
    candidates.unshift(path.resolve(process.env.FORKTRACE_CORE_PATH));
  }
  let lastErr;
  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue;
    try {
      const mod = await import(pathToFileURL(candidate).href);
      if (mod && typeof mod.ForkTrace === "function") {
        cachedForkTrace = mod.ForkTrace;
        return cachedForkTrace;
      }
    } catch (err) {
      lastErr = err;
    }
  }
  throw new Error(
    "无法加载 ForkTrace 核心模块，请先运行 pnpm build 或构建插件包" +
      (lastErr ? `: ${lastErr.message}` : ""),
  );
}
