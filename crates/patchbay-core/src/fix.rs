//! Review → Fix: continue the reviewer's own conversation in a write-enabled Fix session.
//! Only the session service decides, since it alone knows the reviewer's exact run.
use crate::{
    adapters::{Adapter, HistoryUnavailable},
    build::{settled, working},
    pty::SessionSpec,
    session::{Metadata, Record},
};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};

/// The reviewer a fix takes over, as the desktop saw it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Handoff {
    /// The review session's id.
    pub reviewer: String,
    /// The reviewer's latest run, so a newer turn's process is never stopped by mistake.
    pub generation: Option<u64>,
    /// The user's Fix conversation setting; `false` starts fresh.
    pub continue_review: bool,
}

/// Providers whose resumed conversation was seen to take the Fix launch's permissions and
/// kickoff. Add one only after the live check in `docs/architecture/plan-handoff.md`.
const CONTINUES: &[Adapter] = &[Adapter::Claude];

/// Why a fix starts a new conversation. Decided before anything stops.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Reason {
    FreshSelected,
    MissingReviewer,
    HandedOff,
    NativeCodex,
    ProviderChanged,
    ProfileChanged,
    ScopeChanged,
    Unsupported,
    MissingConversation,
    MissingHistory,
    CustomCommand,
}
impl std::fmt::Display for Reason {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::FreshSelected => "Start fresh selected",
            Self::MissingReviewer => "no recorded reviewer",
            Self::HandedOff => "reviewer already continued into a fix",
            Self::NativeCodex => "Codex reviews keep their reasoning in a separate session",
            Self::ProviderChanged => "Fix uses another provider",
            Self::ProfileChanged => "Fix uses another profile",
            Self::ScopeChanged => "Fix runs in another folder",
            Self::Unsupported => "this provider can't continue a review yet",
            Self::MissingConversation => "no recorded review conversation",
            Self::MissingHistory => "review conversation history is missing",
            Self::CustomCommand => "this agent command can't resume",
        })
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Route {
    Fresh(Reason),
    Continue {
        conversation: String,
        command: String,
    },
}
impl Route {
    /// What the terminal and the workflow history say about the launch.
    pub(crate) fn outcome(&self) -> String {
        match self {
            Self::Fresh(reason) => format!("Started fresh · {reason}"),
            Self::Continue { .. } => "Continued reviewer".into(),
        }
    }
}

/// How `fix` starts. `conversation` is the reviewer's newest known one, and `native_codex`
/// whether it ran Codex's own review.
///
/// # Errors
/// Fails when the conversation may exist but can't be read; starting fresh would hide that.
pub(crate) fn route(
    handoff: &Handoff,
    reviewer: Option<&Record>,
    conversation: Option<String>,
    native_codex: bool,
    fix: &Metadata,
    spec: &SessionSpec,
) -> Result<Route> {
    let fresh = |reason| Ok(Route::Fresh(reason));
    if !handoff.continue_review {
        return fresh(Reason::FreshSelected);
    }
    let Some(record) = reviewer else {
        return fresh(Reason::MissingReviewer);
    };
    let review = &record.metadata;
    if record.handed_to.is_some() {
        return fresh(Reason::HandedOff);
    }
    let (Some(adapter), true) = (fix.adapter, review.adapter == fix.adapter) else {
        return fresh(Reason::ProviderChanged);
    };
    if native_codex {
        return fresh(Reason::NativeCodex);
    }
    if !CONTINUES.contains(&adapter) {
        return fresh(Reason::Unsupported);
    }
    if profile(&review.command)? != profile(&fix.command)? {
        return fresh(Reason::ProfileChanged);
    }
    // Providers look a conversation up by the folder it ran in.
    if record.spec.cwd.canonicalize()? != spec.cwd.canonicalize()? {
        return fresh(Reason::ScopeChanged);
    }
    let Some(conversation) = conversation else {
        return fresh(Reason::MissingConversation);
    };
    // Resume checks refuse a prompt option, so the kickoff goes back on afterwards.
    let Some((resume, kickoff)) = spec
        .resume_command
        .as_deref()
        .and_then(|resume| Some((resume, spec.command.strip_prefix(resume)?)))
    else {
        return fresh(Reason::CustomCommand);
    };
    match adapter.resume_with_env(resume, &conversation, &spec.cwd, &spec.env) {
        Ok(resumed) => {
            crate::adapters::require_executable(resume, &spec.cwd, &spec.env)?;
            // Its own review briefing would otherwise outrank the Fix one.
            let option =
                crate::adapters::fresh_prompt_option(adapter, resume, &spec.cwd, &spec.env)?;
            Ok(Route::Continue {
                conversation,
                command: format!("{resumed}{option}{kickoff}"),
            })
        }
        Err(e) if e.is::<HistoryUnavailable>() => fresh(Reason::MissingHistory),
        // Unreadable history is an access problem to report, never a reason to start over.
        Err(e) if e.chain().any(|c| c.is::<std::io::Error>()) => Err(e),
        Err(_) => fresh(Reason::CustomCommand),
    }
}

/// The account a command signs in with: its profile's own configuration folder.
fn profile(command: &str) -> Result<Option<String>> {
    Ok(crate::profiles::from_command(command)?.map(|p| p.config_dir))
}

/// The reviewer's run to stop before its conversation continues, `None` once it exited.
/// Called under the operation lock, right before the fix spawns.
///
/// # Errors
/// Fails if the reviewer, its worktree or its branch changed, or a reviewer still works there.
pub(crate) fn takeover(
    handoff: &Handoff,
    records: &[Record],
    fix: &Metadata,
    spec: &SessionSpec,
) -> Result<Option<u64>> {
    let reviewer = records
        .iter()
        .find(|r| {
            r.id == handoff.reviewer
                && r.metadata.project_id == fix.project_id
                && r.metadata.component_id == crate::model::REVIEW_SCOPE
        })
        .context("The reviewer is gone. Review again before fixing.")?;
    ensure!(
        reviewer.handed_to.is_none(),
        "This reviewer already continued into a fix."
    );
    ensure!(
        reviewer.metadata.branch.is_some() && reviewer.metadata.branch == fix.branch,
        "The reviewed branch changed. Review again before fixing."
    );
    crate::reviews::check_target(&crate::reviews::Session {
        cwd: spec.cwd.clone(),
        branch: fix.branch.clone(),
    })?;
    ensure!(
        reviewer.snapshot.as_ref().map(|s| s.generation) == handoff.generation,
        "The reviewer ran again. Check its findings before fixing."
    );
    let running = |r: &Record| r.snapshot.as_ref().is_some_and(|s| s.running);
    ensure!(
        !records.iter().any(|r| {
            r.id != reviewer.id
                && r.metadata.component_id == crate::model::REVIEW_SCOPE
                && r.spec.cwd == reviewer.spec.cwd
                && running(r)
                && working(r)
        }),
        "Wait for the current review to finish before fixing its findings."
    );
    let Some(snapshot) = reviewer.snapshot.as_ref().filter(|s| s.running) else {
        return Ok(None);
    };
    ensure!(
        settled(&snapshot.status, true, false),
        "Wait for the reviewer to finish and answer any questions or approvals before fixing."
    );
    Ok(Some(snapshot.generation))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn session(command: &str, adapter: &str, cwd: &std::path::Path) -> Record {
        serde_json::from_value(serde_json::json!({
            "id": "review",
            "metadata": {
                "projectId": "p", "projectName": "P", "projectRoot": cwd,
                "componentId": crate::model::REVIEW_SCOPE, "terminalId": "review", "name": "Review",
                "kind": "agent", "adapter": adapter, "command": command
            },
            "spec": {
                "id": "review", "command": format!("{command} 'Go'"), "cwd": cwd, "env": {},
                "ready_when": "", "service": false, "notice": null, "resume_command": command
            },
            "snapshot": null, "history": [], "interrupted": false, "requestIds": []
        }))
        .unwrap()
    }

    #[test]
    fn every_known_obstacle_starts_fresh_with_its_reason() {
        let cwd = std::env::temp_dir();
        let id = || Some("abcdef12-3456-7890-abcd-ef1234567890".to_string());
        let claude = session("claude", "claude", &cwd);
        let codex = session("codex", "codex", &cwd);
        let muse = session("muse", "muse", &cwd);
        let wrapped = session("sh -c claude", "claude", &cwd);
        let elsewhere = session("claude", "claude", &std::env::current_dir().unwrap());
        let mut handed = claude.clone();
        handed.handed_to = Some("fix".into());
        let check = |on: bool, reviewer: Option<&Record>, conversation, native, fix: &Record| {
            let handoff = Handoff {
                reviewer: "review".into(),
                generation: None,
                continue_review: on,
            };
            match route(
                &handoff,
                reviewer,
                conversation,
                native,
                &fix.metadata,
                &fix.spec,
            )
            .unwrap()
            {
                Route::Fresh(reason) => reason,
                Route::Continue { command, .. } => panic!("continued with {command}"),
            }
        };
        for (reason, expected) in [
            (
                check(false, Some(&claude), id(), false, &claude),
                Reason::FreshSelected,
            ),
            (
                check(true, None, id(), false, &claude),
                Reason::MissingReviewer,
            ),
            (
                check(true, Some(&handed), id(), false, &claude),
                Reason::HandedOff,
            ),
            (
                check(true, Some(&codex), id(), true, &codex),
                Reason::NativeCodex,
            ),
            (
                check(true, Some(&codex), id(), true, &claude),
                Reason::ProviderChanged,
            ),
            (
                check(true, Some(&muse), id(), false, &muse),
                Reason::Unsupported,
            ),
            (
                check(true, Some(&elsewhere), id(), false, &claude),
                Reason::ScopeChanged,
            ),
            (
                check(true, Some(&claude), None, false, &claude),
                Reason::MissingConversation,
            ),
            (
                check(true, Some(&wrapped), id(), false, &wrapped),
                Reason::CustomCommand,
            ),
        ] {
            assert_eq!(reason, expected);
        }
    }
}
