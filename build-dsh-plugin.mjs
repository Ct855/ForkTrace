import * as esbuild from "esbuild";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(fileURLToPath(import.meta.url));

await esbuild.build({
  entryPoints: [path.join(root, "packages/core/src/index.ts")],
  outfile: path.join(root, "packages/dsh-plugin/lib/core.bundle.mjs"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  external: ["node:*"],
  sourcemap: false,
});

console.log("Bundled packages/dsh-plugin/lib/core.bundle.mjs");
