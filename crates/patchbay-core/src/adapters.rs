//! Explicit conversation adapters. Provider identities never double as PTY identities.
use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::Path;

/// A confirmed missing provider conversation; other failures must never trigger replacement.
#[derive(Debug)]
pub struct HistoryUnavailable(pub String);
impl std::fmt::Display for HistoryUnavailable {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}
impl std::error::Error for HistoryUnavailable {}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Adapter {
    Claude,
    Codex,
    Antigravity,
    Muse,
    /// Only for local models ([`crate::opencode`]).
    OpenCode,
}
/// Antigravity CLI's state folder; its tested environment variables don't move it.
pub(crate) fn antigravity_home() -> Option<std::path::PathBuf> {
    dirs::home_dir().map(|home| home.join(".gemini").join("antigravity-cli"))
}
impl Adapter {
    /// The wire name, as in `PATCHBAY_REPORT_PROVIDER` and `report-status <name>`.
    #[must_use]
    pub fn name(self) -> &'static str {
        match self {
            Self::Claude => "claude",
            Self::Codex => "codex",
            Self::Antigravity => "antigravity",
            Self::Muse => "muse",
            Self::OpenCode => "opencode",
        }
    }
    /// The provider's name as the desktop shows it.
    #[must_use]
    pub fn label(self) -> &'static str {
        match self {
            Self::Claude => "Claude",
            Self::Codex => "Codex",
            Self::Antigravity => "Antigravity",
            Self::Muse => "Muse",
            Self::OpenCode => "OpenCode",
        }
    }
    /// Every provider, in wire order.
    pub const ALL: [Self; 5] = [
        Self::Claude,
        Self::Codex,
        Self::Antigravity,
        Self::Muse,
        Self::OpenCode,
    ];
    /// The provider named `name`, as [`Adapter::name`] spells it.
    #[must_use]
    pub fn from_name(name: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|adapter| adapter.name() == name)
    }
    /// The provider implied by a launch command, including env/assignment prefixes and wrappers.
    #[must_use]
    pub fn default_for(command: &str) -> Option<Self> {
        crate::context::command_provider(command)
    }
    /// The conversation id in the resume hint a provider prints as it exits.
    /// Callers pass only the tail of a finished run's output, and only UUIDs (or
    /// `OpenCode`'s `ses_` form) count, so ids quoted in files or docs earlier in
    /// the run aren't mistaken for the session's own.
    #[must_use]
    pub fn capture(self, text: &str) -> Option<String> {
        let prefix = match self {
            Self::Claude => "claude --resume ",
            Self::Codex => "codex resume ",
            Self::Antigravity => "agy --conversation=",
            Self::Muse => "muse resume ",
            Self::OpenCode => "opencode -s ",
        };
        let (_, suffix) = text.rsplit_once(prefix)?;
        if self == Self::OpenCode {
            let id = suffix
                .split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
                .next()?;
            return (id.starts_with("ses_") && valid_id(id)).then(|| id.to_owned());
        }
        let id = suffix
            .split(|c: char| !c.is_ascii_hexdigit() && c != '-')
            .next()?;
        is_uuid(id).then(|| id.to_ascii_lowercase())
    }
    /// The command that resumes conversation `id` with the options of `command`.
    ///
    /// # Errors
    /// Fails if the id is invalid, `cwd` is missing, the command isn't a plain
    /// provider command, already resumes, or the provider has no history for `id`.
    pub fn resume(self, command: &str, id: &str, cwd: &Path) -> Result<String> {
        self.resume_with_env(command, id, cwd, &BTreeMap::new())
    }
    /// Resume using the same environment as the recorded launch.
    pub(crate) fn resume_with_env(
        self,
        command: &str,
        id: &str,
        cwd: &Path,
        env: &BTreeMap<String, String>,
    ) -> Result<String> {
        let home = dirs::home_dir().ok_or_else(|| anyhow::anyhow!("No home directory"))?;
        let history = match self {
            Self::Claude => crate::profiles::from_command(command)?
                .map(|p| std::ffi::OsString::from(p.config_dir))
                .or_else(|| env.get("CLAUDE_CONFIG_DIR").map(std::ffi::OsString::from))
                .or_else(|| std::env::var_os("CLAUDE_CONFIG_DIR"))
                .map(std::path::PathBuf::from)
                .unwrap_or_else(|| home.join(".claude"))
                .join("projects"),
            Self::Codex => codex_home(command, cwd, env)?.join("sessions"),
            Self::Antigravity => antigravity_home()
                .context("No home directory")?
                .join("conversations"),
            Self::Muse => muse_sessions_dir(command, cwd, env)?,
            Self::OpenCode => {
                return self.resume_found(command, id, cwd, || {
                    crate::opencode::has_session(command, id, cwd, env)
                });
            }
        };
        self.resume_with_history(command, id, cwd, &history)
    }
    fn resume_with_history(
        self,
        command: &str,
        id: &str,
        cwd: &Path,
        history: &Path,
    ) -> Result<String> {
        self.resume_found(command, id, cwd, || match self {
            // Antigravity keeps one database per conversation, named by its id.
            Self::Antigravity => Self::has_file(history, &format!("{id}.db")),
            Self::Claude | Self::Codex => Self::has_history(history, id),
            Self::Muse => Self::has_muse_history(history, id),
            // Only OpenCode itself can read its database.
            Self::OpenCode => bail!("OpenCode has no history folder"),
        })
    }
    /// Resume once the options are known to allow it and `found` confirms the conversation.
    fn resume_found(
        self,
        command: &str,
        id: &str,
        cwd: &Path,
        found: impl FnOnce() -> Result<bool>,
    ) -> Result<String> {
        anyhow::ensure!(
            valid_id(id),
            "Set an exact provider conversation ID before resuming"
        );
        anyhow::ensure!(cwd.is_dir(), "Recorded working directory is missing");
        let words = crate::context::launch_words(command).ok_or_else(|| {
            anyhow::anyhow!("Cannot safely preserve this launch command's options")
        })?;
        let (program_index, program_range) =
            crate::context::launch_program(command).context("Cannot locate provider executable")?;
        if Self::default_for(command) != Some(self) {
            bail!(
                "Custom commands need a direct provider command to resume with preserved options"
            );
        }
        let forbidden = [
            "resume",
            "--resume",
            "-r",
            "--continue",
            "-c",
            "--last",
            "exec",
            "-p",
            "--print",
            "--session-id",
        ];
        // Antigravity's own resume and prompt options; Codex's `-i` attaches an image.
        let antigravity = ["--conversation", "--prompt", "--prompt-interactive", "-i"];
        // Codex -c is configuration and -p selects a profile; both are launch options.
        for word in words.iter().skip(program_index + 1) {
            let flag = word.split('=').next().unwrap_or(word);
            let resumes = match self {
                Self::Antigravity => {
                    antigravity.contains(&flag)
                        // A short option can carry its value attached, as in `-phello`.
                        || ["-r", "-c", "-p", "-i"]
                            .iter()
                            .any(|short| flag.starts_with(short) && !flag.starts_with("--"))
                }
                Self::Muse => ["-r", "-p"]
                    .iter()
                    .any(|short| flag.starts_with(short) && !flag.starts_with("--")),
                Self::OpenCode => {
                    ["--session", "--fork", "--prompt", "run"].contains(&flag)
                        || ["-s", "-c", "-p"]
                            .iter()
                            .any(|short| flag.starts_with(short) && !flag.starts_with("--"))
                }
                Self::Claude | Self::Codex => false,
            };
            if resumes
                || (forbidden.contains(&flag)
                    && !(self == Self::Codex && ["-c", "-p"].contains(&flag))
                    && !(self == Self::Muse && flag == "-c"))
            {
                bail!("Remove existing resume/continue/print options before resuming");
            }
        }
        if !found()? {
            return Err(HistoryUnavailable(format!("Provider history for {id} is missing")).into());
        }
        let (program, options) = command.split_at(program_range.end);
        let mut result = program.to_string();
        result.push_str(match self {
            Self::Claude => " --resume ",
            Self::Codex => " resume ",
            Self::Antigravity => " --conversation=",
            Self::Muse => " resume ",
            Self::OpenCode => " --session ",
        });
        result.push_str(&crate::context::quote_argument(id));
        // Preserve the original shell syntax, including quoted environment variables.
        result.push_str(options);
        Ok(result)
    }
    fn has_file(root: &Path, name: &str) -> Result<bool> {
        let path = root.join(name);
        match std::fs::metadata(&path) {
            Ok(meta) if meta.is_file() => {
                // Inaccessible history is an access error, never missing history.
                std::fs::File::open(&path)?;
                Ok(true)
            }
            Ok(_) => Ok(false),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
            // Inaccessible history is an access error, never missing history.
            Err(e) => Err(e.into()),
        }
    }
    fn has_history(root: &Path, id: &str) -> Result<bool> {
        fn contains(dir: &Path, id: &str, depth: usize) -> Result<bool> {
            if depth == 0 {
                return Ok(false);
            }
            let entries = match std::fs::read_dir(dir) {
                Ok(entries) => entries,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
                Err(e) => return Err(e.into()),
            };
            for entry in entries {
                let entry = entry?;
                let kind = entry.file_type()?;
                if kind.is_dir() && contains(&entry.path(), id, depth - 1)? {
                    return Ok(true);
                }
                let name = entry.file_name().to_string_lossy().into_owned();
                if kind.is_file()
                    && (name == format!("{id}.jsonl") || name.ends_with(&format!("-{id}.jsonl")))
                {
                    // Inaccessible history is an access error, never missing history.
                    std::fs::File::open(entry.path())?;
                    return Ok(true);
                }
            }
            Ok(false)
        }
        contains(root, id, 6)
    }
    /// Muse stores sessions at `<sessions>/YYYY/MM/DD/<id>/session.jsonl`.
    fn has_muse_history(root: &Path, id: &str) -> Result<bool> {
        fn contains(dir: &Path, id: &str, depth: usize) -> Result<bool> {
            if depth == 0 {
                return Ok(false);
            }
            let entries = match std::fs::read_dir(dir) {
                Ok(entries) => entries,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
                Err(e) => return Err(e.into()),
            };
            for entry in entries {
                let entry = entry?;
                let kind = entry.file_type()?;
                if !kind.is_dir() {
                    continue;
                }
                if entry.file_name().to_str() == Some(id)
                    && Adapter::has_file(&entry.path(), "session.jsonl")?
                {
                    return Ok(true);
                }
                if depth > 1 && contains(&entry.path(), id, depth - 1)? {
                    return Ok(true);
                }
            }
            Ok(false)
        }
        contains(root, id, 5)
    }
}

/// Resolve `$XDG_DATA_HOME/muse/sessions` (default `~/.local/share/muse/sessions`),
/// honouring command assignment prefixes on Unix and the launch environment on Windows.
pub(crate) fn muse_sessions_dir(
    command: &str,
    cwd: &Path,
    env: &BTreeMap<String, String>,
) -> Result<std::path::PathBuf> {
    let data_home = resolve_home_env(
        command,
        cwd,
        env,
        "XDG_DATA_HOME",
        "${XDG_DATA_HOME:-${HOME}/.local/share}",
        &[".local", "share"],
    )?;
    Ok(data_home.join("muse").join("sessions"))
}

/// Evaluate only the parsed assignment prefix, never the provider executable or its options.
/// This preserves shell expansion, quoting and prefix precedence over the session environment.
pub(crate) fn codex_home(
    command: &str,
    cwd: &Path,
    env: &BTreeMap<String, String>,
) -> Result<std::path::PathBuf> {
    resolve_home_env(
        command,
        cwd,
        env,
        "CODEX_HOME",
        "${CODEX_HOME-${HOME}/.codex}",
        &[".codex"],
    )
}

fn resolve_home_env(
    _command: &str,
    cwd: &Path,
    env: &BTreeMap<String, String>,
    variable: &str,
    _unix_expr: &str,
    default_relative: &[&str],
) -> Result<std::path::PathBuf> {
    #[cfg(unix)]
    let directory = {
        use std::os::unix::ffi::OsStringExt;
        let _ = default_relative;
        let (_, range) = crate::context::launch_program(_command)
            .context("Cannot locate provider executable")?;
        let read_home =
            crate::context::quote_argument(&format!("printf '\\0%s\\0' \"{_unix_expr}\""));
        let mut child = crate::process::background_command(
            std::env::var("SHELL").unwrap_or_else(|_| "/bin/sh".into()),
        )
        .args([
            "-ilc",
            &format!("{} /bin/sh -c {read_home}", &_command[..range.start]),
        ])
        .current_dir(cwd)
        .envs(env)
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .spawn()
        .with_context(|| format!("Cannot resolve {variable}"))?;
        let stdout = child.stdout.take();
        let (send, receive) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            use std::io::Read;
            let mut bytes = Vec::new();
            if let Some(stdout) = stdout {
                let _ = stdout.take(64 * 1024).read_to_end(&mut bytes);
            }
            let _ = send.send(bytes);
        });
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
        loop {
            if let Some(status) = child.try_wait()? {
                anyhow::ensure!(status.success(), "Cannot resolve {variable}");
                break;
            }
            if std::time::Instant::now() >= deadline {
                let _ = child.kill();
                let _ = child.wait();
                bail!("Timed out resolving {variable}");
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        let output = receive
            .recv_timeout(std::time::Duration::from_millis(100))
            .with_context(|| format!("Cannot read {variable}"))?;
        // Ignore any login-shell startup output before the NUL-delimited result.
        let directory = output
            .split(|b| *b == 0)
            .rev()
            .nth(1)
            .with_context(|| format!("Cannot read the provider's {variable}"))?;
        std::path::PathBuf::from(std::ffi::OsString::from_vec(directory.to_vec()))
    };
    #[cfg(not(unix))]
    let directory = env
        .get(variable)
        .filter(|value| !value.is_empty())
        .map(std::ffi::OsString::from)
        .or_else(|| std::env::var_os(variable).filter(|value| !value.is_empty()))
        .map(std::path::PathBuf::from)
        .or_else(|| {
            dirs::home_dir().map(|mut home| {
                for segment in default_relative {
                    home.push(segment);
                }
                home
            })
        })
        .context("No home directory")?;
    Ok(if directory.is_absolute() {
        directory
    } else {
        cwd.join(directory)
    })
}

/// Probe the same login-shell PATH before creating a resumed process incarnation.
///
/// # Errors
/// Fails if the command can't be parsed or its program isn't on the login shell's PATH.
pub fn require_executable(
    command: &str,
    cwd: &Path,
    env: &std::collections::BTreeMap<String, String>,
) -> Result<()> {
    if crate::opencode::is_launch(command) {
        return crate::opencode::check_program(command, cwd, env);
    }
    let words = crate::context::launch_words(command).context("Invalid provider command")?;
    let (index, range) =
        crate::context::launch_program(command).context("Missing provider executable")?;
    let program = &words[index];
    #[cfg(unix)]
    let mut probe = {
        let mut shell = crate::process::background_command(
            std::env::var("SHELL").unwrap_or_else(|_| "/bin/sh".into()),
        );
        // Keep assignments active for executable paths containing shell variables, too.
        let probe = format!("command -v {}", &command[range.clone()]);
        shell.args([
            "-ilc",
            &format!(
                "{} /bin/sh -c {}",
                &command[..range.start],
                crate::context::quote_argument(&probe)
            ),
        ]);
        shell
    };
    #[cfg(windows)]
    let mut probe = {
        use std::os::windows::process::CommandExt as _;
        let lookup = crate::context::windows_lookup(&command[range.clone()]);
        let mut probe = crate::process::background_command("cmd.exe");
        probe.raw_arg(format!("/V:OFF /S /C \"{lookup}\""));
        probe
    };
    let status = probe
        .current_dir(crate::model::launch_dir(cwd))
        .envs(env)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()?;
    anyhow::ensure!(
        status.success(),
        "Provider executable {program} is missing; install it or correct the recorded command before resuming"
    );
    Ok(())
}

/// The Claude option that renders the system prompt for this launch.
const FRESH_PROMPT: &str = "--system-prompt-snapshot";
/// How long a provider may take to list its options, login shell startup included.
const HELP_WAIT: std::time::Duration = std::time::Duration::from_secs(15);

/// The option, with its leading space, that makes a resumed conversation follow the briefing of
/// the launch resuming it. Claude records its first system prompt and repeats it on every resume
/// whatever the later launch passes (checked with 2.1.354), so a continued reviewer would keep
/// its read-only briefing. Every resume needs the option again. Empty for a CLI without it, which
/// refuses unknown options and predates the recording. Listing the options also shows that the
/// program is there, so callers needn't start another login shell for [`require_executable`].
///
/// # Errors
/// Fails when the program is missing or its options can't be listed.
pub(crate) fn fresh_prompt_option(
    adapter: Adapter,
    command: &str,
    cwd: &Path,
    env: &BTreeMap<String, String>,
) -> Result<String> {
    if adapter != Adapter::Claude {
        require_executable(command, cwd, env)?;
        return Ok(String::new());
    }
    let (_, range) =
        crate::context::launch_program(command).context("Missing provider executable")?;
    let probe = format!("{} --help", &command[range.clone()]);
    // Keep assignments active for executable paths containing shell variables, too.
    #[cfg(unix)]
    let probe = format!(
        "{} /bin/sh -c {}",
        &command[..range.start],
        crate::context::quote_argument(&probe)
    );
    const UNKNOWN: &str =
        "Cannot check which options this agent supports; run its --help in a terminal";
    let help = crate::opencode::run(&probe, cwd, env, HELP_WAIT).context(UNKNOWN)?;
    if !help.ok {
        require_executable(command, cwd, env)?;
        bail!(UNKNOWN);
    }
    Ok(
        if String::from_utf8_lossy(&help.stdout).contains(FRESH_PROMPT) {
            format!(" {FRESH_PROMPT} off")
        } else {
            String::new()
        },
    )
}

/// Longest model id passed to a provider.
const MODEL_LIMIT: usize = 200;
/// Longest rejection message kept.
const REJECTION_LIMIT: usize = 300;

/// Whether `model` is safe to pass as one command-line argument. Whether it exists is the
/// provider's answer. Mirrored by `validModel` in `lib/agentModels.ts`.
#[must_use]
pub fn valid_model(model: &str) -> bool {
    !model.is_empty()
        && model.chars().count() <= MODEL_LIMIT
        && !model.starts_with('-')
        // `cmd.exe` expands `%` and ends arguments at `"`, even when quoted.
        && !model
            .chars()
            .any(|c| c.is_whitespace() || c.is_control() || matches!(c, '"' | '%'))
}

/// The length in words of the model option at the start of `words`, or 0 for another option.
fn model_option_words(words: &[String], short: bool) -> usize {
    let word = words[0].as_str();
    if word == "--model" || (short && word == "-m") {
        words.len().min(2)
    } else {
        usize::from(
            word.starts_with("--model=")
                || (short && word.starts_with("-m") && !word.starts_with("--")),
        )
    }
}

/// `command` launching `model`: the provider's flag goes right after the program and replaces
/// any model the command already chose, since Codex refuses a repeated flag. The rest keeps
/// its original shell spelling, and applying the same model twice gives the same command.
/// The program must be that provider's CLI or a script named after it: after `caffeinate` or
/// `npx`, the flag would go to the wrapper.
///
/// # Errors
/// Fails for an id that can't be one argument, or a command Patchbay can't parse or that starts
/// another program: it is never launched without the chosen model.
pub fn with_model(command: &str, adapter: Adapter, model: &str) -> Result<String> {
    anyhow::ensure!(
        valid_model(model),
        "Invalid model ID {model:?}. Use an ID without spaces or quotes"
    );
    let unreadable = || {
        format!(
            "Can't use model {model:?}: this agent's command is too complex to add a model to. \
             Choose Default in Settings → Agent roles, or simplify the command"
        )
    };
    anyhow::ensure!(
        adapter != Adapter::OpenCode,
        "OpenCode runs the model its local model names. Add another local model in {} to use {model:?}",
        crate::opencode::SETTINGS
    );
    anyhow::ensure!(Adapter::default_for(command) == Some(adapter), unreadable());
    let words = crate::context::launch_words(command).with_context(unreadable)?;
    let raw = crate::context::launch_raw_words(command).with_context(unreadable)?;
    let (program, range) = crate::context::launch_program(command).with_context(unreadable)?;
    let short = matches!(adapter, Adapter::Codex | Adapter::Muse);
    let mut result = format!(
        "{} {} {}",
        &command[..range.end],
        if adapter == Adapter::Codex {
            "-m"
        } else {
            "--model"
        },
        crate::context::quote_argument(model)
    );
    let mut index = program + 1;
    while index < words.len() {
        let dropped = model_option_words(&words[index..], short);
        if dropped > 0 {
            index += dropped;
            continue;
        }
        // An option's value is never read as a flag.
        let takes_value = match adapter {
            Adapter::Codex => crate::context::codex_option_takes_value(&words[index]),
            Adapter::Muse => crate::context::muse_option_takes_value(&words[index]),
            Adapter::Claude | Adapter::Antigravity | Adapter::OpenCode => false,
        };
        for word in raw.iter().skip(index).take(1 + usize::from(takes_value)) {
            result.push(' ');
            result.push_str(word);
        }
        index += 1 + usize::from(takes_value);
    }
    Ok(result)
}

/// The model an agent command names, whether Patchbay or the user's preset put it there.
/// `None` when it names none, or names it through a shell variable.
#[must_use]
pub fn command_model(command: &str) -> Option<String> {
    let words = crate::context::launch_words(command)?;
    let (program, _) = crate::context::launch_program(command)?;
    let adapter = Adapter::default_for(command);
    let short = matches!(adapter, Some(Adapter::Codex | Adapter::Muse));
    let mut index = program + 1;
    while index < words.len() {
        let model = match model_option_words(&words[index..], short) {
            0 => {
                let takes_value = match adapter {
                    Some(Adapter::Codex) => crate::context::codex_option_takes_value(&words[index]),
                    Some(Adapter::Muse) => crate::context::muse_option_takes_value(&words[index]),
                    _ => false,
                };
                index += 1 + usize::from(takes_value);
                continue;
            }
            2 => words[index + 1].as_str(),
            _ => {
                let word = words[index].as_str();
                word.strip_prefix("--model=")
                    .or_else(|| word.strip_prefix("-m"))
                    .unwrap_or_default()
                    .trim_start_matches('=')
            }
        };
        // The server's errors name the model without the provider Patchbay defines for it.
        let model = if adapter == Some(Adapter::OpenCode) {
            crate::opencode::model_name(model)
        } else {
            model
        };
        return (valid_model(model) && !model.contains('$')).then(|| model.to_owned());
    }
    None
}

/// The provider's message when `text` says it refused the launched `model`. The text must
/// name that model, so an unrelated error never matches; `confirmed` means the provider also
/// sent its own "model not found" code, which needs no known wording.
#[must_use]
pub(crate) fn model_rejection(text: &str, model: &str, confirmed: bool) -> Option<String> {
    const PHRASES: [&str; 6] = [
        "not supported",
        "not recognized",
        "may not exist",
        "does not exist",
        "invalid model",
        "unknown model",
    ];
    // Claude reports `opus[1m]` by the model the alias stands for.
    let id = model.split('[').next().filter(|id| !id.is_empty())?;
    let lower = text.to_lowercase();
    if !text.contains(id) || !(confirmed || PHRASES.iter().any(|p| lower.contains(p))) {
        return None;
    }
    let line = text.lines().find(|line| line.contains(id))?.trim();
    // `codex exec` prints the API's JSON error after a label.
    let message = line
        .find('{')
        .and_then(|start| serde_json::from_str::<serde_json::Value>(&line[start..]).ok())
        .and_then(|json| {
            json.pointer("/error/message")
                .or_else(|| json.get("message"))?
                .as_str()
                .map(str::to_owned)
        })
        .unwrap_or_else(|| line.to_owned());
    let first = message.lines().next().unwrap_or_default();
    Some(first.chars().take(REJECTION_LIMIT).collect())
}

/// What a role's agent reports when its provider refused its model. Mirrored by
/// `rejectionMessage` in `lib/agentModels.ts`.
#[must_use]
pub(crate) fn rejection_message(
    role: &str,
    model: &str,
    adapter: Option<Adapter>,
    message: &str,
) -> String {
    let provider = adapter.map_or_else(String::new, |a| format!(" ({})", a.label()));
    let message = message.trim_end_matches('.');
    let remedy = if adapter == Some(Adapter::OpenCode) {
        format!(
            "Start its server, or correct its model or Server URL in {}",
            crate::opencode::SETTINGS
        )
    } else {
        "Choose another in Settings → Agent roles".into()
    };
    format!("{role} can't use model ‘{model}’{provider}: {message}. {remedy}.")
}

fn is_uuid(id: &str) -> bool {
    let groups: Vec<_> = id.split('-').collect();
    groups.len() == 5
        && groups
            .iter()
            .zip([8, 4, 4, 4, 12])
            .all(|(g, n)| g.len() == n && g.bytes().all(|c| c.is_ascii_hexdigit()))
}

/// Whether a user-supplied conversation id is safe to pass on a command line.
#[must_use]
pub fn valid_id(id: &str) -> bool {
    id.len() >= 8
        && id.len() <= 128
        // `OpenCode` ids are `ses_…` and `msg_…`.
        && id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn profile_resume_uses_its_isolated_history_and_preserves_model() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let conversation = "11111111-2222-3333-4444-555555555555";
        std::fs::create_dir_all(dir.join("projects")).unwrap();
        std::fs::write(
            dir.join("projects").join(format!("{conversation}.jsonl")),
            "{}",
        )
        .unwrap();
        let profile: crate::profiles::Profile = serde_json::from_value(serde_json::json!({
            "id": "fixture", "name": "Router", "executable": "claude", "configDir": dir,
            "model": "anthropic/example", "openRouter": true
        }))
        .unwrap();
        let command = crate::profiles::command(&profile).unwrap();
        let resumed = Adapter::Claude
            .resume(&command, conversation, &dir)
            .unwrap();
        assert!(resumed.contains("--resume"));
        assert!(
            crate::context::launch_words(&resumed)
                .unwrap()
                .contains(&"anthropic/example".to_owned())
        );
        assert_eq!(
            crate::profiles::from_command(&resumed)
                .unwrap()
                .unwrap()
                .config_dir,
            profile.config_dir
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn captures_only_explicit_resume_ids() {
        let id = "0199a213-81c0-7800-8aa1-bbab2a035a53";
        assert_eq!(
            Adapter::Codex.capture(&format!(
                "To continue this session, run codex resume {id}\r\n"
            )),
            Some(id.into())
        );
        assert!(
            Adapter::Codex
                .capture("To continue this session, run codex resume 12345678-abcd")
                .is_none()
        );
        assert!(
            Adapter::Claude
                .capture("most recent session: 12345678")
                .is_none()
        );
        assert!(Adapter::default_for("echo codex").is_none());
        assert!(!valid_id("id; rm -rf"));
    }
    #[test]
    fn recognises_providers_and_their_resume_hints() {
        assert_eq!(Adapter::default_for("claude"), Some(Adapter::Claude));
        assert_eq!(
            Adapter::default_for("/usr/local/bin/codex --model x"),
            Some(Adapter::Codex)
        );
        assert_eq!(Adapter::default_for("claude-dev"), None);
        assert_eq!(Adapter::default_for(""), None);

        let first = "11111111-2222-3333-4444-555555555555";
        let last = "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE";
        // The last hint wins, lowercased, and trailing punctuation isn't part of it.
        let output = format!("claude --resume {first}\n...\nclaude --resume {last}.\n");
        assert_eq!(
            Adapter::Claude.capture(&output),
            Some(last.to_ascii_lowercase())
        );
        // Each provider reads only its own hint.
        assert!(Adapter::Codex.capture(&output).is_none());
    }

    #[test]
    fn an_unusable_opencode_model_says_where_to_fix_it() {
        // As `opencode.js` words it, with the model and its server.
        let text = "qwen/coder at http://h:1234/v1 isn't answering: Unable to connect";
        let message = model_rejection(text, "qwen/coder", true).unwrap();
        assert_eq!(
            rejection_message("Builder", "qwen/coder", Some(Adapter::OpenCode), &message),
            "Builder can't use model ‘qwen/coder’ (OpenCode): qwen/coder at http://h:1234/v1 isn't \
             answering: Unable to connect. Start its server, or correct its model or Server URL in \
             Settings → Local models and presets."
        );
    }
    #[test]
    fn opencode_exit_hints_need_its_own_session_id() {
        let hint =
            "  Continue  \x1b[0m\x1b[1mopencode -s ses_d8f924059ffeCT2FBUD37Rk92z\x1b[0m\r\n";
        assert_eq!(
            Adapter::OpenCode.capture(hint).as_deref(),
            Some("ses_d8f924059ffeCT2FBUD37Rk92z")
        );
        for other in [
            "opencode -s <id>",
            "opencode -s 12345678-aaaa-1234-bbbb-123456789abc",
        ] {
            assert_eq!(Adapter::OpenCode.capture(other), None, "{other}");
        }
        assert_eq!(Adapter::Codex.capture(hint), None);
    }
    #[test]
    fn antigravity_resumes_by_conversation_with_its_database() {
        // Mirrors `adapterWireNames` in apps/desktop/src/types.test.ts.
        assert_eq!(
            serde_json::to_value([
                Adapter::Claude,
                Adapter::Codex,
                Adapter::Antigravity,
                Adapter::Muse,
            ])
            .unwrap(),
            serde_json::json!(["claude", "codex", "antigravity", "muse"])
        );
        for adapter in [
            Adapter::Claude,
            Adapter::Codex,
            Adapter::Antigravity,
            Adapter::Muse,
        ] {
            assert_eq!(Adapter::from_name(adapter.name()), Some(adapter));
        }
        let id = "cb59d959-b037-42ed-9422-d8cb874b1262";
        let hint = format!("Resume with -c (or command below):\r\nagy --conversation={id}\r\n");
        assert_eq!(Adapter::Antigravity.capture(&hint), Some(id.into()));
        assert!(Adapter::Claude.capture(&hint).is_none());
        assert_eq!(Adapter::default_for("agy"), Some(Adapter::Antigravity));

        let fixture = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        std::fs::create_dir_all(&fixture).unwrap();
        let command = "agy --mode plan";
        assert!(
            Adapter::Antigravity
                .resume_with_history(command, id, &fixture, &fixture)
                .unwrap_err()
                .is::<HistoryUnavailable>()
        );
        std::fs::write(fixture.join(format!("{id}.db")), "").unwrap();
        assert_eq!(
            Adapter::Antigravity
                .resume_with_history(command, id, &fixture, &fixture)
                .unwrap(),
            format!(
                "agy --conversation={} --mode plan",
                crate::context::quote_argument(id)
            )
        );
        for existing in [
            "agy -c",
            "agy --conversation=x",
            "agy -r x",
            "agy -i go",
            "agy -p go",
            "agy -phello",
            "agy -igo",
        ] {
            assert!(
                Adapter::Antigravity
                    .resume_with_history(existing, id, &fixture, &fixture)
                    .is_err(),
                "{existing}"
            );
        }
        // A folder with the database's name is not its history.
        let other = "22222222-2222-3333-4444-555555555555";
        std::fs::create_dir(fixture.join(format!("{other}.db"))).unwrap();
        assert!(
            Adapter::Antigravity
                .resume_with_history(command, other, &fixture, &fixture)
                .unwrap_err()
                .is::<HistoryUnavailable>()
        );
        std::fs::remove_dir_all(fixture).unwrap();
    }

    #[test]
    fn muse_resumes_by_session_directory() {
        let id = "00000000-0000-4000-8000-000000000001";
        let hint = format!("To continue this session, run:\r\nmuse resume {id}\r\n");
        assert_eq!(Adapter::Muse.capture(&hint), Some(id.into()));
        assert!(Adapter::Codex.capture(&hint).is_none());
        assert_eq!(Adapter::default_for("muse"), Some(Adapter::Muse));

        let fixture = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let sessions = fixture.join("muse/sessions");
        let session_dir = sessions.join("2026/12/02").join(id);
        std::fs::create_dir_all(&session_dir).unwrap();
        let command = "muse --model muse-spark-1.3 -c 'run.system_prompt_append=\"hi\"'";
        // Missing `session.jsonl` inside the session directory counts as unavailable history.
        assert!(
            Adapter::Muse
                .resume_with_history(command, id, &fixture, &sessions)
                .unwrap_err()
                .is::<HistoryUnavailable>()
        );
        std::fs::write(session_dir.join("session.jsonl"), "{}\n").unwrap();
        assert_eq!(
            Adapter::Muse
                .resume_with_history(command, id, &fixture, &sessions)
                .unwrap(),
            format!(
                "muse resume {} --model muse-spark-1.3 -c 'run.system_prompt_append=\"hi\"'",
                crate::context::quote_argument(id)
            )
        );
        // XDG_DATA_HOME resolves `<xdg>/muse/sessions`.
        let env = BTreeMap::from([("XDG_DATA_HOME".to_owned(), fixture.display().to_string())]);
        assert_eq!(
            Adapter::Muse
                .resume_with_env("muse --model x", id, &fixture, &env)
                .unwrap(),
            format!(
                "muse resume {} --model x",
                crate::context::quote_argument(id)
            )
        );
        for existing in [
            "muse resume old",
            "muse --resume old",
            "muse -r old",
            "muse -rold",
            "muse --continue",
            "muse --last",
            "muse exec hi",
            "muse -p hi",
            "muse -phi",
            "muse --print hi",
            "muse --session-id x",
        ] {
            assert!(
                Adapter::Muse
                    .resume_with_history(existing, id, &fixture, &sessions)
                    .is_err(),
                "{existing}"
            );
        }
        std::fs::remove_dir_all(fixture).unwrap();
    }

    #[test]
    fn codex_resumes_with_its_image_option() {
        let fixture = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let sessions = fixture.join("sessions");
        std::fs::create_dir_all(&sessions).unwrap();
        let id = "cb59d959-b037-42ed-9422-d8cb874b1262";
        std::fs::write(sessions.join(format!("rollout-{id}.jsonl")), "{}\n").unwrap();
        let resumed = Adapter::Codex
            .resume_with_history("codex -i shot.png", id, &fixture, &sessions)
            .unwrap();
        assert!(resumed.starts_with("codex resume ") && resumed.ends_with(" -i shot.png"));
        std::fs::remove_dir_all(fixture).unwrap();
    }

    #[test]
    fn ids_are_bounded_and_command_line_safe() {
        assert!(valid_id("abcdef12"));
        assert!(valid_id(&"a".repeat(128)));
        assert!(!valid_id("abc1234"));
        assert!(!valid_id(&"a".repeat(129)));
        assert!(!valid_id("abcdef12 --print"));
        assert!(is_uuid("12345678-abcd-4321-aaaa-123456789abc"));
        assert!(!is_uuid("12345678-abcd-4321-aaaa-123456789ab"));
        assert!(!is_uuid("1234567g-abcd-4321-aaaa-123456789abc"));
    }

    #[test]
    fn resume_needs_the_matching_provider_and_nearby_history() {
        let fixture = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let id = "12345678-abcd-4321-aaaa-123456789abc";
        // Deeper than the lookup goes, so it isn't found.
        let deep = fixture.join("1/2/3/4/5/6");
        std::fs::create_dir_all(&deep).unwrap();
        std::fs::write(deep.join(format!("{id}.jsonl")), "{}").unwrap();
        assert!(!Adapter::has_history(&fixture, id).unwrap());
        std::fs::write(fixture.join("1").join(format!("{id}.jsonl")), "{}").unwrap();
        assert!(Adapter::has_history(&fixture, id).unwrap());
        assert!(!Adapter::has_history(&fixture, "12345678").unwrap());

        assert!(
            Adapter::Claude
                .resume_with_history("codex", id, &fixture, &fixture)
                .is_err()
        );
        assert!(
            Adapter::Claude
                .resume_with_history("claude", "bad id", &fixture, &fixture)
                .is_err()
        );
        assert!(
            Adapter::Claude
                .resume_with_history("claude", id, &fixture, &fixture)
                .is_ok()
        );
        std::fs::remove_dir_all(fixture).unwrap();
    }

    #[test]
    fn codex_reviewer_resumes_interactively_with_its_original_options() {
        let fixture = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        std::fs::create_dir_all(&fixture).unwrap();
        let id = "12345678-abcd-4321-aaaa-123456789abc";
        std::fs::write(fixture.join(format!("{id}.jsonl")), "{}").unwrap();
        let preset = "codex --model review-model -p reviewer --full-auto";
        let followup = crate::context::codex_review_followup(preset).unwrap();
        let resumed = Adapter::Codex
            .resume_with_history(&followup, id, &fixture, &fixture)
            .unwrap();
        assert!(resumed.starts_with("codex resume "));
        assert!(resumed.contains(id));
        assert!(resumed.contains("--model review-model -p reviewer"));
        assert!(resumed.contains("--sandbox read-only --ask-for-approval never"));
        assert!(!resumed.contains(" exec "));
        assert!(!resumed.contains(" -o "));
        assert!(!resumed.contains("--full-auto"));
        std::fs::remove_dir_all(fixture).unwrap();
    }

    #[test]
    fn resume_preserves_prefixes_wrappers_and_quoted_options() {
        let fixture = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        std::fs::create_dir_all(&fixture).unwrap();
        let id = "12345678-abcd-4321-aaaa-123456789abc";
        std::fs::write(fixture.join(format!("{id}.jsonl")), "{}").unwrap();
        for (provider, program, options, flag) in [
            (Adapter::Claude, "FOO=1 claude", " --model opus", "--resume"),
            (
                Adapter::Claude,
                "env FOO='one two' claude",
                " --model \"$MODEL\"",
                "--resume",
            ),
            (
                Adapter::Claude,
                "~/bin/claude.sh",
                " --model opus",
                "--resume",
            ),
            (Adapter::Codex, "codex.ps1", " -p fast", "resume"),
            (
                Adapter::Codex,
                " env A=1 B=two '/my tools/codex'",
                " -c 'key=value'",
                "resume",
            ),
        ] {
            let command = format!("{program}{options}");
            assert_eq!(Adapter::default_for(&command), Some(provider));
            assert_eq!(
                provider
                    .resume_with_history(&command, id, &fixture, &fixture)
                    .unwrap(),
                format!(
                    "{program} {flag} {}{options}",
                    crate::context::quote_argument(id)
                )
            );
            assert!(
                provider
                    .resume_with_history(&format!("{program} --resume old"), id, &fixture, &fixture)
                    .is_err()
            );
        }
        std::fs::remove_dir_all(fixture).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn executable_probe_checks_the_program_after_assignments_and_env() {
        for command in ["FOO=1 sh", "env FOO='one two' sh", "env FOO=1 /bin/sh"] {
            require_executable(command, Path::new("/tmp"), &Default::default()).unwrap();
        }
        for command in [
            "FOO=1 patchbay-missing-provider",
            "env FOO=1 patchbay-missing-provider",
        ] {
            assert!(require_executable(command, Path::new("/tmp"), &Default::default()).is_err());
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_background_child_holding_the_output_neither_delays_nor_hides_the_prompt_option() {
        let fixture = crate::opencode::tests::Fixture::new();
        let option = |body: &str| {
            let program = fixture.program(body);
            fresh_prompt_option(Adapter::Claude, &program, &fixture.0, &Default::default())
        };
        let started = std::time::Instant::now();
        let listed = option("sleep 60 &\necho '  --system-prompt-snapshot <on|off>'").unwrap();
        assert_eq!(listed, " --system-prompt-snapshot off");
        assert!(started.elapsed() < std::time::Duration::from_secs(30));
        assert_eq!(option("echo '  --resume'").unwrap(), "");
        assert!(option("exit 1").is_err());
    }

    #[test]
    fn resume_preserves_context_and_requires_exact_history() {
        let fixture = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let history = fixture.join("sessions/2026/10/04");
        std::fs::create_dir_all(&history).unwrap();
        let id = "12345678-abcd-4321-aaaa-123456789abc";
        std::fs::write(history.join(format!("rollout-2026-{id}.jsonl")), "{}").unwrap();
        std::fs::write(history.join("newest-unrelated.jsonl"), "{}").unwrap();
        let command = "codex --model gpt-test -c 'developer_instructions=\"Patchbay context\"'";
        let resumed = Adapter::Codex
            .resume_with_history(command, id, &fixture, &fixture.join("sessions"))
            .unwrap();
        let words = crate::context::launch_words(&resumed).unwrap();
        assert_eq!(&words[..3], &["codex", "resume", id]);
        assert_eq!(
            &words[3..],
            &crate::context::launch_words(command).unwrap()[1..]
        );
        assert!(
            Adapter::Codex
                .resume_with_history(command, "87654321-missing", &fixture, &history)
                .is_err()
        );
        assert!(
            Adapter::Codex
                .resume_with_history("codex --last", id, &fixture, &history)
                .is_err()
        );
        assert!(
            Adapter::Codex
                .resume_with_history("echo hi && codex", id, &fixture, &history)
                .is_err()
        );
        assert!(
            Adapter::Codex
                .resume_with_history(command, id, &fixture.join("missing"), &history)
                .is_err()
        );
        std::fs::write(history.join(format!("{id}.jsonl")), "{}").unwrap();
        let command = "claude --model sonnet --append-system-prompt 'Patchbay context'";
        let resumed = Adapter::Claude
            .resume_with_history(command, id, &fixture, &history)
            .unwrap();
        let words = crate::context::launch_words(&resumed).unwrap();
        assert_eq!(&words[..3], &["claude", "--resume", id]);
        assert_eq!(
            &words[3..],
            &crate::context::launch_words(command).unwrap()[1..]
        );
        assert!(
            Adapter::Claude
                .resume_with_history("claude --continue", id, &fixture, &history)
                .is_err()
        );
        assert!(
            Adapter::Claude
                .resume_with_history("claude --resume=87654321", id, &fixture, &history)
                .is_err()
        );
        let command = "codex --model \"$MODEL\" -p fixture";
        let resumed = Adapter::Codex
            .resume_with_history(command, id, &fixture, &history)
            .unwrap();
        assert!(resumed.ends_with(" --model \"$MODEL\" -p fixture"));
        std::fs::remove_dir_all(fixture).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn a_chosen_model_replaces_the_commands_own_and_keeps_its_spelling() {
        for (adapter, command, model, expected) in [
            (
                Adapter::Claude,
                "claude",
                "opus[1m]",
                "claude --model 'opus[1m]'",
            ),
            (
                Adapter::Claude,
                "claude --model sonnet --add-dir \"$HOME/a b\"",
                "opus",
                "claude --model 'opus' --add-dir \"$HOME/a b\"",
            ),
            (
                Adapter::Codex,
                "env FOO=1 codex -c model_reasoning_effort=high -m old -p work",
                "gpt-6-luna",
                "env FOO=1 codex -m 'gpt-6-luna' -c model_reasoning_effort=high -p work",
            ),
            (
                Adapter::Codex,
                "codex -mold --model=older",
                "new",
                "codex -m 'new'",
            ),
            // An option's value is never read as a model flag.
            (
                Adapter::Codex,
                "codex -i -m.png",
                "new",
                "codex -m 'new' -i -m.png",
            ),
            (
                Adapter::Antigravity,
                "agy --mode plan --model gemini-old",
                "gemini-4-neon-high",
                "agy --model 'gemini-4-neon-high' --mode plan",
            ),
            (
                Adapter::Muse,
                "muse -m old",
                "spark",
                "muse --model 'spark'",
            ),
        ] {
            let applied = with_model(command, adapter, model).unwrap();
            assert_eq!(applied, expected);
            assert_eq!(with_model(&applied, adapter, model).unwrap(), applied);
        }
    }

    #[test]
    fn a_script_named_after_the_cli_takes_the_model() {
        assert_eq!(
            with_model("env A=1 ~/bin/claude.sh --fast", Adapter::Claude, "opus").unwrap(),
            "env A=1 ~/bin/claude.sh --model 'opus' --fast"
        );
    }

    #[test]
    fn a_profile_launches_the_chosen_model_in_its_own_environment() {
        let profile: crate::profiles::Profile = serde_json::from_value(serde_json::json!({
            "id": "fixture", "name": "Work", "executable": "claude", "configDir": "/tmp/a b",
            "model": "sonnet", "openRouter": false
        }))
        .unwrap();
        let command = crate::profiles::command(&profile).unwrap();
        assert_eq!(command_model(&command).as_deref(), Some("sonnet"));
        let applied = with_model(&command, Adapter::Claude, "opus").unwrap();
        assert_eq!(command_model(&applied).as_deref(), Some("opus"));
        assert_eq!(applied.matches("--model").count(), 1);
        assert_eq!(
            crate::profiles::from_command(&applied).unwrap().unwrap().id,
            profile.id
        );
    }

    #[test]
    fn a_model_that_cannot_be_applied_is_an_error_never_a_default_launch() {
        let long = "x".repeat(201);
        for model in ["", "a b", "a\nb", "-c", "a\"b", "%PATH%", long.as_str()] {
            assert!(!valid_model(model), "{model:?}");
            assert!(with_model("claude", Adapter::Claude, model).is_err());
        }
        assert!(valid_model("provider/model:free"));
        for command in [
            "claude | tee log",
            "claude -- prompt",
            "",
            "caffeinate -i claude",
            "npx @anthropic-ai/claude-code",
            "codex",
        ] {
            let error = with_model(command, Adapter::Claude, "opus").unwrap_err();
            assert!(error.to_string().contains("opus"), "{error}");
        }
    }

    #[test]
    fn a_commands_own_model_is_read_back() {
        for (command, expected) in [
            ("claude", None),
            ("claude --model opus", Some("opus")),
            ("codex -c a=b -m gpt", Some("gpt")),
            ("codex -mgpt", Some("gpt")),
            ("codex resume 12345678 --model=gpt", Some("gpt")),
            ("my-agent --model custom", Some("custom")),
            ("muse -m gpt", Some("gpt")),
            ("python -m aider", None),
            ("claude --model $MODEL", None),
            ("claude --model opus && true", None),
        ] {
            assert_eq!(command_model(command).as_deref(), expected, "{command}");
        }
    }

    #[test]
    fn only_a_providers_refusal_naming_the_model_is_a_rejection() {
        // Captured from Claude Code 2.1.346, codex-cli 0.174.0 and Antigravity 1.5.22.
        let claude = "There's an issue with the selected model (x-1). It may not exist or you may not have access to it. Run /model to pick a different model.";
        let codex = "The 'x-1' model is not supported when using Codex with a ChatGPT account.";
        let antigravity = "error: invalid model selection (--model \"x-1\" --effort \"\"): model x-1 is not recognized as a known model or custom model in settings";
        for text in [claude, codex, antigravity] {
            assert_eq!(model_rejection(text, "x-1", false).as_deref(), Some(text));
            assert!(model_rejection(text, "x-2", false).is_none());
        }
        let exec = format!("ERROR: {{\"type\":\"error\",\"error\":{{\"message\":\"{codex}\"}}}}");
        assert_eq!(model_rejection(&exec, "x-1", false).as_deref(), Some(codex));
        let warning = "Model metadata for `x-1` not found. Defaulting to fallback metadata";
        assert!(model_rejection(warning, "x-1", false).is_none());
        // The provider's own code needs no known wording, but still the launched model.
        assert!(model_rejection("No access to claude-opus-5[1m]", "opus[1m]", true).is_some());
        assert!(model_rejection("No access to other", "x-1", true).is_none());
    }
}
