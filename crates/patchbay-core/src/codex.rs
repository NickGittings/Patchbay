//! Per-invocation command networking. No user configuration is written.
use anyhow::{Context, Result, anyhow, ensure};
use std::path::{Path, PathBuf};
use toml::{Table, Value};

pub(crate) const EVENT_MSG: &str = "event_msg";
pub(crate) const TOKEN_COUNT: &str = "token_count";

#[derive(Default)]
struct Denies {
    features: Table,
    profiles: std::collections::BTreeMap<String, Table>,
}

pub(crate) struct LaunchOptions {
    pub command: String,
    pub config: Vec<String>,
}

pub(crate) const BYPASS: &str = "--dangerously-bypass-approvals-and-sandbox";
pub(crate) const YOLO: &str = "--yolo";
pub(crate) const NETWORK_PROXY: &str = "network_proxy";

/// Native review and auto-approval both replace preset permission flags.
pub(crate) fn permission_flag(arg: &str) -> bool {
    matches!(
        arg.split('=').next().unwrap_or(arg),
        "--sandbox"
            | "--ask-for-approval"
            | "--full-auto"
            | "--approve-for-me"
            | BYPASS
            | YOLO
            | "--add-dir"
    ) || arg.starts_with("-s")
        || arg.starts_with("-a")
}

/// Codex decides which layers are trusted. Only denies from inactive layers may
/// affect the generated overrides; their allowances and permission selections
/// must never become active merely because Patchbay read them.
pub(crate) fn launch_options(command: &str, cwd: &Path, dirs: &[PathBuf]) -> Result<LaunchOptions> {
    let words = crate::context::launch_words(command).context("Unsupported Codex command")?;
    let (program, _) = crate::context::launch_program(command).context("Missing Codex program")?;
    let args = &words[program + 1..];
    ensure!(
        !args.iter().any(|arg| matches!(arg.as_str(), BYPASS | YOLO)),
        "Codex sandbox bypass cannot enforce scoped command networking"
    );
    ensure!(
        !words[..program]
            .iter()
            .any(|word| matches!(word.as_str(), "-u" | "-i" | "--ignore-environment")),
        "Cannot resolve Codex configuration with an environment-clearing command prefix safely"
    );
    ensure!(
        !args
            .iter()
            .any(|arg| arg == "--remote" || arg.starts_with("--remote=")),
        "Scoped networking must be configured on the remote Codex server"
    );
    ensure!(
        !args.iter().enumerate().any(|(index, arg)| {
            let value = if matches!(arg.as_str(), "--enable" | "--disable") {
                Some(args.get(index + 1).map_or("", String::as_str))
            } else {
                arg.strip_prefix("--enable=")
                    .or_else(|| arg.strip_prefix("--disable="))
            };
            value.is_some_and(|value| {
                value.split(',').any(|feature| {
                    feature == NETWORK_PROXY
                        || feature.is_empty()
                        || !feature
                            .chars()
                            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'))
                })
            })
        }),
        "Use literal feature names and a network_proxy configuration table to preserve destination rules; unresolved feature toggles cannot safely enable networking"
    );
    ensure!(
        option(args, "-C", "--cd").is_none(),
        "Scoped networking cannot inspect a Codex working-directory override safely; use the Patchbay session's working directory"
    );
    validate_shell_arguments(
        &words,
        &crate::context::launch_raw_words(command).context("Unsupported Codex command")?,
        program,
        cfg!(windows),
    )?;
    let mut config = Table::new();
    let mut denies = Denies::default();
    for raw in overrides(args) {
        let (key, raw) = raw
            .split_once('=')
            .context("Invalid Codex configuration override")?;
        if [
            "features",
            "permissions",
            "default_permissions",
            "sandbox_mode",
            "sandbox_workspace_write",
            "projects",
            "profile",
            "config_server",
            "forced_",
        ]
        .iter()
        .any(|prefix| key.trim().starts_with(prefix))
        {
            ensure!(
                !raw.contains(['$', '%']),
                "Cannot resolve dynamic Codex network configuration safely"
            );
        }
        let value = toml::from_str::<Table>(&format!("v={raw}"))
            .ok()
            .and_then(|mut table| table.remove("v"))
            .unwrap_or_else(|| Value::String(raw.into()));
        let layer: Table = toml::from_str(&format!("{key}={}", inline(&value)))
            .map_err(|_| anyhow!("Cannot resolve Codex configuration override safely"))?;
        collect_denies(&layer, &mut denies);
        merge(&mut config, layer);
    }
    if !cfg!(test) {
        let snapshot = crate::codex_config::inspect(command, cwd)?;
        let base = resolve_layers(&snapshot, None, &mut denies)?;
        let mut profile_config = Table::new();
        if let Some(profile) = option(args, "-p", "--profile").or_else(|| {
            base.get("profile")
                .and_then(Value::as_str)
                .map(str::to_owned)
        }) {
            ensure!(
                !profile.contains(['/', '\\', '$', '%']),
                "Cannot resolve Codex profile safely"
            );
            let legacy = base
                .get("profiles")
                .and_then(|v| v.get(&profile))
                .and_then(Value::as_table);
            if let Some(legacy) = legacy {
                merge(&mut profile_config, legacy.clone());
            }
            let home = profile_home(&snapshot)?;
            let file_loaded = read(
                &home.join(format!("{profile}.config.toml")),
                &mut profile_config,
                &mut denies,
            )?;
            ensure!(
                legacy.is_some() || file_loaded,
                "Selected Codex profile was not found in the probed configuration home"
            );
            ensure!(
                ![
                    "projects",
                    "config_server",
                    "forced_chatgpt_workspace_id",
                    "forced_login_method",
                    "profile"
                ]
                .iter()
                .any(|key| profile_config.contains_key(*key)),
                "This Codex profile changes trust or managed-policy identity; scoped networking requires authoritative profile inspection"
            );
            collect_denies(&profile_config, &mut denies);
        }
        let mut effective = resolve_layers(&snapshot, Some(&profile_config), &mut denies)?;
        merge(&mut effective, config);
        config = effective;
    }
    let sandbox = option(args, "-s", "--sandbox").or_else(|| {
        args.iter()
            .any(|arg| matches!(arg.as_str(), "--approve-for-me" | "--full-auto"))
            .then(|| "workspace-write".into())
    });
    if let Some(mode) = sandbox {
        config.insert("sandbox_mode".into(), Value::String(mode));
    }
    let mut options = network_options(&config, denies)?;
    let (command, dirs) = configured_directories(command, cwd, dirs)?;
    directory_options(&config, &dirs, &mut options)?;
    Ok(LaunchOptions {
        command,
        config: options,
    })
}

/// The TUI cannot apply --add-dir once managed networking has made its effective
/// permissions restricted. Move those roots into the configuration before Codex
/// resolves its sandbox, preserving every other preset argument's shell spelling.
fn configured_directories(
    command: &str,
    cwd: &Path,
    dirs: &[PathBuf],
) -> Result<(String, Vec<PathBuf>)> {
    let words = crate::context::launch_words(command).context("Unsupported Codex command")?;
    let raw = crate::context::launch_raw_words(command).context("Unsupported Codex command")?;
    let (program, _) = crate::context::launch_program(command).context("Missing Codex program")?;
    let mut roots = dirs.to_vec();
    let mut removed = std::collections::HashSet::new();
    let mut index = program + 1;
    while index < words.len() {
        let arg = &words[index];
        let (value, last) = if arg == "--add-dir" {
            (
                words
                    .get(index + 1)
                    .context("Missing Codex directory")?
                    .as_str(),
                index + 1,
            )
        } else if let Some(value) = arg.strip_prefix("--add-dir=") {
            (value, index)
        } else {
            index += if crate::context::codex_option_takes_value(arg) {
                2
            } else {
                1
            };
            continue;
        };
        ensure!(
            !shell_expansion(&raw[last], cfg!(windows))?,
            "Cannot resolve a dynamic Codex additional directory safely"
        );
        let value = if cfg!(windows) {
            value.to_owned()
        } else {
            let decoded = literal_shell_word(&raw[last])?;
            if last == index {
                decoded
                    .strip_prefix("--add-dir=")
                    .context("Invalid Codex directory option")?
                    .to_owned()
            } else {
                decoded
            }
        };
        roots.push(PathBuf::from(value));
        removed.extend(index..=last);
        index = last + 1;
    }
    let mut updated = String::new();
    let mut end = 0;
    for (index, word) in raw.iter().enumerate() {
        let start = end
            + command[end..]
                .find(word)
                .context("Missing Codex argument")?;
        if !removed.contains(&index) {
            updated.push_str(&command[end..start + word.len()]);
        }
        end = start + word.len();
    }
    updated.push_str(&command[end..]);
    let mut canonical = Vec::new();
    for dir in roots {
        let dir = cwd.join(dir);
        let dir = crate::model::launch_dir(&dir.canonicalize().unwrap_or(dir));
        if !canonical.contains(&dir) {
            canonical.push(dir);
        }
    }
    Ok((updated, canonical))
}

/// Decode a POSIX word after shell_expansion has ruled out dynamic values.
/// The command tokenizer deliberately retains some backslashes for inspection;
/// directory configuration needs the literal value the shell would pass instead.
fn literal_shell_word(raw: &str) -> Result<String> {
    let mut value = String::new();
    let mut quote = None;
    let mut chars = raw.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\\' && quote != Some('\'') {
            let next = chars.peek().copied().context("Trailing shell escape")?;
            if quote.is_none() || matches!(next, '$' | '`' | '"' | '\\' | '\n') {
                chars.next();
                if next != '\n' {
                    value.push(next);
                }
            } else {
                value.push(c);
            }
        } else if Some(c) == quote {
            quote = None;
        } else if quote.is_none() && matches!(c, '\'' | '"') {
            quote = Some(c);
        } else {
            value.push(c);
        }
    }
    ensure!(quote.is_none(), "Unclosed shell quote");
    Ok(value)
}

fn directory_options(config: &Table, dirs: &[PathBuf], options: &mut Vec<String>) -> Result<()> {
    if dirs.is_empty() {
        return Ok(());
    }
    if let Some(name) = config.get("default_permissions").and_then(Value::as_str) {
        let name = if name.starts_with(':') {
            "patchbay_loopback"
        } else {
            name
        };
        let mut roots = config
            .get("permissions")
            .and_then(|value| value.get(name))
            .and_then(|value| value.get("workspace_roots"))
            .map(|value| value.as_table().context("Invalid Codex workspace roots"))
            .transpose()?
            .cloned()
            .unwrap_or_default();
        // Workspace roots apply the profile's inherited filesystem restrictions
        // to each added folder, including read-only and denied subpaths.
        for dir in dirs {
            roots.insert(
                dir.to_str().context("Invalid Codex directory")?.into(),
                Value::Boolean(true),
            );
        }
        // Codex splits -c keys at every dot, even inside quotes. Keep paths
        // (notably .git/patchbay/plans) as keys inside an inline table instead.
        options.push(format!(
            "permissions.{name}.workspace_roots={}",
            inline(&Value::Table(roots))
        ));
    } else {
        let mut roots = config
            .get("sandbox_workspace_write")
            .and_then(|value| value.get("writable_roots"))
            .map(|value| value.as_array().context("Invalid Codex writable roots"))
            .transpose()?
            .cloned()
            .unwrap_or_default();
        for dir in dirs {
            let value = Value::String(dir.to_str().context("Invalid Codex directory")?.into());
            if !roots.contains(&value) {
                roots.push(value);
            }
        }
        options.push(format!(
            "sandbox_workspace_write.writable_roots={}",
            inline(&Value::Array(roots))
        ));
    }
    Ok(())
}

fn option(args: &[String], short: &str, long: &str) -> Option<String> {
    let mut found = None;
    let mut args = args.iter();
    while let Some(arg) = args.next() {
        if arg == short || arg == long {
            found = args.next().cloned();
        } else if let Some(value) = arg.strip_prefix(&format!("{long}=")) {
            found = Some(value.into());
        } else if let Some(value) = arg.strip_prefix(short).filter(|value| !value.is_empty()) {
            found = Some(value.into());
        }
    }
    found
}

fn validate_shell_arguments(
    words: &[String],
    raw: &[String],
    program: usize,
    windows: bool,
) -> Result<()> {
    for word in &raw[..=program] {
        shell_expansion(word, windows)?;
    }
    let mut value = false;
    for (word, raw) in words[program + 1..].iter().zip(&raw[program + 1..]) {
        let expanded = shell_expansion(raw, windows)?;
        let flag = word.split_once('=').map_or(word.as_str(), |(flag, _)| flag);
        let inline_value = word.contains('=') && crate::context::codex_option_takes_value(flag)
            || ["-m", "-p", "-c", "-s", "-a", "-C"]
                .iter()
                .any(|prefix| word.starts_with(prefix) && word.len() > 2);
        ensure!(
            value
                || inline_value
                || !word.trim_start_matches(['\\', '\n', '\r']).starts_with('-')
                || !raw.contains('\\'),
            "Cannot resolve escaped Codex option names safely"
        );
        ensure!(
            !expanded || value || inline_value,
            "Cannot resolve dynamic Codex options safely; use fixed option names and quoted scalar option values"
        );
        if value {
            value = false;
        } else {
            value = crate::context::codex_option_takes_value(word);
        }
    }
    Ok(())
}

/// A quoted POSIX scalar remains one argument. Unquoted expansions, arrays,
/// globs, or cmd variable expansion can introduce extra flags after the network
/// overrides, including --disable network_proxy. Never grant networking then.
fn shell_expansion(raw: &str, windows: bool) -> Result<bool> {
    if windows {
        ensure!(
            !raw.contains(['%', '!']),
            "Cannot resolve cmd variable expansion safely for scoped Codex networking"
        );
        return Ok(false);
    }
    let chars = raw.chars().collect::<Vec<_>>();
    let mut quote = None;
    let mut expanded = false;
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if c == '\\' && quote != Some('\'') {
            i += 2;
            continue;
        }
        if Some(c) == quote {
            quote = None;
        } else if quote.is_none() && matches!(c, '\'' | '"') {
            quote = Some(c);
        } else if quote != Some('\'') && c == '$' {
            ensure!(
                quote == Some('"'),
                "Unquoted Codex variable expansion can change the option list; quote scalar option values"
            );
            expanded = true;
            i += 1;
            let braced = chars.get(i) == Some(&'{');
            if braced {
                i += 1;
            }
            let start = i;
            while chars
                .get(i)
                .is_some_and(|c| c.is_ascii_alphanumeric() || *c == '_')
            {
                i += 1;
            }
            ensure!(
                i > start && (!braced || chars.get(i) == Some(&'}')),
                "Only quoted scalar Codex variables can safely receive scoped networking"
            );
            if !braced {
                continue;
            }
        } else if quote != Some('\'') && c == '!' {
            anyhow::bail!("Shell history expansion cannot safely receive scoped Codex networking");
        } else if quote.is_none() {
            ensure!(
                !matches!(c, '*' | '?' | '[' | ']' | '{' | '}' | '^' | '#')
                    && (c != '~' || i == 0 || chars[i - 1] == '='),
                "Shell expansion can change the Codex option list; quote literal arguments"
            );
            expanded |= c == '~';
        }
        i += 1;
    }
    Ok(expanded)
}

fn resolve_layers(
    snapshot: &serde_json::Value,
    profile: Option<&Table>,
    denies: &mut Denies,
) -> Result<Table> {
    // The protocol returns highest precedence first.
    let mut layers = snapshot
        .get("layers")
        .and_then(serde_json::Value::as_array)
        .context("Installed Codex did not provide configuration layers")?
        .iter()
        .rev()
        .collect::<Vec<_>>();
    let insert = if profile.is_some_and(|p| !p.is_empty()) {
        if let Some(user) = layers
            .iter()
            .rposition(|layer| layer["name"]["type"] == "user")
        {
            user + 1
        } else {
            ensure!(
                layers.iter().all(|layer| matches!(
                    layer["name"]["type"].as_str(),
                    Some("system" | "project" | "sessionFlags" | "packagedDefaults")
                )),
                "Cannot resolve Codex profile precedence safely"
            );
            layers
                .iter()
                .position(|layer| {
                    matches!(
                        layer["name"]["type"].as_str(),
                        Some("project" | "sessionFlags")
                    )
                })
                .unwrap_or(layers.len())
        }
    } else {
        layers.len()
    };
    let mut config = Table::new();
    // A sentinel inserts profile defaults even when there are no higher layers.
    layers.push(&serde_json::Value::Null);
    for (index, layer) in layers.into_iter().enumerate() {
        if index == insert
            && let Some(profile) = profile
        {
            merge(&mut config, profile.clone());
        }
        if layer.is_null() {
            continue;
        }
        let table: Table = serde_json::from_value(layer["config"].clone())
            .map_err(|_| anyhow!("Invalid Codex configuration layer metadata"))?;
        collect_denies(&table, denies);
        if layer
            .get("disabledReason")
            .is_none_or(serde_json::Value::is_null)
        {
            merge(&mut config, table);
        }
    }
    Ok(config)
}

fn profile_home(snapshot: &serde_json::Value) -> Result<PathBuf> {
    let file = snapshot
        .get("layers")
        .and_then(serde_json::Value::as_array)
        .and_then(|layers| {
            layers.iter().find(|layer| {
                layer["name"]["type"] == "user"
                    && layer
                        .get("disabledReason")
                        .is_none_or(serde_json::Value::is_null)
            })
        })
        .and_then(|layer| layer["name"]["file"].as_str())
        .context("Installed Codex did not identify its active user configuration home")?;
    let file = Path::new(file);
    ensure!(
        file.is_absolute(),
        "Codex configuration home metadata must be absolute"
    );
    file.parent()
        .map(Path::to_path_buf)
        .context("Invalid Codex user configuration path")
}

pub(crate) fn overrides(args: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    let mut args = args.iter();
    while let Some(arg) = args.next() {
        if matches!(arg.as_str(), "-c" | "--config") {
            if let Some(value) = args.next() {
                out.push(value.clone());
            }
        } else if let Some(value) = arg.strip_prefix("--config=") {
            out.push(value.into());
        } else if let Some(value) = arg.strip_prefix("-c").filter(|value| !value.is_empty()) {
            out.push(value.into());
        }
    }
    out
}

fn read(path: &Path, config: &mut Table, denies: &mut Denies) -> Result<bool> {
    match std::fs::read_to_string(path) {
        Ok(text) => {
            let mut layer = toml::from_str::<Table>(&text)
                .map_err(|_| anyhow!("Cannot parse Codex network policy in {}", path.display()))?;
            if let Some(roots) = layer
                .get_mut("sandbox_workspace_write")
                .and_then(|value| value.get_mut("writable_roots"))
            {
                // File-profile paths belong to the source directory. Once
                // copied into a CLI override, relative paths would use cwd.
                let parent = path.parent().context("Invalid Codex profile path")?;
                for root in roots
                    .as_array_mut()
                    .context("Invalid Codex writable roots")?
                {
                    let value = Path::new(root.as_str().context("Invalid Codex writable root")?);
                    if value.is_relative() {
                        *root = Value::String(
                            parent
                                .join(value)
                                .to_str()
                                .context("Invalid Codex writable root path")?
                                .into(),
                        );
                    }
                }
            }
            collect_denies(&layer, denies);
            merge(config, layer);
            Ok(true)
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error)
            .with_context(|| format!("Cannot read Codex network policy in {}", path.display())),
    }
}

fn merge(target: &mut Table, layer: Table) {
    for (key, value) in layer {
        if let (Some(Value::Table(target)), Value::Table(source)) = (target.get_mut(&key), &value) {
            merge(target, source.clone());
        } else {
            target.insert(key, value);
        }
    }
}

fn collect_denies(config: &Table, denies: &mut Denies) {
    if let Some(domains) = config
        .get("features")
        .and_then(|v| v.get("network_proxy"))
        .and_then(|v| v.get("domains"))
        .and_then(Value::as_table)
    {
        for (host, rule) in domains {
            if rule.as_str() == Some("deny") {
                denies.features.insert(host.clone(), rule.clone());
            }
        }
    }
    if let Some(profiles) = config.get("permissions").and_then(Value::as_table) {
        for (name, profile) in profiles {
            if let Some(domains) = profile
                .get("network")
                .and_then(|v| v.get("domains"))
                .and_then(Value::as_table)
            {
                for (host, rule) in domains {
                    if rule.as_str() == Some("deny") {
                        denies
                            .profiles
                            .entry(name.clone())
                            .or_default()
                            .insert(host.clone(), rule.clone());
                    }
                }
            }
        }
    }
}

fn profile_network(
    config: &Table,
    name: &str,
    selected: &mut std::collections::HashSet<String>,
) -> Result<Table> {
    if name.starts_with(':') {
        return Ok(Table::new());
    }
    ensure!(
        selected.insert(name.into()),
        "Cyclic Codex permission profiles"
    );
    let profile = config
        .get("permissions")
        .and_then(|v| v.get(name))
        .context("Missing Codex permission profile")?;
    let mut network = if let Some(parent) = profile.get("extends").and_then(Value::as_str) {
        profile_network(config, parent, selected)?
    } else {
        Table::new()
    };
    if let Some(current) = profile.get("network") {
        merge(
            &mut network,
            current
                .as_table()
                .context("Invalid Codex profile network configuration")?
                .clone(),
        );
    }
    Ok(network)
}

fn network_options(config: &Table, mut denies: Denies) -> Result<Vec<String>> {
    if let Some(value) = config.get("features").and_then(|v| v.get("network_proxy")) {
        ensure!(
            value.is_bool() || value.is_table(),
            "Invalid Codex network proxy configuration"
        );
    }
    let mut proxy = config
        .get("features")
        .and_then(|v| v.get("network_proxy"))
        .and_then(Value::as_table)
        .cloned()
        .unwrap_or_default();
    proxy.insert("enabled".into(), Value::Boolean(true));
    proxy.insert("enable_socks5".into(), Value::Boolean(true));
    proxy.insert("allow_local_binding".into(), Value::Boolean(false));
    let feature_domains = proxy.contains_key("domains");
    let domains = proxy
        .entry("domains")
        .or_insert_with(|| Value::Table(Table::new()))
        .as_table_mut()
        .context("Invalid Codex network domains")?;
    // Codex's feature-level map can replace the profile's destination map.
    // Preserve that precedence for allowances. Import the profile map only when
    // no feature map replaces it; keep explicit denies from both sources.
    if let Some(name) = config.get("default_permissions").and_then(Value::as_str) {
        let mut selected = std::collections::HashSet::new();
        let network = profile_network(config, name, &mut selected)?;
        if let Some(inherited) = network.get("domains").and_then(Value::as_table) {
            for (host, rule) in inherited {
                if (!feature_domains || rule.as_str() == Some("deny"))
                    && domains.get(host).and_then(Value::as_str) != Some("deny")
                {
                    domains.insert(host.clone(), rule.clone());
                }
            }
        }
        for name in selected {
            if let Some(profile_denies) = denies.profiles.remove(&name) {
                denies.features.extend(profile_denies);
            }
        }
    }
    domains
        .entry("127.0.0.1")
        .or_insert_with(|| Value::String("allow".into()));
    domains.extend(denies.features);
    let mut out = vec![format!(
        "features.network_proxy={}",
        inline(&Value::Table(proxy))
    )];
    match config.get("default_permissions").and_then(Value::as_str) {
        Some(name) if name.starts_with(':') => {
            // A derived profile changes networking only; its filesystem is inherited.
            ensure!(
                matches!(name, ":workspace" | ":read-only"),
                "Codex full-access permissions cannot enforce scoped command networking"
            );
            ensure!(
                config
                    .get("permissions")
                    .and_then(|v| v.get("patchbay_loopback"))
                    .is_none(),
                "Codex permission profile patchbay_loopback already exists"
            );
            out.push(format!(
                "permissions.patchbay_loopback.extends={}",
                inline(&Value::String(name.into()))
            ));
            out.push("permissions.patchbay_loopback.network={enabled=true,enable_socks5=true,allow_local_binding=false}".into());
            out.push("default_permissions=\"patchbay_loopback\"".into());
        }
        Some(name) => {
            ensure!(
                name.chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-'),
                "Cannot safely override this Codex permission profile name"
            );
            let network = config
                .get("permissions")
                .and_then(|v| v.get(name))
                .and_then(|v| v.get("network"));
            ensure!(
                network.is_none_or(Value::is_table),
                "Invalid Codex permission profile network configuration"
            );
            let mut network = network
                .and_then(Value::as_table)
                .cloned()
                .unwrap_or_default();
            network.insert("enabled".into(), Value::Boolean(true));
            network.insert("enable_socks5".into(), Value::Boolean(true));
            network.insert("allow_local_binding".into(), Value::Boolean(false));
            // Override networking only. Never copy or replace filesystem rules.
            ensure!(
                config
                    .get("permissions")
                    .and_then(|v| v.get(name))
                    .is_some(),
                "Missing Codex permission profile"
            );
            out.push(format!(
                "permissions.{name}.network={}",
                inline(&Value::Table(network))
            ));
        }
        None => {
            ensure!(
                config
                    .get("sandbox_mode")
                    .and_then(Value::as_str)
                    .unwrap_or("workspace-write")
                    == "workspace-write",
                "Scoped Codex networking requires workspace-write or a named permission profile; filesystem sandbox was preserved"
            );
            out.push("sandbox_workspace_write.network_access=true".into());
        }
    }
    Ok(out)
}

// TOML inline tables preserve quoted IP keys through Codex's -c parser.
fn inline(value: &Value) -> String {
    match value {
        Value::Table(table) => format!(
            "{{{}}}",
            table
                .iter()
                .map(|(key, value)| format!(
                    "{}={}",
                    crate::context::toml_inert(key),
                    inline(value)
                ))
                .collect::<Vec<_>>()
                .join(",")
        ),
        Value::Array(values) => format!(
            "[{}]",
            values.iter().map(inline).collect::<Vec<_>>().join(",")
        ),
        Value::String(value) => crate::context::toml_inert(value),
        other => other.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn apply(config: &str) -> Table {
        let mut config: Table = toml::from_str(config).unwrap();
        let mut denies = Denies::default();
        collect_denies(&config, &mut denies);
        for option in network_options(&config, denies).unwrap() {
            merge(&mut config, toml::from_str(&option).unwrap());
        }
        config
    }

    #[test]
    fn legacy_networking_keeps_filesystem_approvals_and_destination_rules() {
        let original: Table = toml::from_str(
            r#"
sandbox_mode = "workspace-write"
approval_policy = "on-request"
approvals_reviewer = "auto_review"
[sandbox_workspace_write]
writable_roots = ["/one"]
exclude_slash_tmp = true
[features.network_proxy.domains]
"example.com" = "allow"
"blocked.example" = "deny"
"127.0.0.1" = "deny"
"*" = "deny"
"#,
        )
        .unwrap();
        let updated = apply(&toml::to_string(&original).unwrap());
        for key in ["sandbox_mode", "approval_policy", "approvals_reviewer"] {
            assert_eq!(original[key], updated[key]);
        }
        let workspace = updated["sandbox_workspace_write"].as_table().unwrap();
        assert_eq!(
            workspace["writable_roots"],
            original["sandbox_workspace_write"]["writable_roots"]
        );
        assert_eq!(workspace["exclude_slash_tmp"], Value::Boolean(true));
        assert_eq!(workspace["network_access"], Value::Boolean(true));
        let proxy = &updated["features"]["network_proxy"];
        assert_eq!(
            proxy["domains"],
            original["features"]["network_proxy"]["domains"]
        );
        assert_eq!(proxy["enabled"], Value::Boolean(true));
        assert_eq!(proxy["enable_socks5"], Value::Boolean(true));
        assert_eq!(proxy["allow_local_binding"], Value::Boolean(false));
    }

    #[test]
    fn named_profiles_keep_inheritance_and_filesystem_denies() {
        let original = r#"
default_permissions = "locked"
approval_policy = "never"
[permissions.parent]
extends = ":workspace"
[permissions.parent.network.domains]
"blocked.example" = "deny"
[permissions.locked]
extends = "parent"
[permissions.locked.filesystem]
"/secrets" = "deny"
[permissions.locked.network.domains]
"127.0.0.1" = "deny"
"example.com" = "allow"
[permissions.unselected.network.domains]
"*" = "deny"
"#;
        let updated = apply(original);
        let original: Table = toml::from_str(original).unwrap();
        assert_eq!(
            original["permissions"]["parent"],
            updated["permissions"]["parent"]
        );
        assert_eq!(
            original["permissions"]["locked"]["filesystem"],
            updated["permissions"]["locked"]["filesystem"]
        );
        assert_eq!(
            original["permissions"]["locked"]["extends"],
            updated["permissions"]["locked"]["extends"]
        );
        assert_eq!(
            original["permissions"]["locked"]["network"]["domains"],
            updated["permissions"]["locked"]["network"]["domains"]
        );
        assert_eq!(
            updated["permissions"]["locked"]["network"]["allow_local_binding"],
            Value::Boolean(false)
        );
        assert_eq!(
            updated["default_permissions"],
            original["default_permissions"]
        );
        assert_eq!(updated["approval_policy"], original["approval_policy"]);
        let domains = updated["features"]["network_proxy"]["domains"]
            .as_table()
            .unwrap();
        assert_eq!(domains["127.0.0.1"].as_str(), Some("deny"));
        assert_eq!(domains["blocked.example"].as_str(), Some("deny"));
        assert_eq!(domains["example.com"].as_str(), Some("allow"));
        assert!(!domains.contains_key("*"));
    }

    #[test]
    fn builtin_profiles_inherit_their_filesystem_without_legacy_settings() {
        for name in [":workspace", ":read-only"] {
            let updated = apply(&format!("default_permissions={name:?}"));
            assert_eq!(
                updated["permissions"]["patchbay_loopback"]["extends"].as_str(),
                Some(name)
            );
            assert!(!updated.contains_key("sandbox_workspace_write"));
            assert!(
                !updated["permissions"]["patchbay_loopback"]
                    .as_table()
                    .unwrap()
                    .contains_key("filesystem")
            );
        }
    }

    #[test]
    fn additional_directories_preserve_legacy_roots_and_preset_quoting() {
        let cwd = std::env::temp_dir();
        let extra = cwd.join("related component");
        let command = format!(
            "env A='one two' codex --model 'kept model' --add-dir {} --add-dir={} -c {}",
            crate::context::quote_argument(extra.to_str().unwrap()),
            crate::context::quote_argument(extra.to_str().unwrap()),
            crate::context::quote_argument("sandbox_workspace_write.writable_roots=['/existing']")
        );
        let options = launch_options(&command, &cwd, std::slice::from_ref(&extra)).unwrap();
        assert!(!options.command.contains("--add-dir"));
        assert!(
            options
                .command
                .starts_with("env A='one two' codex --model 'kept model'")
        );
        let mut config = Table::new();
        for option in options.config {
            merge(&mut config, toml::from_str(&option).unwrap());
        }
        assert_eq!(
            config["sandbox_workspace_write"]["writable_roots"],
            Value::Array(vec![
                Value::String("/existing".into()),
                Value::String(extra.to_str().unwrap().into()),
            ])
        );
    }

    #[test]
    fn additional_directories_preserve_file_profile_relative_root_locations() {
        let fixture =
            std::env::temp_dir().join(format!("patchbay-profile-roots-{}", uuid::Uuid::new_v4()));
        let home = fixture.join("profiles");
        let cwd = fixture.join("session");
        std::fs::create_dir_all(&home).unwrap();
        std::fs::create_dir_all(&cwd).unwrap();
        let absolute = fixture.join("absolute");
        let roots = ["../shared", "future", absolute.to_str().unwrap()];
        std::fs::write(
            home.join("locked.config.toml"),
            format!(
                "[sandbox_workspace_write]\nwritable_roots={}",
                inline(&Value::Array(
                    roots
                        .iter()
                        .map(|root| Value::String((*root).into()))
                        .collect()
                ))
            ),
        )
        .unwrap();
        let snapshot = serde_json::json!({"layers":[{
            "name":{"type":"user","file":home.join("config.toml")},"config":{}
        }]});
        let mut profile = Table::new();
        let mut denies = Denies::default();
        read(
            &profile_home(&snapshot).unwrap().join("locked.config.toml"),
            &mut profile,
            &mut denies,
        )
        .unwrap();
        let config = resolve_layers(&snapshot, Some(&profile), &mut denies).unwrap();
        let (_, dirs) = configured_directories("codex --add-dir extra", &cwd, &[]).unwrap();
        let mut options = network_options(&config, denies).unwrap();
        directory_options(&config, &dirs, &mut options).unwrap();
        let mut updated = config;
        for option in options {
            merge(&mut updated, toml::from_str(&option).unwrap());
        }
        assert_eq!(
            updated["sandbox_workspace_write"]["writable_roots"],
            Value::Array(
                [
                    home.join("../shared"),
                    home.join("future"),
                    absolute,
                    cwd.join("extra")
                ]
                .iter()
                .map(|root| Value::String(root.to_str().unwrap().into()))
                .collect()
            )
        );
        std::fs::remove_dir_all(fixture).unwrap();
    }

    #[test]
    fn additional_profile_roots_keep_inherited_filesystem_restrictions() {
        let original: Table = toml::from_str(
            r#"
default_permissions = "locked"
[permissions.locked]
extends = ":workspace"
[permissions.locked.workspace_roots]
"/existing" = true
[permissions.locked.filesystem.":workspace_roots"]
".env" = "deny"
"read-only" = "read"
"#,
        )
        .unwrap();
        let mut options = network_options(&original, Denies::default()).unwrap();
        directory_options(
            &original,
            &[PathBuf::from("/repo/.git/patchbay/plans")],
            &mut options,
        )
        .unwrap();
        let mut updated = original.clone();
        for option in options {
            merge(&mut updated, toml::from_str(&option).unwrap());
        }
        assert_eq!(
            original["permissions"]["locked"]["filesystem"],
            updated["permissions"]["locked"]["filesystem"]
        );
        assert_eq!(
            updated["permissions"]["locked"]["extends"].as_str(),
            Some(":workspace")
        );
        let roots = &updated["permissions"]["locked"]["workspace_roots"];
        assert_eq!(roots["/existing"].as_bool(), Some(true));
        assert_eq!(roots["/repo/.git/patchbay/plans"].as_bool(), Some(true));
        for builtin in [":workspace", ":read-only"] {
            let config = toml::from_str(&format!("default_permissions={builtin:?}")).unwrap();
            let mut options = network_options(&config, Denies::default()).unwrap();
            directory_options(&config, &[PathBuf::from("/plans")], &mut options).unwrap();
            let mut updated = config;
            for option in options {
                merge(&mut updated, toml::from_str(&option).unwrap());
            }
            assert_eq!(
                updated["permissions"]["patchbay_loopback"]["workspace_roots"]["/plans"].as_bool(),
                Some(true)
            );
            assert!(
                !updated["permissions"]["patchbay_loopback"]
                    .as_table()
                    .unwrap()
                    .contains_key("filesystem")
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn additional_directories_match_literal_shell_escape_values() {
        let cwd = std::env::temp_dir().join(format!("patchbay-dirs-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&cwd).unwrap();
        for raw in [
            r"./a\*",
            r"./a\?",
            r"./a\q",
            r"./a\ space",
            r#""./a\*""#,
            r"'./a\*'",
            r#""./a\\b""#,
            r#""./a\$ROOT""#,
            "'./a`literal`'",
            r#"'./a'\''quote'"#,
            "./a\\\ncontinued",
        ] {
            let output = std::process::Command::new("/bin/sh")
                .args(["-c", &format!("printf %s {raw}")])
                .output()
                .unwrap();
            assert!(output.status.success(), "{raw}");
            let path = cwd.join(String::from_utf8(output.stdout).unwrap());
            std::fs::create_dir_all(&path).unwrap();
            let expected = path.canonicalize().unwrap();
            for flag in ["--add-dir ", "--add-dir="] {
                let command = format!("codex {flag}{raw}");
                let options = launch_options(&command, &cwd, &[])
                    .unwrap_or_else(|error| panic!("{command}: {error}"));
                assert_eq!(options.command, "codex", "{command}");
                let mut config = Table::new();
                for option in options.config {
                    merge(&mut config, toml::from_str(&option).unwrap());
                }
                assert_eq!(
                    config["sandbox_workspace_write"]["writable_roots"],
                    Value::Array(vec![Value::String(expected.to_str().unwrap().into())]),
                    "{command}"
                );
            }
        }
        std::fs::remove_dir_all(cwd).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn additional_directory_conversion_distinguishes_flags_values_and_expansions() {
        let cwd = Path::new("/repo");
        let command =
            "codex --model '--add-dir' --add-dir 'literal $ROOT' -c 'model_reasoning_effort=high'";
        let (updated, dirs) = configured_directories(command, cwd, &[]).unwrap();
        assert_eq!(
            updated,
            "codex --model '--add-dir' -c 'model_reasoning_effort=high'"
        );
        assert_eq!(dirs, [PathBuf::from("/repo/literal $ROOT")]);
        for command in [
            "codex --add-dir",
            "codex --add-dir \"$ROOT\"",
            "codex --add-dir=\"$ROOT\"",
            "codex --add-dir ~/shared",
        ] {
            assert!(launch_options(command, cwd, &[]).is_err(), "{command}");
        }
    }

    #[test]
    fn feature_domain_maps_do_not_promote_superseded_profile_allowances() {
        let updated = apply(
            r#"
default_permissions = "selected"
[features.network_proxy.domains]
"feature.example" = "allow"
[permissions.selected]
extends = ":workspace"
[permissions.selected.network.domains]
"profile.example" = "allow"
"blocked.example" = "deny"
"#,
        );
        let domains = updated["features"]["network_proxy"]["domains"]
            .as_table()
            .unwrap();
        assert_eq!(domains["feature.example"].as_str(), Some("allow"));
        assert_eq!(domains["blocked.example"].as_str(), Some("deny"));
        assert_eq!(domains["127.0.0.1"].as_str(), Some("allow"));
        assert!(!domains.contains_key("profile.example"));
    }

    #[test]
    fn settings_add_only_loopback_and_preserve_deny_from_an_earlier_layer() {
        let mut config = Table::new();
        let mut denies = Denies::default();
        let path =
            std::env::temp_dir().join(format!("patchbay-codex-{}.toml", uuid::Uuid::new_v4()));
        std::fs::write(&path, "[features.network_proxy.domains]\n\"127.0.0.1\"=\"deny\"\n\"blocked.example\"=\"deny\"\n").unwrap();
        read(&path, &mut config, &mut denies).unwrap();
        std::fs::remove_file(path).unwrap();
        merge(
            &mut config,
            toml::from_str("[features]\nnetwork_proxy=false").unwrap(),
        );
        let options = network_options(&config, denies).unwrap();
        let proxy: Table = toml::from_str(&options[0]).unwrap();
        assert_eq!(
            proxy["features"]["network_proxy"]["domains"]["127.0.0.1"].as_str(),
            Some("deny")
        );
        assert_eq!(
            proxy["features"]["network_proxy"]["domains"]["blocked.example"].as_str(),
            Some("deny")
        );
        let updated = apply("");
        let domains = updated["features"]["network_proxy"]["domains"]
            .as_table()
            .unwrap();
        assert_eq!(domains.len(), 1);
        assert_eq!(domains["127.0.0.1"].as_str(), Some("allow"));
    }

    #[test]
    fn cli_overrides_support_raw_values_and_compact_config_options() {
        for command in [
            "codex -p fast -m model -c model_reasoning_effort=high",
            "codex --profile=fast --config=model_reasoning_effort=high",
            "codex -cmodel_reasoning_effort=high",
            "codex --disable hooks --enable other_feature",
            "codex --model \"$MODEL\"",
            "codex --model=\"${MODEL}\"",
        ] {
            assert!(
                launch_options(command, Path::new("/repo"), &[]).is_ok(),
                "{command}"
            );
        }
        assert!(launch_options("codex --sandbox read-only", Path::new("/repo"), &[]).is_err());
        for flags in [
            "--disable network_proxy",
            "--disable=network_proxy",
            "--enable=network_proxy",
            "--disable=network_proxy --disable=other",
            "--enable=other,network_proxy",
            "--disable \"$FEATURE\"",
            "--disable=%FEATURE%",
            "--disable=network_*",
            "--enable=network_{proxy,other}",
        ] {
            assert!(
                launch_options(&format!("codex {flags}"), Path::new("/repo"), &[]).is_err(),
                "{flags}"
            );
        }
        #[cfg(unix)]
        for command in [
            "codex \"$OPTION\" network_proxy",
            "codex --model $MODEL",
            "codex --model \"$@\"",
            "codex --model \"${MODEL[@]}\"",
            "codex --dis\\able network_proxy",
            "codex \\-\\-disable network_proxy",
            "codex --dis\\\nable network_proxy",
            "codex ^unresolved",
            "codex --di#sable network_proxy",
            "codex \"!!\"",
        ] {
            assert!(
                launch_options(command, Path::new("/repo"), &[]).is_err(),
                "{command}"
            );
        }
    }

    #[test]
    fn cmd_variable_expansion_cannot_change_generated_permission_options() {
        assert!(shell_expansion("\"%OPTION%\"", true).is_err());
        assert!(shell_expansion("--model=%MODEL%", true).is_err());
        assert!(!shell_expansion("\"C:\\Program Files\\codex.cmd\"", true).unwrap());
    }

    #[test]
    fn workspace_shorthands_override_legacy_read_only_defaults_without_changing_approvals() {
        for shorthand in ["--approve-for-me", "--full-auto"] {
            let command = format!(
                "codex {shorthand} -c {}",
                crate::context::quote_argument("sandbox_mode=\"read-only\"")
            );
            let options = launch_options(&command, Path::new("/repo"), &[]).unwrap();
            assert!(
                options
                    .config
                    .iter()
                    .any(|option| option == "sandbox_workspace_write.network_access=true")
            );
            assert!(
                !options
                    .config
                    .iter()
                    .any(|option| option.contains("approval_policy")
                        || option.starts_with("sandbox_mode="))
            );
        }
        assert!(
            launch_options(
                "codex --approve-for-me --sandbox read-only",
                Path::new("/repo"),
                &[]
            )
            .is_err()
        );
    }

    #[test]
    fn inactive_project_layers_contribute_only_denies() {
        let snapshot = serde_json::json!({"layers":[
            {"name":{"type":"project"},"disabledReason":"untrusted", "config":{
                "default_permissions":":workspace",
                "features":{"network_proxy":{"domains":{"*":"allow","blocked.example":"deny"}}}
            }},
            {"name":{"type":"user"},"config":{"default_permissions":":read-only"}}
        ]});
        let mut denies = Denies::default();
        let config = resolve_layers(&snapshot, None, &mut denies).unwrap();
        assert_eq!(config["default_permissions"].as_str(), Some(":read-only"));
        let mut updated = config.clone();
        for option in network_options(&config, denies).unwrap() {
            merge(&mut updated, toml::from_str(&option).unwrap());
        }
        let domains = updated["features"]["network_proxy"]["domains"]
            .as_table()
            .unwrap();
        assert_eq!(domains["blocked.example"].as_str(), Some("deny"));
        assert!(!domains.contains_key("*"));
        assert_eq!(
            updated["permissions"]["patchbay_loopback"]["extends"].as_str(),
            Some(":read-only")
        );
    }

    #[test]
    fn profile_defaults_precede_trusted_project_and_cli_layers() {
        let snapshot = serde_json::json!({"layers":[
            {"name":{"type":"project"},"config":{"default_permissions":":read-only"}},
            {"name":{"type":"user"},"config":{"default_permissions":":read-only"}},
            {"name":{"type":"system"},"config":{}}
        ]});
        let profile: Table = toml::from_str("default_permissions=\":workspace\"").unwrap();
        let config = resolve_layers(&snapshot, Some(&profile), &mut Denies::default()).unwrap();
        assert_eq!(config["default_permissions"].as_str(), Some(":read-only"));
        let mut with_cli = snapshot.clone();
        with_cli["layers"].as_array_mut().unwrap().insert(0, serde_json::json!({"name":{"type":"sessionFlags"},"config":{"default_permissions":"custom"}}));
        let config = resolve_layers(&with_cli, Some(&profile), &mut Denies::default()).unwrap();
        assert_eq!(config["default_permissions"].as_str(), Some("custom"));
    }

    #[test]
    fn selected_profile_uses_the_login_shells_probed_configuration_home() {
        let home =
            std::env::temp_dir().join(format!("patchbay-probed-home-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&home).unwrap();
        std::fs::write(home.join("locked.config.toml"), "default_permissions=\":read-only\"\n[features.network_proxy.domains]\n\"127.0.0.1\"=\"deny\"\n").unwrap();
        let snapshot = serde_json::json!({"layers":[{"name":{"type":"user","file":home.join("config.toml")},"config":{"default_permissions":":workspace"}}]});
        let actual_home = profile_home(&snapshot).unwrap();
        assert_eq!(actual_home, home);
        let mut profile = Table::new();
        let mut denies = Denies::default();
        assert!(
            read(
                &actual_home.join("locked.config.toml"),
                &mut profile,
                &mut denies
            )
            .unwrap()
        );
        let config = resolve_layers(&snapshot, Some(&profile), &mut denies).unwrap();
        assert_eq!(config["default_permissions"].as_str(), Some(":read-only"));
        let mut updated = config.clone();
        for option in network_options(&config, denies).unwrap() {
            merge(&mut updated, toml::from_str(&option).unwrap());
        }
        assert_eq!(
            updated["permissions"]["patchbay_loopback"]["extends"].as_str(),
            Some(":read-only")
        );
        assert_eq!(
            updated["features"]["network_proxy"]["domains"]["127.0.0.1"].as_str(),
            Some("deny")
        );
        assert!(profile_home(&serde_json::json!({"layers":[]})).is_err());
        assert!(
            !read(
                &actual_home.join("missing.config.toml"),
                &mut Table::new(),
                &mut Denies::default()
            )
            .unwrap()
        );
        std::fs::remove_dir_all(home).unwrap();
    }
}
