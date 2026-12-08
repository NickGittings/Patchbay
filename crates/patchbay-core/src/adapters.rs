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
        }
    }
    /// Every provider, in wire order.
    pub const ALL: [Self; 4] = [Self::Claude, Self::Codex, Self::Antigravity, Self::Muse];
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
    /// Callers pass only the tail of a finished run's output, and only UUIDs (the
    /// form both providers use) count, so ids quoted in files or docs earlier in
    /// the run aren't mistaken for the session's own.
    #[must_use]
    pub fn capture(self, text: &str) -> Option<String> {
        let prefix = match self {
            Self::Claude => "claude --resume ",
            Self::Codex => "codex resume ",
            Self::Antigravity => "agy --conversation=",
            Self::Muse => "muse resume ",
        };
        let (_, suffix) = text.rsplit_once(prefix)?;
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
        let found = match self {
            // Antigravity keeps one database per conversation, named by its id.
            Self::Antigravity => Self::has_file(history, &format!("{id}.db"))?,
            Self::Claude | Self::Codex => Self::has_history(history, id)?,
            Self::Muse => Self::has_muse_history(history, id)?,
        };
        if !found {
            return Err(HistoryUnavailable(format!("Provider history for {id} is missing")).into());
        }
        let (program, options) = command.split_at(program_range.end);
        let mut result = program.to_string();
        result.push_str(match self {
            Self::Claude => " --resume ",
            Self::Codex => " resume ",
            Self::Antigravity => " --conversation=",
            Self::Muse => " resume ",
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
        let mut child =
            std::process::Command::new(std::env::var("SHELL").unwrap_or_else(|_| "/bin/sh".into()))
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
    let words = crate::context::launch_words(command).context("Invalid provider command")?;
    let (index, _range) =
        crate::context::launch_program(command).context("Missing provider executable")?;
    let program = &words[index];
    #[cfg(unix)]
    let mut probe = {
        let mut shell =
            std::process::Command::new(std::env::var("SHELL").unwrap_or_else(|_| "/bin/sh".into()));
        // Keep assignments active for executable paths containing shell variables, too.
        let probe = format!("command -v {}", &command[_range.clone()]);
        shell.args([
            "-ilc",
            &format!(
                "{} /bin/sh -c {}",
                &command[.._range.start],
                crate::context::quote_argument(&probe)
            ),
        ]);
        shell
    };
    #[cfg(windows)]
    let mut probe = {
        let mut probe = crate::process::background_command("where.exe");
        probe.arg(program);
        probe
    };
    let status = probe
        .current_dir(cwd)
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
    id.len() >= 8 && id.len() <= 128 && id.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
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
}
