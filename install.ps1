# Start or update the Docker Compose install. The WSL installer is infra/install.ps1.
[CmdletBinding()]
param(
    [ValidateSet('install','start','stop','pause','status')] [string]$Action = 'install',
    [ValidateSet('lan', 'public', 'tunnel')] [string]$Mode,
    [string]$Domain,
    [switch]$Build,
    [switch]$KeepAwake,
    [switch]$MonitorSleep,
    [switch]$NoDesktopAlerts,
    [switch]$Offline
)
$ErrorActionPreference = 'Stop'
if ($Build -and $Offline) { throw 'Choose either -Build or -Offline.' }

function Invoke-RunixDocker {
    & docker @args
    if ($LASTEXITCODE -ne 0) { throw "Docker failed (exit $LASTEXITCODE). Check the output above." }
}

function Invoke-RunixControl([string]$Operation) {
    Get-Content -Raw -LiteralPath infra/docker/control.mjs | docker compose -f compose.yaml --env-file runix.env run --rm -T --no-deps --pull never --entrypoint node api --input-type=module - $Operation
    if ($LASTEXITCODE -ne 0) { throw "Could not $Operation Runix workloads." }
}

function Start-RunixDesktopAlerts {
    if ($NoDesktopAlerts -or $env:OS -ne 'Windows_NT' -or $env:DOCKER_HOST) { return }
    try {
        if ((docker context show) -ne 'desktop-linux') { return }
        $id = Invoke-RunixDocker compose -f compose.yaml --env-file runix.env ps -q api
        if ($id -notmatch '^[a-f0-9]{12,64}$') { return }
        $status = docker desktop status --format json 2>$null
        if ($LASTEXITCODE -ne 0 -or ($status | ConvertFrom-Json).Status -ne 'running') { return }
        $helper = Join-Path $PSScriptRoot 'infra\docker\desktop.ps1'
        $engine = if ($PSVersionTable.PSEdition -eq 'Core') { 'pwsh.exe' } else { 'powershell.exe' }
        Start-Process -FilePath (Join-Path $PSHOME $engine) -WindowStyle Hidden -WorkingDirectory $PSHOME -ArgumentList @(
            '-NoProfile', '-NonInteractive', '-File', ('"' + $helper + '"'), '-Container', $id
        )
        Write-Host 'Windows alerts are enabled for Docker Desktop pauses.'
    } catch { Write-Warning "Could not start Docker Desktop alerts. $_" }
}

# Restore the calling terminal's environment even when Compose fails.
$saved = @{}
Push-Location -LiteralPath $PSScriptRoot
try {
    foreach ($name in 'RUNIX_LOCAL_PORT','RUNIX_MODE','RUNIX_BASE_DOMAIN','RUNIX_HTTP_PORT','RUNIX_HTTPS_PORT','RUNIX_IMAGE','RUNIX_VERSION','RUNIX_JANITOR_INTERVAL_HOURS','RUNIX_BUILD_CONCURRENCY','RUNIX_BUILD_CPUS','RUNIX_BUILD_MEMORY_MB') {
        $saved[$name] = [Environment]::GetEnvironmentVariable($name)
        [Environment]::SetEnvironmentVariable($name, $null)
    }

    $fresh = -not (Test-Path -LiteralPath runix.env)
    if ($Action -ne 'install' -and $fresh) { throw 'Run .\install.ps1 first.' }
    if ($Action -eq 'status') {
        Invoke-RunixDocker compose -f compose.yaml --env-file runix.env ps -a
        Invoke-RunixControl status
        return
    }
    if ($Action -in 'stop','pause') {
        Invoke-RunixControl check
        if ($Action -eq 'pause') {
            $result = Get-Content -Raw -LiteralPath infra/docker/pause.mjs | docker compose -f compose.yaml --env-file runix.env exec -T api node --input-type=module -
            if ($LASTEXITCODE -ne 0) { throw 'Could not warn dashboard users. Hosting was left running.' }
            if ($result -isnot [string] -or $result -cne 'ready') { Write-Host 'Pause cancelled.'; return }
        }
        Invoke-RunixDocker compose -f compose.yaml --env-file runix.env stop
        Invoke-RunixControl stop
        return
    }
    $file = if ($fresh) { 'infra/docker/runix.env.example' } else { 'runix.env' }
    $settings = @{}
    foreach ($line in Get-Content -LiteralPath $file) {
        if ($line -cmatch '^(RUNIX_MODE|RUNIX_BASE_DOMAIN|RUNIX_HTTP_PORT|RUNIX_HTTPS_PORT|RUNIX_LOCAL_PORT)=(.*)$') {
            $settings[$Matches[1]] = $Matches[2]
        }
    }
    if ($fresh) {
        # The Caddy container keeps the previous settings even when stopped.
        $caddy = Invoke-RunixDocker compose -f compose.yaml --env-file $file ps -aq caddy
        if ($caddy) {
            $previous = (Invoke-RunixDocker inspect $caddy | ConvertFrom-Json)[0]
            $localContainer = Invoke-RunixDocker compose -f compose.yaml --env-file $file ps -aq local
            if ($localContainer) {
                $previousLocal = (Invoke-RunixDocker inspect $localContainer | ConvertFrom-Json)[0]
                $settings.RUNIX_LOCAL_PORT = $previousLocal.HostConfig.PortBindings.'4080/tcp'[0].HostPort
            }
            $settings.Remove('RUNIX_MODE')
            $settings.Remove('RUNIX_BASE_DOMAIN')
            foreach ($line in $previous.Config.Env) {
                if ($line -cmatch '^(RUNIX_MODE|RUNIX_BASE_DOMAIN)=(.*)$') {
                    $settings[$Matches[1]] = $Matches[2]
                }
            }
            $settings.RUNIX_HTTP_PORT = $previous.HostConfig.PortBindings.'80/tcp'[0].HostPort
            $settings.RUNIX_HTTPS_PORT = $previous.HostConfig.PortBindings.'443/tcp'[0].HostPort
        }
        if ($Mode) { $settings.RUNIX_MODE = $Mode.ToLowerInvariant() }
        if ($Domain) { $settings.RUNIX_BASE_DOMAIN = $Domain }
    } elseif (($Mode -and $Mode -ne $settings.RUNIX_MODE) -or ($Domain -and $Domain -cne $settings.RUNIX_BASE_DOMAIN)) {
        throw 'Edit runix.env to change mode or domain.'
    }

    if ($settings.RUNIX_MODE -cnotin 'lan','public','tunnel') { throw 'RUNIX_MODE must be lan, public or tunnel.' }
    if ($settings.RUNIX_BASE_DOMAIN -cnotmatch '\A[a-z0-9]+(-+[a-z0-9]+)*(\.[a-z0-9]+(-+[a-z0-9]+)*)*\z') {
        throw 'Use a lowercase hostname without a scheme or port.'
    }
    if ($settings.RUNIX_MODE -ne 'lan' -and $settings.RUNIX_BASE_DOMAIN -notmatch '\.') {
        throw 'Set a full domain for public or tunnel mode.'
    }
    if (-not $settings.RUNIX_LOCAL_PORT) { $settings.RUNIX_LOCAL_PORT = '4080' }
    if ($settings.RUNIX_LOCAL_PORT -in '80', $settings.RUNIX_HTTP_PORT, $settings.RUNIX_HTTPS_PORT) {
        throw 'Use a separate local dashboard port other than 80.'
    }
    foreach ($port in $settings.RUNIX_HTTP_PORT, $settings.RUNIX_HTTPS_PORT, $settings.RUNIX_LOCAL_PORT) {
        if ($port -notmatch '\A[1-9][0-9]{0,4}\z' -or [int]$port -gt 65535) { throw 'Use ports from 1 to 65535.' }
    }
    if ($fresh) {
        $lines = foreach ($line in Get-Content -LiteralPath $file) {
            if ($line -cmatch '^(RUNIX_MODE|RUNIX_BASE_DOMAIN|RUNIX_HTTP_PORT|RUNIX_HTTPS_PORT|RUNIX_LOCAL_PORT)=') { $Matches[1] + '=' + $settings[$Matches[1]] }
            else { $line }
        }
        New-Item -Path runix.env -ItemType File -Value ($lines -join [Environment]::NewLine) | Out-Null
        Write-Host 'Saved settings in runix.env'
    }

    if ($Action -eq 'start') {
        Invoke-RunixControl resume
        if (-not $Build) { $Offline = $true }
    }
    if ($Build) { Invoke-RunixDocker compose -f compose.yaml --env-file runix.env build api caddy }
    $options = if ($Build) { '--no-build' } elseif ($Offline) { '--no-build','--pull','never' } else { '--no-build','--pull','always' }
    Invoke-RunixDocker compose -f compose.yaml --env-file runix.env up -d --wait @options
    if ($Action -eq 'install') {
        Get-Content -Raw -LiteralPath infra/docker/control.mjs | docker compose -f compose.yaml --env-file runix.env exec -T api node --input-type=module - resume
        if ($LASTEXITCODE -ne 0) { throw 'Could not resume Runix workloads.' }
    }
    Get-Content -Raw -LiteralPath infra/docker/welcome.mjs | docker compose -f compose.yaml --env-file runix.env exec -T api node --input-type=module
    if ($LASTEXITCODE -ne 0) { throw 'Could not read the dashboard setup status.' }
    Start-RunixDesktopAlerts
    if ($KeepAwake -or $MonitorSleep) { & .\infra\docker\power.ps1 -KeepAwake:$KeepAwake }
} finally {
    foreach ($name in $saved.Keys) { [Environment]::SetEnvironmentVariable($name, $saved[$name]) }
    Pop-Location
}
