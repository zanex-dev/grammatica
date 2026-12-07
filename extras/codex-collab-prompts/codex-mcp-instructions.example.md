# Codex MCP 实操协同说明（脱敏参考版）

> 本规范与 [`plugins/codex-mcp-bridge/src/index.js`](../../plugins/codex-mcp-bridge/src/index.js) 中的 `CODEX_MCP_INSTRUCTIONS` 保持同步，用于在 MCP 初始化握手阶段告知主模型如何高效、克制地调用 Codex。

1. **真实权限与工作目录边界**
   - 模型与推理档位默认继承用户 `~/.codex/config.toml` 顶层配置及已启用的 `[mcp_servers]`；无头子进程的 `sandbox_mode`（读 `CODEX_MCP_SANDBOX_MODE`）、`approval_policy="never"` 与 `service_tier="default"` 由桥接层独立注入，与桌面端保守默认值解耦。
   - `cwd` 作为起始工作目录，写操作必须严格限定在调用方明确授权的路径范围内；涉及浏览器 MCP 调试时，须在提示词中约束**单标签页用完即关，严禁内部派生多开标签页**。
   - MCP 只读工具（`ask_codex` / `review_codex` / `brainstorm_codex`）声明的是任务意图；如需机械级强只读与 Git 内容指纹校验，使用配套脚本 `scripts/readonly_audit.py`。

2. **传参、推理档位与上下文轻装**
   - 对话中已对齐的目标与边界直接传 `prompt`；仅超长或需跨任务复用的规格材料才落盘走 `prompt_file`。
   - 攻坚排障沿用默认高档推理；明确的小修补或收尾整理主动传较低 `effort`（如 `medium` / `high`）提速，并按需传 `enable_user_mcps: false` 关闭无关外部 MCP，亦可设置 `timeout_minutes` 作安全兜底。
   - `delegate_codex` 及开启 `persist_session: true` 的 `ask_codex` 会在输出尾部返回 `resumable_session_id=<uuid>`。紧密咬合的增量跟进才传 `resume_session_id` 热续接（单任务最多 1 次）；独立新阶段或老会话上下文已较重时直接开干净新会话传精炼结论，避免单会话过度膨胀拖慢响应。

3. **主窗口 `async: true` 非阻塞与启发式抽检（严禁 `schedule` 轮询）**
   - 桥接层默认无硬性超时上限。直面用户的交互式**主窗口**跑耗时任务或多路并行时传 `async: true` 立即拿 `job_id` 脱离回合锁；仅无人值守的独立后台流才考虑同步直调。
   - 等待后台作业统一调 `status_codex({ "job_id": "...", "wait": true, "wait_timeout_seconds": ... })`（提前完工零延迟秒回；等待被用户新消息打断仅退出等待而不杀后台进程，严禁挂 `schedule` 循环轮询）：
     - **耗时可预估**：设略宽于合理耗时的保底 `wait_timeout_seconds`，超时醒来核查 `recentRolloutEvents` 与磁盘落盘进展；
     - **长程或不易预估**：采用递增唤醒间隔，例如 `240 → 840 → 1440 → 1440` 秒（首次 `240` 秒尽量落在 KV 热缓存窗口内）。
   - 唤醒未完时看实质产出与单轮效率：正常推进则续等；发现原地死磕、挂死子进程或核心已成却在越界加戏时，立即调 `cancel_codex` 终止进程树止损。

4. **工作树隔离与实证验收**
   - 脏 Git 工作区或同仓并发改造可开启 `worktree: true`，并在返回的 `worktree_path` 内独立核验。
   - 验收必须基于一手证据：Git 仓库核对 `pre_head..post_head`、`git status --short` / 关键 `git diff` 与实跑测试退出码；非 Git 运维或跨目录迁移核对实际状态、连通性与校验结果。
