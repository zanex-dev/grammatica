# 03 · EOQ 上下文悬崖治理与跨窗自包含接力

长对话有两个隐性悬崖：
1. **冷却重建成本（Cold Cache Cliff）**：Prompt KV 缓存过期后，在已有 30K+ 历史上下文的旧窗口里继续追问，第一轮就得把整段冷上下文全价重算一遍；
2. **高水位倍增成本（Context Tier Cliff）**：上下文一路涨到高水位（如跨过 150K~200K 区间）时，不仅单轮成本飙升，模型还会出现遗忘早期规则、原地打转的退化。

借用库存管理里的 **EOQ（经济订货量）** 思维：我们不追求“把一个窗口榨到 100% 撑死”，而是根据水位与冷却状态，在**甜点区间尽早落盘交接、另开干净新窗**。

---

## 1. 完全基于官方 Hook 协议的观测与提醒机制

这套护栏不需要修改客户端二进制，也不依赖任何未文档化内部接口，全部拼接自 Antigravity 官方 `hooks.md` 公开契约：

| Hook 阶段 | 官方公开能力 | 在 EOQ 治理中的用途 |
| --- | --- | --- |
| **`PreInvocation`** | 返回 `injectSteps`（`systemMessage` + `metadata.user_markdown`）与 `terminationBehavior` | 在模型被调用前，共享只读尾扫当前会话 `transcript.jsonl` 估算水位与距上次交互间隔 |
| **`PreInvocation` 零开销提示** | `{"systemMessage": {"systemMessage": "...", "metadata": {"user_markdown": "..."}}}` | 在界面渲染直观的 Markdown 提示条；若仅提醒用户而不打扰模型，甚至可将 `systemMessage` 置为 `""` |
| **`PreInvocation` 0-Token 阻断** | `{"errorMessage": {"userMessage": "..."}}` + `"terminationBehavior": "terminate"` | 冷窗高水位拦截：在真正发出模型请求之前 0-Token 刹停，把本轮草稿自动保存到本地急救文件，避免白白重算冷缓存 |
| **`PreToolUse`** | 返回 `{"decision": "force_ask" \| "allow", "reason": "..."}` | 越过红线水位后，对会继续“增肥”上下文的读写/执行工具切到 `force_ask` 确认锁；对写交接单的白名单目录（如 `.agents/checkpoints/`）始终放行，防止锁死收口 |

### 为什么必须严格 `opt-in` + `fail-open`
Hook 位于每一轮对话的主干路径上。参考实现 [`extras/hooks/eoq_context_guard.py`](../extras/hooks/eoq_context_guard.py) 坚持三条安全底线：
1. **默认关闭（`opt-in`）**：未显式设置 `AGY_EOQ_GUARD_ENABLED=1`（或在配置文件中将 `"enabled"` 设为 `true`）时，0ms 直接输出 `{}` 放行；
2. **全链路 `fail-open`**：找不到 `transcript.jsonl`、JSON 行截断、权限锁冲突或配置解析失败时，直接输出 `{}`，**绝不卡死用户正常对话**；
3. **随时可急停与豁免**：支持通过配置目录白名单、豁免前缀（如 `/compact`）或单窗解锁口令一键放行，绝不强行剥夺用户控制权。

---

## 2. 四段水位状态机思路

具体阈值应根据你常用的模型计费阶梯与个人耐受度写入 [`eoq_guard_config.example.json`](../extras/hooks/eoq_guard_config.example.json)，不要写死在代码里。典型分层如下：

1. **冷窗熔断（示例：空闲 > 250s 且历史 ≥ 30K）**
   - 触发时机：你离开电脑几分钟后回到旧窗口，顺手发了下一条指令。
   - 动作：可选 0-Token 终止本轮调用，自动把你刚打的字落盘成 `cold_rescue_*.md` 急救草稿，提示“新开一个空窗口粘贴继续”或输入解锁词强制继续。
2. **甜点预警（示例：95K~120K）**
   - 动作：仅通过 `metadata.user_markdown` 发 **1 次**温和提醒（防刷屏），建议完成当前原子步骤后规划收口。
3. **强制收口预警（示例：150K~175K）**
   - 动作：向模型注入简短收口指令，要求尽快落盘阶段交接单，停止新开支线探索。
4. **增肥锁定（示例：≥ 180K）**
   - 动作：对普通大工具调用返回 `force_ask` 人工把关，同时保留 `.agents/checkpoints/` 写交接单路径直通，确保“进得去、收得住”。

---

## 3. 模式 A/B 拆卡与单代自包含交接单

有了水位提醒之后，真正决定跨窗接力顺不顺滑的，是**交接单的质量**。配套技能模板见 [`extras/eoq-relay-skills/`](../extras/eoq-relay-skills/)。

### 模式 A / 模式 B 拆卡（防长任务滚雪球）
对于需要跨多轮或跨窗口完成的工程任务：
- **模式 A（只读规划 + 落盘即停）**：先只读侦查，把计划拆成 `.agents/tasks/<pack>/PLAN.md` 与若干独立原子卡 `T01.md` / `T02.md`（每卡写清目标文件白名单、输入契约与验收命令），写完立刻停手等待确认；
- **模式 B（按卡施工 + 单步收口）**：每个窗口只认领 1~2 张原子卡，严格只碰该卡白名单文件，验收通过即更新进度并准备交接。

### 单代自包含交接单（硬控 ≤ 6000 字符）
新窗口开局严禁翻阅前几代历史交接单（否则又会造成链式滚雪球）。每份交接单必须**单代自包含**：
1. **当前目标与硬红线**（什么绝对不能动）；
2. **新窗第一步精确行动指令**（开局第一条命令或要改的精确函数/行号）；
3. **已验证的现成结论与接口锚点**（明确告知新窗直接采用，禁止为“复核”重读前窗已验大文件）；
4. **未完成项与验证命令**（跑完哪条命令算收工）。

---

## 4. 使用官方公开 API 自动拉起接力新窗

如果你希望在落盘交接单后由脚本自动拉起一个干净的新窗口，请**只使用 Antigravity 官方 `conversations` 技能公开的 `ConversationService` 协议**（严禁扫描私有守护进程目录或提取非公开凭据）：

Agent 运行的 shell 命令默认可获取环境变量 `ANTIGRAVITY_LS_ADDRESS`、`ANTIGRAVITY_CSRF_TOKEN` 与 `ANTIGRAVITY_PROJECT_ID`，直接向本地 HTTP+JSON 端点发起 `CreateConversation` 即可：

```bash
curl -sS -X POST \
  "http://$ANTIGRAVITY_LS_ADDRESS/product.v1.ConversationService/CreateConversation" \
  -H "Content-Type: application/json" \
  -H "Connect-Protocol-Version: 1" \
  -H "x-antigravity-csrf-token: $ANTIGRAVITY_CSRF_TOKEN" \
  -d '{
    "projectId": "'"$ANTIGRAVITY_PROJECT_ID"'",
    "title": "Relay: next task step",
    "model": "pro",
    "prompt": [{"text": "请立即读取交接单 .agents/checkpoints/handoff_latest.md 并直接执行下一步（严禁追读更早交接单）。"}]
  }'
```

新窗启动后即处于 0 历史污染状态，直接读取单代交接单继续施工，形成闭环。

---

> 相关配件：[`extras/hooks/`](../extras/hooks/)、[`extras/eoq-relay-skills/`](../extras/eoq-relay-skills/)。
