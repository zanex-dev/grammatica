---
name: codex-worker
description: 面向核心仓库的多文件受控施工技能：撰写带物理围栏的 BRIEF.md，通过 dispatch_codex.py 无头派发本机 Codex，并按硬停机线完成验收。
---

# Codex Worker（B 档物理围栏施工流程）

仅在**需求边界已清、涉改路径明确、具备可执行验收命令、且需要宿主脚本硬性校验围栏**的多文件工程任务中激活本技能。零散查证、非 Git 目录操作或轻量改造请直接走 A 档 [`codex-mcp-bridge`](../../plugins/codex-mcp-bridge/)。

---

## 标准五步施工流

### 1. 主窗摸底与黑盒锁测试
- 先用 `code_outline.py` 或精确定位摸清调用链，确定需要改动与严禁触碰的文件。
- 关键业务契约**优先由主窗先写好黑盒测试并加入 `locked_files`**，防止执行器在实现受阻时反向修改测试断言骗通过。

### 2. 落盘极简 `BRIEF.md`
参考 [`BRIEF.example.md`](./BRIEF.example.md) 与 [`dispatch-prompt-templates.md`](../codex-collab-prompts/dispatch-prompt-templates.md)，写明：
- `cwd`、`allowed_paths`（必须非空，禁 `..` 与绝对路径）、`locked_files`（SHA-256 锁定）
- `max_added_lines`、`max_new_files`（防止顺手重构与过度封装）
- `verify_commands`（仅填用户明确授权的验收命令）
- 明确的**目标、非目标与“达标即停手”指令**

### 3. 无头派发与活体观测
```bash
python3 dispatch_codex.py --brief path/to/BRIEF.md --output-dir /path/outside-repo/run-001
```
- `--output-dir` 必须位于目标仓库之外，首次运行为空目录（带独占运行锁）。
- 期间可用 [`codex-watch.ps1`](./codex-watch.ps1)（`-OutputDir <dir> -Once`）或检查 `live.json` 只读观察进度与活跃事件。
- 如遇缺凭据、权限拒绝或预期外现场冲突，脚本/执行器须 Fail-Fast 停止回报，不得自行绕路修改环境。

### 4. 单次独立“两刀增量红队审 Diff”
构建与 `verify_commands` 通过后，宿主自动触发一次独立只读增量审阅：
- **第一刀（减法）**：检查越界范围、冗余胶水、硬编码与 AST 宽泛静默吞错；
- **第二刀（反例）**：检查运行反例、安全边界与接口回归。
- **严禁外扩全仓审计**；达到 `0 P0 / 0 P1` 立即放行，P2/P3 记录入 backlog。

### 5. 返工熔断与主窗封底
- 读取 `result.json` 与 `handoff.md`（若输出较长，派只读子代理 Context GC 消化为 `≤1.5K` 简报）；
- **原地 `--resume` 硬上限**：仅限同一份 `BRIEF.md` 紧密返工 **最多 1 次**，且累计不超过 `30` 轮、未发生 compaction；超限必须新开输出目录切 Fresh-Context 重派；
- **最终封底权归主窗**：所有修复后的 Diff 抽查与实测验收均由主窗亲自完成，严禁交回 Codex 做二轮/三轮全仓复审。

---

## 安全边界提示
- 宿主 SHA-256 围栏属于**事后核验**（不会自动回滚，也不具备逐文件 OS 内核隔离能力），切勿将不可恢复的个人数据暴露给无头写任务。
- 退出码约定：`0` = 围栏/验证/审阅全通，`2` = 任务/围栏/审阅未通过，`1` = 运行期异常。
