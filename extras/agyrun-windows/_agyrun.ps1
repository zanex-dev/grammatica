# agyrun:// 协议处理器
# 只允许运行本目录下的同名 .cmd / .bat / .ps1，其他一律拒绝
#   agyrun://名字         → 弹出窗口执行，执行完窗口保留
#   agyrun://名字?silent  → 静默执行（无窗口），结束后右下角通知结果，输出写入 _out\名字.txt
param([string]$Url)

$Dir = $PSScriptRoot
$Log = Join-Path $Dir '_agyrun.log'
function Write-Log($m) { Add-Content -Path $Log -Value "$(Get-Date -Format s) $m" -Encoding UTF8 }
trap { Write-Log "ERROR: $_"; exit 1 }

Add-Type -AssemblyName System.Windows.Forms, System.Drawing
function Show-Notify($title, $text, $icon = 'Info') {
    $n = New-Object System.Windows.Forms.NotifyIcon
    $n.Icon = [System.Drawing.SystemIcons]::Information
    $n.Visible = $true
    $n.ShowBalloonTip(5000, $title, $text, $icon)
    Start-Sleep -Seconds 6
    $n.Dispose()
}

Write-Log "url=[$Url]"
$Body   = ($Url -replace '^agyrun:(//)?', '').Trim(' ', '"')
$Silent = $Body -match '[?&]silent\b'
$Name   = [uri]::UnescapeDataString(($Body -split '\?')[0]).Trim('/')

if ($Name -notmatch '^[A-Za-z0-9_-]+$') {
    Write-Log "REJECT name=[$Name]"
    [System.Windows.Forms.MessageBox]::Show("拒绝执行：非法名称 '$Name'", "agyrun") | Out-Null
    exit 1
}

foreach ($ext in '.cmd', '.bat', '.ps1') {
    $f = Join-Path $Dir "$Name$ext"
    if (-not (Test-Path $f)) { continue }
    Write-Log "RUN $f silent=$Silent"

    if (-not $Silent) {
        if ($ext -eq '.ps1') {
            Start-Process powershell.exe -ArgumentList "-NoProfile -ExecutionPolicy Bypass -NoExit -File `"$f`"" -WorkingDirectory $Dir
        } else {
            Start-Process cmd.exe -ArgumentList "/k `"$f`"" -WorkingDirectory $Dir
        }
        exit 0
    }

    # 静默模式：隐藏窗口执行，输出落盘，结束后通知
    $OutDir = Join-Path $Dir '_out'
    New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
    $Out = Join-Path $OutDir "$Name.txt"
    if ($ext -eq '.ps1') {
        $p = Start-Process powershell.exe -ArgumentList "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -Command `"& '$f' *> '$Out'`"" -WorkingDirectory $Dir -WindowStyle Hidden -Wait -PassThru
    } else {
        $p = Start-Process cmd.exe -ArgumentList "/c `"`"$f`" < nul > `"$Out`" 2>&1`"" -WorkingDirectory $Dir -WindowStyle Hidden -Wait -PassThru
    }
    $code = $p.ExitCode
    Write-Log "DONE $Name exit=$code out=$Out"
    $tail = (Get-Content $Out -Tail 3 -ErrorAction SilentlyContinue) -join "`n"
    if ($code -eq 0) { Show-Notify "agyrun ✓ $Name" ($(if ($tail) { $tail } else { '执行完成' })) }
    else             { Show-Notify "agyrun ✗ $Name (exit $code)" ($(if ($tail) { $tail } else { '执行失败，详见 _out' })) 'Error' }
    exit $code
}
Write-Log "NOTFOUND name=[$Name]"
[System.Windows.Forms.MessageBox]::Show("找不到启动项：$Name`n目录：$Dir", "agyrun") | Out-Null
exit 1