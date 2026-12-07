' agyrun:// 无窗口入口：由 wscript 启动，PowerShell 处理器完全隐藏，不闪窗
Dim sh, arg
Set sh = CreateObject("WScript.Shell")
arg = ""
If WScript.Arguments.Count > 0 Then arg = Replace(WScript.Arguments(0), """", "")
sh.Run "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & _
       CreateObject("Scripting.FileSystemObject").GetParentFolderName(WScript.ScriptFullName) & _
       "\_agyrun.ps1"" """ & arg & """", 0, False