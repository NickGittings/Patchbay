//! Advisory per-worktree stage availability shown by `agent team`.
//!
//! Launches keep their own authoritative live checks; this module only summarizes which stages
//! appear ready to start and why a blocked stage cannot start yet.
use super::State;
use super::chat::{STAGE_ACTIVE, Team, WORK_HELD, stage_active};
use crate::{git, model, plans, reviews, session::Record, status::AgentState};
use serde_json::{Value, json};
use std::path::Path;

fn available(can_start: bool, reason: Option<&str>, next_step: Option<&str>) -> Value {
    let mut out = json!({ "canStart": can_start });
    if let Some(reason) = reason {
        out["reason"] = json!(reason);
    }
    if let Some(next_step) = next_step {
        out["nextStep"] = json!(next_step);
    }
    out
}

fn has_role_preset(team: &Team, role: &str) -> bool {
    if let Some(ids) = team.agent_roles.get(role)
        && ids
            .iter()
            .any(|id| team.presets.iter().any(|p| &p.id == id))
    {
        return true;
    }
    false
}

fn has_any_preset(team: &Team, roles: &[&str]) -> bool {
    roles.iter().any(|role| has_role_preset(team, role)) || !team.presets.is_empty()
}

fn running_in(records: &[Record], project: &str, scope: &str, task: Option<&str>) -> bool {
    records.iter().any(|r| {
        r.metadata.project_id == project
            && r.metadata.component_id == scope
            && r.metadata.task.as_deref() == task
            && r.snapshot.as_ref().is_some_and(|s| s.running)
    })
}

/// Whether a reviewer may still write findings, by the rules of `reviewerBusy` in lib/review.ts:
/// an interactive reviewer stays open at its prompt once its turn has ended.
fn reviewer_busy(record: &Record) -> bool {
    let Some(snapshot) = record.snapshot.as_ref().filter(|s| s.running) else {
        return false;
    };
    let Some(agent) = &snapshot.status.agent else {
        return true;
    };
    if agent.background_work {
        return true;
    }
    match agent.state {
        // A self-reported end of turn holds until a follow-up turn produces output again.
        AgentState::Review => {
            !agent.authoritative
                && snapshot.status.last_output_ms.unwrap_or(0) > agent.since_ms + 2000
        }
        AgentState::Idle | AgentState::Ended => !agent.authoritative,
        AgentState::Working | AgentState::NeedsInput => true,
    }
}

fn auto_run_for<'a>(auto_runs: &'a [Value], task: Option<&str>) -> Option<&'a Value> {
    auto_runs
        .iter()
        .find(|run| run.get("worktree").is_some_and(|v| v.as_str() == task))
}

fn auto_status(run: &Value) -> &str {
    run.get("status").and_then(Value::as_str).unwrap_or("")
}

fn auto_owns(run: Option<&Value>) -> bool {
    run.is_some_and(|r| matches!(auto_status(r), "running" | "waitingOnYou"))
}

fn auto_unfinished(run: Option<&Value>) -> bool {
    run.is_some_and(|r| !matches!(auto_status(r), "" | "done" | "stopped" | "failed"))
}

fn auto_stage(run: &Value) -> &str {
    run.get("stage").and_then(Value::as_str).unwrap_or("")
}

/// Computes advisory availability for all stage actions in one worktree.
#[must_use]
pub(crate) fn worktree_stages(
    root: &Path,
    team: &Team,
    records: &[Record],
    task: Option<&str>,
    worktree_path: &Path,
    worktree_branch: Option<&str>,
    auto_runs: &[Value],
) -> Value {
    let project = team.project_id.as_str();
    let run = auto_run_for(auto_runs, task);
    let owned = auto_owns(run);
    let planner_running = running_in(records, project, model::PLAN_SCOPE, task);
    let reviewer_running = records.iter().any(|r| {
        r.metadata.project_id == project
            && r.metadata.component_id == model::REVIEW_SCOPE
            && reviewer_busy(r)
            && (r.metadata.task.as_deref() == task
                || r.spec.cwd == worktree_path
                || r.spec.merge_source.as_deref() == Some(worktree_path))
    });
    let plan_present = plans::read(root, task)
        .ok()
        .is_some_and(|p| !p.text.trim().is_empty());
    let repo_ok = git::repo_root(worktree_path).is_some();
    let branches = if repo_ok {
        git::branches(worktree_path).unwrap_or_default()
    } else {
        vec![]
    };
    let fingerprint = if repo_ok {
        git::worktree_fingerprint(worktree_path).ok().flatten()
    } else {
        None
    };
    let head = fingerprint.as_ref().and_then(|fp| fp.head.clone());

    // startPlan
    let start_plan = if !has_any_preset(team, &["plan"]) {
        available(
            false,
            Some("No Plan agent preset is configured."),
            Some("Ask the user to choose a Plan agent in Settings → Agent roles."),
        )
    } else if planner_running {
        available(
            false,
            Some("A planner is already running in this worktree."),
            Some("Wait for it to finish, or ask the user before closing it with `closeAgent`."),
        )
    } else if run.is_some_and(|r| auto_status(r) == "running" && auto_stage(r) == "plan") {
        available(
            false,
            Some("An active Auto run is currently in its Plan stage."),
            Some("Wait for Auto, or use `pauseAuto` or `stopAuto` if the user wants to stop it."),
        )
    } else {
        available(true, None, None)
    };

    // startBuild
    let start_build = if owned {
        available(
            false,
            Some("An active Auto run owns this worktree."),
            Some("Wait for Auto, or use `pauseAuto` or `stopAuto` first."),
        )
    } else if !has_any_preset(team, &["implement", "plan"]) {
        available(
            false,
            Some("No Build or Plan agent preset is configured."),
            Some("Ask the user to choose a Build agent in Settings → Agent roles."),
        )
    } else if !plan_present {
        available(
            false,
            Some("No saved plan exists in this worktree yet."),
            Some("Run `startPlan` first so Build has a saved plan to implement."),
        )
    } else {
        available(true, None, None)
    };

    // startReview
    let start_review = if owned {
        available(
            false,
            Some("An active Auto run owns this worktree."),
            Some("Wait for Auto, or use `pauseAuto` or `stopAuto` first."),
        )
    } else if !has_any_preset(team, &["review"]) {
        available(
            false,
            Some("No Review agent preset is configured."),
            Some("Ask the user to choose a Review agent in Settings → Agent roles."),
        )
    } else if !repo_ok || worktree_branch.is_none() {
        available(
            false,
            Some("This worktree has no checked-out Git branch to review."),
            Some("Use a worktree on a branch, or check out a branch first."),
        )
    } else if reviewer_running {
        available(
            false,
            Some("A reviewer is already running in this worktree."),
            Some("Wait for the current review to finish before starting another."),
        )
    } else {
        available(true, None, None)
    };

    // startCouncilReview
    let council_ok = team.council.enabled && team.council.validate(&team.presets).is_ok();
    let start_council = if owned {
        available(
            false,
            Some("An active Auto run owns this worktree."),
            Some("Wait for Auto, or use `pauseAuto` or `stopAuto` first."),
        )
    } else if !council_ok {
        available(
            false,
            Some("Review council is disabled or missing configured reviewer presets."),
            Some(
                "Ask the user to enable Review council in Settings → Agent roles, or use `startReview`.",
            ),
        )
    } else if !repo_ok || worktree_branch.is_none() {
        available(
            false,
            Some("This worktree has no checked-out Git branch to review."),
            Some("Use a worktree on a branch, or check out a branch first."),
        )
    } else if reviewer_running {
        available(
            false,
            Some("A reviewer is already running in this worktree."),
            Some("Wait for the current review to finish before starting a council."),
        )
    } else {
        available(true, None, None)
    };

    // startFix
    let findings = worktree_branch.and_then(|branch| reviews::read(root, branch));
    let start_fix = if owned {
        available(
            false,
            Some("An active Auto run owns this worktree."),
            Some("Wait for Auto, or use `pauseAuto` or `stopAuto` first."),
        )
    } else if !has_any_preset(team, &["fix", "review", "implement"]) {
        available(
            false,
            Some("No Fix agent preset is configured."),
            Some("Ask the user to choose a Fix agent in Settings → Agent roles."),
        )
    } else if reviewer_running {
        available(
            false,
            Some("A reviewer is still running in this worktree."),
            Some("Wait for the review to finish before running `startFix`."),
        )
    } else if let Some(found) = &findings {
        // Diff comments saved in Review are fixable even beside a clean verdict.
        let has_comments = worktree_branch
            .zip(found.reviewed_head.as_deref())
            .and_then(|(branch, head)| reviews::read_fix_selection(root, branch, Some(head), None))
            .is_some_and(|selection| !selection.comments.is_empty());
        if !has_comments && found.verdict.as_ref().is_some_and(|v| v.clean) {
            available(
                false,
                Some("The saved review verdict is already clean."),
                Some("Ask the user whether to run `startMerge` or start a new review."),
            )
        } else {
            available(true, None, None)
        }
    } else {
        available(
            false,
            Some("No saved review findings exist for this branch yet."),
            Some("Run `startReview` before running `startFix`."),
        )
    };

    // startMerge
    let worktrees = git::try_worktrees(root).unwrap_or_default();
    let default_dest = worktree_branch.and_then(|branch| {
        worktrees
            .iter()
            .find(|w| w.current)
            .and_then(|w| w.branch.as_deref())
            .into_iter()
            .chain(["main", "master"])
            .find(|candidate| *candidate != branch && branches.iter().any(|b| b == candidate))
            .map(str::to_owned)
    });
    let dest_worktree = default_dest
        .as_deref()
        .and_then(|dest| worktrees.iter().find(|w| w.branch.as_deref() == Some(dest)));
    let dest_task = dest_worktree.as_ref().and_then(|w| {
        if w.current {
            None
        } else {
            crate::tasks::list(root).ok().and_then(|tasks| {
                tasks
                    .into_iter()
                    .find(|t| t.worktree == w.path)
                    .map(|t| t.id)
            })
        }
    });
    let dest_merge_running = dest_worktree.as_ref().is_some_and(|dest| {
        records.iter().any(|r| {
            r.metadata.project_id == project
                && r.metadata.component_id == model::MERGE_SCOPE
                && r.snapshot.as_ref().is_some_and(|s| s.running)
                && r.spec.cwd == Path::new(&dest.path)
        })
    });
    let dirty_source = fingerprint
        .as_ref()
        .is_some_and(|fp| !fp.entries.is_empty());
    let review_ready = findings.as_ref().is_some_and(|found| {
        found.verdict.as_ref().is_some_and(|v| v.clean)
            && !found.edited_since_start
            && !found.uncovered
            && !found.truncated
            && found.reviewed_head.as_deref() == head.as_deref()
            && default_dest.as_deref().is_none_or(|d| found.base == d)
    });
    let start_merge = if owned {
        available(
            false,
            Some("An active Auto run owns this worktree."),
            Some("Wait for Auto, or approve its merge from the Auto panel."),
        )
    } else if dest_worktree.is_some_and(|w| w.current || dest_task.is_some())
        && auto_owns(auto_run_for(auto_runs, dest_task.as_deref()))
    {
        available(
            false,
            Some("An active Auto run owns the destination worktree."),
            Some("Wait for Auto in the destination worktree to finish or pause."),
        )
    } else if !has_any_preset(team, &["merge"]) {
        available(
            false,
            Some("No Merge agent preset is configured."),
            Some("Ask the user to choose a Merge agent in Settings → Agent roles."),
        )
    } else if !repo_ok || worktree_branch.is_none() || default_dest.is_none() {
        available(
            false,
            Some("This worktree has no branch and destination branch to merge into."),
            Some("Ask the user which branch to merge from and into."),
        )
    } else if reviewer_running {
        available(
            false,
            Some("A reviewer is still running in this worktree."),
            Some("Wait for the review to finish."),
        )
    } else if dest_merge_running {
        available(
            false,
            Some("A merge agent is already running in the destination worktree."),
            Some("Wait for that merge agent to finish, or ask the user how to proceed."),
        )
    } else if dirty_source {
        available(
            false,
            Some("The source worktree has uncommitted changes."),
            Some(
                "Pass the exact changes as `commitSource` with `instruction` quoting the merge request. Patchbay asks for confirmation.",
            ),
        )
    } else if !review_ready {
        available(
            false,
            Some(
                "This branch does not have a current clean review against its destination branch.",
            ),
            Some(
                "Run `startReview`, or use `mergeAnyway: true` with `instruction` if requested. Patchbay asks for confirmation.",
            ),
        )
    } else {
        available(
            true,
            None,
            Some("Quote the user’s merge permission in `instruction`."),
        )
    };

    // startAuto
    let start_auto = if auto_unfinished(run) {
        let status = run.map(auto_status).unwrap_or("paused");
        let next = if matches!(status, "paused" | "waitingOnYou") {
            "Use `resumeAuto`, `setAutoStage`, `skipAutoStage`, or `stopAuto` (after asking the user where required)."
        } else {
            "Wait for the active Auto run, or use `pauseAuto` or `stopAuto` if the user asks."
        };
        available(
            false,
            Some(&format!(
                "An Auto run is already {status} in this worktree."
            )),
            Some(next),
        )
    } else if !has_any_preset(team, &["plan", "implement"]) {
        available(
            false,
            Some("No Plan or Build agent presets are configured for Auto."),
            Some("Ask the user to choose Plan and Build agents in Settings → Agent roles."),
        )
    } else {
        available(true, None, None)
    };

    let mut stages = json!({
        "startPlan": start_plan,
        "startBuild": start_build,
        "startReview": start_review,
        "startCouncilReview": start_council,
        "startFix": start_fix,
        "startMerge": start_merge,
        "startAuto": start_auto,
    });
    let held = team.state != State::Running;
    if held || stage_active(team, task) {
        for (name, stage) in stages.as_object_mut().expect("stage object") {
            if held {
                *stage = available(
                    false,
                    Some(WORK_HELD),
                    Some("Wait for the user to resume work."),
                );
            } else if name != "startAuto" {
                *stage = available(
                    false,
                    Some(STAGE_ACTIVE),
                    Some("Wait for the active stage to finish."),
                );
            }
        }
    }
    stages
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{Project, TerminalSpec};
    use crate::orchestration::chat::{self, Checkpoint, Initialize};
    use crate::session::Record;

    #[test]
    fn reports_blocked_and_ready_stages_with_reasons_and_next_steps() {
        let dir = std::env::temp_dir().join(format!("patchbay-stages-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let dir = dir.canonicalize().unwrap();
        for args in [
            &["init", "-q", "-b", "main"][..],
            &[
                "-c",
                "user.email=test@example.invalid",
                "-c",
                "user.name=Test",
                "commit",
                "-q",
                "--allow-empty",
                "-m",
                "init",
            ],
            &["checkout", "-q", "-b", "feat/x"],
        ] {
            assert!(
                std::process::Command::new("git")
                    .current_dir(&dir)
                    .args(args)
                    .status()
                    .unwrap()
                    .success()
            );
        }
        let preset: TerminalSpec = serde_json::from_value(json!({
            "id": "claude", "name": "Claude", "kind": "agent", "command": "claude", "adapter": "claude"
        }))
        .unwrap();
        let _project: Project = serde_json::from_value(json!({
            "id": "p", "name": "P", "root": dir, "schemaVersion": 4, "components": [], "links": []
        }))
        .unwrap();
        let lead: Record = serde_json::from_value(json!({
            "id": "lead",
            "metadata": {
                "projectId": "p", "projectName": "P", "projectRoot": dir,
                "componentId": "@task", "terminalId": "lead", "name": "Claude",
                "kind": "agent", "adapter": "claude"
            },
            "spec": {
                "id": "lead", "command": "claude", "cwd": dir, "env": {},
                "ready_when": "", "service": false, "notice": null, "dirs": []
            },
            "snapshot": {
                "data": "", "end": 0, "generation": 1, "running": true,
                "exitCode": null, "startedMs": 1, "exitedMs": null, "truncated": false,
                "status": crate::status::SessionStatus::default()
            },
            "history": [], "launchCommand": "", "interrupted": false, "requestIds": ["req-1"]
        }))
        .unwrap();
        let mut team = chat::initialize(
            &dir,
            "p",
            &dir,
            Initialize {
                task: None,
                session_id: "lead".into(),
                preset: preset.clone(),
                paused: false,
                checkpoint: Checkpoint::default(),
                workflow: false,
                read_only_lead: false,
            },
            std::slice::from_ref(&lead),
        )
        .unwrap();
        team.presets = vec![preset];
        let stages = worktree_stages(
            &dir,
            &team,
            std::slice::from_ref(&lead),
            None,
            &dir,
            Some("feat/x"),
            &[],
        );
        assert_eq!(stages["startPlan"]["canStart"], true);
        assert_eq!(stages["startBuild"]["canStart"], false);
        assert!(
            stages["startBuild"]["nextStep"]
                .as_str()
                .unwrap()
                .contains("startPlan")
        );
        assert_eq!(stages["startFix"]["canStart"], false);
        assert_eq!(stages["startCouncilReview"]["canStart"], false);
        assert_eq!(stages["startReview"]["canStart"], true);
        assert_eq!(stages["startMerge"]["canStart"], false);
        assert!(
            stages["startMerge"]["nextStep"]
                .as_str()
                .unwrap()
                .contains("startReview")
        );
        assert_eq!(stages["startAuto"]["canStart"], true);

        // With a paused Auto run in the real leadAutoCatalog shape (`worktree`), startAuto points at controls.
        let paused_auto = vec![json!({
            "worktree": null, "status": "paused", "stage": "review", "runId": "r1"
        })];
        let with_auto = worktree_stages(
            &dir,
            &team,
            std::slice::from_ref(&lead),
            None,
            &dir,
            Some("feat/x"),
            &paused_auto,
        );
        assert_eq!(with_auto["startAuto"]["canStart"], false);
        assert!(
            with_auto["startAuto"]["nextStep"]
                .as_str()
                .unwrap()
                .contains("resumeAuto")
        );

        // Saving a plan unblocks startBuild; running Auto blocks Build/Review/Council/Fix/Merge.
        crate::plans::write(&dir, None, "# Plan\nDo the work.").unwrap();
        let with_plan = worktree_stages(
            &dir,
            &team,
            std::slice::from_ref(&lead),
            None,
            &dir,
            Some("feat/x"),
            &[],
        );
        assert_eq!(with_plan["startBuild"]["canStart"], true);

        let running_auto = vec![json!({
            "worktree": null, "status": "running", "stage": "implement", "runId": "r1"
        })];
        let owned_stages = worktree_stages(
            &dir,
            &team,
            std::slice::from_ref(&lead),
            None,
            &dir,
            Some("feat/x"),
            &running_auto,
        );
        for stage in [
            "startBuild",
            "startReview",
            "startCouncilReview",
            "startFix",
            "startMerge",
        ] {
            assert_eq!(owned_stages[stage]["canStart"], false, "{stage}");
            assert!(
                owned_stages[stage]["reason"]
                    .as_str()
                    .unwrap()
                    .contains("Auto run"),
                "{stage}"
            );
        }

        // An Auto run in a named worktree blocks that worktree without leaking onto main.
        let wt_auto = vec![json!({
            "worktree": "login", "status": "running", "stage": "implement", "runId": "r2"
        })];
        let main_with_wt_auto = worktree_stages(
            &dir,
            &team,
            std::slice::from_ref(&lead),
            None,
            &dir,
            Some("feat/x"),
            &wt_auto,
        );
        assert_eq!(main_with_wt_auto["startBuild"]["canStart"], true);
        let wt_owned = worktree_stages(
            &dir,
            &team,
            std::slice::from_ref(&lead),
            Some("login"),
            &dir,
            Some("feat/login"),
            &wt_auto,
        );
        assert_eq!(wt_owned["startBuild"]["canStart"], false);
        assert!(
            wt_owned["startBuild"]["reason"]
                .as_str()
                .unwrap()
                .contains("Auto run")
        );

        let mut busy = team.clone();
        busy.requests.push(
            serde_json::from_value(json!({
                "id": "build", "action": "startBuild", "settings": {}, "state": "running"
            }))
            .unwrap(),
        );
        let stages = worktree_stages(&dir, &busy, &[], None, &dir, Some("feat/x"), &[]);
        assert_eq!(stages["startReview"]["reason"], STAGE_ACTIVE);
        busy.state = State::Paused;
        let held = worktree_stages(&dir, &busy, &[], None, &dir, Some("feat/x"), &[]);
        assert!(
            held.as_object()
                .unwrap()
                .values()
                .all(|stage| stage["reason"] == WORK_HELD)
        );

        // A clean review leaves nothing to fix until Review holds diff comments on it.
        let project: Project = serde_json::from_value(json!({
            "name": "P", "root": dir, "schemaVersion": crate::model::SCHEMA_VERSION,
            "components": [], "links": []
        }))
        .unwrap();
        let request =
            serde_json::from_value(json!({"worktree": dir, "branch": "feat/x", "base": "main"}))
                .unwrap();
        crate::reviews::prepare(
            &project,
            &request,
            &team.presets[0],
            &crate::policy::AllowAll,
            None,
        )
        .unwrap();
        let sidecar = std::fs::read_dir(dir.join(".git/patchbay/reviews"))
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .find(|path| path.extension().is_some_and(|ext| ext == "json"))
            .unwrap();
        let report = sidecar.with_extension("md");
        std::fs::write(&report, "Verdict: clean\n\nNothing to report.").unwrap();
        std::fs::File::options()
            .write(true)
            .open(&report)
            .unwrap()
            .set_modified(std::time::SystemTime::now() + std::time::Duration::from_secs(1))
            .unwrap();
        let ready = worktree_stages(&dir, &team, &[], None, &dir, Some("feat/x"), &[]);
        assert_eq!(ready["startMerge"]["canStart"], true, "{ready}");
        assert!(
            ready["startMerge"]["nextStep"]
                .as_str()
                .unwrap()
                .contains("instruction")
        );
        let can_fix = || {
            worktree_stages(&dir, &team, &[], None, &dir, Some("feat/x"), &[])["startFix"]
                ["canStart"]
                .clone()
        };
        assert_eq!(can_fix(), false);
        let commit = crate::reviews::read(&dir, "feat/x")
            .unwrap()
            .reviewed_head
            .unwrap();
        let comment = serde_json::from_value(json!({
            "id": "c1", "path": "app.rs", "side": "new", "line": 1, "text": "Check bounds"
        }))
        .unwrap();
        crate::reviews::write_fix_selection(
            &dir,
            "feat/x",
            crate::reviews::FixSelection {
                commit,
                comments: vec![comment],
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(can_fix(), true);

        // A reviewer blocks only until its turn ends, though its process stays open.
        let reviewer = |status: Value| -> Record {
            let mut value = serde_json::to_value(&lead).unwrap();
            value["id"] = json!("reviewer");
            value["metadata"]["componentId"] = json!(model::REVIEW_SCOPE);
            for (key, field) in status.as_object().unwrap() {
                value["snapshot"]["status"][key] = field.clone();
            }
            serde_json::from_value(value).unwrap()
        };
        let agent = |state: &str, authoritative: bool, background: bool| {
            json!({"lastOutputMs": 9000, "agent": {"state": state, "sinceMs": 1,
                "authoritative": authoritative, "backgroundWork": background}})
        };
        for (status, busy) in [
            (json!({}), true),
            (agent("working", true, false), true),
            (agent("needsInput", true, false), true),
            (agent("review", true, true), true),
            (agent("review", false, false), true),
            (agent("idle", false, false), true),
            (agent("review", true, false), false),
            (agent("idle", true, false), false),
            (agent("ended", true, false), false),
        ] {
            let stages = worktree_stages(
                &dir,
                &team,
                &[reviewer(status.clone())],
                None,
                &dir,
                Some("feat/x"),
                &[],
            );
            assert_eq!(stages["startReview"]["canStart"], !busy, "{status}");
            for stage in ["startFix", "startMerge"] {
                let reason = stages[stage]["reason"].as_str().unwrap_or_default();
                assert_eq!(reason.contains("still running"), busy, "{stage} {status}");
            }
        }

        // Dirty worktree blocks startMerge with commitSource + instruction guidance.
        std::fs::write(dir.join("dirty.txt"), "uncommitted").unwrap();
        let dirty = worktree_stages(
            &dir,
            &team,
            std::slice::from_ref(&lead),
            None,
            &dir,
            Some("feat/x"),
            &[],
        );
        assert_eq!(dirty["startMerge"]["canStart"], false);
        let merge_next = dirty["startMerge"]["nextStep"].as_str().unwrap();
        assert!(
            merge_next.contains("commitSource") && merge_next.contains("instruction"),
            "{merge_next}"
        );
        std::fs::remove_dir_all(dir).unwrap();
    }
}
