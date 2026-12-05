param([ValidateSet('staging','production')][string]$Mode='staging',[Parameter(Mandatory=$true)][string]$ControlUrl,[Parameter(Mandatory=$true)][string]$DeviceId,[Parameter(Mandatory=$true)][string]$TokenExpiresAt,[Parameter(Mandatory=$true)][string]$DatabaseId,[Parameter(Mandatory=$true)][string]$BuildId,[Parameter(Mandatory=$true)][string]$TunnelImage,[ValidateSet('quick','named')][string]$TunnelMode='quick',[string]$NamedOrigin='',[string]$DatabaseCaFile='',[Parameter(Mandatory=$true)][string]$CorsOrigins,[string]$HomePath)
. (Join-Path $PSScriptRoot 'Common.ps1')
if (!$HomePath) {$HomePath=Join-Path $env:LOCALAPPDATA "UniFindFailover/$Mode"}
$HomePath=[IO.Path]::GetFullPath($HomePath)
if ($HomePath.StartsWith($script:Repo,[StringComparison]::OrdinalIgnoreCase)) {throw 'External private directory required'}
if (Test-Path -LiteralPath (Join-Path $HomePath 'state.json')) {throw 'Stop existing instance before reprovisioning'}
Private-Directory $HomePath
$c=@{CorsOrigins=$CorsOrigins;Mode=$Mode;ControlUrl=$ControlUrl;DeviceId=$DeviceId;TokenExpiresAt=$TokenExpiresAt;DatabaseId=$DatabaseId;BuildId=$BuildId;TunnelImage=$TunnelImage;TunnelMode=$TunnelMode;NamedOrigin=$NamedOrigin;DatabaseCaFile=$DatabaseCaFile}
# Configuration has no secrets. Production can be provisioned but cannot activate.
Save-Json $c (Join-Path $HomePath 'config.json')
$s=@{TunnelToken=''}
foreach($key in @('DatabaseUrl','JwtSecret','ProxySecret','DeviceToken')) {
    $secure=Read-Host "Enter $key (not echoed; never pass as arguments)" -AsSecureString
    $ptr=[Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
    try {$s[$key]=[Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr)} finally {[Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr);$secure.Dispose()}
}
if ($TunnelMode -eq 'named') {
    $secure=Read-Host 'Enter limited named tunnel token' -AsSecureString
    $ptr=[Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
    try {$s.TunnelToken=[Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr)} finally {[Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr);$secure.Dispose()}
}
Add-Type -AssemblyName System.Security
$plain=[Text.Encoding]::UTF8.GetBytes(($s|ConvertTo-Json -Compress))
try {$cipher=[Security.Cryptography.ProtectedData]::Protect($plain,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser);[IO.File]::WriteAllBytes((Join-Path $HomePath 'secrets.dpapi'),$cipher)} finally {[Array]::Clear($plain,0,$plain.Length);$s=$null}
Write-Output 'Provisioned outside repository with current-user DPAPI and private ACL. No containers started. Build artifact explicitly next.'
