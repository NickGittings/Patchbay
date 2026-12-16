//! CLI-owned authentication. Output is transient and never enters the session service.
use crate::{adapters::Adapter, context, events::TerminalEvent};
use anyhow::{Result, anyhow};
use portable_pty::{ChildKiller, MasterPty, PtySize, native_pty_system};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, HashMap},
    io::{Read, Write},
    path::PathBuf,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc,
    },
    time::{Duration, Instant},
};

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LaunchContext {
    pub provider: Adapter,
    pub command: String,
    pub cwd: PathBuf,
    pub env: BTreeMap<String, String>,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AuthState {
    SignedIn,
    NotRequired,
    SignedOut,
    CliMissing,
    Unknown,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthStatus {
    pub provider: Adapter,
    pub state: AuthState,
    pub message: String,
    pub login_supported: bool,
    pub can_continue: bool,
    /// Why the launch can't work, whatever its sign-in: an `OpenCode` local model whose program
    /// is missing or whose server doesn't answer. Windows show it before stopping anything.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub launch_error: Option<String>,
}
impl AuthStatus {
    fn new(provider: Adapter, state: AuthState, message: &str) -> Self {
        Self {
            provider,
            state,
            message: message.into(),
            login_supported: true,
            can_continue: false,
            launch_error: None,
        }
    }
}

// Deliberately no Debug: launch environments can contain credentials.
struct Login {
    master: Box<dyn MasterPty + Send>,
    writer: Arc<Mutex<Box<dyn Write + Send>>>,
    killer: Box<dyn ChildKiller + Send + Sync>,
    pid: Option<u32>,
}
impl Login {
    fn cancel(&mut self) {
        let _ = self.killer.kill();
        #[cfg(unix)]
        if let Some(pid) = self.pid {
            let _ = crate::process::background_command("kill")
                .args(["-KILL", "--", &format!("-{pid}")])
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status();
        }
        #[cfg(windows)]
        if let Some(pid) = self.pid {
            let _ = crate::process::background_command("taskkill.exe")
                .args(["/T", "/F", "/PID", &pid.to_string()])
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status();
        }
    }
}
#[derive(Default)]
pub struct AuthManager {
    logins: Mutex<HashMap<String, Login>>,
    cache: Mutex<HashMap<String, (Instant, AuthStatus)>>,
    revision: AtomicU64,
}
const MISSING: &str = "PATCHBAY_AUTH_CLI_MISSING";
const CHECK_TIMEOUT: Duration = Duration::from_secs(10);
/// `agy usage --json` also asks the network before it answers.
const ANTIGRAVITY_CHECK_TIMEOUT: Duration = crate::usage::ANTIGRAVITY_DEADLINE;
/// How long to let output readers drain after the child exits; matches `pty.rs`.
const OUTPUT_DRAIN_GRACE: Duration = Duration::from_millis(500);
/// Terminal columns for a status check.
#[cfg(not(windows))]
const CHECK_COLS: u16 = 4096;
const LOGIN_COLS: u16 = 100;

fn removed_env() -> impl Iterator<Item = &'static str> {
    crate::agent_bridge::BRIDGE_ENV.iter().copied().chain([
        crate::status::STATUS_ENV,
        crate::agent_hooks::SESSION_ENV,
        crate::agent_hooks::GENERATION_ENV,
        crate::agent_hooks::PROVIDER_ENV,
        crate::agent_hooks::JOURNAL_ENV,
        crate::context::CONTEXT_ENV,
        "PATCHBAY_PROFILE_TOKEN",
    ])
}

impl LaunchContext {
    /// Only a parsed provider invocation can opt out of the provider's account login.
    fn auth_not_required(&self) -> bool {
        // A local model talks to its own server, never the provider's account.
        if self.provider == Adapter::OpenCode
            || crate::local_models::marker(&self.command).is_some()
        {
            return true;
        }
        if self.provider != Adapter::Codex
            || context::command_provider(&self.command) != Some(Adapter::Codex)
        {
            return false;
        }
        let Some(words) = context::launch_words(&self.command) else {
            return false;
        };
        let Some((index, _)) = context::launch_program(&self.command) else {
            return false;
        };
        // Options can follow a subcommand, session id or prompt. Skip option values so a
        // model/profile named `--oss` cannot disable authentication for a hosted invocation.
        let mut args = words.iter().skip(index + 1);
        let mut model_provider = None;
        while let Some(arg) = args.next() {
            if arg == "--oss" {
                return true;
            }
            if arg == "--" {
                break;
            }
            let config = if matches!(arg.as_str(), "-c" | "--config") {
                args.next().map(String::as_str)
            } else {
                arg.strip_prefix("--config=")
                    .or_else(|| arg.strip_prefix("-c").filter(|value| !value.is_empty()))
            };
            if let Some(config) = config {
                if let Some((key, value)) = config.split_once('=')
                    && key.trim() == "model_provider"
                {
                    let value = value.trim();
                    model_provider = Some(
                        value
                            .parse::<toml_edit::Value>()
                            .ok()
                            .and_then(|v| v.as_str().map(str::to_owned))
                            .unwrap_or_else(|| value.to_owned()),
                    );
                }
                continue;
            }
            if matches!(
                arg.as_str(),
                "-p" | "--profile"
                    | "-C"
                    | "--cd"
                    | "-m"
                    | "--model"
                    | "-i"
                    | "--image"
                    | "--local-provider"
                    | "-s"
                    | "--sandbox"
                    | "-a"
                    | "--ask-for-approval"
                    | "--add-dir"
                    | "--enable"
                    | "--disable"
                    | "--remote"
                    | "--remote-auth-token-env"
            ) {
                args.next();
            }
        }
        matches!(model_provider.as_deref(), Some("ollama" | "lmstudio"))
    }
    /// Replace the interactive invocation with an auth command, preserving its executable,
    /// assignment prefixes and configuration options. Custom wrappers cannot be verified.
    fn auth_command(&self, login: bool) -> Option<String> {
        self.auth_command_for_shell(login, &std::env::var("SHELL").unwrap_or_default())
    }
    fn auth_command_for_shell(&self, login: bool, _shell: &str) -> Option<String> {
        if context::command_provider(&self.command) != Some(self.provider) {
            return None;
        }
        let words = context::launch_words(&self.command)?;
        let (index, range) = context::launch_program(&self.command)?;
        let raw = context::launch_raw_words(&self.command)?;
        let mut options = String::new();
        let mut args = words.iter().zip(raw.iter()).skip(index + 1);
        while let Some((arg, original)) = args.next() {
            let flag = arg.split('=').next()?;
            let (config, attached) = match self.provider {
                Adapter::Claude => (
                    matches!(flag, "--settings" | "--setting-sources"),
                    arg.contains('='),
                ),
                Adapter::Codex => (
                    matches!(flag, "-c" | "--config" | "-p" | "--profile" | "-C" | "--cd")
                        || ["-c", "-p", "-C"]
                            .iter()
                            .any(|short| arg.starts_with(short)),
                    arg.contains('=')
                        || ["-c", "-p", "-C"]
                            .iter()
                            .any(|short| arg.starts_with(short) && arg.len() > short.len()),
                ),
                // Session settings can choose how Antigravity authenticates.
                Adapter::Antigravity => (flag == "--settings", arg.contains('=')),
                // Config and provider flags can choose Muse's account or auth settings.
                Adapter::Muse => (
                    matches!(flag, "-c" | "--config" | "--provider")
                        || (arg.starts_with("-c") && !arg.starts_with("--")),
                    arg.contains('=')
                        || (arg.starts_with("-c") && !arg.starts_with("--") && arg.len() > 2),
                ),
                // Only local models run through OpenCode, and they have no account.
                Adapter::OpenCode => return None,
            };
            if config {
                options.push(' ');
                options.push_str(original);
                if !attached {
                    options.push(' ');
                    options.push_str(args.next()?.1);
                }
            }
        }
        let program = &self.command[range.clone()];
        let suffix = match (self.provider, login) {
            (Adapter::Claude, true) => " auth login",
            (Adapter::Claude, false) => " auth status",
            (Adapter::Codex, true) => " login",
            (Adapter::Codex, false) => " login status",
            // Signed out, `agy usage` offers the sign-in URL and code entry, then exits.
            (Adapter::Antigravity, true) => " usage",
            (Adapter::Antigravity, false) => " usage --json",
            (Adapter::Muse, true) => " login",
            (Adapter::Muse, false) => " usage --json",
            (Adapter::OpenCode, _) => return None,
        };
        let invocation = format!("{program}{options}{suffix}");
        #[cfg(unix)]
        {
            // Stay in the launch's login shell, including aliases/functions. A leading `env`
            // still bypasses those, just as it does for the actual agent invocation.
            let uses_env = words.first().is_some_and(|word| word == "env");
            let assignments = raw[usize::from(uses_env)..index].join(" ");
            let runner = if uses_env { "env " } else { "" };
            if std::path::Path::new(_shell)
                .file_name()
                .is_some_and(|s| s == "fish")
            {
                let mut exports = String::new();
                for (assignment, original) in words[usize::from(uses_env)..index]
                    .iter()
                    .zip(&raw[usize::from(uses_env)..index])
                {
                    let (key, _) = assignment.split_once('=')?;
                    let (spelling, value) = original.split_once('=')?;
                    // `env 'NAME=value'` may open a quote before the `=`. Remove the name
                    // while retaining its quote delimiters, so the value keeps both its
                    // original expansion and balanced whole-word or mixed quoting.
                    let quotes: String = spelling
                        .chars()
                        .filter(|c| matches!(c, '\'' | '"'))
                        .collect();
                    exports.push_str(&format!("set -lx {key} {quotes}{value}; "));
                }
                let lookup = if uses_env { "command -v" } else { "type -q" };
                return Some(format!(
                    "begin; {exports}{lookup} {program} >/dev/null 2>&1; or begin; printf '{MISSING}\\n'; exit 127; end; {runner}{invocation}; end"
                ));
            }
            let export = if assignments.is_empty() {
                String::new()
            } else {
                format!("export {assignments}; ")
            };
            Some(format!(
                "( {export}command -v {program} >/dev/null 2>&1 || {{ printf '{MISSING}\\n'; exit 127; }}; {runner}{invocation} )"
            ))
        }
        #[cfg(windows)]
        {
            let lookup = context::windows_lookup(program);
            let prefix = if context::patchbay_prefixed(&self.command) {
                ""
            } else {
                &self.command[..range.start]
            };
            Some(format!(
                "{prefix}{lookup} >nul 2>&1 || (echo {MISSING} & exit /b 127) & {invocation}"
            ))
        }
    }
}

impl AuthManager {
    /// Returns only safe classifications; never returns a CLI's raw authentication output.
    pub fn check(self: &Arc<Self>, context: &LaunchContext, force: bool) -> AuthStatus {
        let timeout = if context.provider == Adapter::Antigravity {
            ANTIGRAVITY_CHECK_TIMEOUT
        } else {
            CHECK_TIMEOUT
        };
        self.check_with_timeout(context, force, timeout)
    }
    fn check_with_timeout(
        self: &Arc<Self>,
        context: &LaunchContext,
        force: bool,
        timeout: Duration,
    ) -> AuthStatus {
        if context.auth_not_required() {
            let mut result = AuthStatus::new(
                context.provider,
                AuthState::NotRequired,
                "This local-model configuration does not require provider sign-in.",
            );
            result.login_supported = false;
            result.launch_error =
                crate::opencode::check_launch(&context.command, &context.cwd, &context.env)
                    .err()
                    .map(|e| format!("{e:#}"));
            return result;
        }
        let revision = self.revision.load(Ordering::Acquire);
        let key = serde_json::to_string(context).unwrap_or_default();
        if !force
            && let Some((at, result)) = self.cache.lock().unwrap().get(&key)
            && at.elapsed() < Duration::from_secs(30)
        {
            return result.clone();
        }
        let unknown =
            |message: &str| AuthStatus::new(context.provider, AuthState::Unknown, message);
        let result = if let Some(command) = context.auth_command(false) {
            #[cfg(windows)]
            let checked = run_windows_check(context, &command, timeout);
            #[cfg(not(windows))]
            let checked = self.run_pty_check(context, &command, timeout);
            match checked {
                Ok((code, bytes)) => classify(context.provider, code, &bytes),
                Err(Failure::Start) => unknown(
                    "The authentication check could not start. Retry or check the CLI in a terminal.",
                ),
                Err(Failure::SignInRequired) => AuthStatus::new(
                    context.provider,
                    AuthState::SignedOut,
                    "Sign in before starting this provider.",
                ),
                Err(Failure::Timeout) => unknown(&format!(
                    "The authentication check timed out after {} seconds. Retry or continue anyway.",
                    timeout.as_secs()
                )),
            }
        } else {
            let mut result = unknown(
                "This custom command cannot be verified. Sign in through its provider or wrapper, then choose Continue anyway.",
            );
            result.login_supported = false;
            result
        };
        let mut cache = self.cache.lock().unwrap();
        if revision == self.revision.load(Ordering::Acquire) {
            cache.retain(|_, (at, _)| at.elapsed() < Duration::from_secs(30));
            cache.insert(key, (Instant::now(), result.clone()));
        }
        result
    }
    #[cfg(not(windows))]
    fn run_pty_check(
        self: &Arc<Self>,
        context: &LaunchContext,
        command: &str,
        timeout: Duration,
    ) -> std::result::Result<(i32, Vec<u8>), Failure> {
        let id = uuid::Uuid::new_v4().to_string();
        let (tx, rx) = mpsc::channel();
        let failed = tx.clone();
        let output = Arc::new(Mutex::new(Vec::<u8>::new()));
        let buffer = output.clone();
        let provider = context.provider;
        let sink = Arc::new(move |event| match event {
            TerminalEvent::Output { data, .. } => {
                let mut buffer = buffer.lock().unwrap();
                let remaining = 65536_usize.saturating_sub(buffer.len());
                buffer.extend(data.into_iter().take(remaining));
                // Signed out, Antigravity waits for sign-in instead of exiting: answer
                // now rather than at the deadline.
                if waiting_for_sign_in(provider, &buffer) {
                    let _ = tx.send(Err(Failure::SignInRequired));
                }
            }
            TerminalEvent::Exited { exit_code, .. } => {
                let _ = tx.send(Ok(exit_code));
            }
            _ => {}
        });
        // The deadline includes shell startup and profile credential resolution. If either
        // finishes after cancellation, the worker immediately reaps the temporary process.
        let canceled = Arc::new(AtomicBool::new(false));
        let worker_canceled = canceled.clone();
        let worker = self.clone();
        let worker_id = id.clone();
        let launch = context.clone();
        let command = command.to_owned();
        std::thread::spawn(move || {
            if worker
                .spawn(&worker_id, &launch, &command, CHECK_COLS, sink)
                .is_err()
            {
                let _ = failed.send(Err(Failure::Start));
            }
            if worker_canceled.load(Ordering::Acquire) {
                worker.cancel(&worker_id);
            }
        });
        let result = match rx.recv_timeout(timeout) {
            Ok(Ok(code)) => Ok((code, output.lock().unwrap().clone())),
            Ok(Err(failure)) => Err(failure),
            Err(_) => Err(Failure::Timeout),
        };
        canceled.store(true, Ordering::Release);
        let manager = self.clone();
        std::thread::spawn(move || manager.cancel(&id));
        result
    }
    pub fn invalidate(&self) {
        let mut cache = self.cache.lock().unwrap();
        self.revision.fetch_add(1, Ordering::AcqRel);
        cache.clear();
        crate::usage::invalidate_antigravity();
    }
    /// Starts a temporary PTY with no briefing, hooks, transcript or persisted metadata.
    pub fn login(
        self: &Arc<Self>,
        id: &str,
        context: &LaunchContext,
        sink: Arc<dyn Fn(TerminalEvent) + Send + Sync>,
    ) -> Result<()> {
        let command = context
            .auth_command(true)
            .ok_or_else(|| anyhow!("Sign in using the custom wrapper's own instructions"))?;
        self.invalidate();
        let manager = self.clone();
        self.spawn(
            id,
            context,
            &command,
            LOGIN_COLS,
            Arc::new(move |event| {
                if matches!(event, TerminalEvent::Exited { .. }) {
                    manager.invalidate();
                }
                sink(event);
            }),
        )
    }
    fn spawn(
        self: &Arc<Self>,
        id: &str,
        context: &LaunchContext,
        command: &str,
        cols: u16,
        sink: Arc<dyn Fn(TerminalEvent) + Send + Sync>,
    ) -> Result<()> {
        let profile_token = crate::profiles::launch_token(&context.command)?;
        let mut logins = self.logins.lock().unwrap();
        anyhow::ensure!(!logins.contains_key(id), "A login is already active");
        let pair = native_pty_system().openpty(PtySize {
            rows: 18,
            cols,
            pixel_width: 0,
            pixel_height: 0,
        })?;
        let mut cmd = crate::pty::shell_command(command);
        cmd.cwd(crate::model::launch_dir(&context.cwd));
        cmd.env("TERM", "xterm-256color");
        crate::profiles::from_command(&context.command)?;
        if cfg!(windows) && context::patchbay_prefixed(&context.command) {
            for (key, value) in context::prefix_env(&context.command) {
                cmd.env(key, value);
            }
        }
        for (key, value) in &context.env {
            if !key.starts_with("PATCHBAY_") {
                cmd.env(key, value);
            }
        }
        for key in removed_env() {
            cmd.env_remove(key);
        }
        if let Some(token) = profile_token {
            cmd.env("ANTHROPIC_AUTH_TOKEN", &token);
            cmd.env("PATCHBAY_PROFILE_TOKEN", token);
        }
        let mut child = pair.slave.spawn_command(cmd)?;
        drop(pair.slave);
        let reader = pair.master.try_clone_reader()?;
        let writer = Arc::new(Mutex::new(pair.master.take_writer()?));
        let replier = Arc::downgrade(&writer);
        logins.insert(
            id.into(),
            Login {
                master: pair.master,
                writer,
                killer: child.clone_killer(),
                pid: child.process_id(),
            },
        );
        drop(logins);
        let session_id = id.to_string();
        let output_sink = sink.clone();
        let output_id = session_id.clone();
        let (done_tx, done_rx) = mpsc::channel();
        let mut reader = crate::pty::StartupReader::new(reader, move |reply| {
            if let Some(writer) = replier.upgrade() {
                let mut writer = writer.lock().unwrap();
                let _ = writer.write_all(reply).and_then(|()| writer.flush());
            }
        });
        std::thread::spawn(move || {
            let mut buf = [0; 8192];
            let mut seq = 0;
            while let Ok(n) = reader.read(&mut buf) {
                if n == 0 {
                    break;
                }
                output_sink(TerminalEvent::Output {
                    session_id: output_id.clone(),
                    generation: 1,
                    seq,
                    data: buf[..n].to_vec(),
                });
                seq += n as u64;
            }
            let _ = done_tx.send(());
        });
        let manager = self.clone();
        std::thread::spawn(move || {
            let code = child
                .wait()
                .map_or(-1, |s| i32::try_from(s.exit_code()).unwrap_or(-1));
            // Readers normally drain before exit; never let an inherited descriptor hang a check.
            let _ = done_rx.recv_timeout(OUTPUT_DRAIN_GRACE);
            manager.cancel(&session_id);
            sink(TerminalEvent::Exited {
                session_id,
                generation: 1,
                exit_code: code,
                exited_ms: crate::pty::now_ms(),
            });
        });
        Ok(())
    }
    pub fn cancel(&self, id: &str) {
        if let Some(mut login) = self.logins.lock().unwrap().remove(id) {
            login.cancel();
        }
    }
    pub fn cancel_prefix(&self, prefix: &str) {
        let ids: Vec<_> = self
            .logins
            .lock()
            .unwrap()
            .keys()
            .filter(|id| id.starts_with(prefix))
            .cloned()
            .collect();
        for id in ids {
            self.cancel(&id);
        }
    }
    pub fn write(&self, id: &str, data: &[u8]) -> Result<()> {
        let writer = self
            .logins
            .lock()
            .unwrap()
            .get(id)
            .ok_or_else(|| anyhow!("Login has ended"))?
            .writer
            .clone();
        let mut writer = writer.lock().unwrap();
        writer.write_all(data)?;
        writer.flush()?;
        Ok(())
    }
    pub fn resize(&self, id: &str, cols: u16, rows: u16) -> Result<()> {
        self.logins
            .lock()
            .unwrap()
            .get(id)
            .ok_or_else(|| anyhow!("Login has ended"))?
            .master
            .resize(PtySize {
                cols,
                rows,
                pixel_width: 0,
                pixel_height: 0,
            })?;
        Ok(())
    }
}
/// Remove terminal control sequences and carriage returns. CLIs render differently on a TTY:
/// Claude Code positions JSON values with `ESC [ n G`, which is not valid JSON.
pub(crate) fn strip_terminal_escapes(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '\u{1b}' => match chars.peek().copied() {
                // CSI: parameters and intermediates, then one final byte in 0x40..=0x7E.
                Some('[') => {
                    chars.next();
                    for c in chars.by_ref() {
                        if ('\u{40}'..='\u{7e}').contains(&c) {
                            break;
                        }
                    }
                }
                // OSC, DCS, SOS, PM and APC strings: terminated by BEL or ST (`ESC \`).
                Some(']' | 'P' | 'X' | '^' | '_') => {
                    chars.next();
                    while let Some(c) = chars.next() {
                        if c == '\u{7}' {
                            break;
                        }
                        if c == '\u{1b}' && chars.peek() == Some(&'\\') {
                            chars.next();
                            break;
                        }
                    }
                }
                // nF sequences such as `ESC ( B`: intermediates in 0x20..=0x2F, then a final byte.
                Some('\u{20}'..='\u{2f}') => {
                    while chars
                        .next_if(|c| ('\u{20}'..='\u{2f}').contains(c))
                        .is_some()
                    {}
                    chars.next_if(|c| ('\u{30}'..='\u{7e}').contains(c));
                }
                // Two-byte sequences such as `ESC 7` / `ESC 8`.
                Some('\u{30}'..='\u{7e}') => {
                    chars.next();
                }
                // A lone ESC: drop it but keep what follows.
                _ => {}
            },
            '\r' => {}
            c => out.push(c),
        }
    }
    out
}
/// Why an authentication check ended without an exit code.
enum Failure {
    Start,
    SignInRequired,
    Timeout,
}

/// Run a non-interactive status check on Windows without a `ConPTY`, so it never allocates
/// a console window, steals focus, or wraps long JSON output.
#[cfg(windows)]
fn run_windows_check(
    context: &LaunchContext,
    command: &str,
    timeout: Duration,
) -> std::result::Result<(i32, Vec<u8>), Failure> {
    use std::os::windows::process::CommandExt as _;
    use std::process::Stdio;
    let profile_token =
        crate::profiles::launch_token(&context.command).map_err(|_| Failure::Start)?;
    crate::profiles::from_command(&context.command).map_err(|_| Failure::Start)?;
    let mut cmd = crate::process::background_command("cmd.exe");
    cmd.raw_arg(format!("/V:OFF /S /C \"{command}\""));
    cmd.current_dir(crate::model::launch_dir(&context.cwd));
    if context::patchbay_prefixed(&context.command) {
        for (key, value) in context::prefix_env(&context.command) {
            cmd.env(key, value);
        }
    }
    for (key, value) in &context.env {
        if !key.starts_with("PATCHBAY_") {
            cmd.env(key, value);
        }
    }
    for key in removed_env() {
        cmd.env_remove(key);
    }
    if let Some(token) = profile_token {
        cmd.env("ANTHROPIC_AUTH_TOKEN", &token);
        cmd.env("PATCHBAY_PROFILE_TOKEN", token);
    }
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd.spawn().map_err(|_| Failure::Start)?;
    let output = Arc::new(Mutex::new(Vec::<u8>::new()));
    let (done_tx, done_rx) = mpsc::channel();
    let sign_in = Arc::new(AtomicBool::new(false));
    let mut remaining_readers = 0_usize;
    let spawn_reader = |mut pipe: Box<dyn Read + Send>,
                        output: Arc<Mutex<Vec<u8>>>,
                        sign_in: Arc<AtomicBool>,
                        done_tx: mpsc::Sender<()>,
                        provider: Adapter| {
        std::thread::spawn(move || {
            let mut buf = [0u8; 8192];
            while let Ok(n) = pipe.read(&mut buf) {
                if n == 0 {
                    break;
                }
                let mut buffer = output.lock().unwrap();
                let remaining = 65536_usize.saturating_sub(buffer.len());
                buffer.extend_from_slice(&buf[..n.min(remaining)]);
                if waiting_for_sign_in(provider, &buffer) {
                    sign_in.store(true, Ordering::Release);
                }
            }
            let _ = done_tx.send(());
        });
    };
    if let Some(stdout) = child.stdout.take() {
        remaining_readers += 1;
        spawn_reader(
            Box::new(stdout),
            output.clone(),
            sign_in.clone(),
            done_tx.clone(),
            context.provider,
        );
    }
    if let Some(stderr) = child.stderr.take() {
        remaining_readers += 1;
        spawn_reader(
            Box::new(stderr),
            output.clone(),
            sign_in.clone(),
            done_tx.clone(),
            context.provider,
        );
    }
    drop(done_tx);
    let kill_tree = |child: &mut std::process::Child| {
        let pid = child.id();
        let _ = crate::process::background_command("taskkill.exe")
            .args(["/T", "/F", "/PID", &pid.to_string()])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
        let _ = child.kill();
        let _ = child.wait();
    };
    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {}
            Err(_) => {
                kill_tree(&mut child);
                return Err(Failure::Start);
            }
        }
        if sign_in.load(Ordering::Acquire) {
            kill_tree(&mut child);
            return Err(Failure::SignInRequired);
        }
        if Instant::now() >= deadline {
            kill_tree(&mut child);
            return Err(Failure::Timeout);
        }
        std::thread::sleep(Duration::from_millis(20));
    };
    let wait_readers = |remaining: &mut usize, grace: Duration| {
        let until = Instant::now() + grace;
        while *remaining > 0 {
            let left = until.saturating_duration_since(Instant::now());
            if done_rx.recv_timeout(left).is_err() {
                break;
            }
            *remaining -= 1;
        }
    };
    wait_readers(&mut remaining_readers, OUTPUT_DRAIN_GRACE);
    if remaining_readers > 0 {
        // A descendant kept a pipe open after the check exited: end the tree and never hang.
        kill_tree(&mut child);
        wait_readers(&mut remaining_readers, Duration::from_millis(200));
    }
    let bytes = output.lock().unwrap().clone();
    if sign_in.load(Ordering::Acquire) || waiting_for_sign_in(context.provider, &bytes) {
        return Err(Failure::SignInRequired);
    }
    let code = status.code().unwrap_or(-1);
    Ok((code, bytes))
}
/// The outermost `{…}` in `text`, parsed as JSON.
pub(crate) fn json_object(text: &str) -> Option<serde_json::Value> {
    let (a, b) = text.find('{').zip(text.rfind('}'))?;
    (a < b)
        .then(|| serde_json::from_str(&text[a..=b]).ok())
        .flatten()
}
/// A signed-out Antigravity status check waits for sign-in instead of exiting.
pub(crate) fn waiting_for_sign_in(provider: Adapter, bytes: &[u8]) -> bool {
    provider == Adapter::Antigravity
        && strip_terminal_escapes(&String::from_utf8_lossy(bytes))
            .to_ascii_lowercase()
            .contains("authentication required")
}
/// Classify `muse usage --json` output without treating arbitrary JSON or unrelated
/// auth-worded errors (e.g. TLS/proxy failures) as sign-in state.
fn classify_muse(code: i32, text: &str, lower: &str) -> Option<(AuthState, &'static str)> {
    if [
        "unexpected argument",
        "unknown command",
        "unrecognized subcommand",
        "unknown subcommand",
    ]
    .iter()
    .any(|s| lower.contains(s))
    {
        return None;
    }
    if code == 0 {
        let value = json_object(text)?;
        let obj = value.as_object()?;
        if ["loggedIn", "logged_in", "authenticated"]
            .iter()
            .any(|k| obj.get(*k).and_then(serde_json::Value::as_bool) == Some(false))
        {
            return Some((
                AuthState::SignedOut,
                "Sign in before starting this provider.",
            ));
        }
        let has_error = obj
            .get("error")
            .is_some_and(|v| !v.is_null() && v.as_str() != Some(""))
            || obj.get("ok").and_then(serde_json::Value::as_bool) == Some(false)
            || obj
                .get("status")
                .and_then(serde_json::Value::as_str)
                .is_some_and(|s| {
                    matches!(
                        s.to_ascii_lowercase().as_str(),
                        "error" | "failed" | "unauthenticated" | "signed_out"
                    )
                });
        if has_error {
            return None;
        }
        let confirmed = ["loggedIn", "logged_in", "authenticated", "ok"]
            .iter()
            .any(|k| obj.get(*k).and_then(serde_json::Value::as_bool) == Some(true))
            || obj
                .get("status")
                .and_then(serde_json::Value::as_str)
                .is_some_and(|s| matches!(s.to_ascii_lowercase().as_str(), "ok" | "success"))
            || [
                "limits",
                "rate_limits",
                "rateLimits",
                "usage",
                "quotas",
                "windows",
                "buckets",
                "five_hour",
                "weekly",
                "account",
                "user",
                "plan",
                "credits",
                "balance",
            ]
            .iter()
            .any(|k| obj.contains_key(*k));
        return confirmed.then_some((AuthState::SignedIn, "Signed in through the provider CLI."));
    }
    [
        "run `muse login`",
        "run 'muse login'",
        "run \"muse login\"",
        "run muse login",
        "not logged in",
        "not signed in",
        "not authenticated",
        "authentication required",
        "please log in",
        "please sign in",
    ]
    .iter()
    .any(|s| lower.contains(s))
    .then_some((
        AuthState::SignedOut,
        "Sign in before starting this provider.",
    ))
}

fn classify(provider: Adapter, code: i32, bytes: &[u8]) -> AuthStatus {
    let text = strip_terminal_escapes(&String::from_utf8_lossy(bytes));
    let lower = text.to_ascii_lowercase();
    let (state, message) = if code == 127 && text.lines().any(|l| l.trim() == MISSING) {
        (
            AuthState::CliMissing,
            "The provider CLI is missing from the launch environment. Install it, then check status again.",
        )
    } else if provider == Adapter::Claude
        && let Some(value) = json_object(&text)
        && let Some(logged_in) = value.get("loggedIn").and_then(serde_json::Value::as_bool)
        && ((logged_in && code == 0) || (!logged_in && code == 1))
    {
        if logged_in {
            (AuthState::SignedIn, "Signed in through the provider CLI.")
        } else {
            (
                AuthState::SignedOut,
                "Sign in before starting this provider.",
            )
        }
    } else if provider == Adapter::Antigravity && waiting_for_sign_in(provider, bytes) {
        (
            AuthState::SignedOut,
            "Sign in before starting this provider.",
        )
    } else if provider == Adapter::Antigravity
        && code == 0
        && let Some(value) = json_object(&text)
        && value.get("status").and_then(serde_json::Value::as_str) == Some("SUCCESS")
    {
        (AuthState::SignedIn, "Signed in through the provider CLI.")
    } else if provider == Adapter::Muse
        && let Some(muse) = classify_muse(code, &text, &lower)
    {
        muse
    } else if provider == Adapter::Codex
        && code == 0
        && lower
            .lines()
            .any(|l| l.trim().starts_with("logged in using "))
    {
        (AuthState::SignedIn, "Signed in through the provider CLI.")
    } else if provider == Adapter::Codex
        && code == 1
        && lower.lines().any(|l| l.trim() == "not logged in")
    {
        (
            AuthState::SignedOut,
            "Sign in before starting this provider.",
        )
    } else if [
        "unexpected argument",
        "unknown command",
        "unrecognized subcommand",
        "unknown subcommand",
    ]
    .iter()
    .any(|s| lower.contains(s))
    {
        (
            AuthState::Unknown,
            "This CLI version does not support authentication status. Update it, retry, or continue anyway.",
        )
    } else {
        (
            AuthState::Unknown,
            "The CLI could not confirm authentication. Retry or continue anyway.",
        )
    };
    let mut result = AuthStatus::new(provider, state, message);
    if provider == Adapter::Codex && state == AuthState::SignedOut {
        // `codex login status` reports the OpenAI account, even when config.toml or a
        // selected profile uses a local/custom provider. Do not reproduce Codex's layered
        // configuration loader here: let the user explicitly continue with that preset.
        result.can_continue = true;
        result.message = "The Codex CLI account is signed out. Local models and other providers may not need OpenAI sign-in. Sign in, or continue with this configuration.".into();
    }
    result
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;
    struct Fixture(PathBuf);
    impl Fixture {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!("patchbay-auth-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
        fn context(&self, provider: Adapter, body: &str) -> LaunchContext {
            let exe = self.0.join(match provider {
                Adapter::Claude => "claude",
                Adapter::Codex => "codex",
                Adapter::Antigravity => "agy",
                Adapter::Muse => "muse",
                Adapter::OpenCode => "opencode",
            });
            std::fs::write(&exe, format!("#!/bin/sh\n{body}\n")).unwrap();
            std::fs::set_permissions(&exe, std::fs::Permissions::from_mode(0o700)).unwrap();
            LaunchContext {
                provider,
                command: context::quote_argument(exe.to_str().unwrap()),
                cwd: self.0.clone(),
                env: BTreeMap::new(),
            }
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
    #[test]
    fn signed_in_and_out_are_confirmed_by_each_cli() {
        let fixture = Fixture::new();
        let manager = Arc::new(AuthManager::default());
        for (provider, body, expected) in [
            (
                Adapter::Claude,
                "printf '{\"loggedIn\":true,\"apiKey\":\"secret-canary\"}'",
                AuthState::SignedIn,
            ),
            (
                Adapter::Claude,
                "printf '{\"loggedIn\":false}'; exit 1",
                AuthState::SignedOut,
            ),
            (
                Adapter::Codex,
                "printf 'Logged in using an API key: secret-canary\\n' >&2",
                AuthState::SignedIn,
            ),
            (
                Adapter::Codex,
                "printf 'Not logged in\\n' >&2; exit 1",
                AuthState::SignedOut,
            ),
        ] {
            let context = fixture.context(provider, body);
            let result = manager.check(&context, true);
            assert_eq!(result.state, expected, "{result:?}");
            assert!(
                !serde_json::to_string(&result)
                    .unwrap()
                    .contains("secret-canary")
            );
        }
    }
    #[test]
    fn all_escape_sequence_forms_are_stripped_without_leaking_text() {
        assert_eq!(
            strip_terminal_escapes("\x1b(B\x1b[m{\x1b#8\"a\":1}\x1bPtmux;\x1b\\ok\x1b_apc\x07"),
            "{\"a\":1}ok"
        );
        // A lone ESC keeps the character after it.
        assert_eq!(strip_terminal_escapes("a\x1b\nb\x1b"), "a\nb");
        assert_eq!(strip_terminal_escapes("\x1b7x\x1b8"), "x");
    }
    #[test]
    fn antigravity_usage_reports_sign_in() {
        let usage = br#"{"conversation_id":"","status":"SUCCESS","response":"Gemini Models\tWeekly Limit Remaining\t100%"}"#;
        assert_eq!(
            classify(Adapter::Antigravity, 0, usage).state,
            AuthState::SignedIn
        );
        let waiting = b"Authentication required. Please visit the URL to log in:\r\n  https://accounts.google.com/o/oauth2/auth?x=1\r\n";
        assert!(waiting_for_sign_in(Adapter::Antigravity, waiting));
        assert!(!waiting_for_sign_in(Adapter::Codex, waiting));
        assert_eq!(
            classify(Adapter::Antigravity, 1, waiting).state,
            AuthState::SignedOut
        );
        assert_eq!(
            classify(Adapter::Antigravity, 1, b"boom").state,
            AuthState::Unknown
        );
        // A closing brace before the opening one is not JSON, and never a panic.
        for provider in [Adapter::Claude, Adapter::Antigravity] {
            assert_eq!(classify(provider, 0, b"} then {").state, AuthState::Unknown);
        }
        let context = LaunchContext {
            provider: Adapter::Antigravity,
            command: "agy --mode plan".into(),
            cwd: PathBuf::from("/tmp"),
            env: BTreeMap::new(),
        };
        assert!(
            context
                .auth_command_for_shell(false, "/bin/zsh")
                .unwrap()
                .contains("agy usage --json")
        );
        assert!(
            !context
                .auth_command_for_shell(true, "/bin/zsh")
                .unwrap()
                .contains("--mode")
        );
        // Session settings can choose the sign-in, so the check keeps them.
        let context = LaunchContext {
            command: r#"agy --mode plan --settings '{"a":1}'"#.into(),
            ..context
        };
        let check = context.auth_command_for_shell(false, "/bin/zsh").unwrap();
        assert!(
            check.contains(r#"--settings '{"a":1}' usage --json"#),
            "{check}"
        );
        assert!(!check.contains("--mode"));
    }

    #[test]
    fn muse_usage_reports_sign_in_and_preserves_config_overrides() {
        let usage = br#"{"status":"ok","limits":[]}"#;
        assert_eq!(classify(Adapter::Muse, 0, usage).state, AuthState::SignedIn);
        assert_eq!(
            classify(Adapter::Muse, 0, br#"{"loggedIn":false}"#).state,
            AuthState::SignedOut
        );
        // Empty, unrelated, or error JSON on exit 0 must not count as signed in.
        for ambiguous in [
            b"{}".as_slice(),
            b"{\"foo\":\"bar\"}",
            b"{\"status\":\"error\",\"error\":\"not ready\"}",
            b"not json",
        ] {
            assert_eq!(
                classify(Adapter::Muse, 0, ambiguous).state,
                AuthState::Unknown
            );
        }
        assert_eq!(
            classify(
                Adapter::Muse,
                1,
                b"Error: not logged in. Run `muse login` to authenticate.\n"
            )
            .state,
            AuthState::SignedOut
        );
        assert_eq!(
            classify(Adapter::Muse, 127, format!("{MISSING}\n").as_bytes()).state,
            AuthState::CliMissing
        );
        // Generic auth-worded transport errors and unsupported subcommands stay Unknown.
        for unknown in [
            b"unexpected network error".as_slice(),
            b"TLS certificate authentication failed",
            b"proxy unauthorized (407)",
            b"unknown command: usage (run muse login instead)",
        ] {
            assert_eq!(
                classify(Adapter::Muse, 1, unknown).state,
                AuthState::Unknown
            );
        }
        let context = LaunchContext {
            provider: Adapter::Muse,
            command: "muse --model muse-spark-1.3 --provider meta -c 'foo=bar'".into(),
            cwd: PathBuf::from("/tmp"),
            env: BTreeMap::new(),
        };
        let check = context.auth_command_for_shell(false, "/bin/zsh").unwrap();
        assert!(
            check.contains("--provider meta -c 'foo=bar' usage --json"),
            "{check}"
        );
        assert!(!check.contains("--model"), "{check}");
        let login = context.auth_command_for_shell(true, "/bin/zsh").unwrap();
        assert!(
            login.contains("--provider meta -c 'foo=bar' login"),
            "{login}"
        );
        assert!(!login.contains("--model"), "{login}");
    }

    #[test]
    fn terminal_rendered_json_is_classified() {
        // Claude Code 2.1 on a TTY positions JSON values with cursor escapes.
        let signed_in = b"\x1b7\x1b[r\x1b8\x1b[?25h{\r\r\n\x1b[3G\"loggedIn\":\x1b[15Gtrue,\r\r\n\x1b[3G\"authMethod\":\x1b[17G\"claude.ai\"\r\r\n}\x1b]0;title\x07\r\n";
        assert_eq!(
            classify(Adapter::Claude, 0, signed_in).state,
            AuthState::SignedIn
        );
        let signed_out = b"{\r\r\n\x1b[3G\"loggedIn\":\x1b[15Gfalse\r\r\n}\x1b]0;t\x1b\\";
        assert_eq!(
            classify(Adapter::Claude, 1, signed_out).state,
            AuthState::SignedOut
        );
        assert_eq!(
            classify(
                Adapter::Codex,
                0,
                b"\x1b[1mLogged in using ChatGPT\x1b[0m\r\n"
            )
            .state,
            AuthState::SignedIn
        );
        let fixture = Fixture::new();
        let manager = Arc::new(AuthManager::default());
        let context = fixture.context(
            Adapter::Claude,
            r#"printf '{\r\n\033[3G"loggedIn":\033[15Gtrue\r\n}\r\n'"#,
        );
        assert_eq!(manager.check(&context, true).state, AuthState::SignedIn);
    }
    #[test]
    fn failures_and_unsupported_commands_are_never_signed_out() {
        let fixture = Fixture::new();
        let manager = Arc::new(AuthManager::default());
        for (body, guidance) in [
            (
                "echo 'error: unrecognized subcommand status'; exit 2",
                "does not support",
            ),
            (
                "echo 'secret-canary: cannot read credentials'; exit 1",
                "could not confirm",
            ),
            (
                "echo 'Logged in using secret-canary'; exit 1",
                "could not confirm",
            ),
            ("echo help; exit 0", "could not confirm"),
        ] {
            let result = manager.check(&fixture.context(Adapter::Codex, body), true);
            assert_eq!(result.state, AuthState::Unknown);
            assert!(result.message.contains(guidance));
            assert!(!result.message.contains("secret-canary"));
        }
        let mut context = fixture.context(Adapter::Claude, "exit 0");
        std::fs::remove_file(fixture.0.join("claude")).unwrap();
        assert_eq!(manager.check(&context, true).state, AuthState::CliMissing);
        context.command = "my-wrapper".into();
        let result = manager.check(&context, true);
        assert_eq!(result.state, AuthState::Unknown);
        assert!(!result.login_supported);
    }
    #[test]
    fn signed_out_antigravity_is_answered_without_waiting_for_the_deadline() {
        let fixture = Fixture::new();
        let manager = Arc::new(AuthManager::default());
        let context = fixture.context(
            Adapter::Antigravity,
            "printf 'Authentication required. Please visit the URL to log in:\\n'; sleep 30",
        );
        let started = std::time::Instant::now();
        let result = manager.check_with_timeout(&context, true, Duration::from_secs(20));
        assert_eq!(result.state, AuthState::SignedOut, "{result:?}");
        assert!(started.elapsed() < Duration::from_secs(10));
    }
    #[test]
    fn preserves_executable_cwd_environment_and_config_options() {
        let fixture = Fixture::new();
        let manager = Arc::new(AuthManager::default());
        let mut context = fixture.context(
            Adapter::Codex,
            r#"
[ "$CODEX_HOME" = "$EXPECTED_CONFIG" ] || exit 5
[ "$(pwd -P)" = "$EXPECTED_CWD" ] || exit 10
[ "$INJECTED" = configured ] || exit 6
[ -z "$PATCHBAY_REPORT_DIR$PATCHBAY_CONTEXT_FILE$PATCHBAY_REPORT_PROVIDER" ] || exit 7
[ "$1" = '-c' ] && [ "$2" = 'model_provider="enterprise"' ] || exit 8
[ "$3" = '--profile=work' ] && [ "$4 $5" = 'login status' ] || exit 9
printf 'Logged in using Agent Identity\n'
"#,
        );
        context.command = format!(
            "env CODEX_HOME={} {} --model ignored -c 'model_provider=\"enterprise\"' --profile=work",
            context::quote_argument(fixture.0.join("custom home").to_str().unwrap()),
            context.command
        );
        context.env.insert(
            "EXPECTED_CONFIG".into(),
            fixture.0.join("custom home").display().to_string(),
        );
        context.env.insert(
            "EXPECTED_CWD".into(),
            fixture.0.canonicalize().unwrap().display().to_string(),
        );
        context.env.insert("INJECTED".into(), "configured".into());
        context
            .env
            .insert("PATCHBAY_REPORT_DIR".into(), "must-not-inherit".into());
        assert_eq!(manager.check(&context, true).state, AuthState::SignedIn);
        context.env.insert("INJECTED".into(), "other-config".into());
        assert_eq!(manager.check(&context, false).state, AuthState::Unknown);
    }
    #[test]
    fn local_models_do_not_require_a_provider_account() {
        let fixture = Fixture::new();
        let manager = Arc::new(AuthManager::default());
        let mut context = fixture.context(Adapter::Codex, "exit 99");
        for args in [
            "--oss --local-provider ollama",
            "--local-provider lmstudio --oss",
            "-pwork --oss",
            "-m local-model --oss",
            "resume --oss --local-provider ollama",
            "resume a-session --oss",
            "'write a poem' --oss",
            "-c model_provider=ollama",
            "--config 'model_provider=\"lmstudio\"'",
            "-cmodel_provider=ollama",
            "--config=\"model_provider = 'ollama'\"",
            r#"-c 'model_provider="oll\u0061ma"'"#,
        ] {
            context.command = format!("codex {args}");
            let status = manager.check(&context, true);
            assert_eq!(status.state, AuthState::NotRequired);
            assert!(!status.login_supported);
        }
        for command in [
            "codex --model '--oss'",
            "codex 'explain --oss'",
            "codex -- '--oss'",
            "my-wrapper --oss",
            "codex -c model_provider=ollama -c model_provider=openai",
        ] {
            context.command = command.into();
            assert!(!context.auth_not_required(), "{command}");
        }
        assert!(manager.logins.lock().unwrap().is_empty());
    }
    #[test]
    fn local_model_commands_need_no_account_on_either_provider() {
        let fixture = Fixture::new();
        let model: crate::local_models::LocalModel = serde_json::from_value(serde_json::json!({
            "id": "lm", "name": "LM", "adapter": "codex",
            "baseUrl": "http://192.168.0.131:1234/v1", "model": "openai/gpt-oss-20b"
        }))
        .unwrap();
        let mut context = fixture.context(Adapter::Codex, "exit 99");
        context.command = model.command();
        assert!(context.auth_not_required());
        let claude = crate::local_models::LocalModel {
            adapter: Adapter::Claude,
            base_url: "http://192.168.0.131:1234".into(),
            ..model
        };
        let mut context = fixture.context(Adapter::Claude, "exit 99");
        context.command = claude.command();
        assert!(context.auth_not_required());
        context.command = "claude".into();
        assert!(!context.auth_not_required());
    }
    #[test]
    fn an_opencode_launch_needs_no_sign_in_but_says_why_it_cannot_start() {
        let fixture = Fixture::new();
        let mut context = fixture.context(Adapter::OpenCode, "exit 99");
        let server = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/v1", server.local_addr().unwrap());
        context.command =
            crate::opencode::tests::model(&url, &fixture.0.join("opencode").display().to_string())
                .command();
        let manager = Arc::new(AuthManager::default());
        let status = manager.check(&context, false);
        assert_eq!(status.state, AuthState::NotRequired);
        assert_eq!(status.launch_error, None);
        drop(server);
        let status = manager.check(&context, false);
        assert_eq!(status.state, AuthState::NotRequired);
        assert!(status.launch_error.unwrap().contains("Can't reach"));
    }
    #[test]
    fn signed_out_codex_can_explicitly_continue_with_file_configured_local_models() {
        let fixture = Fixture::new();
        let manager = Arc::new(AuthManager::default());
        let mut context = fixture.context(Adapter::Codex, "echo 'Not logged in'; exit 1");
        let config = fixture.0.join("local config");
        std::fs::create_dir(&config).unwrap();
        std::fs::write(config.join("config.toml"), "model_provider = 'ollama'\n").unwrap();
        context.command = format!(
            "env CODEX_HOME={} {}",
            context::quote_argument(config.to_str().unwrap()),
            context.command
        );
        let status = manager.check(&context, true);
        assert_eq!(status.state, AuthState::SignedOut);
        assert!(status.can_continue);
        assert!(status.message.contains("continue with this configuration"));
        assert_eq!(serde_json::to_value(status).unwrap()["canContinue"], true);
    }
    #[test]
    fn compact_codex_options_reach_both_status_and_login() {
        let fixture = Fixture::new();
        let manager = Arc::new(AuthManager::default());
        let mut context = fixture.context(
            Adapter::Codex,
            r#"
[ "$1" = '-ccli_auth_credentials_store="keyring"' ] || exit 2
[ "$2" = '-pwork' ] || exit 3
[ "$3" = "-C$PWD" ] || exit 4
[ "$4" = login ] || exit 5
case "$5" in
status) printf 'Logged in using an API key\n';;
"") printf login-complete;;
*) exit 6;;
esac
"#,
        );
        context.command = format!(
            "{} '-ccli_auth_credentials_store=\"keyring\"' -pwork -C{} --model ignored",
            context.command,
            context::quote_argument(fixture.0.canonicalize().unwrap().to_str().unwrap())
        );
        assert_eq!(manager.check(&context, true).state, AuthState::SignedIn);
        let (tx, rx) = mpsc::channel();
        manager
            .login(
                "compact-login",
                &context,
                Arc::new(move |event| {
                    if let TerminalEvent::Exited { exit_code, .. } = event {
                        let _ = tx.send(exit_code);
                    }
                }),
            )
            .unwrap();
        assert_eq!(rx.recv_timeout(Duration::from_secs(5)).unwrap(), 0);
    }
    #[test]
    fn fish_wrappers_use_native_control_syntax_and_preserve_assignments() {
        let context = LaunchContext {
            provider: Adapter::Codex,
            command: "env CODEX_HOME='/tmp/custom home' codex -pwork".into(),
            cwd: PathBuf::from("/tmp"),
            env: BTreeMap::new(),
        };
        for (login, suffix) in [(false, "login status"), (true, "login")] {
            let command = context
                .auth_command_for_shell(login, "/usr/local/bin/fish")
                .unwrap();
            assert!(command.starts_with("begin; set -lx CODEX_HOME '/tmp/custom home'; "));
            assert!(command.contains("; or begin;"));
            assert!(command.ends_with(&format!("env codex -pwork {suffix}; end")));
            assert!(!command.contains("||"));
            assert!(!command.contains("( "));
        }
    }
    #[test]
    fn fish_env_assignments_preserve_whole_word_and_mixed_quoting() {
        for (assignment, expected) in [
            ("'CODEX_HOME=/tmp/custom home'", "/tmp/custom home"),
            (
                r#""CODEX_HOME=$TEST_CONFIG_ROOT/custom home""#,
                "/tmp/config root/custom home",
            ),
            (
                r#"'CODEX_'HOME="$TEST_CONFIG_ROOT/"'custom home'"#,
                "/tmp/config root/custom home",
            ),
            (r#"CODEX_HOME='/tmp/'"custom home""#, "/tmp/custom home"),
            (r#""CODEX_HOME="/tmp/'custom home'"#, "/tmp/custom home"),
        ] {
            let context = LaunchContext {
                provider: Adapter::Codex,
                command: format!("env {assignment} codex"),
                cwd: PathBuf::from("/tmp"),
                env: BTreeMap::new(),
            };
            for login in [false, true] {
                let command = context.auth_command_for_shell(login, "fish").unwrap();
                let exports = command
                    .strip_prefix("begin; ")
                    .unwrap()
                    .split_once("command -v")
                    .unwrap()
                    .0;
                // Both shells share this simple word quoting. Evaluate the generated `set`
                // arguments with a capture function to check the exact variable name and
                // expanded value, including whitespace, without requiring fish on the host.
                let script = format!(
                    "capture() {{ [ \"$1\" = CODEX_HOME ] && [ \"$#\" -eq 2 ] || exit 9; printf '%s' \"$2\"; }}; {}",
                    exports.replace("set -lx", "capture")
                );
                let output = std::process::Command::new("/bin/sh")
                    .args(["-c", &script])
                    .env("TEST_CONFIG_ROOT", "/tmp/config root")
                    .output()
                    .unwrap();
                assert!(output.status.success(), "{assignment}: {output:?}");
                assert_eq!(String::from_utf8(output.stdout).unwrap(), expected);
            }
        }
    }
    #[test]
    fn status_is_cached_by_context_and_login_invalidates_it() {
        let fixture = Fixture::new();
        let manager = Arc::new(AuthManager::default());
        let context = fixture.context(Adapter::Claude, "printf '{\"loggedIn\":false}'; exit 1");
        assert_eq!(manager.check(&context, false).state, AuthState::SignedOut);
        fixture.context(Adapter::Claude, "printf '{\"loggedIn\":true}'");
        assert_eq!(manager.check(&context, false).state, AuthState::SignedOut);
        let (tx, rx) = mpsc::channel();
        manager
            .login(
                "login",
                &context,
                Arc::new(move |e| {
                    if matches!(e, TerminalEvent::Exited { .. }) {
                        let _ = tx.send(());
                    }
                }),
            )
            .unwrap();
        rx.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(manager.check(&context, false).state, AuthState::SignedIn);
    }
    #[test]
    fn status_timeout_and_login_cancel_reap_processes_without_history() {
        let fixture = Fixture::new();
        let manager = Arc::new(AuthManager::default());
        let context = fixture.context(Adapter::Claude, "echo waiting; exec sleep 60");
        let start = Instant::now();
        let result = manager.check_with_timeout(&context, true, Duration::from_millis(100));
        assert_eq!(result.state, AuthState::Unknown);
        assert!(result.message.contains("timed out"));
        assert!(start.elapsed() < Duration::from_secs(3));
        let (tx, rx) = mpsc::channel();
        manager
            .login(
                "webview/login",
                &context,
                Arc::new(move |e| {
                    if matches!(e, TerminalEvent::Exited { .. }) {
                        let _ = tx.send(());
                    }
                }),
            )
            .unwrap();
        manager.cancel_prefix("webview/");
        rx.recv_timeout(Duration::from_secs(5)).unwrap();
        assert!(manager.logins.lock().unwrap().is_empty());
        assert_eq!(std::fs::read_dir(&fixture.0).unwrap().count(), 1);
        assert!(manager.write("webview/login", b"secret").is_err());
    }
}

#[cfg(all(test, windows))]
mod windows_tests {
    use super::*;

    struct Fixture(PathBuf);
    impl Fixture {
        fn new(script: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("patchbay auth {}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&dir).unwrap();
            for program in ["claude.cmd", "agy.cmd"] {
                std::fs::write(dir.join(program), format!("@echo off\r\n{script}\r\n")).unwrap();
            }
            Self(dir)
        }
        fn check(command: &str, cwd: PathBuf) -> AuthStatus {
            Self::check_provider(Adapter::Claude, command, cwd)
        }
        fn check_provider(provider: Adapter, command: &str, cwd: PathBuf) -> AuthStatus {
            Arc::new(AuthManager::default()).check(
                &LaunchContext {
                    provider,
                    command: command.into(),
                    cwd,
                    env: BTreeMap::new(),
                },
                true,
            )
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn a_check_finishes_without_a_terminal_to_answer_it() {
        let fixture = Fixture::new(r#"echo {"loggedIn":true}"#);
        // Found in the folder the check runs in, as `where` and cmd both look there first.
        let status = Fixture::check("claude", fixture.0.clone());
        assert_eq!(status.state, AuthState::SignedIn, "{}", status.message);
        let fixture = Fixture::new("echo {\"loggedIn\":false}\r\nexit /b 1");
        let status = Fixture::check("claude", fixture.0.clone());
        assert_eq!(status.state, AuthState::SignedOut, "{}", status.message);
    }

    /// `agy usage --json` prints one line longer than a screen, which `ConPTY` would wrap.
    #[test]
    fn a_long_json_line_is_read_as_the_cli_printed_it() {
        let fixture = Fixture::new("type \"%~dp0usage.json\"");
        let mut usage: serde_json::Value =
            serde_json::from_str(include_str!("../tests/fixtures/usage/antigravity.json")).unwrap();
        usage["command"]["data"]["description"] = "Models share a weekly limit. ".repeat(40).into();
        let line = usage.to_string();
        assert!(line.len() > 2000);
        std::fs::write(fixture.0.join("usage.json"), line).unwrap();
        let status = Fixture::check_provider(Adapter::Antigravity, "agy", fixture.0.clone());
        assert_eq!(status.state, AuthState::SignedIn, "{}", status.message);
    }

    #[test]
    fn a_check_runs_in_a_canonical_project_folder() {
        let fixture = Fixture::new(r#"echo {"loggedIn":true}"#);
        let status = Fixture::check("claude", fixture.0.canonicalize().unwrap());
        assert_eq!(status.state, AuthState::SignedIn, "{}", status.message);
    }

    #[test]
    fn a_check_has_no_windows_console() {
        use base64::Engine as _;
        let script = r#"Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class ConsoleProbe { [DllImport("kernel32.dll")] public static extern IntPtr GetConsoleWindow(); }'; if ([ConsoleProbe]::GetConsoleWindow() -ne [IntPtr]::Zero) { exit 2 }; Write-Output '{"loggedIn":true}'"#;
        let encoded = base64::engine::general_purpose::STANDARD.encode(
            script
                .encode_utf16()
                .flat_map(u16::to_le_bytes)
                .collect::<Vec<_>>(),
        );
        let fixture = Fixture::new(&format!(
            "powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand {encoded}"
        ));
        let status = Fixture::check("claude", fixture.0.clone());
        assert_eq!(status.state, AuthState::SignedIn, "{}", status.message);
    }

    #[test]
    fn an_agent_may_be_a_path_with_or_without_its_extension() {
        let fixture = Fixture::new(r#"echo {"loggedIn":true}"#);
        // A directory matching the path must not count as an executable, even when non-empty,
        // and a directory beside `claude.cmd` must not hide `claude.cmd`.
        std::fs::create_dir_all(fixture.0.join("claude")).unwrap();
        std::fs::write(fixture.0.join("claude").join("readme.txt"), "not a binary").unwrap();
        let folder_only = fixture.0.join("folder-only").join("claude");
        std::fs::create_dir_all(&folder_only).unwrap();
        std::fs::write(folder_only.join("file.txt"), "not a binary").unwrap();
        for (name, expected) in [
            ("claude.cmd", AuthState::SignedIn),
            ("claude", AuthState::SignedIn),
            ("folder-only\\claude", AuthState::CliMissing),
            ("missing\\claude.cmd", AuthState::CliMissing),
        ] {
            let program = context::quote_argument(fixture.0.join(name).to_str().unwrap());
            let status = Fixture::check(&program, std::env::temp_dir());
            assert_eq!(status.state, expected, "{name}: {}", status.message);
            let found = crate::adapters::require_executable(
                &program,
                &std::env::temp_dir(),
                &BTreeMap::new(),
            );
            assert_eq!(found.is_ok(), expected == AuthState::SignedIn, "{name}");
        }
    }
}
