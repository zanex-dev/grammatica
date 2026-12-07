# Windows 本地脚本协议入口

仅在用户主动安装后注册当前用户的 `agyrun` 协议。脚本全部以 `$PSScriptRoot` 定位，不需要管理员权限。

```powershell
powershell -NoProfile -File .\install_agyrun.ps1
powershell -NoProfile -File .\install_agyrun.ps1 -Uninstall
```

安装器只管理 `HKCU\Software\Classes\agyrun`。安装会更新该协议已有注册；需要保留旧入口时先导出该键。
安装器不会自动运行示例或修改系统级注册表。

把需要执行的 `.ps1`、`.cmd` 或 `.bat` 放到本目录，示例位于 `examples/`，试用前自行复制到本目录。
例如访问 `agyrun://hello-silent?silent`，无窗口运行并把输出写入 `_out/hello-silent.txt`。
去掉 `?silent` 则打开保留结果的窗口。结果通知与 `_agyrun.log` 可用于核查退出码。
`git-status-silent.ps1` 只读显示本目录所属 Git 仓库状态；目录不在仓库内时如实返回 Git 错误。

名称必须匹配 `^[A-Za-z0-9_-]+$`，仅运行处理器同级的固定扩展名脚本，不接受路径、参数或任意命令。
`_agyrun.vbs` 隐藏启动协议处理器；只有用户明确选择窗口模式时显示子窗口。
只允许可信用户向启动目录写入脚本；网页也可以请求打开注册协议，名称白名单不等于执行授权沙箱。
不要把携带密钥或不可逆动作的脚本暴露为可点击入口。日志与 `_out/` 已由仓库忽略规则排除。
