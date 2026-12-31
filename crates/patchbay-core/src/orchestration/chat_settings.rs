//! Canonical per-action settings schema for Chat lead workflow requests.
//!
//! One list per [`WorkflowAction`] defines every accepted key and value type so unknown keys
//! and wrong types are refused when a request is made, instead of being silently ignored.
use super::chat::WorkflowAction;
use anyhow::{Result, bail, ensure};
use serde_json::Value;

#[derive(Debug, Clone, Copy)]
pub(crate) struct SettingSpec {
    pub key: &'static str,
    pub kind: SettingKind,
}

#[derive(Debug, Clone, Copy)]
pub(crate) enum SettingKind {
    String,
    NonEmptyString,
    Bool,
    U64,
    U64Range {
        min: u64,
        max: u64,
    },
    StringArray,
    /// Review finding numbers, counted from 1.
    FindingNumbers,
    /// An object whose values are all strings.
    StringMap,
    NonEmptyStringArray,
    ReviewersArray,
    Enum(&'static [&'static str]),
    Object(&'static [SettingSpec]),
    BoolOrObject(&'static [SettingSpec]),
}

impl SettingKind {
    fn describe(self) -> String {
        match self {
            Self::String => "string".into(),
            Self::NonEmptyString => "non-empty string".into(),
            Self::Bool => "boolean".into(),
            Self::U64 => "non-negative integer".into(),
            Self::U64Range { min, max } => format!("integer {min}..={max}"),
            Self::StringArray => "string[]".into(),
            Self::FindingNumbers => "positive integer[]".into(),
            Self::StringMap => "object {finding number: string}".into(),
            Self::NonEmptyStringArray => "non-empty string[]".into(),
            Self::ReviewersArray => "non-empty (string | {agent, model?})[]".into(),
            Self::Enum(values) => values.join("|"),
            Self::Object(fields) => format!("object {{{}}}", spec_keys(fields)),
            Self::BoolOrObject(fields) => format!("boolean | object {{{}}}", spec_keys(fields)),
        }
    }
}

fn spec_keys(specs: &[SettingSpec]) -> String {
    specs
        .iter()
        .map(|spec| format!("{}: {}", spec.key, spec.kind.describe()))
        .collect::<Vec<_>>()
        .join(", ")
}

fn valid_keys_text(action_name: &str, specs: &[SettingSpec]) -> String {
    if specs.is_empty() {
        format!("{action_name} accepts no settings")
    } else {
        format!("valid settings for {action_name}: {}", spec_keys(specs))
    }
}

const REDIRECT_STAGES: &[&str] = &[
    "scan",
    "plan",
    "implement",
    "validate",
    "review",
    "fix",
    "mergeGate",
];
const EFFORTS: &[&str] = &["light", "standard", "thorough"];
const SEVERITIES: &[&str] = &["critical", "high", "medium", "low"];
const MERGE_MODES: &[&str] = &["ask"];
const MERGE_CLEANUPS: &[&str] = &["ask", "keep", "delete"];
const RESULT_KINDS: &[&str] = &["code", "report"];

const NEW_WORKTREE_FIELDS: &[SettingSpec] = &[
    SettingSpec {
        key: "branch",
        kind: SettingKind::NonEmptyString,
    },
    SettingSpec {
        key: "base",
        kind: SettingKind::NonEmptyString,
    },
];

const AUTO_AGENTS_FIELDS: &[SettingSpec] = &[
    SettingSpec {
        key: "plan",
        kind: SettingKind::NonEmptyString,
    },
    SettingSpec {
        key: "implement",
        kind: SettingKind::NonEmptyString,
    },
    SettingSpec {
        key: "review",
        kind: SettingKind::NonEmptyString,
    },
    SettingSpec {
        key: "fix",
        kind: SettingKind::NonEmptyString,
    },
    SettingSpec {
        key: "merge",
        kind: SettingKind::NonEmptyString,
    },
    SettingSpec {
        key: "scan",
        kind: SettingKind::NonEmptyString,
    },
    SettingSpec {
        key: "worker",
        kind: SettingKind::NonEmptyString,
    },
];

const AUTO_OVERRIDES_FIELDS: &[SettingSpec] = &[
    SettingSpec {
        key: "maxRounds",
        kind: SettingKind::U64Range { min: 0, max: 100 },
    },
    SettingSpec {
        key: "severityFloor",
        kind: SettingKind::Enum(SEVERITIES),
    },
    SettingSpec {
        key: "validate",
        kind: SettingKind::Bool,
    },
];

const AUTO_MERGE_FIELDS: &[SettingSpec] = &[
    SettingSpec {
        key: "mode",
        kind: SettingKind::Enum(MERGE_MODES),
    },
    SettingSpec {
        key: "destinationBranch",
        kind: SettingKind::NonEmptyString,
    },
    SettingSpec {
        key: "cleanup",
        kind: SettingKind::Enum(MERGE_CLEANUPS),
    },
];

const REVIEWER_OBJECT_FIELDS: &[SettingSpec] = &[
    SettingSpec {
        key: "agent",
        kind: SettingKind::NonEmptyString,
    },
    SettingSpec {
        key: "model",
        kind: SettingKind::NonEmptyString,
    },
];

const START_AGENT_SCHEMA: &[SettingSpec] = &[
    SettingSpec {
        key: "preset",
        kind: SettingKind::NonEmptyString,
    },
    SettingSpec {
        key: "instructions",
        kind: SettingKind::NonEmptyString,
    },
    SettingSpec {
        key: "components",
        kind: SettingKind::StringArray,
    },
    SettingSpec {
        key: "paths",
        kind: SettingKind::StringArray,
    },
    SettingSpec {
        key: "resultKind",
        kind: SettingKind::Enum(RESULT_KINDS),
    },
];

const START_TASK_SCHEMA: &[SettingSpec] = &[
    SettingSpec {
        key: "worktree",
        kind: SettingKind::NonEmptyString,
    },
    SettingSpec {
        key: "instructions",
        kind: SettingKind::NonEmptyString,
    },
    SettingSpec {
        key: "preset",
        kind: SettingKind::NonEmptyString,
    },
    SettingSpec {
        key: "components",
        kind: SettingKind::StringArray,
    },
    SettingSpec {
        key: "chatId",
        kind: SettingKind::NonEmptyString,
    },
    SettingSpec {
        key: "chatTitle",
        kind: SettingKind::NonEmptyString,
    },
];

const START_PLAN_SCHEMA: &[SettingSpec] = &[
    SettingSpec {
        key: "worktree",
        kind: SettingKind::NonEmptyString,
    },
    SettingSpec {
        key: "goal",
        kind: SettingKind::String,
    },
    SettingSpec {
        key: "story",
        kind: SettingKind::NonEmptyString,
    },
    SettingSpec {
        key: "components",
        kind: SettingKind::StringArray,
    },
    SettingSpec {
        key: "agent",
        kind: SettingKind::NonEmptyString,
    },
    SettingSpec {
        key: "model",
        kind: SettingKind::NonEmptyString,
    },
];

const STAGE_AGENT_WORKTREE_SCHEMA: &[SettingSpec] = &[
    SettingSpec {
        key: "worktree",
        kind: SettingKind::NonEmptyString,
    },
    SettingSpec {
        key: "agent",
        kind: SettingKind::NonEmptyString,
    },
    SettingSpec {
        key: "model",
        kind: SettingKind::NonEmptyString,
    },
];

const START_FIX_SCHEMA: &[SettingSpec] = &[
    SettingSpec {
        key: "worktree",
        kind: SettingKind::NonEmptyString,
    },
    SettingSpec {
        key: "agent",
        kind: SettingKind::NonEmptyString,
    },
    SettingSpec {
        key: "model",
        kind: SettingKind::NonEmptyString,
    },
    SettingSpec {
        key: "findings",
        kind: SettingKind::FindingNumbers,
    },
    SettingSpec {
        key: "skip",
        kind: SettingKind::FindingNumbers,
    },
    SettingSpec {
        key: "notes",
        kind: SettingKind::StringMap,
    },
];

const START_REVIEW_SCHEMA: &[SettingSpec] = &[
    SettingSpec {
        key: "worktree",
        kind: SettingKind::NonEmptyString,
    },
    SettingSpec {
        key: "base",
        kind: SettingKind::NonEmptyString,
    },
    SettingSpec {
        key: "focus",
        kind: SettingKind::String,
    },
    SettingSpec {
        key: "reviewers",
        kind: SettingKind::ReviewersArray,
    },
];

const START_MERGE_SCHEMA: &[SettingSpec] = &[
    SettingSpec {
        key: "worktree",
        kind: SettingKind::NonEmptyString,
    },
    SettingSpec {
        key: "destination",
        kind: SettingKind::NonEmptyString,
    },
    SettingSpec {
        key: "mergeAnyway",
        kind: SettingKind::Bool,
    },
    SettingSpec {
        key: "commitSource",
        kind: SettingKind::StringArray,
    },
    SettingSpec {
        key: "instruction",
        kind: SettingKind::NonEmptyString,
    },
    SettingSpec {
        key: "agent",
        kind: SettingKind::NonEmptyString,
    },
    SettingSpec {
        key: "model",
        kind: SettingKind::NonEmptyString,
    },
];

const START_AUTO_SCHEMA: &[SettingSpec] = &[
    SettingSpec {
        key: "instruction",
        kind: SettingKind::NonEmptyString,
    },
    SettingSpec {
        key: "worktree",
        kind: SettingKind::NonEmptyString,
    },
    SettingSpec {
        key: "story",
        kind: SettingKind::NonEmptyString,
    },
    SettingSpec {
        key: "stories",
        kind: SettingKind::NonEmptyStringArray,
    },
    SettingSpec {
        key: "newWorktree",
        kind: SettingKind::BoolOrObject(NEW_WORKTREE_FIELDS),
    },
    SettingSpec {
        key: "goal",
        kind: SettingKind::String,
    },
    SettingSpec {
        key: "stage",
        kind: SettingKind::Enum(REDIRECT_STAGES),
    },
    SettingSpec {
        key: "effort",
        kind: SettingKind::Enum(EFFORTS),
    },
    SettingSpec {
        key: "autonomous",
        kind: SettingKind::Bool,
    },
    SettingSpec {
        key: "background",
        kind: SettingKind::Bool,
    },
    SettingSpec {
        key: "resumeOnUsageReset",
        kind: SettingKind::Bool,
    },
    SettingSpec {
        key: "device",
        kind: SettingKind::NonEmptyString,
    },
    SettingSpec {
        key: "agents",
        kind: SettingKind::Object(AUTO_AGENTS_FIELDS),
    },
    SettingSpec {
        key: "reviewers",
        kind: SettingKind::NonEmptyStringArray,
    },
    SettingSpec {
        key: "scanners",
        kind: SettingKind::StringArray,
    },
    SettingSpec {
        key: "workers",
        kind: SettingKind::StringArray,
    },
    SettingSpec {
        key: "overrides",
        kind: SettingKind::Object(AUTO_OVERRIDES_FIELDS),
    },
    SettingSpec {
        key: "merge",
        kind: SettingKind::Object(AUTO_MERGE_FIELDS),
    },
];

const AUTO_CONTROL_SCHEMA: &[SettingSpec] = &[
    SettingSpec {
        key: "worktree",
        kind: SettingKind::NonEmptyString,
    },
    SettingSpec {
        key: "request",
        kind: SettingKind::NonEmptyString,
    },
    SettingSpec {
        key: "runId",
        kind: SettingKind::NonEmptyString,
    },
];

const RESUME_AUTO_SCHEMA: &[SettingSpec] = &[
    SettingSpec {
        key: "worktree",
        kind: SettingKind::NonEmptyString,
    },
    SettingSpec {
        key: "request",
        kind: SettingKind::NonEmptyString,
    },
    SettingSpec {
        key: "runId",
        kind: SettingKind::NonEmptyString,
    },
    SettingSpec {
        key: "device",
        kind: SettingKind::NonEmptyString,
    },
];

const SET_AUTO_STAGE_SCHEMA: &[SettingSpec] = &[
    SettingSpec {
        key: "worktree",
        kind: SettingKind::NonEmptyString,
    },
    SettingSpec {
        key: "request",
        kind: SettingKind::NonEmptyString,
    },
    SettingSpec {
        key: "runId",
        kind: SettingKind::NonEmptyString,
    },
    SettingSpec {
        key: "stage",
        kind: SettingKind::Enum(REDIRECT_STAGES),
    },
    SettingSpec {
        key: "reason",
        kind: SettingKind::String,
    },
    SettingSpec {
        key: "autonomous",
        kind: SettingKind::Bool,
    },
    SettingSpec {
        key: "instruction",
        kind: SettingKind::NonEmptyString,
    },
];

const SKIP_AUTO_STAGE_SCHEMA: &[SettingSpec] = &[
    SettingSpec {
        key: "worktree",
        kind: SettingKind::NonEmptyString,
    },
    SettingSpec {
        key: "request",
        kind: SettingKind::NonEmptyString,
    },
    SettingSpec {
        key: "runId",
        kind: SettingKind::NonEmptyString,
    },
    SettingSpec {
        key: "instruction",
        kind: SettingKind::NonEmptyString,
    },
];

const SCHEDULE_AUTO_RESUME_SCHEMA: &[SettingSpec] = &[
    SettingSpec {
        key: "worktree",
        kind: SettingKind::NonEmptyString,
    },
    SettingSpec {
        key: "request",
        kind: SettingKind::NonEmptyString,
    },
    SettingSpec {
        key: "runId",
        kind: SettingKind::NonEmptyString,
    },
    SettingSpec {
        key: "atMs",
        kind: SettingKind::U64,
    },
];

const SET_AUTO_USAGE_RESUME_SCHEMA: &[SettingSpec] = &[
    SettingSpec {
        key: "worktree",
        kind: SettingKind::NonEmptyString,
    },
    SettingSpec {
        key: "request",
        kind: SettingKind::NonEmptyString,
    },
    SettingSpec {
        key: "runId",
        kind: SettingKind::NonEmptyString,
    },
    SettingSpec {
        key: "enabled",
        kind: SettingKind::Bool,
    },
];

const CREATE_WORKTREE_SCHEMA: &[SettingSpec] = &[
    SettingSpec {
        key: "title",
        kind: SettingKind::NonEmptyString,
    },
    SettingSpec {
        key: "branch",
        kind: SettingKind::NonEmptyString,
    },
    SettingSpec {
        key: "base",
        kind: SettingKind::NonEmptyString,
    },
    SettingSpec {
        key: "components",
        kind: SettingKind::StringArray,
    },
];

const CLOSE_AGENT_SCHEMA: &[SettingSpec] = &[
    SettingSpec {
        key: "session",
        kind: SettingKind::NonEmptyString,
    },
    SettingSpec {
        key: "reason",
        kind: SettingKind::NonEmptyString,
    },
    SettingSpec {
        key: "instruction",
        kind: SettingKind::NonEmptyString,
    },
];

const SET_WORKTREE_CLEANUP_SCHEMA: &[SettingSpec] = &[
    SettingSpec {
        key: "enabled",
        kind: SettingKind::Bool,
    },
    SettingSpec {
        key: "instruction",
        kind: SettingKind::NonEmptyString,
    },
];

/// Returns the single canonical settings list for `action`.
#[must_use]
pub(crate) fn action_schema(action: WorkflowAction) -> &'static [SettingSpec] {
    match action {
        WorkflowAction::StartAgent => START_AGENT_SCHEMA,
        WorkflowAction::StartTask => START_TASK_SCHEMA,
        WorkflowAction::StartPlan => START_PLAN_SCHEMA,
        WorkflowAction::StartBuild => STAGE_AGENT_WORKTREE_SCHEMA,
        WorkflowAction::StartFix => START_FIX_SCHEMA,
        WorkflowAction::StartReview | WorkflowAction::StartCouncilReview => START_REVIEW_SCHEMA,
        WorkflowAction::StartMerge => START_MERGE_SCHEMA,
        WorkflowAction::StartAuto => START_AUTO_SCHEMA,
        WorkflowAction::PauseAuto
        | WorkflowAction::StopAuto
        | WorkflowAction::RetryAuto
        | WorkflowAction::CancelAutoResume => AUTO_CONTROL_SCHEMA,
        WorkflowAction::ResumeAuto => RESUME_AUTO_SCHEMA,
        WorkflowAction::SetAutoStage => SET_AUTO_STAGE_SCHEMA,
        WorkflowAction::SkipAutoStage => SKIP_AUTO_STAGE_SCHEMA,
        WorkflowAction::ScheduleAutoResume => SCHEDULE_AUTO_RESUME_SCHEMA,
        WorkflowAction::SetAutoUsageResume => SET_AUTO_USAGE_RESUME_SCHEMA,
        WorkflowAction::CreateWorktree => CREATE_WORKTREE_SCHEMA,
        WorkflowAction::CloseAgent => CLOSE_AGENT_SCHEMA,
        WorkflowAction::SetWorktreeCleanup => SET_WORKTREE_CLEANUP_SCHEMA,
        WorkflowAction::Unknown => &[],
    }
}

fn validate_object(
    action_name: &str,
    path: &str,
    value: &Value,
    specs: &[SettingSpec],
    special_key_error: &dyn Fn(&str) -> Option<String>,
) -> Result<()> {
    let Some(map) = value.as_object() else {
        let label = if path.is_empty() {
            format!("{action_name} settings")
        } else {
            path.to_owned()
        };
        bail!(
            "{label} must be an object ({})",
            valid_keys_text(action_name, specs)
        );
    };
    for (key, item) in map {
        let full_path = if path.is_empty() {
            key.clone()
        } else {
            format!("{path}.{key}")
        };
        if let Some(message) = special_key_error(&full_path) {
            bail!("{message}");
        }
        let Some(spec) = specs.iter().find(|spec| spec.key == key) else {
            bail!(
                "Unknown setting `{full_path}` for {action_name}; {}",
                if path.is_empty() {
                    valid_keys_text(action_name, specs)
                } else {
                    format!("valid keys in {path}: {}", spec_keys(specs))
                }
            );
        };
        validate_value(action_name, &full_path, item, spec.kind, special_key_error)?;
    }
    Ok(())
}

fn validate_value(
    action_name: &str,
    path: &str,
    value: &Value,
    kind: SettingKind,
    special_key_error: &dyn Fn(&str) -> Option<String>,
) -> Result<()> {
    match kind {
        SettingKind::String => {
            ensure!(
                value.is_string(),
                "Setting `{path}` for {action_name} must be a string"
            );
        }
        SettingKind::NonEmptyString => {
            ensure!(
                value.as_str().is_some_and(|s| !s.trim().is_empty()),
                "Setting `{path}` for {action_name} must be a non-empty string"
            );
        }
        SettingKind::Bool => {
            ensure!(
                value.is_boolean(),
                "Setting `{path}` for {action_name} must be a boolean"
            );
        }
        SettingKind::U64 => {
            ensure!(
                value.as_u64().is_some(),
                "Setting `{path}` for {action_name} must be a non-negative integer"
            );
        }
        SettingKind::U64Range { min, max } => {
            ensure!(
                value.as_u64().is_some_and(|n| (min..=max).contains(&n)),
                "Setting `{path}` for {action_name} must be an integer from {min} to {max}"
            );
        }
        SettingKind::StringArray => {
            ensure!(
                value
                    .as_array()
                    .is_some_and(|items| items.iter().all(Value::is_string)),
                "Setting `{path}` for {action_name} must be an array of strings"
            );
        }
        SettingKind::FindingNumbers => {
            ensure!(
                value.as_array().is_some_and(|items| items
                    .iter()
                    .all(|item| item.as_u64().is_some_and(|n| n > 0))),
                "Setting `{path}` for {action_name} must be an array of finding numbers"
            );
        }
        SettingKind::StringMap => {
            ensure!(
                value
                    .as_object()
                    .is_some_and(|map| map.values().all(Value::is_string)),
                "Setting `{path}` for {action_name} must map finding numbers to text"
            );
        }
        SettingKind::NonEmptyStringArray => {
            ensure!(
                value.as_array().is_some_and(|items| !items.is_empty()
                    && items
                        .iter()
                        .all(|item| item.as_str().is_some_and(|s| !s.trim().is_empty()))),
                "Setting `{path}` for {action_name} must be a non-empty array of non-empty strings"
            );
        }
        SettingKind::ReviewersArray => {
            let Some(items) = value.as_array() else {
                bail!(
                    "Setting `{path}` for {action_name} must be a non-empty array of agent preset ids or {{agent, model?}} objects"
                );
            };
            ensure!(
                !items.is_empty(),
                "Setting `{path}` for {action_name} must include at least one reviewer"
            );
            let mut presets = std::collections::HashSet::new();
            for (index, item) in items.iter().enumerate() {
                let entry_path = format!("{path}[{index}]");
                if let Some(id) = item.as_str() {
                    ensure!(
                        !id.trim().is_empty(),
                        "Setting `{entry_path}` for {action_name} must be a non-empty preset id"
                    );
                } else if item.is_object() {
                    validate_object(
                        action_name,
                        &entry_path,
                        item,
                        REVIEWER_OBJECT_FIELDS,
                        &|_| None,
                    )?;
                    ensure!(
                        item.get("agent")
                            .and_then(Value::as_str)
                            .is_some_and(|s| !s.trim().is_empty()),
                        "Setting `{entry_path}.agent` for {action_name} is required and must be a non-empty preset id"
                    );
                } else {
                    bail!(
                        "Setting `{entry_path}` for {action_name} must be a preset id string or {{agent, model?}} object"
                    );
                }
                let id = item
                    .as_str()
                    .or_else(|| item["agent"].as_str())
                    .unwrap_or_default()
                    .trim();
                ensure!(
                    presets.insert(id),
                    "Duplicate reviewer preset `{id}` in {action_name}"
                );
            }
        }
        SettingKind::Enum(allowed) => {
            ensure!(
                value.as_str().is_some_and(|s| allowed.contains(&s)),
                "Setting `{path}` for {action_name} must be one of: {}",
                allowed.join(", ")
            );
        }
        SettingKind::Object(fields) => {
            validate_object(action_name, path, value, fields, special_key_error)?;
        }
        SettingKind::BoolOrObject(fields) => {
            if !value.is_boolean() {
                if value.is_object() {
                    validate_object(action_name, path, value, fields, special_key_error)?;
                } else {
                    bail!(
                        "Setting `{path}` for {action_name} must be a boolean or object {{{}}}",
                        spec_keys(fields)
                    );
                }
            }
        }
    }
    Ok(())
}

/// Validates a new `Command::Request`'s settings against `action`'s canonical schema.
/// Callers must check idempotent duplicate request IDs first so saved requests still replay.
pub(crate) fn validate_settings(
    action: WorkflowAction,
    action_name: &str,
    settings: &Value,
) -> Result<()> {
    ensure!(action != WorkflowAction::Unknown, "Unknown workflow action");
    let schema = action_schema(action);
    let empty = Value::Object(serde_json::Map::new());
    let normalized = if settings.is_null() { &empty } else { settings };
    validate_object(action_name, "", normalized, schema, &|path| {
        if action == WorkflowAction::CloseAgent && path == "userAsked" {
            return Some(
                "closeAgent no longer accepts `userAsked`; to close a user-started agent, pass `instruction` quoting a user message from this conversation".into(),
            );
        }
        None
    })?;
    if action == WorkflowAction::StartAuto
        && let Some(ids) = normalized.get("stories")
    {
        ensure!(
            normalized.get("story").is_none(),
            "Use either story or stories"
        );
        let mut seen = std::collections::HashSet::new();
        ensure!(
            ids.as_array().is_some_and(|a| !a.is_empty()
                && a.iter().all(|v| v
                    .as_str()
                    .is_some_and(|id| !id.trim().is_empty() && seen.insert(id)))),
            "stories requires distinct nonempty story ids"
        );
    }
    // Enforce presence of consent citation `instruction` for actions that always require it.
    match action {
        WorkflowAction::SkipAutoStage => {
            ensure!(
                normalized
                    .get("instruction")
                    .and_then(Value::as_str)
                    .is_some_and(|s| !s.trim().is_empty()),
                "skipAutoStage requires `instruction` quoting a user message from this conversation"
            );
        }
        WorkflowAction::SetAutoStage => {
            ensure!(
                normalized.get("stage").is_some(),
                "setAutoStage requires `stage`"
            );
            if normalized.get("autonomous") != Some(&Value::Bool(true)) {
                ensure!(
                    normalized
                        .get("instruction")
                        .and_then(Value::as_str)
                        .is_some_and(|s| !s.trim().is_empty()),
                    "setAutoStage requires `instruction` quoting a user message from this conversation unless autonomous: true is allowed"
                );
            }
        }
        WorkflowAction::StartMerge | WorkflowAction::StartAuto
            if action == WorkflowAction::StartMerge
                || normalized["merge"]["cleanup"] == "delete" =>
        {
            ensure!(
                normalized.get("instruction").is_some(),
                "{action_name} requires `instruction` quoting a user message from this conversation"
            );
        }
        WorkflowAction::SetWorktreeCleanup => {
            ensure!(
                normalized.get("enabled").is_some_and(Value::is_boolean),
                "setWorktreeCleanup requires `enabled` (true or false) and `instruction`"
            );
            ensure!(
                normalized
                    .get("instruction")
                    .and_then(Value::as_str)
                    .is_some_and(|s| !s.trim().is_empty()),
                "setWorktreeCleanup requires `instruction` quoting a user message from this conversation"
            );
        }
        _ => {}
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn start_fix_accepts_a_finding_selection_and_rejects_bad_shapes() {
        let check = |settings| validate_settings(WorkflowAction::StartFix, "startFix", &settings);
        check(json!({"findings": [1, 2], "skip": [3], "notes": {"1": "keep the API"}})).unwrap();
        for bad in [
            json!({"findings": [0]}),
            json!({"skip": ["1"]}),
            json!({"notes": {"1": 2}}),
        ] {
            assert!(check(bad.clone()).is_err(), "{bad}");
        }
    }

    #[test]
    fn every_known_action_rejects_unknown_keys_and_names_valid_ones() {
        let actions = [
            (WorkflowAction::StartAgent, "startAgent"),
            (WorkflowAction::StartTask, "startTask"),
            (WorkflowAction::StartPlan, "startPlan"),
            (WorkflowAction::StartBuild, "startBuild"),
            (WorkflowAction::StartReview, "startReview"),
            (WorkflowAction::StartFix, "startFix"),
            (WorkflowAction::StartMerge, "startMerge"),
            (WorkflowAction::StartCouncilReview, "startCouncilReview"),
            (WorkflowAction::StartAuto, "startAuto"),
            (WorkflowAction::PauseAuto, "pauseAuto"),
            (WorkflowAction::ResumeAuto, "resumeAuto"),
            (WorkflowAction::SetAutoStage, "setAutoStage"),
            (WorkflowAction::SkipAutoStage, "skipAutoStage"),
            (WorkflowAction::RetryAuto, "retryAuto"),
            (WorkflowAction::ScheduleAutoResume, "scheduleAutoResume"),
            (WorkflowAction::CancelAutoResume, "cancelAutoResume"),
            (WorkflowAction::SetAutoUsageResume, "setAutoUsageResume"),
            (WorkflowAction::CreateWorktree, "createWorktree"),
            (WorkflowAction::StopAuto, "stopAuto"),
            (WorkflowAction::CloseAgent, "closeAgent"),
            (WorkflowAction::SetWorktreeCleanup, "setWorktreeCleanup"),
        ];
        for (action, name) in actions {
            let error = validate_settings(action, name, &json!({"bogusKey": true}))
                .unwrap_err()
                .to_string();
            assert!(
                error.contains("bogusKey") && error.contains(name),
                "{name}: {error}"
            );
            for spec in action_schema(action) {
                assert!(
                    error.contains(spec.key),
                    "{name} missing {}: {error}",
                    spec.key
                );
            }
        }
    }

    #[test]
    fn validates_nested_objects_reviewers_and_consent_fields() {
        assert!(
            validate_settings(
                WorkflowAction::StartPlan,
                "startPlan",
                &json!({"goal": "Plan", "agent": "claude", "model": "claude-opus-4-6"})
            )
            .is_ok()
        );
        assert!(
            validate_settings(
                WorkflowAction::StartReview,
                "startReview",
                &json!({"reviewers": ["codex", {"agent": "claude", "model": "claude-opus-4-6"}]})
            )
            .is_ok()
        );
        assert!(
            validate_settings(
                WorkflowAction::StartReview,
                "startReview",
                &json!({"reviewers": [{"model": "claude-opus-4-6"}]})
            )
            .is_err()
        );
        assert!(
            validate_settings(
                WorkflowAction::StartAuto,
                "startAuto",
                &json!({"overrides": {"maxRounds": 101}})
            )
            .is_err()
        );
        assert!(
            validate_settings(
                WorkflowAction::StartAuto,
                "startAuto",
                &json!({"merge": {"mode": "auto"}})
            )
            .is_err()
        );
        assert!(validate_settings(WorkflowAction::StartMerge, "startMerge", &json!({})).is_err());
        assert!(
            validate_settings(
                WorkflowAction::StartAuto,
                "startAuto",
                &json!({"merge":{"cleanup":"delete"}})
            )
            .is_err()
        );
        assert!(
            validate_settings(
                WorkflowAction::StartAuto,
                "startAuto",
                &json!({"merge":{"cleanup":"delete"},"instruction":"delete it"})
            )
            .is_ok()
        );
        assert!(
            validate_settings(
                WorkflowAction::StartMerge,
                "startMerge",
                &json!({"mergeAnyway": true})
            )
            .is_err()
        );
        assert!(
            validate_settings(
                WorkflowAction::StartMerge,
                "startMerge",
                &json!({"commitSource": [" M src/lib.rs"]})
            )
            .is_err()
        );
        assert!(
            validate_settings(
                WorkflowAction::StartMerge,
                "startMerge",
                &json!({"mergeAnyway": true, "instruction": "merge anyway"})
            )
            .is_ok()
        );
        let close_err = validate_settings(
            WorkflowAction::CloseAgent,
            "closeAgent",
            &json!({"session": "s", "reason": "stalled", "userAsked": true}),
        )
        .unwrap_err()
        .to_string();
        assert!(close_err.contains("instruction"), "{close_err}");
    }

    #[test]
    fn rejects_missing_destination_and_repeated_reviewer_lanes() {
        assert!(
            validate_settings(
                WorkflowAction::SetAutoStage,
                "setAutoStage",
                &json!({"runId":"r","instruction":"change"})
            )
            .unwrap_err()
            .to_string()
            .contains("stage")
        );
        assert!(
            validate_settings(
                WorkflowAction::StartReview,
                "startReview",
                &json!({"reviewers":["a",{"agent":"a","model":"other"}]})
            )
            .unwrap_err()
            .to_string()
            .contains("Duplicate")
        );
    }
}
