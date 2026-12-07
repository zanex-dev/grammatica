# 01 · Antigravity × Codex 深度协作实战：路由架构、脾气画像与防死循环打法

把 Antigravity（面向人类交互的主窗编排模型）与 OpenAI Codex CLI（擅长深水取证与成套落地的无头执行引擎）组队用起来，听上去很简单，但真正高强度跑上几周，几乎所有人都会撞进同一批坑：

- **坑 1：把主窗当苦力**——主窗亲自连读十几个大文件、吞下几千行 Diff，上下文迅速膨胀到悬崖边，越往后越健忘；
- **坑 2：把 Codex 当“全自动上帝”**——丢一句“帮我重构并保证安全”，结果它给你造出一套大厂级重型抽象、顺手改了无关模块、或者为了 0.01% 的理论边界把主流程拦截死；
- **坑 3：双模型“互相复审死循环”**——Codex 审出 8 条问题 → 修完 → 再叫 Codex 全仓复审 → 又挑出 6 条 P2 风格问题 → 无限套娃烧光配额；
- **坑 4：桌面权限与无头权限打架**——放宽全局 `~/.codex/config.toml` 让 MCP 能干活，结果桌面交互时失去防护；或者主窗同步死等 Codex 跑 10 分钟，用户中途一插话整条任务断掉。

本文总结出一套经过高强度日常工程打磨的 **Antigravity × Codex 协作体系**，覆盖**能力画像、三档路由、双底座原理、主理人操作法与四条硬停机线**，并附全套可直接粘进自己环境的脱敏模板（见 [`extras/codex-collab-prompts/`](../extras/codex-collab-prompts/)）。

---

## 1. 先认清搭档的真实脾气：为什么不能当同一种模型用

想管好一个工程师，先得懂他的长板和老毛病。在长期实战里，无头模式下的 Codex 本质是一位**“硬核取证与成套落地极强、但极度缺乏人类场景体感与变通灵气的法医型工程师”**。

### 1.1 Codex 的三大强项（放心放手区）
1. **深水区硬核取证与逆向排障**：扒大型日志、追跨多层调用链、核查二进制/底层协议细节稳准狠；
2. **明确边界下的多文件成套施工与测试耐力**：一旦接口、文件白名单和验收命令定死，做跨文件改造、环境迁移、批量补测与台账同步非常扎实，极少犯手滑错；
3. **源码与方案的红队挑刺（左右互搏）**：拿它专门挑竞态条件、状态不一致、锁顺序与边界遗漏极其毒辣。

### 1.2 Codex 的三大高频缺陷（派单前必须前置封堵）
1. **宏观量级失控 &“零概率风险平权”**：
   - 缺乏“单人维护成本”标尺。只要提示词里沾上“通用 / 正式 / 安全 / 完备”，极易跳档成大厂级重型架构；
   - 倾向于 `Fail-Closed` 拦截癖——为了防范 `0.01%` 概率的理论反例（如瞬时断电、极端多用户并发），不惜牺牲 `99%` 主干场景的可用性；
   - 不适合做开放社区野路子调研（容易端着官方教条泼冷水），也不适合写面向人类的产品/方法论文档（常见干瘪电报体或免责套话）。
2. **收尾加戏强迫症 & 上下文滚雪球变钝**：
   - **正事干完停不下来**：只要提示词留了“核对兼容性 / 全面检查”等宽泛口子，做完核心任务后极易顺手去跑无关模块测试（甚至挂死后台子进程）、扫全盘几万文件；
   - 控浏览器不加约束容易在内部派生并发多标签页；
   - **单会话上下文越滚越肥**（堆满多个模块或反复 `--resume`）再叠加高档推理时，极易反复出现单轮数分钟的云端响应空洞。
3. **记录“自闭症”与法医式免责甩锅**：
   - 写交接/长期文档常出现悬空指代（漏主语、漏绝对/相对路径、漏接手命令）；
   - 遇到信息不全时喜欢堆砌“无法证明 / 不能保证”，把本应直白拍板的工程判断甩回给用户。

### 1.3 主窗（Antigravity）的不可替代角色
对照上面的短板，Antigravity 主窗必须牢牢抓在自己手里的事非常清晰：
- **0 → 1 方案定档与轻量化品味**（帮用户砍掉过度设计，守住单人维护尺度）；
- **需求澄清与人类交互**（发现前提不对直接指出，给出倾向性选项）；
- **开放调研、产品文档与方法论沉淀**；
- **最终复审与封底放行**（验收 Diff 与实测结果，达标即果断收工）。

---

## 2. 统一三档路由体系：什么时候自己干，什么时候外派

看分工时，**眼光要放到“从现在到交付的全盘脉络”**，而不是机械地按“超过 30 行就外派”画死线：

```mermaid
flowchart TD
    Req["收到任务请求"] --> Scope{"摸清轮廓：是否 0→1 定档 /<br/>≤5 文件顺手闭环 / 写作调研？"}
    Scope -- "是" --> TierC["C 档 · 主窗直接闭环<br/>（长 Diff / 脏仓只读消化派 research 子代理 Context GC）"]
    Scope -- "否：需深度排障或成套改造" --> Fence{"是否需要宿主物理围栏<br/>（锁测试文件 / 行数硬上限 / 路径越界拦截）？"}
    Fence -- "否：查证 / 非 Git / 临时改造 / 方案挑刺" --> TierA["A 档 · Codex MCP 桥<br/>ask / review / brainstorm / delegate<br/>（主窗 async:true + status_codex 启发式抽检）"]
    Fence -- "是：核心仓多文件受控改造" --> TierB["B 档 · BRIEF.md 物理围栏<br/>dispatch_codex.py --brief<br/>（allowed_paths / locked_files / AST 禁吞错 / 两刀审 Diff）"]
    TierA --> Close["主窗回收“二传手”过滤 + 实测验收封底"]
    TierB --> Close
    TierC --> Done["交付收工"]
    Close --> Done
```

| 档位 | 核心承载工具 | 典型场景 | 核心优势 |
| --- | --- | --- | --- |
| **C 档 · 主窗掌舵** | Antigravity 主窗 + 只读 `research` 子代理 | 0→1 架构定档、顺手能干净收尾的薄链路、文档撰写、修复后的二轮复审封底 | 品味在线、交互顺滑、零派单摩擦 |
| **A 档 · 轻快外派** | [`plugins/codex-mcp-bridge/`](../plugins/codex-mcp-bridge/) | 深水排障取证、非 Git / 跨盘 / SSH 运维、临时多文件改造、方案红队挑刺 | 无头权限解耦、异步不卡回合、支持精准截停 |
| **B 档 · 物理围栏** | [`extras/codex-brief-runner/`](../extras/codex-brief-runner/) | 核心仓库多文件受控施工，严防顺手改测试或越界重构 | `BRIEF.md` 白名单、SHA-256 锁文件、AST 禁吞错、硬停机熔断 |

> **交接黄金法则**：开局主窗自己看清轮廓（摸底 1~2 步认清分叉点）后，趁主窗口还清爽就果断把**清楚的问题或目标终态**交出去——交办的答案与路径都可以未知，**不必为了写派单把整套调查先自己做完，更不必替 Codex 微操每行函数怎么写**。

---

## 3. 双底座架构拆解：为什么值得自造轻量桥接层

### 3.1 A 档底座：`codex-mcp-bridge` 的五个关键设计
源码位于 [`plugins/codex-mcp-bridge/`](../plugins/codex-mcp-bridge/)，全程 **0 npm 第三方依赖**（纯 Node 20+ 原生模块）：

1. **无头权限与桌面配置解耦**：
   - 桌面交互端的 `~/.codex/config.toml` 保持安全保守的 `sandbox_mode = "workspace-write"`（示范见 [`codex-config.example.toml`](../extras/codex-collab-prompts/codex-config.example.toml)）；
   - 无头桥通过 `CODEX_MCP_SANDBOX_MODE`（如按需设为 `workspace-write` 或高授权环境下的 `danger-full-access`）与 `approval_policy="never"`、`service_tier="default"` 向子进程独立注入，两边互不污染。
2. **三层内置无头护栏指令（直接注入 developer instructions）**：
   - 在 [`codex-runner.js`](../plugins/codex-mcp-bridge/src/codex-runner.js) 中直接压入无头角色覆写（剥离聊天人设、禁止浏览器多开标签页、禁止悬空指代与静默吞错），并针对只读工具与写工具分别注入严格的 `STRICT_READONLY` / `DELEGATE_GUARDRAIL` 边界。
3. **主窗非阻塞异步 + 桥内零 Token 阻塞等待**：
   - 直面用户的主窗传 `async: true` 立即拿回 `job_id`，脱离回合锁；
   - 再调 `status_codex({ "job_id": "...", "wait": true, "wait_timeout_seconds": ... })`，由本地 Node 桥进程阻塞守候，**零 LLM 轮询 Token 消耗**，提前完工毫秒级秒回；若用户中途插话打断等待，只退出等待、绝不杀后台任务。
4. **跨实例共享运行目录 + 进程树强杀（`cancel_codex`）**：
   - 所有桥实例共享 `CODEX_BRIDGE_RUNTIME_DIR`，通过 Windows 命名管道 / Unix Domain Socket 实现跨实例控制；
   - 取消时执行整棵进程树终止（Windows 下 `taskkill /T /F`）并确认退出，杜绝后台孤儿测试进程残留。
5. **独立强制只读审计器（`readonly_audit.py`）**：
   - MCP 工具的 `readOnlyHint` 本质是任务意图提示；当你需要机械级只读保障时，调用 [`readonly_audit.py`](../plugins/codex-mcp-bridge/scripts/readonly_audit.py)——强制 `read-only` + `unelevated` + 禁用所有 MCP，并在执行前后对整个 Git 工作区算内容指纹，任何意外改动直接退出码 `2` 报警。

### 3.2 B 档底座：`dispatch_codex.py` 的物理围栏机制
源码位于 [`extras/codex-brief-runner/`](../extras/codex-brief-runner/)，全程 **0 第三方 Python 依赖**：

- **黑盒测试锁（`locked_files`）**：派单前由主窗先写好关键契约的黑盒测试，放进 `locked_files`；宿主在施工前后比对 SHA-256，防止执行器“修不好代码就去把测试断言改松”。
- **路径与体量围栏**：硬校验 `allowed_paths`、`max_added_lines`、`max_new_files`，并拒绝二进制偷改，杜绝顺手大重构。
- **AST 静默吞错拦截**：对本次新增的 Python 差异行做 AST 扫描，凡出现宽泛 `except Exception: pass` 类静默吞错直接打回。
- **双管道活体看门狗**：同时排空 `stdout` / `stderr` 防止管道死锁，并按 `--idle-timeout`（默认 300s）与 `--hard-timeout`（默认 3600s）自动截停僵死进程树。
- **独立只读“两刀增量审 Diff”**：施工与 `verify_commands` 通过后，宿主自动拉起一次独立的只读增量审阅（第一刀审范围/冗余/吞错，第二刀审反例/边界/回归），严格限制只看本次 Diff 与涉改调用链，禁止外扩全仓。

> **安全边界提示**：宿主文件指纹属于**事后验收围栏**而非 OS 级逐文件内核沙箱，不会自动回滚，也不覆盖仓外副作用；不要把不可恢复资产直接暴露给无头写任务。

---

## 4. 主理人实操四步法：派活、监工、截停与回收

### 第一步：派活——框轻重、断加戏、拆轻装
1. **锁死单人轻量尺度**：明示“优先标准库、零冗余抽象、不为 `0.01%` 极端理论边角造额外保护框架”；
2. **把停机条件写得和目标一样清楚**：明示“验收命令全绿后立即停手收工，禁止顺手跑无关测试/全仓扫描；遇预期外现场冲突立刻停手回报”；
3. **动态匹配推理档位与会话轻装**：攻坚排障沿用高档推理；明确的小修补或收尾整理主动传 `effort: "medium"` 或 `"high"` 提速，并按需传 `enable_user_mcps: false` 卸载无关 MCP；老会话一旦变重就直接开干净新会话传精炼结论，绝不拉着肥胖老会话干小活。

### 第二步：监工——启发式抽检等待（严禁 `schedule` 轮询）
- **耗时可预估的任务**：给 `status_codex(..., wait=true)` 设一个略宽于预期耗时的保底 `wait_timeout_seconds`；
- **不易预估或长程任务**：采用递增唤醒窗，例如 **`240s → 840s → 1440s → 1440s`**（4 分钟 → 14 分钟 → 24 分钟）。**首次设为 4 分钟**是为了恰好在 Prompt KV 缓存未冷却前完成第一次低成本唤醒；
- **抽检看实质，不看表面心跳**：每次唤醒检查磁盘已落盘的文件清单、时间戳与 `recentRolloutEvents`；不要看到进程还活着就无脑继续等。

### 第三步：敢截停——收果实、断加戏
只要抽检发现以下任一信号，立刻调 `cancel_codex` 截停止损：
- 核心目标文件已经落盘且测试已过，但 Codex 正在反复折腾无关模块或无休止自检；
- 连续两轮卡在同一个环境锁/权限报错上原地打转；
- 单轮响应进入漫长空洞且已产出绝大部分成果。

截停后直接收下磁盘上的既有成果，剩下那一点小尾巴由主窗顺手 1 分钟收尾，远比死等 20 分钟划算。

### 第四步：回收——当好“二传手”过滤与 Context GC 验收
1. **大交付物先走 Context GC**：如果 Codex 交回上千行报告或超大 `git diff`，严禁主窗肉身通读，直接派内置只读 `research` 子代理消化并仅回传 `≤1.5K Token` 审阅简报；
2. **站在用户体感做二次过滤**：动手前滤掉 Codex 建议里的过度防御封装、拿造脚本/制度表代替实事、以及“无法证明/不能保证”的免责甩锅话术；落盘文档由主窗补齐清晰主语与可执行路径；
3. **凭实证封底**：主窗亲跑关键验收命令、检查 `git status --short` / 关键 Diff 行段，达标立刻交付。

---

## 5. 防“自审死循环”四条硬停机线

双模型协作最容易烧光时间与额度的黑洞，就是反复把代码扔回去让 Codex “再全面审一遍”。以下四条设为硬红线：

1. **Codex 单次重击原则（禁重叠体检）**
   每个里程碑最多允许 Codex 执行 **1 次**重型只读全仓审计（挖深水区 P0/P1）；全仓体检与分区体检只能二选一，严禁并行或串联重叠体检。
2. **二轮复核与封底全归主窗**
   修复完成后，Diff 审阅、反例验证与放行裁决**100% 由 Antigravity 主窗接管**，严禁把复审权再交回 Codex 跑二轮/三轮/N 轮全仓复审。
3. **`0 P0 / 0 P1` 硬停机线**
   一旦所有阻断缺陷（P0）和高危缺陷（P1）清零，**立刻封底收工**。P2/P3 只记录进 backlog 等后续功能顺手带掉，严禁为了清零 P2 触发新一轮 Codex 波次。
4. **原地 `--resume` 硬上限与清单直传**
   - 同一份任务原地 `--resume` 最多允许 **1 次**（且累计不超过 30 轮、未发生 compaction）；超限强制切 Fresh-Context 新会话；
   - 引用上一轮审计项时，必须把精炼清单内嵌进新 Prompt 或给精确路径，严禁让 Codex 重扫全仓。

---

## 6. 一次标准端到端协作示例

以“把一组本机草稿脚本脱敏重构为独立测试通过的插件仓”为例：

1. **主窗摸底定档（C 档，2 分钟）**：用目录清单 + 提纲摸清源件分布，给用户列清三档盘点表与目录结构，获拍板；
2. **主窗与 Codex 并行开工**：
   - **A 档异步外派（`delegate_codex`, `async: true`, `effort: "high"`, `enable_user_mcps: false`）**：锁定只写 `plugins/`、`extras/`、`tests/`，明确禁碰 `README.md` 与 `docs/`，给出脱敏禁词表和单测验收判据；
   - **C 档主窗并行写作**：主窗在等待期间亲手写完面向人类的 `README.md` 与方法论文档（零冲突、零等待浪费）；
3. **启发式抽检（`240s` → `480s`）**：首次 4 分钟唤醒看落盘文件清单确认进度扎实未跑偏；完工交卷时如遇收尾小卡点（例如某条清理命令被策略拦截），**不返工给 Codex**；
4. **主窗独立复审与封底（C 档）**：主窗亲跑全量 `unittest`、`node --check`、独立广谱正则洁净室扫描与 Markdown 链接校验，抽检关键脚本确认零过度封装，全绿直接 `git commit` 交付。

---

## 7. 即拿即用脱敏套件索引

本仓库已把上述整套思路拆解为可直接复制到本机的无耦合配件，按需取用即可：

- **脱敏规则与 Prompt 范本库**：[`extras/codex-collab-prompts/`](../extras/codex-collab-prompts/)
  - [`GEMINI.codex-collab.example.md`](../extras/codex-collab-prompts/GEMINI.codex-collab.example.md) — 可直接粘贴进 `~/.gemini/config/GEMINI.md` 或项目 `AGENTS.md` 的全局协作准则；
  - [`codex-mcp-instructions.example.md`](../extras/codex-collab-prompts/codex-mcp-instructions.example.md) — 给主窗看的 Codex MCP 实操协同说明；
  - [`dispatch-prompt-templates.md`](../extras/codex-collab-prompts/dispatch-prompt-templates.md) — 4 套实战派单与“两刀增量红队审 Diff”提示词范本；
  - [`codex-config.example.toml`](../extras/codex-collab-prompts/codex-config.example.toml) — 桌面端保守安全默认 × 无头 MCP 桥权限解耦配置模板。
- **A 档即用 MCP 桥与只读审计器**：[`plugins/codex-mcp-bridge/`](../plugins/codex-mcp-bridge/)
- **B 档 `BRIEF.md` 物理围栏调度器**：[`extras/codex-brief-runner/`](../extras/codex-brief-runner/)
