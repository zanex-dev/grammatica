# 可选 Stop 任务挂哨

Python 3.12+，仅标准库。设计说明见 [06 · Stop Hook 任务挂哨](../../docs/06-stop-hook-task-watcher.md)。
默认 `opt-in`；任何解析、文件或 SQLite 错误均在 CLI 边界向 stderr 报告异常类型，退出码为 0。
Hook stdout 始终只有 `{"decision":"stop"}`，不续跑会话，不在 Hook 内等待桌面或网络通知。

## 安装与配置

1. 保留 `stop_task_watcher.py`，按宿主当前[官方 Hook 文档](https://antigravity.google/docs/hooks/)添加 `Stop` 命令；模板见 [`hooks.example.json`](../hooks/hooks.example.json)。
2. 把命令中的解释器与脚本路径换成宿主可访问的绝对路径，不依赖宿主启动目录。
3. 将以下 JSON 保存到自己选择的配置文件，填入授权工作区；确认后将 `enabled` 改为 `true`。
4. 在宿主进程环境设置 `AGY_STOP_WATCHER_CONFIG` 指向该 JSON，再触发一次真实 `Stop` 验证落库。

```json
{
  "enabled": false,
  "workspace": "/workspace/project",
  "task_files": [".agents/tasks/demo/T1.md"],
  "transcript_roots": [],
  "db_path": ".runtime/task-watch.db"
}
```

未设置配置路径时不读 stdin、不访问任务卡或数据库；`enabled` 仅接受 JSON 布尔值 `true`。
`workspace` 是显式授权根，Hook `cwd` 必须解析为同一目录，避免全局 Hook 误采集其他项目。
`task_files` 是精确相对路径列表，只允许 `.agents/tasks/<pack>/T<number>.md`，不会展开通配符或扫描整包。
卡片前 8 KiB 使用独立行 `Status: completed`、`Status: interrupted`、`Status: running` 或 `Status: pending`。
全部卡片明确完成且 `fullyIdle: true` 才记完成；早停原因或未完成状态记 `interrupted`，其他情况记 `stopped` 待核对。
这是文本约定，不能代替测试验收。缺失卡片触发 fail-open，不推测它已经完成。

只看日志时设 `task_files: []`，在 `transcript_roots` 精确授权日志父目录；相对目录基于 `workspace`，也允许显式绝对目录。
只读取 Hook 所给 `transcriptPath` 的 `transcript.jsonl` 末尾 16 KiB，丢弃被截断的首行。
仅取最后一个 `PLANNER_RESPONSE.content` 的同样 `Status:` 标记，不复制自由文本摘要；无标记时只记录停止待核对。
没有授权根就不打开日志；有任务卡时不回退读取日志。`NO_TOOL_CALL` 且尚未完全空闲时不入队。

## 读写边界

- 只读以上白名单文本，拒绝 NUL 二进制内容；不枚举工作区、不读取媒体文件，不调用未公开 RPC。
- 原路径或解析后的路径只要包含 `Pictures`、`Videos`、`Music`、`Desktop`、`Downloads`、`Documents` 目录名即跳过，大小写不敏感。
- 解析后的任务卡仍须位于工作区任务白名单，日志仍须位于显式日志根；指向边界外的链接不读取。
- 仅写工作区内显式 `db_path` 的 SQLite 数据库及其事务日志，必要时创建其父目录；媒体目录禁止作为数据库位置。
- 通知仅含哈希事件 ID、固定状态、来源与固定摘要；不含任务正文、原始会话 ID、路径、错误原文或模型信息。

`watch_outbox` 字段：`event_id`（主键）、`created_at`、`status`、`source`、`summary`、`sent_at`（默认 NULL）。
同一工作区、会话、执行轮次、任务列表与状态产生相同 ID，重复 Hook 不重复插入；摘要变化不影响 ID。
SQLite 锁等待最多 0.1 秒；数据库忙或损坏时放行，stderr 留下异常类型，不承诺故障期间零丢失。

## 外部消费与可选回调

桌面通知器或外置伴侣前端按需取待送记录，成功后填写 `sent_at`；发送失败保留 NULL 供下次重试。
消费者负责按 `event_id` 去重、合理取批与授权网络发送；参考件不启动后台服务。

```sql
SELECT event_id, status, summary FROM watch_outbox
WHERE sent_at IS NULL ORDER BY created_at, event_id LIMIT 20;
UPDATE watch_outbox SET sent_at = ? WHERE event_id = ? AND sent_at IS NULL;
```

库调用可给 `dispatch(payload, cfg, notify=callback)` 传一个接收事件字典的函数。
回调仅在新事件提交后调用；回调失败不会撤销已落库事件，异常交给调用者处理。
以下为独立调用者的可选 stdout / webhook 回调，任选其一；不要在 Hook stdout 混入事件 JSON：

```python
import json
from urllib.request import Request, urlopen

def stdout_notice(event):
    print(json.dumps(event))

def webhook_notice(event):
    body = json.dumps(event).encode("utf-8")
    request = Request("https://notify.example/events", data=body,
                      headers={"Content-Type": "application/json"}, method="POST")
    with urlopen(request, timeout=2) as response:
        response.read(0)
```

生产异步发送建议由 outbox 消费者执行回调，避免把网络耗时带回 Hook。
退出：删除该 Hook 项，或将配置 `enabled` 改为 `false`，或取消配置路径环境变量；不改写全局配置或删除已有队列。
