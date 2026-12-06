param([string]$HomePath)
$ErrorActionPreference='Stop'
if (!(Get-Command node -ErrorAction SilentlyContinue)) { throw 'Install Node.js24 LTS yourself, then retry' }
$cliArgs=@('status','--mode','failover-staging'); if ($HomePath) { $cliArgs+=@('--home',$HomePath) }
& node (Join-Path $PSScriptRoot 'scripts/portable/unifind.mjs') @cliArgs
exit $LASTEXITCODE
