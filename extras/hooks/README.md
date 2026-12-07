# 可选 Hook 原型

两个脚本均使用 Python 3.12+ 标准库，默认直接放行：EOQ 输出 `{}`，命令守卫输出 `{"decision":"allow"}`。
默认路径不读 stdin、日志或状态，不启动定时器；进程启动本身仍有开销，“0ms”指没有保护逻辑工作。

在宿主环境显式设置 `AGY_EOQ_GUARD_ENABLED=1` / `AGY_CMD_GUARD_ENABLED=1` 才启用对应守卫。
也可通过 `AGY_EOQ_GUARD_CONFIG` / `AGY_CMD_GUARD_CONFIG` 指定 JSON，并设置 `"enabled": true`。
环境变量开启与配置开启任一成立即启用。模板用法见 `hooks.example.json`。
复制配置后再编辑；模板不会自动安装或更新任何全局配置。

EOQ 仅对 Hook 提供的 `transcriptPath` 尾部最多 512 KiB 进行共享读取，支持 `PreInvocation`、`PreToolUse`、`PostToolUse`。
冷窗可在工作区 `.agents/checkpoints/` 保存限长急救草稿；热窗每个水位仅注入一次带用户可见元数据的提醒。
高水位工具调用返回 `force_ask`，成功执行匹配的已确认工具可解锁本窗；拒绝和执行失败不会解锁。
发送 `!unlock` / `!lock` 可解锁或恢复本窗；`!go` 单次绕过冷窗，压缩后的明显水位下降重置提醒。
默认状态按会话隔离在工作区 `.runtime/eoq/`；`AGY_EOQ_GUARD_STATE` 可指向测试或自定状态文件。

读码预算是独立的可选软提醒：在已启用 EOQ 的配置中再设 `"read_budget_enabled": true`，默认关闭。
`PreToolUse` 仅统计 `read_file` / `view_file`，识别 `start_line` / `end_line` 或 `StartLine` / `EndLine` 的正整数闭区间。
无完整范围、单次超过 `read_budget_max_single_lines`（默认 300 行），或累计达到 `read_budget_max_calls`（默认 12 次）时，
仅输出一次 `additionalContext`，建议先用 `code_outline.py` 定位再切片；按现有会话状态保存，压缩重置时重新计数。
不解析 shell 内的读文件命令，也不读取源码核算真实行数；无范围调用即视作可能的大读。
该提醒不新增阻断或确认，既有高水位策略仍独立生效；配置、参数或状态异常仍 fail-open。
当前[官方输出表](https://antigravity.google/docs/hooks/)未列出 `additionalContext`；宿主可能忽略该字段，启用前须核验显示效果。
阅读策略见 [02 · Context GC](../../docs/02-context-gc-and-outline.md)。

模板中的 `Stop` 项对应独立选装的 [任务挂哨参考件](../stop-task-watcher/README.md)，默认关闭。
需另设 `AGY_STOP_WATCHER_CONFIG`；只读白名单文本，向指定本地 outbox 落库，不改变会话停止行为。

命令守卫检查强推、硬重置、强制清理、数据库销毁和根目录/磁盘危险指令，默认返回 `force_ask`。
仅当用户显式设置 `"unattended_strict_deny": true` 才启用无人值守拒绝：Windows 弹窗最多等待 6 秒，确认后转交宿主确认，拒绝或超时返回 `deny`；其他系统直接返回 `deny`。
该选项默认关闭；弹窗接口等任何异常仍严格 fail-open。

急停：卸下对应 Hook，或在其配置设置 `"emergency_stop": true`；若仅用环境开启，则取消该环境变量即可。
环境和配置都曾开启时，须关闭两者，或使用急停配置。
任何缺失文件、解析或 IO 异常均向 stderr 报告并严格 fail-open 放行。
这些脚本依赖宿主对 Hook 输出字段的支持，属于提醒与确认层，不是 OS 沙箱，也不能完整解析所有 shell 绕过写法。
配置中的阈值是用户可调整的经验值，不承诺服务商缓存寿命或计费倍率。
