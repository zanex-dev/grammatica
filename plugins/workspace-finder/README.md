# Workspace Finder

Antigravity 侧栏文件浏览器，保留缩略图、最近文件、目录定位、复制文件与默认程序打开。
`sidecar_sdk` 由宿主提供，独立 Node 环境仅能检查语法。

将本目录复制到项目 `.agents/plugins/workspace-finder/` 并在宿主启用。
在宿主启动环境中显式设置 `WORKSPACE_FINDER_ROOTS`：

```powershell
$env:WORKSPACE_FINDER_ROOTS = 'D:\Projects\example;D:\Projects\assets'
```

POSIX 使用冒号分隔，例如 `/srv/projects/example:/srv/projects/assets`。
未配置目录时显示空列表；插件不会自动浏览用户主目录。
路径经过真实路径边界检查；缩略图限制 25 MiB，最近文件扫描深度限制为 4。
默认首页展示所有配置根目录的最近文件，Project 按钮进入第一个目录。

Windows 桌面操作由用户点击面板按钮触发，可复制原文件或路径、定位资源管理器及打开 VS Code。
复制操作会修改系统剪贴板；浏览与缩略图不会执行复制操作。
仅把愿意在面板展示的项目目录加入根目录列表，不要配置系统个人媒体目录或密钥目录。
插件需要宿主和真实桌面支持；隐藏会话中的桌面操作可能无法显示窗口。
