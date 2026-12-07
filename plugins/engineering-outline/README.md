# Engineering Outline

独立的工程规则与零依赖代码提纲工具。
无需 MCP 常驻进程，不写用户全局配置。

## 环境

- Python 3.12+。
- Antigravity 插件宿主用于加载规则与技能。
- 单独使用提纲脚本无需安装插件宿主。

## 安装

1. 将本目录复制到项目的 `.agents/plugins/engineering-outline/`。
2. 在宿主中按项目启用插件。
3. 按任务选择规则与技能，避免重复注入。

## 提纲

```sh
python3 .agents/plugins/engineering-outline/scripts/code_outline.py src/
python3 .agents/plugins/engineering-outline/scripts/code_outline.py src/example.py --query run
```

输出包括符号签名、起止行号和长函数内部路标。
Python 使用 AST；其他语言采用词法提纲，结果用于定位。
先看提纲，再读取相关源码片段和调用方。
工具跳过常见媒体、二进制及构建目录。
目录扫描可通过 `--max-files` 限制数量。

## 技能与规则

- `microkernel-arch`：在新建系统的扩展边界使用标准库插件契约。
- `opencli`：按需调用独立安装的 OpenCLI；先检查帮助与权限。
- `rules/AGENTS.md`：查证、最小改动、超时测试和上下文管理。

OpenCLI 是可选外部工具，本插件不自动安装或启动服务。
本插件不注册系统协议，也不改写 MCP 配置。
卸载时禁用并移除项目内的插件目录即可。
