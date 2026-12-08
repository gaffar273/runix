#Requires -Version 5.1
[CmdletBinding(SupportsShouldProcess)]
param(
    [ValidatePattern('^[a-zA-Z0-9][a-zA-Z0-9._-]*$')]
    [string]$Distribution = 'Ubuntu'
)

$ErrorActionPreference = 'Stop'
$owner = [Security.Principal.WindowsIdentity]::GetCurrent()
$taskName = "Runix-$($owner.User.Value)-$Distribution"
$wsl = Join-Path ([Environment]::SystemDirectory) 'wsl.exe'

# Keeping a foreground Linux process alive keeps the WSL instance serving requests.
# systemd starts the Runix units enabled by install.sh when the distribution boots.
$action = New-ScheduledTaskAction -Execute $wsl -Argument "--distribution $Distribution --cd / --exec /usr/bin/sleep infinity"
$trigger = New-ScheduledTaskTrigger -AtStartup
$principal = New-ScheduledTaskPrincipal -UserId $owner.User.Value -LogonType S4U -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -StartWhenAvailable `
    -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew `
    -RestartCount 5 -RestartInterval (New-TimeSpan -Minutes 1)

if ($PSCmdlet.ShouldProcess($taskName, 'Register and start the Runix boot task')) {
    $windowsPrincipal = [Security.Principal.WindowsPrincipal]$owner
    if (-not $windowsPrincipal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        throw 'Run this command from an elevated PowerShell as the Windows user who owns the distribution.'
    }
    & $wsl --distribution $Distribution --exec systemctl is-enabled --quiet runix@api.service
    if ($LASTEXITCODE -ne 0) { throw "Install Runix in '$Distribution' before enabling startup." }

    Register-ScheduledTask -TaskName $taskName -Action $action -Principal $principal -Trigger $trigger `
        -Settings $settings -Description "Keep the Runix WSL host $Distribution running from Windows startup." -Force | Out-Null
    Start-ScheduledTask -TaskName $taskName
    Write-Output "Registered $taskName. Inspect it with Get-ScheduledTask -TaskName '$taskName'."
}
