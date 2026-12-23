//! Agents that run a model from a local server (LM Studio, Ollama and the like) through Claude
//! Code, Codex or `OpenCode`. They live in `config.json` and their launch command is generated at spawn,
//! so editing one (its context window, say) reaches every terminal linked to it.
use crate::adapters::Adapter;
use anyhow::{Result, ensure};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::Path;

/// Leads every generated command, so a session can tell it runs a local model.
pub const MARKER: &str = "PATCHBAY_LOCAL_MODEL=";
/// Wire protocols Codex speaks to a provider.
pub const WIRE_APIS: &[&str] = &["responses", "chat"];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalModel {
    pub id: String,
    pub name: String,
    pub adapter: Adapter,
    /// The server root for Claude (`http://host:1234`), `/v1` for Codex and `OpenCode`.
    pub base_url: String,
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_window: Option<u64>,
    /// The program to run; empty means the adapter's own (`claude`, `codex` or `opencode`).
    #[serde(default)]
    pub executable: String,
    /// A token the server expects. Local servers rarely check it, so it is stored as is.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auth_token: Option<String>,
    /// An environment variable holding the token instead.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credential_env: Option<String>,
    /// Codex only: `responses` or `chat`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wire_api: Option<String>,
    /// The device command this model was migrated from, so terminals that still hold a copy
    /// of it launch this model's current command instead.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub legacy_command: Option<String>,
    #[serde(default)]
    pub archived: bool,
}

/// Lowercase letters, digits and dashes, not starting with a dash.
#[must_use]
pub fn valid_id(id: &str) -> bool {
    id.bytes().next().is_some_and(|c| c != b'-')
        && id
            .bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
}

pub(crate) fn valid_variable(name: &str) -> bool {
    !name.is_empty()
        && name
            .bytes()
            .enumerate()
            .all(|(i, c)| c == b'_' || c.is_ascii_alphabetic() || (i > 0 && c.is_ascii_digit()))
}

impl LocalModel {
    /// The program the command runs.
    #[must_use]
    pub fn program(&self) -> &str {
        match self.executable.trim() {
            "" => match self.adapter {
                Adapter::Claude => "claude",
                Adapter::Codex => "codex",
                Adapter::Antigravity => "agy",
                Adapter::Muse => "muse",
                Adapter::OpenCode => "opencode",
            },
            executable => executable,
        }
    }

    /// Check the fields a launch needs. Ids are checked against the rest of the config by
    /// `config::validate`.
    ///
    /// # Errors
    /// Names the first field that is missing or invalid.
    pub fn validate(&self) -> Result<()> {
        ensure!(
            valid_id(&self.id),
            "Local model ids use lowercase letters, digits and dashes"
        );
        ensure!(
            !self.id.starts_with(crate::profiles::PRESET_PREFIX),
            "Local model ids can't start with profile-"
        );
        ensure!(
            matches!(
                self.adapter,
                Adapter::Claude | Adapter::Codex | Adapter::OpenCode
            ),
            "Local models run through Claude Code, Codex or OpenCode"
        );
        ensure!(!self.name.trim().is_empty(), "Enter a name");
        ensure!(!self.model.trim().is_empty(), "Enter a model");
        let url = self.base_url.trim();
        ensure!(
            (url.starts_with("http://") || url.starts_with("https://"))
                && !url.chars().any(char::is_whitespace),
            "Enter a server URL starting with http:// or https://"
        );
        ensure!(
            self.context_window.is_none_or(|n| n > 0),
            "The context window must be a positive number of tokens"
        );
        if let Some(name) = &self.credential_env {
            ensure!(
                valid_variable(name),
                "Invalid token environment variable: {name}"
            );
        }
        if let Some(wire) = &self.wire_api {
            ensure!(
                self.adapter == Adapter::Codex,
                "Only Codex models use a wire API"
            );
            ensure!(
                WIRE_APIS.contains(&wire.as_str()),
                "The wire API is responses or chat"
            );
        }
        Ok(())
    }

    /// The command a terminal runs, generated from the current settings.
    #[must_use]
    pub fn command(&self) -> String {
        let model = word(&self.model);
        let mut parts = vec![format!("{MARKER}{}", self.id)];
        match self.adapter {
            Adapter::Claude => {
                parts.push(format!("ANTHROPIC_BASE_URL={}", word(self.base_url.trim())));
                // A token from the environment is set at spawn (`launch_env`), so it never
                // enters the command.
                if self.credential_env.is_none() {
                    parts.push(format!(
                        "ANTHROPIC_AUTH_TOKEN={}",
                        word(self.auth_token.as_deref().unwrap_or("local"))
                    ));
                }
                parts.push("ANTHROPIC_API_KEY=".into());
                for alias in ["OPUS", "SONNET", "HAIKU"] {
                    parts.push(format!("ANTHROPIC_DEFAULT_{alias}_MODEL={model}"));
                }
                parts.push(format!("CLAUDE_CODE_SUBAGENT_MODEL={model}"));
                if let Some(n) = self.context_window {
                    parts.push(format!("CLAUDE_CODE_MAX_CONTEXT_TOKENS={n}"));
                }
                parts.push(word(self.program()));
                parts.push(format!("--model {model}"));
            }
            Adapter::Codex => {
                let provider = format!("pb-{}", self.id);
                parts.push(word(self.program()));
                parts.push(format!("-c model_provider={provider}"));
                let mut settings = vec![
                    ("name", self.name.trim()),
                    ("base_url", self.base_url.trim()),
                ];
                if let Some(wire) = &self.wire_api {
                    settings.push(("wire_api", wire));
                }
                if let Some(env) = &self.credential_env {
                    settings.push(("env_key", env));
                }
                for (key, value) in settings {
                    parts.push(format!(
                        "-c {}",
                        word(&format!(
                            "model_providers.{provider}.{key}={}",
                            toml_edit::Value::from(value)
                        ))
                    ));
                }
                if let Some(n) = self.context_window {
                    parts.push(format!("-c model_context_window={n}"));
                }
                parts.push(format!("-m {model}"));
            }
            // The rest of its configuration is set at spawn (`opencode::launch_env`).
            Adapter::OpenCode => {
                parts.push(format!(
                    "{}={}",
                    crate::opencode::URL_ENV,
                    word(self.base_url.trim())
                ));
                if let Some(n) = self.context_window {
                    parts.push(format!("{}={n}", crate::opencode::CONTEXT_ENV));
                }
                parts.push(word(self.program()));
                parts.push(format!(
                    "--model {}",
                    word(&crate::opencode::model_argument(&self.id, &self.model))
                ));
            }
            // Rejected by `validate`; never generated for a launch.
            Adapter::Antigravity | Adapter::Muse => {
                parts.push(word(self.program()));
                parts.push(format!("--model {model}"));
            }
        }
        parts.join(" ")
    }

    /// The model as a terminal preset.
    #[must_use]
    pub fn device(&self) -> crate::devices::DeviceManifest {
        crate::devices::DeviceManifest {
            id: self.id.clone(),
            name: self.name.clone(),
            category: "Agents".into(),
            description: Some(format!(
                "{} running {} from {}",
                match self.adapter {
                    Adapter::Claude => "Claude Code",
                    Adapter::Codex => "Codex",
                    Adapter::Antigravity => "Antigravity",
                    Adapter::Muse => "Muse Code",
                    Adapter::OpenCode => "OpenCode",
                },
                self.model,
                self.base_url
            )),
            command: self.command(),
            kind: crate::TerminalKind::Agent,
            adapter: Some(self.adapter),
            ready_when: String::new(),
            source: LOCAL_SOURCE.into(),
        }
    }
}

/// `DeviceManifest::source` of a local model preset.
pub const LOCAL_SOURCE: &str = "local";

/// Presets for the models that aren't archived.
#[must_use]
pub fn devices(models: &[LocalModel]) -> Vec<crate::devices::DeviceManifest> {
    models
        .iter()
        .filter(|m| !m.archived)
        .map(LocalModel::device)
        .collect()
}

/// A word the shell passes through unchanged, quoted only when it needs to be.
fn word(value: &str) -> String {
    if !value.is_empty()
        && value
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"_-./:@%+,=".contains(&c))
    {
        value.to_owned()
    } else {
        crate::context::quote_argument(value)
    }
}

/// The local model id a command was generated for.
#[must_use]
pub fn marker(command: &str) -> Option<String> {
    let words = crate::context::launch_words(command)?;
    let (index, _) = crate::context::launch_program(command)?;
    marker_in(&words[..index])
}

pub(crate) fn marker_in(prefix: &[String]) -> Option<String> {
    prefix
        .iter()
        .find_map(|w| w.strip_prefix(MARKER))
        .filter(|id| valid_id(id))
        .map(str::to_owned)
}

// Identify generated launches even when the executable has a custom name.
pub(crate) fn launch_adapter(words: &[String], program: usize) -> Option<Adapter> {
    let id = marker_in(&words[..program])?;
    if words[..program]
        .iter()
        .any(|word| word.starts_with("ANTHROPIC_BASE_URL="))
    {
        return Some(Adapter::Claude);
    }
    let provider = format!("pb-{id}");
    let overrides = crate::codex::overrides(&words[program + 1..]);
    overrides
        .iter()
        .rev()
        .find_map(|raw| {
            let (key, value) = raw.strip_prefix('=').unwrap_or(raw).split_once('=')?;
            (key.trim() == "model_provider").then(|| value.trim())
        })
        .is_some_and(|value| {
            value == provider
                || value == format!(r#""{provider}""#)
                || value == format!("'{provider}'")
        })
        .then_some(Adapter::Codex)
}

/// `command` as its local model generates it now, or unchanged when it isn't one's. For checks
/// made before a launch, which resolves its terminal the same way.
#[must_use]
pub fn current_command(command: &str) -> String {
    marker(command)
        .and_then(|id| {
            let models = crate::config::peek().ok()?.local_models;
            Some(models.iter().find(|m| m.id == id)?.command())
        })
        .unwrap_or_else(|| command.to_owned())
}

/// Environment a local model command needs at spawn that its command can't carry: a token
/// read from the named variable, for Claude. Codex reads `env_key` itself.
///
/// # Errors
/// Fails if the model's token variable isn't set.
pub fn launch_env(command: &str) -> Result<BTreeMap<String, String>> {
    let Some(id) = marker(command) else {
        return Ok(BTreeMap::new());
    };
    let Ok(config) = crate::config::peek() else {
        return Ok(BTreeMap::new());
    };
    let Some(model) = config.local_models.iter().find(|m| m.id == id) else {
        return Ok(BTreeMap::new());
    };
    let (Adapter::Claude, Some(name)) = (model.adapter, &model.credential_env) else {
        return Ok(BTreeMap::new());
    };
    let value = variable_token(name, model)?;
    Ok(BTreeMap::from([("ANTHROPIC_AUTH_TOKEN".into(), value)]))
}

fn variable_token(name: &str, model: &LocalModel) -> Result<String> {
    std::env::var(name).map_err(|_| {
        anyhow::anyhow!(
            "Set {name} in the session service environment and restart the helper, for {}",
            model.name
        )
    })
}

/// The token local model `id` sends its server, if it has one. For `OpenCode`, whose command
/// never carries it.
///
/// # Errors
/// Fails if the model's token variable isn't set.
pub(crate) fn token(id: &str) -> Result<Option<String>> {
    let Ok(config) = crate::config::peek() else {
        return Ok(None);
    };
    let Some(model) = config.local_models.iter().find(|m| m.id == id) else {
        return Ok(None);
    };
    match &model.credential_env {
        Some(name) => variable_token(name, model).map(Some),
        None => Ok(model.auth_token.clone().filter(|t| !t.is_empty())),
    }
}

const CLAUDE_VARIABLES: &[&str] = &[
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_DEFAULT_OPUS_MODEL",
    "ANTHROPIC_DEFAULT_SONNET_MODEL",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL",
    "CLAUDE_CODE_SUBAGENT_MODEL",
    "CLAUDE_CODE_MAX_CONTEXT_TOKENS",
];

fn program_name(program: &str) -> String {
    let name = program.rsplit(['/', '\\']).next().unwrap_or(program);
    let lower = name.to_ascii_lowercase();
    [".exe", ".cmd", ".bat"]
        .iter()
        .find_map(|ext| lower.strip_suffix(ext))
        .unwrap_or(&lower)
        .to_owned()
}

/// A local model equivalent to a device command written by hand, or `None` when the command
/// does anything else. Claude: only the known variables, then `claude --model M`. Codex:
/// `codex -c model_provider=X [-c model_context_window=N] -m M`, with provider `X` read from
/// Codex's `config.toml` in `codex_home`.
#[must_use]
pub fn from_command(
    id: &str,
    name: &str,
    command: &str,
    codex_home: Option<&Path>,
) -> Option<LocalModel> {
    let words = crate::context::launch_words(command)?;
    let (index, _) = crate::context::launch_program(command)?;
    if words.first().is_some_and(|w| w == "env") {
        return None;
    }
    let program = &words[index];
    let args = &words[index + 1..];
    let base = LocalModel {
        id: id.into(),
        name: name.into(),
        adapter: Adapter::Claude,
        base_url: String::new(),
        model: String::new(),
        context_window: None,
        executable: program.clone(),
        auth_token: None,
        credential_env: None,
        wire_api: None,
        legacy_command: Some(command.into()),
        archived: false,
    };
    let model = match program_name(program).as_str() {
        "claude" => {
            let mut vars = BTreeMap::new();
            for w in &words[..index] {
                let (key, value) = w.split_once('=')?;
                if !CLAUDE_VARIABLES.contains(&key) {
                    return None;
                }
                vars.insert(key, value);
            }
            let model = match args {
                [flag, model] if flag == "--model" => model.clone(),
                [] => (*vars.get("ANTHROPIC_DEFAULT_SONNET_MODEL")?).to_owned(),
                _ => return None,
            };
            // A generated command uses one model throughout and no API key; anything else
            // would change what the terminal runs.
            let one_model = [
                "ANTHROPIC_DEFAULT_OPUS_MODEL",
                "ANTHROPIC_DEFAULT_SONNET_MODEL",
                "ANTHROPIC_DEFAULT_HAIKU_MODEL",
                "CLAUDE_CODE_SUBAGENT_MODEL",
            ]
            .iter()
            .all(|key| vars.get(key).is_none_or(|v| *v == model));
            if !one_model || vars.get("ANTHROPIC_API_KEY").is_some_and(|v| !v.is_empty()) {
                return None;
            }
            LocalModel {
                base_url: (*vars.get("ANTHROPIC_BASE_URL")?).to_owned(),
                auth_token: vars
                    .get("ANTHROPIC_AUTH_TOKEN")
                    .filter(|t| !t.is_empty())
                    .map(|t| (*t).to_owned()),
                context_window: match vars.get("CLAUDE_CODE_MAX_CONTEXT_TOKENS") {
                    Some(n) => Some(n.parse().ok()?),
                    None => None,
                },
                model,
                ..base
            }
        }
        "codex" => {
            if index != 0 {
                return None;
            }
            let mut provider = None;
            let mut model = None;
            let mut context_window = None;
            let mut rest = args.iter();
            while let Some(arg) = rest.next() {
                match arg.as_str() {
                    "-c" | "--config" => {
                        let (key, value) = rest.next()?.split_once('=')?;
                        let value = value.trim().trim_matches('"');
                        match key.trim() {
                            "model_provider" => provider = Some(value.to_owned()),
                            "model_context_window" => context_window = Some(value.parse().ok()?),
                            _ => return None,
                        }
                    }
                    "-m" | "--model" => model = Some(rest.next()?.clone()),
                    _ => return None,
                }
            }
            let provider = provider?;
            let file = std::fs::read_to_string(codex_home?.join("config.toml")).ok()?;
            let document = file.parse::<toml_edit::DocumentMut>().ok()?;
            let table = document
                .get("model_providers")?
                .get(&provider)?
                .as_table_like()?;
            // Only a provider whose every setting the generated command carries.
            if table
                .iter()
                .any(|(key, _)| !["name", "base_url", "wire_api", "env_key"].contains(&key))
            {
                return None;
            }
            let text = |key: &str| -> Option<Option<String>> {
                match table.get(key) {
                    None => Some(None),
                    Some(v) => v.as_str().map(|s| Some(s.to_owned())),
                }
            };
            let wire_api = text("wire_api")?;
            if wire_api.as_deref().is_some_and(|w| !WIRE_APIS.contains(&w)) {
                return None;
            }
            let credential_env = text("env_key")?;
            if credential_env
                .as_deref()
                .is_some_and(|e| !valid_variable(e))
            {
                return None;
            }
            LocalModel {
                adapter: Adapter::Codex,
                base_url: text("base_url")??,
                wire_api,
                credential_env,
                model: model?,
                context_window,
                ..base
            }
        }
        _ => return None,
    };
    let model = LocalModel {
        // The adapter's own program is left implicit.
        executable: if program_name(&model.executable) == program_name(model.program())
            && !model.executable.contains(['/', '\\'])
        {
            String::new()
        } else {
            model.executable
        },
        ..model
    };
    model.validate().ok()?;
    Some(model)
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    pub(crate) const CLAUDE_LEGACY: &str = "CLAUDE_CODE_MAX_CONTEXT_TOKENS=64000 ANTHROPIC_BASE_URL=http://192.168.0.131:1234 ANTHROPIC_AUTH_TOKEN=lmstudio ANTHROPIC_DEFAULT_OPUS_MODEL=openai/gpt-oss-20b ANTHROPIC_DEFAULT_SONNET_MODEL=openai/gpt-oss-20b ANTHROPIC_DEFAULT_HAIKU_MODEL=openai/gpt-oss-20b CLAUDE_CODE_SUBAGENT_MODEL=openai/gpt-oss-20b claude --model openai/gpt-oss-20b";

    fn claude() -> LocalModel {
        from_command("claude-lmstudio", "Claude (LM Studio)", CLAUDE_LEGACY, None).unwrap()
    }

    #[test]
    fn a_hand_written_claude_command_becomes_a_local_model() {
        let model = claude();
        assert_eq!(model.adapter, Adapter::Claude);
        assert_eq!(model.base_url, "http://192.168.0.131:1234");
        assert_eq!(model.model, "openai/gpt-oss-20b");
        assert_eq!(model.context_window, Some(64000));
        assert_eq!(model.auth_token.as_deref(), Some("lmstudio"));
        assert!(model.executable.is_empty());
        assert_eq!(model.legacy_command.as_deref(), Some(CLAUDE_LEGACY));
    }

    #[test]
    fn claude_command_carries_the_context_window() {
        let mut model = claude();
        model.context_window = Some(128_000);
        assert_eq!(
            model.command(),
            "PATCHBAY_LOCAL_MODEL=claude-lmstudio ANTHROPIC_BASE_URL=http://192.168.0.131:1234 \
             ANTHROPIC_AUTH_TOKEN=lmstudio ANTHROPIC_API_KEY= \
             ANTHROPIC_DEFAULT_OPUS_MODEL=openai/gpt-oss-20b \
             ANTHROPIC_DEFAULT_SONNET_MODEL=openai/gpt-oss-20b \
             ANTHROPIC_DEFAULT_HAIKU_MODEL=openai/gpt-oss-20b \
             CLAUDE_CODE_SUBAGENT_MODEL=openai/gpt-oss-20b CLAUDE_CODE_MAX_CONTEXT_TOKENS=128000 \
             claude --model openai/gpt-oss-20b"
        );
        assert_eq!(marker(&model.command()).as_deref(), Some("claude-lmstudio"));
        assert_eq!(
            crate::context::command_provider(&model.command()),
            Some(Adapter::Claude)
        );
    }

    #[test]
    fn codex_command_defines_its_provider_inline() {
        let home = std::env::temp_dir().join(format!("patchbay-codex-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&home).unwrap();
        std::fs::write(
            home.join("config.toml"),
            "[model_providers.lmstudio-lan]\nname = \"LM Studio (LAN)\"\nbase_url = \"http://192.168.0.131:1234/v1\"\nwire_api = \"responses\"\n",
        )
        .unwrap();
        let legacy = "codex -c model_provider=lmstudio-lan -m openai/gpt-oss-20b";
        let mut model = from_command("codex-lmstudio", "Codex", legacy, Some(&home)).unwrap();
        std::fs::remove_dir_all(&home).unwrap();
        assert_eq!(model.adapter, Adapter::Codex);
        assert_eq!(model.base_url, "http://192.168.0.131:1234/v1");
        assert_eq!(model.wire_api.as_deref(), Some("responses"));
        assert_eq!(model.context_window, None);
        // A provider with settings the command can't carry stays a preset.
        let headers = home.with_extension("headers");
        std::fs::create_dir_all(&headers).unwrap();
        std::fs::write(
            headers.join("config.toml"),
            "[model_providers.lmstudio-lan]\nbase_url = \"http://h/v1\"\nhttp_headers = { X-Key = \"k\" }\n",
        )
        .unwrap();
        assert!(from_command("x", "X", legacy, Some(&headers)).is_none());
        std::fs::remove_dir_all(&headers).unwrap();
        model.context_window = Some(128_000);
        assert_eq!(
            model.command(),
            "PATCHBAY_LOCAL_MODEL=codex-lmstudio codex -c model_provider=pb-codex-lmstudio \
             -c 'model_providers.pb-codex-lmstudio.name=\"Codex\"' \
             -c 'model_providers.pb-codex-lmstudio.base_url=\"http://192.168.0.131:1234/v1\"' \
             -c 'model_providers.pb-codex-lmstudio.wire_api=\"responses\"' \
             -c model_context_window=128000 -m openai/gpt-oss-20b"
        );
        assert_eq!(marker(&model.command()).as_deref(), Some("codex-lmstudio"));
        assert_eq!(
            crate::context::command_provider(&model.command()),
            Some(Adapter::Codex)
        );
    }

    #[test]
    fn opencode_command_names_its_server_and_never_its_token() {
        let mut model = claude();
        model.id = "lan".into();
        model.adapter = Adapter::OpenCode;
        model.base_url = "http://192.168.0.131:1234/v1".into();
        model.auth_token = Some("secret".into());
        model.validate().unwrap();
        assert_eq!(
            model.command(),
            "PATCHBAY_LOCAL_MODEL=lan PATCHBAY_OPENCODE_URL=http://192.168.0.131:1234/v1 \
             PATCHBAY_OPENCODE_CONTEXT=64000 opencode --model pb-lan/openai/gpt-oss-20b"
        );
        assert_eq!(marker(&model.command()).as_deref(), Some("lan"));
        assert_eq!(
            crate::adapters::command_model(&model.command()).as_deref(),
            Some("openai/gpt-oss-20b")
        );
        assert!(crate::adapters::with_model(&model.command(), Adapter::OpenCode, "m").is_err());
        assert!(
            model
                .device()
                .description
                .unwrap()
                .starts_with("OpenCode running")
        );
        model.wire_api = Some("chat".into());
        assert!(model.validate().is_err());
    }

    #[test]
    fn other_commands_stay_devices() {
        for command in [
            "claude",
            "claude --dangerously-skip-permissions",
            "FOO=1 ANTHROPIC_BASE_URL=http://x claude --model m",
            "ANTHROPIC_BASE_URL=http://x claude --model m && echo",
            "npm run dev",
            "codex -m gpt-5",
            "codex -c model_provider=missing -m m",
            // Different models per alias, or a real API key, aren't one local model.
            "ANTHROPIC_BASE_URL=http://x ANTHROPIC_DEFAULT_HAIKU_MODEL=small claude --model big",
            "ANTHROPIC_BASE_URL=http://x ANTHROPIC_API_KEY=sk-1 claude --model m",
        ] {
            assert!(from_command("x", "X", command, None).is_none(), "{command}");
        }
    }

    #[test]
    fn validation_names_the_bad_field() {
        let mut model = claude();
        model.id = "Bad Id".into();
        assert!(model.validate().is_err());
        model.id = "profile-x".into();
        assert!(model.validate().is_err());
        let mut model = claude();
        model.base_url = "192.168.0.1".into();
        assert!(model.validate().is_err());
        let mut model = claude();
        model.wire_api = Some("responses".into());
        assert!(model.validate().is_err());
        let mut model = claude();
        model.context_window = Some(0);
        assert!(model.validate().is_err());
    }
}
