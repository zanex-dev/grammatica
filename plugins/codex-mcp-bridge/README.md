# Codex MCP Bridge

零 npm 依赖的 Node stdio MCP 桥，保留异步作业、跨实例取消和非阻塞等待。
需要 Node 20+ 与已安装、已登录的 Codex CLI；无需运行 `npm install`。

将 `mcp_config.example.json` 合并到用户自行选定的项目 MCP 配置，并替换路径。
入口为 `node <path-to-plugin>/bin/cli.js`，stdout 专用于 JSON-RPC。

- `configure_codex`：查看继承配置与模型目录。
- `delegate_codex`：执行明确授权的任务；`async: true` 返回作业 ID。
- `ask_codex`：只读调查意图，可选择保留会话。
- `review_codex`：采集并审阅 Git 差异。
- `brainstorm_codex`：讨论方案。
- `status_codex`：`wait: true` 等待完成，等待不会阻塞其他请求。
- `cancel_codex`：通过共享运行目录和进程间通信取消跨实例作业。

模型和推理档位默认继承 Codex 配置，也可逐次覆盖。
`CODEX_MCP_SANDBOX_MODE` 可独立设置无头沙箱，例如 `workspace-write`。
可选 `CODEX_CLI_PATH` 指向原生可执行文件；Windows 不接受 `.cmd/.bat` 包装入口。
可选 `CODEX_HOME` 指定配置目录，`CODEX_BRIDGE_RUNTIME_DIR` 指定共享作业目录。
不同桥实例必须使用同一运行目录才能共享作业状态与取消能力。
桥默认继承已启用 MCP；单次传 `enable_user_mcps: false` 可以关闭。
取消等待与取消作业是不同动作，后台作业须显式调用取消工具。

工具的只读标记表达任务意图；需要机械核验时运行独立审计器：

```sh
python3 scripts/readonly_audit.py --cwd <repo> --prompt "Review the incremental diff" --output <outside-repo>/audit.md
```

审计器强制 `read-only`、`unelevated`，禁用配置中的 MCP，并对 Git 内容做前后指纹比对。
`--model` 或 `CODEX_AUDIT_MODEL` 可指定模型；省略时继承 CLI 配置。
输出文件必须是仓库外的新路径。指纹变化退出 2，超时退出 124，正常完成退出 0。
指纹是事后核验，不能恢复已发生的写入，也不覆盖忽略文件与仓外内容。
