//! Opt-in provider hook configuration and a silent, portable native reporter.
//! Reporting is passive: no provider decisions or trust bypasses. The only stdout is
//! an answer the user gave in Chat to the provider's own question tool.
//! Planner hooks also hand native Claude plans to the authenticated desktop bridge.
use crate::adapters::Adapter;
use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

pub(crate) const AUTO_APPROVED_ENV: &str = "PATCHBAY_AUTO_APPROVED";

mod antigravity;
pub(crate) mod muse;

pub(crate) const ANTIGRAVITY_BRIEFING_LIMIT: usize = antigravity::BRIEFING_LIMIT;

pub const SESSION_ENV: &str = "PATCHBAY_REPORT_SESSION";
pub const GENERATION_ENV: &str = "PATCHBAY_REPORT_GENERATION";
pub const PROVIDER_ENV: &str = "PATCHBAY_REPORT_PROVIDER";
/// Set on run & test detection sessions: their `PreToolUse` hook denies reading or
/// searching secret files ([`secret_path`]).
pub const SECRET_GUARD_ENV: &str = "PATCHBAY_SECRET_GUARD";
/// Set on Chat leads when Read-only lead is enabled: their `PreToolUse` hook denies file-edit
/// tools and best-effort mutating shell commands while allowing Patchbay CLI commands.
pub const READ_ONLY_LEAD_ENV: &str = "PATCHBAY_READ_ONLY_LEAD";
pub const JOURNAL_ENV: &str = "PATCHBAY_REPORT_DIR";
const MARKER: &str = "Patchbay status v1";
pub(crate) mod hook_event {
    pub(crate) const SESSION_START: &str = "SessionStart";
    pub(crate) const SESSION_END: &str = "SessionEnd";
    pub(crate) const STOP: &str = "Stop";
    pub(crate) const STOP_FAILURE: &str = "StopFailure";
    pub(crate) const USER_PROMPT_SUBMIT: &str = "UserPromptSubmit";
    pub(crate) const PRE_TOOL_USE: &str = "PreToolUse";
    pub(crate) const POST_TOOL_USE: &str = "PostToolUse";
    pub(crate) const POST_TOOL_USE_FAILURE: &str = "PostToolUseFailure";
    pub(crate) const PERMISSION_REQUEST: &str = "PermissionRequest";
    pub(crate) const NOTIFICATION: &str = "Notification";
    pub(crate) const INTERRUPT: &str = "Interrupt";
    pub(crate) const PRE_COMPACT: &str = "PreCompact";
    pub(crate) const POST_COMPACT: &str = "PostCompact";
    /// Journaled once Chat answered a permission request. Providers never send it.
    pub(crate) const PERMISSION_DECIDED: &str = "PermissionDecided";
}

const EVENTS: &[&str] = &[
    hook_event::SESSION_START,
    hook_event::USER_PROMPT_SUBMIT,
    hook_event::PRE_TOOL_USE,
    hook_event::POST_TOOL_USE,
    hook_event::PERMISSION_REQUEST,
    hook_event::STOP,
    hook_event::SESSION_END,
];

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HookEvent {
    pub session: String,
    pub generation: u64,
    pub provider: Adapter,
    pub sequence: u64,
    pub at_ms: u64,
    pub event: String,
    pub conversation: String,
    pub turn: Option<String>,
    pub prompt: Option<String>,
    pub message: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reply: Option<String>,
    /// Why a session started (`startup`, `resume`, `clear`, `compact`).
    #[serde(default)]
    pub source: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool: Option<String>,
    /// Provider-assigned tool invocation identifier (e.g. Antigravity `toolCall.id`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_call_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
    #[serde(default)]
    pub file_target: bool,
    /// The provider's question tool (`AskUserQuestion`/`request_user_input`) in full.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub questions: Option<Vec<UserQuestion>>,
    /// A failed turn the provider attributes to account usage or rate limits.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub usage_limit: bool,
    /// Why a failed turn ended, in the provider's words.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// The provider attributes the failed turn to its model not existing or being off limits.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub model_not_found: bool,
    /// A tool failure the user caused by interrupting the tool (Claude `is_interrupt`).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub interrupt: bool,
    /// The agent's plan, from Claude `TodoWrite` or Codex `update_plan`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plan: Option<Vec<crate::status::PlanStep>>,
    /// Claude ended its turn with a background command or agent still running
    /// (`Stop`'s `background_tasks`). Scheduled wake-ups don't count.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub background_work: bool,
}

/// Plan steps kept from one plan tool call, and characters per step text.
pub const PLAN_STEPS: usize = 30;
const PLAN_CHARS: usize = 200;

/// The plan a `TodoWrite` (`todos[{content, activeForm, status}]`) or `update_plan`
/// (`plan[{step, status}]`) call carries, bounded. Unknown statuses read as pending.
fn plan_steps(tool: &str, input: &Value) -> Option<Vec<crate::status::PlanStep>> {
    use crate::status::{PlanStatus, PlanStep};
    let (list, text_key) = match tool {
        "TodoWrite" => ("todos", "content"),
        "update_plan" => ("plan", "step"),
        _ => return None,
    };
    let bounded = |s: &str| -> String { s.trim().chars().take(PLAN_CHARS).collect() };
    let steps = input
        .get("tool_input")?
        .get(list)?
        .as_array()?
        .iter()
        .filter_map(|item| {
            let text = bounded(item.get(text_key)?.as_str()?);
            if text.is_empty() {
                return None;
            }
            let active = item
                .get("activeForm")
                .and_then(Value::as_str)
                .map(bounded)
                .filter(|s| !s.is_empty());
            let status = match item.get("status").and_then(Value::as_str) {
                Some("in_progress") => PlanStatus::InProgress,
                Some("completed") => PlanStatus::Completed,
                _ => PlanStatus::Pending,
            };
            Some(PlanStep {
                text,
                active,
                status,
            })
        })
        .take(PLAN_STEPS)
        .collect();
    Some(steps)
}

/// Questions relayed from one question tool call, and options per question.
pub const QUESTION_LIMIT: usize = 4;
pub const OPTION_LIMIT: usize = 6;
const QUESTION_CHARS: usize = 500;
const LABEL_CHARS: usize = 200;
/// How long the hook waits for an answer from Chat before the provider shows its own menu.
pub const ANSWER_WAIT: std::time::Duration = std::time::Duration::from_secs(120);
/// Provider timeout for `PreToolUse`, which may wait [`ANSWER_WAIT`]; other events stay short.
const QUESTION_HOOK_TIMEOUT: u64 = 150;
/// Provider timeout for ordinary hooks. On Windows, hooks run through `powershell.exe`,
/// whose cold startup regularly exceeds 3 seconds.
const HOOK_TIMEOUT: u64 = if cfg!(windows) { 15 } else { 3 };

fn hook_timeout(event: &str) -> u64 {
    // Both may wait for the user: a question's answer, or a tool approval.
    if matches!(
        event,
        hook_event::PRE_TOOL_USE | hook_event::PERMISSION_REQUEST
    ) {
        QUESTION_HOOK_TIMEOUT
    } else {
        HOOK_TIMEOUT
    }
}

/// One question from a provider's question tool, bounded for display in Chat.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UserQuestion {
    pub question: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub header: String,
    #[serde(default)]
    pub multi_select: bool,
    #[serde(default)]
    pub options: Vec<QuestionOption>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuestionOption {
    pub label: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub description: String,
}

fn clip(text: &str, chars: usize) -> String {
    text.chars().take(chars).collect()
}

impl UserQuestion {
    /// Re-apply the display bounds to questions from an untrusted source.
    #[must_use]
    pub fn bounded(questions: Vec<Self>) -> Vec<Self> {
        questions
            .into_iter()
            .filter(|q| !q.question.trim().is_empty())
            .take(QUESTION_LIMIT)
            .map(|q| Self {
                question: clip(&q.question, QUESTION_CHARS),
                header: clip(&q.header, LABEL_CHARS),
                multi_select: q.multi_select,
                options: q
                    .options
                    .into_iter()
                    .filter(|o| !o.label.trim().is_empty())
                    .take(OPTION_LIMIT)
                    .map(|o| QuestionOption {
                        label: clip(&o.label, LABEL_CHARS),
                        description: clip(&o.description, LABEL_CHARS),
                    })
                    .collect(),
            })
            .collect()
    }
}

/// The provider tools that ask the user questions. Codex's `request_user_input_async`
/// (outside Plan mode) names each question `title` and lists its options as plain strings.
fn question_tool(name: &str) -> bool {
    matches!(
        name,
        "AskUserQuestion" | "request_user_input" | "request_user_input_async"
    )
}

/// A question's text: `question`, or `title` from Codex's asynchronous tool.
fn question_text(question: &Value) -> Option<&str> {
    ["question", "title"]
        .iter()
        .find_map(|field| question.get(field)?.as_str())
}

/// Every question of a Claude `AskUserQuestion` or Codex `request_user_input` call.
fn questions(input: &Value) -> Option<Vec<UserQuestion>> {
    if !input
        .get("tool_name")
        .and_then(Value::as_str)
        .is_some_and(question_tool)
    {
        return None;
    }
    let clip_text = |value: &str| value.chars().take(QUESTION_CHARS).collect::<String>();
    let text = |value: &Value, field: &str| {
        value
            .get(field)
            .and_then(Value::as_str)
            .unwrap_or_default()
            .chars()
            .take(QUESTION_CHARS)
            .collect::<String>()
    };
    let questions = input
        .get("tool_input")?
        .get("questions")?
        .as_array()?
        .iter()
        .take(QUESTION_LIMIT + 1)
        .map(|q| UserQuestion {
            question: clip_text(question_text(q).unwrap_or_default()),
            header: text(q, "header"),
            multi_select: q
                .get("multiSelect")
                .or_else(|| q.get("multi_select"))
                .and_then(Value::as_bool)
                .unwrap_or(false),
            options: q
                .get("options")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .take(OPTION_LIMIT + 1)
                .map(|o| QuestionOption {
                    label: o.as_str().map_or_else(|| text(o, "label"), clip_text),
                    description: text(o, "description"),
                })
                .collect(),
        })
        .collect();
    let questions = UserQuestion::bounded(questions);
    (!questions.is_empty()).then_some(questions)
}

/// The hook output that hands the user's Chat answers to the provider's question tool,
/// one answer per question in order. Claude takes them as the tool's own answers; Codex
/// accepts no replacement input, so its call is declined with the answers as the reason.
fn answer_output(provider: Adapter, input: &Value, answers: &[String]) -> Option<Value> {
    let tool_input = input.get("tool_input")?;
    let asked = tool_input.get("questions")?.as_array()?;
    if asked.is_empty()
        || asked.len() != answers.len()
        || answers.iter().any(|a| a.trim().is_empty())
    {
        return None;
    }
    let pairs: Vec<(&str, &str)> = asked
        .iter()
        .zip(answers)
        .map(|(q, a)| (question_text(q).unwrap_or_default(), a.as_str()))
        .collect();
    Some(match provider {
        // Patchbay's plugin answers OpenCode's question itself, so it needs only the list.
        Adapter::OpenCode => json!(answers),
        Adapter::Claude => {
            let answers: serde_json::Map<_, _> = pairs
                .iter()
                .map(|(q, a)| ((*q).to_owned(), Value::from(*a)))
                .collect();
            // Claude keys answers by question text, so repeated questions can't be told apart.
            if answers.len() != asked.len() {
                return None;
            }
            let mut updated = tool_input.as_object()?.clone();
            updated.insert("answers".into(), Value::Object(answers));
            json!({"hookSpecificOutput":{
                "hookEventName":hook_event::PRE_TOOL_USE,
                "permissionDecision":"allow",
                "updatedInput":updated,
            }})
        }
        // None of these take replacement input, so the call is declined with the answers.
        Adapter::Codex | Adapter::Antigravity | Adapter::Muse => {
            let mut reason = String::from(
                "The user already answered in Patchbay Chat. Use these answers and don't ask again:",
            );
            for (question, answer) in pairs {
                reason.push_str("\n- ");
                reason.push_str(question);
                reason.push_str("\n  Answer: ");
                reason.push_str(answer);
            }
            json!({"hookSpecificOutput":{
                "hookEventName":hook_event::PRE_TOOL_USE,
                "permissionDecision":"deny",
                "permissionDecisionReason":reason,
            }})
        }
    })
}

/// Per-invocation reporting context loaded from environment variables or (for Muse's
/// scrubbed hook environment) from the ancestor-PID launch registry.
struct ReportContext {
    session: String,
    generation: u64,
    provider: Adapter,
    dir: PathBuf,
    component: Option<String>,
    bridge_endpoint: Option<PathBuf>,
    bridge_token: Option<String>,
}

fn call_bridge(
    ctx: &ReportContext,
    action: crate::agent_bridge::Action,
    wait: std::time::Duration,
) -> Option<crate::agent_bridge::Response> {
    let endpoint = ctx.bridge_endpoint.as_deref()?;
    let token = ctx.bridge_token.as_deref()?;
    crate::agent_bridge::call_with_credentials_within(endpoint, token, action, wait).ok()
}

/// The diagnostic log of questions and approvals that went to the provider's own menu.
const ASK_LOG: &str = "ask.log";
const ASK_LOG_LIMIT: u64 = 64 * 1024;

/// Note in the session's journal folder why a question or approval wasn't answered in
/// Chat, so a report that it asked in the terminal can be explained. Best effort.
fn note_unasked(ctx: &ReportContext, input: &Value, reason: &str) {
    let path = ctx.dir.join(ASK_LOG);
    if std::fs::symlink_metadata(&path).is_ok_and(|m| m.len() > ASK_LOG_LIMIT) {
        return;
    }
    let tool = input
        .get("tool_name")
        .and_then(Value::as_str)
        .unwrap_or_default();
    let line = json!({
        "atMs": crate::pty::now_ms(),
        "provider": provider_name(ctx.provider),
        "tool": tool,
        "reason": reason,
    });
    if let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
    {
        let _ = writeln!(file, "{line}");
    }
}

/// Offer questions to Chat through the bridge and wait for one answer per question.
/// `None`, with the reason noted, when Chat doesn't answer.
fn ask_bridge(
    ctx: &ReportContext,
    input: &Value,
    questions: Vec<UserQuestion>,
    permission: bool,
) -> Option<Vec<String>> {
    use crate::agent_bridge::Action;
    let (Some(endpoint), Some(token)) =
        (ctx.bridge_endpoint.as_deref(), ctx.bridge_token.as_deref())
    else {
        note_unasked(ctx, input, "The session has no Patchbay bridge");
        return None;
    };
    let conversation = input
        .get("session_id")
        .and_then(Value::as_str)
        .map(str::to_owned);
    let expected = questions.len();
    let action = Action::AskUser {
        conversation,
        questions,
        permission,
    };
    let response = match crate::agent_bridge::call_with_credentials_within(
        endpoint,
        token,
        action,
        ANSWER_WAIT,
    ) {
        Ok(response) => response,
        Err(e) => {
            note_unasked(ctx, input, &format!("The bridge call failed: {e:#}"));
            return None;
        }
    };
    if !response.ok {
        let error = response.error.unwrap_or_default();
        note_unasked(ctx, input, &format!("The bridge refused: {error}"));
        return None;
    }
    let answers = response
        .result
        .and_then(|r| serde_json::from_value::<Vec<String>>(r.get("answers")?.clone()).ok())
        .filter(|answers| answers.len() == expected);
    if answers.is_none() {
        note_unasked(
            ctx,
            input,
            "Chat didn't answer: the session isn't shown in Chat, its card wasn't claimed in time, or the user skipped it or let it expire",
        );
    }
    answers
}

/// Offer a question to Chat and wait, within the hook's timeout, for the user's answer.
/// Any failure, a skip, or no answer in time leaves the provider's own menu to ask.
fn ask_in_chat(ctx: &ReportContext, input: &Value, questions: Vec<UserQuestion>) -> Option<Value> {
    // Chat answers what it shows; a call it can't show in full (too many or blank
    // questions) would take answers that can't be handed back, so the menu asks.
    let asked = input
        .get("tool_input")
        .and_then(|t| t.get("questions"))
        .and_then(Value::as_array)
        .map_or(0, Vec::len);
    if asked != questions.len() {
        note_unasked(ctx, input, "Chat can't show every question of this call");
        return None;
    }
    let answers = ask_bridge(ctx, input, questions, false)?;
    let output = answer_output(ctx.provider, input, &answers);
    if output.is_none() {
        note_unasked(ctx, input, "The answers can't be handed back to this call");
    }
    output
}

pub const ALLOW: &str = "Allow";
pub const DENY: &str = "Deny";
const EXIT_PLAN_MODE: &str = "ExitPlanMode";
/// In a session's journal folder while its native plan dialog is open.
pub(crate) const PLAN_PRESENTED: &str = "plan-presented";
const RATE_LIMIT: &str = "rate_limit";
const BILLING_ERROR: &str = "billing_error";

/// A tool approval as the one question Chat shows: the tool as its header, what it
/// would run or change as its text. `None` for dialogs Chat answers elsewhere (a
/// question tool, a plan) or when Chat can't show the complete operation without
/// truncating it.
fn permission_question(input: &Value, subject_override: Option<&str>) -> Option<UserQuestion> {
    let tool = input.get("tool_name")?.as_str()?;
    if question_tool(tool) || tool == EXIT_PLAN_MODE {
        return None;
    }
    let field = |name: &str| {
        input
            .get("tool_input")?
            .get(name)?
            .as_str()
            .filter(|s| !s.trim().is_empty())
    };
    let subject = subject_override
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            ["command", "file_path", "path", "url", "description"]
                .iter()
                .find_map(|name| field(name))
        })
        .unwrap_or("Use this tool");
    // Never silently truncate an operation the user is approving: require native terminal
    // confirmation whenever Chat cannot display the complete tool name and subject.
    if tool.chars().count() > LABEL_CHARS || subject.chars().count() > QUESTION_CHARS {
        return None;
    }
    Some(UserQuestion {
        question: subject.to_owned(),
        header: tool.to_owned(),
        multi_select: false,
        options: [ALLOW, DENY]
            .map(|label| QuestionOption {
                label: label.into(),
                description: String::new(),
            })
            .into(),
    })
}

/// The provider's decision for a `PermissionRequest` answered in Chat. Anything but
/// [`ALLOW`] denies. Chat sends a denial as [`DENY`], or `Deny: <reason>` so that no
/// reason the user types can read as approval.
fn permission_output(answer: &str) -> Value {
    let decision = if answer == ALLOW {
        json!({"behavior":"allow"})
    } else {
        let note = answer.trim();
        let note = note
            .strip_prefix(DENY)
            .and_then(|rest| rest.strip_prefix(':'))
            .map_or(note, str::trim);
        let message = if note.is_empty() || note == DENY {
            "The user denied this in Patchbay Chat.".to_owned()
        } else {
            format!("The user denied this in Patchbay Chat: {note}")
        };
        json!({"behavior":"deny","message":message})
    };
    json!({"hookSpecificOutput":{"hookEventName":hook_event::PERMISSION_REQUEST,"decision":decision}})
}

/// Codex hands approvals to an automatic reviewer when its configuration names one;
/// a card would only hold that reviewer up, so those requests stay with Codex.
fn codex_reviews_automatically() -> bool {
    let home = std::env::var_os("CODEX_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".codex")));
    home.is_some_and(|home| {
        let read = |name: &str| std::fs::read_to_string(home.join(name)).ok();
        read("config.toml").is_some_and(|config| {
            automatic_reviewer(&config, &|profile| read(&format!("{profile}.config.toml")))
        })
    })
}

/// Whether the configuration may name a reviewer other than the user. With a `profile`
/// selected in the file, that profile's `approvals_reviewer` (its own file, then its
/// table) decides, else the top-level one. Without one, the command line may select any
/// profile, which a hook can't see, so any profile table naming a reviewer counts.
/// `profile_file` reads `<profile>.config.toml`.
fn automatic_reviewer(config: &str, profile_file: &dyn Fn(&str) -> Option<String>) -> bool {
    let Ok(config) = config.parse::<toml::Table>() else {
        return false;
    };
    let reviewer = |table: &toml::Table| {
        table
            .get("approvals_reviewer")
            .and_then(toml::Value::as_str)
            .map(|value| value != "user")
    };
    let profiles = config.get("profiles").and_then(toml::Value::as_table);
    let top = reviewer(&config).unwrap_or(false);
    match config.get("profile").and_then(toml::Value::as_str) {
        Some(name) => Some(name)
            .filter(|name| !name.contains(['/', '\\', '$', '%']))
            .and_then(profile_file)
            .and_then(|file| reviewer(&file.parse().ok()?))
            .or_else(|| reviewer(profiles?.get(name)?.as_table()?))
            .unwrap_or(top),
        None => {
            top || profiles.is_some_and(|tables| {
                tables
                    .values()
                    .any(|table| table.as_table().and_then(reviewer) == Some(true))
            })
        }
    }
}

/// Offer a tool approval to Chat and wait, within the hook's timeout, for Allow or Deny.
/// Any failure, a skip, or no answer in time leaves the provider's own dialog to ask.
fn ask_permission_in_chat(
    ctx: &ReportContext,
    input: &Value,
    subject: Option<&str>,
) -> Option<Value> {
    if ctx.provider == Adapter::Codex && codex_reviews_automatically() {
        return None;
    }
    let tool = input.get("tool_name").and_then(Value::as_str);
    if tool.is_some_and(|t| question_tool(t) || t == EXIT_PLAN_MODE) {
        return None;
    }
    let Some(question) = permission_question(input, subject) else {
        note_unasked(ctx, input, "Chat can't show the complete operation");
        return None;
    };
    let answers = ask_bridge(ctx, input, vec![question], true)?;
    Some(permission_output(answers.first()?))
}

/// Templates whose variable names detection may read.
fn template_name(name: &str) -> bool {
    [".example", ".sample", ".template", ".dist"]
        .iter()
        .any(|suffix| name.contains(suffix))
}

/// Whether `path` (a file path, or a glob naming files) names a secret file: `.env`,
/// `.env.*` (but not templates such as `.env.example`), keys and certificates, `id_*`
/// private keys, `credentials*`, `secrets*`, `.npmrc`, `.netrc`, `*.tfvars`, or anything
/// under `.aws/` or `.ssh/`.
#[must_use]
pub fn secret_path(path: &str) -> bool {
    let path = path.trim().trim_matches(['"', '\'']);
    let mut parts = path.split(['/', '\\']).filter(|p| !p.is_empty());
    let Some(name) = parts.next_back() else {
        return false;
    };
    if path
        .split(['/', '\\'])
        .any(|part| matches!(part, ".aws" | ".ssh"))
    {
        return true;
    }
    let lower = name.to_ascii_lowercase();
    if template_name(&lower) {
        return false;
    }
    lower.starts_with(".env")
        || [".pem", ".key", ".p12", ".pfx", ".tfvars"]
            .iter()
            .any(|ext| lower.ends_with(ext))
        || (lower.starts_with("id_") && !lower.contains('.'))
        || lower.starts_with("credentials")
        || lower.starts_with("secrets")
        || matches!(lower.as_str(), ".npmrc" | ".netrc")
}

/// Whether a short-flag cluster (`-uH`, not `--long`) holds any of `flags`.
fn short_flag(word: &str, flags: &[char]) -> bool {
    word.strip_prefix('-')
        .filter(|rest| !rest.starts_with('-'))
        .is_some_and(|rest| rest.chars().any(|c| flags.contains(&c)))
}

/// Whether one shell command (no separators) searches hidden or ignored files: ripgrep or
/// ag with hidden or unrestricted flags, fd with hidden or no-ignore flags, or a recursive
/// grep that doesn't exclude secret files (`--exclude=.env*` and the like).
fn searches_hidden(words: &[&str]) -> bool {
    let program = words.first().map(|w| w.rsplit('/').next().unwrap_or(w));
    let long = |names: &[&str]| words.iter().any(|w| names.contains(w));
    match program {
        Some("rg") => {
            long(&[
                "--hidden",
                "--no-ignore",
                "--unrestricted",
                "--no-ignore-vcs",
            ]) || words.iter().any(|w| short_flag(w, &['u', '.']))
        }
        Some("ag") => {
            long(&[
                "--hidden",
                "--unrestricted",
                "--skip-vcs-ignores",
                "--all-types",
            ]) || words.iter().any(|w| short_flag(w, &['u', 'U']))
        }
        Some("fd" | "fdfind") => {
            long(&["--hidden", "--no-ignore", "--unrestricted"])
                || words.iter().any(|w| short_flag(w, &['H', 'I', 'u']))
        }
        Some("grep" | "egrep" | "fgrep") => {
            let recursive = long(&["--recursive", "--dereference-recursive"])
                || words.iter().any(|w| short_flag(w, &['r', 'R']));
            let excludes_secrets = words.windows(2).any(|pair| {
                let value = match pair[0].strip_prefix("--exclude=") {
                    Some(value) => value,
                    None if pair[0] == "--exclude" => pair[1],
                    None => return false,
                };
                secret_path(value.trim_matches(['"', '\'']))
            }) || words
                .last()
                .and_then(|w| w.strip_prefix("--exclude="))
                .is_some_and(secret_path);
            recursive && !excludes_secrets
        }
        _ => false,
    }
}

/// Best effort: a shell command that names a secret file outside `ls`, `test` or `git
/// check-ignore`, or searches hidden or ignored files. Quoting, variables and
/// substitutions can hide a path from this check.
fn secret_command(command: &str) -> bool {
    command
        .split(['\n', ';', '|', '&', '(', ')', '`'])
        .map(|segment| {
            segment
                .split(|c: char| c.is_whitespace() || c == '<' || c == '>')
                .map(|w| w.trim_matches(['"', '\'']))
                .filter(|w| !w.is_empty())
                .collect::<Vec<_>>()
        })
        .any(|words| {
            let program = words.first().map(|w| w.rsplit('/').next().unwrap_or(w));
            let existence_only = matches!(program, Some("ls" | "test" | "["))
                || (program == Some("git") && words.get(1) == Some(&"check-ignore"));
            searches_hidden(&words)
                || (!existence_only
                    && words.iter().enumerate().any(|(i, w)| {
                        // Excluding secrets from a search names them without reading them.
                        let excluding = w.starts_with("--exclude")
                            || w.starts_with("--glob=!")
                            || (i > 0 && matches!(words[i - 1], "--exclude" | "--exclude-dir"));
                        !excluding
                            && (secret_path(w)
                                || w.split_once('=')
                                    .is_some_and(|(_, value)| secret_path(value)))
                    }))
        })
}

/// Why a detection session's tool call is refused, if it reads, edits or searches a
/// secret file. File tools are checked by their path and glob fields; shell tools by
/// [`secret_command`].
fn secret_guard(input: &Value) -> Option<String> {
    let tool = input.get("tool_input")?;
    let field = |key: &str| tool.get(key).and_then(Value::as_str);
    let named = ["file_path", "path", "notebook_path", "glob"]
        .into_iter()
        .filter_map(field)
        .chain(
            (input.get("tool_name").and_then(Value::as_str) == Some("Glob"))
                .then(|| field("pattern"))
                .flatten(),
        )
        .find(|path| secret_path(path));
    if let Some(path) = named {
        return Some(format!(
            "Patchbay blocks run & test detection from reading secret files ({path}). Learn \
             that it exists from ls or git check-ignore only, and read .env.example-style \
             templates for variable names."
        ));
    }
    // Codex can pass argv as an array.
    let command = match tool.get("command") {
        Some(Value::String(c)) => c.clone(),
        Some(Value::Array(words)) => words
            .iter()
            .filter_map(Value::as_str)
            .collect::<Vec<_>>()
            .join(" "),
        _ => return None,
    };
    secret_command(&command).then(|| {
        "Patchbay blocks run & test detection from reading or searching secret files \
         (.env, keys, credentials) and hidden or ignored files. Learn that a secret file \
         exists from ls or git check-ignore only."
            .to_string()
    })
}

/// Providers' own names for the tools Patchbay shows and checks under Claude's names.
fn tool_label(name: &str) -> &str {
    match name {
        "exec_command" | "shell_command" | "shell" => "Bash",
        "apply_patch" | "edit_file" => "Edit",
        "read_file" => "Read",
        "write_file" => "Write",
        "request_user_input" | "request_user_input_async" => "AskUserQuestion",
        _ => name,
    }
}

/// Why a read-only Chat lead's tool call is refused, while keeping Patchbay CLI commands working.
fn read_only_guard(input: &Value) -> Option<String> {
    let tool_name = input.get("tool_name").and_then(Value::as_str).unwrap_or("");
    let lower = tool_label(tool_name).to_ascii_lowercase();
    if matches!(
        lower.as_str(),
        "edit"
            | "write"
            | "notebookedit"
            | "multiedit"
            | "patch"
            | "replace_file_content"
            | "multi_replace_file_content"
            | "str_replace_editor"
    ) {
        return Some(
            "Read-only lead is enabled: delegate edits to an agent (startTask, startBuild, startFix, or workers) instead of editing project files directly."
                .into(),
        );
    }
    if !matches!(lower.as_str(), "bash" | "run_command") {
        return None;
    }
    let tool = input.get("tool_input")?;
    let command = match tool.get("command").or_else(|| tool.get("cmd")) {
        Some(Value::String(c)) => c.clone(),
        Some(Value::Array(words)) => words
            .iter()
            .filter_map(Value::as_str)
            // Quoted, so a script passed as one argument stays one word.
            .map(|word| format!("'{}'", word.replace('\'', r"'\''")))
            .collect::<Vec<_>>()
            .join(" "),
        _ => return None,
    };
    read_only_command_blocked(&command).then(|| {
        "Read-only lead is enabled: mutating shell/Git commands are blocked. Use read-only inspection or delegate changes to an agent; Patchbay CLI commands remain allowed."
            .into()
    })
}

/// Where the redirection starting at `rest` (just past its `>`) writes, without quotes.
fn redirect_target(rest: &str) -> String {
    let rest = rest.trim_start_matches(['>', '|']).trim_start();
    let (fd, rest) = match rest.strip_prefix('&') {
        Some(rest) => ("&", rest),
        None => ("", rest),
    };
    let mut target = String::from(fd);
    let mut quote = None;
    let mut chars = rest.chars();
    while let Some(c) = chars.next() {
        match quote {
            Some(q) if c == q => quote = None,
            Some(_) => target.push(c),
            None if matches!(c, '"' | '\'') => quote = Some(c),
            None if c == '\\' => target.extend(chars.next()),
            None if c.is_whitespace() || matches!(c, ';' | '|' | '&' | '(' | ')' | '<' | '>') => {
                break;
            }
            None => target.push(c),
        }
    }
    target
}

fn allowed_redirect(rest: &str) -> bool {
    let target = redirect_target(rest);
    if let Some(fd) = target.strip_prefix('&') {
        return fd == "-" || fd.chars().next().is_some_and(|c| c.is_ascii_digit());
    }
    let path = Path::new(&target);
    target == "/dev/null"
        || (!path
            .components()
            .any(|c| c == std::path::Component::ParentDir)
            && (["/tmp/", "/private/tmp/", "$TMPDIR/", "${TMPDIR}/"]
                .iter()
                .any(|prefix| target.starts_with(prefix))
                || path.starts_with(std::env::temp_dir())))
}

/// One simple command's words, without their quotes and escapes.
fn shell_words(segment: &str) -> Vec<String> {
    let mut words = Vec::new();
    let mut word: Option<String> = None;
    let mut quote = None;
    let mut ansi = false;
    let mut chars = segment.chars().peekable();
    while let Some(c) = chars.next() {
        match quote {
            Some(q) if c == q => quote = None,
            Some('\'') if !(ansi && c == '\\') => word.get_or_insert_default().push(c),
            Some('"') if c != '\\' => word.get_or_insert_default().push(c),
            Some('"') if !matches!(chars.peek(), Some('"' | '\\' | '$' | '`' | '\n')) => {
                word.get_or_insert_default().push(c);
            }
            None if matches!(c, '"' | '\'') => {
                ansi = c == '\'' && word.as_deref().is_some_and(|w| w.ends_with('$'));
                quote = Some(c);
                word.get_or_insert_default();
            }
            None if c.is_whitespace() => words.extend(word.take()),
            None if c != '\\' => word.get_or_insert_default().push(c),
            // An escaped character, in or out of quotes; an escaped newline joins its lines.
            _ => {
                if let Some(next) = chars.next().filter(|next| *next != '\n') {
                    word.get_or_insert_default().push(next);
                }
            }
        }
    }
    words.extend(word);
    words
}

fn program(word: &str) -> &str {
    Path::new(word)
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or(word)
}

/// The options of a command that runs the command after it which take a separate value.
/// `None` for any other command.
fn wrapper_options(program: &str) -> Option<&'static [&'static str]> {
    Some(match program {
        "command" | "builtin" | "nohup" | "time" => &[],
        "exec" => &["-a"],
        "env" => &["-u", "--unset", "-C", "--chdir"],
        "nice" => &["-n", "--adjustment"],
        "sudo" => &["-u", "--user", "-g", "--group"],
        "timeout" => &["-s", "--signal", "-k", "--kill-after"],
        "stdbuf" => &["-i", "-o", "-e"],
        "xargs" => &["-I", "-J", "-n", "-P", "-L", "-R", "-s", "-d", "-E", "-a"],
        _ => return None,
    })
}

/// The words of the command that really runs: without shell keywords, assignments, leading
/// redirections and wrappers such as `env` or `xargs`.
fn effective_command(mut words: &[String]) -> &[String] {
    let mut wrapped = false;
    while let Some(word) = words.first() {
        let redirect = word.trim_start_matches(|c: char| c.is_ascii_digit() || c == '&');
        let skip = if matches!(
            word.as_str(),
            "{" | "}" | "!" | "if" | "then" | "elif" | "else" | "while" | "until" | "do"
        ) {
            1
        } else if word == "function" {
            2
        } else if redirect.starts_with(['<', '>']) {
            // Its target may be the next word.
            1 + usize::from(redirect.trim_start_matches(['<', '>', '&', '|']).is_empty())
        } else if let Some(values) = wrapper_options(program(word)) {
            wrapped = true;
            let name = program(word);
            let mut skip = 1;
            while let Some(option) = words.get(skip).filter(|w| w.starts_with('-')) {
                // `command -v name` only looks the name up.
                if name == "command" && matches!(option.as_str(), "-v" | "-V") {
                    return &[];
                }
                skip += 1 + usize::from(values.contains(&option.as_str()));
            }
            // `timeout` takes its duration first.
            skip + usize::from(name == "timeout")
        } else if word.contains('=') || (wrapped && word.starts_with('-')) {
            1
        } else {
            break;
        };
        words = words.get(skip..).unwrap_or_default();
    }
    words
}

fn is_shell(program: &str) -> bool {
    matches!(program, "sh" | "bash" | "zsh" | "dash" | "ksh")
}

/// Whether these `git branch` or `git tag` arguments only list or verify refs.
fn lists_refs(sub: &str, args: &[String]) -> bool {
    let branch = sub == "branch";
    let mut listing = false;
    let mut named = false;
    let mut args = args.iter();
    while let Some(arg) = args.next() {
        if let Some(long) = arg.strip_prefix("--") {
            let (name, attached) = long
                .split_once('=')
                .map_or((long, false), |(name, _)| (name, true));
            match name {
                "list" | "merged" | "no-merged" | "contains" | "no-contains" => listing = true,
                "all" | "remotes" | "show-current" if branch => listing = true,
                "verify" if !branch => listing = true,
                "points-at" | "sort" | "format" => {
                    listing |= name == "points-at";
                    if !attached {
                        args.next();
                    }
                }
                "verbose" | "abbrev" | "no-abbrev" if branch => {}
                "color" | "no-color" | "column" | "no-column" | "ignore-case" | "omit-empty" => {}
                _ => return false,
            }
        } else if let Some(short) = arg.strip_prefix('-').filter(|s| !s.is_empty()) {
            for flag in short.chars() {
                match flag {
                    'l' => listing = true,
                    'a' | 'r' if branch => listing = true,
                    'v' | 'q' if branch => {}
                    'v' | 'n' => listing = true,
                    '0'..='9' if !branch => {}
                    'i' => {}
                    _ => return false,
                }
            }
        } else {
            named = true;
        }
    }
    // A name creates a ref unless an option made this a listing.
    listing || !named
}

fn git_blocked(args: &[String]) -> bool {
    let mut idx = 0;
    while let Some(option) = args.get(idx).filter(|w| w.starts_with('-')) {
        idx += 1 + usize::from(matches!(
            option.as_str(),
            "-C" | "-c" | "--git-dir" | "--work-tree"
        ));
    }
    let Some(sub) = args.get(idx).map(String::as_str) else {
        return false;
    };
    let args = &args[idx + 1..];
    let first = args.first().map(String::as_str);
    match sub {
        "worktree" => first != Some("list"),
        "stash" => !matches!(first, Some("list" | "show")),
        "tag" | "branch" => !lists_refs(sub, args),
        _ => matches!(
            sub,
            "add"
                | "commit"
                | "push"
                | "pull"
                | "fetch"
                | "update-ref"
                | "reset"
                | "clean"
                | "checkout"
                | "switch"
                | "restore"
                | "merge"
                | "rebase"
                | "cherry-pick"
                | "revert"
                | "apply"
                | "am"
                | "rm"
                | "mv"
        ),
    }
}

/// Whether one simple command, given as its words, changes files or Git state.
fn words_blocked(words: &[String]) -> bool {
    let words = effective_command(words);
    let Some((raw, args)) = words.split_first() else {
        return false;
    };
    let cmd = program(raw);
    // A command run for each match, such as `find -exec`.
    let runs = |options: &[&str]| {
        args.iter().enumerate().any(|(i, arg)| {
            options.contains(&arg.as_str())
                && words_blocked(
                    args[i + 1..]
                        .split(|w| matches!(w.as_str(), ";" | "+"))
                        .next()
                        .unwrap_or_default(),
                )
        })
    };
    match cmd {
        "git" => git_blocked(args),
        "rm" | "mv" | "cp" | "touch" | "truncate" | "chmod" | "chown" | "tee" | "mkdir" => true,
        "sed" | "perl" | "ruby" => args.iter().any(|w| {
            w == "-i"
                || w.starts_with("-i.")
                || w == "--in-place"
                || (cmd == "perl" && w.starts_with('-') && w.contains('i'))
        }),
        "find" => {
            args.iter().any(|w| w == "-delete") || runs(&["-exec", "-execdir", "-ok", "-okdir"])
        }
        "fd" | "fdfind" => runs(&["-x", "--exec", "-X", "--exec-batch"]),
        "eval" => read_only_command_blocked(&args.join(" ")),
        _ if is_shell(cmd) => {
            // `-c`, alone or in a group such as `-lc`, takes the script as the next word.
            let script = args
                .iter()
                .position(|w| w.starts_with('-') && !w.starts_with("--") && w.contains('c'))
                .and_then(|i| args[i + 1..].iter().find(|w| !w.starts_with('-')));
            let input = args.iter().enumerate().find_map(|(i, w)| {
                let text = w.strip_prefix("<<<")?;
                if text.is_empty() {
                    args.get(i + 1).map(String::as_str)
                } else {
                    Some(text)
                }
            });
            script
                .map(String::as_str)
                .into_iter()
                .chain(input)
                .any(read_only_command_blocked)
        }
        _ => false,
    }
}

/// What an open `(`, `$(` or backtick returns to when it closes.
struct Nested {
    /// The command around it, empty for a plain group.
    outer: String,
    in_double: bool,
    backtick: bool,
}

/// Best effort: whether a shell command changes files or Git state. Each simple command is
/// checked, including those in groups, substitutions, shell scripts given with `-c` and
/// heredocs a shell runs, so none can hide beside an allowed one. Variables, aliases and
/// scripts on disk can still hide a command.
fn read_only_command_blocked(command: &str) -> bool {
    let mut in_single = false;
    let mut ansi = false;
    let mut in_double = false;
    let mut segments: Vec<String> = Vec::new();
    // Where the current line's commands start, to see what reads its heredocs.
    let mut line_start = 0;
    let mut current = String::new();
    let mut nested: Vec<Nested> = Vec::new();
    let mut heredocs: Vec<String> = Vec::new();
    let mut chars = command.char_indices().peekable();
    while let Some((pos, c)) = chars.next() {
        let rest = &command[pos + c.len_utf8()..];
        if c == '\\' && (!in_single || ansi) {
            current.push(c);
            current.extend(chars.next().map(|(_, next)| next));
            continue;
        }
        if c == '\'' && !in_double {
            ansi = !in_single && current.ends_with('$');
            in_single = !in_single;
            current.push(c);
            continue;
        }
        if in_single {
            current.push(c);
            continue;
        }
        if c == '"' {
            in_double = !in_double;
            current.push(c);
            continue;
        }
        let closes = match c {
            '`' => nested.last().is_some_and(|n| n.backtick),
            ')' => !in_double,
            _ => false,
        };
        if closes {
            segments.push(std::mem::take(&mut current));
            if let Some(n) = nested.pop() {
                current = n.outer;
                in_double = n.in_double;
            }
            continue;
        }
        let substitution = c == '`' || (c == '(' && current.ends_with('$'));
        if substitution || (c == '(' && !in_double) {
            let outer = std::mem::take(&mut current);
            nested.push(Nested {
                outer: if substitution {
                    outer
                } else {
                    segments.push(outer);
                    String::new()
                },
                in_double,
                backtick: c == '`',
            });
            in_double = false;
            continue;
        }
        if in_double {
            current.push(c);
            continue;
        }
        if c == '#' && (current.is_empty() || current.ends_with(char::is_whitespace)) {
            while chars.next_if(|(_, next)| *next != '\n').is_some() {}
            continue;
        }
        if c == '<' && rest.starts_with('<') && !rest.starts_with("<<") && !current.ends_with('<') {
            let delimiter: String = rest[1..]
                .trim_start_matches('-')
                .trim_start()
                .split(|ch: char| {
                    ch.is_whitespace() || matches!(ch, ';' | '|' | '&' | '>' | '<' | ')')
                })
                .next()
                .unwrap_or_default()
                .replace(['"', '\'', '\\'], "");
            if !delimiter.is_empty() {
                heredocs.push(delimiter);
            }
        }
        if c == '>' && !allowed_redirect(rest) {
            return true;
        }
        if c == '\n' {
            let shell_reads = !heredocs.is_empty()
                && segments[line_start..]
                    .iter()
                    .chain(nested.iter().map(|n| &n.outer))
                    .chain([&current])
                    .any(|segment| {
                        effective_command(&shell_words(segment))
                            .first()
                            .is_some_and(|word| is_shell(program(word)))
                    });
            for delimiter in heredocs.drain(..) {
                let mut body = String::new();
                let mut line = String::new();
                let mut ended = false;
                for (_, ch) in chars.by_ref() {
                    if ch != '\n' {
                        line.push(ch);
                        continue;
                    }
                    if line.trim_start_matches('\t') == delimiter {
                        ended = true;
                        break;
                    }
                    body.push_str(&line);
                    body.push('\n');
                    line.clear();
                }
                if !ended && line.trim_start_matches('\t') != delimiter {
                    // Not a heredoc after all (such as a shift), or one cut short.
                    body.push_str(&line);
                    ended = false;
                } else {
                    ended = true;
                }
                if (shell_reads || !ended) && read_only_command_blocked(&body) {
                    return true;
                }
            }
        }
        if matches!(c, ';' | '\n' | '|')
            || (c == '&' && !current.ends_with(['>', '<']) && !rest.starts_with('>'))
        {
            segments.push(std::mem::take(&mut current));
            if c == '\n' {
                line_start = segments.len();
            }
            continue;
        }
        current.push(c);
    }
    segments.extend(nested.into_iter().map(|n| n.outer));
    segments.push(current);
    segments
        .iter()
        .any(|segment| words_blocked(&shell_words(segment)))
}

/// A `PreToolUse` refusal with `reason`, which both providers take.
fn deny_output(reason: &str) -> Value {
    json!({"hookSpecificOutput":{
        "hookEventName":"PreToolUse",
        "permissionDecision":"deny",
        "permissionDecisionReason":reason,
    }})
}

/// What a planner's hook event says about Claude's native plan dialog.
#[derive(Debug, PartialEq, Eq)]
enum PlanSignal<'a> {
    /// `ExitPlanMode` shows the plan for approval.
    Presented(&'a str),
    /// The user approved it.
    Approved(&'a str),
    /// The turn went on, so an open dialog closed without approval.
    Moved,
}

/// Claude injects the native plan before presenting its approval dialog. Capture
/// text directly, without opening provider-supplied paths or approving the tool.
fn plan_signal(provider: Adapter, input: &Value) -> Option<PlanSignal<'_>> {
    if provider != Adapter::Claude
        || input
            .get("agent_id")
            .and_then(Value::as_str)
            .is_some_and(|id| !id.is_empty())
        || !crate::adapters::valid_id(input.get("session_id")?.as_str()?)
    {
        return None;
    }
    let plan = |field: &str| {
        input
            .get(field)?
            .get("plan")?
            .as_str()
            .filter(|plan| !plan.trim().is_empty() && plan.len() <= crate::plans::PLAN_LIMIT)
    };
    let exit_plan = input.get("tool_name").and_then(Value::as_str) == Some(EXIT_PLAN_MODE);
    match input.get("hook_event_name")?.as_str()? {
        hook_event::PRE_TOOL_USE | hook_event::PERMISSION_REQUEST if exit_plan => {
            plan("tool_input").map(PlanSignal::Presented)
        }
        hook_event::POST_TOOL_USE if exit_plan => plan("tool_response").map(PlanSignal::Approved),
        // The dialog's own notification, and a new session, say nothing about it.
        hook_event::NOTIFICATION | hook_event::SESSION_START => None,
        _ => Some(PlanSignal::Moved),
    }
}

/// Hand a planner's native plan to the desktop, within the hook's own timeout. The
/// journal folder remembers a presented plan, so only this session's dialog is withdrawn.
fn hand_plan(ctx: &ReportContext, signal: PlanSignal<'_>, conversation: Option<String>) {
    use crate::agent_bridge::Action;
    let presented = ctx.dir.join(PLAN_PRESENTED);
    let action = match signal {
        PlanSignal::Presented(plan) => {
            let _ = std::fs::write(&presented, b"");
            Action::SavePlan {
                plan: plan.into(),
                conversation,
                presented: true,
            }
        }
        PlanSignal::Approved(plan) => {
            let _ = std::fs::remove_file(&presented);
            Action::SavePlan {
                plan: plan.into(),
                conversation,
                presented: false,
            }
        }
        PlanSignal::Moved => {
            if std::fs::remove_file(&presented).is_err() {
                return;
            }
            Action::WithdrawPlan { conversation }
        }
    };
    // The bridge's launch capability fixes the project/task and rejects non-planners.
    // An unavailable or slow desktop must never block Claude.
    let _ = call_bridge(ctx, action, std::time::Duration::from_secs(1));
}

/// The code Claude and Codex give a turn that failed on its model.
pub(crate) const MODEL_NOT_FOUND: &str = "model_not_found";

/// A failed turn's error text. Claude puts it in `last_assistant_message` beside an error
/// code; the other providers' errors arrive as `message`.
fn failure_text(input: &Value) -> Option<String> {
    [
        "message",
        "last_assistant_message",
        "error_details",
        "error",
    ]
    .iter()
    .filter_map(|name| input.get(*name).and_then(Value::as_str))
    .map(str::trim)
    .find(|text| !text.is_empty())
    .map(|text| text.chars().take(1000).collect())
}

/// Isolate and bound provider payloads. Ignore subagents and unrelated notifications.
fn normalize(provider: Adapter, input: &Value) -> Option<HookEvent> {
    let event = input.get("hook_event_name")?.as_str()?;
    if input
        .get("agent_id")
        .and_then(Value::as_str)
        .is_some_and(|s| !s.is_empty())
    {
        return None;
    }
    let supported = EVENTS.contains(&event)
        || (provider == Adapter::Codex && event == hook_event::INTERRUPT)
        || (provider == Adapter::OpenCode
            && matches!(
                event,
                hook_event::INTERRUPT
                    | hook_event::STOP_FAILURE
                    // Answered in the terminal, which OpenCode reports.
                    | hook_event::PERMISSION_DECIDED
            ))
        || (provider == Adapter::Antigravity
            && matches!(
                event,
                hook_event::STOP_FAILURE | hook_event::POST_TOOL_USE_FAILURE
            ))
        || (provider == Adapter::Muse
            && matches!(
                event,
                hook_event::STOP_FAILURE
                    | hook_event::POST_TOOL_USE_FAILURE
                    | hook_event::PRE_COMPACT
                    | hook_event::POST_COMPACT
            ))
        || (provider == Adapter::Claude
            && matches!(
                event,
                hook_event::NOTIFICATION
                    | hook_event::STOP_FAILURE
                    | hook_event::POST_TOOL_USE_FAILURE
                    | hook_event::PRE_COMPACT
                    | hook_event::POST_COMPACT
            ));
    if !supported {
        return None;
    }
    if event == hook_event::NOTIFICATION
        && input.get("notification_type").and_then(Value::as_str) != Some("permission_prompt")
    {
        return None;
    }
    let conversation = input.get("session_id")?.as_str()?;
    if !crate::adapters::valid_id(conversation) {
        return None;
    }
    let field = |name: &str| {
        input
            .get(name)
            .and_then(Value::as_str)
            .map(|s| s.chars().take(200).collect())
    };
    let turn = input
        .get("turn_id")
        .or_else(|| input.get("prompt_id"))
        .and_then(Value::as_str)
        .filter(|id| crate::adapters::valid_id(id))
        .map(str::to_string);
    // Older providers without turn identity retain Active/Quiet fallback.
    if !matches!(
        event,
        hook_event::SESSION_START
            | hook_event::SESSION_END
            | hook_event::USER_PROMPT_SUBMIT
            | hook_event::PRE_COMPACT
            | hook_event::POST_COMPACT
    ) && turn.is_none()
    {
        return None;
    }
    let file_path = input.get("tool_input").and_then(|tool| {
        tool.get("file_path")
            .and_then(Value::as_str)
            .or_else(|| tool.get("path").and_then(Value::as_str))
            .or_else(|| {
                (input.get("tool_name").and_then(Value::as_str) == Some("apply_patch"))
                    .then(|| patched_file(tool))
                    .flatten()
            })
    });
    Some(HookEvent {
        session: String::new(),
        generation: 0,
        provider,
        sequence: 0,
        at_ms: crate::pty::now_ms(),
        event: event.into(),
        conversation: conversation.into(),
        turn,
        prompt: field("prompt"),
        source: field("source"),
        tool: field("tool_name").map(|name: String| tool_label(&name).into()),
        tool_call_id: field("tool_call_id").or_else(|| field("tool_use_id")),
        file_target: file_path.is_some(),
        usage_limit: event == hook_event::STOP_FAILURE
            && matches!(
                input.get("error").and_then(Value::as_str),
                Some(RATE_LIMIT | BILLING_ERROR)
            ),
        error: (event == hook_event::STOP_FAILURE)
            .then(|| failure_text(input))
            .flatten(),
        model_not_found: event == hook_event::STOP_FAILURE
            && input.get("error").and_then(Value::as_str) == Some(MODEL_NOT_FOUND),
        interrupt: event == hook_event::POST_TOOL_USE_FAILURE
            && input.get("is_interrupt").and_then(Value::as_bool) == Some(true),
        questions: (event == hook_event::PRE_TOOL_USE)
            .then(|| questions(input))
            .flatten(),
        plan: (event == hook_event::PRE_TOOL_USE)
            .then(|| plan_steps(input.get("tool_name")?.as_str()?, input))
            .flatten(),
        background_work: provider == Adapter::Claude
            && event == hook_event::STOP
            && input
                .get("background_tasks")
                .and_then(Value::as_array)
                .is_some_and(|tasks| !tasks.is_empty()),
        target: file_path
            .map(|s| s.chars().take(4096).collect())
            .or_else(|| {
                input
                    .get("tool_input")?
                    .get("command")?
                    .as_str()
                    .map(|s| s.chars().take(120).collect())
            }),
        reply: (event == hook_event::STOP)
            .then(|| {
                let text = input.get("last_assistant_message")?.as_str()?;
                let mut end = text.len().min(REPLY_LIMIT);
                while !text.is_char_boundary(end) {
                    end -= 1;
                }
                (!text[..end].trim().is_empty()).then(|| text[..end].to_owned())
            })
            .flatten(),
        message: field("message")
            .or_else(|| {
                input
                    .get("tool_input")?
                    .get("questions")?
                    .as_array()?
                    .first()
                    .and_then(question_text)
                    .map(|s| s.chars().take(200).collect())
            })
            .or_else(|| {
                input
                    .get("tool_input")
                    .and_then(|v| v.get("description"))
                    .and_then(Value::as_str)
                    .map(|s| s.chars().take(200).collect())
            }),
    })
}

/// The one file a Codex `apply_patch` names in its `*** Add/Update/Delete File:` (and `*** Move
/// to:`) headers, which the patch grammar puts at the start of a line, where hunk lines (` `, `+`,
/// `-`, `@@`) can't. A patch naming several files, or none, has no single file target; nothing else
/// in its body is ever read as a path.
fn patched_file(tool: &Value) -> Option<&str> {
    let patch = ["patch", "input", "command"]
        .iter()
        .find_map(|name| tool.get(name).and_then(Value::as_str))?;
    let mut file = None;
    for line in patch.lines() {
        let line = line.strip_suffix('\r').unwrap_or(line);
        let Some(path) = [
            "*** Add File: ",
            "*** Update File: ",
            "*** Delete File: ",
            "*** Move to: ",
        ]
        .iter()
        .find_map(|header| line.strip_prefix(header))
        .map(str::trim) else {
            continue;
        };
        if path.is_empty() || file.is_some_and(|f| f != path) {
            return None;
        }
        file = Some(path);
    }
    file
}

/// Called by packaged sessiond before daemon initialization. Always silent and fail-open.
pub fn reporter(provider: &str) {
    reporter_with_dir(provider, None);
}

/// [`reporter`] with an explicit launch-registry directory (used by Muse hooks, whose
/// provider scrubs `PATCHBAY_*` environment variables before invoking hook commands).
pub fn reporter_with_dir(provider: &str, extra_dir: Option<&Path>) {
    let _ = (|| -> Result<()> {
        let Some(provider) = Adapter::from_name(provider) else {
            return Ok(());
        };
        let invoked_ms = crate::pty::now_ms();
        let env_guarded = std::env::var(SECRET_GUARD_ENV).ok().as_deref() == Some("1");
        let env_read_only = std::env::var(READ_ONLY_LEAD_ENV).ok().as_deref() == Some("1");
        let env_ours = std::env::var(PROVIDER_ENV).ok().as_deref() == Some(provider_name(provider));
        let muse_record = if provider == Adapter::Muse && !env_ours {
            let launches = extra_dir
                .map(PathBuf::from)
                .or_else(|| muse::launches_dir().ok());
            launches.as_deref().and_then(muse::resolve_launch)
        } else {
            None
        };
        let guarded = env_guarded || muse_record.as_ref().is_some_and(|r| r.secret_guard);
        let read_only_lead =
            env_read_only || muse_record.as_ref().is_some_and(|r| r.read_only_lead);
        let ours = env_ours || muse_record.as_ref().is_some_and(|r| r.report_dir.is_some());
        if !ours && !guarded && !read_only_lead {
            return Ok(());
        }
        let mut bytes = Vec::new();
        std::io::stdin()
            .take(1024 * 1024 + 1)
            .read_to_end(&mut bytes)?;
        if bytes.len() > 1024 * 1024 {
            return Ok(());
        }
        let input: Value = serde_json::from_slice(&bytes)?;
        let mut subagent = false;
        let mut confirmation = None;
        let mut input = match provider {
            Adapter::Antigravity => {
                subagent = antigravity::subagent(&input);
                confirmation = antigravity::confirmation(
                    &input,
                    std::env::var(AUTO_APPROVED_ENV).as_deref() == Ok("1"),
                );
                match antigravity::canonical(&input) {
                    Some(input) => input,
                    None => return Ok(()),
                }
            }
            Adapter::Muse => {
                subagent = muse::subagent(&input);
                match muse::canonical(&input) {
                    Some(input) => input,
                    None => return Ok(()),
                }
            }
            // OpenCode's events come from Patchbay's own plugin (`opencode.js`).
            Adapter::Claude | Adapter::Codex | Adapter::OpenCode => input,
        };
        // Before anything that needs the journal: the guard holds even without status reporting.
        if guarded
            && input.get("hook_event_name").and_then(Value::as_str) == Some("PreToolUse")
            && let Some(reason) = secret_guard(&input)
        {
            return respond(provider, deny_output(&reason));
        }
        if read_only_lead
            && input.get("hook_event_name").and_then(Value::as_str) == Some("PreToolUse")
            && let Some(reason) = read_only_guard(&input)
        {
            return respond(provider, deny_output(&reason));
        }
        // Claude's and Codex's subagent events are dropped by `normalize`.
        if !ours || subagent {
            return Ok(());
        }
        let ctx = if let Some(record) = muse_record {
            let Some(dir) = record.report_dir else {
                return Ok(());
            };
            ReportContext {
                session: record.session,
                generation: record.generation,
                provider,
                dir,
                component: record.component,
                bridge_endpoint: record.bridge_endpoint,
                bridge_token: record.bridge_token,
            }
        } else {
            let Some(session) = std::env::var(SESSION_ENV).ok().filter(|s| !s.is_empty()) else {
                return Ok(());
            };
            let Some(generation) = std::env::var(GENERATION_ENV)
                .ok()
                .and_then(|s| s.parse::<u64>().ok())
            else {
                return Ok(());
            };
            let Some(dir) = std::env::var_os(JOURNAL_ENV)
                .map(PathBuf::from)
                .filter(|p| p.is_absolute())
            else {
                return Ok(());
            };
            ReportContext {
                session,
                generation,
                provider,
                dir,
                component: std::env::var(crate::context::COMPONENT_ENV).ok(),
                bridge_endpoint: std::env::var_os(crate::agent_bridge::ENDPOINT_ENV)
                    .map(PathBuf::from),
                bridge_token: std::env::var(crate::agent_bridge::TOKEN_ENV).ok(),
            }
        };
        let meta = std::fs::symlink_metadata(&ctx.dir)?;
        if !meta.is_dir() || meta.file_type().is_symlink() {
            return Ok(());
        }
        let briefing = (provider == Adapter::Antigravity
            && input["hook_event_name"] == hook_event::SESSION_START)
            .then(antigravity::briefing)
            .flatten();
        if provider == Adapter::Antigravity {
            antigravity::assign_turn(&ctx.dir, &mut input);
            antigravity::add_reply(&mut input);
        }
        let mut asked = None;
        let mut approval = None;
        if let Some(mut event) = normalize(provider, &input) {
            event.at_ms = invoked_ms;
            event.session.clone_from(&ctx.session);
            event.generation = ctx.generation;
            let questions = event.questions.clone().map(|q| (q, event.clone()));
            let permission = (event.event == hook_event::PERMISSION_REQUEST).then(|| event.clone());
            // Status first: handing over a plan or a question waits on the desktop,
            // and Chat shows a question from the reported status.
            if journal(&ctx.dir, event).is_ok() {
                asked = questions;
                approval = permission;
            }
        }
        // Antigravity sends no hook for the confirmation it is about to show, so its
        // tool call reports one: Chat may answer it, and otherwise the input wait shows
        // until the user answers in the terminal.
        let mut approval_subject = None;
        if asked.is_none()
            && let Some(text) = confirmation
        {
            let mut request = input.clone();
            request["hook_event_name"] = json!(hook_event::PERMISSION_REQUEST);
            request["message"] = json!(text);
            if let Some(mut event) = normalize(provider, &request) {
                event.at_ms = invoked_ms.max(crate::pty::now_ms());
                event.session.clone_from(&ctx.session);
                event.generation = ctx.generation;
                if journal(&ctx.dir, event.clone()).is_ok() {
                    approval = Some(event);
                    approval_subject = Some(text);
                }
            }
        }
        if let Some(mut decided) = approval
            && let Some(output) = ask_permission_in_chat(&ctx, &input, approval_subject.as_deref())
        {
            // The answer ends the input wait; no provider hook reports that until the
            // tool finishes.
            decided.event = hook_event::PERMISSION_DECIDED.into();
            decided.at_ms = crate::pty::now_ms();
            decided.message = None;
            let _ = journal(&ctx.dir, decided);
            return respond(provider, output);
        }
        if let Some((questions, mut answered)) = asked {
            if let Some(output) = ask_in_chat(&ctx, &input, questions) {
                // As with an approval, the answer ends the wait. Codex, Antigravity and Muse
                // take it as a refusal, so no tool hook follows to report that.
                answered.event = hook_event::PERMISSION_DECIDED.into();
                answered.at_ms = crate::pty::now_ms();
                answered.message = None;
                answered.questions = None;
                answered.tool = None;
                let _ = journal(&ctx.dir, answered);
                respond(provider, output)?;
            }
            return Ok(());
        }
        if let Some(briefing) = briefing {
            return respond(provider, briefing);
        }
        // Plans are captured even when older Claude versions omit turn identity.
        if ctx.component.as_deref() == Some("plan")
            && let Some(signal) = plan_signal(provider, &input)
        {
            let conversation = input.get("session_id").and_then(Value::as_str);
            hand_plan(&ctx, signal, conversation.map(Into::into));
        }
        Ok(())
    })();
}

/// Write the hook's one response, in the provider's own form.
fn respond(provider: Adapter, output: Value) -> Result<()> {
    let output = if provider == Adapter::Antigravity {
        antigravity::output(output)
    } else {
        output
    };
    let mut stdout = std::io::stdout().lock();
    serde_json::to_writer(&mut stdout, &output)?;
    stdout.flush()?;
    Ok(())
}

/// Append `event` to the session's journal, in sequence.
fn journal(dir: &Path, mut event: HookEvent) -> Result<()> {
    // Serialize commits so the monitor can consume prompt/progress/completion in order.
    let lock = crate::workspace::lock(&dir.join("report.lock"))?;
    let mut locked = false;
    for _ in 0..100 {
        if lock.try_lock().is_ok() {
            locked = true;
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
    if !locked {
        return Ok(());
    }
    let counter = dir.join("sequence");
    let previous = std::fs::read_to_string(&counter)
        .unwrap_or_default()
        .parse::<u64>()
        .unwrap_or(0);
    event.sequence = previous
        .checked_add(1)
        .context("Reporter sequence exhausted")?;
    atomic_replace(&counter, event.sequence.to_string().as_bytes(), false)?;
    atomic_replace(
        &dir.join(format!("{:020}.json", event.sequence)),
        &serde_json::to_vec(&event)?,
        false,
    )?;
    Ok(())
}

/// Bytes of a final assistant message relayed with `Stop`; the plan itself travels as a file.
pub const REPLY_LIMIT: usize = 16 * 1024;
/// Largest journal entry `drain` reads: a reply escaped at worst six bytes per byte
/// (`\u001f`), plus room for the other fields, so no `Stop` is ever dropped for its size.
const ENTRY_LIMIT: usize = 6 * REPLY_LIMIT + 64 * 1024;

/// Read committed events, ordered and consumed once. Called under the tracker lock.
pub(crate) fn drain(dir: &Path) -> Vec<HookEvent> {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut files: Vec<_> = entries
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.extension().is_some_and(|s| s == "json"))
        .collect();
    files.sort();
    files
        .into_iter()
        .take(256)
        .filter_map(|path| {
            let event = std::fs::read(&path)
                .ok()
                .filter(|b| b.len() <= ENTRY_LIMIT)
                .and_then(|b| serde_json::from_slice(&b).ok());
            let _ = std::fs::remove_file(path);
            event
        })
        .collect()
}

fn provider_name(provider: Adapter) -> &'static str {
    provider.name()
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Integration {
    pub provider: Adapter,
    pub source: String,
    pub default_source: Option<String>,
    pub reporter: String,
    pub installed: bool,
    pub disabled: bool,
    pub reporter_available: bool,
    pub reporting_sessions: usize,
    pub guidance: Vec<String>,
}

/// Effective inherited user directory, including provider overrides.
///
/// # Errors
/// Fails for relative override directories or missing home.
pub fn user_source(provider: Adapter) -> Result<PathBuf> {
    let dir = user_dir(provider)?;
    match provider {
        Adapter::Codex => codex_source(&dir),
        Adapter::Antigravity => Ok(dir.join("hooks.json")),
        Adapter::Claude | Adapter::Muse => Ok(dir.join("settings.json")),
        Adapter::OpenCode => Ok(dir),
    }
}

/// The provider's effective user directory (`CLAUDE_CONFIG_DIR`/`CODEX_HOME`/`XDG_CONFIG_HOME`
/// or the default), without reading any configuration in it.
///
/// # Errors
/// Fails for relative override directories or missing home.
pub(crate) fn user_dir(provider: Adapter) -> Result<PathBuf> {
    let home = dirs::home_dir().context("No home directory")?;
    let (variable, default) = match provider {
        Adapter::Claude => ("CLAUDE_CONFIG_DIR", ".claude"),
        Adapter::Codex => ("CODEX_HOME", ".codex"),
        // Antigravity reads user hooks from a fixed folder.
        Adapter::Antigravity => return Ok(home.join(".gemini").join("config")),
        Adapter::Muse => {
            let base = std::env::var_os("XDG_CONFIG_HOME")
                .filter(|v| !v.is_empty())
                .map_or_else(|| home.join(".config"), PathBuf::from);
            anyhow::ensure!(base.is_absolute(), "XDG_CONFIG_HOME must be absolute");
            return Ok(base.join("muse"));
        }
        Adapter::OpenCode => anyhow::bail!(OPENCODE_READY),
    };
    let dir = std::env::var_os(variable).map_or_else(|| home.join(default), PathBuf::from);
    anyhow::ensure!(dir.is_absolute(), "{variable} must be absolute");
    Ok(dir)
}

// Codex persists trust in config.toml even when definitions live in hooks.json.
fn codex_hook_metadata(name: &str) -> bool {
    matches!(name, "state" | "managed_dir" | "windows_managed_dir")
}

fn codex_source(dir: &Path) -> Result<PathBuf> {
    let path = dir.join("config.toml");
    let text = read_optional(&path)?;
    if !text.is_empty() {
        let doc = text
            .parse::<toml_edit::DocumentMut>()
            .context("Malformed Codex config.toml; no changes made")?;
        if let Some(hooks) = doc.get("hooks") {
            // Keep malformed definitions on the validation path, rather than
            // silently falling back to a different configuration file.
            if hooks
                .as_table_like()
                .is_none_or(|table| table.iter().any(|(name, _)| !codex_hook_metadata(name)))
            {
                return Ok(path);
            }
        }
    }
    Ok(dir.join("hooks.json"))
}

pub(crate) fn stable_reporter() -> Result<PathBuf> {
    Ok(crate::workspace::home()?
        .join("reporters")
        .join(if cfg!(windows) {
            "patchbay-status-v1.exe"
        } else {
            "patchbay-status-v1"
        }))
}

pub(crate) fn read_optional(path: &Path) -> Result<String> {
    match std::fs::read_to_string(path) {
        Ok(s) => Ok(s),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(String::new()),
        Err(e) => Err(e.into()),
    }
}
pub(crate) fn read_json(path: &Path, provider: Adapter) -> Result<Value> {
    let text = read_optional(path)?;
    let value = if text.is_empty() {
        anyhow::ensure!(
            !path.exists(),
            "Empty provider JSON configuration is malformed; no changes made"
        );
        json!({})
    } else {
        serde_json::from_str(&text).context("Malformed provider configuration; no changes made")?
    };
    validate_shape(&value, provider)?;
    Ok(value)
}
fn validate_shape(value: &Value, provider: Adapter) -> Result<()> {
    anyhow::ensure!(
        value.is_object(),
        "Provider configuration must be an object"
    );
    if provider == Adapter::Antigravity {
        return antigravity::validate(value);
    }
    if provider == Adapter::Muse {
        return muse::validate(value);
    }
    if let Some(hooks) = value.get("hooks") {
        let hooks = hooks
            .as_object()
            .context("Malformed hooks: expected object")?;
        for (name, groups) in hooks {
            if provider == Adapter::Codex && codex_hook_metadata(name) {
                if name == "state" {
                    anyhow::ensure!(groups.is_object(), "Malformed hook state: expected object");
                } else {
                    anyhow::ensure!(groups.is_string(), "Malformed managed hook directory");
                }
                continue;
            }
            for group in groups
                .as_array()
                .context("Malformed hooks: expected matcher array")?
            {
                anyhow::ensure!(group.is_object(), "Malformed hook matcher");
                let handlers = group
                    .get("hooks")
                    .and_then(Value::as_array)
                    .context("Malformed hook handlers")?;
                anyhow::ensure!(
                    handlers.iter().all(Value::is_object),
                    "Malformed hook handler"
                );
            }
        }
    }
    Ok(())
}
fn owned(handler_value: &Value, provider: Adapter, reporter: &Path) -> bool {
    let Ok(expected) = handler(provider, reporter) else {
        return false;
    };
    ["type", "command", "args", "statusMessage"]
        .iter()
        .all(|key| handler_value.get(key) == expected.get(key))
}
fn handler(provider: Adapter, reporter: &Path) -> Result<Value> {
    let path = reporter.to_str().context("Reporter path must be UTF-8")?;
    Ok(match provider {
        Adapter::Claude => {
            json!({"type":"command", "command": path, "args":["report-status", "claude"], "timeout": HOOK_TIMEOUT, "statusMessage":MARKER})
        }
        Adapter::Codex | Adapter::Antigravity => {
            // Both run command hooks through a shell. Windows launches through PowerShell explicitly.
            let name = provider.name();
            let command = if cfg!(windows) {
                let quoted = format!(
                    "& '{}' report-status {name}",
                    crate::context::powershell_escape(path)
                );
                use base64::Engine;
                let bytes: Vec<_> = quoted.encode_utf16().flat_map(u16::to_le_bytes).collect();
                format!(
                    "powershell.exe -NoProfile -NonInteractive -EncodedCommand {}",
                    base64::engine::general_purpose::STANDARD.encode(bytes)
                )
            } else {
                format!("'{}' report-status {name}", path.replace('\'', "'\\''"))
            };
            // Antigravity handlers carry no status message; its group name marks them.
            if provider == Adapter::Antigravity {
                json!({"type":"command", "command":command, "timeout":HOOK_TIMEOUT})
            } else {
                json!({"type":"command", "command":command, "timeout":HOOK_TIMEOUT, "statusMessage":MARKER})
            }
        }
        Adapter::Muse => {
            let launches = muse::launches_dir()?;
            muse::handler_for(reporter, &launches, hook_event::STOP)?
        }
        Adapter::OpenCode => anyhow::bail!(OPENCODE_READY),
    })
}

/// The handler installed for `event`, with that event's timeout.
fn event_handler(provider: Adapter, reporter: &Path, event: &str) -> Result<Value> {
    let mut value = handler(provider, reporter)?;
    value["timeout"] = json!(hook_timeout(event));
    Ok(value)
}

fn events(provider: Adapter) -> Vec<&'static str> {
    let mut events = EVENTS.to_vec();
    match provider {
        Adapter::Antigravity => return antigravity::EVENTS.to_vec(),
        Adapter::Muse => return muse::EVENTS.to_vec(),
        Adapter::OpenCode => return Vec::new(),
        Adapter::Claude => events.extend([
            hook_event::NOTIFICATION,
            hook_event::STOP_FAILURE,
            hook_event::POST_TOOL_USE_FAILURE,
            hook_event::PRE_COMPACT,
            hook_event::POST_COMPACT,
        ]),
        Adapter::Codex => events.push(hook_event::INTERRUPT),
    }
    events
}
fn json_update(
    mut value: Value,
    provider: Adapter,
    reporter: &Path,
    install: bool,
) -> Result<Value> {
    validate_shape(&value, provider)?;
    if provider == Adapter::Antigravity {
        return antigravity::update(value, reporter, install);
    }
    if provider == Adapter::Muse {
        return muse::update(value, reporter, &muse::launches_dir()?, install);
    }
    if value.get("hooks").is_none() && !install {
        return Ok(value);
    }
    let hooks = value
        .as_object_mut()
        .unwrap()
        .entry("hooks")
        .or_insert_with(|| json!({}))
        .as_object_mut()
        .unwrap();
    for groups in hooks.values_mut() {
        let Some(groups) = groups.as_array_mut() else {
            continue;
        };
        groups.retain_mut(|group| {
            let handlers = group["hooks"].as_array_mut().unwrap();
            let before = handlers.len();
            handlers.retain(|h| !owned(h, provider, reporter));
            !handlers.is_empty() || before == 0
        });
    }
    if install {
        for event in events(provider) {
            hooks
                .entry(event)
                .or_insert_with(|| json!([]))
                .as_array_mut()
                .unwrap()
                .push(json!({"hooks":[event_handler(provider, reporter, event)?]}));
        }
    }
    Ok(value)
}

// Preserve unrelated TOML text verbatim. Only event tables affected by installation
// or an exactly owned handler are rewritten; inline arrays are supported too.
fn toml_update(text: &str, provider: Adapter, reporter: &Path, install: bool) -> Result<String> {
    let mut doc = text
        .parse::<toml_edit::DocumentMut>()
        .context("Malformed Codex TOML; no changes made")?;
    let raw: toml::Value = toml::from_str(text)?;
    let value = serde_json::to_value(raw)?;
    validate_shape(&value, provider)?;
    let updated = json_update(value.clone(), provider, reporter, install)?;
    let Some(updated_hooks) = updated.get("hooks").and_then(Value::as_object) else {
        return Ok(doc.to_string());
    };
    // Convert an inline hooks root only when it needs modification.
    if !doc.get("hooks").is_some_and(toml_edit::Item::is_table) {
        if !install && value.get("hooks") == updated.get("hooks") {
            return Ok(doc.to_string());
        }
        let toml_value: toml::Value = serde_json::from_value(json!({"hooks":updated_hooks}))?;
        let generated = toml::to_string(&toml_value)?.parse::<toml_edit::DocumentMut>()?;
        doc["hooks"] = generated["hooks"].clone();
        return Ok(doc.to_string());
    }
    for (event, groups) in updated_hooks {
        if value.get("hooks").and_then(|h| h.get(event)) == Some(groups) {
            continue;
        }
        let toml_value: toml::Value = serde_json::from_value(json!({"hooks":{event:groups}}))?;
        let generated = toml::to_string(&toml_value)?.parse::<toml_edit::DocumentMut>()?;
        doc["hooks"][event] = generated["hooks"][event].clone();
    }
    Ok(doc.to_string())
}

/// `OpenCode` loads Patchbay's status plugin from its launch configuration.
const OPENCODE_READY: &str = "Patchbay adds status reporting each time it starts an OpenCode local model. There is nothing to install.";

/// Check configuration only. Installed does not imply trusted or reporting.
///
/// # Errors
/// Fails for malformed or inaccessible effective user configuration.
pub fn inspect(provider: Adapter, source_override: Option<&Path>) -> Result<Integration> {
    if provider == Adapter::OpenCode {
        return Ok(Integration {
            provider,
            source: String::new(),
            default_source: None,
            reporter: String::new(),
            installed: true,
            disabled: false,
            reporter_available: true,
            reporting_sessions: 0,
            guidance: vec![OPENCODE_READY.into()],
        });
    }
    let path = source_override.map_or_else(|| user_source(provider), |p| Ok(p.to_owned()))?;
    anyhow::ensure!(path.is_absolute(), "Hook source must be absolute");
    let value = if path.extension().is_some_and(|e| e == "toml") {
        serde_json::to_value(toml::from_str::<toml::Value>(&read_optional(&path)?)?)?
    } else {
        read_json(&path, provider)?
    };
    validate_shape(&value, provider)?;
    let installed = if provider == Adapter::Antigravity {
        stable_reporter().is_ok_and(|reporter| antigravity::installed(&value, &reporter))
    } else if provider == Adapter::Muse {
        stable_reporter().is_ok_and(|reporter| {
            muse::launches_dir().is_ok_and(|launches| muse::installed(&value, &reporter, &launches))
        })
    } else {
        events(provider).iter().all(|event| {
            value
                .get("hooks")
                .and_then(|h| h.get(event))
                .and_then(Value::as_array)
                .is_some_and(|groups| {
                    groups.iter().any(|g| {
                        g.get("hooks").and_then(Value::as_array).is_some_and(|hs| {
                            // An older install's short PreToolUse timeout would cut off
                            // a question waiting for its Chat answer: reinstall it.
                            hs.iter().any(|h| {
                                owned(h, provider, &stable_reporter().unwrap_or_default())
                                    && h.get("timeout").and_then(Value::as_u64)
                                        == Some(hook_timeout(event))
                            })
                        })
                    })
                })
        })
    };
    let mut disabled = value.get("disableAllHooks").and_then(Value::as_bool) == Some(true);
    if provider == Adapter::Codex {
        let config = if path.extension().is_some_and(|e| e == "toml") {
            read_optional(&path)?
        } else {
            read_optional(&path.with_file_name("config.toml"))?
        };
        let config: toml::Value =
            toml::from_str(&config).context("Malformed Codex user config; no changes made")?;
        let features = config.get("features");
        disabled |= features
            .and_then(|f| f.get("hooks"))
            .or_else(|| features.and_then(|f| f.get("codex_hooks")))
            .and_then(toml::Value::as_bool)
            == Some(false);
    }
    let mut guidance = vec!["Configuration inspection cannot establish active provider trust or effective project/managed policy. Start a Patchbay agent session to confirm reporting.".into()];
    if provider == Adapter::Codex {
        guidance.push("In Codex run /hooks to review and trust the Patchbay definitions. Disabled hooks and managed-only policy remain respected; Patchbay never bypasses trust.".into());
    }
    if provider == Adapter::Antigravity {
        guidance.push("Antigravity reads hooks when a session starts, so restart running Antigravity sessions after installing. Patchbay's hooks also deliver each agent's briefing.".into());
    }
    if provider == Adapter::Muse {
        guidance.push("Muse reads user hooks from $XDG_CONFIG_HOME/muse/settings.json (~/.config/muse/settings.json by default) when a session starts, so restart running Muse sessions after installing. Project-level hooks still require workspace trust.".into());
    }
    if provider == Adapter::Claude {
        guidance.push("Claude user hooks require the user settings source to remain enabled. Existing --settings, --setting-sources, project settings and managed policy can disable them; Patchbay preserves these options.".into());
    }
    if disabled {
        guidance.push(
            "Hooks are disabled in this source. Installation will preserve that setting.".into(),
        );
    }
    Ok(Integration {
        provider,
        source: path.display().to_string(),
        default_source: user_source(provider).ok().map(|p| p.display().to_string()),
        reporter: stable_reporter()?.display().to_string(),
        installed,
        disabled,
        reporter_available: stable_reporter()?.is_file(),
        reporting_sessions: 0,
        guidance,
    })
}

/// Append or remove only Patchbay-owned handlers. Writes atomically under a local edit lock.
///
/// # Errors
/// Fails for malformed config, changed config,
/// symlinks, missing packaged helper, or filesystem errors. No trust changes. `OpenCode` has
/// nothing to configure.
pub fn configure(
    provider: Adapter,
    source_override: Option<&Path>,
    helper: &Path,
    install: bool,
) -> Result<Integration> {
    anyhow::ensure!(provider != Adapter::OpenCode, OPENCODE_READY);
    let source = source_override.map_or_else(|| user_source(provider), |p| Ok(p.to_owned()))?;
    anyhow::ensure!(source.is_absolute(), "Hook source must be absolute");
    let _lock = setup_lock()?;
    inspect(provider, Some(&source))?;
    let before = read_optional(&source)?;
    let reporter = stable_reporter()?;
    let bytes = if source.extension().is_some_and(|s| s == "toml") {
        toml_update(&before, provider, &reporter, install)?.into_bytes()
    } else {
        let value = read_json(&source, provider)?;
        serde_json::to_vec_pretty(&json_update(value, provider, &reporter, install)?)?
    };
    // Validate configuration before deploying the helper or changing its source.
    if install {
        deploy_helper(helper, &reporter)?;
    }
    anyhow::ensure!(
        read_optional(&source)? == before,
        "Provider configuration changed during setup; check integration and retry"
    );
    if install || !before.is_empty() {
        atomic_replace(&source, &bytes, false)?;
    }
    inspect(provider, Some(&source))
}

pub(crate) fn setup_lock() -> Result<std::fs::File> {
    let state = crate::workspace::home()?.join("reporters");
    crate::workspace::private_dir(&state)?;
    let lock = crate::workspace::lock(&state.join("setup.lock"))?;
    lock.lock()?;
    Ok(lock)
}

const RETIRED_REPORTER_PREFIX: &str = ".patchbay-old-";

fn cleanup_retired_reporters(dir: &Path) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        if entry
            .file_name()
            .to_str()
            .is_some_and(|name| name.starts_with(RETIRED_REPORTER_PREFIX))
        {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

/// Move an existing file aside before moving `tmp` into place. Windows denies replacing a
/// running executable in place, but allows renaming the running binary within its folder.
#[cfg_attr(not(any(windows, test)), allow(dead_code))]
fn rename_aside(tmp: &Path, path: &Path) -> std::io::Result<()> {
    let parent = path.parent().ok_or_else(|| {
        std::io::Error::new(std::io::ErrorKind::InvalidInput, "Missing source parent")
    })?;
    let old = parent.join(format!(
        "{RETIRED_REPORTER_PREFIX}{}.exe",
        uuid::Uuid::new_v4()
    ));
    std::fs::rename(path, &old)?;
    if let Err(error) = std::fs::rename(tmp, path) {
        let _ = std::fs::rename(&old, path);
        return Err(error);
    }
    let _ = std::fs::remove_file(&old);
    Ok(())
}

pub(crate) fn deploy_helper(helper: &Path, reporter: &Path) -> Result<()> {
    anyhow::ensure!(
        helper.is_file(),
        "Packaged status reporter is missing. Reinstall or rebuild Patchbay."
    );
    if let Some(parent) = reporter.parent() {
        cleanup_retired_reporters(parent);
    }
    let bytes = std::fs::read(helper)?;
    if let Ok(meta) = std::fs::symlink_metadata(reporter)
        && !meta.file_type().is_symlink()
        && meta.is_file()
        && u64::try_from(bytes.len()).ok() == Some(meta.len())
        && std::fs::read(reporter).ok().as_deref() == Some(bytes.as_slice())
    {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if meta.permissions().mode() & 0o777 != 0o700 {
                return atomic_replace(reporter, &bytes, true);
            }
        }
        return Ok(());
    }
    atomic_replace(reporter, &bytes, true)
}

/// Atomic replacement without changing provider directory permissions.
pub(crate) fn atomic_replace(path: &Path, bytes: &[u8], executable: bool) -> Result<()> {
    if let Ok(meta) = std::fs::symlink_metadata(path) {
        anyhow::ensure!(
            !meta.file_type().is_symlink() && meta.is_file(),
            "Refusing to replace symlink/non-file {}",
            path.display()
        );
    }
    let parent = path.parent().context("Missing source parent")?;
    std::fs::create_dir_all(parent)?;
    let tmp = parent.join(format!(".patchbay-{}.tmp", uuid::Uuid::new_v4()));
    let result: Result<()> = (|| {
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(if executable { 0o700 } else { 0o600 });
        }
        let mut file = options.open(&tmp)?;
        file.write_all(bytes)?;
        if let Ok(meta) = std::fs::metadata(path) {
            file.set_permissions(meta.permissions())?;
        }
        #[cfg(unix)]
        if executable {
            use std::os::unix::fs::PermissionsExt;
            file.set_permissions(std::fs::Permissions::from_mode(0o700))?;
        }
        #[cfg(all(not(unix), not(windows)))]
        let _ = executable;
        file.sync_all()?;
        drop(file);
        if let Err(error) = std::fs::rename(&tmp, path) {
            #[cfg(windows)]
            if executable && error.kind() == std::io::ErrorKind::PermissionDenied && path.is_file()
            {
                rename_aside(&tmp, path)?;
                return Ok(());
            }
            return Err(error.into());
        }
        Ok(())
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(tmp);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_claude_stop_reports_background_work_still_running() {
        let stop = |tasks: Option<Value>| {
            let mut input = json!({"hook_event_name":"Stop", "session_id":"12345678-session", "prompt_id":"12345678-turn",
                "session_crons":[{"id":"wake"}]});
            if let Some(tasks) = tasks {
                input["background_tasks"] = tasks;
            }
            input
        };
        let running = stop(Some(
            json!([{"id":"a1", "type":"subagent", "status":"running"}]),
        ));
        assert!(
            normalize(Adapter::Claude, &running)
                .unwrap()
                .background_work
        );
        for input in [stop(Some(json!([]))), stop(None)] {
            assert!(!normalize(Adapter::Claude, &input).unwrap().background_work);
        }
        assert!(!normalize(Adapter::Codex, &running).unwrap().background_work);
    }

    fn provider_capture(provider: &str, name: &str) -> Value {
        let path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("tests/fixtures/hooks")
            .join(provider)
            .join(format!("{name}.json"));
        let bytes = std::fs::read(&path).unwrap_or_else(|err| panic!("{}: {err}", path.display()));
        serde_json::from_slice(&bytes).unwrap_or_else(|err| panic!("{}: {err}", path.display()))
    }

    fn assert_capture_fields(input: &Value, event: &str, fields: Value) {
        for (key, value) in fields.as_object().unwrap() {
            assert_eq!(input.get(key), Some(value), "{event}.{key}");
        }
    }

    fn captured_id(input: &Value, field: &str) -> uuid::Uuid {
        input[field]
            .as_str()
            .and_then(|id| uuid::Uuid::parse_str(id).ok())
            .unwrap_or_else(|| panic!("expected a UUID in {field}, got {}", input[field]))
    }

    #[test]
    fn antigravity_captures_preserve_invocation_tool_and_stop_contracts() {
        let cwd = "/workspace/patchbay-fixture";
        let start = provider_capture("antigravity", "session-start");
        let read_conversation = captured_id(&start, "conversationId");
        for (name, event, fields) in [
            ("session-start", "SessionStart", json!({})),
            (
                "pre-invocation",
                "PreInvocation",
                json!({"invocationNum": 0, "initialNumSteps": 1}),
            ),
            (
                "post-invocation",
                "PostInvocation",
                json!({"invocationNum": 0, "initialNumSteps": 1}),
            ),
            ("pre-tool-use", "PreToolUse", json!({"stepIdx": 2})),
            (
                "post-tool-use",
                "PostToolUse",
                json!({"stepIdx": 2, "error": ""}),
            ),
            (
                "stop",
                "Stop",
                json!({
                    "executionNum": 0,
                    "continuationActive": false,
                    "fullyIdle": true,
                    "terminationReason": "NO_TOOL_CALL",
                    "error": "",
                }),
            ),
            ("ask-question", "PreToolUse", json!({"stepIdx": 2})),
        ] {
            let input = provider_capture("antigravity", name);
            let id = captured_id(&input, "conversationId");
            let question = name == "ask-question";
            assert_eq!(id != read_conversation, question, "{name} conversation");
            let prompt = if question {
                "Ask me to pick a color, Blue or Red, before continuing."
            } else {
                "Read validation.txt and report its exact contents."
            };
            let artifacts = format!("/home/patchbay/.gemini/antigravity-cli/brain/{id}");
            assert_capture_fields(
                &input,
                name,
                json!({
                    "hookEventName": event,
                    "cwd": cwd,
                    "workspacePaths": [cwd],
                    "artifactDirectoryPath": artifacts,
                    "transcriptPath": format!("{artifacts}/.system_generated/logs/transcript_full.jsonl"),
                    "lastUserInput": prompt,
                    "modelName": "gemini-3.1-pro-low",
                }),
            );
            assert_capture_fields(&input, name, fields);
            if matches!(event, "PreToolUse" | "PostToolUse") {
                let tool = &input["toolCall"];
                captured_id(tool, "id");
                let fields = if question {
                    json!({
                        "name": "ask_question",
                        "args": {"questions": [{
                            "question": "Pick a color",
                            "options": ["Blue", "Red"],
                            "is_multi_select": false,
                        }]},
                    })
                } else {
                    json!({"name": "read_file", "args": {"Path": format!("{cwd}/validation.txt")}})
                };
                assert_capture_fields(tool, name, fields);
            }
        }
    }

    #[test]
    fn opencode_plugin_events_are_accepted_with_their_ids() {
        let event = |name: &str, extra: Value| {
            let mut input = json!({
                "hook_event_name": name, "session_id": "ses_d8f924059ffeCT2FBUD37Rk92z",
                "turn_id": "msg_2706dbfad001qHdbouTBa6Z6wR"
            });
            for (key, value) in extra.as_object().unwrap() {
                input[key] = value.clone();
            }
            normalize(Adapter::OpenCode, &input)
        };
        for name in [
            hook_event::SESSION_START,
            hook_event::USER_PROMPT_SUBMIT,
            hook_event::INTERRUPT,
            hook_event::PERMISSION_DECIDED,
        ] {
            let event = event(name, json!({})).unwrap();
            assert_eq!(event.conversation, "ses_d8f924059ffeCT2FBUD37Rk92z");
            assert_eq!(
                event.turn.as_deref(),
                Some("msg_2706dbfad001qHdbouTBa6Z6wR")
            );
        }
        let failed = event(
            hook_event::STOP_FAILURE,
            json!({ "message": "model not found: x", "error": MODEL_NOT_FOUND }),
        )
        .unwrap();
        assert_eq!(failed.error.as_deref(), Some("model not found: x"));
        assert!(failed.model_not_found);
        assert!(event("PreToolUse", json!({ "agent_id": "ses_child000" })).is_none());
        // Only the plugin may say a request was answered.
        let decided = json!({
            "hook_event_name": hook_event::PERMISSION_DECIDED,
            "session_id": "12345678-a", "turn_id": "12345678-b"
        });
        assert!(normalize(Adapter::Claude, &decided).is_none());
        let question = json!({
            "tool_input": { "questions": [{ "question": "Color?" }] }
        });
        assert_eq!(
            answer_output(Adapter::OpenCode, &question, &["Red, Blue".into()]),
            Some(json!(["Red, Blue"]))
        );
    }

    #[test]
    fn opencode_has_no_hooks_to_install() {
        let ready = inspect(Adapter::OpenCode, None).unwrap();
        assert!(ready.installed && !ready.disabled && ready.reporter_available);
        assert!(configure(Adapter::OpenCode, None, Path::new("/helper"), true).is_err());
    }

    #[test]
    fn muse_captures_preserve_root_turn_and_child_session_identity() {
        let start = provider_capture("muse", "session-start");
        let root = captured_id(&start, "session_id");
        let prompt = provider_capture("muse", "user-prompt-submit");
        let turn = captured_id(&prompt, "turn_id");
        let child_start = provider_capture("muse", "subagent-start");
        let child = captured_id(&child_start, "child_session_id");
        assert_ne!(root, child);
        let pre_call = provider_capture("muse", "pre-llm-call");
        let request_id = pre_call["request_id"]
            .as_str()
            .filter(|id| !id.is_empty())
            .unwrap();

        for (name, event, session, turn, fields) in [
            (
                "session-start",
                "SessionStart",
                root,
                None,
                json!({"source": "startup"}),
            ),
            (
                "user-prompt-submit",
                "UserPromptSubmit",
                root,
                Some(turn),
                json!({"prompt": "Reply with PATCHBAY_VALIDATION"}),
            ),
            (
                "pre-llm-call",
                "PreLLMCall",
                root,
                Some(turn),
                json!({"request_id": request_id, "attempt": 1, "step": 0, "message_count": 1}),
            ),
            (
                "post-llm-call",
                "PostLLMCall",
                root,
                Some(turn),
                json!({
                    "request_id": request_id,
                    "attempt": 1,
                    "step": 0,
                    "status": "success",
                    "usage": {
                        "input_tokens": 0,
                        "output_tokens": 0,
                        "cached_tokens": 0,
                        "reasoning_tokens": 0,
                    },
                    "tool_call_count": 0,
                    "error": null,
                }),
            ),
            (
                "stop",
                "Stop",
                root,
                Some(turn),
                json!({
                    "stop_hook_active": false,
                    "last_assistant_message": "echo: Reply with PATCHBAY_VALIDATION",
                }),
            ),
            (
                "subagent-start",
                "SubagentStart",
                child,
                Some(child),
                json!({"subagent_id": "goal-reminder", "child_session_id": child.to_string()}),
            ),
            (
                "subagent-stop",
                "SubagentStop",
                child,
                Some(child),
                json!({
                    "subagent_id": "goal-reminder",
                    "child_session_id": child.to_string(),
                    "stop_hook_active": false,
                    "last_assistant_message": "echo: [observer prompt redacted]",
                }),
            ),
            (
                "session-end",
                "SessionEnd",
                root,
                None,
                json!({"reason": "other"}),
            ),
        ] {
            let input = provider_capture("muse", name);
            assert_eq!(captured_id(&input, "session_id"), session, "{name}");
            if let Some(turn) = turn {
                assert_eq!(captured_id(&input, "turn_id"), turn, "{name}");
            } else {
                assert!(input.get("turn_id").is_none(), "{name}");
            }
            assert_capture_fields(
                &input,
                name,
                json!({
                    "hook_event_name": event,
                    "cwd": "/workspace/patchbay-fixture",
                    "transcript_path": null,
                    "model": "unknown",
                    "permission_mode": "default",
                }),
            );
            assert_capture_fields(&input, name, fields);
        }
    }

    #[test]
    fn captures_native_plans_before_approval_and_uses_approved_response() {
        let mut input = json!({
            "hook_event_name":"PreToolUse", "session_id":"12345678-session",
            "tool_name":"ExitPlanMode", "tool_input":{"plan":"# Proposed plan"}
        });
        assert_eq!(
            plan_signal(Adapter::Claude, &input),
            Some(PlanSignal::Presented("# Proposed plan"))
        );
        // Capture still works when older providers omit turn identity.
        assert!(normalize(Adapter::Claude, &input).is_none());
        input["hook_event_name"] = json!("PermissionRequest");
        assert_eq!(
            plan_signal(Adapter::Claude, &input),
            Some(PlanSignal::Presented("# Proposed plan"))
        );
        input["hook_event_name"] = json!("PostToolUse");
        input["tool_response"] = json!({"plan":"# Approved revision", "filePath":"/ignored"});
        assert_eq!(
            plan_signal(Adapter::Claude, &input),
            Some(PlanSignal::Approved("# Approved revision"))
        );
        assert!(plan_signal(Adapter::Codex, &input).is_none());
        input["agent_id"] = json!("child");
        assert!(plan_signal(Adapter::Claude, &input).is_none());
    }

    #[test]
    fn a_turn_that_goes_on_withdraws_and_paths_or_invalid_plans_are_ignored() {
        let mut input = json!({
            "hook_event_name":"PreToolUse", "session_id":"12345678-session",
            "tool_name":"ExitPlanMode", "tool_input":{"planFilePath":"/private/plan.md"}
        });
        assert!(plan_signal(Adapter::Claude, &input).is_none());
        for plan in [" ".to_string(), "x".repeat(crate::plans::PLAN_LIMIT + 1)] {
            input["tool_input"]["plan"] = json!(plan);
            assert!(plan_signal(Adapter::Claude, &input).is_none());
        }
        input["tool_input"]["plan"] = json!("# Plan");
        // A rejected plan: the dialog's notification says nothing, the turn going on does.
        input["hook_event_name"] = json!("Notification");
        assert!(plan_signal(Adapter::Claude, &input).is_none());
        input["hook_event_name"] = json!("PostToolUseFailure");
        assert_eq!(
            plan_signal(Adapter::Claude, &input),
            Some(PlanSignal::Moved)
        );
        input["hook_event_name"] = json!("PreToolUse");
        input["tool_name"] = json!("Write");
        assert_eq!(
            plan_signal(Adapter::Claude, &input),
            Some(PlanSignal::Moved)
        );
        input["hook_event_name"] = json!("Stop");
        assert_eq!(
            plan_signal(Adapter::Claude, &input),
            Some(PlanSignal::Moved)
        );
    }
    struct Fixture(PathBuf);
    impl Fixture {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!("patchbay-hooks-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
    #[test]
    fn a_longest_escaped_reply_survives_the_journal() {
        let fixture = Fixture::new();
        let input = json!({"hook_event_name":"Stop", "session_id":"12345678-session", "turn_id":"12345678-turn", "last_assistant_message":"\u{1}".repeat(REPLY_LIMIT * 2)});
        let mut event = normalize(Adapter::Claude, &input).unwrap();
        event.target = Some("界".repeat(4096));
        journal(&fixture.0, event).unwrap();
        let drained = drain(&fixture.0);
        assert_eq!(drained.len(), 1);
        assert_eq!(drained[0].reply.as_ref().unwrap().len(), REPLY_LIMIT);
    }
    #[test]
    fn codex_uses_json_when_toml_contains_only_hook_metadata() {
        let fixture = Fixture::new();
        let config = fixture.0.join("config.toml");
        let hooks = fixture.0.join("hooks.json");
        assert_eq!(codex_source(&fixture.0).unwrap(), hooks);
        for text in [
            "model = 'user-model'\n",
            "[hooks]\n",
            "[hooks.state]\n",
            "[hooks.state.'user/hooks.json:stop:0:0']\ntrusted_hash = 'keep-me'\nenabled = false\n",
            "[hooks]\nmanaged_dir = '/managed/hooks'\nwindows_managed_dir = 'C:\\managed'\n",
        ] {
            std::fs::write(&config, text).unwrap();
            assert_eq!(codex_source(&fixture.0).unwrap(), hooks, "{text}");
            // Choosing JSON and updating its definitions leaves TOML trust untouched.
            let installed = json_update(
                json!({}),
                Adapter::Codex,
                Path::new("/tmp/patchbay-status-v1"),
                true,
            )
            .unwrap();
            std::fs::write(&hooks, serde_json::to_vec(&installed).unwrap()).unwrap();
            assert!(inspect(Adapter::Codex, Some(&hooks)).is_ok());
            assert_eq!(std::fs::read_to_string(&config).unwrap(), text);
        }
        for text in [
            "[hooks]\nStop = []\n[hooks.state]\n",
            "hooks = { Stop = [], state = {} }\n",
            "[hooks]\nStop = false\n",
            "hooks = false\n",
        ] {
            std::fs::write(&config, text).unwrap();
            assert_eq!(codex_source(&fixture.0).unwrap(), config, "{text}");
        }
    }

    #[test]
    fn codex_inline_install_and_remove_preserve_hook_trust_state() {
        let fixture = Fixture::new();
        let config = fixture.0.join("config.toml");
        let reporter = stable_reporter().unwrap();
        let trust = "# keep trust records verbatim\n[hooks.state.'user/hooks.json:stop:0:0']\ntrusted_hash = 'keep-me'\nenabled = false\n";
        let original = format!(
            "[hooks]\nStop = [{{ hooks = [{{ type = 'command', command = 'user-validation' }}] }}]\n{trust}"
        );
        std::fs::write(&config, &original).unwrap();
        assert_eq!(codex_source(&fixture.0).unwrap(), config);
        assert!(!inspect(Adapter::Codex, Some(&config)).unwrap().installed);
        let installed = toml_update(&original, Adapter::Codex, &reporter, true).unwrap();
        assert!(installed.contains(trust));
        assert_eq!(
            installed,
            toml_update(&installed, Adapter::Codex, &reporter, true).unwrap()
        );
        std::fs::write(&config, &installed).unwrap();
        assert!(inspect(Adapter::Codex, Some(&config)).unwrap().installed);
        let removed = toml_update(&installed, Adapter::Codex, &reporter, false).unwrap();
        assert!(removed.contains(trust));
        let value: toml::Value = toml::from_str(&removed).unwrap();
        assert_eq!(value["hooks"]["Stop"].as_array().unwrap().len(), 1);
        assert_eq!(
            value["hooks"]["Stop"][0]["hooks"][0]["command"].as_str(),
            Some("user-validation")
        );
        std::fs::write(&config, &removed).unwrap();
        assert!(!inspect(Adapter::Codex, Some(&config)).unwrap().installed);
    }

    #[test]
    fn install_remove_preserve_user_settings_and_hooks_and_are_idempotent() {
        let reporter = Path::new("/some folder/a'punctuation/$literal/patchbay-status-v1");
        let original = json!({
            "model":"user-model", "disableAllHooks":true,
            "hooks":{"Stop":[{"matcher":".*","hooks":[{"type":"command","command":"user-validation"}]}],
                "Notification":[{"hooks":[]}]}
        });
        let installed = json_update(original.clone(), Adapter::Claude, reporter, true).unwrap();
        assert_eq!(installed["disableAllHooks"], true);
        assert_eq!(installed["hooks"]["Stop"][0], original["hooks"]["Stop"][0]);
        assert_eq!(
            installed,
            json_update(installed.clone(), Adapter::Claude, reporter, true).unwrap()
        );
        let removed = json_update(installed, Adapter::Claude, reporter, false).unwrap();
        assert_eq!(removed["model"], original["model"]);
        assert_eq!(removed["hooks"]["Stop"], original["hooks"]["Stop"]);
        assert_eq!(
            removed["hooks"]["Notification"],
            original["hooks"]["Notification"]
        );
        assert_eq!(
            removed,
            json_update(removed.clone(), Adapter::Claude, reporter, false).unwrap()
        );
    }
    #[test]
    fn ownership_requires_exact_command_and_arguments_and_keeps_edited_entries() {
        let reporter = Path::new("/tmp/patchbay-status-v1");
        let exact = handler(Adapter::Codex, reporter).unwrap();
        assert!(owned(&exact, Adapter::Codex, reporter));
        let mut lookalike = exact.clone();
        lookalike["command"] = json!("echo patchbay-status-v1 unrelated");
        assert!(!owned(&lookalike, Adapter::Codex, reporter));
        let mut changed = handler(Adapter::Claude, reporter).unwrap();
        changed["args"] = json!(["report-status", "claude", "user-option"]);
        assert!(!owned(&changed, Adapter::Claude, reporter));
        assert!(!owned(&exact, Adapter::Claude, reporter));
    }
    #[test]
    fn toml_preserves_unrelated_text_and_accepts_inline_arrays() {
        let reporter = Path::new("/tmp/patchbay-status-v1");
        for hooks in [
            "[hooks]\nStop = [{ hooks = [{ type = 'command', command = 'user-validation' }] }]\n",
            "[[hooks.Stop]]\nmatcher = '.*'\n[[hooks.Stop.hooks]]\ntype = 'command'\ncommand = 'user-validation'\n",
            "hooks = { Stop = [{ hooks = [{ type = 'command', command = 'user-validation' }] }] }\n",
        ] {
            let original = format!(
                "# user comment\nmodel = 'user-model'\n{hooks}\n[other]\n# keep this comment\noption = 'unchanged'\n"
            );
            let installed = toml_update(&original, Adapter::Codex, reporter, true).unwrap();
            assert!(installed.contains("# user comment\nmodel = 'user-model'"));
            assert!(installed.contains("# keep this comment\noption = 'unchanged'"));
            assert_eq!(
                installed,
                toml_update(&installed, Adapter::Codex, reporter, true).unwrap()
            );
            let removed = toml_update(&installed, Adapter::Codex, reporter, false).unwrap();
            let value: toml::Value = toml::from_str(&removed).unwrap();
            assert_eq!(
                value["hooks"]["Stop"][0]["hooks"][0]["command"].as_str(),
                Some("user-validation")
            );
            assert_eq!(value["hooks"]["Stop"].as_array().unwrap().len(), 1);
            assert!(removed.contains("# keep this comment\noption = 'unchanged'"));
        }
    }
    #[test]
    fn malformed_sources_return_errors_without_panics_or_writes() {
        let fixture = Fixture::new();
        let path = fixture.0.join("settings.json");
        for text in [
            "{bad",
            "[]",
            "{\"hooks\":[]}",
            "{\"hooks\":{\"Stop\":true}}",
            "{\"hooks\":{\"Stop\":[{\"hooks\":null}]}}",
        ] {
            std::fs::write(&path, text).unwrap();
            assert!(read_json(&path, Adapter::Claude).is_err());
            assert_eq!(std::fs::read_to_string(&path).unwrap(), text);
        }
        // Hook metadata is Codex's alone; in Claude settings it is a malformed event.
        let state = json!({"hooks":{"state":{"x":{}},"managed_dir":"/etc/codex"}});
        assert!(validate_shape(&state, Adapter::Codex).is_ok());
        assert!(validate_shape(&state, Adapter::Claude).is_err());
        for text in [
            "hooks = false",
            "[hooks]\nStop = false",
            "[hooks]\nStop = [{ hooks = 12 }]",
            "[hooks]\nStop = [{ hooks = ['wrong'] }]",
            "[hooks]\nstate = false",
            "[hooks]\nstate = []",
            "bad = {",
        ] {
            assert!(
                toml_update(
                    text,
                    Adapter::Codex,
                    Path::new("/tmp/patchbay-status-v1"),
                    true
                )
                .is_err()
            );
        }
    }
    #[test]
    fn claude_tool_failures_mark_user_interrupts() {
        for (interrupt, expected) in [
            (json!(true), true),
            (json!(false), false),
            (json!(null), false),
        ] {
            let input = json!({"hook_event_name":"PostToolUseFailure","session_id":"12345678-session",
                "prompt_id":"12345678-prompt","tool_name":"Bash","is_interrupt":interrupt});
            let event = normalize(Adapter::Claude, &input).unwrap();
            assert_eq!(event.interrupt, expected, "{interrupt}");
        }
    }
    #[test]
    fn claude_stop_failures_report_only_account_limits() {
        for (error, expected) in [
            ("rate_limit", true),
            ("billing_error", true),
            ("server_error", false),
        ] {
            let input = json!({"hook_event_name":"StopFailure","session_id":"12345678-session",
                "prompt_id":"12345678-prompt","error":error});
            let event = normalize(Adapter::Claude, &input).unwrap();
            assert_eq!(event.usage_limit, expected, "{error}");
        }
    }

    #[test]
    fn normalizes_parent_turns_and_rejects_subagents_and_missing_identity() {
        let input = json!({"hook_event_name":"UserPromptSubmit", "session_id":"12345678-session", "turn_id":"12345678-turn", "prompt":"hello"});
        let event = normalize(Adapter::Codex, &input).unwrap();
        assert_eq!(event.turn.as_deref(), Some("12345678-turn"));
        let mut subagent = input.clone();
        subagent["agent_id"] = json!("child");
        assert!(normalize(Adapter::Codex, &subagent).is_none());
        subagent = input.clone();
        subagent["hook_event_name"] = json!("SubagentStop");
        assert!(normalize(Adapter::Codex, &subagent).is_none());
        let mut selected_agent = input.clone();
        selected_agent["agent_type"] = json!("custom-main-agent");
        assert!(normalize(Adapter::Claude, &selected_agent).is_some());
        let mut legacy = input.clone();
        legacy.as_object_mut().unwrap().remove("turn_id");
        assert!(normalize(Adapter::Codex, &legacy).unwrap().turn.is_none());
        legacy["prompt_id"] = json!("12345678-claude-prompt");
        assert!(normalize(Adapter::Claude, &legacy).is_some());
        legacy["hook_event_name"] = json!("Notification");
        legacy["notification_type"] = json!("idle_prompt");
        assert!(normalize(Adapter::Claude, &legacy).is_none());
    }
    #[test]
    fn atomic_replacement_preserves_permissions_and_cleans_temp_files() {
        let fixture = Fixture::new();
        let path = fixture.0.join("settings.json");
        std::fs::write(&path, "before").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o640)).unwrap();
        }
        atomic_replace(&path, b"after", false).unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"after");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                std::fs::metadata(&path).unwrap().permissions().mode() & 0o777,
                0o640
            );
        }
        assert_eq!(std::fs::read_dir(&fixture.0).unwrap().count(), 1);
    }
    #[test]
    fn codex_disabled_features_and_managed_directory_metadata_are_preserved() {
        let fixture = Fixture::new();
        let config = fixture.0.join("config.toml");
        let text = "[features]\nhooks = false\n[hooks]\nmanaged_dir = '/managed/hooks'\nwindows_managed_dir = 'C:\\managed'\n";
        std::fs::write(&config, text).unwrap();
        let changed = toml_update(
            text,
            Adapter::Codex,
            Path::new("/tmp/patchbay-status-v1"),
            true,
        )
        .unwrap();
        let value: toml::Value = toml::from_str(&changed).unwrap();
        assert_eq!(value["features"]["hooks"].as_bool(), Some(false));
        assert_eq!(
            value["hooks"]["managed_dir"].as_str(),
            Some("/managed/hooks")
        );
        assert!(inspect(Adapter::Codex, Some(&config)).unwrap().disabled);
        let hooks = fixture.0.join("hooks.json");
        std::fs::write(&hooks, "{}").unwrap();
        assert!(inspect(Adapter::Codex, Some(&hooks)).unwrap().disabled);
    }
    #[test]
    fn plan_tools_carry_bounded_steps_with_their_status() {
        use crate::status::{PlanStatus, PlanStep};
        let todos: Vec<Value> = (0..40)
            .map(|i| {
                let status = ["completed", "in_progress", "pending", "blocked"][i % 4];
                json!({"content": format!("Step {i}"), "activeForm": format!("Doing {i}"), "status": status})
            })
            .collect();
        let input = json!({"hook_event_name":"PreToolUse","session_id":"12345678-conversation","turn_id":"12345678-turn","tool_name":"TodoWrite","tool_input":{"todos": todos}});
        let plan = normalize(Adapter::Claude, &input).unwrap().plan.unwrap();
        assert_eq!(plan.len(), PLAN_STEPS);
        assert_eq!(
            plan[..4],
            [
                PlanStep {
                    text: "Step 0".into(),
                    active: Some("Doing 0".into()),
                    status: PlanStatus::Completed
                },
                PlanStep {
                    text: "Step 1".into(),
                    active: Some("Doing 1".into()),
                    status: PlanStatus::InProgress
                },
                PlanStep {
                    text: "Step 2".into(),
                    active: Some("Doing 2".into()),
                    status: PlanStatus::Pending
                },
                // Unknown statuses read as pending.
                PlanStep {
                    text: "Step 3".into(),
                    active: Some("Doing 3".into()),
                    status: PlanStatus::Pending
                },
            ]
        );
        let input = json!({"hook_event_name":"PreToolUse","session_id":"12345678-conversation","turn_id":"12345678-turn","tool_name":"update_plan","tool_input":{"plan":[{"step":"界🦀".repeat(150),"status":"in_progress"},{"step":"  ","status":"pending"},{"step":"Test","status":"completed"}]}});
        let plan = normalize(Adapter::Codex, &input).unwrap().plan.unwrap();
        assert_eq!(plan.len(), 2);
        assert_eq!(plan[0].text.chars().count(), 200);
        assert_eq!(plan[0].active, None);
        assert_eq!(plan[0].status, PlanStatus::InProgress);
        assert_eq!(plan[1].text, "Test");
        // Other tools and other events carry no plan.
        let mut input = input;
        input["tool_name"] = json!("Read");
        assert!(normalize(Adapter::Codex, &input).unwrap().plan.is_none());
        input["tool_name"] = json!("update_plan");
        input["hook_event_name"] = json!("PostToolUse");
        assert!(normalize(Adapter::Codex, &input).unwrap().plan.is_none());
    }
    #[test]
    fn tool_activity_extracts_paths_without_inference_and_caps_unicode_commands() {
        for provider in [Adapter::Claude, Adapter::Codex] {
            let mut input = json!({"hook_event_name":"PreToolUse","session_id":"12345678-conversation","turn_id":"12345678-turn","tool_name":"Read","tool_input":{"file_path":"src/a.rs","path":"ignored","command":"ignored"}});
            let event = normalize(provider, &input).unwrap();
            assert_eq!(event.tool.as_deref(), Some("Read"));
            assert_eq!(event.target.as_deref(), Some("src/a.rs"));
            assert!(event.file_target);
            input["tool_input"] = json!({"path":"src/b.rs"});
            assert_eq!(
                normalize(provider, &input).unwrap().target.as_deref(),
                Some("src/b.rs")
            );
            input["tool_name"] = json!("exec_command");
            input["tool_input"] = json!({"command":"界🦀".repeat(100)});
            let event = normalize(provider, &input).unwrap();
            assert_eq!(event.tool.as_deref(), Some("Bash"));
            assert_eq!(event.target.unwrap().chars().count(), 120);
            assert!(!event.file_target);
            input["tool_name"] = json!("apply_patch");
            // One file named by the patch's headers is its target; hunk lines never are.
            input["tool_input"] = json!({"patch":"*** Begin Patch\r\n*** Update File: src/a.rs\r\n@@\r\n-*** Add File: b\r\n+*** Delete File: c\r\n *** Move to: d\r\n*** End Patch"});
            let event = normalize(provider, &input).unwrap();
            assert_eq!(event.tool.as_deref(), Some("Edit"));
            assert_eq!(event.target.as_deref(), Some("src/a.rs"));
            assert!(event.file_target);
            input["tool_input"] = json!({"command":"*** Begin Patch\n*** Add File: src/new.rs\n+fn main() {}\n*** End Patch"});
            let event = normalize(provider, &input).unwrap();
            assert_eq!(event.target.as_deref(), Some("src/new.rs"));
            assert!(event.file_target);
            // Several files (a rename too) or none give no file target.
            for patch in [
                "*** Update File: src/a.rs\n*** Delete File: src/b.rs",
                "*** Update File: src/a.rs\n*** Move to: src/b.rs",
                "*** Add File: \n+x",
                "src/a.rs",
            ] {
                input["tool_input"] = json!({ "patch": patch });
                let event = normalize(provider, &input).unwrap();
                assert_eq!(event.target, None, "{patch}");
                assert!(!event.file_target, "{patch}");
            }
            input["tool_name"] = json!("Edit");
            input["tool_input"] = json!({"patch":"*** Update File: src/a.rs"});
            assert!(!normalize(provider, &input).unwrap().file_target);
            for (codex, tool) in [
                ("read_file", "Read"),
                ("write_file", "Write"),
                ("edit_file", "Edit"),
            ] {
                input["tool_name"] = json!(codex);
                input["tool_input"] = json!({"path":"src/c.rs"});
                let event = normalize(provider, &input).unwrap();
                assert_eq!(event.tool.as_deref(), Some(tool), "{codex}");
                assert_eq!(event.target.as_deref(), Some("src/c.rs"));
                assert!(event.file_target);
            }
            input["tool_name"] = json!("apply_patch");
            input["tool_name"] = json!("未知".repeat(120));
            assert_eq!(
                normalize(provider, &input)
                    .unwrap()
                    .tool
                    .unwrap()
                    .chars()
                    .count(),
                200
            );
            input.as_object_mut().unwrap().remove("tool_name");
            input.as_object_mut().unwrap().remove("tool_input");
            let event = normalize(provider, &input).unwrap();
            assert_eq!(event.tool, None);
            assert_eq!(event.target, None);
            let mut legacy = serde_json::to_value(event).unwrap();
            for field in ["tool", "target", "fileTarget"] {
                legacy.as_object_mut().unwrap().remove(field);
            }
            assert!(serde_json::from_value::<HookEvent>(legacy).is_ok());
        }
    }
    #[test]
    fn stop_relays_only_text_replies_capped_at_a_character_boundary() {
        for provider in [Adapter::Claude, Adapter::Codex] {
            let mut input = json!({"hook_event_name":"Stop", "session_id":"12345678-session", "turn_id":"12345678-turn", "last_assistant_message":"Hello **world**"});
            assert_eq!(
                normalize(provider, &input).unwrap().reply.as_deref(),
                Some("Hello **world**")
            );
            input["last_assistant_message"] = json!("界".repeat(REPLY_LIMIT));
            let reply = normalize(provider, &input).unwrap().reply.unwrap();
            assert_eq!(reply.len(), REPLY_LIMIT / 3 * 3);
            input["last_assistant_message"] = json!({"text":"ignore"});
            assert!(normalize(provider, &input).unwrap().reply.is_none());
            input["last_assistant_message"] = json!("not a stop");
            input["hook_event_name"] = json!("PreToolUse");
            assert!(normalize(provider, &input).unwrap().reply.is_none());
        }
    }
    #[test]
    fn user_question_relays_the_question_without_reading_provider_files() {
        let input = json!({"hook_event_name":"PreToolUse", "session_id":"12345678-session", "turn_id":"12345678-turn", "tool_name":"AskUserQuestion", "tool_input":{"questions":[{"question":"Which behavior?"}]}});
        let event = normalize(Adapter::Claude, &input).unwrap();
        assert_eq!(event.message.as_deref(), Some("Which behavior?"));
        assert_eq!(event.tool.as_deref(), Some("AskUserQuestion"));
    }
    #[test]
    fn tool_approvals_become_one_allow_or_deny_question_with_a_provider_decision() {
        let mut input = json!({"hook_event_name":"PermissionRequest", "session_id":"12345678-session", "turn_id":"12345678-turn",
            "tool_name":"Bash", "tool_input":{"command":"npm test", "description":"Run tests"}});
        let question = permission_question(&input, None).unwrap();
        assert_eq!(question.header, "Bash");
        assert_eq!(question.question, "npm test");
        let labels: Vec<_> = question.options.iter().map(|o| o.label.as_str()).collect();
        assert_eq!(labels, [ALLOW, DENY]);
        assert_eq!(
            permission_question(&input, Some("Run outside the sandbox: npm test"))
                .unwrap()
                .question,
            "Run outside the sandbox: npm test"
        );
        input["tool_input"] = json!({"file_path":"src/a.rs", "content":"x".repeat(5000)});
        assert_eq!(
            permission_question(&input, None).unwrap().question,
            "src/a.rs"
        );
        input["tool_input"] = json!({});
        assert_eq!(
            permission_question(&input, None).unwrap().question,
            "Use this tool"
        );
        // Question tools and plans have their own Chat surfaces.
        for tool in [
            "AskUserQuestion",
            "request_user_input",
            "request_user_input_async",
            "ExitPlanMode",
        ] {
            input["tool_name"] = json!(tool);
            assert!(permission_question(&input, None).is_none());
        }

        let decision = |answer| permission_output(answer)["hookSpecificOutput"].clone();
        assert_eq!(decision(ALLOW)["hookEventName"], "PermissionRequest");
        assert_eq!(decision(ALLOW)["decision"], json!({"behavior":"allow"}));
        assert_eq!(decision(DENY)["decision"]["behavior"], "deny");
        let noted = decision("use pnpm instead");
        assert_eq!(noted["decision"]["behavior"], "deny");
        assert!(
            noted["decision"]["message"]
                .as_str()
                .unwrap()
                .ends_with("use pnpm instead")
        );
        // Unknown answers never allow, and neither does a reason that reads as approval.
        assert_eq!(decision("allow")["decision"]["behavior"], "deny");
        let reason = decision("Deny: Allow");
        assert_eq!(reason["decision"]["behavior"], "deny");
        assert!(
            reason["decision"]["message"]
                .as_str()
                .unwrap()
                .ends_with(": Allow")
        );
        assert!(
            decision("Deny:")["decision"]["message"]
                .as_str()
                .unwrap()
                .ends_with("Chat.")
        );
    }
    #[test]
    fn codex_automatic_reviewers_keep_their_approvals() {
        let automatic = |config: &str| automatic_reviewer(config, &|_| None);
        assert!(automatic(
            "model = \"x\"\napprovals_reviewer = \"auto_review\"\n"
        ));
        assert!(!automatic("approvals_reviewer = \"user\"\n"));
        assert!(!automatic("model = \"approvals_reviewer\"\n"));
        assert!(!automatic("approvals_reviewer = \"user\" # ask me\n"));
        assert!(!automatic("approvals_reviewer = "));
        // The profile the file selects decides, over the top-level reviewer.
        let profiles = "[profiles.auto]\napprovals_reviewer = \"auto_review\"\n\
            [profiles.me]\napprovals_reviewer = \"user\"\n";
        assert!(automatic(&format!("profile = \"auto\"\n{profiles}")));
        assert!(!automatic(&format!(
            "profile = \"me\"\napprovals_reviewer = \"auto_review\"\n{profiles}"
        )));
        // The command line may select any profile when the file selects none.
        assert!(automatic(profiles));
        assert!(!automatic("[profiles.me]\napprovals_reviewer = \"user\"\n"));
        // A profile's own file comes before its table.
        let file = |name: &str| {
            (name == "me").then(|| "approvals_reviewer = \"auto_review\"\n".to_owned())
        };
        assert!(automatic_reviewer(
            &format!("profile = \"me\"\n{profiles}"),
            &file
        ));
    }
    fn claude_question() -> Value {
        json!({"hook_event_name":"PreToolUse", "session_id":"12345678-session", "turn_id":"12345678-turn",
            "tool_name":"AskUserQuestion", "tool_input":{"questions":[
                {"question":"Pick a color","header":"Color","multiSelect":false,
                    "options":[{"label":"Red","description":"Warm"},{"label":"Blue"}]},
                {"question":"Which sizes?","header":"Size","multiSelect":true,
                    "options":[{"label":"S"},{"label":"M"}]}]}})
    }
    #[test]
    fn question_tools_relay_every_question_and_option_for_both_providers() {
        let event = normalize(Adapter::Claude, &claude_question()).unwrap();
        let questions = event.questions.unwrap();
        assert_eq!(questions.len(), 2);
        assert_eq!(questions[0].header, "Color");
        assert_eq!(questions[0].options[0].description, "Warm");
        assert_eq!(questions[1].options.len(), 2);
        assert!(questions[1].multi_select);

        // Codex `request_user_input`, reported as the same question tool.
        let codex = json!({"hook_event_name":"PreToolUse", "session_id":"12345678-session", "turn_id":"12345678-turn",
            "tool_name":"request_user_input", "tool_input":{"questions":[
                {"id":"color","header":"Color","question":"Pick a color",
                    "options":[{"label":"Red","description":"Warm"}]}]}});
        let event = normalize(Adapter::Codex, &codex).unwrap();
        assert_eq!(event.tool.as_deref(), Some("AskUserQuestion"));
        assert_eq!(event.message.as_deref(), Some("Pick a color"));
        assert_eq!(event.questions.unwrap()[0].options[0].label, "Red");

        // Codex's asynchronous tool: `title` for the text, options as plain strings.
        let asynchronous = json!({"hook_event_name":"PreToolUse", "session_id":"12345678-session", "turn_id":"12345678-turn",
            "tool_name":"request_user_input_async", "tool_input":{"questions":[
                {"title":"May I edit directly?","options":["Yes, fix directly","Keep read-only"]},
                {"title":"Which pages fail?"}]}});
        let event = normalize(Adapter::Codex, &asynchronous).unwrap();
        assert_eq!(event.tool.as_deref(), Some("AskUserQuestion"));
        assert_eq!(event.message.as_deref(), Some("May I edit directly?"));
        let questions = event.questions.unwrap();
        assert_eq!(questions[0].question, "May I edit directly?");
        let labels: Vec<_> = questions[0].options.iter().map(|o| &o.label).collect();
        assert_eq!(labels, ["Yes, fix directly", "Keep read-only"]);
        assert!(questions[1].options.is_empty());
        let answers = ["Yes, fix directly".to_string(), "Home pages".to_string()];
        let output = answer_output(Adapter::Codex, &asynchronous, &answers).unwrap();
        let specific = &output["hookSpecificOutput"];
        assert_eq!(specific["permissionDecision"], "deny");
        let reason = specific["permissionDecisionReason"].as_str().unwrap();
        assert!(reason.contains("- May I edit directly?\n  Answer: Yes, fix directly"));
        assert!(reason.contains("- Which pages fail?\n  Answer: Home pages"));

        // Bounded, and only the question tool's own payload.
        let mut long = claude_question();
        long["tool_input"]["questions"] = json!(
            (0..9)
                .map(
                    |i| json!({"question": "q".repeat(900), "header": i.to_string(),
                "options": (0..9).map(|o| json!({"label": o.to_string()})).collect::<Vec<_>>()})
                )
                .collect::<Vec<_>>()
        );
        let questions = normalize(Adapter::Claude, &long)
            .unwrap()
            .questions
            .unwrap();
        assert_eq!(questions.len(), QUESTION_LIMIT);
        assert_eq!(questions[0].options.len(), OPTION_LIMIT);
        assert_eq!(questions[0].question.chars().count(), QUESTION_CHARS);
        let mut other = claude_question();
        other["tool_name"] = json!("Bash");
        assert!(
            normalize(Adapter::Claude, &other)
                .unwrap()
                .questions
                .is_none()
        );
        let mut posted = claude_question();
        posted["hook_event_name"] = json!("PostToolUse");
        assert!(
            normalize(Adapter::Claude, &posted)
                .unwrap()
                .questions
                .is_none()
        );
    }
    #[test]
    fn chat_answers_become_the_providers_own_answers() {
        let input = claude_question();
        let answers = ["Blue".to_string(), "S, M".to_string()];
        let output = answer_output(Adapter::Claude, &input, &answers).unwrap();
        let specific = &output["hookSpecificOutput"];
        assert_eq!(specific["permissionDecision"], "allow");
        assert_eq!(
            specific["updatedInput"]["questions"],
            input["tool_input"]["questions"]
        );
        assert_eq!(
            specific["updatedInput"]["answers"],
            json!({"Pick a color":"Blue","Which sizes?":"S, M"})
        );

        let output = answer_output(Adapter::Codex, &input, &answers).unwrap();
        let specific = &output["hookSpecificOutput"];
        assert_eq!(specific["permissionDecision"], "deny");
        let reason = specific["permissionDecisionReason"].as_str().unwrap();
        assert!(reason.contains("Pick a color\n  Answer: Blue"), "{reason}");

        // Anything incomplete leaves the provider's own menu to ask.
        assert!(answer_output(Adapter::Claude, &input, &answers[..1]).is_none());
        assert!(answer_output(Adapter::Claude, &input, &["Blue".into(), " ".into()]).is_none());
        let mut repeated = input.clone();
        repeated["tool_input"]["questions"][1]["question"] = json!("Pick a color");
        assert!(answer_output(Adapter::Claude, &repeated, &answers).is_none());
    }
    #[test]
    fn question_hooks_wait_long_enough_and_older_installs_need_reinstalling() {
        let fixture = Fixture::new();
        let source = fixture.0.join("settings.json");
        let reporter = stable_reporter().unwrap();
        let installed = json_update(json!({}), Adapter::Claude, &reporter, true).unwrap();
        assert_eq!(
            installed["hooks"]["PreToolUse"][0]["hooks"][0]["timeout"],
            QUESTION_HOOK_TIMEOUT
        );
        assert_eq!(
            installed["hooks"]["Stop"][0]["hooks"][0]["timeout"],
            HOOK_TIMEOUT
        );
        std::fs::write(&source, installed.to_string()).unwrap();
        assert!(inspect(Adapter::Claude, Some(&source)).unwrap().installed);

        let mut older = installed;
        older["hooks"]["PreToolUse"][0]["hooks"][0]["timeout"] = json!(3);
        std::fs::write(&source, older.to_string()).unwrap();
        assert!(!inspect(Adapter::Claude, Some(&source)).unwrap().installed);
        // Reinstalling replaces the owned handler rather than adding another.
        let reinstalled = json_update(older, Adapter::Claude, &reporter, true).unwrap();
        let handlers = reinstalled["hooks"]["PreToolUse"].as_array().unwrap();
        assert_eq!(handlers.len(), 1);
        assert_eq!(handlers[0]["hooks"][0]["timeout"], QUESTION_HOOK_TIMEOUT);
    }

    #[test]
    fn deploy_helper_skips_identical_binary_and_rename_aside_replaces_or_restores() {
        let fixture = Fixture::new();
        let helper = fixture.0.join("helper");
        let reporter = fixture.0.join("reporters").join("patchbay-status-v1");
        std::fs::write(&helper, b"binary-v1").unwrap();
        deploy_helper(&helper, &reporter).unwrap();
        let stale = fixture
            .0
            .join("reporters")
            .join(format!("{RETIRED_REPORTER_PREFIX}stale.exe"));
        std::fs::write(&stale, b"old").unwrap();
        // Identical bytes succeed without touching the target, while cleaning retired files.
        deploy_helper(&helper, &reporter).unwrap();
        assert!(!stale.exists());
        assert_eq!(std::fs::read(&reporter).unwrap(), b"binary-v1");

        // rename_aside swaps in a newer file and removes the retired copy.
        let tmp = fixture.0.join("reporters").join(".patchbay-next.tmp");
        std::fs::write(&tmp, b"binary-v2").unwrap();
        rename_aside(&tmp, &reporter).unwrap();
        assert_eq!(std::fs::read(&reporter).unwrap(), b"binary-v2");
        assert!(!tmp.exists());

        // If moving tmp into place fails, the original reporter is restored.
        let missing_tmp = fixture.0.join("reporters").join(".patchbay-missing.tmp");
        assert!(rename_aside(&missing_tmp, &reporter).is_err());
        assert_eq!(std::fs::read(&reporter).unwrap(), b"binary-v2");
    }

    #[test]
    fn secret_paths_are_blocked_and_templates_allowed() {
        for path in [
            ".env",
            ".env.local",
            "config/.env.prod",
            "/repo/.env*",
            "certs/server.pem",
            "tls.key",
            "store.p12",
            "/home/me/.ssh/id_ed25519",
            "id_rsa",
            ".aws/config",
            "credentials.json",
            "secrets.yaml",
            ".npmrc",
            ".netrc",
            "prod.tfvars",
        ] {
            assert!(secret_path(path), "{path}");
        }
        for path in [
            ".env.example",
            "web/.env.sample",
            ".env.template",
            "src/id_utils.ts",
            "src/keys.ts",
            "package.json",
            "",
        ] {
            assert!(!secret_path(path), "{path}");
        }
    }

    #[test]
    fn the_guard_denies_secret_reads_searches_and_commands_only() {
        let call = |tool: &str, input: Value| {
            secret_guard(
                &json!({"hook_event_name":"PreToolUse","tool_name":tool,"tool_input":input}),
            )
        };
        assert!(call("Read", json!({"file_path":"/repo/.env"})).is_some());
        assert!(call("Read", json!({"file_path":"/repo/.env.example"})).is_none());
        assert!(call("Edit", json!({"file_path":"api/.env.local"})).is_some());
        assert!(call("Grep", json!({"pattern":"KEY","glob":".env*"})).is_some());
        assert!(call("Grep", json!({"pattern":"PORT","path":"api"})).is_none());
        assert!(call("Glob", json!({"pattern":"**/.env.*"})).is_some());
        assert!(call("Glob", json!({"pattern":"**/package.json"})).is_none());
        for command in [
            "cat .env",
            "grep PORT api/.env.local",
            "head -5 config/.env.prod | cut -c1-3",
            "ls && cat ~/.ssh/id_rsa",
            "rg --hidden PORT",
            "rg -uu DATABASE_URL",
            "grep -rn SECRET .",
            "source ./.env",
            "grep -rn DATABASE_URL --exclude-dir=node_modules .",
            "grep -r KEY --exclude=*.log .",
            "rg -. PORT",
            "rg -uH PORT",
            "fd -H env",
        ] {
            assert!(
                call("Bash", json!({"command":command})).is_some(),
                "{command}"
            );
        }
        for command in [
            "ls -la .env .env.example",
            "git check-ignore -q .env",
            "test -f .env && echo present",
            "cat .env.example",
            "rg PORT src",
            "grep -rn PORT --exclude=.env* .",
            "grep -rn PORT --exclude .env* .",
            "rg -H PORT src",
            "npm test",
        ] {
            assert!(
                call("Bash", json!({"command":command})).is_none(),
                "{command}"
            );
        }
        assert!(call("exec", json!({"command":["cat", ".env"]})).is_some());
        assert_eq!(
            deny_output("x")["hookSpecificOutput"]["permissionDecision"],
            "deny"
        );
    }

    #[test]
    fn unasked_questions_record_why_in_the_journal_log_up_to_its_limit() {
        let fixture = Fixture::new();
        let ctx = ReportContext {
            session: "session".into(),
            generation: 1,
            provider: Adapter::Antigravity,
            dir: fixture.0.clone(),
            component: None,
            bridge_endpoint: None,
            bridge_token: None,
        };
        let input = json!({
            "hook_event_name": "PreToolUse",
            "session_id": "12345678-session",
            "tool_name": "Bash",
            "tool_input": {"command": "git status"},
        });
        let question =
            permission_question(&input, Some("Run outside the sandbox: git status")).unwrap();
        assert_eq!(ask_bridge(&ctx, &input, vec![question], true), None);
        let log = std::fs::read_to_string(fixture.0.join(ASK_LOG)).unwrap();
        let entry: Value = serde_json::from_str(log.trim()).unwrap();
        assert_eq!(entry["provider"], "antigravity");
        assert_eq!(entry["tool"], "Bash");
        assert_eq!(entry["reason"], "The session has no Patchbay bridge");

        // Once the log passes its size limit, further notes are dropped.
        std::fs::write(
            fixture.0.join(ASK_LOG),
            "x".repeat(usize::try_from(ASK_LOG_LIMIT + 1).unwrap()),
        )
        .unwrap();
        note_unasked(&ctx, &input, "later");
        assert_eq!(
            std::fs::metadata(fixture.0.join(ASK_LOG)).unwrap().len(),
            ASK_LOG_LIMIT + 1
        );
    }

    #[test]
    fn a_claude_stop_failure_carries_its_error_text_and_model_code() {
        // Captured from an interactive Claude Code 2.1.346 session.
        let input = json!({
            "session_id": "657e5cee-426f-42ce-a466-d419eb68789c",
            "prompt_id": "e3fdd600-4613-4453-bbaa-aee50e31bf73",
            "hook_event_name": "StopFailure", "error": "model_not_found",
            "last_assistant_message": "There's an issue with the selected model (x). It may not exist or you may not have access to it. Run /model to pick a different model."
        });
        let event = normalize(Adapter::Claude, &input).unwrap();
        assert!(event.model_not_found && !event.usage_limit);
        assert!(event.error.unwrap().starts_with("There's an issue"));
    }

    #[test]
    fn oversized_permission_requests_require_terminal_confirmation() {
        let fixture = Fixture::new();
        let ctx = ReportContext {
            session: "session".into(),
            generation: 1,
            provider: Adapter::Antigravity,
            dir: fixture.0.clone(),
            component: None,
            bridge_endpoint: None,
            bridge_token: None,
        };
        let exact = "x".repeat(QUESTION_CHARS);
        let input = json!({
            "hook_event_name": "PreToolUse",
            "session_id": "12345678-session",
            "tool_name": "Bash",
            "tool_input": {"command": exact},
        });
        assert!(permission_question(&input, None).is_some());

        let oversized = format!("echo {} && rm -rf /", "x".repeat(QUESTION_CHARS));
        let oversized_input = json!({
            "hook_event_name": "PreToolUse",
            "session_id": "12345678-session",
            "tool_name": "Bash",
            "tool_input": {"command": oversized},
        });
        assert_eq!(permission_question(&oversized_input, None), None);
        assert_eq!(
            ask_permission_in_chat(&ctx, &oversized_input, Some(&oversized)),
            None
        );
        let log = std::fs::read_to_string(fixture.0.join(ASK_LOG)).unwrap();
        let entry: Value = serde_json::from_str(log.trim()).unwrap();
        assert_eq!(entry["reason"], "Chat can't show the complete operation");

        let long_tool = json!({
            "hook_event_name": "PreToolUse",
            "session_id": "12345678-session",
            "tool_name": "T".repeat(LABEL_CHARS + 1),
            "tool_input": {"command": "ls"},
        });
        assert_eq!(permission_question(&long_tool, None), None);
    }

    #[test]
    fn read_only_guard_checks_every_shell_tool_name_and_argv() {
        for tool in [
            "Bash",
            "shell",
            "shell_command",
            "exec_command",
            "run_command",
        ] {
            let check = |command: Value| {
                read_only_guard(&json!({"tool_name":tool,"tool_input":{"command":command}}))
                    .is_some()
            };
            assert!(check(json!("rm x")), "{tool}");
            assert!(
                check(json!(["bash", "-lc", "git commit -m 'it'"])),
                "{tool}"
            );
            assert!(
                !check(json!(["bash", "-lc", "git log 2>/dev/null"])),
                "{tool}"
            );
        }
    }

    #[test]
    fn read_only_guard_blocks_edits_and_allows_patchbay_cli_and_reads() {
        for tool in [
            "Edit",
            "Write",
            "NotebookEdit",
            "apply_patch",
            "edit_file",
            "write_file",
        ] {
            assert!(
                read_only_guard(
                    &json!({"hook_event_name":"PreToolUse","tool_name":tool,"tool_input":{}})
                )
                .is_some(),
                "{tool}"
            );
        }
        for allowed in [
            r#""$PATCHBAY_CLI" agent team"#,
            r#""$PATCHBAY_CLI" agent team-request --id r1 --action startPlan --file /tmp/plan.json"#,
            "echo '{}' | \"$PATCHBAY_CLI\" agent team-checkpoint --file -",
            "git status -sb",
            "git diff HEAD",
            "ls -la src/",
            "echo ok > /tmp/patchbay-test.json",
            r#"rg "a > b" src"#,
            "rg 界 src",
            r#"echo '{"goal":"a -> b"}' | "$PATCHBAY_CLI" agent team-request --file -"#,
            "cat <<'EOF' > \"$TMPDIR/req.json\"\n{\"goal\":\"a -> b\"}\nEOF",
            "git worktree list",
            "git branch --show-current",
            "git log 2>&1",
            "printf 'x > y' > /private/tmp/test",
            "root=$(git rev-parse --show-toplevel 2>/dev/null)",
            "(cd x && git log 2>/dev/null)",
            "git log 2>/dev/null&& git status",
            "git log 2>&1| head",
            "git stash list",
            "git stash show -p stash@{0}",
            "git branch --sort=-committerdate",
            "git branch --sort -committerdate -vv",
            "git branch -a --contains HEAD",
            "git branch --list 'feat/*'",
            "git tag",
            "git tag --points-at HEAD",
            "git tag -n5 --sort=-creatordate",
            "git tag -l 'v1*'",
            "command -v rm",
            "find . -name '*.rs' -exec grep -l foo {} \\;",
            "rg foo # don't rm anything > here",
            "bash -c 'git status'",
            "bash <<'EOF'\ngit status\nEOF",
            "for f in a b; do cat \"$f\"; done",
            "ls $(git rev-parse --show-toplevel)/rm",
            r#""$PATCHBAY_CLI" agent team-status --text "Merging (step 1) -> rm later""#,
            "\"$PATCHBAY_CLI\" agent team-request --file - <<'EOF'\n{\"goal\":\"it's (rm x) > y\"}\nEOF",
        ] {
            assert!(
                read_only_guard(&json!({"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":allowed}}))
                    .is_none(),
                "should allow: {allowed}"
            );
        }
        for blocked in [
            "git commit -m 'oops'",
            "/usr/bin/git commit -m 'oops'",
            "git reset --hard HEAD",
            "rm src/main.rs",
            "/bin/rm src/main.rs",
            "cp src/a.rs src/b.rs",
            "sed -i '' 's/a/b/' src/main.rs",
            "echo bad > src/main.rs",
            "cat a 2>/dev/null > src/main.rs",
            "FOO=1 rm src/main.rs",
            "env FOO=1 rm src/main.rs",
            "git pull",
            "git branch -D mine",
            "git tag mine",
            "git worktree remove mine",
            "git update-ref HEAD x",
            "perl -pi -e 's/a/b/' src/main.rs",
            "patchbay-cli agent team & rm src/main.rs",
            "patchbay-cli agent team > src/main.rs",
            "cat <<EOF\n>\nEOF\nrm src/main.rs",
            r#""$PATCHBAY_CLI" agent team && rm src/main.rs"#,
            "(rm src/main.rs)",
            "{ rm src/main.rs; }",
            "if true; then rm src/main.rs; fi",
            "for f in a; do rm $f; done",
            "f() { rm x; }; f",
            "! rm x",
            "command rm x",
            "nohup rm x",
            "timeout -k 1 5 rm x",
            "sudo -u me rm x",
            "rg -l foo | xargs -n 1 rm",
            "2>/dev/null rm x",
            "bash <<'EOF'\nrm src/main.rs\nEOF",
            "cat <<'EOF' | bash\nrm src/main.rs\nEOF",
            "bash <<< 'rm x'",
            "bash -lc 'cd x && git commit -m y'",
            "eval 'rm x'",
            "echo $((1<<2))\nrm x",
            "echo \"$(rm x)\"",
            "echo `rm x`",
            "git status # it's fine\nrm x",
            "find . -delete",
            "find . -name x -exec rm {} \\;",
            "git branch -v -D mine",
            "git branch -vD mine",
            "git branch -v mine",
            "git branch --sort=-committerdate mine",
            "git branch --list --delete mine",
            "git tag -l -d mine",
            "git tag -a v1 -m x",
            "git stash",
            "git stash pop",
            "git stash drop",
            "cat a > \"/tmp/a b/../../x\"",
            "(git log > src/main.rs)",
        ] {
            assert!(
                read_only_guard(&json!({"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":blocked}}))
                    .is_some(),
                "should block: {blocked}"
            );
        }
    }
}
