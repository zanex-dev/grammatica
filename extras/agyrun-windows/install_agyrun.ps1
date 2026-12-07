param([switch]$Uninstall)
$ErrorActionPreference = 'Stop'
$Key = 'HKCU:\Software\Classes\agyrun'
if ($Uninstall) {
    if (Test-Path -LiteralPath $Key) { Remove-Item -LiteralPath $Key -Recurse -Force }
    Write-Output 'agyrun protocol unregistered for the current user.'
    exit 0
}
$Handler = Join-Path $PSScriptRoot '_agyrun.vbs'
if (-not (Test-Path -LiteralPath $Handler -PathType Leaf)) { throw "Missing handler: $Handler" }
$Wscript = Join-Path $env:SystemRoot 'System32\wscript.exe'
New-Item -Path "$Key\shell\open\command" -Force | Out-Null
Set-Item -LiteralPath $Key -Value 'URL:agyrun Protocol'
New-ItemProperty -LiteralPath $Key -Name 'URL Protocol' -Value '' -PropertyType String -Force | Out-Null
Set-Item -LiteralPath "$Key\shell\open\command" -Value ('"{0}" "{1}" "%1"' -f $Wscript, $Handler)
Write-Output "agyrun protocol registered: $PSScriptRoot"
