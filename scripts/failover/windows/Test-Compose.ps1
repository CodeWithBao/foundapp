# Schema/interpolation only. Does not build, pull, start or connect to containers.
. (Join-Path $PSScriptRoot 'Common.ps1')
$dir=Join-Path ([IO.Path]::GetTempPath()) ('unifind-compose-test-'+[guid]::NewGuid().ToString('N'))
[void][IO.Directory]::CreateDirectory($dir)
try {
    foreach($name in @('database_url','jwt_secret','proxy_secret','database_ca','tunnel_token')) {[IO.File]::WriteAllText((Join-Path $dir $name),'offline-placeholder')}
    $lines=@('FAILOVER_MODE=staging',('FAILOVER_BACKEND_IMAGE=sha256:'+('a'*64)),'FAILOVER_BUILD_ID=abcdef123','FAILOVER_DATABASE_ID=offline-test-source',('FAILOVER_TUNNEL_IMAGE=cloudflare/cloudflared@sha256:'+('b'*64)),('FAILOVER_PRIVATE_DIR='+$dir.Replace('\','/')),'FAILOVER_CORS_ORIGINS=https://offline.example',('FAILOVER_TUNNEL_COMMAND='''+'["tunnel","--no-autoupdate","--url","http://backend:8080"]'+''''))
    $envPath=Join-Path $dir 'compose.env';[IO.File]::WriteAllLines($envPath,$lines)
    Get-ChildItem Env: | Where-Object {$_.Name -like 'FAILOVER_*' -or $_.Name -like 'COMPOSE_*'} | ForEach-Object {Remove-Item ('Env:'+$_.Name)}
    foreach($profile in @('staging','production')) {
        & docker compose --env-file $envPath -f (Join-Path $script:Repo 'docker-compose.failover.yml') --profile $profile config --quiet
        if ($LASTEXITCODE -ne 0) {throw 'Compose schema check failed'}
    }
    Write-Output 'PASS: compose config --quiet for separate staging/production profiles with disposable placeholders only. No containers started.'
} finally {Remove-Item -LiteralPath $dir -Recurse -Force}
