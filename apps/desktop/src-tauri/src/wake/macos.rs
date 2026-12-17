use super::{Result, background_command, err, output};
use std::process::Command;
fn bridge() -> Result<Command> {
    let path = std::env::current_exe()
        .map_err(err)?
        .with_file_name("PatchbayWake");
    if !path.is_file() {
        return Err("Requires the signed Patchbay app on macOS 13 or later.".into());
    }
    Ok(background_command(path))
}
pub(super) fn helper(remove: bool, setup: bool) -> Result<String> {
    if !remove && bridge().is_err() {
        return Ok("unsupported".into());
    }
    output(bridge()?.arg(if remove {
        "remove"
    } else if setup {
        "setup"
    } else {
        "status"
    }))
}
pub(super) fn apply(id: &str, at: u64, add: bool, setup: bool) -> Result<()> {
    let action = match (add, setup) {
        (true, true) => "install",
        (true, false) => "ensure",
        (false, true) => "cancel-setup",
        (false, false) => "cancel",
    };
    output(bridge()?.args([action, id, &at.to_string()])).map(|_| ())
}
