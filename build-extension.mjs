import { build } from "esbuild";
for (const [name, source] of [
  ["extension", "vscode-extension/src/extension"],
  ["cli", "cli/src/index"],
]) {
  await build({
    entryPoints: ["packages/" + source + ".ts"],
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node20",
    external: ["vscode"],
    outfile: "packages/vscode-extension/out/" + name + ".cjs",
  });
}
