# 03 · EOQ 上下文悬崖治理与跨窗自包含接力

**最省的长任务窗口，通常不是撑到最后一个 Token 的窗口，而是在阶段成果已经清楚时及时交棒的窗口。** [02 · Context GC](./02-context-gc-and-outline.md)负责少带原始材料；本文负责控制窗口寿命，让换窗后的第一步可直接执行。

EOQ 借用“经济订货量”的取舍思路：换窗有整理成本，继续留在旧窗有重复前缀、注意力稀释与冷却重建成本。目标是在自然里程碑收口，而不是为固定水位频繁打断任务。

---

## 1. 200K 悬崖与 Prompt KV Cache 暖窗经济账

长会话有两种不同风险，不能只用“还没到窗口上限”判断是否划算：

| 悬崖 | 触发因素 | 工程应对 |
| --- | --- | --- |
| **Cold Cache Cliff（冷缓存悬崖）** | 重复前缀未命中 Prompt KV Cache，旧窗的大段历史需要重新处理；空闲只是可能影响命中的因素之一 | 暂停前落盘结论；长时间离开后优先用短交接开新窗，不为追问一句话带回整段旧历史 |
| **Context Tier Cliff（上下文阶梯悬崖）** | 某些模型/套餐在长输入区间采用不同价格或限制，同时长历史也可能稀释约束与注意力 | 在阶段边界主动换窗，不把 180K–200K 当作每窗必须用满的配额 |

粗看一轮输入成本，可把它拆成“命中缓存的前缀 × 缓存输入单价 + 未命中的输入 × 普通输入单价”；实际阶梯、适用范围和计费口径仍须查当前服务商说明。缓存优惠解决部分重复处理成本，不会把上下文变短，也不保证模型一直记牢早期边界。

**200K 是治理用的参考悬崖，不是所有模型共有的硬上限或涨价点。** 同样，空闲 250 秒、30K 冷窗拦截、95K 提醒、175K 收口和 180K 工具确认，都是用户可调的启发式阈值，既不是服务商 TTL，也不是缓存命中或计费保证。

为什么趁早交接通常更好？阶段刚完成时，目标、改动和验收证据都还集中，几千字符就能交代清楚；拖到 180K–200K 才整理，往往要从堆积的日志、反复尝试和过期假设中重新筛选。提前换窗仍要付出新窗规则与必要事实的加载成本，应按任务阶段和实际用量调整，而非盲目追求小窗口。

短暂停顿可参考 [05 · KV 缓存续温](./05-recall-and-kv-keepalive.md)；续温只是一种有限尝试，不能替代交接，也不保证缓存持续命中。

---

## 2. 官方 Hook 契约：观测、提醒与确认各有位置

[官方 Hooks 文档](https://antigravity.google/docs/hooks/)定义了 stdin JSON 输入、stdout JSON 输出，以及下面三个接点。具体治理动作以本仓库 [`eoq_context_guard.py`](../extras/hooks/eoq_context_guard.py)为准；它是可选参考件，不会自动安装或更改全局配置。

| 事件 | 公开输入/输出契约 | 本参考件的用途 |
| --- | --- | --- |
| `PreInvocation` | 调用模型前执行；可返回 `injectSteps`，并以 `terminationBehavior: "terminate"` 停止本次调用 | 检查冷窗、处理用户口令、按水位注入一次性提醒 |
| `PreToolUse` | 接收 `toolCall`、`stepIdx`；返回 `decision` 与可选 `reason` | 对高水位下配置列出的工具返回 `force_ask`，其余返回 `allow` |
| `PostToolUse` | 接收执行后的同一 `toolCall` 与可选 `error`；输出 `{}` | 核对待确认调用的完成结果，成功后解锁本窗 |

提醒放在 `injectSteps[].systemMessage.systemMessage`，参考件同时填入 `metadata.user_markdown`。注入的消息会占用会话空间，所以提醒必须去重，不能把“本地判断不调用模型”误称为整套提醒零 Token、零费用。

冷窗阻断则返回 `injectSteps: [{"errorMessage": {"userMessage": "..."}}]`，并配合 `terminationBehavior: "terminate"`，在这次模型请求发出前停下；本地 Hook 进程和 IO 仍有开销。接入时按当前官方格式组织命名 Hook 组：`PreInvocation` 是处理器列表，工具事件通过 `matcher` 与 `hooks` 嵌套处理器；不要把事件参数示例误当作所有宿主通用的安装配置。

### 观测读什么，状态记什么

1. **只读尾部**：使用 Hook 提供的 `transcriptPath`，只处理名为 `transcript.jsonl` 的文件，最多读取末尾 **512 KiB**；从中间截入时丢掉首条不完整行。Windows 通过 `CreateFileW` 以只读访问、读/写/删除共享打开，不锁住日志写入者。
2. **水位口径**：取尾部最近一条带用量的 `PLANNER_RESPONSE`，计算 `input_tokens + cache_read_tokens`；缓存字段也接受实现中已有的 `cached_tokens` / `cache_read_input_tokens` 别名。它是日志观测值，不是计费账单或完整上下文上限探测器。
3. **峰值与压缩**：状态记录观测峰值 `peak`；当 `peak - 当前水位 >= compact_reset_drop_tokens`（默认 40000），清空该会话状态再记录当前峰值，重置提醒与解锁状态。各水位判断使用当前观测值，不把旧峰值直接当当前输入量；小幅下降不会触发重置。
4. **会话隔离与原子落盘**：入口默认按会话 ID（缺失时用 transcript 路径）生成 16 位 SHA-256 哈希文件名，写入工作区 `.runtime/eoq/<hash>.json`。先写带进程 ID 的 `.tmp`，再 `replace`，最后清理临时文件。不同会话默认不共用状态；`AGY_EOQ_GUARD_STATE` 可显式改路径，原子替换不等于同一会话并发事务锁。

未启用时直接输出 `{}`，不读 stdin、日志或状态；可用 `AGY_EOQ_GUARD_ENABLED=1`，或用 `AGY_EOQ_GUARD_CONFIG` 指向含 `enabled: true` 的配置开启。`emergency_stop` 可急停；入口遇到解析或 IO 异常时向 stderr 报错并 `fail-open`，不把提醒组件变成不可绕过的执行沙箱。

---

## 3. 四段 EOQ 状态机：冷窗、热窗、收口、工具锁

配置样本见 [`eoq_guard_config.example.json`](../extras/hooks/eoq_guard_config.example.json)。四段是按事件和条件触发的治理动作，**不是必须依次走完的四个线性区间**：冷窗条件优先于热窗提醒，工具锁则在 `PreToolUse` 独立检查。

```mermaid
flowchart TD
    Observe["读取尾部与状态 (更新 peak / 检查压缩下降)"] --> Event{"Hook 事件 [显式口令与豁免优先]"}
    Event -->|PreInvocation| Cold{"空闲 >= cold_ttl_sec 且水位 >= cold_block_tokens?"}
    Cold -->|是| Rescue["1 冷窗 (terminate / 去重急救草稿)"]
    Cold -->|否| Band{"当前水位 [提醒去重]"}
    Band -->|低于 hot| Normal["正常继续 (不注入)"]
    Band -->|hot| Hot["2 热窗 (一次 hot 提醒)"]
    Band -->|cliff| Cliff["3 收口 (一次 cliff 提醒)"]
    Event -->|PreToolUse| Tool{"水位 >= cliff_tool_lock_tokens 且工具在锁定列表?"}
    Tool -->|是| Lock["4 工具锁 (force_ask / 记录调用 ID)"]
    Tool -->|否| Allow["allow (继续宿主权限判断)"]
    Event -->|PostToolUse| Done{"匹配 pending_tool 且无 error 且状态为 DONE?"}
    Done -->|是| Unlock["本窗解锁 (可用 !lock 恢复)"]
    Done -->|否| Keep["不解锁 (返回空对象)"]
```

| 阶段 | 默认条件与动作 | 容易误解的边界 |
| --- | --- | --- |
| **1 · 冷窗急救** | 距最近用量记录 `created_at` 至少 250 秒，且当前水位至少 30000；在 `PreInvocation` 终止请求，可写急救草稿 | 计时依据最近模型用量记录，不是键盘空闲探测；也不是服务商缓存过期证明 |
| **2 · 热窗提示** | 非冷窗且达到 `hot_nudge_tokens=95000`，首次注入 `hot` 提醒 | 不强制中断当前原子步骤，建议在下一自然边界收口 |
| **3 · 收口提醒** | 非冷窗且达到 `cliff_warn_tokens=175000`，首次注入 `cliff` 提醒 | 直接跳到 cliff 时同时标记 hot 已提醒，避免随后补刷；参考件给出简短交接建议，具体拆卡由任务规则约束 |
| **4 · 工具确认锁** | `PreToolUse` 水位 `>= cliff_tool_lock_tokens=180000`，且工具在 `cliff_locked_tools` 中，返回 `force_ask` | 不是全工具封禁，也没有按交接目录自动放行的逻辑 |

### 冷窗救的是线索，不是自动生成完整交接单

`cold_auto_rescue_draft` 开启时，将 `handoff_dir_rel` 与工作区拼接并解析；目标必须仍在工作区内，否则入口报错后放行。草稿名为 `cold_rescue_<hash>.md`，哈希依据会话与最近用量时间，同一冷状态不重复创建，也不覆盖已有草稿。

内容从已落盘尾部提取近期用户/模型片段和有限文件锚点，再截到 `handoff_max_chars`（默认 **2400 字符**）。脚本没有把 `lastUserInput` 直接写入草稿，因此刚发送但尚未出现在日志里的输入不保证被保存。急救稿应由人或接手模型补齐，不能冒充已验证的阶段交接。

### 工具确认成功后，才解锁本窗

锁定列表默认包含 `read_file`、`run_command`、`call_mcp_tool`、`search_web`。返回 `force_ask` 时保存 `toolCall.id`（缺失时回退 `stepIdx`）；`PostToolUse` 只有匹配该待确认 ID、没有 `error`，且 `status` 为 `DONE` 才设置本窗 `unrestricted`。未提供 `status` 时实现按 `DONE` 处理；拒绝、执行错误或显式非完成状态不会解锁。

交接文件通常可用未列入锁定列表的写文件工具保存；若通过受锁的命令工具写入，则仍需确认。不要把 `handoff_dir_rel` 的写入边界校验误解为工具权限白名单。

### 用户口令与重置

- **`!unlock` / `!lock`**：在 `PreInvocation` 的输入中作为独立词出现，分别持久解锁/恢复本窗护栏，并注入设置更新提示。压缩达到下降阈值也会清掉解锁状态。
- **`!go` / `/compact`**：默认 `bypass_tokens`，作为独立词出现时绕过该输入触发的 `PreInvocation` 冷窗与水位提醒；不会持久解锁，也不会自动绕过 `PreToolUse` 工具锁。
- **`/compact` 的实际压缩**由宿主负责，Hook 只识别绕过词和后续观测下降，不主动执行压缩。
- **工作区/输入豁免**：可配置 `exempt_workspace_names` 与 `exempt_input_prefixes`；前者按工作区名称匹配，后者用于调用前提醒豁免。字段和默认值以脚本为准。

---

## 4. 模式 A/B 卡片：把阶段边界提前设计出来

水位提示只能提醒“该收了”，真正让长任务不滚雪球的是可独立验收的卡片。模板见 [`task-decomposer`](../extras/eoq-relay-skills/skills/task-decomposer/SKILL.md)。

**模式 A：只读规划，产出卡片即结束规划阶段。** 先沿 [02 的三档探索](./02-context-gc-and-outline.md)摸清边界，业务源码只读，仅在任务指定目录或 `.agents/tasks/<pack>/` 写 `PLAN.md` 与 `T01`、`T02` 等原子卡。每卡写清目标、依赖、文件白名单、接口锚点、验收命令与下一步；建议覆盖 1–4 个强关联文件、控制在约 2400 字符。

**模式 B：按卡施工，验收即收口。** 每个窗口处理一张或少量强关联卡，仅读目标卡和直接前置回执，从已核验锚点起步；需要时定点补查调用方，不重新吞下全套规划历史。卡片验收完成后更新回执，未完成的只交代唯一下一步。

如果用户已经授权整包实施，模式切分用于换干净上下文，不凭空增加人工审批。需要确认的是原本未授权的范围或关键歧义。

---

## 5. ≤6000 字符单代交接：把静态事实移到 `FACTS.md`

[`stage-handoff`](../extras/eoq-relay-skills/skills/stage-handoff/SKILL.md)要求交接单**不超过 6000 字符，单代自包含**。新窗只读当前这一代，不沿着“详见上次交接”追读多代历史。6000 字符是交接契约，与冷窗草稿的 `handoff_max_chars` 不是同一个限制。

交接单至少包含：

1. **目标与状态**：总目标、下一窗唯一目标、各卡完成情况。
2. **已验证事实**：文件路径、符号/行号、必要接口和实跑证据；区分已通过、失败与未执行。
3. **硬边界与未决项**：允许改哪里、什么不能动、已排除方案和仍待决定的问题。
4. **新窗首条动作与停机线**：从哪条命令或哪个函数开始，执行哪些验证、达到什么结果立即交付。

稳定的大段接口说明、项目布局与长期约束放进明确路径的 `FACTS.md`，交接单只保留下一步需要的结论和章节锚点。`FACTS.md` 是静态事实底稿，不是历代聊天堆积区，也不再链接一串旧交接单；事实变更时同步更新，避免静态外置变成陈旧假设。

默认保存到 `.agents/checkpoints/handoff_<timestamp>_<slug>.md`，不覆盖旧单。交接内容给出当前工作区、精确文件和可复制首条指令，不贴全量日志或大源码。下一窗直接采用已验证结论；出现证据冲突或锚点漂移，再定点复核。

---

## 6. 官方跨窗编排：只传交接入口

需要自动创建接力窗口时，沿宿主官方 `conversations` 技能公开的 `ConversationService/CreateConversation` 协议操作。环境入口为 `$ANTIGRAVITY_LS_ADDRESS`、`$ANTIGRAVITY_CSRF_TOKEN` 和 `$ANTIGRAVITY_PROJECT_ID`；先以当前宿主技能核对可用性、字段和模型标识，再发请求，不假设每个 shell 都已注入变量。

以下是环境已就绪时的请求形态，交接路径需换成刚落盘的当前单代文件；本仓库不自动执行该请求：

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
    "prompt": [{"text": "读取当前交接单 .agents/checkpoints/handoff_current.md，采用已验证结论，直接执行其中唯一下一步及验收；不要追读前代交接单。"}]
  }'
```

先确认交接文件已保存，再创建新窗，并核对响应是否成功；不要将环境令牌写入交接单或日志。新窗不继承旧窗聊天历史，但仍会加载自己的系统指令、项目规则和工具上下文，因此接力降低的是历史负担，不是创造字面上的零上下文窗口。

相关配件：[`extras/hooks/`](../extras/hooks/)、[`extras/eoq-relay-skills/`](../extras/eoq-relay-skills/)。
