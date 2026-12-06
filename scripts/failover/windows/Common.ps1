Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$script:Repo = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../../..'))
function Private-Directory([string]$Path) {
    [void][IO.Directory]::CreateDirectory($Path)
    $acl = New-Object Security.AccessControl.DirectorySecurity
    $acl.SetAccessRuleProtection($true,$false)
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $rule = New-Object Security.AccessControl.FileSystemAccessRule($sid,'FullControl','ContainerInherit,ObjectInherit','None','Allow')
    $acl.AddAccessRule($rule); Set-Acl -LiteralPath $Path -AclObject $acl
}
function Save-Json($Object,[string]$Path) {
    $tmp = $Path + '.new'
    [IO.File]::WriteAllText($tmp,($Object | ConvertTo-Json -Depth 12),(New-Object Text.UTF8Encoding($false)))
    Move-Item -LiteralPath $tmp -Destination $Path -Force
}
function Read-Json([string]$Path) { Get-Content -LiteralPath $Path -Raw | ConvertFrom-Json }
function Hash-Text([string]$Text) {
    $sha=[Security.Cryptography.SHA256]::Create()
    try { ([BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($Text)))).Replace('-','').ToLowerInvariant() } finally { $sha.Dispose() }
}
function Sign-Fields([string]$Key,[object[]]$Fields) {
    foreach($f in $Fields) { if ([string]$f -match '[\r\n]') { throw 'Invalid canonical field' } }
    $h = New-Object Security.Cryptography.HMACSHA256
    try { $h.Key=[Text.Encoding]::UTF8.GetBytes($Key); ([BitConverter]::ToString($h.ComputeHash([Text.Encoding]::UTF8.GetBytes(($Fields -join "`n"))))).Replace('-','').ToLowerInvariant() } finally { $h.Dispose() }
}
function New-Nonce { $b=New-Object byte[] 16; $r=[Security.Cryptography.RandomNumberGenerator]::Create(); try {$r.GetBytes($b)} finally {$r.Dispose()}; ([BitConverter]::ToString($b)).Replace('-','').ToLowerInvariant() }
function Load-Configuration([string]$Mode,[string]$ConfigPath) {
    if (!$ConfigPath) { $ConfigPath=Join-Path $env:LOCALAPPDATA "UniFindFailover/$Mode/config.json" }
    $full=[IO.Path]::GetFullPath($ConfigPath)
    if ($full.StartsWith($script:Repo+[IO.Path]::DirectorySeparatorChar,[StringComparison]::OrdinalIgnoreCase)) {throw 'Configuration must be outside repository'}
    $c=Read-Json $full
    if ($c.Mode -cne $Mode -or $Mode -notin @('staging','production')) {throw 'Mode mismatch'}
    if ($c.BuildId -notmatch '^[a-f0-9]{7,64}$' -or $c.DatabaseId -notmatch '^[A-Za-z0-9_-]{3,128}$') {throw 'Invalid release/source configuration'}
    if ($c.TunnelImage -notmatch '^cloudflare/cloudflared@sha256:[a-f0-9]{64}$') {throw 'Pinned tunnel digest required'}
    $u=[uri]$c.ControlUrl
    if ($u.Scheme -ne 'https' -or $u.UserInfo -or $u.Query -or $u.Fragment -or $u.AbsolutePath -ne '/') {throw 'ControlUrl must be HTTPS origin'}
    $null=[DateTimeOffset]::Parse($c.TokenExpiresAt)
    if ($c.DeviceId -notmatch '^[A-Za-z0-9_-]{3,128}$') {throw 'Invalid device ID'}
    if ($c.CorsOrigins -notmatch '^https://[a-zA-Z0-9.-]+(:[0-9]+)?(,https://[a-zA-Z0-9.-]+(:[0-9]+)?)*$') {throw 'Explicit HTTPS browser origins required'}
    if ($c.TunnelMode -notin @('quick','named')) {throw 'Invalid tunnel mode'}
    if ($c.TunnelMode -eq 'named' -and $c.NamedOrigin -notmatch '^https://[a-z0-9]+([.-][a-z0-9]+)+$') {throw 'Named HTTPS origin required'}
    $c | Add-Member NoteProperty ConfigPath $full
    $c | Add-Member NoteProperty Home ([IO.Path]::GetDirectoryName($full))
    $c
}
function Load-Secrets($C) {
    Add-Type -AssemblyName System.Security
    $bytes=[IO.File]::ReadAllBytes((Join-Path $C.Home 'secrets.dpapi'))
    $plain=[Security.Cryptography.ProtectedData]::Unprotect($bytes,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)
    try {$s=[Text.Encoding]::UTF8.GetString($plain)|ConvertFrom-Json} finally {[Array]::Clear($plain,0,$plain.Length)}
    foreach($k in @('DatabaseUrl','JwtSecret','ProxySecret','DeviceToken')) {if (!$s.$k -or $s.$k -match '[\r\n]') {throw 'Missing or multiline secret'}}
    if ($s.JwtSecret.Length -lt 32 -or $s.ProxySecret.Length -lt 32) {throw 'Shared keys too short'}
    $db=[uri]$s.DatabaseUrl
    if ($db.Scheme -notin @('postgres','postgresql') -or !$db.Host -or $db.Fragment) {throw 'PostgreSQL TLS URI required'}
    $sslModes=@()
    foreach($part in $db.Query.TrimStart('?').Split('&')) {
        $kv=$part -split '=',2
        if ([uri]::UnescapeDataString($kv[0]) -ieq 'sslmode') {
            if ($kv.Length -ne 2) {throw 'Invalid TLS mode'}
            $sslModes+=([uri]::UnescapeDataString($kv[1]))
        }
    }
    if ($sslModes.Count -ne 1 -or $sslModes[0] -cne 'verify-full') {throw 'Exactly one sslmode=verify-full required'}
    $s
}
function Invoke-DockerSafe([string[]]$Arguments) {
    $result=& docker @Arguments 2>$null
    if ($LASTEXITCODE -ne 0) {throw 'Docker operation failed (details suppressed to protect secrets)'}
    $result
}
function Ensure-Docker {
    if (!(Get-Command docker -ErrorAction SilentlyContinue)) {throw 'Install Docker Desktop with Linux containers first'}
    if ($env:DOCKER_HOST -or $env:DOCKER_CONTEXT -or $env:DOCKER_TLS_VERIFY) {throw 'Remove Docker endpoint overrides; local Docker Desktop required'}
    $endpoint=(& docker context inspect --format '{{.Endpoints.docker.Host}}' 2>$null)
    if ($LASTEXITCODE -ne 0 -or $endpoint -notmatch '^npipe://') {throw 'Only local Windows Docker Desktop pipe contexts are allowed'}
    & docker info --format '{{.OSType}}' *> $null
    if ($LASTEXITCODE -ne 0) {
        $desktop=Join-Path $env:ProgramFiles 'Docker/Docker/Docker Desktop.exe'
        if (!(Test-Path -LiteralPath $desktop)) {throw 'Docker Desktop not found'}
        Start-Process -FilePath $desktop | Out-Null
    }
    $deadline=[DateTime]::UtcNow.AddSeconds(120)
    do { $os=& docker info --format '{{.OSType}}' 2>$null; if ($LASTEXITCODE -eq 0 -and $os -eq 'linux') {return}; Start-Sleep 3 } while ([DateTime]::UtcNow -lt $deadline)
    throw 'Linux Docker engine unavailable after 120 seconds'
}
function Compose($C,[string[]]$Arguments) {
    # Compose interpolation must not accept ambient repository or shell failover values.
    Get-ChildItem Env: | Where-Object {$_.Name -like 'FAILOVER_*' -or $_.Name -like 'COMPOSE_*'} | ForEach-Object {Remove-Item ('Env:'+$_.Name)}
    Invoke-DockerSafe (@('compose','--env-file',(Join-Path $C.Home 'runtime/compose.env'),'-f',(Join-Path $script:Repo 'docker-compose.failover.yml'),'--project-name',"unifind-ha-$($C.Mode)",'--profile',$C.Mode)+$Arguments)
}
function Control($C,$S,[string]$Operation,$Body) {
    [Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12
    $args=@{Uri=($C.ControlUrl.TrimEnd('/')+'/v1/device/'+$Operation);Headers=@{Authorization=('Bearer '+$S.DeviceToken)};TimeoutSec=12;MaximumRedirection=0;UseBasicParsing=$true;ErrorAction='Stop'}
    try {
        if ($Operation -eq 'status') {$args.Method='GET'} else {$args.Method='POST';$args.ContentType='application/json';$args.Body=($Body|ConvertTo-Json -Compress -Depth 8)}
        (Invoke-WebRequest @args).Content | ConvertFrom-Json
    } catch {throw "Control $Operation failed; credentials and response suppressed"}
}
function Lease-Operation($C,$S,$State,[string]$Operation) {
    $base=@{environment=$C.Mode;device_id=$C.DeviceId;instance_id=$State.instance_id;operation=$Operation}
    $challenge=Control $C $S challenge $base
    if ($challenge.nonce -notmatch '^[a-f0-9]{32}$' -or [DateTimeOffset]::Parse($challenge.expires_at) -le [DateTimeOffset]::UtcNow) {throw 'Invalid challenge'}
    $body=@{environment=$C.Mode;device_id=$C.DeviceId;instance_id=$State.instance_id;nonce=$challenge.nonce;origin=$State.origin}
    if ($Operation -eq 'register') {
        $body.build=$C.BuildId;$body.database_id=$C.DatabaseId;$body.auth_fingerprint=$State.auth_fingerprint
        $body.account_policy='rbac-v1';$body.api_contract='unifind-v1';$body.schema_contract='unifind-schema-ha-v1'
        $fields=@('unifind-register-v1',$C.Mode,$C.DeviceId,$State.instance_id,$challenge.nonce,$State.origin,$C.BuildId,$C.DatabaseId,$State.auth_fingerprint,'rbac-v1','unifind-v1','unifind-schema-ha-v1')
    } else {
        $body.lease_id=$State.lease_id;$body.generation=$State.generation
        $fields=@("unifind-$Operation-v1",$C.Mode,$C.DeviceId,$State.instance_id,$challenge.nonce,$State.lease_id,([string]$State.generation),$State.origin)
    }
    $body.proof=Sign-Fields $S.ProxySecret $fields
    Control $C $S $Operation $body
}
function Check-Ready($C,$S) {
    $json=Compose $C @('exec','-T','backend','/app/healthcheck','--json')
    $r=($json -join "`n")|ConvertFrom-Json
    $fp=Sign-Fields $S.JwtSecret @('unifind-ha-auth-v1',$C.DatabaseId,'HS256','rbac-v1')
    if ($r.status -cne 'ok' -or $r.db -cne 'ok' -or $r.schema -cne 'ok' -or $r.source_id -cne $C.DatabaseId -or $r.build -cne $C.BuildId -or $r.auth_fingerprint -cne $fp -or $r.account_policy -cne 'rbac-v1' -or $r.api_contract -cne 'unifind-v1' -or $r.schema_contract -cne 'unifind-schema-ha-v1' -or $r.ha_protocol -cne 'unifind-ha-v1') {throw 'Backend readiness/source/build/auth contract mismatch'}
    $fp
}
function Check-Ack($Ack) {
    if ($Ack.state -cne 'READY' -or !$Ack.lease_id -or [string]$Ack.generation -notmatch '^\d+$') {throw 'No valid READY acknowledgement'}
    $expires=[DateTimeOffset]::Parse($Ack.expires_at);$server=[DateTimeOffset]::Parse($Ack.server_time)
    if ([Math]::Abs(($server-[DateTimeOffset]::UtcNow).TotalSeconds) -gt 30 -or ($expires-$server).TotalSeconds -gt 95 -or $expires -le [DateTimeOffset]::UtcNow.AddSeconds(30)) {throw 'Invalid or stale lease acknowledgement'}
}
function Fresh-Status($C,$S,$State) {
    $r=Control $C $S status $null
    if ($r.environment -cne $C.Mode -or $r.secondary.registered -ne $true -or $r.secondary.lease_id -cne $State.lease_id -or $r.secondary.instance_id -cne $State.instance_id -or [string]$r.secondary.generation -cne [string]$State.generation -or [Math]::Abs(([DateTimeOffset]::Parse($r.observed_at)-[DateTimeOffset]::UtcNow).TotalSeconds) -gt 30 -or [DateTimeOffset]::Parse($r.secondary.lease_expires_at) -lt [DateTimeOffset]::Parse($State.expires_at).AddSeconds(-2)) {throw 'Fresh registry status did not confirm lease'}
}
function State-Path($C) {Join-Path $C.Home 'state.json'}
