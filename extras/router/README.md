# 只读工作区插件建议

根据项目根目录标记识别 Python、JavaScript 和已规划任务，输出项目插件与按需 MCP 建议。
脚本只读取标记和指定 JSON，不重命名插件、不写 MCP 配置、不修改任何全局状态。

```sh
python3 workspace_plugin_router_readonly.py --workspace <project> --config plugin_router_config.example.json --format markdown
python3 workspace_plugin_router_readonly.py --workspace <project> --format json
```

在配置中编辑 `rules` 的 `markers`、`plugins` 和 `mcps`。多个标记采用“任一存在”匹配。
`resident_mcps` 是常驻最小清单；重型浏览器或文档 MCP 只列为按需建议。
`mcp_config.lean.example.json` 仅展示常驻桥；按需 MCP 的安装命令取决于用户自行选择的服务器。
用户审阅后自行将插件安装在项目 `.agents/plugins/`，并按需要启停项目 MCP。
