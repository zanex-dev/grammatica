# Antigravity × Codex 协作脱敏套件

本目录收纳可直接复制使用的 **Prompt 规则模板、MCP 协同指令、实战派单范本与双端配置示例**，全部经过脱敏与去强耦合处理，不含任何本机路径或私有工具依赖。

## 文件清单与放置位置

| 文件 | 用途 | 建议放到哪里 |
| --- | --- | --- |
| [`GEMINI.codex-collab.example.md`](./GEMINI.codex-collab.example.md) | 教 Antigravity 主窗懂 Codex 脾气、按三档路由分工、做启发式抽检与防死循环停机 | 复制需要的段落粘进你的全局 `~/.gemini/config/GEMINI.md` 或工程区 `AGENTS.md` |
| [`codex-mcp-instructions.example.md`](./codex-mcp-instructions.example.md) | Codex MCP 桥接层给主模型看的实操规范（权限解耦、降档、异步等待、截停） | 已内嵌在 [`plugins/codex-mcp-bridge/src/index.js`](../../plugins/codex-mcp-bridge/src/index.js) 的 `CODEX_MCP_INSTRUCTIONS`，本文件方便人类审阅与自定义 |
| [`dispatch-prompt-templates.md`](./dispatch-prompt-templates.md) | 4 套可直接套用的派单与两刀红队审 Diff 提示词范本 | 派单时按场景拷贝改写目标路径与验收命令 |
| [`codex-config.example.toml`](./codex-config.example.toml) | 桌面端保守默认（`workspace-write`）与无头桥环境变量解耦的参考配置 | 合并所需键值到你的 `~/.codex/config.toml`（不要直接覆盖原文件） |

## 选装原则

1. **按需剪裁，别整包盲粘**：如果你只用 MCP 桥（A 档）而不用 `BRIEF.md` 调度器（B 档），直接删掉规则里关于 B 档的段落，保持全局规则越薄越好。
2. **先读原则再改权限**：`CODEX_MCP_SANDBOX_MODE` 默认推荐保持 `workspace-write`；仅在你充分理解授权边界、确实需要跨目录读写或系统/SSH 运维时再按需放宽。
3. **配合阅读**：完整设计背景与反面踩坑案例见 [`docs/01-dual-agent-routing.md`](../../docs/01-dual-agent-routing.md)。
