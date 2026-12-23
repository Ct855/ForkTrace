import path from "node:path";
import os from "node:os";
import fs from "node:fs";
export const home = path.resolve(
  process.env.FORKTRACE_DEMO_HOME ||
    path.join(
      process.env.LOCALAPPDATA || os.homedir(),
      "ForkTrace",
      "shared-demo",
    ),
);
export const file = path.join(home, "active.json");
const expires = Date.now() + 3600000;
export function publish(local, remote) {
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const tmp = file + "." + process.pid;
  fs.writeFileSync(
    tmp,
    JSON.stringify({ pid: process.pid, local, remote, expires }),
    { mode: 0o600 },
  );
  fs.renameSync(tmp, file);
}
export function active() {
  if (!fs.existsSync(file)) return null;
  const cfg = JSON.parse(fs.readFileSync(file, "utf8"));
  if (
    !(cfg.expires > Date.now()) ||
    !/^http:\/\/127\.0\.0\.1:\d+\/[a-f0-9]{64}\/mcp$/.test(cfg.local) ||
    !Number.isSafeInteger(cfg.pid) ||
    cfg.pid <= 0
  )
    return null;
  try {
    process.kill(cfg.pid, 0);
  } catch {
    return null;
  }
  return cfg;
}
export function unpublish() {
  if (active()?.pid === process.pid) fs.unlinkSync(file);
}
