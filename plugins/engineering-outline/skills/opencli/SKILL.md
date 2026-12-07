---
name: opencli
description: 通过本地命令行拉取 GitHub Trending、HF、arXiv、HN、V2EX、OSV/NVD 等站点结构化榜单、论文或包数据时激活。
---

# OpenCLI（一手源与登录态站点确定性直连工具）

本技能封装全局安装的 `@jackwener/opencli`（`opencli.cmd`），平时 **0 常驻后台进程、0 内存占用**，按需执行后即刻退出，用于替代脆弱爬虫或泛化网页摘要，精准贯彻「一手官方源优先 · 二级社区交叉验证」。

## 1. Windows PowerShell 调用铁律（防策略拦截 & 防旁路审查延迟）

1. **必须显式带 `.cmd` 后缀**：始终调用 `opencli.cmd ...`（避免 PowerShell `ExecutionPolicy` 拦截 `opencli.ps1` 包装脚本）。
2. **纯单行直调（零管道符）**：在 `run_command` 中严禁拼接 `;`、`|`、`>` 或 `2>&1`（避免触发旁路风险审查延迟）；直接利用原生 `--limit <N>` 与 `-f plain`（或 `-f md` / `-f json`）控制输出体量，防止撑爆上下文。
3. **先探参数再执行**：遇到不熟悉的子命令，先单行跑 `opencli.cmd <site> --help` 或 `opencli.cmd <site> <cmd> --help -f json`，严禁盲猜参数。

---

## 2. 两类站点模式与常用单行速查

### A. 免登录公开直连（纯 Node HTTP，无需浏览器扩展即可秒回）

涵盖学术、开源、包管理与技术社区（执行完毕进程即刻销毁，`daemon` 保持关闭）：

```powershell
# GitHub 实时趋势榜（daily / weekly / monthly）
opencli.cmd github-trending repos --since daily -f plain

# Hugging Face 每日热门论文 / 指定 arXiv 编号论文完整摘要与元数据
opencli.cmd hf top -f plain
opencli.cmd hf paper 2502.18600 -f plain

# arXiv 检索、Hacker News 热榜、V2EX 热帖
opencli.cmd arxiv search "Prompt Repetition" --limit 5 -f plain
opencli.cmd hackernews top --limit 10 -f plain
opencli.cmd v2ex hot --limit 10 -f plain

# 其它公开适配器按关键词检索（如 npm / pypi / crates / osv / nvd / semanticscholar / openreview）
opencli.cmd list vulnerability
```

### B. 复用桌面 Chrome 登录态站点（知乎 / 小红书 / B站 / Linux.do / X 等）

此类适配器通过本地回环 `127.0.0.1:19825` 与用户真实桌面 Chrome 中的 **OpenCLI Browser Bridge** 扩展通信（Cookie 永不出浏览器）：

```powershell
# 诊断桌面 Chrome 桥接扩展是否在线连接
opencli.cmd doctor

# 桥接在线时直调登录态站点（只读操作优先）
opencli.cmd zhihu hot -f plain
opencli.cmd bilibili hot --limit 10 -f plain
```

- **未连接处理**：若返回 `extension_not_connected`，停止重试，请用户在浏览器中开启 OpenCLI Browser Bridge；也可改用可用的公开检索工具。
- **写操作红线**：凡标记为 `[write]` 的动作（发帖、评论、点赞、关注），未经用户当轮明确授权**严禁调用**。
