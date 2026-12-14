//! The models each provider offers, for choosing one per agent role.
use crate::adapters::Adapter;
use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use std::io::Read;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

const LIST_DEADLINE: Duration = Duration::from_secs(15);
/// Codex lists its models with their full instructions.
const OUTPUT_LIMIT: u64 = 16 * 1024 * 1024;

/// One selectable model. Mirrored in desktop `types.ts`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentModel {
    /// What the provider's model flag takes.
    pub id: String,
    pub name: String,
}

/// The models `adapter` offers for this machine's account. Claude has no list command, so its
/// aliases stand for the current models; Muse's list is empty until its CLI can be checked, and
/// `OpenCode`'s because each local model names its own.
///
/// # Errors
/// Fails if the provider's CLI isn't installed, doesn't answer in time or lists nothing.
pub fn list(adapter: Adapter) -> Result<Vec<AgentModel>> {
    let (programs, args): (&[&str], &[&str]) = match adapter {
        Adapter::Claude => {
            return Ok(["fable", "opus", "sonnet", "haiku"]
                .map(|id| AgentModel {
                    id: id.into(),
                    name: id.into(),
                })
                .into());
        }
        Adapter::Muse | Adapter::OpenCode => return Ok(Vec::new()),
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
    let output = run(&mut command, LIST_DEADLINE)
        .with_context(|| format!("{label} couldn't list its models"))?;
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
    fn claude_offers_its_aliases_and_muse_leaves_the_id_to_the_user() {
        let claude = list(Adapter::Claude).unwrap();
        assert_eq!(
            claude.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
            ["fable", "opus", "sonnet", "haiku"]
        );
        assert!(list(Adapter::Muse).unwrap().is_empty());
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
