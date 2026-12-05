param([ValidateSet('staging','production')][string]$Mode='staging',[string]$ConfigPath)
. (Join-Path $PSScriptRoot 'Common.ps1')
$c=Load-Configuration $Mode $ConfigPath
Ensure-Docker
$context=Join-Path $c.Home ('build-'+[guid]::NewGuid().ToString('N'));Private-Directory $context
try {
    $files=@()
    foreach($rel in @('backend/go.mod','backend/go.sum','infra/failover/backend.Dockerfile','infra/failover/backend.Dockerfile.dockerignore','infra/failover/entrypoint.sh')) {$files+=Get-Item -LiteralPath (Join-Path $script:Repo $rel)}
    foreach($dir in @('backend/cmd','backend/internal','backend/pkg')) {
        $files+=Get-ChildItem -LiteralPath (Join-Path $script:Repo $dir) -Recurse -File | Where-Object {$_.Extension -eq '.go' -and $_.Name -notlike '*_test.go'}
    }
    $entries=@()
    foreach($file in ($files|Sort-Object FullName)) {
        if ($file.Attributes -band [IO.FileAttributes]::ReparsePoint) {throw 'Source links prohibited'}
        $relative=$file.FullName.Substring($script:Repo.Length+1).Replace('\','/')
        # Reject linked ancestors too, not merely linked files.
        $parent=$file.Directory
        while ($parent.FullName.Length -gt $script:Repo.Length) {if ($parent.Attributes -band [IO.FileAttributes]::ReparsePoint) {throw 'Linked source directory prohibited'};$parent=$parent.Parent}
        $destination=Join-Path $context $relative
        [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($destination))
        Copy-Item -LiteralPath $file.FullName -Destination $destination
        $entries+=($relative+' '+(Get-FileHash -LiteralPath $destination -Algorithm SHA256).Hash.ToLowerInvariant())
    }
    $sourceHash=Hash-Text ($entries -join "`n")
    $manifestPath=Join-Path $c.Home 'artifact.json'
    if (Test-Path -LiteralPath $manifestPath) {
        $old=Read-Json $manifestPath
        if ($old.source_hash -ceq $sourceHash -and $old.build_id -ceq $c.BuildId) {
            $id=Invoke-DockerSafe @('image','inspect','--format','{{.Id}}',$old.image_id)
            if ($id -ceq $old.image_id) {Write-Output 'Reusing exact source-hash and immutable image artifact';exit 0}
        }
    }
    $tag='unifind-ha-artifact:'+ $sourceHash
    Invoke-DockerSafe @('build','--build-arg',('BUILD_ID='+$c.BuildId),'--label',('org.unifind.source-sha256='+$sourceHash),'-f',(Join-Path $context 'infra/failover/backend.Dockerfile'),'-t',$tag,$context) | Out-Null
    $imageId=Invoke-DockerSafe @('image','inspect','--format','{{.Id}}',$tag)
    Save-Json @{source_hash=$sourceHash;build_id=$c.BuildId;image_id=$imageId;files=$entries;built_at=[DateTimeOffset]::UtcNow.ToString('o')} $manifestPath
    Write-Output 'Sanitized artifact built and immutable image/source manifest saved outside repository'
} finally {Remove-Item -LiteralPath $context -Recurse -Force}
