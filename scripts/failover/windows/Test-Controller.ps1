# Offline-only parser and protocol tests. No Docker engine, HTTP or real credential access.
$ErrorActionPreference='Stop'
$repo=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../../..'))
$paths=@(Get-ChildItem -LiteralPath $PSScriptRoot -Filter '*.ps1')+@(Get-Item -LiteralPath (Join-Path $repo 'Bat-UniFind-Server.ps1'))+@(Get-Item -LiteralPath (Join-Path $repo 'Tat-UniFind-Server.ps1'))
foreach($path in $paths) {
    $tokens=$null;$errors=$null
    $null=[Management.Automation.Language.Parser]::ParseFile($path.FullName,[ref]$tokens,[ref]$errors)
    if ($errors.Count) {throw ($errors|Out-String)}
}
. (Join-Path $PSScriptRoot 'Common.ps1')
function Assert($condition,$message) {if (!$condition) {throw $message}}
Assert ((Sign-Fields 'key' @('The quick brown fox jumps over the lazy dog')) -ceq 'f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8') 'HMAC vector failed'
Assert ((New-Nonce) -cmatch '^[a-f0-9]{32}$') 'Nonce format failed'
$failed=$false;try {Sign-Fields key @("bad`nfield")|Out-Null} catch {$failed=$true};Assert $failed 'Canonical newline accepted'
$c=[pscustomobject]@{Mode='staging';DeviceId='offline-device';BuildId='abcdef123';DatabaseId='offline-source'}
$s=[pscustomobject]@{ProxySecret='offline-only-test-key-not-a-real-secret'}
$state=[pscustomobject]@{instance_id='offline-instance';origin='https://offline.trycloudflare.com';auth_fingerprint=('a'*64);lease_id='lease-test';generation=3;expires_at=[DateTimeOffset]::UtcNow.AddSeconds(85).ToString('o')}
$script:calls=@()
function Control($C,$S,[string]$Operation,$Body) {
    $script:calls+=@{operation=$Operation;body=$Body}
    if ($Operation -eq 'challenge') {return [pscustomobject]@{nonce=('b'*32);expires_at=[DateTimeOffset]::UtcNow.AddSeconds(30).ToString('o')}}
    if ($Operation -eq 'status') {return [pscustomobject]@{environment='staging';observed_at=[DateTimeOffset]::UtcNow.ToString('o');secondary=[pscustomobject]@{registered=$true;lease_id='lease-test';generation=3;instance_id='offline-instance';lease_expires_at=$state.expires_at}}}
    return [pscustomobject]@{state='READY';lease_id='lease-test';generation=3;expires_at=$state.expires_at;server_time=[DateTimeOffset]::UtcNow.ToString('o')}
}
$ack=Lease-Operation $c $s $state register
$body=$script:calls[1].body
$expected=Sign-Fields $s.ProxySecret @('unifind-register-v1','staging','offline-device','offline-instance',('b'*32),'https://offline.trycloudflare.com','abcdef123','offline-source',('a'*64),'rbac-v1','unifind-v1','unifind-schema-ha-v1')
Assert ($body.proof -ceq $expected) 'URL-bound registration canonical mismatch'
Check-Ack $ack;Fresh-Status $c $s $state
$null=Lease-Operation $c $s $state renew
$body=$script:calls[$script:calls.Count-1].body
Assert ($body.proof -ceq (Sign-Fields $s.ProxySecret @('unifind-renew-v1','staging','offline-device','offline-instance',('b'*32),'lease-test','3','https://offline.trycloudflare.com'))) 'Renew canonical mismatch'
$null=Lease-Operation $c $s $state revoke
$body=$script:calls[$script:calls.Count-1].body
Assert ($body.proof -ceq (Sign-Fields $s.ProxySecret @('unifind-revoke-v1','staging','offline-device','offline-instance',('b'*32),'lease-test','3','https://offline.trycloudflare.com'))) 'Revoke canonical mismatch'
$state.instance_id='wrong-instance';$failed=$false
try {Fresh-Status $c $s $state} catch {$failed=$true};Assert $failed 'Mismatched instance accepted'
$ack.state='Unknown';$failed=$false
try {Check-Ack $ack} catch {$failed=$true};Assert $failed 'Fake READY accepted'
$tmp=Join-Path ([IO.Path]::GetTempPath()) ('unifind-offline-test-'+[guid]::NewGuid().ToString('N'))
try {
    Private-Directory $tmp
    Add-Type -AssemblyName System.Security
    $synthetic=@{DatabaseUrl='postgresql://offline:offline@db.invalid/offline?sslmode=verify-full';JwtSecret=('j'*32);ProxySecret=('p'*32);DeviceToken='offline-token';TunnelToken=''}
    foreach($bad in @($false,$true)) {
        if ($bad) {$synthetic.DatabaseUrl+='&sslmode=disable'}
        $plain=[Text.Encoding]::UTF8.GetBytes(($synthetic|ConvertTo-Json -Compress))
        try {$cipher=[Security.Cryptography.ProtectedData]::Protect($plain,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser);[IO.File]::WriteAllBytes((Join-Path $tmp 'secrets.dpapi'),$cipher)} finally {[Array]::Clear($plain,0,$plain.Length)}
        $failed=$false
        try {$loaded=Load-Secrets ([pscustomobject]@{Home=$tmp})} catch {$failed=$true}
        Assert ($failed -eq $bad) 'DPAPI synthetic secret/TLS duplicate validation failed'
    }
} finally {Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue}
Write-Output 'PASS: PowerShell parser; HMAC/nonce; registration/renew/revoke mocks; negative ACK/instance; synthetic DPAPI/private ACL and TLS duplicate tests. No live assertions performed.'
