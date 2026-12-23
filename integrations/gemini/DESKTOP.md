# ForkTrace · Gemini 桌面聊天版 0.1.1

入口为 Gemini 的 Settings → Developer Mode → Choose an app → Create new。此版本通过 Google 自定义应用访问一个限时的示例仓库。它不会绑定用户代码。VSIX、Antigravity 和这个接口是独立的产品入口。

## 连接与验证

在本机运行 ForkTrace-Gemini.cmd 后保持窗口打开。终端打印的 https 地址是临时访问凭据，只填到自己 Gemini 的 MCP Server URL，不要粘贴到聊天、截图或共享文档。阅读 Google 提示并自行决定是否连接。选择应用后，在 Tool schemas 检查这五项工具。

| 工具 | 范围 |
|---|---|
| forktrace_status | 查看示例代码、分支和节点 |
| forktrace_get_lessons | 查看匿名访问 401 的回滚记录 |
| forktrace_diff | 查看失败方案与原始文件的差异 |
| forktrace_preview | 预览挑取 login.js 或撤销，不改文件 |
| forktrace_apply | 只允许使用当前预览令牌执行上述示例操作 |

在空白测试对话中试用这一句。

> 调用 ForkTrace 的 status 和 get_lessons，告诉我当前分支以及上次回滚的原因。先不要修改文件。

预期返回 fix-login 和匿名访问 /login 曾被拒绝。然后可单独要求预览挑取、确认应用或撤销。只使用演示内容，不要加入敏感资料或其他应用的信息。

## 有效期和限制

- 此测试使用临时 Cloudflare Quick Tunnel。公开地址中有随机路径，知道完整地址的人可调用示例。没有用户级鉴权，不适用于真实代码、长期在线或多人协作。
- 60 分钟后服务自动结束。若手动启动，可以 Ctrl+C 提前停止。限 600 个请求、30 次变更。重启会生成新的仓库和 URL，需重新连接。旧地址不再有用，请从 Gemini 移除过期连接。
- 需要 Node.js、Git 和已构建的项目。运行 `pnpm build` 后，如需使用限时隧道，请从 Cloudflare 官方渠道获取并验证 cloudflared，放在 `dist/tools/cloudflared.exe`。仓库不附带该程序。
- 本地调试可运行 node integrations/gemini/desktop.mjs（无 --tunnel），只监听环回地址。脚本 desktop-test.mjs 接受含本地服务地址的日志路径，测试包括挑取和撤销，请勿对正在使用的会话运行。
