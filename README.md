# ForkTrace

在 AI 编程对话中保存项目快照，从某一轮开始试另一种方案，再把有效的修改挑回来。

[下载 v0.4.7](https://github.com/Ct855/ForkTrace/releases/tag/v0.4.7) · [DeepSeek Harness 插件](packages/dsh-plugin/README.md) · [Studio 工作台](docs/Studio-v0.3.md) · [多客户端演示](integrations/shared/README.md)

## 选择入口

| 我想做什么 | 从哪里开始 |
| --- | --- |
| 从 DeepSeek 的旧回复创建对话分支，同时还原那一轮的文件 | [DeepSeek Harness 插件](#deepseek-harness-插件) |
| 同题多答、比较路线、保存本地对话树并手动恢复项目 | [ForkTrace Studio](#forktrace-studio) |
| 在终端预览差异、回滚、撤销或记录教训 | [CLI](#cli) |
| 在编辑器的资源管理器中查看和切换快照 | [VS Code / Cursor](#vs-code--cursor) |
| 让支持 MCP 的客户端查询指定项目 | [本地 MCP 服务](#mcp) |
| 在隔离示例中体验 Gemini、ChatGPT 等客户端的交接 | [集成指南](integrations/shared/README.md) |

## DeepSeek Harness 插件

**v0.4.7** 支持独立文件分支、大文件流式快照、归档、直接从归档挑回文件和撤销合回。单个文件上限为 1 GiB。跨进程清理和写入使用同一个快照池锁。

### 安装预构建插件

1. 准备 Git 和 Node.js 22.13 或更高版本，推荐 Node.js 24。先运行一次兼容的 DeepSeek Harness，完成桌面配置初始化。插件声明的兼容区间为 `>=0.3.0-rc.1 <0.4.0-0`。
2. 等正在进行的写入结束，完全退出所有共用快照池的 Harness 实例，包括系统托盘里的进程。
3. 下载 [ForkTrace-DSH-v0.4.7.zip](https://github.com/Ct855/ForkTrace/releases/download/v0.4.7/ForkTrace-DSH-v0.4.7.zip)，解压到长期保留的位置。在含有 `scripts` 文件夹的插件目录打开终端，执行以下命令。

```powershell
node scripts/install-local.mjs
node scripts/install-local.mjs --status
```

4. 重新启动 Harness。选择测试工作区，在 AI 回复下点击「分支+文件」，检查是否命中目标轮次的文件快照。安装器会备份桌面配置并创建目录链接，安装后请保留解压目录。卸载时退出 Harness，在相同目录执行 `node scripts/install-local.mjs --uninstall`。

安装包已包含核心模块。在源码仓库根目录构建及安装的方法见 [插件文档](packages/dsh-plugin/README.md)。旧版进程没有新版跨进程锁，请统一升级后再执行清理。历史数据缺失时，自愈需要内容完全匹配的文件。重要项目请另做独立备份。

## ForkTrace Studio

按下方[源码运行步骤](#从源码运行)安装依赖并构建，然后双击 **ForkTrace-Studio.cmd** 或执行 `pnpm studio`。工作台支持同题多答、改写旧问题、继续追问、并排比较、导入导出和关联项目快照。Studio 各条对话路线共用磁盘目录，切换聊天不会自动替换项目文件。对话记录以明文保存在本机，启用在线模型前请核对发送内容。详见 [工作台说明](docs/Studio-v0.3.md)。

## 早期引擎与独立演示

ForkTrace 在项目外保存磁盘快照，支持分叉、回滚、记录失败现象、从某次修改挑取文件。默认不上传代码，不写项目的 AGENTS.md 或 Cursor 规则。使用前请另行备份，建议先在可丢弃副本中试用。

## 体验演示

双击 ForkTrace-Demo.cmd。启动后浏览器会打开一个仅监听 127.0.0.1 的随机地址。保留终端窗口，结束时在终端按 Ctrl+C。每次启动都创建新的临时项目。正常退出时清理，强制关闭进程可能留下临时目录。

默认从第 3 步开始。点击「挑取 login.js」，确认文案恢复、auth.js 仍保留 isPublic，测试保持 3/3。点「撤销本次挑取」后，点「从故障开始演练」可从头体验。演示调用真实引擎和三个路由函数断言，用模拟的授权结果表示 401，没有启动真实登录系统。演示仅能操作内置的三个文件。

## 从源码运行

使用 Node.js 24、pnpm 11 和 Git。在仓库根目录运行以下命令。前两行用于安装和构建，后面三行分别用于测试、运行演示和打包编辑器扩展。已在 Windows、Node.js 24.14 和 pnpm 11.25 下验证。构建产物位于 dist。

    pnpm install --frozen-lockfile
    pnpm build
    pnpm test
    pnpm demo
    pnpm vsix

UI 回归另需 Python Playwright 与 Chrome。对新启动且处于第 3 步的演示执行 python tests/ui.py <演示地址>，脚本会点击演示按钮并生成 preview.png。

## CLI

在 ForkTrace 目录下运行。把 $ws 换成测试项目路径，务必明确指定 -w。省略时默认使用当前目录。

    $ws = 'D:\临时测试项目'
    .\forktrace.cmd -w $ws init
    .\forktrace.cmd -w $ws status
    .\forktrace.cmd -w $ws snap "修改前"
    .\forktrace.cmd -w $ws log
    .\forktrace.cmd -w $ws diff <旧节点ID> <新节点ID>
    .\forktrace.cmd -w $ws rollback <祖先ID> --branch try-2 --reason "公共接口出现 401"
    .\forktrace.cmd -w $ws branch try-3 <节点ID>
    .\forktrace.cmd -w $ws checkout <节点ID>
    .\forktrace.cmd -w $ws cherry-pick <来源节点ID> src/login.js
    .\forktrace.cmd -w $ws undo
    .\forktrace.cmd -w $ws lessons
    .\forktrace.cmd -w $ws lessons dismiss <教训ID>
    .\forktrace.cmd -w $ws lessons export
    .\forktrace.cmd -w $ws doctor

回滚、创建并切换分支、切换节点、挑取、撤销先返回预览。阅读 changes 后，在同一条命令末尾追加 --apply <token> 才会落盘。before 缺失表示新增，after 缺失表示删除。请特别注意会删除目标快照不存在的受管文件，包括后来新增但没打快照的文件。执行前创建 safety 节点。预览令牌校验状态一致性，不能代替人为授权。

- rollback 只能回到祖先。加 --branch 保留原分支指针。不加会移动当前分支指针，原节点仍在历史中。
- checkout 优先切换到已有分支头，其他历史节点会建立探索分支。
- cherry-pick 要求先保存当前修改。按来源节点相对其父节点的变更做三方合并，冲突时拒绝写入，需手动处理。不同于覆盖整个文件或合并整条历史。
- undo 恢复上一次操作前保存的磁盘文件和当前分支位置，保留历史、分支和教训。新建普通快照后不再提供上一次快捷撤销，仍可 checkout 安全节点。
- 中断后若提示存在未完成操作，先备份当前目录，再执行 .\forktrace.cmd -w $ws recover 撤回未完成写入。若检测到外部改动会停止，请手动核对后再重试。
- lessons export 在独立存储中生成 lessons.md，取最近十条活跃记录。用户填写的描述属于未验证的观察，不自动改写为项目指令。

## VS Code / Cursor

通过编辑器的「从 VSIX 安装」选择 ForkTrace-0.1.0.vsix。扩展依赖系统 PATH 中的 node 和 git。打开单根、受信任的本地项目，在资源管理器的 ForkTrace 视图菜单初始化。右键历史节点可查看统一差异、切换、分支、回滚和挑取一个文件。工具栏 + 保存快照。外部 CLI 改动后请刷新。扩展使用列表和文本 Diff，尚无完整图形 DAG 和双栏原生 Diff。本机已验证打包和包内 CLI，尚未在编辑器中安装验证。

## MCP

先用 CLI 初始化测试目录。以下为 stdio 进程配置示例，按客户端格式添加。每个进程只绑定一个项目。

    {
      "command": "node",
      "args": ["D:/path/to/ForkTrace/dist/mcp-server/src/index.js", "D:/临时测试项目"]
    }

可查询 forktrace://lessons/active 和 forktrace://dag/summary。工具列表由 tools/list 返回。写入类操作需要第二次调用时带回 token，请在客户端启用人工确认。连接模型前先评估代码、文件名、差异和教训被客户端读取或转发的风险。没有自动注入新会话的保证。

## 存储及边界

- Windows 默认保存在 %LOCALAPPDATA%\ForkTrace\workspaces\<目录路径摘要>。FORKTRACE_HOME 可覆盖根目录，所有入口必须使用相同设置。移动项目会改变目录摘要。历史未加密，未实现自动清理、配额或跨机迁移。
- 独立 Git 对象和持久引用保存内容，SQLite 保存 JSON 状态、操作日志。独立 SQLite 写事务互斥同一工作区的 ForkTrace 进程。其他编辑器、构建器与 Git 客户端不受这把锁控制，请停止并发写入。故障注入测试模拟文件写入异常，不代表验证了断电或磁盘故障。
- CLI、Studio 和 MCP 的基础快照只保存磁盘中的普通文件内容。它们跳过超过 5 MiB、链接、嵌套仓库、部分敏感文件、AGENTS.md、.cursor、构建目录和被 .gitignore 忽略的文件。即使原仓库曾跟踪这些文件也可能跳过。用 status 查看 skipped。过滤按名称进行，无法识别写在普通源码中的所有密钥，切勿把敏感信息填入教训。
- 不保护未保存的编辑器缓冲区、文件权限、时间戳、空目录、备用数据流或外部数据库。目录与文件类型切换、大小写重命名等复杂操作应手动处理。按整棵目录扫描，初版不推荐在大型工作区或生产项目运行。


## Gemini 桌面聊天应用

[接入说明](integrations/gemini/DESKTOP.md)。ForkTrace-Gemini.cmd 会为独立示例启动 60 分钟限时公网隧道，请勿共享地址。

## 多客户端演示

[DeepSeek Harness、Codex、ChatGPT、Gemini 和其他助手的接入说明](integrations/shared/README.md)。本地示例由 integrations/shared/stdio.mjs 提供，支持在线演示和离线模式。
