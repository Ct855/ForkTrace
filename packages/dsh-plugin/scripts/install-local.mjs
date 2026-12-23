import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const pluginDir = path.resolve(here, "..");
const pkgName = "forktrace-dsh-plugin";

function parseArgs(argv) {
  const args = new Set(argv.slice(2));
  let profile = "desktop";
  for (let i = 2; i < argv.length; i += 1) {
    if (argv[i] === "--profile" && argv[i + 1]) {
      profile = argv[i + 1];
      i += 1;
    }
  }
  return {
    uninstall: args.has("--uninstall"),
    status: args.has("--status"),
    profile,
  };
}

function profilePaths(profile) {
  const dshHome = process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
  const profileDir = path.join(dshHome, "profiles", profile);
  return {
    dshHome,
    profileDir,
    pkgJsonPath: path.join(profileDir, "package.json"),
    nodeModuleLink: path.join(profileDir, "node_modules", pkgName),
  };
}

function main() {
  const { uninstall, status, profile } = parseArgs(process.argv);
  const { profileDir, pkgJsonPath, nodeModuleLink } = profilePaths(profile);

  if (!fs.existsSync(pkgJsonPath)) {
    console.error(`未找到 DeepSeek Harness profile 配置: ${pkgJsonPath}`);
    process.exit(1);
  }

  const raw = fs.readFileSync(pkgJsonPath, "utf8");
  const pkg = JSON.parse(raw);
  const depInstalled = Boolean(pkg.dependencies?.[pkgName]);
  const bundleEnabled = Boolean(pkg.dsh?.profile?.bundles?.includes(pkgName));
  const linkExists = fs.existsSync(nodeModuleLink);

  if (status) {
    console.log(
      JSON.stringify(
        {
          profile,
          profileDir,
          pluginDir,
          depInstalled,
          bundleEnabled,
          linkExists,
        },
        null,
        2,
      ),
    );
    return;
  }

  // Backup profile package.json once per run before changing
  const backupPath = `${pkgJsonPath}.bak-forktrace-${Date.now()}`;
  fs.writeFileSync(backupPath, raw, "utf8");

  if (uninstall) {
    if (pkg.dependencies) delete pkg.dependencies[pkgName];
    if (Array.isArray(pkg.dsh?.profile?.bundles)) {
      pkg.dsh.profile.bundles = pkg.dsh.profile.bundles.filter(
        (b) => b !== pkgName,
      );
    }
    fs.writeFileSync(pkgJsonPath, JSON.stringify(pkg, null, 2) + "\n", "utf8");
    try {
      fs.rmSync(nodeModuleLink, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
    console.log(`已从 DeepSeek Harness (${profile}) 卸载 ${pkgName}`);
    console.log(`原配置已备份至: ${backupPath}`);
    console.log("请重启 DeepSeek Harness 使更改生效。");
    return;
  }

  // Ensure standalone core bundle exists before installing
  const coreBundle = path.join(pluginDir, "lib", "core.bundle.mjs");
  if (!fs.existsSync(coreBundle)) {
    console.error(
      `缺少 ${coreBundle}，请先在 ForkTrace 根目录运行: node build-dsh-plugin.mjs`,
    );
    process.exit(1);
  }

  pkg.dependencies = pkg.dependencies || {};
  const relSpec =
    "file:" + path.relative(profileDir, pluginDir).replace(/\\/g, "/");
  pkg.dependencies[pkgName] = relSpec;

  pkg.dsh = pkg.dsh || {};
  pkg.dsh.profile = pkg.dsh.profile || {};
  pkg.dsh.profile.bundles = Array.isArray(pkg.dsh.profile.bundles)
    ? pkg.dsh.profile.bundles
    : [];
  if (!pkg.dsh.profile.bundles.includes(pkgName)) {
    pkg.dsh.profile.bundles.push(pkgName);
  }

  fs.writeFileSync(pkgJsonPath, JSON.stringify(pkg, null, 2) + "\n", "utf8");

  // Create/refresh directory junction (Windows) or symlink inside profile node_modules
  fs.mkdirSync(path.dirname(nodeModuleLink), { recursive: true });
  try {
    fs.rmSync(nodeModuleLink, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
  fs.symlinkSync(
    pluginDir,
    nodeModuleLink,
    process.platform === "win32" ? "junction" : "dir",
  );

  console.log(`已将 ${pkgName} 注册到 DeepSeek Harness (${profile})!`);
  console.log(`- 配置备份: ${backupPath}`);
  console.log(`- 依赖项: ${pkgName} -> ${relSpec}`);
  console.log(`- 模块链接: ${nodeModuleLink} -> ${pluginDir}`);
  console.log("请完全退出并重新启动 DeepSeek Harness，在任意 AI 回复下方点击「分支+文件」按钮即可使用。");
}

main();
