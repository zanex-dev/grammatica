# Codex MCP Bridge（A 档轻快外派底座）

零第三方 npm 依赖的 Node.js stdio MCP 桥接器（需要 Node 20+ 与已登录本机 Codex CLI，无需 `npm install`）。

它解决的核心问题不是“把 Codex 包装成工具”，而是解决双模型协同中最痛的四个工程短板：
1. **桌面权限与无头权限解耦**：桌面 `~/.codex/config.toml` 维持保守的 `workspace-write`，无头 MCP 子进程通过 `CODEX_MCP_SANDBOX_MODE` 与 `approval_policy="never"` 独立控制；
2. **主窗非阻塞 + 桥内零 Token 等待**：传 `async: true` 脱离主窗回合锁，再靠 `status_codex(wait=true, wait_timeout_seconds=...)` 启发式抽检，打断等待不杀后台进程；
3. **跨实例强杀进程树**：所有桥实例共享 `CODEX_BRIDGE_RUNTIME_DIR`，通过命名管道 / Unix Socket 实现跨实例 `cancel_codex`（Windows 下 `taskkill /T /F` 清空整棵进程树）；
4. **内置无头护栏注入**：在 [`src/codex-runner.js`](./src/codex-runner.js) 中向无头进程注入角色覆写与最小改动/Fail-Fast 护栏，防止自由发散与浏览器多开标签页。

> 完整协作打法与脾气避坑指南见 [`docs/01-dual-agent-routing.md`](../../docs/01-dual-agent-routing.md)；配套全局规则与派单模板见 [`extras/codex-collab-prompts/`](../../extras/codex-collab-prompts/)。

---

## 快速接入

1. 将 [`mcp_config.example.json`](./mcp_config.example.json) 合并到你的项目级或个人 `mcp_config.json`，把 `<path-to-plugin>` 替换为本目录绝对路径（stdout 专用于 JSON-RPC）。
2. 按需设置环境变量：
   - `CODEX_MCP_SANDBOX_MODE`：独立覆盖无头沙箱模式（建议默认 `workspace-write`，按授权按需调整）；
   - `CODEX_BRIDGE_RUNTIME_DIR`：共享作业目录（多个桥实例保持一致方可跨实例 `status_codex` / `cancel_codex`）；
   - `CODEX_CLI_PATH`（可选）：显式指向原生 `codex` 可执行文件（Windows 下请指向 `.exe`，勿指向 `.cmd/.bat` 包装脚本）；
   - `CODEX_HOME`（可选）：指定自定义 Codex 配置目录。

---

## 提供工具一览

| 工具 | 定位与建议用法 |
| --- | --- |
| `configure_codex` | 只读查看当前 `config.toml` 继承配置、无头覆写项及可用模型目录 |
| `ask_codex` | 只读深水排障、调用链取证与技术问答（可按需 `persist_session: true`） |
| `review_codex` | 采集 Git 差异并执行增量代码审阅（搭配两刀红队模板防止外扩全仓） |
| `brainstorm_codex` | 方案讨论与架构红队挑刺 |
| `plan_codex` | 在动手前生成边界清晰的分步实施计划 |
| `delegate_codex` | 交付明确边界的端到端施工（交互主窗传 `async: true`，纯代码活建议 `enable_user_mcps: false` 提速） |
| `status_codex` | 非阻塞巡检或 `wait: true` 桥内等待（长程任务建议按 `240 -> 840 -> 1440` 秒递增抽检） |
| `cancel_codex` | 跨实例强杀指定 `job_id` / `session_id` / `pid` 的后台进程树 |

---

## 机械级强只读审计器：`scripts/readonly_audit.py`

MCP 只读工具的 `readOnlyHint` 属于任务意图约束；当你对一个仓库做里程碑级单次全仓体检、需要**机械保证零文件篡改**时，直接运行配套审计脚本：

```bash
python3 scripts/readonly_audit.py \
  --cwd /path/to/repo \
  --prompt "仅挖掘 P0/P1 阻断与高危缺陷，附精确 file:line 与反例" \
  --output /path/outside-repo/audit.md
```

- 强制 `read-only` + Windows `unelevated` + 禁用所有已配置 MCP；
- 执行前后对 Git 工作区内容计算完整指纹（含未跟踪文件）；指纹变化立即返回退出码 `2`（超时返回 `124`，正常返回 `0`）；
- 模型默认继承 CLI，可通过 `--model` 或 `CODEX_AUDIT_MODEL` 覆盖；输出文件必须位于目标仓库外部的新路径。
- **边界说明**：指纹校验属于事后检测而非内核级防写回滚，且不覆盖 `.gitignore` 忽略文件与仓外路径。
