$ErrorActionPreference = 'Stop'
git -C $PSScriptRoot status --short
exit $LASTEXITCODE
