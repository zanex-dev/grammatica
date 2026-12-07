# 06 · 官方 Stop Hook：跨窗任务挂哨与异步通知

长任务交给另一个窗口后，主窗不必反复追问进度。
让执行窗在停止时留下一个很小的本地事件，由桌面通知器或外置伴侣前端异步提示即可。
参考件位于 [`extras/stop-task-watcher/`](../extras/stop-task-watcher/)，Python 3.12+，零第三方依赖。

## 1. 入口只用公开 Hook

依据 [Antigravity 官方 Hook 文档](https://antigravity.google/docs/hooks/)，`Stop` 在执行循环终止时触发。
stdin JSON 提供 `conversationId`、`cwd`、`transcriptPath`、`executionNum`、`terminationReason` 等字段。
`fullyIdle` 标记后台命令与异步任务是否全部结束。
循环停止不是任务验收通过；仅靠一次 `Stop` 不能宣布完成。
参考件始终输出 `{"decision":"stop"}`，不请求继续执行，不自动拉起新会话。
不调用未公开 RPC，不读客户端内部存储，也不需要驻留于编辑器进程。

## 2. 最小数据流

```text
执行窗 Stop stdin JSON
    → 检查显式开启与授权工作区
    → 白名单文本切片 → 提取约定状态
    → SQLite watch_outbox
    → 外部消费者 → 桌面通知 / 伴侣前端
```

Hook 只做一次有限文本读取与本地事务，通知发送交给消费者。
无需在主窗持续轮询执行窗，也无需为参考件新增守护线程或通用调度框架。
消费者何时读取队列由已有前端决定；本参考件不安装常驻服务。

## 3. 挂哨靠明确任务卡

派单前先写好 `.agents/tasks/<pack>/T1.md` 一类约定任务文件。
配置中列出精确 `task_files`，不递归搜索，不展开通配符。
任务卡前 8 KiB 保留一行机器可读状态，例如：

```markdown
Status: running
```

执行者完成实际验收后再改成 `Status: completed`。
无法完成则改成 `Status: interrupted`，尚未开始可用 `Status: pending`。
卡片正文可留人工回执，但通知事件不会复制这些内容。
同一次挂哨配置多张卡时，只有全部明确完成才可能发完成事件。
这只是轻量文本契约，不会替执行者运行测试或审查验收证据。

## 4. 可选日志尾部兜底

没有任务卡的简单任务，可设 `task_files: []` 并显式配置 `transcript_roots`。
只允许打开授权日志目录下、由 Hook 指定且文件名为 `transcript.jsonl` 的文件。
相对授权根基于工作区，绝对授权根应精确到所需日志目录。
读取末尾最多 16 KiB；截断到一行中间时，丢弃不完整的首行。
只取最后一个 `PLANNER_RESPONSE.content` 中独立的 `Status:` 行。
没有结构化状态就记“已停止，待核对”，不从自然语言猜测成功。
配置了任务卡就以卡片为准，缺失或读错时不扩大范围寻找替代材料。

## 5. 完成与早停分别报告

| 观察到的状态 | 事件状态 | 解释 |
| --- | --- | --- |
| `NO_TOOL_CALL` 且未完全空闲 | 不入队 | 等后台工作结束，避免过早通知 |
| 错误、用户取消、达到预算或调用上限 | `interrupted` | 需要查看执行窗和验收回执 |
| 卡片仍为 pending / running / interrupted | `interrupted` | 本次停止时任务未交卷 |
| 全部约定状态完成且完全空闲 | `completed` | 文本声明完成，验收证据仍在原处 |
| 缺少明确状态或其他不确定停止 | `stopped` | 提醒回到执行窗核对 |

早停原因或 Hook `error` 优先于卡片的完成声明。
原始错误文本不入库，避免把路径、凭据或业务内容夹进通知。
未知停止原因保持中性；默认不重试任务、不替用户续跑。

## 6. 本地 outbox 解耦送达

`watch_outbox` 保存事件 ID、创建时间、固定状态、来源、固定摘要与可空的 `sent_at`。
事件 ID 对工作区、会话、执行轮次、任务列表与状态做哈希，原始标识不出现在通知中。
重复调用通过 SQLite 主键去重；不同执行轮次仍可产生新的停止事件。
消费者有界读取 `sent_at IS NULL` 的记录，成功发送后才写回送达时间。
发送失败保留记录；多消费者须自行协调领取，并以事件 ID 保证通知幂等。
Hook 不等待网络，所以桌面前端暂时离线不影响执行窗结束。
SQLite 锁等待限为 0.1 秒；落库失败时报告异常类型并放行，不保证故障期间零丢失。

## 7. 只读、脱敏与写入边界

- 任务卡只读头部，日志只读尾部；不读取图片、音视频或任意二进制文件。
- 跳过 `Pictures`、`Videos`、`Music`、`Desktop`、`Downloads`、`Documents` 目录，大小写不敏感。
- 原路径与解析后的路径都检查目录名；解析后的文本路径仍须落在相应白名单内。
- 不枚举工作区、个人目录或其他仓库；拒绝含 NUL 的文本候选内容。
- 仅写工作区内指定 SQLite 文件及事务日志，按需创建其父目录，不改任务卡和原始日志。
- 通知只含固定摘要和哈希 ID，不含正文、绝对路径、原始会话标识或模型信息。

“脱敏”在这里意味着不搬运自由文本，而不是用正则尝试擦掉所有潜在秘密。
如果前端需要显示业务标题，应由用户在独立通知层显式授权，避免扩展 Hook 的采集范围。

## 8. 安装、回调与退出

先复制参考件 README 中的 JSON，填入 `workspace`、`task_files` 与 `db_path`。
默认 `enabled: false`；确认边界后显式改为 `true`。
设置宿主环境 `AGY_STOP_WATCHER_CONFIG` 指向配置，并按官方流程添加 `Stop` 命令。
命令示例见 [`hooks.example.json`](../extras/hooks/hooks.example.json)，脚本路径须适配宿主启动方式。
配置关闭时不读 stdin、任务卡和日志，不创建数据库；命令执行本身仍有进程启动开销。
CLI 异常向 stderr 报告类型，退出 0，stdout 保持 Stop 协议 JSON：严格 `fail-open`。

库入口支持 `dispatch(payload, cfg, notify=callback)`，在新事件提交后回调。
回调可接 stdout 或 webhook；具体示例见 [安装说明](../extras/stop-task-watcher/README.md)。
stdout 回调用于独立调用者，不得与 Hook 协议输出混用。
异步生产用法让外部消费者执行回调；网络目标、认证与重试由使用者明确配置。
回调失败不能撤销队列记录，消费者仍能补送；库调用者自行处理异常边界。

撤下 Hook、关闭 `enabled` 或取消配置路径即可停用，不删除现有 outbox。
建议先用测试工作区验证一次完成、一次早停与一次重复 Stop，再接入真实通知前端。
