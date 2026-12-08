#Requires -Version 5.1
[CmdletBinding()]
param(
    [Parameter(Mandatory)]
    [ValidatePattern('^(?=.{1,253}$)(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z]{2,63}$')]
    [string]$Domain,
    [ValidatePattern('^[a-zA-Z0-9][a-zA-Z0-9._-]*$')]
    [string]$Distribution = 'Ubuntu',
    [ValidateRange(1,65535)]
    [int]$PostgresPort,
    [ValidateRange(1,65535)]
    [int]$RedisPort,
    [switch]$CheckOnly
)

$ErrorActionPreference = 'Stop'
if (-not (Get-Command wsl.exe -ErrorAction SilentlyContinue)) {
    throw 'Install WSL2 and an Ubuntu or Debian distribution first. See infra/hosting.md.'
}

# Some Windows PowerShell hosts decode the UTF-16 WSL listing as NUL-padded text.
$distros = (& wsl.exe --list --verbose) -replace "\x00", ''
$namePattern = [regex]::Escape($Distribution)
if ($LASTEXITCODE -ne 0 -or -not ($distros -match "^\s*\*?\s*$namePattern\s+.+\s+2\s*$")) {
    throw "A WSL2 distribution named '$Distribution' is required. Check wsl --list --verbose."
}
$guest = @('--distribution', $Distribution, '--user', 'root', '--cd', $PSScriptRoot,
    '--exec', '/usr/bin/env', 'PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin')
& wsl.exe @guest test -r ./install.sh
if ($LASTEXITCODE -ne 0) { throw 'WSL could not read infra/install.sh beside this script.' }
& wsl.exe @guest test -d /run/systemd/system
if ($LASTEXITCODE -ne 0) { throw "Enable systemd in '$Distribution' and restart the distribution." }
& wsl.exe @guest sh -c '. /etc/os-release && case $ID in ubuntu|debian) exit 0;; *) exit 1;; esac'
if ($LASTEXITCODE -ne 0) { throw 'Choose an Ubuntu or Debian distribution for the Runix host.' }
& wsl.exe @guest sh -c 'if command -v docker >/dev/null && ! systemctl cat docker.service >/dev/null 2>&1; then exit 1; fi'
if ($LASTEXITCODE -ne 0) { throw 'Runix needs Docker Engine inside WSL. Disable Docker Desktop integration for this distribution or choose a dedicated one.' }
if ($CheckOnly) {
    Write-Output "Windows host prerequisites passed for $Distribution."
    return
}

$installArgs = @('--domain', $Domain, '--yes', '--no-swap')
if ($PSBoundParameters.ContainsKey('PostgresPort')) { $installArgs += @('--postgres-port', "$PostgresPort") }
if ($PSBoundParameters.ContainsKey('RedisPort')) { $installArgs += @('--redis-port', "$RedisPort") }
& wsl.exe @guest bash ./install.sh @installArgs
if ($LASTEXITCODE -ne 0) { throw "Runix installation failed in '$Distribution' (exit $LASTEXITCODE)." }
