param([ValidateSet('staging','production')][string]$Mode='staging',[string]$ConfigPath,[string]$HomePath)
$ErrorActionPreference='Stop'
if ($Mode -eq 'production') { throw 'Production mode is blocked in portable CLI' }
if (!(Get-Command node -ErrorAction SilentlyContinue)) { throw 'Install Node.js24 LTS yourself, then retry' }
if ($ConfigPath) { if ($HomePath) { throw 'Use ConfigPath or HomePath, not both' }; if ([IO.Path]::GetFileName($ConfigPath) -ne 'config.json') { throw 'ConfigPath must name profile config.json' }; $HomePath=[IO.Path]::GetDirectoryName([IO.Path]::GetFullPath($ConfigPath)) }
$cliArgs=@('stop','--mode','failover-staging'); if ($HomePath) { $cliArgs+=@('--home',$HomePath) }
& node (Join-Path $PSScriptRoot 'scripts/portable/unifind.mjs') @cliArgs
exit $LASTEXITCODE
