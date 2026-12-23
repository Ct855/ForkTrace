// Run in a disposable child, terminating *after* a real filesystem operation.
// process.exit bypasses the normal JavaScript error/rollback handlers.
import fs from "node:fs";
import path from "node:path";
import { BranchIndexStore } from "../packages/dsh-plugin/lib/store.js";

const [mode, root] = process.argv.slice(2);
if (!root || !path.basename(root).startsWith("ft-041-")) throw Error("Fixture root required");
const home = path.join(root, "home");
const src = path.join(root, "src");
const branch = path.join(root, "branch");
const store = new BranchIndexStore(home);

if (mode === "thaw") {
  await store.freezeBranch("child");
  const write = fs.writeFileSync;
  fs.writeFileSync = (file, data, options) => {
    write(file, data, options);
    if (typeof file === "number" && fs.existsSync(path.join(branch, "a.txt"))) process.exit(73);
  };
  await store.thawBranch("child");
} else if (mode === "freeze") {
  const rm = fs.rmSync;
  fs.rmSync = (file, options) => {
    rm(file, options);
    if (path.dirname(file) === branch && file.endsWith(".txt")) process.exit(71);
  };
  await store.freezeBranch("child");
} else {
  const apply = async () => {
    const preview = await store.inspectCherryPick("child");
    return store.applyCherryPick("child", {
      files: ["a.txt", "b.txt"], expectedSourceHashes: preview.expectedSourceHashes,
    });
  };
  if (mode === "undo") await apply();
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => {
    rename(from, to);
    if (path.basename(from).startsWith(".ft-pick-") && to === path.join(src, "a.txt")) process.exit(72);
  };
  if (mode === "undo") await store.undoLastCherryPick({ childSessionId: "child" });
  else await apply();
}
throw Error("Did not reach the interruption point");
