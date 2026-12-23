#!/usr/bin/env node
import { ForkTrace, type Request } from "../../core/src/index.js";
import { parseArgs } from "node:util";
const {
  positionals: [cmd, a, b, ...rest],
  values: v,
} = parseArgs({
  allowPositionals: true,
  options: {
    workspace: { type: "string", short: "w" },
    apply: { type: "string" },
    reason: { type: "string" },
    branch: { type: "string" },
  },
});
const help =
  "forktrace -w <project> init | status | snap <label> | log | diff <a> <b> | lessons [export | dismiss <id>] | doctor | recover\nrollback <id> [--reason text] [--branch name] | checkout <id> | branch <name> <id> | cherry-pick <id> <files...> | undo\n更改文件前先预览，然后原命令追加 --apply <token>。";
function main() {
  if (!cmd || cmd === "help") return help;
  const f = new ForkTrace(v.workspace ?? process.cwd());
  try {
    switch (cmd) {
      case "init":
        return f.init();
      case "snap":
        return f.checkpoint(a);
      case "doctor":
        return f.doctor();
      case "recover":
        return f.recover();
      case "log":
        return f.status().nodes;
      case "status":
        return f.status();
      case "diff":
        if (!a || !b) throw Error(help);
        return f.diff(a, b);
      case "lessons":
        return a === "export"
          ? f.exportLessons()
          : a === "dismiss"
            ? f.dismiss(b)
            : f.status().lessons.filter((l) => l.active);
      case "undo":
      case "rollback":
      case "branch":
      case "checkout":
      case "cherry-pick": {
        const r: Request = {
          action: cmd === "cherry-pick" ? "pick" : cmd,
          target: cmd === "branch" ? b : a,
          branch: cmd === "branch" ? a : v.branch,
          reason: v.reason,
          files: cmd === "cherry-pick" && b ? [b, ...rest] : undefined,
        };
        return v.apply ? f.execute(r, v.apply) : f.preview(r);
      }
      default:
        throw Error(help);
    }
  } finally {
    f.close();
  }
}
try {
  const r = main();
  console.log(typeof r === "string" ? r : JSON.stringify(r, null, 2));
} catch (e) {
  console.error((e as Error).message);
  process.exitCode = 1;
}
