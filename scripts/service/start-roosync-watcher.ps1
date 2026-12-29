# RooSync inbox standalone watcher launcher
# Loads .env and starts the standalone watcher process.
#
# Runs as a Scheduled Task under the user session (NOT LocalSystem) so the
# watcher can see the user's mapped Google Drive (G:\). It writes IPC JSON
# files that the NanoClaw service consumes (inject_synthetic_message type).

$ErrorActionPreference = 'Stop'

$RootDir = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$EnvFile = Join-Path $RootDir '.env'
$EntryPoint = Join-Path $RootDir 'dist/roosync-inbox-standalone.js'
$LogDir = Join-Path $RootDir 'logs'
$LogFile = Join-Path $LogDir 'roosync-inbox-standalone.log'

if (-not (Test-Path $LogDir)) {
    New-Item -ItemType Directory -Path $LogDir -Force | Out-Null
}

Set-Location $RootDir

# Load .env into process env (skip comments, handle quoted values)
if (Test-Path $EnvFile) {
    Get-Content $EnvFile | ForEach-Object {
        $line = $_.Trim()
        if ([string]::IsNullOrWhiteSpace($line) -or $line.StartsWith('#')) { return }
        $eqIdx = $line.IndexOf('=')
        if ($eqIdx -lt 1) { return }
        $name = $line.Substring(0, $eqIdx).Trim()
        $value = $line.Substring($eqIdx + 1).Trim()
        if (($value.StartsWith('"') -and $value.EndsWith('"')) -or
            ($value.StartsWith("'") -and $value.EndsWith("'"))) {
            $value = $value.Substring(1, $value.Length - 2)
        }
        [Environment]::SetEnvironmentVariable($name, $value, 'Process')
    }
    "[start-roosync-watcher] Loaded .env from $EnvFile" | Out-File -FilePath $LogFile -Append -Encoding utf8
} else {
    "[start-roosync-watcher] WARNING: .env not found at $EnvFile" | Out-File -FilePath $LogFile -Append -Encoding utf8
}

# Launch standalone watcher. Redirecting via Out-File -Encoding utf8 because
# PowerShell 5.1's `*>>` defaults to Default encoding (UTF-16LE on FR locale),
# which makes the resulting log file unreadable to grep/tail/awk.
#
# [PATCH-myia #59] The watcher reports a transient failure on stderr (a PG poll
# that fails logs an error line and retries on the next cycle). Under Windows
# PowerShell 5.1, `& node ... 2>&1` turns every stderr line into an ErrorRecord,
# and with $ErrorActionPreference = 'Stop' the FIRST one terminates this script
# and takes the watcher down with it -- without ever reaching the log. Measured
# on ai-01 after the 2026-12-28 reboot: the watcher started before PostgreSQL
# was up, its first PG poll failed, the task ended with result 1 and the log
# stopped at "started". So: 'Continue' around node only, and each ErrorRecord
# rendered as its plain text (Out-File would pad it with CategoryInfo and
# FullyQualifiedErrorId noise).
"[start-roosync-watcher] Starting node $EntryPoint (launcher pid $PID)" | Out-File -FilePath $LogFile -Append -Encoding utf8
$previousErrorActionPreference = $ErrorActionPreference
$ErrorActionPreference = 'Continue'
& node $EntryPoint 2>&1 | ForEach-Object { $_.ToString() } | Out-File -FilePath $LogFile -Append -Encoding utf8
$watcherExitCode = $LASTEXITCODE
$ErrorActionPreference = $previousErrorActionPreference

# Node's own exit code is the task result: 0 on SIGINT/SIGTERM, non-zero on a crash.
exit $watcherExitCode
