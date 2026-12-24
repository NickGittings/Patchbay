//! Antigravity CLI hooks. Payloads are camelCase and carry no turn identity, so the
//! reporter first reads them as the snake_case input the other providers send. The hook
//! file holds named groups, and Patchbay owns exactly one of them.
//! Captured behavior is recorded in `docs/provider-validation.md`.
use super::{Adapter, atomic_replace, event_handler, hook_event};
use anyhow::{Context, Result};
use serde_json::{Value, json};
use std::io::Read;
use std::path::Path;

/// The hook group Patchbay installs and removes as a whole.
pub(super) const GROUP: &str = "patchbay-status";
/// Fires before each model call. The first call of a turn (`invocationNum` 0) stands in
/// for the `UserPromptSubmit` event Antigravity doesn't send.
pub(super) const PRE_INVOCATION: &str = "PreInvocation";
pub(super) const EVENTS: &[&str] = &[
    hook_event::SESSION_START,
    PRE_INVOCATION,
    hook_event::PRE_TOOL_USE,
    hook_event::POST_TOOL_USE,
    hook_event::STOP,
];
/// Tool events take matcher groups; lifecycle events take handlers directly.
const TOOL_EVENTS: &[&str] = &[hook_event::PRE_TOOL_USE, hook_event::POST_TOOL_USE];
/// Prefix of each conversation's current turn id, in the session's journal folder.
const TURN_FILE: &str = "antigravity-turn";
pub(crate) const BRIEFING_LIMIT: usize = 256 * 1024;

/// The payload as `normalize` reads it, or `None` for events Patchbay ignores. A
/// subagent's events are kept, so the secret guard still sees its tools; [`subagent`]
/// tells the reporter not to report them.
pub(super) fn canonical(input: &Value) -> Option<Value> {
    let event = match input.get("hookEventName")?.as_str()? {
        PRE_INVOCATION => {
            // Later calls in a turn follow tool results; only the first starts the turn.
            if input.get("invocationNum").and_then(Value::as_u64) != Some(0) {
                return None;
            }
            hook_event::USER_PROMPT_SUBMIT
        }
        // A turn that continues on its own isn't finished yet.
        hook_event::STOP if input.get("fullyIdle").and_then(Value::as_bool) == Some(false) => {
            return None;
        }
        // A Stop carrying an error failed the turn rather than completing it cleanly.
        hook_event::STOP
            if input
                .get("error")
                .and_then(Value::as_str)
                .is_some_and(|error| !error.trim().is_empty()) =>
        {
            hook_event::STOP_FAILURE
        }
        hook_event::STOP => hook_event::STOP,
        hook_event::SESSION_START => hook_event::SESSION_START,
        hook_event::SESSION_END => hook_event::SESSION_END,
        hook_event::PRE_TOOL_USE => hook_event::PRE_TOOL_USE,
        hook_event::POST_TOOL_USE
            if input
                .get("error")
                .and_then(Value::as_str)
                .is_some_and(|error| !error.trim().is_empty()) =>
        {
            hook_event::POST_TOOL_USE_FAILURE
        }
        hook_event::POST_TOOL_USE => hook_event::POST_TOOL_USE,
        _ => return None,
    };
    let conversation = input.get("conversationId")?.as_str()?;
    // `SessionStart` carries no source. `/clear` starts a new conversation with one, so it
    // switches conversations as a Claude `clear` does; a nested `agy -p` run from the
    // terminal can't be told apart from that.
    let mut out = json!({
        "hook_event_name": event,
        "session_id": conversation,
    });
    if event == hook_event::USER_PROMPT_SUBMIT
        && let Some(prompt) = input.get("lastUserInput").and_then(Value::as_str)
    {
        out["prompt"] = json!(prompt);
    }
    if matches!(
        event,
        hook_event::STOP_FAILURE | hook_event::POST_TOOL_USE_FAILURE
    ) && let Some(error) = input
        .get("error")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|error| !error.is_empty())
    {
        out["message"] = json!(error);
        if event == hook_event::STOP_FAILURE
            && let Some(code) = classify_stop_error(error)
        {
            out["error"] = json!(code);
        }
    }
    if let Some(call) = input.get("toolCall").filter(|call| !call.is_null()) {
        out["tool_name"] = json!(tool_name(call.get("name")?.as_str()?));
        out["tool_input"] = tool_input(call.get("args").cloned().unwrap_or_else(|| json!({})));
        if let Some(id) = call
            .get("id")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|id| !id.is_empty())
        {
            out["tool_call_id"] = json!(id);
        }
    }
    Some(out)
}

/// Classify verified Antigravity stop errors into Patchbay's canonical failure codes so
/// usage-limit holds and model-not-found checks apply consistently.
fn classify_stop_error(error: &str) -> Option<&'static str> {
    let lower = error.to_ascii_lowercase();
    if lower.contains(super::RATE_LIMIT)
        || lower.contains("rate limit")
        || lower.contains("resource_exhausted")
        || lower.contains("resource exhausted")
        || lower.contains("too many requests")
        || lower.contains("quota exceeded")
        || lower.contains("quota exhausted")
        || lower.contains("usage limit")
        || lower.contains("http 429")
        || lower.contains("status 429")
        || lower.contains("error 429")
        || lower.contains("code 429")
    {
        Some(super::RATE_LIMIT)
    } else if lower.contains(super::BILLING_ERROR) || lower.contains("billing") {
        Some(super::BILLING_ERROR)
    } else if lower.contains(super::MODEL_NOT_FOUND)
        || (lower.contains("model")
            && (lower.contains("not found")
                || lower.contains("does not exist")
                || lower.contains("not supported")
                || lower.contains("invalid model")
                || lower.contains("unknown model")))
    {
        Some(super::MODEL_NOT_FOUND)
    } else {
        None
    }
}

/// Whether the raw payload comes from a subagent, which runs in its own conversation
/// under the session's root one.
pub(super) fn subagent(input: &Value) -> bool {
    let conversation = input.get("conversationId").and_then(Value::as_str);
    input
        .get("rootConversationId")
        .and_then(Value::as_str)
        .is_some_and(|root| !root.is_empty() && Some(root) != conversation)
}

/// Add a `Stop`'s final reply, which Antigravity leaves out, from its transcript.
pub(super) fn add_reply(input: &mut Value) {
    if input["hook_event_name"] == hook_event::STOP
        && let Some(home) = crate::adapters::antigravity_home()
        && let Some(reply) = input["session_id"]
            .as_str()
            .and_then(|id| last_reply(&home, id))
    {
        input["last_assistant_message"] = json!(reply);
    }
}

/// Bytes read from the end of a transcript for the final reply.
const TRANSCRIPT_TAIL: u64 = 1024 * 1024;

/// The turn's final model message, from the transcript Antigravity keeps for conversation
/// `id` under `home`. The path is built from the id, never taken from the payload.
fn last_reply(home: &Path, id: &str) -> Option<String> {
    use std::io::{Seek, SeekFrom};
    if !crate::adapters::valid_id(id) {
        return None;
    }
    let logs = home
        .join("brain")
        .join(id)
        .join(".system_generated")
        .join("logs");
    let mut file = ["transcript_full.jsonl", "transcript.jsonl"]
        .iter()
        .find_map(|name| std::fs::File::open(logs.join(name)).ok())?;
    let len = file.metadata().ok()?.len();
    let start = len.saturating_sub(TRANSCRIPT_TAIL);
    file.seek(SeekFrom::Start(start)).ok()?;
    let mut bytes = Vec::new();
    file.take(TRANSCRIPT_TAIL).read_to_end(&mut bytes).ok()?;
    let text = String::from_utf8_lossy(&bytes);
    let mut lines = text.lines();
    if start > 0 {
        // Sought mid-file; discard the likely-partial first line.
        lines.next();
    }
    // Only the current turn's steps: those after its user input.
    let mut reply = None;
    for step in lines.filter_map(|line| serde_json::from_str::<Value>(line).ok()) {
        match step.get("type").and_then(Value::as_str) {
            Some("USER_INPUT") => reply = None,
            Some("PLANNER_RESPONSE") => {
                if let Some(content) = step
                    .get("content")
                    .and_then(Value::as_str)
                    .filter(|c| !c.trim().is_empty())
                {
                    reply = Some(content.to_owned());
                }
            }
            _ => {}
        }
    }
    reply
}

fn tool_name(name: &str) -> &str {
    match name {
        "run_command" => "Bash",
        "read_file" | "view_file" => "Read",
        "write_file" | "write_to_file" => "Write",
        "edit_file" | "replace_file_content" | "multi_replace_file_content" => "Edit",
        "grep_search" => "Grep",
        "find_by_name" => "Glob",
        "list_dir" => "LS",
        "search_web" => "WebSearch",
        "read_url_content" => "WebFetch",
        "ask_question" => "AskUserQuestion",
        other => other,
    }
}

/// Rename the argument fields Patchbay reads; everything else passes through.
fn tool_input(mut args: Value) -> Value {
    let Some(fields) = args.as_object_mut() else {
        return args;
    };
    for (from, to) in [
        ("CommandLine", "command"),
        ("Path", "file_path"),
        ("AbsolutePath", "file_path"),
        ("TargetFile", "file_path"),
        // Searches and listings name the file or folder they read.
        ("SearchPath", "path"),
        ("SearchDirectory", "path"),
        ("DirectoryPath", "path"),
        ("Pattern", "glob"),
    ] {
        if !fields.contains_key(to)
            && let Some(value) = fields.remove(from)
        {
            fields.insert(to.into(), value);
        }
    }
    if let Some(questions) = fields.get_mut("questions").and_then(Value::as_array_mut) {
        for question in questions.iter_mut().filter_map(Value::as_object_mut) {
            if let Some(multi) = question.remove("is_multi_select") {
                question.insert("multi_select".into(), multi);
            }
        }
    }
    args
}

/// Give the event its turn: a turn's first model call starts a new one for its
/// conversation, and later events in that conversation belong to it until the next.
/// Keying by conversation keeps a nested resumed run from clobbering the active
/// conversation's turn. A conversation's start or end belongs to no turn, and the start
/// forgets any prior turn for that conversation.
pub(super) fn assign_turn(dir: &Path, input: &mut Value) {
    let Some(conversation) = input
        .get("session_id")
        .and_then(Value::as_str)
        .filter(|id| crate::adapters::valid_id(id))
    else {
        return;
    };
    let file = dir.join(format!("{TURN_FILE}-{conversation}"));
    if input["hook_event_name"] == hook_event::SESSION_START {
        let _ = std::fs::remove_file(&file);
        return;
    }
    if input["hook_event_name"] == hook_event::SESSION_END {
        return;
    }
    let turn = if input["hook_event_name"] == hook_event::USER_PROMPT_SUBMIT {
        let id = uuid::Uuid::new_v4().to_string();
        atomic_replace(&file, id.as_bytes(), false)
            .ok()
            .map(|()| id)
    } else {
        std::fs::read_to_string(&file)
            .ok()
            .map(|id| id.trim().to_owned())
    };
    if let Some(turn) = turn.filter(|id| crate::adapters::valid_id(id)) {
        input["turn_id"] = json!(turn);
    }
}

/// Tools that write a file, and the argument fields that name it.
const WRITE_TOOLS: &[&str] = &[
    "write_file",
    "write_to_file",
    "edit_file",
    "replace_file_content",
    "multi_replace_file_content",
];
const PATH_FIELDS: &[&str] = &["Path", "TargetFile", "AbsolutePath"];

/// What Antigravity will stop to confirm in its terminal before running this raw
/// `PreToolUse` call, as Chat's approval text, or `None` when it runs on its own. In its
/// `auto` mode (macOS and Linux only) it confirms a command run outside its sandbox
/// (`BypassSandbox`) and a write outside every workspace folder. It sends no hook for
/// either confirmation, so the reporter asks in Chat first. On Windows nothing is
/// predicted, and stricter modes confirm more than this can see; those confirmations show
/// as the quiet input wait (`status::TERMINAL_CONFIRM_QUIET_MS` /
/// `status::TERMINAL_CONFIRM_MESSAGE`).
pub(super) fn confirmation(raw: &Value, auto_approved: bool) -> Option<String> {
    if auto_approved {
        return None;
    }
    predict(raw, cfg!(windows), Rules::read)
}

/// [`confirmation`] with the platform and Antigravity's permission rules given. The
/// prediction models `auto` mode, which Antigravity offers only on macOS and Linux
/// (its 1.5.22 changelog: "Windows support coming later"). On Windows nothing is
/// predicted — neither `BypassSandbox` commands nor writes outside the workspace — and a
/// real confirmation from the mode Antigravity runs in shows as the quiet input wait
/// (`status::TERMINAL_CONFIRM_QUIET_MS` / `status::TERMINAL_CONFIRM_MESSAGE`).
fn predict(raw: &Value, windows: bool, rules: impl FnOnce() -> Rules) -> Option<String> {
    if windows {
        return None;
    }
    if raw.get("hookEventName")?.as_str()? != hook_event::PRE_TOOL_USE {
        return None;
    }
    let call = raw.get("toolCall")?;
    let name = call.get("name")?.as_str()?;
    let args = call.get("args")?;
    if name == "run_command" {
        if args.get("BypassSandbox").and_then(Value::as_bool) != Some(true) {
            return None;
        }
        let command = args.get("CommandLine")?.as_str()?.trim();
        if command.is_empty() {
            return None;
        }
        // A command the user's own rules deny never runs, so it is never confirmed.
        if rules().denies(command) {
            return None;
        }
        return Some(format!("Run outside the sandbox: {command}"));
    }
    if !WRITE_TOOLS.contains(&name) {
        return None;
    }
    let path = Path::new(
        PATH_FIELDS
            .iter()
            .find_map(|field| args.get(field)?.as_str())
            .filter(|path| !path.trim().is_empty())?,
    );
    let target = match raw.get("cwd").and_then(Value::as_str) {
        Some(cwd) if path.is_relative() => lexical(&Path::new(cwd).join(path)),
        _ => lexical(path),
    };
    if !target.is_absolute() {
        return None;
    }
    let absolute = |p: &Value| {
        p.as_str()
            .map(Path::new)
            .filter(|p| p.is_absolute())
            .map(lexical)
    };
    let folders: Vec<_> = raw
        .get("workspacePaths")?
        .as_array()?
        .iter()
        .filter_map(absolute)
        .collect();
    // Without its workspace folders, what it confirms can't be told.
    if folders.is_empty() {
        return None;
    }
    // The conversation's own artifacts (plans, task lists) are written without asking.
    let artifacts = raw.get("artifactDirectoryPath").and_then(absolute);
    if folders
        .iter()
        .chain(&artifacts)
        .any(|folder| target.starts_with(folder))
    {
        return None;
    }
    Some(format!("Write outside the workspace: {}", target.display()))
}

/// Antigravity's `command(<prefix>)` rules that bear on a sandbox-bypass confirmation.
#[derive(Default)]
struct Rules {
    /// The `permissions` object of its CLI settings (`settings.json`).
    cli: Option<Value>,
    /// Every project configuration (`~/.gemini/config/projects/*.json`) and the shared
    /// one (`~/.gemini/config/config.json`). Project rules take precedence over the CLI
    /// settings, and which project a session uses can't be told, so any rule in them
    /// that names the command keeps the confirmation.
    others: Vec<Value>,
}

/// Characters that chain, redirect, group or expand in a shell. A prefix rule covers
/// only a command's first part, so a command holding any of them is never settled.
const SHELL_SYNTAX: &[char] = &[
    '&', '|', ';', '<', '>', '(', ')', '{', '}', '$', '`', '\n', '\r',
];

/// Files read at most, and bytes read from each, so a large folder can't stall a hook.
const RULE_FILES: usize = 64;
const RULE_FILE_BYTES: u64 = 1024 * 1024;

impl Rules {
    /// The rules on disk; any file that can't be read adds none.
    fn read() -> Self {
        dirs::home_dir().map_or_else(Self::default, |home| Self::read_from(&home))
    }

    /// [`Rules::read`] under the home folder `home`.
    fn read_from(home: &Path) -> Self {
        let gemini = home.join(".gemini");
        let cli = read_json(&gemini.join("antigravity-cli").join("settings.json"))
            .and_then(|settings| settings.get("permissions").cloned());
        let config = gemini.join("config");
        let mut others: Vec<Value> = read_json(&config.join("config.json")).into_iter().collect();
        if let Ok(entries) = std::fs::read_dir(config.join("projects")) {
            others.extend(
                entries
                    .filter_map(|entry| Some(entry.ok()?.path()))
                    .filter(|path| path.extension().is_some_and(|ext| ext == "json"))
                    .take(RULE_FILES)
                    .filter_map(|path| read_json(&path)),
            );
        }
        Self { cli, others }
    }

    /// Whether the CLI settings' `deny` has a rule for `command`, with no `allow` or
    /// `ask` rule there and no rule anywhere in the other configurations naming it.
    /// Only a denial settles it: whether an `allow` rule skips the confirmation is
    /// unchecked.
    fn denies(&self, command: &str) -> bool {
        if command.contains(SHELL_SYNTAX) {
            return false;
        }
        let Some(cli) = &self.cli else {
            return false;
        };
        let listed = |list: &str| {
            cli.get(list)
                .and_then(Value::as_array)
                .is_some_and(|entries| entries.iter().any(|entry| rule_matches(entry, command)))
        };
        listed("deny")
            && !listed("allow")
            && !listed("ask")
            && !self.others.iter().any(|config| names(config, command))
    }
}

/// Whether any string anywhere in `config` is a rule matching `command`.
fn names(config: &Value, command: &str) -> bool {
    match config {
        Value::Array(items) => items.iter().any(|item| names(item, command)),
        Value::Object(fields) => fields.values().any(|field| names(field, command)),
        entry => rule_matches(entry, command),
    }
}

/// Whether `entry` is a `command(<prefix>)` rule whose prefix is the whole command or
/// its start up to a space.
fn rule_matches(entry: &Value, command: &str) -> bool {
    entry
        .as_str()
        .and_then(|entry| entry.trim().strip_prefix("command("))
        .and_then(|rest| rest.strip_suffix(')'))
        .map(str::trim)
        .filter(|prefix| !prefix.is_empty())
        .is_some_and(|prefix| {
            command
                .strip_prefix(prefix)
                .is_some_and(|rest| rest.is_empty() || rest.starts_with(char::is_whitespace))
        })
}

/// The JSON in the first [`RULE_FILE_BYTES`] of `path`, if it parses.
fn read_json(path: &Path) -> Option<Value> {
    let mut bytes = Vec::new();
    std::fs::File::open(path)
        .ok()?
        .take(RULE_FILE_BYTES)
        .read_to_end(&mut bytes)
        .ok()?;
    serde_json::from_slice(&bytes).ok()
}

/// `path` with `.` and `..` resolved by name, never by reading the file system.
fn lexical(path: &Path) -> std::path::PathBuf {
    use std::path::Component;
    let mut out = std::path::PathBuf::new();
    for part in path.components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other),
        }
    }
    out
}

/// A `PreToolUse` decision in Antigravity's own form. `deny` with its reason returns that
/// reason to the model, which is how Chat answers reach `ask_question`. An approval Chat
/// answered (a `PermissionRequest` decision) becomes `auto_approve`, which skips the
/// terminal confirmation; `allow` would only hand the call back to that confirmation.
pub(super) fn output(value: Value) -> Value {
    let specific = &value["hookSpecificOutput"];
    match specific["permissionDecision"].as_str() {
        Some("deny") => {
            return json!({
                "decision": "deny",
                "reason": specific["permissionDecisionReason"],
            });
        }
        Some("allow") => return json!({"decision": "allow"}),
        _ => {}
    }
    match specific["decision"]["behavior"].as_str() {
        Some("allow") => json!({"decision": "auto_approve"}),
        Some("deny") => json!({
            "decision": "deny",
            "reason": specific["decision"]["message"],
        }),
        _ => value,
    }
}

/// The session's Patchbay briefing as a system message for `SessionStart`. Antigravity
/// has no flag for instructions, so this is how a briefed agent receives its briefing.
pub(super) fn briefing() -> Option<Value> {
    let path = std::path::PathBuf::from(std::env::var_os(crate::context::CONTEXT_ENV)?);
    if !path.is_absolute() {
        return None;
    }
    briefing_message(&path)
}

fn briefing_message(path: &Path) -> Option<Value> {
    use std::io::{Seek, SeekFrom};
    let mut file = std::fs::File::open(path).ok()?;
    let limit = u64::try_from(BRIEFING_LIMIT).ok()?;
    let mut bytes = Vec::new();
    (&file).take(limit + 1).read_to_end(&mut bytes).ok()?;
    let truncated = bytes.len() > BRIEFING_LIMIT;
    if !truncated {
        let text = String::from_utf8(bytes).ok()?;
        if text.trim().is_empty() {
            return None;
        }
        return Some(json!({"injectSteps": [{"systemMessage": {"systemMessage": text}}]}));
    }
    bytes.truncate(BRIEFING_LIMIT);
    let head = valid_utf8_prefix(bytes)?;
    let notice = format!(
        "\n\n[Briefing truncated. Read the rest at {}.]",
        path.display()
    );
    // Chat lead briefings place `## Lead role` at the end. Reserve room for it so large
    // projects never lose lead coordination instructions during SessionStart injection.
    let total_len = file.metadata().ok()?.len();
    let tail_start = total_len.saturating_sub(limit);
    let lead_role = if file.seek(SeekFrom::Start(tail_start)).is_ok() {
        let mut tail_bytes = Vec::new();
        if (&file).take(limit).read_to_end(&mut tail_bytes).is_ok() {
            let skip = if tail_start > 0 {
                tail_bytes
                    .iter()
                    .position(|b| (b & 0b1100_0000) != 0b1000_0000)
                    .unwrap_or(tail_bytes.len())
            } else {
                0
            };
            let tail = String::from_utf8_lossy(&tail_bytes[skip..]);
            let marker = format!("\n{}\n", crate::orchestration::chat::LEAD_ROLE_HEADING);
            tail.rfind(&marker).map(|pos| {
                let section_start =
                    tail_start.saturating_add(u64::try_from(skip + pos + 1).unwrap_or(u64::MAX));
                (section_start, tail[pos + 1..].to_owned())
            })
        } else {
            None
        }
    } else {
        None
    };
    let text = if let Some((section_start, role)) = lead_role
        && notice.len() + 2 + role.len() <= BRIEFING_LIMIT
    {
        let budget = BRIEFING_LIMIT.saturating_sub(notice.len() + 2 + role.len());
        let max_head = usize::try_from(section_start).map_or(budget, |s| budget.min(s));
        let mut end = head.len().min(max_head);
        while end > 0 && !head.is_char_boundary(end) {
            end -= 1;
        }
        let prefix = head[..end].trim_end();
        format!("{prefix}{notice}\n\n{role}")
    } else {
        if head.trim().is_empty() {
            return None;
        }
        format!("{head}{notice}")
    };
    if text.trim().is_empty() {
        return None;
    }
    Some(json!({"injectSteps": [{"systemMessage": {"systemMessage": text}}]}))
}

/// Keep the valid UTF-8 prefix when a byte cap cuts a multibyte character in two.
fn valid_utf8_prefix(bytes: Vec<u8>) -> Option<String> {
    match String::from_utf8(bytes) {
        Ok(text) => Some(text),
        Err(e) if e.utf8_error().error_len().is_none() => {
            let valid = e.utf8_error().valid_up_to();
            let mut bytes = e.into_bytes();
            bytes.truncate(valid);
            String::from_utf8(bytes).ok()
        }
        Err(_) => None,
    }
}

/// Groups of events, each listing handlers or (for tool events) matcher groups.
pub(super) fn validate(value: &Value) -> Result<()> {
    let groups = value
        .as_object()
        .context("Antigravity hooks must be an object of named groups")?;
    for (name, events) in groups {
        let events = events
            .as_object()
            .with_context(|| format!("Malformed Antigravity hook group {name}"))?;
        for (event, handlers) in events {
            anyhow::ensure!(
                handlers
                    .as_array()
                    .is_some_and(|h| h.iter().all(Value::is_object)),
                "Malformed Antigravity {event} hooks in group {name}"
            );
        }
    }
    Ok(())
}

fn group(reporter: &Path) -> Result<Value> {
    let mut group = serde_json::Map::new();
    for &event in EVENTS {
        let handler = event_handler(Adapter::Antigravity, reporter, event)?;
        let entry = if TOOL_EVENTS.contains(&event) {
            json!([{"matcher": ".*", "hooks": [handler]}])
        } else {
            json!([handler])
        };
        group.insert(event.into(), entry);
    }
    Ok(Value::Object(group))
}

/// Replace or remove Patchbay's group, leaving every other group as it was.
pub(super) fn update(mut value: Value, reporter: &Path, install: bool) -> Result<Value> {
    validate(&value)?;
    let groups = value.as_object_mut().context("Expected an object")?;
    groups.remove(GROUP);
    if install {
        groups.insert(GROUP.into(), group(reporter)?);
    }
    Ok(value)
}

/// Whether Patchbay's group is installed exactly as this version writes it.
pub(super) fn installed(value: &Value, reporter: &Path) -> bool {
    group(reporter).is_ok_and(|group| value.get(GROUP) == Some(&group))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn capture(name: &str) -> Value {
        let path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("tests/fixtures/hooks/antigravity")
            .join(format!("{name}.json"));
        serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap()
    }

    fn temp_dir() -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("patchbay-agy-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn captured_payloads_report_turns_tools_and_questions() {
        let journal = temp_dir();
        let event = |name: &str| {
            let mut input = canonical(&capture(name))?;
            assign_turn(&journal, &mut input);
            super::super::normalize(Adapter::Antigravity, &input)
        };
        let start = event("session-start").unwrap();
        assert_eq!(start.event, hook_event::SESSION_START);
        assert!(start.turn.is_none());

        let prompt = event("pre-invocation").unwrap();
        assert_eq!(prompt.event, hook_event::USER_PROMPT_SUBMIT);
        assert_eq!(
            prompt.prompt.as_deref(),
            Some("Read validation.txt and report its exact contents.")
        );
        let turn = prompt.turn.clone().unwrap();
        // A later model call in the same turn is not a new prompt.
        assert!(event("post-invocation").is_none());
        let mut later = capture("pre-invocation");
        later["invocationNum"] = json!(1);
        assert!(canonical(&later).is_none());

        let tool = event("pre-tool-use").unwrap();
        assert_eq!(tool.event, hook_event::PRE_TOOL_USE);
        assert_eq!(tool.tool.as_deref(), Some("Read"));
        assert!(tool.file_target);
        assert_eq!(tool.turn.as_deref(), Some(turn.as_str()));
        assert_eq!(tool.conversation, prompt.conversation);

        let stop = event("stop").unwrap();
        assert_eq!(stop.event, hook_event::STOP);
        assert_eq!(stop.turn.as_deref(), Some(turn.as_str()));
        let mut continuing = capture("stop");
        continuing["fullyIdle"] = json!(false);
        assert!(canonical(&continuing).is_none());
        let mut failed = capture("stop");
        failed["error"] = json!("upstream timeout");
        let mut failed = canonical(&failed).unwrap();
        assign_turn(&journal, &mut failed);
        let failed = super::super::normalize(Adapter::Antigravity, &failed).unwrap();
        assert_eq!(failed.event, hook_event::STOP_FAILURE);
        assert_eq!(failed.message.as_deref(), Some("upstream timeout"));
        assert_eq!(failed.turn.as_deref(), Some(turn.as_str()));

        // `ask-question` comes from its own captured conversation, so it gets its own turn
        // rather than inheriting the first conversation's.
        assert!(event("ask-question").is_none());
        let mut ask_prompt = capture("pre-invocation");
        ask_prompt["conversationId"] = capture("ask-question")["conversationId"].clone();
        let mut ask_prompt = canonical(&ask_prompt).unwrap();
        assign_turn(&journal, &mut ask_prompt);
        let asked = event("ask-question").unwrap();
        assert_eq!(asked.tool.as_deref(), Some("AskUserQuestion"));
        let questions = asked.questions.unwrap();
        assert_eq!(questions.len(), 1);
        assert_eq!(questions[0].question, "Pick a color");
        assert!(!questions[0].multi_select);
        let labels: Vec<_> = questions[0]
            .options
            .iter()
            .map(|o| o.label.as_str())
            .collect();
        assert_eq!(labels, ["Blue", "Red"]);

        // A new prompt starts a new turn.
        let next = event("pre-invocation").unwrap();
        let next_turn = next.turn.unwrap();
        assert_ne!(next_turn, turn);
        // Another conversation's prompt doesn't overwrite this conversation's active turn.
        let mut nested = capture("pre-invocation");
        nested["conversationId"] = json!("22222222-2222-3333-4444-555555555555");
        let mut nested = canonical(&nested).unwrap();
        assign_turn(&journal, &mut nested);
        let after_nested = event("stop").unwrap();
        assert_eq!(after_nested.turn.as_deref(), Some(next_turn.as_str()));
        // `/clear` starts a new conversation that keeps none of the last one's turns.
        let cleared_id = "33333333-2222-3333-4444-555555555555";
        let mut cleared = capture("session-start");
        cleared["conversationId"] = json!(cleared_id);
        let mut cleared = canonical(&cleared).unwrap();
        assign_turn(&journal, &mut cleared);
        assert!(cleared.get("turn_id").is_none());
        let mut stop = capture("stop");
        stop["conversationId"] = json!(cleared_id);
        let mut stop = canonical(&stop).unwrap();
        assign_turn(&journal, &mut stop);
        assert!(stop.get("turn_id").is_none());
        std::fs::remove_dir_all(journal).unwrap();
    }

    #[test]
    fn long_briefings_are_cut_at_a_character_and_say_so() {
        let dir = temp_dir();
        let path = dir.join("brief.md");
        // A two-byte character straddles the limit.
        let limit = BRIEFING_LIMIT;
        let text = format!("{}é tail", "a".repeat(limit - 1));
        std::fs::write(&path, &text).unwrap();
        let message = briefing_message(&path).unwrap();
        let body = message["injectSteps"][0]["systemMessage"]["systemMessage"]
            .as_str()
            .unwrap();
        assert!(body.starts_with(&"a".repeat(limit - 1)));
        assert!(!body.contains('é'));
        assert!(body.contains("Briefing truncated"));
        std::fs::write(&path, "Short").unwrap();
        let message = briefing_message(&path).unwrap();
        assert_eq!(
            message["injectSteps"][0]["systemMessage"]["systemMessage"],
            "Short"
        );
        std::fs::write(&path, "  ").unwrap();
        assert!(briefing_message(&path).is_none());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn confirmations_are_predicted_for_sandbox_bypass_and_writes_outside_the_workspace() {
        let outside = capture("pre-tool-use-outside-write");
        assert_eq!(confirmation(&outside, true), None);
        #[cfg(unix)]
        {
            assert_eq!(
                confirmation(&outside, false).as_deref(),
                Some("Write outside the workspace: /workspace/elsewhere/x.txt")
            );
            let with_path = |name: &str, path: &str| {
                let mut call = outside.clone();
                call["toolCall"] = json!({"name": name, "args": {"Path": path}});
                confirmation(&call, false)
            };
            // Inside a workspace folder, or the conversation's artifacts, it writes on its own.
            assert_eq!(
                with_path("edit_file", "/workspace/patchbay-fixture/a.rs"),
                None
            );
            assert_eq!(with_path("write_file", "src/a.rs"), None);
            let artifacts = format!(
                "{}/plan.md",
                outside["artifactDirectoryPath"].as_str().unwrap()
            );
            assert_eq!(with_path("write_file", &artifacts), None);
            // `..` can't hide a write outside, and a sibling with the same prefix is outside.
            assert!(with_path("edit_file", "/workspace/patchbay-fixture/../other/a.rs").is_some());
            assert!(with_path("edit_file", "/workspace/patchbay-fixture-2/a.rs").is_some());
            assert!(with_path("replace_file_content", "../a.rs").is_some());
            // Reads never ask.
            assert_eq!(with_path("view_file", "/etc/hosts"), None);
            // Without workspace folders nothing can be told.
            let mut unknown = outside.clone();
            unknown["workspacePaths"] = json!([]);
            assert_eq!(confirmation(&unknown, false), None);
            // Blank paths never resolve to cwd and confirm, while alternate path fields still do.
            let mut blank_path = outside.clone();
            blank_path["cwd"] = json!("/workspace/elsewhere");
            blank_path["toolCall"] = json!({"name": "write_file", "args": {"Path": "  "}});
            assert_eq!(confirmation(&blank_path, false), None);
            let mut target_file = outside.clone();
            target_file["toolCall"] = json!({"name": "write_to_file", "args": {"TargetFile": "/workspace/elsewhere/y.txt"}});
            assert_eq!(
                confirmation(&target_file, false).as_deref(),
                Some("Write outside the workspace: /workspace/elsewhere/y.txt")
            );
            let mut multi_workspace = target_file;
            multi_workspace["workspacePaths"] =
                json!(["/workspace/patchbay-fixture", "/workspace/elsewhere"]);
            assert_eq!(confirmation(&multi_workspace, false), None);
        }
        // Only a command run outside the sandbox asks.
        let command = |args: Value| {
            let mut call = outside.clone();
            call["toolCall"] = json!({"name": "run_command", "args": args});
            predict(&call, false, Rules::default)
        };
        assert_eq!(
            command(json!({"CommandLine": "git worktree remove ../x", "BypassSandbox": true}))
                .as_deref(),
            Some("Run outside the sandbox: git worktree remove ../x")
        );
        assert_eq!(command(json!({"CommandLine": "ls"})), None);
        assert_eq!(
            command(json!({"CommandLine": "ls", "BypassSandbox": false})),
            None
        );
        assert_eq!(
            command(json!({"CommandLine": "   ", "BypassSandbox": true})),
            None
        );
        // Only before the tool runs.
        #[cfg(unix)]
        {
            let mut after = outside.clone();
            after["hookEventName"] = json!("PostToolUse");
            assert_eq!(confirmation(&after, false), None);
        }
        let mut after_command = outside;
        after_command["hookEventName"] = json!("PostToolUse");
        after_command["toolCall"] = json!({
            "name": "run_command",
            "args": {"CommandLine": "git worktree remove ../x", "BypassSandbox": true}
        });
        assert_eq!(predict(&after_command, false, Rules::default), None);
    }

    #[test]
    fn confirmations_are_not_predicted_on_windows_or_for_a_denied_command() {
        let mut call = capture("pre-tool-use-outside-write");
        let command = "/opt/bin/patchbay-cli agent status";
        call["toolCall"] = json!({"name": "run_command",
            "args": {"CommandLine": command, "BypassSandbox": true}});
        let card = Some(format!("Run outside the sandbox: {command}"));
        assert_eq!(predict(&call, false, Rules::default), card);
        // Windows has no `auto` mode to predict, so neither commands nor writes predict
        // there and no settings are read.
        assert_eq!(predict(&call, true, || panic!("settings read")), None);
        assert_eq!(
            predict(&capture("pre-tool-use-outside-write"), true, || panic!(
                "settings read"
            )),
            None
        );
        #[cfg(windows)]
        {
            let mut win_write = capture("pre-tool-use-outside-write");
            win_write["cwd"] = json!(r"C:\workspace\patchbay-fixture");
            win_write["workspacePaths"] = json!([r"C:\workspace\patchbay-fixture"]);
            win_write["toolCall"]["args"]["Path"] = json!(r"C:\workspace\elsewhere\x.txt");
            assert!(predict(&win_write, false, Rules::default).is_some());
            assert_eq!(confirmation(&win_write, false), None);
            assert_eq!(confirmation(&call, false), None);
        }
        let with = |cli: Value, others: Vec<Value>| {
            predict(&call, false, || Rules {
                cli: Some(cli),
                others,
            })
        };
        let cli = |cli: Value| with(cli, Vec::new());
        assert_eq!(
            cli(json!({"deny": ["command(/opt/bin/patchbay-cli)"]})),
            None
        );
        assert_eq!(cli(json!({"deny": [format!("command({command})")]})), None);
        // An allow rule may not skip the confirmation, so it keeps the card.
        assert_eq!(
            cli(json!({"allow": ["command(/opt/bin/patchbay-cli)"]})),
            card
        );
        // An `ask` or `allow` rule beside the denial keeps it, and a prefix must end
        // at a word.
        for other in ["ask", "allow"] {
            assert_eq!(
                cli(json!({"deny": ["command(/opt/bin/patchbay-cli)"],
                    other: ["command(/opt/bin/patchbay-cli agent)"]})),
                card,
                "{other}"
            );
        }
        assert_eq!(cli(json!({"deny": ["command(/opt/bin/patchbay)"]})), card);
        assert_eq!(cli(json!({"deny": ["command()", "read(/opt)", 3]})), card);
        assert_eq!(cli(json!({"deny": "command(/opt/bin/patchbay-cli)"})), card);
        // Any project rule naming the command keeps it, wherever the file holds it;
        // unrelated project rules don't.
        let deny = json!({"deny": ["command(/opt/bin/patchbay-cli)"]});
        assert_eq!(
            with(
                deny.clone(),
                vec![
                    json!({"x": {"permissions": {"allow": ["command(/opt/bin/patchbay-cli agent)"]}}})
                ]
            ),
            card
        );
        assert_eq!(
            with(
                deny.clone(),
                vec![json!({"permissions": {"ask": ["command(npm)"]}})]
            ),
            None
        );
        // A prefix never covers what shell syntax chains, redirects or expands.
        for chained in [
            "&& rm -rf x",
            "; rm x",
            "| sh",
            "|| true",
            "`rm x`",
            "$(rm x)",
            "& rm x",
            "\nrm x",
            "> ~/.ssh/authorized_keys",
            ">> x",
            "< x",
            "$HOME",
            "(rm x)",
            "{ rm x; }",
        ] {
            let mut call = call.clone();
            call["toolCall"]["args"]["CommandLine"] = json!(format!("{command} {chained}"));
            assert!(
                predict(&call, false, || Rules {
                    cli: Some(deny.clone()),
                    others: Vec::new(),
                })
                .is_some(),
                "{chained}"
            );
        }
    }

    #[test]
    fn rules_are_read_from_the_cli_settings_and_every_project() {
        let home = temp_dir();
        let config = home.join(".gemini/config");
        let cli = home.join(".gemini/antigravity-cli");
        std::fs::create_dir_all(config.join("projects")).unwrap();
        std::fs::create_dir_all(&cli).unwrap();
        std::fs::write(
            cli.join("settings.json"),
            r#"{"permissions":{"deny":["command(rm)"]}}"#,
        )
        .unwrap();
        std::fs::write(
            config.join("projects/a.json"),
            r#"{"permissions":{"allow":["command(rm -i)"]}}"#,
        )
        .unwrap();
        std::fs::write(config.join("projects/notes.txt"), "command(rm x)").unwrap();
        let rules = Rules::read_from(&home);
        assert!(rules.denies("rm x"));
        assert!(!rules.denies("rm -i x"));
        assert!(!rules.denies("ls"));
        std::fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn chat_approvals_skip_the_terminal_confirmation_or_deny_with_the_reason() {
        let allowed = output(super::super::permission_output(super::super::ALLOW));
        assert_eq!(allowed, json!({"decision": "auto_approve"}));
        let denied = output(super::super::permission_output("Deny: not that folder"));
        assert_eq!(denied["decision"], "deny");
        assert_eq!(
            denied["reason"],
            "The user denied this in Patchbay Chat: not that folder"
        );
    }

    #[test]
    fn chat_answers_decline_the_question_with_the_answer_as_reason() {
        let input = canonical(&capture("ask-question")).unwrap();
        let answer =
            super::super::answer_output(Adapter::Antigravity, &input, &["Blue".into()]).unwrap();
        let answered = output(answer);
        assert_eq!(answered["decision"], "deny");
        let reason = answered["reason"].as_str().unwrap();
        assert!(reason.contains("Pick a color") && reason.contains("Answer: Blue"));
        assert_eq!(
            super::super::answer_output(Adapter::Antigravity, &input, &[]),
            None
        );
        // The secret guard's refusal takes the same form.
        let denied = output(super::super::deny_output("no"));
        assert_eq!(denied, json!({"decision": "deny", "reason": "no"}));
        assert_eq!(output(json!({"other": 1})), json!({"other": 1}));
    }

    #[test]
    fn tool_arguments_use_the_fields_patchbay_reads() {
        let input = canonical(&json!({
            "hookEventName": "PreToolUse",
            "conversationId": "11111111-2222-3333-4444-555555555555",
            "toolCall": {"name": "run_command", "args": {"CommandLine": "cat .env"}},
        }))
        .unwrap();
        assert_eq!(input["tool_name"], "Bash");
        assert_eq!(input["tool_input"]["command"], "cat .env");
        assert!(super::super::secret_guard(&input).is_some());
        let view = tool_input(json!({"AbsolutePath": "/a/.env", "file_path": "/b"}));
        assert_eq!(view["file_path"], "/b");
        assert!(canonical(&json!({"hookEventName": "Stop"})).is_none());
        // A subagent's events are read, so the secret guard still applies to them.
        let child = json!({
            "hookEventName": "PreToolUse",
            "conversationId": "22222222-2222-3333-4444-555555555555",
            "rootConversationId": "11111111-2222-3333-4444-555555555555",
            "toolCall": {"name": "view_file", "args": {"AbsolutePath": "/repo/.env"}},
        });
        assert!(subagent(&child));
        assert!(super::super::secret_guard(&canonical(&child).unwrap()).is_some());
        let root = json!({"conversationId": "1", "rootConversationId": "1"});
        assert!(!subagent(&root));
        assert!(!subagent(&json!({"conversationId": "1"})));
        let search = canonical(&json!({
            "hookEventName": "PreToolUse",
            "conversationId": "11111111-2222-3333-4444-555555555555",
            "toolCall": {"name": "grep_search", "args": {"SearchPath": "/repo/.env", "Query": "KEY"}},
        }))
        .unwrap();
        assert!(super::super::secret_guard(&search).is_some());
        let find = canonical(&json!({
            "hookEventName": "PreToolUse",
            "conversationId": "11111111-2222-3333-4444-555555555555",
            "toolCall": {"name": "find_by_name", "args": {"SearchDirectory": "/repo", "Pattern": ".env*"}},
        }))
        .unwrap();
        assert!(super::super::secret_guard(&find).is_some());
        let write = canonical(&json!({
            "hookEventName": "PreToolUse",
            "conversationId": "11111111-2222-3333-4444-555555555555",
            "toolCall": {"name": "write_file", "args": {"Path": "/repo/a.txt"}},
        }))
        .unwrap();
        assert_eq!(write["tool_name"], "Write");
        let edit = canonical(&json!({
            "hookEventName": "PreToolUse",
            "conversationId": "11111111-2222-3333-4444-555555555555",
            "toolCall": {"name": "edit_file", "args": {"Path": "/repo/a.txt"}},
        }))
        .unwrap();
        assert_eq!(edit["tool_name"], "Edit");
        // A null tool call is a lifecycle event, not a broken one.
        let idle = canonical(&json!({
            "hookEventName": "Stop",
            "conversationId": "11111111-2222-3333-4444-555555555555",
            "toolCall": null,
        }))
        .unwrap();
        assert!(idle.get("tool_name").is_none());
        assert!(canonical(&json!({"hookEventName": "Unknown", "conversationId": "x"})).is_none());
    }

    #[test]
    fn hook_group_installs_and_removes_only_patchbays_group() {
        let reporter = Path::new("/opt/patchbay/patchbay-status-v1");
        let original = json!({"mine": {"Stop": [{"type": "command", "command": "true"}]}});
        let value = update(original.clone(), reporter, true).unwrap();
        assert!(installed(&value, reporter));
        assert_eq!(value["mine"], original["mine"]);
        let group = &value[GROUP];
        assert_eq!(
            group["PreToolUse"][0]["hooks"][0]["timeout"],
            json!(super::super::QUESTION_HOOK_TIMEOUT)
        );
        assert_eq!(group["PreToolUse"][0]["matcher"], ".*");
        #[cfg(unix)]
        assert_eq!(
            group["Stop"][0]["command"],
            "'/opt/patchbay/patchbay-status-v1' report-status antigravity"
        );
        #[cfg(windows)]
        assert!(group["Stop"][0]["command"].as_str().is_some_and(|c| {
            c.starts_with("powershell.exe -NoProfile -NonInteractive -EncodedCommand ")
        }));
        assert_eq!(update(value.clone(), reporter, true).unwrap(), value);
        assert!(!installed(&value, Path::new("/elsewhere")));
        let removed = update(value, reporter, false).unwrap();
        assert_eq!(removed, original);
        assert!(!installed(&removed, reporter));
        assert!(validate(&json!({"g": []})).is_err());
        assert!(validate(&json!({"g": {"Stop": {}}})).is_err());
        assert!(validate(&json!([])).is_err());
    }

    #[test]
    fn final_reply_comes_from_the_current_turn_of_the_transcript() {
        let home = temp_dir();
        let id = "11111111-2222-3333-4444-555555555555";
        let logs = home.join("brain").join(id).join(".system_generated/logs");
        std::fs::create_dir_all(&logs).unwrap();
        let step = |kind: &str, content: &str| {
            json!({"type": kind, "content": content}).to_string() + "\n"
        };
        let transcript = logs.join("transcript_full.jsonl");
        std::fs::write(
            &transcript,
            [
                step("USER_INPUT", "first"),
                step("PLANNER_RESPONSE", "old reply"),
                step("USER_INPUT", "second"),
                step("PLANNER_RESPONSE", "working on it"),
                step("GENERIC", "tool output"),
                step("PLANNER_RESPONSE", "Blue"),
                step("PLANNER_RESPONSE", "  "),
            ]
            .concat(),
        )
        .unwrap();
        assert_eq!(last_reply(&home, id).as_deref(), Some("Blue"));
        // A large transcript seeks past its head and discards the partial first line.
        let filler = "x".repeat(usize::try_from(TRANSCRIPT_TAIL).unwrap());
        std::fs::write(
            &transcript,
            [
                step("GENERIC", &filler),
                step("USER_INPUT", "fourth"),
                step("PLANNER_RESPONSE", "Tail reply"),
            ]
            .concat(),
        )
        .unwrap();
        assert_eq!(last_reply(&home, id).as_deref(), Some("Tail reply"));
        std::fs::write(&transcript, step("USER_INPUT", "third")).unwrap();
        assert_eq!(last_reply(&home, id), None);
        assert_eq!(last_reply(&home, "../escape"), None);
        assert_eq!(
            last_reply(&home, "22222222-2222-3333-4444-555555555555"),
            None
        );
        std::fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn long_briefings_preserve_lead_role_without_duplicating_it() {
        let dir = temp_dir();
        let path = dir.join("lead-brief.md");
        let role = format!(
            "{}\nFollow lead coordination instructions.",
            crate::orchestration::chat::LEAD_ROLE_HEADING
        );
        let text = format!("{}\n\n{role}", "x".repeat(BRIEFING_LIMIT + 4096));
        std::fs::write(&path, &text).unwrap();
        let message = briefing_message(&path).unwrap();
        let body = message["injectSteps"][0]["systemMessage"]["systemMessage"]
            .as_str()
            .unwrap();
        assert!(body.len() <= BRIEFING_LIMIT);
        assert!(body.contains("Briefing truncated"));
        assert!(body.ends_with(&role));
        assert_eq!(
            body.matches(crate::orchestration::chat::LEAD_ROLE_HEADING)
                .count(),
            1
        );
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn post_tool_use_errors_tool_call_ids_stop_classifications_and_explore_tools() {
        let journal = temp_dir();
        let prompt = capture("pre-invocation");
        let mut prompt_canon = canonical(&prompt).unwrap();
        assign_turn(&journal, &mut prompt_canon);
        let conv = prompt["conversationId"].clone();

        // PostToolUse with error becomes PostToolUseFailure with tool_call_id and message.
        let mut failed_tool = json!({
            "hookEventName": "PostToolUse",
            "conversationId": conv,
            "toolCall": {"id": "call-42", "name": "run_command", "args": {"CommandLine": "false"}},
            "error": "command exited 1",
        });
        let mut canon = canonical(&failed_tool).unwrap();
        assign_turn(&journal, &mut canon);
        let event = super::super::normalize(Adapter::Antigravity, &canon).unwrap();
        assert_eq!(event.event, hook_event::POST_TOOL_USE_FAILURE);
        assert_eq!(event.tool_call_id.as_deref(), Some("call-42"));
        assert_eq!(event.message.as_deref(), Some("command exited 1"));

        // PostToolUse without error stays PostToolUse and keeps tool_call_id.
        failed_tool.as_object_mut().unwrap().remove("error");
        let mut ok_canon = canonical(&failed_tool).unwrap();
        assign_turn(&journal, &mut ok_canon);
        let ok_event = super::super::normalize(Adapter::Antigravity, &ok_canon).unwrap();
        assert_eq!(ok_event.event, hook_event::POST_TOOL_USE);
        assert_eq!(ok_event.tool_call_id.as_deref(), Some("call-42"));

        // StopFailure classifies verified quota/billing/model errors while keeping full text.
        for (raw, usage_limit, model_not_found) in [
            ("HTTP 429: Resource exhausted", true, false),
            ("Billing credit exhausted for account", true, false),
            ("Model gemini-999 not found", false, true),
            ("upstream timeout", false, false),
        ] {
            let mut stop = capture("stop");
            stop["error"] = json!(raw);
            let mut stop_canon = canonical(&stop).unwrap();
            assign_turn(&journal, &mut stop_canon);
            let stop_event = super::super::normalize(Adapter::Antigravity, &stop_canon).unwrap();
            assert_eq!(stop_event.event, hook_event::STOP_FAILURE, "{raw}");
            assert_eq!(stop_event.usage_limit, usage_limit, "{raw}");
            assert_eq!(stop_event.model_not_found, model_not_found, "{raw}");
            assert_eq!(stop_event.error.as_deref(), Some(raw), "{raw}");
            assert_eq!(stop_event.message.as_deref(), Some(raw), "{raw}");
        }

        // Explore tools canonicalize to standard names for activity classification.
        for (raw, expected) in [
            ("grep_search", "Grep"),
            ("find_by_name", "Glob"),
            ("list_dir", "LS"),
            ("search_web", "WebSearch"),
            ("read_url_content", "WebFetch"),
        ] {
            let call = canonical(&json!({
                "hookEventName": "PreToolUse",
                "conversationId": prompt["conversationId"],
                "toolCall": {"id": "call-explore", "name": raw, "args": {}},
            }))
            .unwrap();
            assert_eq!(call["tool_name"], expected, "{raw}");
        }
        std::fs::remove_dir_all(journal).unwrap();
    }
}
