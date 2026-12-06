param([ValidateSet('Start','Stop','Status','Keep')][string]$Action='Status',[ValidateSet('staging','production')][string]$Mode='staging',[string]$ConfigPath)
. (Join-Path $PSScriptRoot 'Common.ps1')
function Write-Runtime($C,$S) {
    $dir=Join-Path $C.Home 'runtime';Private-Directory $dir
    foreach($pair in @(@('database_url','DatabaseUrl'),@('jwt_secret','JwtSecret'),@('proxy_secret','ProxySecret'),@('tunnel_token','TunnelToken'))) {
        [IO.File]::WriteAllText((Join-Path $dir $pair[0]),[string]$S.($pair[1]),(New-Object Text.UTF8Encoding($false)))
    }
    $ca='';if ($C.DatabaseCaFile) {$ca=[IO.File]::ReadAllText($C.DatabaseCaFile)}
    [IO.File]::WriteAllText((Join-Path $dir 'database_ca'),$ca,(New-Object Text.UTF8Encoding($false)))
    $manifest=Read-Json (Join-Path $C.Home 'artifact.json')
    if ($manifest.build_id -cne $C.BuildId -or $manifest.image_id -notmatch '^sha256:[a-f0-9]{64}$') {throw 'Reviewed artifact manifest missing/mismatch'}
    $actual=Invoke-DockerSafe @('image','inspect','--format','{{.Id}}',$manifest.image_id)
    if ($actual -cne $manifest.image_id -or (Hash-Text ($manifest.files -join "`n")) -cne $manifest.source_hash) {throw 'Exact artifact unavailable or manifest corrupted; explicitly run Build-Artifact first'}
    $imageMetadata=(Invoke-DockerSafe @('image','inspect',$manifest.image_id) | Out-String | ConvertFrom-Json)
    $label=$imageMetadata[0].Config.Labels.'org.unifind.source-sha256'
    if ($label -cne $manifest.source_hash -or $imageMetadata[0].Config.Labels.'org.unifind.build-id' -cne $C.BuildId) {throw 'Artifact source/build label mismatch'}
    $cmd='["tunnel","--no-autoupdate","--url","http://backend:8080"]'
    if ($C.TunnelMode -eq 'named') {
        if (!$S.TunnelToken) {throw 'Named tunnel token missing'}
        $cmd='["tunnel","--no-autoupdate","run","--token-file","/run/secrets/tunnel_token"]'
    }
    $lines=@("FAILOVER_CORS_ORIGINS=$($C.CorsOrigins)","FAILOVER_MODE=$($C.Mode)","FAILOVER_BACKEND_IMAGE=$($manifest.image_id)","FAILOVER_BUILD_ID=$($C.BuildId)","FAILOVER_DATABASE_ID=$($C.DatabaseId)","FAILOVER_TUNNEL_IMAGE=$($C.TunnelImage)","FAILOVER_PRIVATE_DIR=$($dir.Replace('\','/'))",("FAILOVER_TUNNEL_COMMAND='"+$cmd+"'"))
    [IO.File]::WriteAllLines((Join-Path $dir 'compose.env'),$lines,(New-Object Text.UTF8Encoding($false)))
}
function Wait-Drain($C,$S,$State) {
    $acked=$false
    try {
        $ack=Lease-Operation $C $S $State revoke
        if ($ack.state -cne 'DRAINING' -or [string]$ack.generation -cne [string]$State.generation) {throw 'Invalid revoke acknowledgement'}
        $until=[DateTimeOffset]::Parse($ack.drain_until)
        if ($until -gt [DateTimeOffset]::UtcNow.AddSeconds(100)) {throw 'Invalid drain deadline'}
        $acked=$true
        # Always allow the full protocol drain even when local clock differs slightly.
        $until=[DateTimeOffset]::UtcNow.AddSeconds(65)
    } catch {
        Write-Warning 'Revoke NOT confirmed. Waiting conservative lease expiry plus drain; not claiming remote safe stop.'
        # Last acknowledged expiry is not enough if a renew request timed out after being applied.
        # From last possible request completion, wait full TTL + clock allowance + drain.
        $until=[DateTimeOffset]::UtcNow.AddSeconds(90+30+65)
    }
    while ([DateTimeOffset]::UtcNow -lt $until) {Start-Sleep 1}
    $acked
}
function Stop-Local($C) {
    Compose $C @('stop','--timeout','15','cloudflared','backend') | Out-Null
    Remove-Item -LiteralPath (Join-Path $C.Home 'runtime') -Recurse -Force
}
try {
    $c=Load-Configuration $Mode $ConfigPath
    $state=$null
    if ($Action -in @('Start','Keep')) {
        if ($Mode -eq 'production') {throw 'Production activation is blocked in this release'}
        if ([DateTimeOffset]::Parse($c.TokenExpiresAt) -le [DateTimeOffset]::UtcNow.AddMinutes(5)) {throw 'Enrollment expired or expires within five minutes'}
    }
    # Serialize interactive start/stop without locking out cooperative keeper shutdown.
    $operationLock=$null
    if ($Action -in @('Start','Stop')) {$operationLock=[IO.File]::Open((Join-Path $c.Home 'operation.lock'),'OpenOrCreate','ReadWrite','None')}
    if ($Action -eq 'Status') {
        try {
            $s=Load-Secrets $c;$r=Control $c $s status $null
            if ([Math]::Abs(([DateTimeOffset]::Parse($r.observed_at)-[DateTimeOffset]::UtcNow).TotalSeconds) -gt 30) {throw 'Stale status'}
            Write-Output ("Registry observed {0}; secondary={1}; registered={2}; lease expiry={3}" -f $r.observed_at,$r.secondary.state,$r.secondary.registered,$r.secondary.lease_expires_at)
        } catch {Write-Output 'Unknown: registry status unavailable, expired credential, or stale observation';exit 2}
        exit 0
    }
    $s=Load-Secrets $c
    if ($Action -eq 'Stop') {
        if (!(Test-Path -LiteralPath (State-Path $c))) {throw 'Unknown: no owned instance state; refusing to stop or revoke an unidentified project'}
        $state=Read-Json (State-Path $c)
        [IO.File]::WriteAllText((Join-Path $c.Home 'stop.request'),$state.instance_id)
        # Cooperative keeper exit; never kill a PID (PID reuse is unsafe).
        $deadline=[DateTime]::UtcNow.AddSeconds(35)
        while ((Test-Path -LiteralPath (Join-Path $c.Home 'keeper.active')) -and [DateTime]::UtcNow -lt $deadline) {Start-Sleep 1}
        if (Test-Path -LiteralPath (Join-Path $c.Home 'keeper.active')) {throw 'Keeper has not acknowledged stop; refusing concurrent revoke'}
        $state=Read-Json (State-Path $c)
        $ack=Wait-Drain $c $s $state
        Ensure-Docker;Stop-Local $c
        Remove-Item -LiteralPath (State-Path $c) -Force
        if (!$ack) {Write-Output 'Stopped exact local project after conservative expiry+drain fallback; remote revoke was NOT confirmed';exit 2}
        Write-Output 'Revoke acknowledged, drain completed, exact local tunnel/backend stopped';exit 0
    }
    if ($Action -eq 'Keep') {
        $lock=$null
        try {
            $lock=[IO.File]::Open((Join-Path $c.Home 'keeper.lock'),'OpenOrCreate','ReadWrite','None')
            [IO.File]::WriteAllText((Join-Path $c.Home 'keeper.active'),'active')
            $state=Read-Json (State-Path $c)
            while (!(Test-Path -LiteralPath (Join-Path $c.Home 'stop.request'))) {
                Start-Sleep 20
                if (Test-Path -LiteralPath (Join-Path $c.Home 'stop.request')) {break}
                if ([DateTimeOffset]::Parse($c.TokenExpiresAt) -le [DateTimeOffset]::UtcNow.AddSeconds(30)) {throw 'Enrollment expiring'}
                $null=Check-Ready $c $s
                $running=Compose $c @('ps','--status','running','--services')
                if ($running -notcontains 'cloudflared' -or $running -notcontains 'backend') {throw 'Owned container unavailable'}
                if ($c.TunnelMode -eq 'quick') {
                    $logs=Compose $c @('logs','--no-color','--tail','100','cloudflared')
                    $urls=[regex]::Matches(($logs -join "`n"),'https://[a-z0-9-]+\.trycloudflare\.com\b')
                    if (!$urls.Count -or $urls[$urls.Count-1].Value -cne $state.origin) {throw 'Tunnel URL changed or cannot be confirmed'}
                }
                $ack=Lease-Operation $c $s $state renew;Check-Ack $ack
                if ($ack.lease_id -cne $state.lease_id -or [string]$ack.generation -cne [string]$state.generation) {throw 'Lease identity changed'}
                $state.expires_at=$ack.expires_at; $state.local_state='Unknown'
                Save-Json $state (State-Path $c)
                Fresh-Status $c $s $state
                $state.local_state='READY';Save-Json $state (State-Path $c)
            }
        } catch {
            if ($null -ne $lock) {
                if ($null -ne $state) {$state.local_state='Unknown';Save-Json $state (State-Path $c);$null=Wait-Drain $c $s $state}
                try {Stop-Local $c} catch {Write-Warning 'Local stop failed; registry lease will expire; inspect Docker Desktop'}
            }
        } finally {
            if ($null -ne $lock) {Remove-Item -LiteralPath (Join-Path $c.Home 'keeper.active') -Force -ErrorAction SilentlyContinue;$lock.Dispose()}
        }
        exit 0
    }
    Ensure-Docker
    if (Test-Path -LiteralPath (State-Path $c)) {throw 'Existing instance state found: use status/stop before starting another generation'}
    Remove-Item -LiteralPath (Join-Path $c.Home 'stop.request') -Force -ErrorAction SilentlyContinue
    Write-Runtime $c $s
    $state=@{instance_id=([guid]::NewGuid().ToString('N'));origin='';lease_id='';generation=0;expires_at='';auth_fingerprint='';local_state='Starting'}
    Save-Json $state (State-Path $c)
    try {
        Compose $c @('config','--quiet') | Out-Null
        Compose $c @('up','-d','--no-build','backend') | Out-Null
        $deadline=[DateTime]::UtcNow.AddSeconds(90)
        do {try {$state.auth_fingerprint=Check-Ready $c $s;break} catch {if ([DateTime]::UtcNow -ge $deadline) {throw 'Backend did not become ready'};Start-Sleep 3}} while ($true)
        Compose $c @('up','-d','--no-build','cloudflared') | Out-Null
        if ($c.TunnelMode -eq 'named') {$state.origin=$c.NamedOrigin} else {
            $deadline=[DateTime]::UtcNow.AddSeconds(90)
            do {
                $logs=Compose $c @('logs','--no-color','--tail','100','cloudflared')
                $matches=[regex]::Matches(($logs -join "`n"),'https://[a-z0-9-]+\.trycloudflare\.com\b')
                if ($matches.Count -gt 0) {$state.origin=$matches[$matches.Count-1].Value;break}
                Start-Sleep 2
            } while ([DateTime]::UtcNow -lt $deadline)
            if (!$state.origin) {throw 'No actual Quick Tunnel URL observed'}
        }
        Save-Json $state (State-Path $c)
        $ack=Lease-Operation $c $s $state register;Check-Ack $ack
        $state.lease_id=$ack.lease_id;$state.generation=$ack.generation;$state.expires_at=$ack.expires_at
        Save-Json $state (State-Path $c)
        Fresh-Status $c $s $state
        $state.local_state='READY';Save-Json $state (State-Path $c)
        $ps=Join-Path $env:SystemRoot 'System32/WindowsPowerShell/v1.0/powershell.exe'
        # Arguments contain public paths/mode only. Enrollment and signing keys stay DPAPI/in memory.
        $args='-NoProfile -ExecutionPolicy Bypass -File "'+$PSCommandPath+'" -Action Keep -Mode '+$Mode+' -ConfigPath "'+$c.ConfigPath+'"'
        Start-Process -FilePath $ps -ArgumentList $args -WindowStyle Hidden | Out-Null
        $deadline=[DateTime]::UtcNow.AddSeconds(8)
        while (!(Test-Path -LiteralPath (Join-Path $c.Home 'keeper.active')) -and [DateTime]::UtcNow -lt $deadline) {Start-Sleep 1}
        if (!(Test-Path -LiteralPath (Join-Path $c.Home 'keeper.active'))) {throw 'Persistent keeper failed to start'}
        Write-Output 'READY: remote registration ACK and fresh matching registry status confirmed; keeper running'
    } catch {
        $state.local_state='Unknown';Save-Json $state (State-Path $c)
        # Even register can time out after server accepted it. Never assume no lease.
        $null=Wait-Drain $c $s $state
        try {Stop-Local $c} catch {}
        throw 'Activation failed; readiness not claimed. Inspect safe status and use stop to reconcile.'
    }
} catch {
    if ($Action -eq 'Status') {Write-Output 'Unknown: configuration or registry status unavailable';exit 2}
    # Runtime exceptions may contain URI/secret parser input. Never print raw exceptions.
    Write-Error 'Operation failed safely. Production activation is disabled; check provisioning, token expiry, release manifest, local Docker, and safe status. No READY/stop confirmation is implied.';exit 1
}
