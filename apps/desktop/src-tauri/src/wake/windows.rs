use super::{Result, background_command, output};

// Task Scheduler wakes the interactive user's computer. The task has no
// application arguments, stored credentials, or elevated run level.
const TASK: &str = r#"
$ErrorActionPreference = 'Stop'
$name = 'Patchbay-Wake-' + $env:PATCHBAY_WAKE_ID + '-' + $env:PATCHBAY_WAKE_MS
try {
  $task = Get-ScheduledTask -TaskName $name -TaskPath '\' -ErrorAction Stop
} catch [Microsoft.Management.Infrastructure.CimException] {
  if ($_.CategoryInfo.Category -ne 'ObjectNotFound') { throw }
  $task = $null
}
if ($env:PATCHBAY_WAKE_ACTION -eq 'cancel') {
  if ($task) { Unregister-ScheduledTask -InputObject $task -Confirm:$false }
  exit 0
}
$created = $false
if (-not $task) {
  $dto = [DateTimeOffset]::FromUnixTimeMilliseconds([long]$env:PATCHBAY_WAKE_MS)
  $when = $dto.LocalDateTime
  $trigger = New-ScheduledTaskTrigger -Once -At $when
  $trigger.EndBoundary = $dto.AddHours(1).LocalDateTime.ToString('s')
  $settings = New-ScheduledTaskSettingsSet -WakeToRun -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -DeleteExpiredTaskAfter (New-TimeSpan -Minutes 1)
  $action = New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\cmd.exe" -Argument '/d /c exit 0'
  $principal = New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited
  $task = Register-ScheduledTask -TaskName $name -TaskPath '\' -Principal $principal -Settings $settings -Trigger $trigger -Action $action
  $created = $true
}
if (-not $task.Settings.WakeToRun -or $task.State -eq 'Disabled') {
  if ($created) { Unregister-ScheduledTask -InputObject $task -Confirm:$false -ErrorAction SilentlyContinue }
  throw 'Scheduled wake is disabled.'
}
"#;
fn powershell() -> Result<std::process::Command> {
    let root = std::env::var_os("SystemRoot").ok_or("Windows directory unavailable")?;
    let program =
        std::path::PathBuf::from(root).join(r"System32\WindowsPowerShell\v1.0\powershell.exe");
    Ok(background_command(program))
}

pub(super) fn check_scheduler() -> Result<()> {
    output(powershell()?.args([
        "-NoLogo", "-NonInteractive", "-NoProfile", "-Command",
        "if ((Get-Service Schedule -ErrorAction Stop).Status -ne 'Running') { throw 'Task Scheduler is unavailable.' }",
    ])).map(|_| ())
}

pub(super) fn apply(id: &str, at: u64, add: bool, _setup: bool) -> Result<()> {
    output(
        powershell()?
            .env("PATCHBAY_WAKE_ID", id)
            .env("PATCHBAY_WAKE_MS", at.to_string())
            .env(
                "PATCHBAY_WAKE_ACTION",
                if add { "schedule" } else { "cancel" },
            )
            .args(["-NoLogo", "-NonInteractive", "-NoProfile", "-Command", TASK]),
    )
    .map(|_| ())
}
