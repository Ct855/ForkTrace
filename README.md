# ForkTrace for DeepSeek Harness

ForkTrace 是 **DeepSeek Harness 专用插件**。点击 AI 回复下方的 **「分支+文件」**，就能从那一轮继续对话，在独立目录里修改文件，再把选中的改动带回原项目。

[下载 v0.4.8 插件 ZIP](https://github.com/Ct855/ForkTrace/releases/download/v0.4.8/ForkTrace-DSH-v0.4.8.zip) · [版本与校验文件](https://github.com/Ct855/ForkTrace/releases/latest)

## 安装或升级

需要 Git、Node.js 22.13 或更高版本（推荐 24），以及版本满足 `>=0.3.0-rc.1 <0.4.0-0` 的 DeepSeek Harness。

1. 先运行一次 DeepSeek Harness 初始化配置。等待文件写入完成，退出所有共用快照池的实例，包括系统托盘中的进程。
2. 把 ZIP 解压到长期保留的位置。在包含 `scripts` 的插件目录打开 PowerShell，运行以下命令。

   ```powershell
   node scripts/install-local.mjs
   node scripts/install-local.mjs --status
   ```

3. 确认 `depInstalled`、`bundleEnabled` 和 `linkExists` 均为 `true`。重新打开 DeepSeek Harness，进入项目对话，在 AI 回复下方找到 **「分支+文件」**。

安装脚本会备份配置，并把插件目录链接到 DeepSeek Harness。**使用期间请保留解压目录，移动后需重新安装。** 默认使用 `desktop` 配置。使用本机 `web` 配置时，请在安装、检查和卸载命令后追加 `--profile web`。

## 使用

- **回到某一轮**　确认弹窗已命中该轮历史文件快照，再创建分支。新对话只保留截至该轮的对话记录。未确认文件版本时，只能分叉对话。
- **挑回修改**　在「挑回好代码」中查看差异。原目录也改过的文件会提示冲突，默认不勾选。合回前会自动备份，可用「撤销上一次合回」回退。
- **节省空间**　在「省空间与分支管理」中压缩共享快照或归档分支。归档后仍可直接挑回文件。需要继续编辑时，点击「恢复目录」。

单个文件最多支持 **1 GiB**。不超过 5 MiB 的文件使用 Git 快照，更大的受管文件使用流式分块存储。超限文件不参与回溯，归档时会留在原处。默认排除 `.env` 等敏感文件，可用 `.forktraceignore` 追加排除规则。重要文件请另行备份。

## 卸载

完全退出 DeepSeek Harness，在原插件目录运行以下命令，然后重启应用。

```powershell
node scripts/install-local.mjs --uninstall
```

<details>
<summary>从源码构建插件</summary>

使用 Node.js 24、pnpm 11 和 Git。在仓库根目录运行以下命令。

```powershell
pnpm install --frozen-lockfile
pnpm build
pnpm test
```

构建后的插件位于 `packages/dsh-plugin`。进入该目录后即可按上面的步骤安装。

</details>
