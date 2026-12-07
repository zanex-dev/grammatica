---
name: codex-worker
description: 用明确的 BRIEF.md 在本机 Codex 执行有界工程任务，并核对宿主围栏与实测结果。
---

# Codex Worker

仅对需求清楚、读写范围明确、已有可执行验收命令的任务使用本技能。
零散只读调查可使用可用的 MCP 桥；需求探索先由当前规划窗查证。

1. 读取调用链，写一份 `BRIEF.md`，列出目标、非目标、`cwd`、`allowed_paths`、`locked_files`、行数预算和 `verify_commands`。
2. 关键契约先写黑盒测试并锁定，禁止执行器修改验收断言。禁把个人配置或不相关仓库列入范围。
3. 执行 `python3 dispatch_codex.py --brief <brief> --output-dir <outside-project>/run-001`。长任务须有有界等待和活体巡检。
4. 通过 `codex-watch.ps1 -OutputDir <run-dir> -Once` 或指定 `live.json` 查看进展。缺凭据、权限拒绝或环境冲突时停止并报告。
5. 读取 `handoff.md` 和 `result.json`，核查退出码、宿主围栏、实际测试与一次增量红队结论，再按精确行号抽查差异。
6. 仅在同份大纲的紧密返工中使用一次 `--resume`；累计超过 30 轮、已压缩或已续跑一次时必须 fresh context。

两刀审阅：第一刀检查范围、冗余胶水和静默吞错；第二刀检查运行反例、安全边界和回归。
只审本轮增量及涉改调用方，禁止重叠全仓审计。0 P0 / 0 P1 且验收通过后立即停止，P2/P3 留待后续。
宿主围栏是事后检查，不具备逐文件 OS 隔离能力。最终确认由派发方依据实际证据完成。
