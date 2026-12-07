param(
    [Parameter(Mandatory = $true)][string]$OutputDir,
    [ValidateRange(1, 60)][int]$RefreshSeconds = 2,
    [switch]$Once
)
$ErrorActionPreference = 'Stop'
$Target = (Resolve-Path -LiteralPath $OutputDir).ProviderPath
do {
    foreach ($Name in @('build', 'resume', 'review', 'resume-review')) {
        $Live = Join-Path $Target "$Name\live.json"
        if (Test-Path -LiteralPath $Live -PathType Leaf) {
            Write-Output "[$Name]"
            Get-Content -LiteralPath $Live -Encoding UTF8 -Raw
        }
    }
    $Result = Join-Path $Target 'result.json'
    if (Test-Path -LiteralPath $Result -PathType Leaf) {
        $State = Get-Content -LiteralPath $Result -Encoding UTF8 -Raw | ConvertFrom-Json
        Write-Output "running=$($State.running) exit_code=$($State.exit_code) session_id=$($State.session_id)"
        if (-not $State.running) { break }
    }
    if ($Once) { break }
    Start-Sleep -Seconds $RefreshSeconds
} while ($true)
