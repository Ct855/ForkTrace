# ForkTrace for Gemini · 0.1.1

Antigravity 本地插件，依赖 Node.js 22.13+ 和 Git。安装后先请求 ForkTrace 查询当前项目、分支与教训。插件固定绑定单个目录，不会跟随聊天自动切换。默认示例目录在 %LOCALAPPDATA%\ForkTrace\Gemini-Sample。示例的 main 分支有登录文案修改和鉴权错误，fix-login 已回滚。试着只预览从 main 挑取 login.js。

切换项目时先用 ForkTrace CLI 对指定测试项目执行 init，再在 %LOCALAPPDATA%\ForkTrace\gemini-project.json 写入 {"workspace":"D:/path/to/project"} 并重启插件。若设置了 FORKTRACE_HOME 则以该目录为准。不要使用整个用户目录或磁盘根目录。工具的返回内容可能发给模型，禁止在未审核的保密项目中启用。执行前核对项目及变更，预览令牌不能代替授权。

用 agy plugin uninstall forktrace 卸载。历史快照和示例目录会保留。
