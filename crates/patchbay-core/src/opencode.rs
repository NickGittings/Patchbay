//! `OpenCode` launches. Patchbay runs it only for local models: the generated command names the
//! server, model and context length, and the rest is inline configuration set at spawn, so the
//! user's own `OpenCode` files are never changed.
use crate::pty::SessionSpec;
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, Instant};

/// The model server's URL. This leading assignment is what marks a command as `OpenCode`.
/// Mirrored by `OPENCODE_URL_ENV` in `lib/localModels.ts`.
pub const URL_ENV: &str = "PATCHBAY_OPENCODE_URL";
pub const CONTEXT_ENV: &str = "PATCHBAY_OPENCODE_CONTEXT";
/// Inline configuration, merged over the user's own files.
const CONFIG_ENV: &str = "OPENCODE_CONFIG_CONTENT";
/// Read by the status plugin: the conversation a launch resumes, and the program it reports to.
pub const SESSION_ENV: &str = "PATCHBAY_OPENCODE_SESSION";
pub const REPORTER_ENV: &str = "PATCHBAY_OPENCODE_REPORTER";

const PLUGIN: &str = include_str!("agent_hooks/opencode.js");
const PLUGIN_FILE: &str = "patchbay-opencode-v1.js";
/// Leads the provider id Patchbay defines for a local model.
pub(crate) const PROVIDER_PREFIX: &str = "pb-";
/// `OpenCode` needs an output limit beside a context length.
const OUTPUT_LIMIT: u64 = 8192;

const SERVER_WAIT: Duration = Duration::from_secs(3);
const PROGRAM_WAIT: Duration = Duration::from_secs(10);
const QUERY_WAIT: Duration = Duration::from_secs(15);
/// Where every fixable launch setting is.
pub(crate) const SETTINGS: &str = "Settings → Local models and presets";

/// `OpenCode`'s model argument for a local model.
pub(crate) fn model_argument(id: &str, model: &str) -> String {
    format!("{PROVIDER_PREFIX}{id}/{model}")
}

/// The server's own name for a model argument.
pub(crate) fn model_name(argument: &str) -> &str {
    argument
        .strip_prefix(PROVIDER_PREFIX)
        .and_then(|rest| rest.split_once('/'))
        .map_or(argument, |(_, model)| model)
}

/// What a generated command launches.
#[derive(Debug, PartialEq, Eq)]
struct Launch {
    id: String,
    url: String,
    context: Option<u64>,
    model: String,
    session: Option<String>,
}

impl Launch {
    fn parse(command: &str) -> Option<Self> {
        let words = crate::context::launch_words(command)?;
        let (program, _) = crate::context::launch_program(command)?;
        Self::from_words(&words, program)
    }

    fn from_words(words: &[String], program: usize) -> Option<Self> {
        let variable = |name: &str| {
            words[..program]
                .iter()
                .find_map(|word| word.strip_prefix(name)?.strip_prefix('='))
        };
        let option = |name: &str| {
            let at = words[program + 1..].iter().position(|word| word == name)?;
            words.get(program + 2 + at).cloned()
        };
        Some(Self {
            url: variable(URL_ENV)?.to_owned(),
            id: crate::local_models::marker_in(&words[..program])?,
            context: variable(CONTEXT_ENV).and_then(|n| n.parse().ok()),
            model: model_name(&option("--model")?).to_owned(),
            session: option("--session"),
        })
    }
}

/// Whether Patchbay generated `command` for an `OpenCode` local model. A hand-written `opencode`
/// command is none: it has neither this configuration nor the status plugin.
#[must_use]
pub fn is_launch(command: &str) -> bool {
    Launch::parse(command).is_some()
}

pub(crate) fn is_launch_words(words: &[String], program: usize) -> bool {
    Launch::from_words(words, program).is_some()
}

/// Whether `command` resumes a conversation, where `OpenCode` ignores `--prompt`.
pub(crate) fn resumes(command: &str) -> bool {
    Launch::parse(command).is_some_and(|launch| launch.session.is_some())
}

/// `command` without its local model's settings, its program included. Two commands that then
/// match run the same local model, and `OpenCode` resumes a conversation whatever its current
/// settings are: every installation shares one history.
pub(crate) fn without_settings(command: &str) -> Option<String> {
    let launch = Launch::parse(command)?;
    let words = crate::context::launch_words(command)?;
    let (program, _) = crate::context::launch_program(command)?;
    let model = model_argument(&launch.id, &launch.model);
    let kept: Vec<_> = words
        .into_iter()
        .enumerate()
        .filter(|(index, word)| {
            *index != program
                && *word != model
                && !word
                    .split_once('=')
                    .is_some_and(|(name, _)| name == URL_ENV || name == CONTEXT_ENV)
        })
        .map(|(_, word)| word)
        .collect();
    serde_json::to_string(&kept).ok()
}

/// A recorded launch with its local model's current settings, keeping its other arguments. Any
/// other command is unchanged, as is one whose local model is gone or left `OpenCode`.
#[must_use]
pub fn current_launch(command: &str) -> String {
    let refreshed = || {
        if !is_launch(command) {
            return None;
        }
        let current = crate::local_models::current_command(command);
        if !is_launch(&current) {
            return None;
        }
        let words = crate::context::launch_words(command)?;
        let raw = crate::context::launch_raw_words(command)?;
        let (program, _) = crate::context::launch_program(command)?;
        let model = program + 1 + words[program + 1..].iter().position(|w| w == "--model")?;
        let mut parts = vec![current];
        parts.extend_from_slice(&raw[program + 1..model]);
        parts.extend_from_slice(raw.get(model + 2..)?);
        Some(parts.join(" "))
    };
    refreshed().unwrap_or_else(|| command.to_owned())
}

/// The inline configuration of one launch.
fn config(launch: &Launch, spec: &SessionSpec, plugin: &Path, token: Option<&str>) -> Value {
    let provider = format!("{PROVIDER_PREFIX}{}", launch.id);
    let mut options = json!({ "baseURL": launch.url });
    if let Some(token) = token {
        options["apiKey"] = token.into();
    }
    let mut model = json!({ "name": launch.model });
    if let Some(context) = launch.context {
        model["limit"] = json!({ "context": context, "output": OUTPUT_LIMIT.min(context / 4) });
    }
    let name = model_argument(&launch.id, &launch.model);
    let mut config = json!({
        "provider": { &provider: {
            "npm": "@ai-sdk/openai-compatible",
            "name": "Local model",
            "options": options,
            "models": { &launch.model: model },
        }},
        // Nothing else may serve a turn, its title or its summaries.
        "enabled_providers": [provider],
        "model": name,
        "small_model": name,
        "autoupdate": false,
        "share": "disabled",
        "plugin": [file_url(plugin)],
    });
    if let Some(briefing) = spec.env.get(crate::context::CONTEXT_ENV) {
        config["instructions"] = json!([briefing]);
    }
    let mut folders = serde_json::Map::new();
    for dir in &spec.dirs {
        // OpenCode asks about the resolved path, which may differ through a symlink.
        for dir in [Some(dir.clone()), dir.canonicalize().ok()]
            .into_iter()
            .flatten()
        {
            let dir = crate::model::launch_dir(&dir);
            folders.insert(format!("{}/**", dir.display()), "allow".into());
        }
    }
    let mut permissions = serde_json::Map::new();
    if !folders.is_empty() {
        permissions.insert("external_directory".into(), Value::Object(folders));
    }
    if spec
        .env
        .get(crate::agent_hooks::READ_ONLY_LEAD_ENV)
        .map(String::as_str)
        == Some("1")
    {
        permissions.insert("edit".into(), "deny".into());
        permissions.insert("write".into(), "deny".into());
        permissions.insert("patch".into(), "deny".into());
    }
    if !permissions.is_empty() {
        config["permission"] = Value::Object(permissions);
    }
    config
}

fn file_url(path: &Path) -> String {
    url::Url::from_file_path(path).map_or_else(|()| path.display().to_string(), Into::into)
}

/// The environment an `OpenCode` launch needs beside its command; empty for other commands.
///
/// # Errors
/// Fails if the model's token variable isn't set.
pub(crate) fn launch_env(
    spec: &SessionSpec,
    reporting: &Reporting,
) -> Result<BTreeMap<String, String>> {
    let Some(launch) = Launch::parse(&spec.command) else {
        return Ok(BTreeMap::new());
    };
    let token = crate::local_models::token(&launch.id)?;
    let config = config(&launch, spec, &reporting.plugin, token.as_deref());
    let mut env = BTreeMap::from([
        (CONFIG_ENV.into(), config.to_string()),
        // Set by the command itself except on Windows, where its assignments are dropped.
        (URL_ENV.into(), launch.url),
        (
            REPORTER_ENV.into(),
            reporting.reporter.display().to_string(),
        ),
        (SESSION_ENV.into(), String::new()),
    ]);
    if let Some(session) = launch.session {
        env.insert(SESSION_ENV.into(), session);
    }
    Ok(env)
}

/// The status plugin and the program it reports through.
#[derive(Debug, Clone)]
pub(crate) struct Reporting {
    pub(crate) plugin: PathBuf,
    pub(crate) reporter: PathBuf,
}

impl Reporting {
    /// Put this build's plugin and a copy of its own executable in Patchbay's state folder,
    /// where an app update can't remove them from a running session.
    pub(crate) fn deploy() -> Result<Self> {
        // Unit tests never touch the developer's own state folder.
        #[cfg(test)]
        if std::env::var_os("PATCHBAY_STATE_DIR").is_none() {
            let dir =
                std::env::temp_dir().join(format!("patchbay-opencode-test-{}", std::process::id()));
            return Ok(Self {
                plugin: deploy_plugin(&dir)?,
                reporter: "/usr/bin/true".into(),
            });
        }
        let dir = crate::workspace::home()?.join("reporters");
        let reporter = dir.join(if cfg!(windows) {
            "patchbay-opencode-v1.exe"
        } else {
            "patchbay-opencode-v1"
        });
        // Also keeps two launches from writing them at once.
        let _lock = crate::agent_hooks::setup_lock()?;
        let helper = std::env::current_exe()?;
        if !same_file(&helper, &reporter)? {
            let replaced = crate::agent_hooks::deploy_helper(&helper, &reporter);
            // Windows can't replace a running reporter; the one there still works.
            if !reporter.is_file() {
                replaced?;
            }
        }
        Ok(Self {
            plugin: deploy_plugin(&dir)?,
            reporter,
        })
    }
}

/// Write the status plugin into `dir` if it's missing or from another build.
pub(crate) fn deploy_plugin(dir: &Path) -> Result<PathBuf> {
    let plugin = dir.join(PLUGIN_FILE);
    if std::fs::read_to_string(&plugin).ok().as_deref() != Some(PLUGIN) {
        crate::agent_hooks::atomic_replace(&plugin, PLUGIN.as_bytes(), false)?;
    }
    Ok(plugin)
}

fn same_file(a: &Path, b: &Path) -> Result<bool> {
    let length = std::fs::metadata(a)?.len();
    Ok(std::fs::metadata(b).is_ok_and(|meta| meta.len() == length)
        && std::fs::read(a)? == std::fs::read(b)?)
}

pub(crate) struct Output {
    pub(crate) ok: bool,
    pub(crate) stdout: Vec<u8>,
    stderr: Vec<u8>,
}

/// Run `command` as a terminal would, through the login shell, for at most `limit`.
pub(crate) fn run(
    command: &str,
    cwd: &Path,
    env: &BTreeMap<String, String>,
    limit: Duration,
) -> Result<Output> {
    #[cfg(unix)]
    let mut process = {
        let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/sh".into());
        let mut process = crate::process::background_command(shell);
        process.args(["-ilc", command]);
        process
    };
    #[cfg(windows)]
    let mut process = {
        use std::os::windows::process::CommandExt as _;
        let mut process = crate::process::background_command("cmd.exe");
        process.raw_arg(format!("/V:OFF /S /C \"{command}\""));
        process
    };
    let mut child = process
        .current_dir(crate::model::launch_dir(cwd))
        .envs(env)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    use std::io::Read;
    fn read(pipe: Option<impl Read + Send + 'static>) -> std::sync::mpsc::Receiver<Vec<u8>> {
        let (send, receive) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let Some(pipe) = pipe else { return };
            let mut pipe = pipe.take(256 * 1024);
            let mut bytes = [0; 8 * 1024];
            while let Ok(count @ 1..) = pipe.read(&mut bytes) {
                if send.send(bytes[..count].to_vec()).is_err() {
                    break;
                }
            }
        });
        receive
    }
    let (stdout, stderr) = (read(child.stdout.take()), read(child.stderr.take()));
    let deadline = Instant::now() + limit;
    let status = loop {
        if let Some(status) = child.try_wait()? {
            break status;
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            bail!("No answer after {} seconds", limit.as_secs());
        }
        std::thread::sleep(Duration::from_millis(10));
    };
    // Something the shell started may keep its pipes open; what was printed still counts.
    let until = Instant::now() + Duration::from_secs(1);
    let rest = |pipe: std::sync::mpsc::Receiver<Vec<u8>>| {
        let mut bytes = Vec::new();
        while let Ok(chunk) = pipe.recv_timeout(until.saturating_duration_since(Instant::now())) {
            bytes.extend(chunk);
        }
        bytes
    };
    Ok(Output {
        ok: status.success(),
        stdout: rest(stdout),
        stderr: rest(stderr),
    })
}

/// Check that an `OpenCode` launch can work before anything is stopped for it: the program is
/// installed, the login shell keeps Patchbay's configuration and the server accepts
/// connections. Other commands always pass.
///
/// # Errors
/// Says what to fix.
pub fn check_launch(command: &str, cwd: &Path, env: &BTreeMap<String, String>) -> Result<()> {
    let Some(launch) = Launch::parse(command) else {
        return Ok(());
    };
    check_program(command, cwd, env)?;
    let name = crate::config::peek()
        .ok()
        .and_then(|config| {
            config
                .local_models
                .into_iter()
                .find(|model| model.id == launch.id)
        })
        .map_or(launch.id, |model| model.name);
    ensure!(
        reachable(&launch.url, SERVER_WAIT),
        "Can't reach {name}'s server at {}. Start the server, or correct Server URL in {SETTINGS}.",
        launch.url
    );
    Ok(())
}

/// Find the program on the login shell's PATH, as the launch will.
pub(crate) fn check_program(
    command: &str,
    cwd: &Path,
    env: &BTreeMap<String, String>,
) -> Result<()> {
    let words = crate::context::launch_words(command).context("Invalid OpenCode command")?;
    let (index, range) =
        crate::context::launch_program(command).context("Missing OpenCode executable")?;
    let program = &command[range.clone()];
    let mut env = env.clone();
    env.insert(CONFIG_ENV.into(), "patchbay".into());
    #[cfg(unix)]
    let probe = format!(
        "{} /bin/sh -c {}",
        &command[..range.start],
        crate::context::quote_argument(&format!(
            "printf '\\0%s\\0' \"${CONFIG_ENV}\"; command -v {program}"
        ))
    );
    #[cfg(windows)]
    let probe = crate::context::windows_lookup(program);
    let output = run(&probe, cwd, &env, PROGRAM_WAIT)
        .context("Can't look for OpenCode in your login shell")?;
    ensure!(
        output.ok,
        "OpenCode isn't installed, or `{}` isn't on your login shell's PATH. Install it from \
         https://opencode.ai/docs/, or set Executable in {SETTINGS}.",
        words[index]
    );
    #[cfg(unix)]
    ensure!(
        output.stdout.split(|b| *b == 0).rev().nth(1) == Some(b"patchbay"),
        "Your login shell sets {CONFIG_ENV}, which replaces this local model's settings. Remove \
         it from your shell's startup files."
    );
    Ok(())
}

/// Whether something accepts connections at `url` within `limit`, name lookup included.
fn reachable(url: &str, limit: Duration) -> bool {
    let Some((host, port)) = url::Url::parse(url).ok().and_then(|url| {
        let host = url.host()?.to_owned();
        Some((host, url.port_or_known_default()?))
    }) else {
        return false;
    };
    let (send, receive) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        use std::net::ToSocketAddrs as _;
        let addresses: Vec<std::net::SocketAddr> = match host {
            url::Host::Domain(name) => (name.as_str(), port)
                .to_socket_addrs()
                .map(Iterator::collect)
                .unwrap_or_default(),
            url::Host::Ipv4(ip) => vec![(ip, port).into()],
            url::Host::Ipv6(ip) => vec![(ip, port).into()],
        };
        // All at once, so one silent address can't use up the others' time.
        for address in addresses {
            let send = send.clone();
            std::thread::spawn(move || {
                if std::net::TcpStream::connect_timeout(&address, limit).is_ok() {
                    let _ = send.send(());
                }
            });
        }
    });
    // Every sender is dropped once the last address has failed.
    receive.recv_timeout(limit).is_ok()
}

/// Whether `OpenCode` still has conversation `id`, asked in the launch's own environment.
///
/// # Errors
/// Fails when `OpenCode` can't answer, which never means the conversation is gone.
pub(crate) fn has_session(
    command: &str,
    id: &str,
    cwd: &Path,
    env: &BTreeMap<String, String>,
) -> Result<bool> {
    ensure!(
        crate::adapters::valid_id(id),
        "Invalid OpenCode conversation ID"
    );
    check_program(command, cwd, env)?;
    let (_, range) =
        crate::context::launch_program(command).context("Missing OpenCode executable")?;
    #[cfg(unix)]
    let start = 0;
    #[cfg(windows)]
    let start = range.start;
    let query = format!("select id from session where id = '{id}'");
    let output = run(
        &format!(
            "{} db {} --format json",
            &command[start..range.end],
            crate::context::quote_argument(&query)
        ),
        cwd,
        env,
        QUERY_WAIT,
    )
    .context("OpenCode couldn't look up this conversation")?;
    ensure!(
        output.ok,
        "OpenCode couldn't look up this conversation: {}",
        crate::pty::last_line(&output.stderr).unwrap_or_else(|| "it gave no reason".into())
    );
    found(&output.stdout).context("OpenCode gave an unreadable answer about this conversation")
}

/// Whether the query's JSON list holds a row. Shell startup output may come before it.
fn found(stdout: &[u8]) -> Option<bool> {
    let text = String::from_utf8_lossy(stdout);
    let start = text
        .rfind("\n[")
        .map(|at| at + 1)
        .or_else(|| text.starts_with('[').then_some(0))?;
    let rows = serde_json::Deserializer::from_str(&text[start..])
        .into_iter::<Vec<Value>>()
        .next()?
        .ok()?;
    Some(!rows.is_empty())
}

#[cfg(all(test, unix))]
pub(crate) mod tests {
    use super::*;
    use crate::local_models::LocalModel;

    pub(crate) struct Fixture(pub(crate) PathBuf);
    impl Fixture {
        pub(crate) fn new() -> Self {
            let dir =
                std::env::temp_dir().join(format!("patchbay-opencode-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&dir).unwrap();
            Self(dir.canonicalize().unwrap())
        }
        /// A fake `opencode`, at a path that doesn't name it.
        pub(crate) fn program(&self, body: &str) -> String {
            use std::os::unix::fs::PermissionsExt;
            let path = self.0.join("local-agent");
            std::fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700)).unwrap();
            path.display().to_string()
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    pub(crate) fn model(url: &str, executable: &str) -> LocalModel {
        serde_json::from_value(json!({
            "id": "lan", "name": "Qwen (LAN)", "adapter": "opencode",
            "baseUrl": url, "model": "qwen/qwen3-coder", "executable": executable
        }))
        .unwrap()
    }

    fn spec(command: &str) -> SessionSpec {
        serde_json::from_value(json!({
            "id": "s", "command": command, "cwd": "/", "env": {}, "ready_when": "",
            "service": false, "notice": null, "dirs": []
        }))
        .unwrap()
    }

    fn reporting() -> Reporting {
        Reporting {
            plugin: "/state/my plugin.js".into(),
            reporter: "/state/reporter".into(),
        }
    }

    fn configured(spec: &SessionSpec) -> Value {
        let env = launch_env(spec, &reporting()).unwrap();
        serde_json::from_str(&env[CONFIG_ENV]).unwrap()
    }

    #[test]
    fn only_a_generated_command_is_an_opencode_launch() {
        for command in [
            "opencode",
            "opencode --model pb-lan/m",
            "PATCHBAY_LOCAL_MODEL=lan opencode --model m",
            "codex -c PATCHBAY_OPENCODE_URL=http://h --model m",
        ] {
            assert!(!is_launch(command), "{command}");
            assert_ne!(
                crate::context::command_provider(command),
                Some(crate::adapters::Adapter::OpenCode)
            );
        }
        for executable in ["", "/opt/my agent/run"] {
            let command = model("http://h:1234/v1", executable).command();
            assert_eq!(
                crate::context::command_provider(&command),
                Some(crate::adapters::Adapter::OpenCode),
                "{command}"
            );
        }
    }

    #[test]
    fn configuration_allows_only_the_local_model() {
        let spec = spec(&model("http://h:1234/v1", "").command());
        assert_eq!(
            configured(&spec),
            json!({
                "provider": { "pb-lan": {
                    "npm": "@ai-sdk/openai-compatible",
                    "name": "Local model",
                    "options": { "baseURL": "http://h:1234/v1" },
                    "models": { "qwen/qwen3-coder": { "name": "qwen/qwen3-coder" } },
                }},
                "enabled_providers": ["pb-lan"],
                "model": "pb-lan/qwen/qwen3-coder",
                "small_model": "pb-lan/qwen/qwen3-coder",
                "autoupdate": false,
                "share": "disabled",
                "plugin": ["file:///state/my%20plugin.js"],
            })
        );
        let env = launch_env(&spec, &reporting()).unwrap();
        assert_eq!(env[URL_ENV], "http://h:1234/v1");
        assert_eq!(env[REPORTER_ENV], "/state/reporter");
        assert_eq!(env[SESSION_ENV], "");
        let other = super::tests::spec("claude");
        assert!(launch_env(&other, &reporting()).unwrap().is_empty());
    }

    #[test]
    fn configuration_carries_the_context_briefing_and_folders() {
        let fixture = Fixture::new();
        let real = fixture.0.join("real");
        std::fs::create_dir(&real).unwrap();
        let link = fixture.0.join("link");
        std::os::unix::fs::symlink(&real, &link).unwrap();
        let mut model = model("http://h:1234/v1", "");
        model.context_window = Some(64_000);
        let mut spec = spec(&model.command());
        spec.dirs = vec![link.clone()];
        spec.env
            .insert(crate::context::CONTEXT_ENV.into(), "/tmp/brief.md".into());
        let config = configured(&spec);
        let limit = |config: &Value| {
            config["provider"]["pb-lan"]["models"]["qwen/qwen3-coder"]["limit"].clone()
        };
        assert_eq!(limit(&config), json!({ "context": 64_000, "output": 8192 }));
        assert_eq!(config["instructions"], json!(["/tmp/brief.md"]));
        // OpenCode asks about the folder a link leads to.
        assert_eq!(
            config["permission"],
            json!({ "external_directory": {
                format!("{}/**", link.display()): "allow",
                format!("{}/**", real.display()): "allow",
            }})
        );
        model.context_window = Some(8_000);
        spec.command = model.command();
        assert_eq!(
            limit(&configured(&spec)),
            json!({ "context": 8_000, "output": 2_000 })
        );
    }

    #[test]
    fn read_only_lead_denies_opencode_edits_while_keeping_external_directory() {
        let mut spec = spec(&model("http://127.0.0.1:1", "").command());
        spec.dirs = vec![PathBuf::from("/tmp/plans")];
        spec.env
            .insert(crate::agent_hooks::READ_ONLY_LEAD_ENV.into(), "1".into());
        let config = configured(&spec);
        assert_eq!(config["permission"]["edit"], "deny");
        assert_eq!(config["permission"]["write"], "deny");
        assert_eq!(config["permission"]["patch"], "deny");
        assert!(config["permission"]["external_directory"].is_object());
        spec.env.clear();
        assert!(configured(&spec)["permission"].get("edit").is_none());
    }

    #[test]
    fn a_token_reaches_the_configuration_but_never_the_command() {
        let fixture = Fixture::new();
        let _dirs = crate::config::use_test_dirs(&fixture.0, None);
        let mut model = model("http://h:1234/v1", "");
        model.auth_token = Some("s3cret".into());
        let save = |model: &LocalModel| {
            crate::config::update(|config| {
                config.local_models = vec![model.clone()];
                Ok(())
            })
            .unwrap();
        };
        save(&model);
        let spec = spec(&model.command());
        assert!(!spec.command.contains("s3cret"));
        assert_eq!(
            configured(&spec)["provider"]["pb-lan"]["options"]["apiKey"],
            "s3cret"
        );
        model.credential_env = Some("PATCHBAY_TEST_UNSET_TOKEN".into());
        save(&model);
        let error = launch_env(&spec, &reporting()).unwrap_err().to_string();
        assert!(error.contains("Set PATCHBAY_TEST_UNSET_TOKEN"), "{error}");
    }

    #[test]
    fn launch_checks_name_what_to_fix() {
        let fixture = Fixture::new();
        let server = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/v1", server.local_addr().unwrap());
        let check = |model: &LocalModel| {
            check_launch(&model.command(), &fixture.0, &BTreeMap::new()).map_err(|e| e.to_string())
        };
        let program = fixture.program("exit 0");
        check(&model(&url, &program)).unwrap();
        let error = check(&model(&url, "/missing/agent")).unwrap_err();
        assert!(
            error.starts_with("OpenCode isn't installed, or `/missing/agent` isn't on"),
            "{error}"
        );
        drop(server);
        let error = check(&model(&url, &program)).unwrap_err();
        assert_eq!(
            error,
            format!(
                "Can't reach lan's server at {url}. Start the server, or correct Server URL in \
                 Settings → Local models and presets."
            )
        );
        // Other agents never run these checks.
        check_launch("/missing/claude", &fixture.0, &BTreeMap::new()).unwrap();
    }

    #[test]
    fn the_history_query_tells_missing_from_failed() {
        let fixture = Fixture::new();
        let id = "ses_d8f924059ffeCT2FBUD37Rk92z";
        let program = fixture.program(&format!(
            r#"case "$1 $2" in
  *{id}*) echo noise; echo '['; echo '  {{"id":"{id}"}}'; echo ']';;
  *ses_broken0*) echo 'database is locked' >&2; exit 1;;
  *) echo '[]';;
esac"#
        ));
        let resume = |id: &str| {
            crate::adapters::Adapter::OpenCode.resume(
                &model("http://h/v1", &program).command(),
                id,
                &fixture.0,
            )
        };
        assert_eq!(
            resume(id).unwrap(),
            format!(
                "PATCHBAY_LOCAL_MODEL=lan PATCHBAY_OPENCODE_URL=http://h/v1 {program} \
                 --session '{id}' --model pb-lan/qwen/qwen3-coder"
            )
        );
        assert!(resumes(&resume(id).unwrap()));
        let missing = resume("ses_missing0").unwrap_err();
        assert!(missing.is::<crate::adapters::HistoryUnavailable>());
        let failed = resume("ses_broken0").unwrap_err();
        assert!(!failed.is::<crate::adapters::HistoryUnavailable>());
        assert!(
            failed.to_string().contains("database is locked"),
            "{failed}"
        );
    }

    #[test]
    fn changed_settings_still_name_the_same_local_model() {
        let before = model("http://h/v1", "");
        let mut after = model("http://other:99/v1", "");
        after.context_window = Some(32_000);
        after.model = "gemma".into();
        after.executable = "/opt/homebrew/bin/opencode".into();
        assert_eq!(
            without_settings(&before.command()),
            without_settings(&after.command())
        );
        after.id = "other".into();
        assert_ne!(
            without_settings(&before.command()),
            without_settings(&after.command())
        );
        assert_eq!(without_settings("claude"), None);
    }

    #[test]
    fn a_recorded_launch_takes_current_settings_and_keeps_its_arguments() {
        let fixture = Fixture::new();
        let _dirs = crate::config::use_test_dirs(&fixture.0, None);
        let recorded = model("http://old/v1", "").command();
        // Its local model is gone.
        assert_eq!(current_launch(&recorded), recorded);
        let mut current = model("http://new/v1", "/opt/my agent/run");
        current.model = "gemma".into();
        current.context_window = Some(32_000);
        let save = |model: &LocalModel| {
            crate::config::update(|config| {
                config.local_models = vec![model.clone()];
                Ok(())
            })
            .unwrap();
        };
        save(&current);
        assert_eq!(current_launch(&recorded), current.command());
        assert_eq!(
            current_launch(&format!("{recorded} --prompt 'Start  the work'")),
            format!("{} --prompt 'Start  the work'", current.command())
        );
        for other in ["claude --model opus", "opencode --model pb-lan/m"] {
            assert_eq!(current_launch(other), other);
        }
        // A conversation stays with the provider that has it.
        current.adapter = crate::adapters::Adapter::Claude;
        save(&current);
        assert_eq!(current_launch(&recorded), recorded);
    }
}
