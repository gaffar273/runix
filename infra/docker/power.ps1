# Foreground helper. No changes to the Windows power plan or startup settings.
param([switch]$KeepAwake)
$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT') { throw 'Sleep monitoring requires Windows.' }
Add-Type -AssemblyName System.Windows.Forms
if (-not ('RunixIdle' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class RunixIdle {
    [StructLayout(LayoutKind.Sequential)]
    private struct Input { public uint size, tick; }
    [DllImport("user32.dll")] private static extern bool GetLastInputInfo(ref Input input);
    [DllImport("kernel32.dll")] private static extern uint SetThreadExecutionState(uint flags);
    public static uint Seconds() {
        Input input = new Input { size = (uint)Marshal.SizeOf(typeof(Input)) };
        if (!GetLastInputInfo(ref input)) throw new InvalidOperationException("Cannot read idle time");
        return unchecked((uint)Environment.TickCount - input.tick) / 1000;
    }
    public static void StayAwake(bool enabled) {
        if (SetThreadExecutionState(enabled ? 0x80000001u : 0x80000000u) == 0)
            throw new InvalidOperationException("Windows did not accept the sleep request");
    }
}
'@
}

function Get-RunixPowerState {
    if ($KeepAwake) { return 'awake' }
    $plan = powercfg.exe /query SCHEME_CURRENT SUB_SLEEP STANDBYIDLE
    $values = [regex]::Matches(($plan -join ' '), '0x[0-9a-fA-F]{8}')
    if ($LASTEXITCODE -ne 0 -or $values.Count -lt 5) { throw 'Cannot read the Windows sleep timeout.' }
    $pluggedIn = [System.Windows.Forms.SystemInformation]::PowerStatus.PowerLineStatus -eq 'Online'
    $index = if ($pluggedIn) { $values.Count - 2 } else { $values.Count - 1 }
    $limit = [Convert]::ToUInt32($values[$index].Value, 16)
    if ($limit -gt 0 -and ([RunixIdle]::Seconds() + 120) -ge $limit) { return 'sleeping-soon' }
    return 'monitoring'
}

Write-Host 'Reporting Windows sleep status to Runix. Press Ctrl+C to stop.'
try {
    if ($KeepAwake) {
        [RunixIdle]::StayAwake($true)
        Write-Host 'Keeping Windows awake while hosting.'
    }
    $disconnected = $false
    while ($true) {
        $state = Get-RunixPowerState
        try {
            Invoke-RunixDocker compose -f compose.yaml --env-file runix.env exec -T api sh -c 'echo "$1" > /tmp/runix-power' sh $state
            if ($disconnected) { Write-Host 'Connected to Runix again.' }
            $disconnected = $false
        } catch {
            if (-not $disconnected) { Write-Warning 'Cannot reach Runix. Check Docker Desktop. Retrying every 25 seconds.' }
            $disconnected = $true
        }
        Start-Sleep -Seconds 25
    }
} finally {
    if ($KeepAwake) { [RunixIdle]::StayAwake($false) }
}
