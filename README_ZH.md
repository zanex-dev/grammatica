# Grammatica

*Antigravity × Codex Engineering Grammar & Workflow Playbook*

[English](README.md) · **简体中文** · [许可证 (MIT)](LICENSE) · [![CI](https://github.com/zanex-dev/grammatica/actions/workflows/ci.yml/badge.svg)](https://github.com/zanex-dev/grammatica/actions/workflows/ci.yml)

一套**无强绑定、可按需拆装**的 Antigravity × Codex 工程协作工作流方法论与脱敏参考配件。

这套工具流与协作流正是作者 [`zanex-dev`](https://github.com/zanex-dev) 在独立构建主页下整套零依赖微内核生态时的真实日常工作流，现完整脱敏并公开出来供大家按需选用。

本仓库不是“一键接管全机配置的全家桶”。每篇指南都先把原理和取舍讲透，每个插件和脚本都是独立、可逆、默认关闭的参考件——你只需要按自己的真实痛点挑一两块拿去用，完全不用整套照搬。

### 解决什么问题（30 秒速览）

- **双模型分工不扯皮**：主模型管方向、审美和最终拍板，Codex 管深挖和批量写代码，彻底避开互相审查的死循环。
- **查大仓库、看长日志不撑爆主窗口**：先看结构提纲再定点切片，大份 Diff 和脏日志交给隔离通道消化，不把主对话塞满废料。
- **长任务优雅换窗与跨窗找记忆**：在上下文爆满前按阶段交接换窗、短暂停顿保住缓存，还能不用向量库直接翻回以前窗口聊过的结论。
- **轻量安全护栏不添乱**：拦截高危误删命令、精简常驻工具、长任务跑完跨窗提醒，默认不自动接管，出异常也不卡死正常工作。

👉 想直接挑组件或跑自检？跳到 [按需选装地图](#按需选装地图) 或 [快速自检](#快速自检)。

> 💡 **阅读提示**：分割线以上先用大白话讲清这套方法论能解决什么痛点；分割线以下是组件清单、安装方式与工程规范详情。如果对某些工作流概念拿不准，直接问你的 AI 助手让它结合本仓文档解释即可；需要完整上下文规范的 AI 助手或团队维护者，请直接阅读下方目录与 `docs/` 文档。

---

克隆：`git clone https://github.com/zanex-dev/grammatica.git` · 许可证：[MIT](./LICENSE)。

## 设计哲学

1. **只挑痛点，不卖耦合**：每个插件和参考脚本都可以单独拷贝使用，不依赖任何隐藏守护进程或私有扩展。
2. **协议全部基于公开能力**：Hook 机制严格遵循 Antigravity 官方 `PreInvocation` / `PreToolUse` / `PostToolUse` / `SessionStart` / `Stop` 契约；跨窗编排仅引用官方 `ConversationService`（`$ANTIGRAVITY_LS_ADDRESS` / `$ANTIGRAVITY_CSRF_TOKEN`）。
3. **默认无副作用**：参考 Hook 默认关闭（需显式环境变量或配置开启），解析或 IO 异常一律 `fail-open`；按需插件路由器仅做只读诊断与建议，绝不静默改写全局配置。
4. **先定边界，再放手执行**：把主会话上下文留给决策、品味与最终复审，把重度检索、多文件改造和大体量日志消化外包给隔离执行者。

---

## 按需选装地图

### 一、方法论文档（[`docs/`](./docs/)）

| 文档 | 解决什么问题 | 核心内容 |
| --- | --- | --- |
| [`01-dual-agent-routing.md`](./docs/01-dual-agent-routing.md) | 主模型与代码执行模型怎么分工、怎么避免互相死循环复审 | A/B/C 三档路由、Codex 能力与盲区画像、单次重击原则、`0 P0 / 0 P1` 停机线、主窗亲自封底 |
| [`02-context-gc-and-outline.md`](./docs/02-context-gc-and-outline.md) | 陌生仓、大 Diff 和日志如何查得深，又不把主窗塞满 | `AGENTS.md` → AST/词法提纲 → 定点切片三档探索、`research` 隔离消化（≤1.5K Token）、防挂提醒与日志/SQLite 抽样 |
| [`03-eoq-and-handoff.md`](./docs/03-eoq-and-handoff.md) | 如何在 200K 悬崖前按阶段换窗，兼顾缓存成本与接力质量 | 冷缓存与上下文阶梯双悬崖、四段 EOQ Hook 状态机、模式 A/B 卡片、≤6000 字符单代交接与官方跨窗编排 |
| [`04-mcp-lean-and-guards.md`](./docs/04-mcp-lean-and-guards.md) | MCP 越装越慢、高危命令误执行、Windows 隐藏桌面无法弹窗怎么办 | 常驻极简 MCP vs 按需重载、`fail-open` 命令护栏、只读路由器、`agyrun://` 安全桌面穿透 |
| [`05-recall-and-kv-keepalive.md`](./docs/05-recall-and-kv-keepalive.md) | 跨窗口如何不用向量库找回历史结论，短暂停顿如何保住 Prompt KV 缓存 | 靶词行号定位 + ≤40 行切片（`session-recall`）、`schedule` 冷却前限次续温（`kv-keepalive`） |
| [`06-stop-hook-task-watcher.md`](./docs/06-stop-hook-task-watcher.md) | 长任务结束或早停后如何跨窗通知 | 官方 `Stop` Hook、任务卡与日志白名单切片、本地 SQLite outbox、外部异步通知 |

### 二、即装即用插件与工具（[`plugins/`](./plugins/) · 通用零私依赖）

| 目录 | 说明 |
| --- | --- |
| [`plugins/engineering-outline/`](./plugins/engineering-outline/) | 零依赖多语言 AST/词法代码提纲工具 `code_outline.py`、微内核架构技能、命令行信息源技能与通用工程 `AGENTS.md` 模板 |
| [`plugins/codex-mcp-bridge/`](./plugins/codex-mcp-bridge/) | 零依赖 Node.js stdio MCP 桥接器（支持非阻塞 `async` + `status_codex(wait=true)` 零轮询等待、跨实例取消、无头权限解耦）与强制只读 Git 指纹审计器 `readonly_audit.py` |
| [`plugins/workspace-finder/`](./plugins/workspace-finder/) | Antigravity 右侧辅助面板（Aux Pane）文件预览、资源管理器定位与原文件剪贴板复制插件 |

### 三、脱敏参考配件（[`extras/`](./extras/) · 默认 `opt-in` + `fail-open`）

| 目录 | 说明 |
| --- | --- |
| [`extras/hooks/`](./extras/hooks/) | `eoq_context_guard.py`（上下文水位与冷窗护栏）、`pre_tool_use_guard.py`（高危命令守卫）、`hooks.example.json` 与配置模板 |
| [`extras/stop-task-watcher/`](./extras/stop-task-watcher/) | 默认关闭的 `Stop` 任务挂哨参考件：只读文本切片、脱敏 outbox、可选通知回调 |
| [`extras/router/`](./extras/router/) | `workspace_plugin_router_readonly.py`（无副作用只读插件/MCP 诊断建议器）与精简 `mcp_config` 模板 |
| [`extras/codex-collab-prompts/`](./extras/codex-collab-prompts/) | **AGY × Codex 协作脱敏套件**：可直接粘贴的全局规则模板（`GEMINI.codex-collab.example.md`）、MCP 协同说明、4 套实战派单/红队模板与桌面/无头 `config.toml` 解耦示范 |
| [`extras/codex-brief-runner/`](./extras/codex-brief-runner/) | 基于 `BRIEF.md` 物理围栏（路径白名单、SHA-256 锁文件、行数限制、AST 禁吞错、`--resume` 硬上限）的无头调度器与观察脚本 |
| [`extras/eoq-relay-skills/`](./extras/eoq-relay-skills/) | 模式 A/B 拆卡（`task-decomposer`）与单代自包含交接单（`stage-handoff`）技能插件模板 |
| [`extras/session-recall/`](./extras/session-recall/) | 零依赖跨会话历史靶词检索与切片技能 |
| [`extras/kv-keepalive/`](./extras/kv-keepalive/) | 基于原生 `schedule` 工具的短时 KV 缓存保活技能模板 |
| [`extras/agyrun-windows/`](./extras/agyrun-windows/) | Windows `HKCU` 自定义协议 `agyrun://` 无窗安全穿透核心（正则白名单 + `?silent` 静默落盘回读） |

---

## 快速自检

本仓库自带纯标准库测试与洁净室校验，克隆后即可直接验证：

```bash
python -B -m unittest discover -s tests -v
node --check plugins/codex-mcp-bridge/bin/cli.js
node --check plugins/codex-mcp-bridge/src/index.js
node --check plugins/codex-mcp-bridge/src/server.js
node --check plugins/codex-mcp-bridge/src/codex-runner.js
```

> **选装原则**：切勿一股脑把 `extras/` 全部挂进全局配置。建议先读 [`docs/01`](./docs/01-dual-agent-routing.md) 和 [`docs/02`](./docs/02-context-gc-and-outline.md)，按你的真实瓶颈挑 1~2 个组件接入，跑顺后再按需叠加。
