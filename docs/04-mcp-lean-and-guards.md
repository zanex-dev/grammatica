# 04 · MCP 瘦身、可逆安全护栏与 Windows 隔离桌面穿透

工具装得越多，日常体验反而常常越差：几十个 MCP 工具定义在每一轮对话的 System Prompt 里永久占位（俗称“工具税”）；某些破坏性 CLI 命令一不留神就会删库清树；而在 Windows 上，Agent 运行在隔离的隐藏桌面中，想弹个确认框或开个真实桌面终端常常悄无声息地被回收。

本文汇总三个低侵入、可随时回退的实战设计。

---

## 1. MCP 与插件防膨胀：常驻极简 vs 按需挂载

每多挂一个包含 20~30 个工具的 MCP Server，即便这轮对话完全不用它，工具 JSON Schema 也会在每一次模型调用中持续计入输入 Token，同时拉低模型选工具的准确率。

### 推荐分层策略
1. **全局常驻层（极简）**：全局 `mcp_config.json` 只留 **1~2 个**最高频的基础能力（例如轻量化代码执行桥 `codex-mcp-bridge`），其余全部移出全局常驻。示例见 [`extras/router/mcp_config.lean.example.json`](../extras/router/mcp_config.lean.example.json)。
2. **项目级按需层（推荐优先）**：把文档查询、浏览器调试、UI 设计等重型能力放进**对应工作区的 `.agents/plugins/`** 中，而不是塞进用户全局目录。进工程目录自动生效，进纯聊天/写作目录天然零开销。

### 为什么公开参考版严禁“Hook 静默改全局配置”
早期本机探索中曾尝试在 `SessionStart` 钩子里按目录动态重命名全局 `plugin.json` 或覆写全局 `mcp_config.json`。但实战中这有一个致命缺陷：**多窗口并发竞态**——当你同时开着项目 A 和项目 B 的两个窗口，后启动的窗口会静默覆写先启动窗口正在使用的全局配置，造成难以排查的偶发断连。

因此，本仓库提供的 [`extras/router/workspace_plugin_router_readonly.py`](../extras/router/workspace_plugin_router_readonly.py) 彻底移除了任何全局写入副作用，改为**纯只读诊断与建议器**：
- 扫描指定工作区目录的技术栈特征与配置规则；
- 以 JSON 或 Markdown 输出建议在当前项目 `.agents/` 下启用的插件与按需 MCP 清单；
- 由你或项目配置显式决定是否挂载，彻底消灭全局配置竞态。

---

## 2. 高危命令护栏：`PreToolUse` 的 `fail-open` 设计

当 Agent 拥有终端执行能力时，最怕的不是复杂业务逻辑写错，而是顺手执行了一条不可逆的毁灭指令：
- `git push --force` / `git reset --hard` / `git clean -fdx`
- `DROP TABLE` / `TRUNCATE TABLE`
- 针对根目录或磁盘分区的 `rm -rf` / `Remove-Item -Recurse -Force` / 格式化命令

配套参考件 [`extras/hooks/pre_tool_use_guard.py`](../extras/hooks/pre_tool_use_guard.py) 通过 Antigravity 官方 `PreToolUse` 钩子拦截这类命令，核心原则如下：
1. **默认 `opt-in`**：未显式开启 `AGY_CMD_GUARD_ENABLED=1` 时，直接输出 `{"decision": "allow"}`，零侵入；
2. **默认 `force_ask` 而非盲目 `deny`**：命中高危正则时，把控制权交回给用户弹窗确认（即便该工具此前点过 Always Allow，`force_ask` 也能强制拉停），避免误拦合法清理操作；
3. **异常严格 `fail-open`**：脚本自身遇到未预期格式或解码错误时直接放行并记录可选本地错误码，绝不把所有终端命令一起锁死；
4. **无人值守严格模式仅作显式开关**：只有在明确配置 `"unattended_strict_deny": true` 时，才对高危命中的自动化任务返回硬拒绝 `deny`。

---

## 3. Windows 隔离桌面穿透：`agyrun://` 白名单协议

在 Windows 上，Antigravity 的 `run_command` 运行在无交互隐藏桌面里，且命令退出后操作系统会回收关联子进程。这带来两类经典痛点：
- Agent 声称“已为你打开终端 / 浏览器 / UAC 窗口”，但真实桌面根本看不到；
- 想让用户一键点击执行某个需要交互窗口或本机桌面上下文的辅助脚本（如看实时日志、打开构建产物、重启后台服务），直接调 shell 并不稳定。

### 解决方案：自定义 `HKCU` URI 协议 + 严格白名单
参考套件 [`extras/agyrun-windows/`](../extras/agyrun-windows/) 利用纯标准 Windows 机制解决这一问题，无需管理员权限（仅写当前用户注册表 `HKCU\Software\Classes\agyrun`）：

1. **聊天框可点击链接**：Agent 在回复中渲染标准 Markdown 链接，例如：
   - 静默落盘回读：`[查看 Git 状态](agyrun://git-status-silent?silent)`
   - 需要真实桌面窗口：`[打开演示窗口](agyrun://hello-silent)`
2. **`wscript` 无黑框壳（`_agyrun.vbs`）**：点击链接时通过 `wscript.exe` 隐身拉起 `_agyrun.ps1`，避免普通静默操作闪一下刺眼的蓝/黑 PowerShell 窗口。
3. **严格文件名白名单防命令注入（最关键的安全红线）**：
   - 协议处理器只解析 `agyrun://<script-name>[?silent]`；
   - `<script-name>` **必须**严格匹配正则 `^[A-Za-z0-9_-]+$`，彻底杜绝路径穿越（`..`）、空格拼接、引号逃逸与任意命令注入；
   - 只允许执行固定发射器目录下预先放置的 `.ps1` / `.cmd` / `.bat` 文件，**绝不透传任意命令行参数**。
4. **`?silent` 静默落盘与回读闭环**：
   - 带 `?silent` 时将脚本标准输出与错误重定向到 `_out/<script-name>.txt`，同时写入 `_agyrun.log`；
   - 用户点完链接后，Agent 直接读取 `_out/<script-name>.txt` 验证真实执行结果，形成安全、可审计的闭环。

---

> 相关配件：[`extras/hooks/`](../extras/hooks/)、[`extras/router/`](../extras/router/)、[`extras/agyrun-windows/`](../extras/agyrun-windows/)。
