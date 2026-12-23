# ForkTrace 0.2 · 多客户端演示

当前连接只提供隔离的登录示例。五个工具分别查询状态、读取失败教训、比较初始版本与失败方案、预览挑取或撤销、应用已确认的预览。无法读写其他项目、访问私有对话或获取模型 API 密钥。

## 接入方式

| 客户端 | 接入方法 |
| --- | --- |
| Gemini 桌面聊天 | Settings → Developer Mode → 选择 ForkTrace。地址失效后运行 ForkTrace-Gemini.cmd，为新地址重新连接。 |
| DeepSeek Harness | 在客户端配置本地 stdio 服务后，打开新会话并检查工具列表。独立文件分支功能见 [Harness 插件](../../packages/dsh-plugin/README.md)。 |
| Codex / ChatGPT 编程入口 | 将示例中的路径改成实际绝对路径，注册本地 stdio 服务，再用 `codex mcp get forktrace` 检查。 |
| 普通 ChatGPT | 打开 ForkTrace-ChatGPT.cmd 按 Y。打开 [Plugins](https://chatgpt.com/plugins) 后，在账号支持的情况下点 + → Add custom MCP server，输入 ForkTrace，粘贴剪贴板中的 HTTPS 地址，示例使用 None。核对地址、阅读风险后再决定是否创建及安装。在新聊天中 @ForkTrace。 |
| 其他支持本地 stdio 的客户端 | 参考 [配置模板](mcp.example.json)，替换绝对路径后将 forktrace 条目合并到已有配置。 |
| DeepSeek 网页、其他纯对话入口 | 双击 ForkTrace-Context.cmd 查看当前示例摘要。选择 Y 后自己粘贴到聊天。摘要不含连接地址、令牌和源文件正文，无法执行工具或回写修改。 |

可以直接询问「请用 ForkTrace 只读查询分支、当前节点和上次回滚原因。不要改文件。」比较不同客户端返回的节点 ID 即可核对是否处于同一个示例。

## 两种运行状态

- shared-live-demo 表示本地工具正在通过 127.0.0.1 访问限时服务。Gemini 和用户自行授权的 ChatGPT 通过同一服务的 HTTPS 链接操作同一个示例。公开隧道存在期间，持有完整地址的人也能操作该示例。请勿外发地址，不要连接生产项目。
- local-offline-demo 表示本地工具独立使用 %LOCALAPPDATA%\\ForkTrace\\shared-demo\\offline 中的另一个演示。DeepSeek Harness 和 Codex 共用该目录。公网到期不影响两个本地客户端的能力，在线示例历史不会迁移。模式切换后先重新预览，禁止复用旧 token。
- 只有主动启动 ForkTrace-Gemini.cmd 才会创建新公网隧道，60 分钟到期。新地址需要重新授权。ForkTrace-ChatGPT.cmd 只复制现有接入地址。公开接口没有 OAuth，仅供示例。
- 不要在聊天中发送 active.json、包含完整地址的日志或预览 token。结束演示后在各客户端移除失效的自定义应用。

## 配置与验证

运行 pnpm build、node integrations/shared/check.mjs 和 pnpm test。多端测试在临时目录内完成，不触碰活跃示例。

若通过 Codex CLI 注册，使用 `codex mcp remove forktrace` 移除。其他客户端请从配置中移除自己添加的示例条目，保留其他配置。

标准入口只有本地编程环境才可能使用完整项目服务。另行授权、备份并初始化后，可在本地按主 README 的 CLI / stdio 方法使用十个项目工具。请勿把完整项目服务公开转发。
