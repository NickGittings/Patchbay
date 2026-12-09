//! Devices are terminal presets you can add to any component. Built-ins use the
//! same manifest format as custom presets in `config.json`.

use crate::model::{BUILTIN_SOURCE, TerminalKind};
use anyhow::Result;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceManifest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub adapter: Option<crate::adapters::Adapter>,
    pub id: String,
    pub name: String,
    #[serde(default = "default_category")]
    pub category: String,
    #[serde(default)]
    pub description: Option<String>,
    /// Empty for an interactive shell.
    #[serde(default)]
    pub command: String,
    #[serde(default)]
    pub kind: TerminalKind,
    /// Copied to the terminal's `readyWhen`.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub ready_when: String,
    /// "builtin", "extension:<id>", "user", "local" or "profile"; filled in on load.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub source: String,
}

fn default_category() -> String {
    "Custom".into()
}

const BUILTIN: &[&str] = &[
    include_str!("../../../devices/shell.device.json"),
    include_str!("../../../devices/claude.device.json"),
    include_str!("../../../devices/codex.device.json"),
    include_str!("../../../devices/antigravity.device.json"),
    include_str!("../../../devices/muse.device.json"),
    include_str!("../../../devices/lazygit.device.json"),
];

/// Whether `id` names a built-in device.
#[must_use]
pub fn is_builtin(id: &str) -> bool {
    builtins().iter().any(|d| d.id == id)
}

fn builtins() -> Vec<DeviceManifest> {
    BUILTIN
        .iter()
        .filter_map(|s| serde_json::from_str::<DeviceManifest>(s).ok())
        .map(|mut d| {
            d.source = BUILTIN_SOURCE.into();
            d
        })
        .collect()
}

/// Built-in devices, enabled extension devices, then the local models and custom presets in
/// `config.json`. Later sources override earlier devices with the same id. A `config.json`
/// that can't be read leaves out only its own presets.
#[must_use]
pub fn load_devices(registry: &crate::extensions::Registry) -> Vec<DeviceManifest> {
    let config = crate::config::load()
        .inspect_err(|e| eprintln!("patchbay: {e:#}"))
        .ok();
    load_from(registry, config.as_ref())
}

fn load_from(
    registry: &crate::extensions::Registry,
    config: Option<&crate::config::Config>,
) -> Vec<DeviceManifest> {
    let mut devices = builtins();
    let configured = config.map_or_else(Vec::new, |c| {
        let mut presets = crate::local_models::devices(&c.local_models);
        presets.extend(c.user_devices());
        presets
    });
    for device in registry.devices().into_iter().chain(configured) {
        devices.retain(|d| d.id != device.id);
        devices.push(device);
    }
    devices
}

/// Add or replace a custom preset in `config.json`.
///
/// # Errors
/// Fails if the id is invalid or taken by a local model, or the config can't be written.
pub fn save_device(device: &DeviceManifest) -> Result<()> {
    anyhow::ensure!(!device.name.trim().is_empty(), "Enter a preset name");
    crate::config::update(|config| {
        let mut device = device.clone();
        device.source.clear();
        match config.devices.iter_mut().find(|d| d.id == device.id) {
            // Presets migrated from older files keep whatever id they had.
            Some(existing) => *existing = device,
            None => {
                anyhow::ensure!(
                    crate::local_models::valid_id(&device.id),
                    "Preset ids use lowercase letters, digits and dashes"
                );
                anyhow::ensure!(
                    !is_builtin(&device.id),
                    "The id {} belongs to a built-in preset",
                    device.id
                );
                config.devices.push(device);
            }
        }
        Ok(())
    })
}

/// Remove a custom preset from `config.json`. Terminals linked to it keep their stored command.
///
/// # Errors
/// Fails if there is no such preset or the config can't be written.
pub fn remove_device(id: &str) -> Result<()> {
    crate::config::update(|config| {
        let before = config.devices.len();
        config.devices.retain(|d| d.id != id);
        anyhow::ensure!(config.devices.len() < before, "No custom preset {id}");
        Ok(())
    })
}

#[cfg(test)]
mod tests {
    #[test]
    fn precedence_is_builtin_extension_config() {
        let dir = std::env::temp_dir().join(format!(
            "patchbay-device-precedence-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let device: super::DeviceManifest =
            serde_json::from_str(r#"{"id":"shell","name":"Extension shell","command":"ext"}"#)
                .unwrap();
        let mut manifest = crate::extensions::ExtensionManifest::default();
        manifest.contributes.devices.push(device);
        let registry = crate::extensions::Registry {
            extensions: vec![crate::extensions::Extension {
                id: "acme.test".into(),
                dir: dir.clone(),
                manifest,
                enabled: true,
                errors: vec![],
                approved_hosts: vec![],
                approval: None,
                approval_digest: None,
            }],
            errors: vec![],
        };
        let devices = super::load_from(&registry, None);
        assert_eq!(
            devices.iter().find(|d| d.id == "shell").unwrap().command,
            "ext"
        );
        let config: crate::config::Config = serde_json::from_value(serde_json::json!({
            "devices": [{"id": "shell", "name": "User shell", "command": "user"}],
            "localModels": [{"id": "lm", "name": "LM", "adapter": "claude",
                "baseUrl": "http://localhost:1234", "model": "m"},
                {"id": "old", "name": "Old", "adapter": "claude",
                "baseUrl": "http://localhost:1234", "model": "m", "archived": true}],
        }))
        .unwrap();
        let devices = super::load_from(&registry, Some(&config));
        let shell = devices.iter().find(|d| d.id == "shell").unwrap();
        assert_eq!(shell.command, "user");
        assert_eq!(shell.source, "user");
        assert_eq!(
            devices.iter().find(|d| d.id == "lm").unwrap().source,
            "local"
        );
        assert!(devices.iter().all(|d| d.id != "old"));
        assert!(
            devices
                .iter()
                .any(|d| d.id != "shell" && d.source == "builtin")
        );
        assert!(super::is_builtin("claude") && !super::is_builtin("lm"));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn builtins_parse() {
        for s in super::BUILTIN {
            serde_json::from_str::<super::DeviceManifest>(s).expect(s);
        }
    }
}
