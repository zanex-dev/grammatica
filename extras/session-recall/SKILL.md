---
name: session-recall
description: 从本地纯文本会话记录提炼靶词、定位行号并按不超过 40 行切片调阅。
---

# Session Recall

Python 3.12+ 标准库工具，只读取会话标题 `.pbtxt` 与 UUID 目录中的 `transcript.jsonl`。
默认存储根目录为 `Path.home() / '.gemini' / 'antigravity'`，可用 `--root` 或 `AGY_RECALL_ROOT` 覆盖。
不扫描附件、上传目录、图片与音视频。仅对用户授权的会话存储使用，不把私人记录提交到公开仓。

有指向先提炼 2~4 个高区分度靶词；已知会话先按 `--session` 定向搜索，再按命中行号读取。
无关键词仅查看最近列表与少量尾部，不整窗倾倒。默认任何显式切片最多 40 行。

```sh
python3 scripts/recall.py --root <session-storage> recent --limit 3
python3 scripts/recall.py --root <session-storage> search parser timeout --session <id-prefix>
python3 scripts/recall.py --root <session-storage> show <id-prefix> --around-line 35 --context 5
python3 scripts/recall.py --root <session-storage> show <id-prefix> --tail 15
```

可用 `--exclude` 排除当前会话，`--days` 限制时间，`--all` 要求全部靶词，`--regex` 启用正则。
`--full` 仅在命中记录有折叠且确需精读时切换同目录无损文本；仍遵守窄区间。
`--allow-wide` 仅用于用户明确要求导出全量记录的情况。
检索结果保留原始会话 ID、行号与时间，不能将检索摘要当成已经核实的完整结论。
