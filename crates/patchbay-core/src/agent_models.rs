//! The models each provider offers, for choosing one per agent role.
use crate::adapters::Adapter;
use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::io::{BufRead, BufReader, Read, Write};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

const LIST_DEADLINE: Duration = Duration::from_secs(15);
/// Codex lists its models with their full instructions.
const OUTPUT_LIMIT: u64 = 16 * 1024 * 1024;

/// One selectable model. Mirrored in desktop `types.ts`.
#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentModel {
    /// What the provider's model flag takes.
    pub id: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context_window: Option<u64>,
    #[serde(default)]
    pub reasoning_levels: Vec<String>,
    #[serde(default)]
    pub built_in: bool,
}

fn aliases() -> Vec<AgentModel> {
    ["fable", "opus", "sonnet", "haiku"]
        .map(|id| AgentModel {
            id: id.into(),
            name: id.into(),
            built_in: true,
            ..AgentModel::default()
        })
        .into()
}

// Only the official API key, never Claude Code subscription tokens or custom gateway keys.
fn claude() -> Result<Vec<AgentModel>> {
    let mut models = aliases();
    let Ok(key) = std::env::var("ANTHROPIC_API_KEY") else {
        return Ok(models);
    };
    if key.is_empty() || std::env::var_os("ANTHROPIC_BASE_URL").is_some() {
        return Ok(models);
    }
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .timeout_global(Some(LIST_DEADLINE))
        .max_redirects(0)
        .build()
        .into();
    let mut url = url::Url::parse("https://api.anthropic.com/v1/models?limit=1000")?;
    let deadline = Instant::now() + LIST_DEADLINE;
    let mut seen_cursors = std::collections::HashSet::new();
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        anyhow::ensure!(!remaining.is_zero(), "Anthropic catalog timed out");
        let mut response = agent
            .get(url.as_str())
            .config()
            .timeout_global(Some(remaining))
            .build()
            .header("x-api-key", &key)
            .header("anthropic-version", "2023-06-01")
            .call()
            .context(
                "Could not read the Anthropic model catalog. Check your API key or connection.",
            )?;
        let data: Value = serde_json::from_slice(
            &response
                .body_mut()
                .with_config()
                .limit(OUTPUT_LIMIT)
                .read_to_vec()?,
        )?;
        let entries = data["data"]
            .as_array()
            .context("Invalid Anthropic catalog")?;
        models.extend(entries.iter().filter_map(anthropic_model));
        if data["has_more"] != true {
            break;
        }
        anyhow::ensure!(Instant::now() < deadline, "Anthropic catalog timed out");
        let cursor = data["last_id"]
            .as_str()
            .context("Missing Anthropic cursor")?;
        anyhow::ensure!(
            seen_cursors.insert(cursor.to_string()),
            "Anthropic catalog cursor did not advance"
        );
        url.query_pairs_mut()
            .clear()
            .append_pair("limit", "1000")
            .append_pair("after_id", cursor);
    }
    Ok(models)
}

fn anthropic_model(row: &Value) -> Option<AgentModel> {
    let id = row["id"].as_str()?;
    if !crate::adapters::valid_model(id) {
        return None;
    }
    let levels = row
        .pointer("/capabilities/effort")
        .and_then(Value::as_object)
        .into_iter()
        .flatten()
        .filter(|(k, v)| k.as_str() != "supported" && v["supported"] == true)
        .map(|(k, _)| k.clone())
        .collect();
    Some(AgentModel {
        id: id.into(),
        name: row["display_name"].as_str().unwrap_or(id).into(),
        context_window: row["max_input_tokens"].as_u64(),
        reasoning_levels: levels,
        ..AgentModel::default()
    })
}

fn muse_models(result: &Value) -> Result<Vec<AgentModel>> {
    let rows = result["models"]
        .as_array()
        .context("Unknown Muse model catalog")?;
    Ok(rows
        .iter()
        .filter_map(|row| {
            let id = row["modelId"].as_str()?;
            if !crate::adapters::valid_model(id) {
                return None;
            }
            Some(AgentModel {
                id: id.into(),
                name: row["displayLabel"].as_str().unwrap_or(id).into(),
                description: row["description"].as_str().map(String::from),
                context_window: row["contextLimit"].as_u64(),
                reasoning_levels: row["reasoningEffortVariants"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                    .map(String::from)
                    .collect(),
                built_in: false,
            })
        })
        .collect())
}

// Muse Session Protocol over stdio. No session/start, turn or completion request.
fn muse_catalog(mut input: impl Write, output: impl Read) -> Result<Vec<AgentModel>> {
    let mut lines = BufReader::new(output.take(OUTPUT_LIMIT)).lines();
    let mut reply = |id: u64| -> Result<Value> {
        for line in lines.by_ref() {
            let line = line?;
            let Ok(value) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            if value["id"] == id {
                return value
                    .get("result")
                    .cloned()
                    .context("Muse rejected model discovery. Check sign-in and CLI version.");
            }
        }
        anyhow::bail!("Muse did not answer. Check sign-in and CLI version.")
    };
    writeln!(
        input,
        "{}",
        json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"clientInfo":{"name":"patchbay","version":env!("CARGO_PKG_VERSION")},"capabilities":{"experimentalApi":true}}})
    )?;
    input.flush()?;
    reply(1)?;
    writeln!(input, "{}", json!({"jsonrpc":"2.0","method":"initialized"}))?;
    writeln!(
        input,
        "{}",
        json!({"jsonrpc":"2.0","id":2,"method":"model/list","params":{}})
    )?;
    input.flush()?;
    muse_models(&reply(2)?)
}

fn muse(command: &mut Command) -> Result<Vec<AgentModel>> {
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt as _;
        command.process_group(0);
    }
    let mut child = command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;
    let stdin = child.stdin.take().context("No Muse input")?;
    let stdout = child.stdout.take().context("No Muse output")?;
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let _ = tx.send(muse_catalog(stdin, stdout));
    });
    let response = rx.recv_timeout(LIST_DEADLINE);
    crate::usage::kill_tree(&mut child);
    let models = response.context("Muse model discovery timed out")??;
    anyhow::ensure!(!models.is_empty(), "Muse listed no models");
    Ok(models)
}

/// Metadata from the provider without starting a conversation.
/// # Errors
/// Fails if the provider's CLI isn't installed, doesn't answer in time or lists nothing.
pub fn list(adapter: Adapter) -> Result<Vec<AgentModel>> {
    let (programs, args): (&[&str], &[&str]) = match adapter {
        Adapter::Claude => return claude(),
        Adapter::Muse => (&["muse"], &["serve"]),
        Adapter::OpenCode => return Ok(Vec::new()),
        Adapter::Codex => (&["codex"], &["debug", "models"]),
        Adapter::Antigravity => (&["agy", "antigravity"], &["models"]),
    };
    let label = adapter.label();
    let path = crate::navigation::login_path();
    let program = programs
        .iter()
        .find_map(|name| crate::navigation::find_program(name, &path))
        .with_context(|| format!("{label} isn't installed"))?;
    let mut command = crate::process::background_command(program);
    command.args(args).env("PATH", &path);
    if adapter == Adapter::Muse {
        return muse(&mut command);
    }
    let output = run(&mut command, LIST_DEADLINE)
        .map_err(|e| anyhow::anyhow!("{label} could not list models: {e}"))?;
    let models = if adapter == Adapter::Codex {
        codex(&output)?
    } else {
        antigravity(&output)
    };
    anyhow::ensure!(!models.is_empty(), "{label} listed no models");
    Ok(models)
}

/// The command's output, ending its whole process tree at `timeout`: signed out, a CLI may
/// wait for a sign-in instead of answering.
fn run(command: &mut Command, timeout: Duration) -> Result<String> {
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt as _;
        command.process_group(0);
    }
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;
    let deadline = Instant::now() + timeout;
    let stdout = child.stdout.take().context("No output")?;
    let (send, receive) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut bytes = Vec::new();
        let _ = stdout.take(OUTPUT_LIMIT).read_to_end(&mut bytes);
        let _ = send.send(bytes);
    });
    let Ok(bytes) = receive.recv_timeout(timeout) else {
        crate::usage::kill_tree(&mut child);
        anyhow::bail!("It didn't answer in time");
    };
    let status = loop {
        if let Some(status) = child.try_wait()? {
            break status;
        }
        if Instant::now() >= deadline {
            crate::usage::kill_tree(&mut child);
            anyhow::bail!("It didn't answer in time");
        }
        std::thread::sleep(Duration::from_millis(10));
    };
    anyhow::ensure!(status.success(), "It failed ({status})");
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

/// `codex debug models`: its picker shows only models with `visibility: "list"`.
fn codex(output: &str) -> Result<Vec<AgentModel>> {
    #[derive(Deserialize)]
    struct Catalog {
        models: Vec<Entry>,
    }
    #[derive(Deserialize)]
    struct Entry {
        slug: String,
        description: Option<String>,
        context_window: Option<u64>,
        #[serde(default)]
        supported_reasoning_levels: Vec<Value>,
        #[serde(default)]
        display_name: Option<String>,
        #[serde(default)]
        visibility: Option<String>,
    }
    let catalog: Catalog =
        serde_json::from_str(output).context("Codex listed its models in an unknown format")?;
    Ok(catalog
        .models
        .into_iter()
        .filter(|m| m.visibility.as_deref() == Some("list"))
        .filter(|m| crate::adapters::valid_model(&m.slug))
        .map(|m| AgentModel {
            name: m.display_name.unwrap_or_else(|| m.slug.clone()),
            id: m.slug,
            description: m.description,
            context_window: m.context_window,
            reasoning_levels: m
                .supported_reasoning_levels
                .iter()
                .filter_map(|v| v["effort"].as_str())
                .map(String::from)
                .collect(),
            built_in: false,
        })
        .collect())
}

/// `agy models`: `id<TAB>name` lines after a progress line.
fn antigravity(output: &str) -> Vec<AgentModel> {
    output
        .lines()
        .filter_map(|line| line.split_once('\t'))
        .map(|(id, name)| (id.trim(), name.trim()))
        .filter(|(id, _)| crate::adapters::valid_model(id))
        .map(|(id, name)| AgentModel {
            id: id.into(),
            name: if name.is_empty() { id } else { name }.into(),
            ..AgentModel::default()
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ids(models: &[AgentModel]) -> Vec<(&str, &str)> {
        models
            .iter()
            .map(|m| (m.id.as_str(), m.name.as_str()))
            .collect()
    }

    #[test]
    fn catalog_metadata_comes_only_from_the_provider() {
        let rows=codex(r#"{"models":[{"visibility":"list","slug":"sample","context_window":4096,"description":"A model","supported_reasoning_levels":[{"effort":"high"}]}]}"#).unwrap();
        assert_eq!(rows[0].context_window, Some(4096));
        assert_eq!(rows[0].reasoning_levels, ["high"]);
        assert_eq!(rows[0].description.as_deref(), Some("A model"));
        assert!(anthropic_model(&json!({"id":"--unsafe"})).is_none());
        let row = anthropic_model(&json!({"id":"sample","max_input_tokens":2048})).unwrap();
        assert_eq!(row.context_window, Some(2048));
        assert!(row.reasoning_levels.is_empty());
    }

    #[test]
    fn muse_queries_only_catalog_and_never_starts_a_session() {
        let mut input = vec![];
        let response=br#"{"id":1,"result":{}}
{"id":2,"result":{"models":[{"modelId":"sample","displayLabel":"Sample","contextLimit":1024,"reasoningEffortVariants":["high","low"]}]}}
"#;
        let models = muse_catalog(&mut input, &response[..]).unwrap();
        assert_eq!(models[0].reasoning_levels, ["high", "low"]);
        assert_eq!(models[0].context_window, Some(1024));
        let frames: Vec<_> = String::from_utf8(input)
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str::<Value>(line).unwrap()["method"].clone())
            .collect();
        assert_eq!(frames, ["initialize", "initialized", "model/list"]);
    }

    #[test]
    fn muse_reports_helpful_error_when_cli_emits_non_json_output() {
        let mut input = vec![];
        let err = muse_catalog(&mut input, &b"Usage: muse [command]\n"[..]).unwrap_err();
        assert!(err.to_string().contains("Check sign-in and CLI version"));
    }
    #[test]
    fn codex_lists_only_the_models_its_own_picker_shows() {
        let models = codex(
            r#"{"models":[
                {"slug":"gpt-6-luna","display_name":"GPT-6-Luna","visibility":"list"},
                {"slug":"codex-auto-review","display_name":"Auto Review","visibility":"hide"},
                {"slug":"plain","visibility":"list"}
            ]}"#,
        )
        .unwrap();
        assert_eq!(
            ids(&models),
            [("gpt-6-luna", "GPT-6-Luna"), ("plain", "plain")]
        );
        assert!(codex("Not signed in").is_err());
    }

    #[test]
    fn antigravity_lists_the_tabbed_lines_after_its_progress_line() {
        let models = antigravity(
            "Fetching available models...\ngemini-4-neon-high\tGemini 4 Neon (High)\r\n\n",
        );
        assert_eq!(
            ids(&models),
            [("gemini-4-neon-high", "Gemini 4 Neon (High)")]
        );
    }

    #[test]
    fn claude_offers_built_in_aliases() {
        let claude = aliases();
        assert_eq!(
            claude.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
            ["fable", "opus", "sonnet", "haiku"]
        );
        assert!(claude.iter().all(|m| m.built_in));
        assert!(list(Adapter::OpenCode).unwrap().is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn a_provider_waiting_for_input_is_stopped_at_the_deadline() {
        let mut command = crate::process::background_command("/bin/sh");
        command.args(["-c", "sleep 30"]);
        let started = Instant::now();
        assert!(run(&mut command, Duration::from_millis(200)).is_err());
        assert!(started.elapsed() < Duration::from_secs(10));
    }
}
