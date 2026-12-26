//! Meta Muse Code hooks and scrubbed-environment launch lookup.
//! Muse strips `PATCHBAY_*` variables before spawning hook commands, so each Muse PTY
//! registers its launch identity under `<state_dir>/muse-launches/<pid>.json` and the
//! hook reporter resolves it by walking ancestor PIDs.
use super::{Adapter, atomic_replace, hook_event, hook_timeout};
use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime};

/// Muse `settings.json` root schema version required by Muse Code.
pub(super) const SCHEMA_VERSION: u64 = 1;

pub(super) const EVENTS: &[&str] = &[
    hook_event::SESSION_START,
    hook_event::USER_PROMPT_SUBMIT,
    hook_event::PRE_TOOL_USE,
    hook_event::POST_TOOL_USE,
    hook_event::POST_TOOL_USE_FAILURE,
    hook_event::PERMISSION_REQUEST,
    hook_event::PRE_COMPACT,
    hook_event::POST_COMPACT,
    hook_event::STOP,
    hook_event::SESSION_END,
];

/// Maximum bytes read from a `<pid>.json` launch record.
const LAUNCH_RECORD_LIMIT: u64 = 64 * 1024;
/// Maximum ancestor hops walked from the hook reporter to the PTY process.
const MAX_ANCESTOR_HOPS: usize = 12;
/// Prefix for temporary spawning barrier files created before spawning a Muse PTY.
const SPAWNING_PREFIX: &str = ".spawning-";
/// Maximum age of a spawning barrier before it is treated as stale and pruned.
const SPAWNING_MAX_AGE: Duration = Duration::from_secs(30);
/// Maximum time a hook waits for an in-progress Muse PTY spawn to write its launch record.
const SPAWN_WAIT_LIMIT: Duration = Duration::from_secs(2);
/// Poll interval while waiting for an in-progress Muse PTY spawn.
const SPAWN_POLL_INTERVAL: Duration = Duration::from_millis(10);

/// Per-launch reporting context stored for Muse sessions whose hook environment is scrubbed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LaunchRecord {
    pub launch_id: String,
    pub pid: u32,
    pub start_time: u64,
    pub session: String,
    pub generation: u64,
    pub provider: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub report_dir: Option<PathBuf>,
    #[serde(default)]
    pub secret_guard: bool,
    #[serde(default)]
    pub read_only_lead: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub component: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bridge_endpoint: Option<PathBuf>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bridge_token: Option<String>,
}

/// Marker stored while a Muse PTY is being spawned so early hooks wait for `<pid>.json`.
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SpawningMarker {
    pid: u32,
    start_time: u64,
}

/// Removes a `.spawning-<id>` barrier once the Muse PTY's launch record is registered (or aborted).
pub(crate) struct SpawningGuard {
    path: PathBuf,
}

impl Drop for SpawningGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

/// Machine-local directory holding active Muse PTY launch records (`<pid>.json`).
pub(crate) fn launches_dir() -> Result<PathBuf> {
    Ok(crate::workspace::home()?.join("muse-launches"))
}

/// Return the OS process start time (Unix seconds) for a single PID, without scanning all processes.
pub(crate) fn process_start_time(pid: u32) -> Option<u64> {
    use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System};
    let mut system = System::new();
    let target = Pid::from_u32(pid);
    system.refresh_processes_specifics(
        ProcessesToUpdate::Some(&[target]),
        false,
        ProcessRefreshKind::nothing(),
    );
    system
        .process(target)
        .map(sysinfo::Process::start_time)
        .filter(|&t| t > 0)
}

/// Prepare `dir` and create a spawning barrier before launching a Muse PTY so any early
/// hook waits for [`register_launch`] to commit `<pid>.json`.
pub(crate) fn begin_spawn(dir: &Path) -> Result<SpawningGuard> {
    crate::workspace::private_dir(dir)?;
    let pid = std::process::id();
    let start_time = process_start_time(pid).unwrap_or(0);
    let path = dir.join(format!("{SPAWNING_PREFIX}{}", uuid::Uuid::new_v4()));
    let marker = SpawningMarker { pid, start_time };
    atomic_replace(&path, &serde_json::to_vec(&marker)?, false)?;
    Ok(SpawningGuard { path })
}

/// Atomically write `<dir>/<pid>.json` (`0600` on Unix) and prune records whose PID is gone
/// or reused by a process with a different start time.
pub(crate) fn register_launch(dir: &Path, record: &LaunchRecord) -> Result<()> {
    crate::workspace::private_dir(dir)?;
    prune_dead_launches(dir, record.pid);
    let path = dir.join(format!("{}.json", record.pid));
    atomic_replace(&path, &serde_json::to_vec(record)?, false)
}

/// Best-effort removal of `<dir>/<pid>.json` on PTY exit, kill, reset, or drop, only if
/// the file still belongs to `launch_id` (so late cleanup cannot delete a newer launch
/// that reused the same PID).
pub(crate) fn unregister_launch(dir: &Path, pid: u32, launch_id: &str) {
    let path = dir.join(format!("{pid}.json"));
    if read_launch_record_at(&path, pid).is_some_and(|record| record.launch_id == launch_id) {
        let _ = std::fs::remove_file(path);
    }
}

fn prune_dead_launches(dir: &Path, keep_pid: u32) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let mut candidates: Vec<(u32, PathBuf)> = Vec::new();
    let mut spawning: Vec<PathBuf> = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if let Some(name) = path.file_name().and_then(|n| n.to_str())
            && name.starts_with(SPAWNING_PREFIX)
        {
            spawning.push(path);
            continue;
        }
        if path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        if let Some(pid) = path
            .file_stem()
            .and_then(|s| s.to_str())
            .and_then(|s| s.parse::<u32>().ok())
            && pid != keep_pid
        {
            candidates.push((pid, path));
        }
    }
    for path in spawning {
        let _ = spawning_marker_live(&path);
    }
    if candidates.is_empty() {
        return;
    }
    use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System};
    let pids: Vec<Pid> = candidates
        .iter()
        .map(|(pid, _)| Pid::from_u32(*pid))
        .collect();
    let mut system = System::new();
    system.refresh_processes_specifics(
        ProcessesToUpdate::Some(&pids),
        false,
        ProcessRefreshKind::nothing(),
    );
    for (pid, path) in candidates {
        let live_start = system
            .process(Pid::from_u32(pid))
            .map(sysinfo::Process::start_time)
            .filter(|&t| t > 0);
        match (live_start, read_launch_record_at(&path, pid)) {
            (Some(actual), Some(record)) if record.start_time == actual => {}
            (_, Some(record)) => unregister_launch(dir, pid, &record.launch_id),
            (None, None) => {
                // Corrupt or legacy record for a dead PID (never follow symlinks).
                if std::fs::symlink_metadata(&path)
                    .is_ok_and(|m| m.is_file() && !m.file_type().is_symlink())
                {
                    let _ = std::fs::remove_file(path);
                }
            }
            (Some(_), None) => {}
        }
    }
}

/// Inspect `dir` cheaply without calling `sysinfo`: returns `(has_records, has_spawning)`.
fn scan_launches_dir(dir: &Path) -> (bool, bool) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return (false, false);
    };
    let mut has_records = false;
    let mut has_spawning = false;
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            continue;
        };
        if name.starts_with(SPAWNING_PREFIX) {
            has_spawning = true;
        } else if name.ends_with(".json") {
            has_records = true;
        }
        if has_records && has_spawning {
            break;
        }
    }
    (has_records, has_spawning)
}

/// Whether a `.spawning-*` barrier belongs to a live Patchbay process; prunes stale ones.
fn spawning_marker_live(path: &Path) -> bool {
    let Ok(meta) = std::fs::symlink_metadata(path) else {
        return false;
    };
    if meta.file_type().is_symlink() || !meta.is_file() {
        return false;
    }
    if meta
        .modified()
        .ok()
        .and_then(|mtime| SystemTime::now().duration_since(mtime).ok())
        .is_some_and(|age| age > SPAWNING_MAX_AGE)
    {
        let _ = std::fs::remove_file(path);
        return false;
    }
    let mut bytes = Vec::new();
    let Ok(_) = std::fs::File::open(path).and_then(|f| f.take(1024).read_to_end(&mut bytes)) else {
        return false;
    };
    let Ok(marker) = serde_json::from_slice::<SpawningMarker>(&bytes) else {
        let _ = std::fs::remove_file(path);
        return false;
    };
    let live = process_start_time(marker.pid)
        .is_some_and(|actual| marker.start_time == 0 || actual == marker.start_time);
    if !live {
        let _ = std::fs::remove_file(path);
    }
    live
}

fn has_live_spawning_markers(dir: &Path) -> bool {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return false;
    };
    let mut live = false;
    for entry in entries.flatten() {
        let path = entry.path();
        if path
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| n.starts_with(SPAWNING_PREFIX))
            && spawning_marker_live(&path)
        {
            live = true;
        }
    }
    live
}

/// Walk at most [`MAX_ANCESTOR_HOPS`] ancestor PIDs using targeted single-PID queries.
fn ancestor_chain(start_pid: u32) -> Vec<(u32, u64)> {
    use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System};
    let mut system = System::new();
    let mut chain = Vec::with_capacity(MAX_ANCESTOR_HOPS);
    let mut current = Some(Pid::from_u32(start_pid));
    for _ in 0..MAX_ANCESTOR_HOPS {
        let Some(pid) = current else {
            break;
        };
        system.refresh_processes_specifics(
            ProcessesToUpdate::Some(&[pid]),
            false,
            ProcessRefreshKind::nothing(),
        );
        let Some(process) = system.process(pid) else {
            break;
        };
        chain.push((pid.as_u32(), process.start_time()));
        let parent = process.parent();
        if parent == Some(pid) {
            break;
        }
        current = parent;
    }
    chain
}

fn match_ancestors(dir: &Path, ancestors: &[(u32, u64)]) -> Option<LaunchRecord> {
    for &(pid, start_time) in ancestors {
        let path = dir.join(format!("{pid}.json"));
        let Some(record) = read_launch_record_at(&path, pid) else {
            continue;
        };
        if start_time > 0 && record.start_time == start_time {
            return Some(record);
        }
        // Leftover record for a reused PID: remove only if it still holds the stale launch_id.
        unregister_launch(dir, pid, &record.launch_id);
    }
    None
}

/// Walk ancestor PIDs of the current process and return the first valid launch record in `dir`.
pub(crate) fn resolve_launch(dir: &Path) -> Option<LaunchRecord> {
    resolve_launch_from(dir, std::process::id())
}

fn resolve_launch_from(dir: &Path, start_pid: u32) -> Option<LaunchRecord> {
    if !dir.is_absolute() {
        return None;
    }
    let meta = std::fs::symlink_metadata(dir).ok()?;
    if !meta.is_dir() || meta.file_type().is_symlink() {
        return None;
    }
    // Fast path for non-Patchbay Muse runs: avoid querying the OS process table when empty.
    let (has_records, has_spawning) = scan_launches_dir(dir);
    if !has_records && !has_spawning {
        return None;
    }
    let ancestors = ancestor_chain(start_pid);
    if let Some(record) = match_ancestors(dir, &ancestors) {
        return Some(record);
    }
    if has_spawning {
        let deadline = Instant::now() + SPAWN_WAIT_LIMIT;
        while Instant::now() < deadline {
            if !has_live_spawning_markers(dir) {
                if let Some(record) = match_ancestors(dir, &ancestors) {
                    return Some(record);
                }
                break;
            }
            std::thread::sleep(SPAWN_POLL_INTERVAL);
            if let Some(record) = match_ancestors(dir, &ancestors) {
                return Some(record);
            }
        }
        if let Some(record) = match_ancestors(dir, &ancestors) {
            return Some(record);
        }
    }
    // Clean up any leftover records from crashed Patchbay processes so later external runs
    // hit the empty-directory fast path.
    prune_dead_launches(dir, 0);
    None
}

fn read_launch_record_at(path: &Path, pid: u32) -> Option<LaunchRecord> {
    let meta = std::fs::symlink_metadata(path).ok()?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return None;
    }
    let mut bytes = Vec::new();
    std::fs::File::open(path)
        .ok()?
        .take(LAUNCH_RECORD_LIMIT + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.len() as u64 > LAUNCH_RECORD_LIMIT {
        return None;
    }
    let record: LaunchRecord = serde_json::from_slice(&bytes).ok()?;
    (record.pid == pid
        && record.start_time > 0
        && !record.launch_id.is_empty()
        && record.provider == Adapter::Muse.name()
        && !record.session.is_empty()
        && record.report_dir.as_ref().is_none_or(|p| p.is_absolute())
        && (record.report_dir.is_some() || record.secret_guard))
        .then_some(record)
}

/// Whether a Muse hook payload comes from a subagent (`SubagentStart`/`SubagentStop`
/// or any event carrying `child_session_id`, `subagent_id`, or `agent_id`).
pub(super) fn subagent(input: &Value) -> bool {
    if matches!(
        input.get("hook_event_name").and_then(Value::as_str),
        Some("SubagentStart" | "SubagentStop")
    ) {
        return true;
    }
    ["child_session_id", "subagent_id", "agent_id"]
        .iter()
        .any(|key| {
            input
                .get(*key)
                .and_then(Value::as_str)
                .is_some_and(|s| !s.is_empty())
        })
}

/// Normalize Muse hook payloads into the canonical snake_case form `normalize` reads.
pub(super) fn canonical(input: &Value) -> Option<Value> {
    let mut out = input.as_object()?.clone();
    let event = out.get("hook_event_name")?.as_str()?.to_owned();
    if event == hook_event::STOP
        && let Some(error) = out
            .get("error")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|error| !error.is_empty())
            .map(str::to_owned)
    {
        out.insert("hook_event_name".into(), json!(hook_event::STOP_FAILURE));
        if !out
            .get("message")
            .and_then(Value::as_str)
            .is_some_and(|m| !m.trim().is_empty())
        {
            out.insert("message".into(), json!(error));
        }
        let lower = error.to_ascii_lowercase();
        if lower.contains("rate limit") || lower.contains(super::RATE_LIMIT) {
            out.insert("error".into(), json!(super::RATE_LIMIT));
        } else if lower.contains("billing") {
            out.insert("error".into(), json!(super::BILLING_ERROR));
        }
    }
    if let Some(name) = out
        .get("tool_name")
        .and_then(Value::as_str)
        .map(str::to_owned)
    {
        out.insert("tool_name".into(), json!(tool_name(&name)));
    }
    if let Some(tool_input_val) = out.remove("tool_input") {
        out.insert("tool_input".into(), tool_input(tool_input_val));
    }
    Some(Value::Object(out))
}

fn tool_name(name: &str) -> &str {
    match name {
        "bash" | "shell" | "run_command" | "execute_command" | "shell_command" | "exec_command" => {
            "Bash"
        }
        "read" | "read_file" | "view_file" => "Read",
        "write" | "write_file" | "create_file" => "Write",
        // Leave `apply_patch` for `agent_hooks::normalize` so `patched_file` extracts its target.
        "edit" | "edit_file" | "str_replace" => "Edit",
        "glob" | "find_files" | "find_by_name" => "Glob",
        "grep" | "grep_search" | "search" => "Grep",
        "ask_user_question" | "ask_question" => "AskUserQuestion",
        other => other,
    }
}

/// Rename alternate argument fields to the keys Patchbay reads; preserve canonical keys.
fn tool_input(mut args: Value) -> Value {
    let Some(fields) = args.as_object_mut() else {
        return args;
    };
    for (from, to) in [
        ("CommandLine", "command"),
        ("cmd", "command"),
        ("Path", "file_path"),
        ("AbsolutePath", "file_path"),
        ("TargetFile", "file_path"),
        ("filePath", "file_path"),
        ("SearchPath", "path"),
        ("SearchDirectory", "path"),
        ("DirectoryPath", "path"),
        ("directory", "path"),
        ("Pattern", "pattern"),
    ] {
        if !fields.contains_key(to)
            && let Some(value) = fields.remove(from)
        {
            fields.insert(to.into(), value);
        }
    }
    if let Some(questions) = fields.get_mut("questions").and_then(Value::as_array_mut) {
        for question in questions.iter_mut().filter_map(Value::as_object_mut) {
            if !question.contains_key("multi_select")
                && !question.contains_key("multiSelect")
                && let Some(multi) = question.remove("is_multi_select")
            {
                question.insert("multi_select".into(), multi);
            }
        }
    }
    args
}

/// Validate Muse's `settings.json` structure before reading or updating hooks.
pub(super) fn validate(value: &Value) -> Result<()> {
    let object = value
        .as_object()
        .context("Muse configuration must be an object")?;
    if let Some(version) = object.get("schema_version") {
        anyhow::ensure!(
            version.as_u64() == Some(SCHEMA_VERSION),
            "Unsupported Muse settings schema_version; expected {SCHEMA_VERSION}"
        );
    }
    if let Some(hooks) = object.get("hooks") {
        let hooks = hooks
            .as_object()
            .context("Malformed Muse hooks: expected object")?;
        for groups in hooks.values() {
            for group in groups
                .as_array()
                .context("Malformed Muse hooks: expected matcher array")?
            {
                anyhow::ensure!(group.is_object(), "Malformed Muse hook matcher");
                let handlers = group
                    .get("hooks")
                    .and_then(Value::as_array)
                    .context("Malformed Muse hook handlers")?;
                anyhow::ensure!(
                    handlers.iter().all(Value::is_object),
                    "Malformed Muse hook handler"
                );
            }
        }
    }
    Ok(())
}

fn command_for_shell(reporter: &Path, launches_dir: &Path) -> Result<String> {
    let reporter = reporter.to_str().context("Reporter path must be UTF-8")?;
    let launches = launches_dir
        .to_str()
        .context("Muse launches path must be UTF-8")?;
    if cfg!(windows) {
        let quoted = format!(
            "& '{}' report-status muse '{}'",
            crate::context::powershell_escape(reporter),
            crate::context::powershell_escape(launches)
        );
        use base64::Engine;
        let bytes: Vec<_> = quoted.encode_utf16().flat_map(u16::to_le_bytes).collect();
        Ok(format!(
            "powershell.exe -NoProfile -NonInteractive -EncodedCommand {}",
            base64::engine::general_purpose::STANDARD.encode(bytes)
        ))
    } else {
        Ok(format!(
            "'{}' report-status muse '{}'",
            reporter.replace('\'', "'\\''"),
            launches.replace('\'', "'\\''")
        ))
    }
}

pub(super) fn handler_for(reporter: &Path, launches_dir: &Path, event: &str) -> Result<Value> {
    Ok(json!({
        "type": "command",
        "command": command_for_shell(reporter, launches_dir)?,
        "timeout": hook_timeout(event),
    }))
}

fn owned(handler_value: &Value, reporter: &Path, launches_dir: &Path) -> bool {
    if handler_value.get("type").and_then(Value::as_str) != Some("command")
        || handler_value.get("args").is_some()
        || handler_value.get("statusMessage").is_some()
    {
        return false;
    }
    let Some(cmd) = handler_value.get("command").and_then(Value::as_str) else {
        return false;
    };
    if command_for_shell(reporter, launches_dir).is_ok_and(|expected| expected == cmd) {
        return true;
    }
    // Also recognise an earlier install for the same reporter with a different launches_dir.
    let Some(reporter_str) = reporter.to_str() else {
        return false;
    };
    if cfg!(windows) {
        let Some(encoded) =
            cmd.strip_prefix("powershell.exe -NoProfile -NonInteractive -EncodedCommand ")
        else {
            return false;
        };
        use base64::Engine;
        let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(encoded) else {
            return false;
        };
        let (pairs, remainder) = bytes.as_chunks::<2>();
        if !remainder.is_empty() {
            return false;
        }
        let units: Vec<u16> = pairs.iter().copied().map(u16::from_le_bytes).collect();
        let Ok(decoded) = String::from_utf16(&units) else {
            return false;
        };
        let prefix = format!(
            "& '{}' report-status muse ",
            crate::context::powershell_escape(reporter_str)
        );
        decoded.starts_with(&prefix)
    } else {
        let prefix = format!(
            "'{}' report-status muse ",
            reporter_str.replace('\'', "'\\''")
        );
        cmd.starts_with(&prefix)
    }
}

/// Install or remove Patchbay's Muse hook handlers, preserving `schema_version: 1`
/// and all user settings and hooks.
pub(super) fn update(
    mut value: Value,
    reporter: &Path,
    launches_dir: &Path,
    install: bool,
) -> Result<Value> {
    validate(&value)?;
    if value.get("hooks").is_none() && !install {
        return Ok(value);
    }
    let root = value.as_object_mut().context("Expected an object")?;
    if install {
        root.insert("schema_version".into(), json!(SCHEMA_VERSION));
    }
    let mut removed_any = false;
    if let Some(hooks) = root.get_mut("hooks").and_then(Value::as_object_mut) {
        let mut emptied_events = Vec::new();
        for (event, groups) in hooks.iter_mut() {
            let Some(groups) = groups.as_array_mut() else {
                continue;
            };
            let mut removed_here = false;
            groups.retain_mut(|group| {
                let handlers = group["hooks"].as_array_mut().unwrap();
                let before = handlers.len();
                handlers.retain(|h| !owned(h, reporter, launches_dir));
                if handlers.len() < before {
                    removed_here = true;
                    removed_any = true;
                }
                !handlers.is_empty() || before == 0
            });
            if removed_here && groups.is_empty() {
                emptied_events.push(event.clone());
            }
        }
        for event in emptied_events {
            hooks.remove(&event);
        }
    }
    if install {
        let hooks = root
            .entry("hooks")
            .or_insert_with(|| json!({}))
            .as_object_mut()
            .context("Expected hooks object")?;
        for &event in EVENTS {
            hooks
                .entry(event)
                .or_insert_with(|| json!([]))
                .as_array_mut()
                .context("Expected matcher array")?
                .push(json!({"hooks": [handler_for(reporter, launches_dir, event)?]}));
        }
    } else if removed_any
        && root
            .get("hooks")
            .and_then(Value::as_object)
            .is_some_and(serde_json::Map::is_empty)
    {
        root.remove("hooks");
    }
    Ok(value)
}

/// Whether Patchbay's Muse hooks are installed for `reporter` and `launches_dir`.
pub(super) fn installed(value: &Value, reporter: &Path, launches_dir: &Path) -> bool {
    if value.get("schema_version").and_then(Value::as_u64) != Some(SCHEMA_VERSION) {
        return false;
    }
    EVENTS.iter().all(|event| {
        let Ok(expected) = handler_for(reporter, launches_dir, event) else {
            return false;
        };
        value
            .get("hooks")
            .and_then(|h| h.get(*event))
            .and_then(Value::as_array)
            .is_some_and(|groups| {
                groups.iter().any(|g| {
                    g.get("hooks")
                        .and_then(Value::as_array)
                        .is_some_and(|hs| hs.contains(&expected))
                })
            })
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn capture(name: &str) -> Value {
        let path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("tests/fixtures/hooks/muse")
            .join(format!("{name}.json"));
        serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap()
    }

    fn temp_dir() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("patchbay-muse-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn captured_muse_fixtures_normalize_and_filter_subagents() {
        let start = canonical(&capture("session-start")).unwrap();
        assert!(!subagent(&start));
        let start = super::super::normalize(Adapter::Muse, &start).unwrap();
        assert_eq!(start.event, hook_event::SESSION_START);
        assert_eq!(start.source.as_deref(), Some("startup"));
        assert!(start.turn.is_none());

        let prompt = canonical(&capture("user-prompt-submit")).unwrap();
        assert!(!subagent(&prompt));
        let prompt = super::super::normalize(Adapter::Muse, &prompt).unwrap();
        assert_eq!(prompt.event, hook_event::USER_PROMPT_SUBMIT);
        assert_eq!(
            prompt.prompt.as_deref(),
            Some("Reply with PATCHBAY_VALIDATION")
        );
        assert!(prompt.turn.is_some());

        let stop = canonical(&capture("stop")).unwrap();
        assert!(!subagent(&stop));
        let stop = super::super::normalize(Adapter::Muse, &stop).unwrap();
        assert_eq!(stop.event, hook_event::STOP);
        assert_eq!(
            stop.reply.as_deref(),
            Some("echo: Reply with PATCHBAY_VALIDATION")
        );
        assert_eq!(stop.turn, prompt.turn);

        let end = canonical(&capture("session-end")).unwrap();
        let end = super::super::normalize(Adapter::Muse, &end).unwrap();
        assert_eq!(end.event, hook_event::SESSION_END);

        // LLM call events are ignored by Patchbay status normalization.
        assert!(
            super::super::normalize(Adapter::Muse, &canonical(&capture("pre-llm-call")).unwrap())
                .is_none()
        );
        assert!(
            super::super::normalize(
                Adapter::Muse,
                &canonical(&capture("post-llm-call")).unwrap()
            )
            .is_none()
        );

        // Subagent lifecycle fixtures are identified as subagents.
        assert!(subagent(&capture("subagent-start")));
        assert!(subagent(&capture("subagent-stop")));
    }

    #[test]
    fn stop_error_and_subagent_secret_guard_are_normalized() {
        let mut failed = capture("stop");
        failed["error"] = json!("rate limit exceeded");
        let failed = canonical(&failed).unwrap();
        let event = super::super::normalize(Adapter::Muse, &failed).unwrap();
        assert_eq!(event.event, hook_event::STOP_FAILURE);
        assert_eq!(event.message.as_deref(), Some("rate limit exceeded"));
        assert!(event.usage_limit);

        // A subagent PreToolUse is still normalized so secret_guard blocks secret reads.
        let child_tool = json!({
            "hook_event_name": "PreToolUse",
            "session_id": "00000000-0000-4000-8000-000000000003",
            "child_session_id": "00000000-0000-4000-8000-000000000003",
            "subagent_id": "explorer",
            "turn_id": "00000000-0000-4000-8000-000000000003",
            "tool_name": "read_file",
            "tool_input": {"Path": "/repo/.env"}
        });
        assert!(subagent(&child_tool));
        let normalized = canonical(&child_tool).unwrap();
        assert_eq!(normalized["tool_name"], "Read");
        assert_eq!(normalized["tool_input"]["file_path"], "/repo/.env");
        assert!(super::super::secret_guard(&normalized).is_some());

        // `apply_patch` retains its tool name through canonicalization so normalize extracts
        // the patched file target and maps it to Edit.
        let patch = json!({
            "hook_event_name": "PreToolUse",
            "session_id": "00000000-0000-4000-8000-000000000001",
            "turn_id": "00000000-0000-4000-8000-000000000002",
            "tool_name": "apply_patch",
            "tool_input": {"patch": "*** Begin Patch\n*** Update File: src/lib.rs\n@@\n-a\n+b\n*** End Patch"}
        });
        let patch_event =
            super::super::normalize(Adapter::Muse, &canonical(&patch).unwrap()).unwrap();
        assert_eq!(patch_event.tool.as_deref(), Some("Edit"));
        assert!(patch_event.file_target);
        assert_eq!(patch_event.target.as_deref(), Some("src/lib.rs"));

        // `Pattern` normalizes to `pattern`, so Glob checks it for secrets while Grep regex
        // patterns against non-secret files are not falsely denied.
        let grep = canonical(&json!({
            "hook_event_name": "PreToolUse",
            "tool_name": "grep_search",
            "tool_input": {"Pattern": ".env", "SearchPath": "README.md"}
        }))
        .unwrap();
        assert!(super::super::secret_guard(&grep).is_none());
        let glob = canonical(&json!({
            "hook_event_name": "PreToolUse",
            "tool_name": "find_files",
            "tool_input": {"Pattern": ".env"}
        }))
        .unwrap();
        assert!(super::super::secret_guard(&glob).is_some());
    }

    #[test]
    fn settings_schema_version_and_hooks_install_and_remove_cleanly() {
        let reporter = Path::new("/opt/patchbay/patchbay-status-v1");
        let launches = Path::new("/opt/patchbay/muse-launches");

        // Fresh empty settings gets schema_version: 1.
        let installed_fresh = update(json!({}), reporter, launches, true).unwrap();
        assert_eq!(installed_fresh["schema_version"], json!(1));
        assert!(installed(&installed_fresh, reporter, launches));
        assert_eq!(
            installed_fresh["hooks"]["PreToolUse"][0]["hooks"][0]["timeout"],
            json!(super::super::QUESTION_HOOK_TIMEOUT)
        );
        assert_eq!(
            installed_fresh["hooks"]["PermissionRequest"][0]["hooks"][0]["timeout"],
            json!(super::super::QUESTION_HOOK_TIMEOUT)
        );
        assert_eq!(
            installed_fresh["hooks"]["Stop"][0]["hooks"][0]["timeout"],
            json!(super::super::HOOK_TIMEOUT)
        );
        assert!(
            installed_fresh["hooks"]["Stop"][0]["hooks"][0]
                .get("statusMessage")
                .is_none()
        );
        // Reinstalling is idempotent and does not duplicate handlers.
        assert_eq!(
            update(installed_fresh.clone(), reporter, launches, true).unwrap(),
            installed_fresh
        );
        // Preserves user settings and user hooks while removing only Patchbay handlers.
        let user_settings = json!({
            "schema_version": 1,
            "run": {"system_prompt_append": "Always be concise."},
            "hooks": {
                "Stop": [{"hooks": [{"type": "command", "command": "echo user"}]}]
            }
        });
        let with_hooks = update(user_settings.clone(), reporter, launches, true).unwrap();
        assert!(installed(&with_hooks, reporter, launches));
        assert_eq!(with_hooks["run"], user_settings["run"]);
        let uninstalled = update(with_hooks, reporter, launches, false).unwrap();
        assert_eq!(uninstalled, user_settings);
        assert!(!installed(&uninstalled, reporter, launches));

        // Reject unsupported schema_version without modifying.
        assert!(validate(&json!({"schema_version": 2})).is_err());
        assert!(update(json!({"schema_version": 2}), reporter, launches, true).is_err());
        assert!(validate(&json!({"schema_version": "1"})).is_err());
        assert!(validate(&json!({"hooks": []})).is_err());
    }

    #[test]
    fn launch_registry_validates_start_time_waits_for_spawn_and_guards_cleanup() {
        let dir = temp_dir();
        let report_dir = dir.join("reports");
        std::fs::create_dir_all(&report_dir).unwrap();
        let pid = std::process::id();
        let start_time = process_start_time(pid).unwrap();
        let record = LaunchRecord {
            launch_id: "launch-1".into(),
            pid,
            start_time,
            session: "muse-session".into(),
            generation: 7,
            provider: "muse".into(),
            report_dir: Some(report_dir.clone()),
            secret_guard: true,
            read_only_lead: false,
            component: Some("plan".into()),
            bridge_endpoint: Some(dir.join("endpoint")),
            bridge_token: Some("tok-1".into()),
        };
        register_launch(&dir, &record).unwrap();
        assert_eq!(resolve_launch(&dir), Some(record.clone()));

        // Late cleanup from an earlier launch id must not delete a newer record for the same PID.
        unregister_launch(&dir, pid, "older-launch");
        assert_eq!(resolve_launch(&dir), Some(record.clone()));
        unregister_launch(&dir, pid, "launch-1");
        assert_eq!(resolve_launch(&dir), None);

        // A stale leftover record with a mismatched start_time (reused PID) does not match
        // and is pruned on lookup.
        let stale = LaunchRecord {
            launch_id: "stale-launch".into(),
            start_time: start_time.saturating_sub(10).max(1),
            ..record.clone()
        };
        if stale.start_time != start_time {
            register_launch(&dir, &stale).unwrap();
            assert_eq!(resolve_launch(&dir), None);
            assert!(!dir.join(format!("{pid}.json")).exists());
        }

        // A guarded record with no report_dir is still valid so secret_guard stays active.
        let guard_only = LaunchRecord {
            launch_id: "guard-only".into(),
            report_dir: None,
            secret_guard: true,
            ..record.clone()
        };
        register_launch(&dir, &guard_only).unwrap();
        assert_eq!(resolve_launch(&dir), Some(guard_only));
        unregister_launch(&dir, pid, "guard-only");

        // A spawning barrier makes lookup wait until `<pid>.json` is registered.
        let barrier = begin_spawn(&dir).unwrap();
        let delayed_dir = dir.clone();
        let delayed_record = record.clone();
        let writer = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(40));
            register_launch(&delayed_dir, &delayed_record).unwrap();
            drop(barrier);
        });
        assert_eq!(resolve_launch(&dir), Some(record.clone()));
        writer.join().unwrap();
        unregister_launch(&dir, pid, "launch-1");

        // Parent PID resolution works for child processes.
        let chain = ancestor_chain(pid);
        if let Some(&(parent_pid, parent_start)) = chain.get(1)
            && parent_start > 0
        {
            let parent_record = LaunchRecord {
                launch_id: "parent-launch".into(),
                pid: parent_pid,
                start_time: parent_start,
                ..record.clone()
            };
            register_launch(&dir, &parent_record).unwrap();
            assert_eq!(resolve_launch(&dir), Some(parent_record));
            unregister_launch(&dir, parent_pid, "parent-launch");
        }

        // Relative paths are rejected.
        assert_eq!(resolve_launch(Path::new("relative/muse-launches")), None);

        // Symlinked launch records and directories are rejected.
        #[cfg(unix)]
        {
            let real = dir.join("real.json");
            std::fs::write(&real, serde_json::to_vec(&record).unwrap()).unwrap();
            std::os::unix::fs::symlink(&real, dir.join(format!("{pid}.json"))).unwrap();
            assert_eq!(resolve_launch(&dir), None);
            let link_dir = dir.join("link-dir");
            std::os::unix::fs::symlink(&dir, &link_dir).unwrap();
            assert_eq!(resolve_launch(&link_dir), None);
        }
        std::fs::remove_dir_all(dir).unwrap();
    }
}
