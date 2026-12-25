//! `config.json` in Patchbay's state folder: every setting the user edits by hand or in
//! Settings (editor preferences, agent profiles, local models and custom presets). App state
//! (workspaces, sessions, usage, proposals) stays in its own files.
//!
//! The first load builds the file from the older separate files (`editor.json`,
//! `agent-profiles.json`, `devices/*.device.json`), which are left in place for older builds.
use crate::devices::DeviceManifest;
use crate::local_models::LocalModel;
use crate::model::TerminalSpec;
use crate::navigation::EditorPreferences;
use crate::profiles::Profile;
use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::path::{Path, PathBuf};

pub const FILE: &str = "config.json";
const LOCK: &str = "config.lock";
pub const VERSION: u32 = 1;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Config {
    #[serde(default = "version")]
    pub version: u32,
    #[serde(default)]
    pub editor: EditorPreferences,
    #[serde(default)]
    pub agent_profiles: Vec<Profile>,
    #[serde(default)]
    pub local_models: Vec<LocalModel>,
    /// Custom presets, stored without `source`.
    #[serde(default)]
    pub devices: Vec<DeviceManifest>,
}

fn version() -> u32 {
    VERSION
}

impl Config {
    /// Custom presets as loaded devices.
    #[must_use]
    pub fn user_devices(&self) -> Vec<DeviceManifest> {
        self.devices
            .iter()
            .cloned()
            .map(|mut d| {
                d.source = USER_SOURCE.into();
                d
            })
            .collect()
    }
}

/// `DeviceManifest::source` of a custom preset.
pub const USER_SOURCE: &str = "user";

/// Check the ids and entries a save would write.
///
/// # Errors
/// Names a duplicate id or the first invalid local model.
pub fn validate(config: &Config) -> Result<()> {
    let mut ids = HashSet::new();
    for model in &config.local_models {
        model
            .validate()
            .with_context(|| format!("Local model \"{}\"", model.name))?;
        ensure!(
            !crate::devices::is_builtin(&model.id),
            "The id {} belongs to a built-in preset",
            model.id
        );
        ensure!(
            ids.insert(model.id.as_str()),
            "The id {} is used twice",
            model.id
        );
    }
    for device in &config.devices {
        ensure!(!device.id.trim().is_empty(), "Every preset needs an id");
        ensure!(
            !device.id.starts_with(crate::profiles::PRESET_PREFIX),
            "Preset ids can't start with profile-"
        );
        ensure!(
            ids.insert(device.id.as_str()),
            "The id {} is used twice",
            device.id
        );
    }
    Ok(())
}

/// The state folder and Codex's home, where the migration finds Codex providers.
fn locations() -> Result<(PathBuf, Option<PathBuf>)> {
    #[cfg(test)]
    {
        if let Some(dirs) = TEST_DIRS.with(|d| d.borrow().clone()) {
            return Ok(dirs);
        }
        // Unit tests never read or write the developer's own settings; child processes a test
        // spawns name their own folder.
        if std::env::var_os("PATCHBAY_STATE_DIR").is_none() {
            let dir =
                std::env::temp_dir().join(format!("patchbay-config-test-{}", std::process::id()));
            return Ok((dir, None));
        }
    }
    let codex = std::env::var_os("CODEX_HOME")
        .map(PathBuf::from)
        .or_else(|| dirs::home_dir().map(|h| h.join(".codex")));
    Ok((crate::workspace::home()?, codex))
}

#[cfg(test)]
thread_local! {
    static TEST_DIRS: std::cell::RefCell<Option<(PathBuf, Option<PathBuf>)>> =
        const { std::cell::RefCell::new(None) };
}

/// Point this thread's `load`/`update` at a test state folder until the guard drops.
#[cfg(test)]
pub(crate) fn use_test_dirs(state: &Path, codex: Option<&Path>) -> TestDirs {
    TEST_DIRS.with(|d| {
        *d.borrow_mut() = Some((state.to_path_buf(), codex.map(Path::to_path_buf)));
    });
    TestDirs
}

#[cfg(test)]
pub(crate) struct TestDirs;

#[cfg(test)]
impl Drop for TestDirs {
    fn drop(&mut self) {
        TEST_DIRS.with(|d| *d.borrow_mut() = None);
    }
}

/// The path of `config.json`.
///
/// # Errors
/// Fails if there is no state folder.
pub fn path() -> Result<PathBuf> {
    Ok(locations()?.0.join(FILE))
}

/// Read `config.json` without writing anything: before the first [`load`], the config the older
/// files describe. For launches, which shouldn't migrate settings as a side effect.
///
/// # Errors
/// As [`load`], without write failures.
pub fn peek() -> Result<Config> {
    let (state, codex) = locations()?;
    match read(&state)? {
        Some(config) => Ok(config),
        None => migrate_at(&state, codex.as_deref()),
    }
}

/// Read `config.json`, building it from the older files first if it doesn't exist yet.
///
/// # Errors
/// Fails if the file is malformed (naming the line and column) or can't be read or written.
pub fn load() -> Result<Config> {
    let (state, codex) = locations()?;
    load_at(&state, codex.as_deref())
}

/// [`load`] in a given state folder.
///
/// # Errors
/// As [`load`].
pub fn load_at(state: &Path, codex_home: Option<&Path>) -> Result<Config> {
    if let Some(config) = read(state)? {
        return Ok(config);
    }
    with_lock(state, || {
        // Another process may have migrated while this one waited.
        if let Some(config) = read(state)? {
            return Ok(config);
        }
        let config = migrate_at(state, codex_home)?;
        write(state, &config)?;
        Ok(config)
    })
}

/// Read, change and write `config.json` under its lock. Nothing is written when `change`
/// fails or the result doesn't validate.
///
/// # Errors
/// Fails as [`load`] does, or with `change`'s or validation's error.
pub fn update<T>(change: impl FnOnce(&mut Config) -> Result<T>) -> Result<T> {
    let (state, codex) = locations()?;
    update_at(&state, codex.as_deref(), change)
}

/// [`update`] in a given state folder.
///
/// # Errors
/// As [`update`].
pub fn update_at<T>(
    state: &Path,
    codex_home: Option<&Path>,
    change: impl FnOnce(&mut Config) -> Result<T>,
) -> Result<T> {
    with_lock(state, || {
        let mut config = match read(state)? {
            Some(config) => config,
            None => migrate_at(state, codex_home)?,
        };
        let value = change(&mut config)?;
        validate(&config)?;
        write(state, &config)?;
        Ok(value)
    })
}

fn with_lock<T>(state: &Path, run: impl FnOnce() -> Result<T>) -> Result<T> {
    crate::workspace::private_dir(state)?;
    // Lock a stable sibling: atomic replacement changes the file's identity.
    let guard = crate::workspace::lock(&state.join(LOCK))?;
    guard.lock()?;
    run()
}

fn read(state: &Path) -> Result<Option<Config>> {
    let path = state.join(FILE);
    match std::fs::read(&path) {
        Ok(bytes) => parse(&bytes, &path).map(Some),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e).with_context(|| format!("Cannot read {}", path.display())),
    }
}

fn parse(bytes: &[u8], path: &Path) -> Result<Config> {
    let config: Config = serde_json::from_slice(bytes).map_err(|e| {
        anyhow::anyhow!(
            "{} isn't valid at line {}, column {}: {e}. Fix or remove it.",
            path.display(),
            e.line(),
            e.column()
        )
    })?;
    if config.version > VERSION {
        bail!(
            "{} was written by a newer version of Patchbay",
            path.display()
        );
    }
    Ok(config)
}

fn write(state: &Path, config: &Config) -> Result<()> {
    let mut config = config.clone();
    config.version = VERSION;
    for device in &mut config.devices {
        device.source.clear();
    }
    crate::workspace::atomic_write(&state.join(FILE), &serde_json::to_vec_pretty(&config)?)
}

/// Build a config from the older separate files without changing them: `editor.json`,
/// `agent-profiles.json` (read under its lock) and `devices/*.device.json`. A device that is a
/// Claude or Codex command for a local server becomes a local model with the same id.
///
/// # Errors
/// Fails if an older file exists but can't be read.
pub fn migrate_at(state: &Path, codex_home: Option<&Path>) -> Result<Config> {
    let mut config = Config {
        version: VERSION,
        ..Config::default()
    };
    match std::fs::read(state.join("editor.json")) {
        Ok(bytes) => {
            // Bad editor preferences don't block the rest; the defaults apply.
            if let Ok(editor) = serde_json::from_slice(&bytes) {
                config.editor = editor;
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(e).context("Cannot read editor.json"),
    }
    let profiles = state.join("agent-profiles.json");
    if profiles.exists() {
        let guard = crate::workspace::lock(&profiles.with_extension("lock"))?;
        guard.lock()?;
        // A damaged profile file keeps only profiles out; it stays in place for repair.
        match serde_json::from_slice(&std::fs::read(&profiles)?) {
            Ok(list) => config.agent_profiles = list,
            Err(e) => eprintln!("patchbay: agent-profiles.json wasn't migrated: {e}"),
        }
    }
    let mut devices: Vec<(PathBuf, DeviceManifest)> = std::fs::read_dir(state.join("devices"))
        .into_iter()
        .flatten()
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| path.to_string_lossy().ends_with(".device.json"))
        .filter_map(|path| {
            let device = serde_json::from_slice(&std::fs::read(&path).ok()?).ok()?;
            Some((path, device))
        })
        .collect();
    // Later files replaced earlier ones with the same id; keep that order stable.
    devices.sort_by(|a, b| a.0.cmp(&b.0));
    for (_, mut device) in devices {
        device.source.clear();
        config.local_models.retain(|m| m.id != device.id);
        config.devices.retain(|d| d.id != device.id);
        // Profile presets own `profile-` ids; such a file could never be saved again.
        if device.id.trim().is_empty() || device.id.starts_with(crate::profiles::PRESET_PREFIX) {
            eprintln!(
                "patchbay: skipped preset {:?}, whose id is reserved",
                device.id
            );
            continue;
        }
        match crate::local_models::from_command(
            &device.id,
            &device.name,
            &device.command,
            codex_home,
        ) {
            Some(model) if !crate::devices::is_builtin(&device.id) => {
                config.local_models.push(model);
            }
            _ => config.devices.push(device),
        }
    }
    Ok(config)
}

/// The terminal as it should launch now. In order:
/// 1. linked to a preset in `config.json` (`device`): that preset's current command and adapter;
/// 2. holding the exact command a local model was migrated from: that model, now linked;
/// 3. otherwise unchanged.
///
/// The terminal's chosen `model` then goes into that command, except for a local model, whose
/// server defines it. Resolving the result again changes nothing.
///
/// # Errors
/// Fails when `config.json` can't be read and the terminal links to a preset that isn't
/// built in, since its command can't be known, or when the chosen model can't be added.
pub fn resolve_terminal(terminal: &TerminalSpec) -> Result<TerminalSpec> {
    apply_model(resolve_preset(terminal)?)
}

fn apply_model(mut terminal: TerminalSpec) -> Result<TerminalSpec> {
    let Some(model) = terminal.model.take_if(|_| {
        terminal.kind == crate::TerminalKind::Agent
            && crate::local_models::marker(&terminal.command).is_none()
    }) else {
        terminal.model = None;
        return Ok(terminal);
    };
    let adapter = crate::context::agent_provider(&terminal).with_context(|| {
        format!(
            "Can't use model {model:?}: {} has no known provider. Choose Default in Settings → Agent roles",
            terminal.name
        )
    })?;
    terminal.command = crate::adapters::with_model(&terminal.command, adapter, &model)?;
    terminal.model = Some(model);
    Ok(terminal)
}

fn resolve_preset(terminal: &TerminalSpec) -> Result<TerminalSpec> {
    #[cfg(test)]
    if TEST_DIRS.with(|d| d.borrow().is_none()) {
        // Unit tests never read the developer's own settings.
        return Ok(terminal.clone());
    }
    match peek() {
        Ok(config) => Ok(resolve_in(&config, terminal)),
        // Only a preset that could live in config.json needs it; built-in and extension
        // presets launch their stored command.
        Err(e) => match &terminal.device {
            Some(id)
                if !crate::devices::is_builtin(id)
                    && !crate::extensions::Registry::load()
                        .devices()
                        .iter()
                        .any(|d| &d.id == id) =>
            {
                Err(e)
            }
            _ => Ok(terminal.clone()),
        },
    }
}

/// [`resolve_terminal`] against a loaded config.
#[must_use]
pub fn resolve_in(config: &Config, terminal: &TerminalSpec) -> TerminalSpec {
    let mut resolved = terminal.clone();
    let command = terminal.command.trim();
    // A link is followed only where the stored command shows it came from that entry (its
    // marker, profile snapshot or migrated command). `device` travels in the shared map, so a
    // teammate's entry with the same id never takes over a command it didn't make; custom
    // presets carry no such mark and only ever apply to new terminals. Archived entries still
    // launch the terminals made from them.
    if let Some(id) = &terminal.device {
        if let Some(model) = config.local_models.iter().find(|m| &m.id == id)
            && (crate::local_models::marker(command).as_deref() == Some(id.as_str())
                || model.legacy_command.as_deref().map(str::trim) == Some(command))
        {
            resolved.command = model.command();
            resolved.adapter = Some(model.adapter);
            return resolved;
        }
        if let Some(profile_id) = id.strip_prefix(crate::profiles::PRESET_PREFIX)
            && let Some(profile) = config.agent_profiles.iter().find(|p| p.id == profile_id)
            && crate::profiles::from_command(command)
                .ok()
                .flatten()
                .is_some_and(|snapshot| snapshot.id == profile.id)
            && let Ok(current) = crate::profiles::command(profile)
        {
            resolved.command = current;
            resolved.adapter = Some(crate::adapters::Adapter::Claude);
            return resolved;
        }
    }
    if !command.is_empty()
        && let Some(model) = config
            .local_models
            .iter()
            .find(|m| m.legacy_command.as_deref().map(str::trim) == Some(command))
    {
        resolved.command = model.command();
        resolved.adapter = Some(model.adapter);
        resolved.device = Some(model.id.clone());
    }
    resolved
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    pub(crate) struct State(pub PathBuf);
    impl State {
        pub(crate) fn new() -> Self {
            let dir =
                std::env::temp_dir().join(format!("patchbay-config-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(dir.join("devices")).unwrap();
            std::fs::create_dir_all(dir.join("codex")).unwrap();
            Self(dir)
        }
        pub(crate) fn codex(&self) -> PathBuf {
            self.0.join("codex")
        }
    }
    impl Drop for State {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    const CLAUDE: &str = "CLAUDE_CODE_MAX_CONTEXT_TOKENS=64000 ANTHROPIC_BASE_URL=http://192.168.0.131:1234 ANTHROPIC_AUTH_TOKEN=lmstudio ANTHROPIC_DEFAULT_OPUS_MODEL=openai/gpt-oss-20b ANTHROPIC_DEFAULT_SONNET_MODEL=openai/gpt-oss-20b ANTHROPIC_DEFAULT_HAIKU_MODEL=openai/gpt-oss-20b CLAUDE_CODE_SUBAGENT_MODEL=openai/gpt-oss-20b claude --model openai/gpt-oss-20b";
    const CODEX: &str = "codex -c model_provider=lmstudio-lan -m openai/gpt-oss-20b";

    /// The user's real setup before this file existed.
    pub(crate) fn legacy_state() -> State {
        let state = State::new();
        let device = |id: &str, command: &str| {
            serde_json::json!({
                "id": id, "name": id, "category": "Agents", "command": command, "kind": "agent"
            })
        };
        for (id, command) in [
            ("claude-lmstudio", CLAUDE),
            ("codex-lmstudio", CODEX),
            ("deploy", "npm run deploy"),
        ] {
            std::fs::write(
                state.0.join(format!("devices/{id}.device.json")),
                device(id, command).to_string(),
            )
            .unwrap();
        }
        std::fs::write(state.0.join("devices/broken.device.json"), "{").unwrap();
        std::fs::write(
            state.codex().join("config.toml"),
            "[model_providers.lmstudio-lan]\nname = \"LM Studio (LAN)\"\nbase_url = \"http://192.168.0.131:1234/v1\"\nwire_api = \"responses\"\n",
        )
        .unwrap();
        std::fs::write(
            state.0.join("editor.json"),
            r#"{"fileOpenMode":"external","editor":"zed","executable":"","arguments":["{file}"]}"#,
        )
        .unwrap();
        std::fs::write(state.0.join("agent-profiles.json"), "[]").unwrap();
        state
    }

    fn snapshot(dir: &Path) -> Vec<(PathBuf, Vec<u8>)> {
        let mut files: Vec<_> = walk(dir)
            .into_iter()
            .filter(|p| {
                !p.ends_with(FILE) && !p.ends_with(LOCK) && !p.ends_with("agent-profiles.lock")
            })
            .map(|p| {
                let bytes = std::fs::read(&p).unwrap();
                (p, bytes)
            })
            .collect();
        files.sort();
        files
    }

    fn walk(dir: &Path) -> Vec<PathBuf> {
        let mut out = Vec::new();
        for entry in std::fs::read_dir(dir).unwrap().flatten() {
            let path = entry.path();
            if path.is_dir() {
                out.extend(walk(&path));
            } else {
                out.push(path);
            }
        }
        out
    }

    #[test]
    fn migration_turns_the_lm_studio_devices_into_local_models_once() {
        let state = legacy_state();
        let before = snapshot(&state.0);
        let config = load_at(&state.0, Some(&state.codex())).unwrap();
        assert_eq!(snapshot(&state.0), before, "Older files stay as they were");
        let ids: Vec<_> = config.local_models.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(ids, ["claude-lmstudio", "codex-lmstudio"]);
        assert_eq!(
            config.local_models[0].legacy_command.as_deref(),
            Some(CLAUDE)
        );
        assert_eq!(config.local_models[0].context_window, Some(64000));
        assert_eq!(
            config.local_models[1].base_url,
            "http://192.168.0.131:1234/v1"
        );
        assert_eq!(config.devices.len(), 1);
        assert_eq!(config.devices[0].id, "deploy");
        assert_eq!(config.editor.editor, crate::navigation::EditorKind::Zed);

        // Later edits to older files don't migrate again.
        update_at(&state.0, None, |c| {
            c.local_models[0].context_window = Some(128_000);
            Ok(())
        })
        .unwrap();
        std::fs::remove_file(state.0.join("devices/deploy.device.json")).unwrap();
        let again = load_at(&state.0, Some(&state.codex())).unwrap();
        assert_eq!(again.local_models[0].context_window, Some(128_000));
        assert_eq!(again.devices.len(), 1);
    }

    #[test]
    fn a_malformed_file_names_line_and_column_and_builtins_still_load() {
        let state = State::new();
        std::fs::write(state.0.join(FILE), "{\n  \"version\": 1,\n  oops\n}").unwrap();
        let error = load_at(&state.0, None).unwrap_err().to_string();
        assert!(error.contains("line 3, column 3"), "{error}");
        let _dirs = use_test_dirs(&state.0, None);
        let devices = crate::devices::load_devices(&crate::extensions::Registry::default());
        assert!(devices.iter().any(|d| d.id == "claude"));
        // A builtin link still launches; a link to a custom preset can't be resolved.
        let mut terminal: TerminalSpec = serde_json::from_value(
            serde_json::json!({"id": "t", "name": "T", "command": "claude", "device": "claude"}),
        )
        .unwrap();
        assert_eq!(resolve_terminal(&terminal).unwrap().command, "claude");
        terminal.device = Some("claude-lmstudio".into());
        assert!(resolve_terminal(&terminal).is_err());
    }

    #[test]
    fn launches_read_the_older_files_without_migrating() {
        let state = legacy_state();
        let _dirs = use_test_dirs(&state.0, Some(&state.codex()));
        let peeked = peek().unwrap();
        assert_eq!(peeked.local_models.len(), 2);
        assert!(!state.0.join(FILE).exists());
        let terminal: TerminalSpec = serde_json::from_value(
            serde_json::json!({"id": "t", "name": "T", "command": CLAUDE, "kind": "agent"}),
        )
        .unwrap();
        assert!(
            resolve_terminal(&terminal)
                .unwrap()
                .command
                .starts_with("PATCHBAY_LOCAL_MODEL=")
        );
        assert!(!state.0.join(FILE).exists());
    }

    #[test]
    fn invalid_updates_write_nothing() {
        let state = legacy_state();
        load_at(&state.0, Some(&state.codex())).unwrap();
        let before = std::fs::read(state.0.join(FILE)).unwrap();
        let duplicate = update_at(&state.0, None, |c| {
            let mut copy = c.local_models[0].clone();
            copy.name = "Copy".into();
            c.local_models.push(copy);
            Ok(())
        });
        assert!(duplicate.unwrap_err().to_string().contains("used twice"));
        assert!(update_at(&state.0, None, |_| -> Result<()> { bail!("no") }).is_err());
        assert_eq!(std::fs::read(state.0.join(FILE)).unwrap(), before);
    }

    #[test]
    fn terminals_resolve_by_link_then_legacy_command_then_as_stored() {
        let state = legacy_state();
        let mut config = load_at(&state.0, Some(&state.codex())).unwrap();
        config.local_models[0].context_window = Some(128_000);
        let terminal = |command: &str, device: Option<&str>| TerminalSpec {
            model: None,
            backup_model: None,
            continuation: None,
            adapter: None,
            id: "t".into(),
            name: "T".into(),
            command: command.into(),
            kind: crate::TerminalKind::Agent,
            ready_when: String::new(),
            stop_command: String::new(),
            action: None,
            device: device.map(str::to_owned),
        };
        // 1. A linked terminal made from the model follows its current settings.
        let stale = "PATCHBAY_LOCAL_MODEL=claude-lmstudio claude --model stale";
        let linked = resolve_in(&config, &terminal(stale, Some("claude-lmstudio")));
        assert!(
            linked
                .command
                .contains("CLAUDE_CODE_MAX_CONTEXT_TOKENS=128000")
        );
        assert_eq!(linked.adapter, Some(crate::adapters::Adapter::Claude));
        // A link whose stored command the entry didn't make (another machine's entry with the
        // same id in a shared map), or to a custom preset, runs as stored.
        let foreign = resolve_in(&config, &terminal("claude", Some("claude-lmstudio")));
        assert_eq!(foreign.command, "claude");
        let deploy = resolve_in(&config, &terminal("old", Some("deploy")));
        assert_eq!(deploy.command, "old");
        // 2. An unlinked copy of the migrated command becomes the model, linked.
        let legacy = resolve_in(&config, &terminal(CLAUDE, None));
        assert!(
            legacy
                .command
                .starts_with("PATCHBAY_LOCAL_MODEL=claude-lmstudio ")
        );
        assert_eq!(legacy.device.as_deref(), Some("claude-lmstudio"));
        // 3. Anything else, including a link to a preset that's gone, runs as stored.
        assert_eq!(
            resolve_in(&config, &terminal("claude", None)).command,
            "claude"
        );
        assert_eq!(
            resolve_in(&config, &terminal("claude", Some("removed"))).command,
            "claude"
        );
        // Archiving hides a model from selectors; its terminals still follow it.
        config.local_models[0].archived = true;
        assert!(
            resolve_in(&config, &terminal(stale, Some("claude-lmstudio")))
                .command
                .contains("128000")
        );
        assert!(
            resolve_in(&config, &terminal(CLAUDE, None))
                .command
                .contains("128000")
        );
    }

    #[test]
    fn built_in_ids_stay_built_in_and_reserved_files_are_skipped() {
        let state = legacy_state();
        std::fs::write(
            state.0.join("devices/zz-profile.device.json"),
            r#"{"id":"profile-x","name":"Clash","command":"echo"}"#,
        )
        .unwrap();
        std::fs::write(
            state.0.join("devices/zz-shell.device.json"),
            r#"{"id":"shell","name":"My shell","command":"zsh -l"}"#,
        )
        .unwrap();
        let config = load_at(&state.0, Some(&state.codex())).unwrap();
        assert!(config.devices.iter().all(|d| d.id != "profile-x"));
        // Later updates still validate.
        update_at(&state.0, None, |_| Ok(())).unwrap();
        // An override of a built-in reaches new terminals only.
        let linked: TerminalSpec = serde_json::from_value(serde_json::json!(
            {"id": "t", "name": "T", "command": "", "device": "shell"}
        ))
        .unwrap();
        assert_eq!(resolve_in(&config, &linked).command, "");
        let taken = update_at(&state.0, None, |c| {
            c.local_models[0].id = "claude".into();
            Ok(())
        });
        assert!(taken.unwrap_err().to_string().contains("built-in"));
    }

    #[test]
    fn a_chosen_model_is_applied_after_the_preset_resolves() {
        let state = legacy_state();
        let _dirs = use_test_dirs(&state.0, Some(&state.codex()));
        let profile: crate::profiles::Profile = serde_json::from_value(serde_json::json!({
            "id": "6b1f1c52-9a0e-4c57-9d55-0d1c2f7f0001", "name": "Work",
            "executable": "claude", "configDir": state.0.join("work"),
            "model": "sonnet", "openRouter": false
        }))
        .unwrap();
        load_at(&state.0, Some(&state.codex())).unwrap();
        let mut edited = profile.clone();
        edited.environment.insert("EDITED".into(), "1".into());
        update_at(&state.0, None, |c| {
            c.agent_profiles.push(edited);
            Ok(())
        })
        .unwrap();
        let terminal = |command: &str, device: &str, model: Option<&str>| -> TerminalSpec {
            serde_json::from_value(serde_json::json!({
                "id": "t", "name": "T", "command": command, "kind": "agent",
                "device": device, "model": model
            }))
            .unwrap()
        };
        let resolved = |t: &TerminalSpec| resolve_terminal(t).unwrap();

        // No choice keeps every command as it is.
        assert_eq!(
            resolved(&terminal("claude", "claude", None)).command,
            "claude"
        );
        let builtin = resolved(&terminal("claude", "claude", Some("opus")));
        assert_eq!(
            crate::adapters::command_model(&builtin.command).as_deref(),
            Some("opus")
        );
        // Builders resolve a terminal the caller may already have resolved.
        assert_eq!(resolved(&builtin).command, builtin.command);

        // An edited profile supplies its current command, then the model replaces its own.
        let snapshot = crate::profiles::command(&profile).unwrap();
        let device = format!("profile-{}", profile.id);
        let linked = resolved(&terminal(&snapshot, &device, Some("opus")));
        assert!(linked.command.contains("EDITED="));
        assert_eq!(
            crate::adapters::command_model(&linked.command).as_deref(),
            Some("opus")
        );
        assert_eq!(resolved(&linked).command, linked.command);

        // A local server defines its own model.
        let stored = "PATCHBAY_LOCAL_MODEL=claude-lmstudio claude --model stale";
        let local = resolved(&terminal(stored, "claude-lmstudio", Some("opus")));
        assert_eq!(
            local.command,
            resolved(&terminal(stored, "claude-lmstudio", None)).command
        );
        assert!(local.model.is_none());

        // Never launched without the model.
        assert!(resolve_terminal(&terminal("claude | tee log", "x", Some("opus"))).is_err());
        assert!(resolve_terminal(&terminal("my-agent", "claude", Some("opus"))).is_err());
    }
}
