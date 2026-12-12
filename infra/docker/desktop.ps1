# Run outside Docker so a paused engine cannot freeze the notification too.
param([ValidatePattern('^[0-9a-f]{12,64}$')][string]$Container)
$ErrorActionPreference = 'Stop'

function Get-RunixDesktopState([string]$Id) {
    $ErrorActionPreference = 'Continue'
    $info = docker desktop status --format json 2>$null
    if ($LASTEXITCODE -ne 0) { return 'unknown' }
    $desktop = $info | ConvertFrom-Json
    if ($desktop.Status -eq 'paused' -or ($desktop.PauseType -and $desktop.PauseType -ne 'none')) {
        return 'paused'
    }
    if ($desktop.Status -ne 'running') { return 'unavailable' }
    # Check the original API container only. A stop or replacement ends this watcher.
    $state = docker --context desktop-linux container inspect --format '{{.State.Status}}' $Id 2>$null
    if ($LASTEXITCODE -ne 0) {
        docker --context desktop-linux version --format '{{.Server.Version}}' 2>$null | Out-Null
        if ($LASTEXITCODE -eq 0) { return 'finished' }
        return 'unknown'
    }
    if ($state -eq 'paused') { return 'api-paused' }
    if ($state -in 'exited','dead','removing') { return 'finished' }
    if ($state -eq 'running') { return 'running' }
    return 'unknown'
}

function Watch-RunixDesktop([string]$Id, [scriptblock]$Notify) {
    $last = 'running'
    $failures = 0
    while ($true) {
        try { $state = Get-RunixDesktopState $Id } catch { $state = 'unknown' }
        if ($state -eq 'finished') { return }
        if ($state -eq 'unknown') {
            $failures++
            if ($failures -ge 3) { $state = 'unavailable' }
        } else { $failures = 0 }
        if ($state -ne 'unknown' -and $state -ne $last) {
            switch ($state) {
                'paused' { & $Notify 'Docker Desktop is paused' 'Local hosting is interrupted. Resume Docker Desktop to bring it back.' }
                'api-paused' { & $Notify 'Runix is paused' 'Resume the Runix API container in Docker Desktop.' }
                'unavailable' { & $Notify 'Docker Desktop is unavailable' 'Check Docker Desktop. Local hosting may be interrupted.' }
                'running' { & $Notify 'Docker resumed' 'The Runix API container is running again.' }
            }
            $last = $state
        }
        Start-Sleep -Seconds 10
    }
}

if (!$Container) { return }
$watch = [Threading.Mutex]::new($false, "Local\RunixDesktop-$Container")
try {
    try { $owner = $watch.WaitOne(0) } catch [Threading.AbandonedMutexException] { $owner = $true }
    if (!$owner) { return }
    Add-Type -AssemblyName System.Windows.Forms
    Add-Type -AssemblyName System.Drawing
    $icon = [System.Windows.Forms.NotifyIcon]::new()
    try {
        $icon.Icon = [System.Drawing.SystemIcons]::Information
        $icon.Text = 'Runix hosting alerts'
        $icon.Visible = $true
        Watch-RunixDesktop $Container {
            param($Title, $Text)
            $icon.ShowBalloonTip(8000, $Title, $Text, [System.Windows.Forms.ToolTipIcon]::Info)
        }
    } finally { $icon.Dispose() }
} finally {
    if ($owner) { $watch.ReleaseMutex() }
    $watch.Dispose()
}
