use super::{Result, background_command, output, utc_calendar};
use std::path::Path;
const SYSTEMCTL: &str = "/usr/bin/systemctl";
const SYSTEMD_RUN: &str = "/usr/bin/systemd-run";

pub(super) fn check_scheduler() -> Result<()> {
    if !Path::new(SYSTEMD_RUN).is_file() {
        return Err("Scheduled wakes require systemd-run.".into());
    }
    output(background_command(SYSTEMCTL).args(["--system", "show", "--property=Version"]))
        .map(|_| ())
}

// A transient system timer is namespaced by registration and deadline. The
// service is a fixed no-op. Never interpolate a project path or a CLI preset.
pub(super) fn apply(id: &str, at: u64, add: bool, setup: bool) -> Result<()> {
    let name = format!("patchbay-wake-{id}-{at}");
    let timer = format!("{name}.timer");
    let state = || {
        output(background_command(SYSTEMCTL).args([
            "--system",
            "list-units",
            "--no-pager",
            "--no-legend",
            "--plain",
            "--state=active",
            &timer,
        ]))
        .map(|units| units.split_whitespace().next() == Some(timer.as_str()))
    };
    let active = state()?;
    if active == add {
        return Ok(());
    }
    let mut command = background_command(if add { SYSTEMD_RUN } else { SYSTEMCTL });
    command.arg("--system");
    if !setup {
        command.arg("--no-ask-password");
    }
    if add {
        let noop = if Path::new("/usr/bin/true").is_file() {
            "/usr/bin/true"
        } else {
            "/bin/true"
        };
        command.args([
            "--collect",
            "--timer-property=WakeSystem=yes",
            "--timer-property=AccuracySec=1s",
            "--timer-property=RemainAfterElapse=no",
            "--unit",
            &name,
            &format!("--on-calendar={}", utc_calendar(at)),
            noop,
        ]);
    } else {
        command.args(["stop", &timer]);
    }
    output(&mut command)?;
    if add && !state()? {
        return Err("System wake timer is inactive".into());
    }
    Ok(())
}
