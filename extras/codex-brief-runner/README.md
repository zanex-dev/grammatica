# Codex Brief Runner

Python 3.12+ 标准库脚本，把一份边界明确的 `BRIEF.md` 交给本机 Codex CLI。
先复制并编辑 `BRIEF.example.md`：支持简单标量和缩进列表，不支持完整 YAML。
必须声明 `cwd` 与非空 `allowed_paths`，路径支持目录、文件和 glob，禁止绝对路径与 `..`。

```sh
python3 dispatch_codex.py --brief <BRIEF.md> --output-dir <outside-project>/run-001
python3 dispatch_codex.py --brief <BRIEF.md> --output-dir <outside-project>/run-001 --resume
```

输出目录必须位于目标工作区外，首次运行使用空目录；同一目录有独占运行锁。
模型默认继承 CLI，可传 `--model` / `--review-model` 或设置 `CODEX_BUILD_MODEL` / `CODEX_REVIEW_MODEL`。
`CODEX_CLI_PATH` 可指定 Codex 原生可执行文件。配置 TOML 是供人工整合的示例，须替换模型占位符。
脚本使用 `workspace-write` 施工、`read-only` 审阅和 Windows `unelevated`，禁用当前配置中的 MCP。

宿主记录工作区文件的 SHA-256，检测 `allowed_paths` 越界、`locked_files` 变化、行数与新文件预算。
新增 Python 差异用 AST 检查宽泛静默吞错；二进制变化不能计入文本预算，直接判为失败。
检查以当前运行前的内容为基线，包含已脏文件、未跟踪文件、删除和符号链接。
这些围栏是宿主事后验收，不是逐文件写权限沙箱；不会自动回滚，不能阻止写后还原或仓外副作用。
不要将不可恢复资产暴露给执行环境，`verify_commands` 仅填写用户已经授权的命令。

`--idle-timeout` 默认 300 秒，`--hard-timeout` 默认 3600 秒；看门狗排空双管道并在超时终止进程树。
输出包括分阶段 `events.jsonl`、`stderr.log`、`live.json`、`response.md`，以及顶层 `result.json` 和 `handoff.md`。
`codex-watch.ps1 -OutputDir <run-dir> -Once` 只读查看活体与完成状态。
构建与验证成功后进行一次独立只读两刀增量审阅，禁止扩大为全仓审计；P0/P1 阻断，P2/P3 记录后停止。
原地续跑最多一次，累计不超过 30 轮且不得发生 compaction；超限必须使用新输出目录和新上下文。
退出 0 表示通过，2 表示任务/围栏/审阅未通过，1 表示运行异常；输出 `report_path=` 与 `result_path=`。
可选 `--on-complete-cmd` 仅执行用户提供的完成钩子，报告路径通过 `CODEX_BRIEF_REPORT` 环境变量传递。
没有自动创建会话或调用本机未公开通信接口的代码。
