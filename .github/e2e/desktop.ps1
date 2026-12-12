# Deterministic Docker Desktop status transitions. No engine or Windows session needed.
. (Join-Path $PSScriptRoot '../../infra/docker/desktop.ps1')
$script:sequence = [Collections.Queue]::new()
foreach ($sample in @(
    'running', 'paused', 'paused', 'running', 'manual', 'running',
    'api-paused', 'api-paused', 'running', 'unknown', 'running',
    'unknown', 'unknown', 'unknown', 'running', 'finished'
)) { $script:sequence.Enqueue($sample) }

function docker {
    $global:LASTEXITCODE = 0
    if ($args[0] -eq 'desktop') {
        $script:sample = $script:sequence.Dequeue()
        switch ($script:sample) {
            'paused' { return '{"Status":"paused"}' }
            'manual' { return '{"Status":"running","PauseType":"manual"}' }
            'unknown' { $global:LASTEXITCODE = 1; return }
            default { return '{"Status":"running","PauseType":""}' }
        }
    }
    if ($args -notcontains 'inspect') { throw 'Unexpected Docker command' }
    if ($script:sample -eq 'api-paused') { return 'paused' }
    if ($script:sample -eq 'finished') { return 'exited' }
    return 'running'
}
function Start-Sleep { if (!$script:sequence.Count) { throw 'Watcher did not exit' } }
$script:notifications = @()
Watch-RunixDesktop '0123456789ab' { param($Title, $Text) $script:notifications += $Title }
$expected = 'Docker Desktop is paused|Docker resumed|Docker Desktop is paused|Docker resumed|Runix is paused|Docker resumed|Docker Desktop is unavailable|Docker resumed'
if (($script:notifications -join '|') -ne $expected) { throw "Unexpected alerts: $script:notifications" }
Write-Output 'PASS: automatic pause, recovery, transient failure, deduplication and watcher shutdown'
