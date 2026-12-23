//! Provider arguments. Only the process receives this command.
use super::{
    Agent, Shell, agent_named, codex_option_takes_value, muse_option_takes_value, program_index,
    sh_tokens, windows_tokens,
};

const RESTRICTED: &str = "--restricted";
const SKIP: &str = "--dangerously-skip-permissions";
use crate::codex::{BYPASS, NETWORK_PROXY, YOLO};
const AUTO: &str = "--auto";

pub(super) fn current_command(command: &str) -> Option<String> {
    #[cfg(unix)]
    let root = rustix::process::geteuid().is_root();
    #[cfg(not(unix))]
    let root = false;
    agent_command(Shell::current(), command, root)
}

pub(super) fn agent_command(shell: Shell, command: &str, root: bool) -> Option<String> {
    let (words, raw) = match shell {
        Shell::Windows => {
            super::cmd_tokens(command, false)?;
            (
                windows_tokens(command, false, true)?,
                windows_tokens(command, true, true)?,
            )
        }
        Shell::Unix => (sh_tokens(command, false)?, sh_tokens(command, true)?),
    };
    if words.iter().any(|word| word == "--") {
        return None;
    }
    let program = program_index(&words)?;
    let agent = if crate::profiles::from_prefix(&words[..program])
        .ok()
        .flatten()
        .is_some()
    {
        Agent::Claude
    } else if crate::opencode::is_launch_words(&words, program) {
        Agent::OpenCode
    } else {
        match crate::local_models::launch_adapter(&words, program) {
            Some(crate::adapters::Adapter::Claude) => Agent::Claude,
            Some(crate::adapters::Adapter::Codex) => Agent::Codex,
            _ => agent_named(&words[program])?,
        }
    };
    let flag = match agent {
        // Claude refuses bypass in restricted mode and with root privileges.
        Agent::Claude if root || words[program + 1..].iter().any(|arg| arg == RESTRICTED) => {
            return None;
        }
        Agent::Claude | Agent::Antigravity => SKIP,
        Agent::Codex => BYPASS,
        Agent::Muse => YOLO,
        Agent::OpenCode => AUTO,
    };
    let mut kept = raw[..=program].to_vec();
    let mut insert = kept.len();
    let mut positional = false;
    let mut i = program + 1;
    while i < words.len() {
        let arg = words[i].as_str();
        let key = arg.split('=').next()?;
        let value = !arg.contains('=')
            && match agent {
                Agent::Codex => {
                    codex_option_takes_value(key)
                        || matches!(key, "--base" | "-o" | "--output-last-message")
                }
                Agent::Muse => muse_option_takes_value(key),
                Agent::Claude | Agent::Antigravity | Agent::OpenCode => matches!(
                    key,
                    "--permission-mode"
                        | "--mode"
                        | "--model"
                        | "-m"
                        | "--add-dir"
                        | "--settings"
                        | "--prompt"
                        | "--prompt-interactive"
                        | "-i"
                        | "--session"
                        | "--append-system-prompt-file"
                        | "--conversation"
                        | "--agent"
                        | "--effort"
                ),
            };
        let end = i + 1 + usize::from(value);
        let span = raw.get(i..end)?;
        // A model or prompt can itself be named "exec". Only the first
        // positional argument can select the Codex subcommand.
        if agent == Agent::Codex && !positional && !arg.starts_with('-') {
            positional = true;
            match arg {
                "exec" | "e" | "resume" | "fork" => insert = kept.len() + 1,
                _ if super::unsupported_codex_subcommand(&words[i..]) => return None,
                _ => {}
            }
        }
        if agent == Agent::Codex && matches!(key, "--enable" | "--disable") {
            let features = arg
                .split_once('=')
                .map_or_else(|| words.get(i + 1).map(String::as_str), |(_, v)| Some(v))?;
            if features.split(',').any(|name| name == NETWORK_PROXY) {
                let others = features
                    .split(',')
                    .filter(|name| *name != NETWORK_PROXY)
                    .collect::<Vec<_>>();
                if !others.is_empty() {
                    // Never reconstruct a shell argument from an arbitrary decoded value.
                    if !others.iter().all(|name| {
                        name.chars()
                            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.'))
                    }) {
                        return None;
                    }
                    kept.push(format!("{key}={}", others.join(",")));
                }
                i = end;
                continue;
            }
        }
        let remove = key == flag
            || match agent {
                Agent::Claude => key == "--permission-mode",
                Agent::Antigravity => matches!(key, "--sandbox" | "--mode"),
                Agent::OpenCode => false,
                Agent::Muse => {
                    matches!(key, "--sandbox" | "--sandbox-network" | "--permission-mode")
                }
                Agent::Codex => {
                    let config = if matches!(arg, "-c" | "--config") {
                        Some(words.get(i + 1)?.as_str())
                    } else {
                        arg.strip_prefix("--config=")
                            .or_else(|| arg.strip_prefix("-c").map(|v| v.trim_start_matches('=')))
                    };
                    crate::codex::permission_flag(arg) || config.is_some_and(permission_override)
                }
            };
        if !remove {
            kept.extend_from_slice(span);
        }
        i = end;
    }
    kept.insert(insert, flag.into());
    Some(kept.join(" "))
}

// Older saved launches may carry scoped proxy configuration and read-only
// review overrides. Keep model, profile, and developer instruction arguments.
fn permission_override(config: &str) -> bool {
    let Some((key, _)) = config.split_once('=') else {
        return false;
    };
    let key = key.trim();
    matches!(
        key,
        "sandbox_mode" | "approval_policy" | "default_permissions" | "features.network_proxy"
    ) || key.starts_with("features.network_proxy.")
        || key.starts_with("sandbox_workspace_write.")
        || key.starts_with("permissions.")
            && (key.ends_with(".network")
                || key.ends_with(".workspace_roots")
                || key.starts_with("permissions.patchbay_loopback."))
}
