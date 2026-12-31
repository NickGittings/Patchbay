//! A portable file of the user's machine-wide settings, for backups and moving machines.
//!
//! It holds the user's preferences from the workspace document's `settings` block (agent roles,
//! notifications, usage and the like), editor preferences, agent profiles, local models and
//! custom presets. Keychain keys, local model tokens,
//! runtime state such as pending merge cleanups, session history, project layouts and
//! per-repository task stores never enter it.
use crate::{
    config, devices::DeviceManifest, local_models::LocalModel, navigation, profiles, workspace,
};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::path::Path;

pub const FORMAT: &str = "patchbay-settings";
pub const VERSION: u32 = 1;
/// The workspace settings that are the user's choices. Everything else in the block (hook
/// sources, pending merge cleanups, retired keys) describes this machine or work in progress,
/// so it is neither exported nor applied on import.
pub const PORTABLE_SETTINGS: &[&str] = &[
    "agentRoles",
    "agentModels",
    "agentBackups",
    "notifications",
    "usage",
    "chatAgent",
    "autoKeepAwake",
    "mergeCleanup",
    "autoWorktreeCleanup",
    "continueReview",
    "reviewCouncil",
    "checkForUpdates",
    "autoDefaults",
    "readOnlyLead",
];
const FILE_LIMIT: u64 = 4 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Bundle {
    pub format: String,
    pub version: u32,
    pub exported_at: String,
    #[serde(default)]
    pub settings: Map<String, Value>,
    #[serde(default)]
    pub editor: Option<navigation::EditorPreferences>,
    #[serde(default)]
    pub agent_profiles: Vec<profiles::Profile>,
    /// Without their tokens.
    #[serde(default)]
    pub local_models: Vec<LocalModel>,
    #[serde(default)]
    pub devices: Vec<DeviceManifest>,
    /// The exporter left profile environment values out, so import keeps local ones.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub environments_omitted: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Imported {
    /// Workspace settings for the frontend to apply and save.
    pub settings: Map<String, Value>,
    /// Names of imported OpenRouter profiles with no key on this machine.
    pub profiles_needing_keys: Vec<String>,
    /// Names of imported profiles whose executable isn't found on this machine.
    pub profiles_missing_programs: Vec<String>,
    /// Names of imported profiles moved to this machine's default configuration folder.
    pub profiles_relocated: Vec<String>,
    /// Names of imported Claude local models with no token on this machine.
    pub local_models_without_tokens: Vec<String>,
}

fn portable_settings(mut settings: Map<String, Value>) -> Map<String, Value> {
    settings.retain(|key, _| PORTABLE_SETTINGS.contains(&key.as_str()));
    settings
}

/// Leave profile environment values out, for an export the user wants to share.
pub fn drop_environments(bundle: &mut Bundle) {
    for profile in &mut bundle.agent_profiles {
        profile.environment.clear();
    }
    bundle.environments_omitted = true;
}

/// Whether any exported profile carries environment variables, which may hold tokens.
#[must_use]
pub fn has_environments(bundle: &Bundle) -> bool {
    bundle
        .agent_profiles
        .iter()
        .any(|p| !p.environment.is_empty())
}

/// A bundle of the given workspace settings and this machine's `config.json`.
/// # Errors
/// Fails if `config.json` can't be read.
pub fn export(settings: Map<String, Value>) -> Result<Bundle> {
    let config = config::load()?;
    let mut bundle = bundle(settings, config.editor, config.agent_profiles);
    bundle.local_models = config
        .local_models
        .into_iter()
        .map(|mut m| {
            // The command a model was migrated from may hold its token too.
            m.auth_token = None;
            m.legacy_command = None;
            m
        })
        .collect();
    bundle.devices = config.devices;
    Ok(bundle)
}

fn bundle(
    settings: Map<String, Value>,
    editor: navigation::EditorPreferences,
    agent_profiles: Vec<profiles::Profile>,
) -> Bundle {
    Bundle {
        local_models: Vec::new(),
        devices: Vec::new(),
        format: FORMAT.into(),
        version: VERSION,
        exported_at: chrono::DateTime::<chrono::Utc>::from(std::time::SystemTime::now())
            .to_rfc3339(),
        settings: portable_settings(settings),
        editor: Some(editor),
        agent_profiles: agent_profiles.into_iter().map(profiles::portable).collect(),
        environments_omitted: false,
    }
}

/// Write a bundle where the user chose, replacing the file whole. The file is readable only by
/// its owner; unlike `workspace::atomic_write`, the user's folder keeps its permissions.
/// # Errors
/// Fails if the file can't be written.
pub fn write(path: &Path, bundle: &Bundle) -> Result<()> {
    let parent = path.parent().context("Missing parent directory")?;
    let tmp = parent.join(format!(".patchbay-settings-{}.tmp", uuid::Uuid::new_v4()));
    let bytes = serde_json::to_vec_pretty(bundle)?;
    let result = (|| {
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        std::io::Write::write_all(&mut options.open(&tmp)?, &bytes)?;
        std::fs::rename(&tmp, path)
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&tmp);
    }
    result.with_context(|| format!("Cannot write {}", path.display()))
}

/// Read and check a bundle file.
/// # Errors
/// Fails if the file is too large, malformed, or not a settings file this version understands.
pub fn read(path: &Path) -> Result<Bundle> {
    let size = std::fs::metadata(path)
        .with_context(|| format!("Cannot read {}", path.display()))?
        .len();
    ensure!(size <= FILE_LIMIT, "Settings files are at most 4 MiB");
    parse(&std::fs::read(path)?)
}

fn parse(bytes: &[u8]) -> Result<Bundle> {
    let value: Value = serde_json::from_slice(bytes).context("Not a JSON file")?;
    ensure!(
        value.get("format").and_then(Value::as_str) == Some(FORMAT),
        "Not a Patchbay settings file"
    );
    let version = value.get("version").and_then(Value::as_u64);
    ensure!(
        version == Some(u64::from(VERSION)),
        "This settings file needs a newer version of Patchbay"
    );
    serde_json::from_value(value).context("Settings file is damaged")
}

/// Apply a bundle's editor preferences, profiles, local models and custom presets in one write
/// of `config.json`, and return its workspace settings for the frontend. Entries merge by id;
/// a local model keeps this machine's token. A bundle that fails any check changes nothing.
/// # Errors
/// Fails if the bundle holds invalid entries or `config.json` can't be written.
pub fn import(bundle: Bundle) -> Result<Imported> {
    // Make sure the state folder exists for the frontend's workspace save.
    workspace::private_dir(&workspace::home()?)?;
    if let Some(editor) = &bundle.editor {
        navigation::validate_preferences(editor)?;
    }
    let directory = config::path()?
        .parent()
        .context("Missing state folder")?
        .to_path_buf();
    let Bundle {
        editor,
        agent_profiles,
        local_models,
        devices,
        environments_omitted,
        settings,
        ..
    } = bundle;
    let (imported, local_models_without_tokens) = config::update(|config| {
        if let Some(editor) = editor {
            config.editor = editor;
        }
        let imported = profiles::import_into(
            &mut config.agent_profiles,
            &directory,
            agent_profiles,
            environments_omitted,
        )?;
        // An id is a local model on one machine and a custom preset on another when only
        // one of them could migrate it; the file's choice wins.
        config
            .devices
            .retain(|d| local_models.iter().all(|m| m.id != d.id));
        config
            .local_models
            .retain(|m| devices.iter().all(|d| d.id != m.id));
        let without_tokens = merge_local_models(&mut config.local_models, local_models);
        for mut device in devices {
            device.source.clear();
            config.devices.retain(|d| d.id != device.id);
            config.devices.push(device);
        }
        Ok((imported, without_tokens))
    })?;
    let profiles_missing_programs = imported
        .profiles
        .iter()
        .filter(|p| !p.archived && !profiles::executable_available(p))
        .map(|p| p.name.clone())
        .collect();
    Ok(Imported {
        settings: portable_settings(settings),
        profiles_needing_keys: profiles_needing_keys(&imported.profiles),
        profiles_missing_programs,
        profiles_relocated: imported.relocated,
        local_models_without_tokens,
    })
}

/// Merge by id, keeping a local token, and name the Claude models left without one.
fn merge_local_models(local: &mut Vec<LocalModel>, incoming: Vec<LocalModel>) -> Vec<String> {
    let mut without_tokens = Vec::new();
    for mut model in incoming {
        let existing = local.iter().find(|m| m.id == model.id);
        model.auth_token = existing.and_then(|m| m.auth_token.clone());
        // Terminals here still match the command this machine's model was migrated from.
        model.legacy_command = existing.and_then(|m| m.legacy_command.clone());
        if model.adapter == crate::adapters::Adapter::Claude
            && !model.archived
            && model.auth_token.is_none()
            && model.credential_env.is_none()
        {
            without_tokens.push(model.name.clone());
        }
        match local.iter_mut().find(|m| m.id == model.id) {
            Some(existing) => *existing = model,
            None => local.push(model),
        }
    }
    without_tokens
}

fn profiles_needing_keys(imported: &[profiles::Profile]) -> Vec<String> {
    imported
        .iter()
        .filter(|p| {
            p.open_router && !p.archived && p.credential.is_none() && p.credential_env.is_none()
        })
        .map(|p| p.name.clone())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    fn profile(name: &str) -> profiles::Profile {
        profiles::Profile {
            id: uuid::Uuid::new_v4().to_string(),
            name: name.into(),
            executable: "claude".into(),
            config_dir: dirs::home_dir()
                .unwrap()
                .join(".patchbay/agents/x")
                .display()
                .to_string(),
            model: "anthropic/example".into(),
            open_router: true,
            environment: BTreeMap::new(),
            credential: Some(uuid::Uuid::new_v4().to_string()),
            credential_env: None,
            archived: false,
        }
    }

    fn settings() -> Map<String, Value> {
        serde_json::json!({
            "agentRoles": { "review": ["codex"] },
            "notifications": { "sound": false },
            "dangerouslyApprovePermissions": true,
            "chatAutoMerge": true,
            "hookSources": { "claude": "/Users/someone/.claude" },
            "implementSubagents": true,
            "mergeCleanupJobs": [{ "id": "job" }],
        })
        .as_object()
        .unwrap()
        .clone()
    }

    #[test]
    fn export_leaves_out_keys_and_machine_settings() {
        let bundle = bundle(
            settings(),
            navigation::EditorPreferences::default(),
            vec![profile("Router")],
        );
        let text = serde_json::to_string(&bundle).unwrap();
        assert!(bundle.agent_profiles[0].credential.is_none());
        assert_eq!(bundle.agent_profiles[0].config_dir, "~/.patchbay/agents/x");
        for key in [
            "dangerouslyApprovePermissions",
            "chatAutoMerge",
            "hookSources",
            "implementSubagents",
            "mergeCleanupJobs",
        ] {
            assert!(!text.contains(key), "{key} stays on this machine");
        }
        assert_eq!(bundle.settings["agentRoles"]["review"][0], "codex");
    }

    #[test]
    fn written_bundle_reads_back_and_leaves_folder_permissions() {
        let dir = std::env::temp_dir().join(format!("patchbay-bundle-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let path = dir.join("settings.json");
        let original = bundle(
            settings(),
            navigation::EditorPreferences::default(),
            vec![profile("Router")],
        );
        write(&path, &original).unwrap();
        let back = read(&path).unwrap();
        assert_eq!(back.settings, original.settings);
        assert_eq!(back.agent_profiles[0].id, original.agent_profiles[0].id);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&dir).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o755);
            let file = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(file, 0o600, "Profile environments may hold tokens");
        }
        assert_eq!(
            std::fs::read_dir(&dir).unwrap().count(),
            1,
            "No temp file left"
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn environments_can_be_left_out() {
        let mut with_env = profile("Env");
        with_env.environment = BTreeMap::from([("GITHUB_TOKEN".into(), "ghp_x".into())]);
        let mut bundle = bundle(
            Map::new(),
            navigation::EditorPreferences::default(),
            vec![with_env, profile("Plain")],
        );
        assert!(has_environments(&bundle));
        drop_environments(&mut bundle);
        assert!(!has_environments(&bundle));
        let text = serde_json::to_string(&bundle).unwrap();
        assert!(!text.contains("ghp_x"));
        assert!(parse(text.as_bytes()).unwrap().environments_omitted);
    }

    #[test]
    fn parse_rejects_other_files_and_versions() {
        assert!(parse(b"not json").is_err());
        assert!(parse(br#"{"format":"other","version":1}"#).is_err());
        let newer = parse(br#"{"format":"patchbay-settings","version":2,"exportedAt":""}"#);
        assert!(newer.unwrap_err().to_string().contains("newer version"));
        let minimal =
            parse(br#"{"format":"patchbay-settings","version":1,"exportedAt":""}"#).unwrap();
        assert!(minimal.settings.is_empty() && minimal.agent_profiles.is_empty());
    }

    #[test]
    fn only_openrouter_profiles_without_any_key_need_one() {
        let mut keyed = profile("Keyed");
        let mut from_env = profile("Env");
        from_env.credential = None;
        from_env.credential_env = Some("ROUTER_KEY".into());
        let mut missing = profile("Missing");
        missing.credential = None;
        let mut plain = profile("Plain");
        plain.credential = None;
        plain.open_router = false;
        keyed.archived = false;
        assert_eq!(
            profiles_needing_keys(&[keyed, from_env, missing, plain]),
            vec!["Missing".to_string()]
        );
    }

    #[test]
    fn local_models_merge_by_id_and_keep_local_tokens() {
        let model: LocalModel = serde_json::from_value(serde_json::json!({
            "id": "lm", "name": "LM", "adapter": "claude",
            "baseUrl": "http://localhost:1234", "model": "m", "authToken": "secret"
        }))
        .unwrap();
        let mut local = vec![LocalModel {
            legacy_command: Some("ANTHROPIC_AUTH_TOKEN=secret claude".into()),
            ..model.clone()
        }];
        let mut arriving = model.clone();
        arriving.auth_token = None;
        arriving.legacy_command = None;
        arriving.context_window = Some(128_000);
        let mut fresh = arriving.clone();
        fresh.id = "fresh".into();
        fresh.name = "Fresh".into();
        let without = merge_local_models(&mut local, vec![arriving, fresh]);
        assert_eq!(without, vec!["Fresh".to_string()]);
        assert_eq!(local[0].auth_token.as_deref(), Some("secret"));
        assert!(
            local[0].legacy_command.is_some(),
            "This machine's terminals still match it"
        );
        assert_eq!(local[0].context_window, Some(128_000));
        assert_eq!(local.len(), 2);
    }

    #[test]
    fn opencode_models_travel_without_their_token_and_never_ask_for_one() {
        let dir = std::env::temp_dir().join(format!("patchbay-bundle-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let _dirs = config::use_test_dirs(&dir, None);
        let model: LocalModel = serde_json::from_value(serde_json::json!({
            "id": "lan", "name": "LAN", "adapter": "opencode", "contextWindow": 32000,
            "baseUrl": "http://localhost:1234/v1", "model": "m", "authToken": "secret"
        }))
        .unwrap();
        config::update(|config| {
            config.local_models = vec![model.clone()];
            Ok(())
        })
        .unwrap();
        let text = serde_json::to_string(&export(Map::new()).unwrap()).unwrap();
        assert!(!text.contains("secret"));
        let back = parse(text.as_bytes()).unwrap().local_models;
        assert_eq!(
            back,
            vec![LocalModel {
                auth_token: None,
                ..model.clone()
            }]
        );
        let mut local = vec![model.clone()];
        assert!(merge_local_models(&mut local, back.clone()).is_empty());
        assert_eq!(local, vec![model]);
        let mut elsewhere = Vec::new();
        assert!(merge_local_models(&mut elsewhere, back).is_empty());
        assert_eq!(elsewhere.len(), 1);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn legacy_workflow_setting_is_ignored_on_import() {
        let old = parse(br#"{"format":"patchbay-settings","version":1,"exportedAt":"","agentProfiles":[],"settings":{"chatWorkflow":true,"readOnlyLead":true}}"#).unwrap();
        let settings = portable_settings(old.settings);
        assert!(!settings.contains_key("chatWorkflow"));
        assert_eq!(settings["readOnlyLead"], true);
    }

    #[test]
    fn older_bundles_without_local_models_still_parse() {
        let old = parse(
            br#"{"format":"patchbay-settings","version":1,"exportedAt":"","agentProfiles":[]}"#,
        )
        .unwrap();
        assert!(old.local_models.is_empty() && old.devices.is_empty());
        let mut with = bundle(Map::new(), navigation::EditorPreferences::default(), vec![]);
        with.local_models = serde_json::from_value(serde_json::json!([{
            "id": "lm", "name": "LM", "adapter": "codex",
            "baseUrl": "http://localhost:1234/v1", "model": "m", "contextWindow": 128000
        }]))
        .unwrap();
        let back = parse(serde_json::to_string(&with).unwrap().as_bytes()).unwrap();
        assert_eq!(back.local_models[0].context_window, Some(128_000));
    }
}
