//! Exercise the real status-line executable without changing provider settings.
#![allow(clippy::disallowed_methods)]
use serde_json::json;
use std::io::Write;
use std::path::PathBuf;
use std::process::{Command, Stdio};
#[cfg(unix)]
use std::time::{Duration, Instant};

struct Fixture(PathBuf);
impl Fixture {
    fn new() -> Self {
        static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let path = std::env::temp_dir().join(format!(
            "patchbay-usage-reporter-{}-{}-{}",
            std::process::id(),
            patchbay_core::pty::now_ms(),
            NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
        ));
        std::fs::create_dir_all(&path).unwrap();
        Self(path)
    }
    fn run(&self, payload: &str) -> std::process::Output {
        let mut child = Command::new(env!("CARGO_BIN_EXE_patchbay-sessiond"))
            .arg("status-line")
            .env("PATCHBAY_STATE_DIR", &self.0)
            .env("CLAUDE_CONFIG_DIR", self.0.join("claude"))
            .env("SHELL", "/bin/sh")
            .env(patchbay_core::agent_hooks::SESSION_ENV, "patchbay-session")
            .env(patchbay_core::agent_hooks::GENERATION_ENV, "42")
            .env(
                patchbay_core::agent_hooks::JOURNAL_ENV,
                self.0.join("journal"),
            )
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        child
            .stdin
            .take()
            .unwrap()
            .write_all(payload.as_bytes())
            .unwrap();
        child.wait_with_output().unwrap()
    }
    #[cfg(unix)]
    fn chain(&self, command: &str) {
        std::fs::create_dir_all(self.0.join("usage")).unwrap();
        std::fs::write(
            self.0.join("usage/statusline-chain.json"),
            serde_json::to_vec(&json!({
                "source":self.0.join("claude/settings.json"),
                "statusLine":{"type":"command","command":command}
            }))
            .unwrap(),
        )
        .unwrap();
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[test]
fn status_line_captures_without_journals_and_always_exits_successfully() {
    let fixture = Fixture::new();
    let payload = json!({"rate_limits":{
        "five_hour":{"used_percentage":23,"resets_at":patchbay_core::pty::now_ms()/1000+3600},
        "seven_day":{"used_percentage":41,"resets_at":patchbay_core::pty::now_ms()/1000+7200}
    }})
    .to_string();
    let output = fixture.run(&payload);
    assert!(output.status.success());
    assert!(output.stderr.is_empty());
    assert_eq!(
        String::from_utf8(output.stdout).unwrap().trim(),
        "5h 23% · 7d 41%"
    );
    let captured: patchbay_core::usage::ProviderUsage =
        serde_json::from_slice(&std::fs::read(fixture.0.join("usage/claude.json")).unwrap())
            .unwrap();
    assert_eq!(captured.five_hour.unwrap().used_percent, 23.0);
    assert!(!fixture.0.join("journal").exists());
    for input in ["bad JSON", "{}"] {
        assert!(fixture.run(input).status.success());
    }
}

#[test]
fn a_limit_reset_in_the_same_window_shows_on_the_next_line() {
    let fixture = Fixture::new();
    let reset = patchbay_core::pty::now_ms() / 1000 + 7200;
    let payload = |percent: u32| {
        json!({"session_id":"claude-session","rate_limits":{
            "seven_day":{"used_percentage":percent,"resets_at":reset}
        }})
        .to_string()
    };
    let line = |output: std::process::Output| String::from_utf8(output.stdout).unwrap();
    assert_eq!(line(fixture.run(&payload(100))).trim(), "7d 100%");
    assert_eq!(line(fixture.run(&payload(20))).trim(), "7d 20%");
}

#[cfg(unix)]
#[test]
fn chained_status_line_gets_exact_stdin_and_failure_or_timeout_is_harmless() {
    let fixture = Fixture::new();
    fixture.chain("cat");
    let output = fixture.run("{\"other\":true}\n");
    assert!(output.status.success());
    assert_eq!(output.stdout, b"{\"other\":true}\n");
    // A failing, silent or slow chain leaves Patchbay's own line in its place.
    fixture.chain("exit 1");
    let output = fixture.run("{}");
    assert!(output.status.success());
    assert_eq!(
        String::from_utf8_lossy(&output.stdout).trim(),
        "Usage unavailable"
    );
    fixture.chain("exec sleep 10");
    let start = Instant::now();
    let output = fixture.run("{}");
    assert!(output.status.success());
    assert!(start.elapsed() < Duration::from_secs(4));
    assert_eq!(
        String::from_utf8_lossy(&output.stdout).trim(),
        "Usage unavailable"
    );
}

#[cfg(unix)]
#[test]
fn a_chained_reporter_never_chains_again() {
    let fixture = Fixture::new();
    let reporter = env!("CARGO_BIN_EXE_patchbay-sessiond");
    // A recognisable reporter command is never chained at all.
    fixture.chain(&format!("'{reporter}' status-line"));
    assert_eq!(
        String::from_utf8_lossy(&fixture.run("{}").stdout).trim(),
        "Usage unavailable"
    );
    // One hidden behind a script still runs, but only reports instead of chaining to itself.
    let script = fixture.0.join("rerun.sh");
    std::fs::write(&script, format!("'{reporter}' status-line\necho chained\n")).unwrap();
    fixture.chain(&format!("sh '{}'", script.display()));
    let start = Instant::now();
    let output = fixture.run("{}");
    assert!(output.status.success());
    assert!(start.elapsed() < Duration::from_secs(2));
    assert_eq!(
        String::from_utf8_lossy(&output.stdout).trim(),
        "Usage unavailable\nchained"
    );
}

#[cfg(unix)]
#[test]
fn a_background_child_holding_the_output_neither_delays_nor_hides_the_line() {
    let fixture = Fixture::new();
    fixture.chain("echo chained; sleep 10 &");
    let start = Instant::now();
    let output = fixture.run("{}");
    assert!(start.elapsed() < Duration::from_secs(1));
    assert_eq!(String::from_utf8_lossy(&output.stdout).trim(), "chained");
}

#[cfg(unix)]
#[test]
fn the_installed_usage_folder_wins_over_the_environment() {
    let fixture = Fixture::new();
    fixture.chain("echo chained");
    // Claude's environment points elsewhere; the folder named in the command still holds the chain.
    let elsewhere = Fixture::new();
    let mut child = Command::new(env!("CARGO_BIN_EXE_patchbay-sessiond"))
        .arg("status-line")
        .arg(fixture.0.join("usage"))
        .env("PATCHBAY_STATE_DIR", &elsewhere.0)
        .env("CLAUDE_CONFIG_DIR", elsewhere.0.join("claude"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    drop(child.stdin.take());
    let output = child.wait_with_output().unwrap();
    assert_eq!(String::from_utf8_lossy(&output.stdout).trim(), "chained");
}

#[test]
fn context_capture_without_account_limits_preserves_chained_output() {
    let fixture = Fixture::new();
    std::fs::create_dir_all(fixture.0.join("journal")).unwrap();
    #[cfg(unix)]
    fixture.chain("cat");
    let payload = json!({"session_id":"12345678-conversation","context_window":{
        "used_percentage":42,"context_window_size":200000,"current_usage":null
    }})
    .to_string();
    let output = fixture.run(&payload);
    assert!(output.status.success());
    #[cfg(unix)]
    assert_eq!(output.stdout, payload.as_bytes());
    let observation =
        patchbay_core::agent_context::read_claude(&fixture.0.join("journal")).unwrap();
    assert_eq!(observation.session, "patchbay-session");
    assert_eq!(observation.generation, 42);
    assert_eq!(observation.context.used_percent, Some(42.0));
    assert_eq!(observation.context.used_tokens, None);
    assert!(!fixture.0.join("usage/claude.json").exists());
}

/// Claude runs the installed command in Git Bash, or in PowerShell without it.
#[cfg(windows)]
#[test]
fn the_installed_windows_command_captures_from_git_bash_and_powershell() {
    let bash = r"C:\Program Files\Git\bin\bash.exe";
    for name in ["plain", "with spaces & it's", "O’Neil"] {
        for (shell, flags) in [
            (bash, &["-c"][..]),
            ("powershell.exe", &["-NoProfile", "-Command"][..]),
        ] {
            let fixture = Fixture::new();
            let home = fixture.0.join(name);
            let usage = home.join("usage");
            std::fs::create_dir_all(&usage).unwrap();
            let reporter = home.join("patchbay-status-v1.exe");
            std::fs::copy(env!("CARGO_BIN_EXE_patchbay-sessiond"), &reporter).unwrap();
            let command = patchbay_core::usage::status_line_command(&reporter, &usage).unwrap();
            let mut child = Command::new(shell)
                .args(flags)
                .arg(&command)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .unwrap();
            let reset = patchbay_core::pty::now_ms() / 1000 + 3600;
            let payload = json!({"rate_limits":{
                "five_hour":{"used_percentage":23,"resets_at":reset},
                "seven_day":{"used_percentage":41,"resets_at":reset}
            }});
            write!(child.stdin.take().unwrap(), "{payload}").unwrap();
            let output = child.wait_with_output().unwrap();
            let line = String::from_utf8_lossy(&output.stdout);
            assert!(output.status.success(), "{shell} {command}: {output:?}");
            assert!(
                line.contains("5h 23%") && line.contains("7d 41%"),
                "{shell} {command}: {output:?}"
            );
            assert!(usage.join("claude.json").is_file(), "{shell} {command}");
        }
    }
}
