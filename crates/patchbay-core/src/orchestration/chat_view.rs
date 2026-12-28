//! Compact default summaries, targeted inspect queries, receipts, and worker isolation for
//! `agent team*` commands.
use super::chat::{
    Checkpoint, Command, DeliveryState, InspectItem, InspectSection, LEAD_RECIPIENT, Team,
    WorkflowState, excerpt, lead_worktrees,
};
use super::{Job, JobState, Run, State, list};
use crate::model::Project;
use crate::session::Record;
use crate::status::AgentState;
use anyhow::{Result, bail, ensure};
use serde_json::{Value, json};
use std::path::Path;

const EXCERPT_LEN: usize = 200;
const INSPECT_HINT: &str = "Use --full, --request <id>, --round <id>, --session <id>, --worktree <id|main>, or --section <messages|requests|rounds|sessions|worktrees|presets|checkpoint|auto|roles> for details.";

fn job_done(job: &Job) -> bool {
    matches!(job.state, JobState::Complete) || job.discarded
}

fn auto_runs(team: &Team) -> &[Value] {
    team.auto_catalog
        .get("runs")
        .and_then(Value::as_array)
        .map_or(&[], Vec::as_slice)
}

pub(super) fn is_unfinished_auto_run(run: &Value) -> bool {
    let status = run.get("status").and_then(Value::as_str).unwrap_or("");
    !matches!(status, "" | "done" | "stopped" | "failed")
}

fn auto_run_unfinished(runs: &[Value], ownership_or_run: &str) -> bool {
    runs.iter().any(|run| {
        let id = run.get("runId").and_then(Value::as_str);
        let owner = run.get("ownershipId").and_then(Value::as_str);
        (id == Some(ownership_or_run) || owner == Some(ownership_or_run))
            && is_unfinished_auto_run(run)
    })
}

fn compact_checkpoint(checkpoint: &Checkpoint) -> Option<Value> {
    let mut map = serde_json::Map::new();
    for (key, value) in [
        ("goal", &checkpoint.goal),
        ("constraints", &checkpoint.constraints),
        ("decisions", &checkpoint.decisions),
        ("remaining", &checkpoint.remaining),
        ("validation", &checkpoint.validation),
    ] {
        if !value.trim().is_empty() {
            map.insert(key.into(), json!(excerpt(value, EXCERPT_LEN)));
        }
    }
    (!map.is_empty()).then_some(Value::Object(map))
}

fn session_summary(record: &Record) -> Value {
    let snapshot = record.snapshot.as_ref();
    let agent = snapshot.and_then(|s| s.status.agent.as_ref());
    let running = snapshot.is_some_and(|s| s.running);
    let state = agent.map(|a| a.state);
    json!({
        "id": record.id,
        "name": record.metadata.name,
        "componentId": record.metadata.component_id,
        "task": record.metadata.task,
        "running": running,
        "state": state,
        "model": record.metadata.model,
        "sinceMs": agent.map(|a| a.since_ms),
    })
}

fn should_show_session(record: &Record) -> bool {
    let Some(snapshot) = record.snapshot.as_ref() else {
        return false;
    };
    if snapshot.running {
        return true;
    }
    if snapshot.exit_code.is_some_and(|code| code != 0) || record.interrupted {
        return true;
    }
    snapshot
        .status
        .agent
        .as_ref()
        .is_some_and(|a| matches!(a.state, AgentState::NeedsInput))
}

fn compact_auto_run(run: &Value) -> Value {
    let status = run.get("status").and_then(Value::as_str).unwrap_or("");
    let needs_user = run
        .get("needsUser")
        .and_then(Value::as_bool)
        .unwrap_or(matches!(status, "waitingOnYou" | "paused"));
    json!({
        "worktree": run.get("worktree").cloned().unwrap_or(Value::Null),
        "branch": run.get("branch").cloned().unwrap_or(Value::Null),
        "runId": run.get("runId").cloned().unwrap_or(Value::Null),
        "ownershipId": run.get("ownershipId").cloned().unwrap_or(Value::Null),
        "status": run.get("status").cloned().unwrap_or(Value::Null),
        "stage": run.get("stage").cloned().unwrap_or(Value::Null),
        "reason": run.get("reason").and_then(Value::as_str).map(|s| excerpt(s, EXCERPT_LEN)),
        "needsUser": needs_user,
        "resumeTrigger": run.get("resumeTrigger"),
        "controls": run.get("controls").cloned().unwrap_or(Value::Null),
    })
}

fn full_round_json(r: &Run) -> Value {
    json!({
        "id": r.id,
        "state": r.state,
        "target": r.target,
        "integratedHead": r.integrated_head,
        "error": r.error,
        "assignments": r.jobs.iter().map(|j| json!({
            "id": j.id,
            "sessionId": j.session_id,
            "instructions": j.instructions,
            "components": j.components,
            "paths": j.paths,
            "dependencies": j.dependencies,
            "sharedWorktree": j.shared_worktree,
            "resultKind": j.result_kind,
            "preset": j.preset,
            "state": j.state,
            "base": j.base,
            "commit": j.commit,
            "summary": j.summary,
            "outputs": j.outputs,
            "integratedHead": j.integrated_head,
            "error": j.error,
            "discarded": j.discarded,
            "stopped": j.stopped,
        })).collect::<Vec<_>>(),
    })
}

fn main_worktree_entry(root: &Path, team: &Team, records: &[Record], runs: &[Value]) -> Value {
    let branch = crate::git::try_worktrees(root)
        .ok()
        .and_then(|list| list.into_iter().find(|w| w.current).and_then(|w| w.branch));
    let stages = super::chat_stages::worktree_stages(
        root,
        team,
        records,
        None,
        root,
        branch.as_deref(),
        runs,
    );
    json!({
        "id": "main",
        "title": "Project folder",
        "requestHint": "Omit worktree for the project folder.",
        "branch": branch,
        "worktree": root.display().to_string(),
        "story": Value::Null,
        "stages": stages,
    })
}

fn enrich_open_worktrees(
    root: &Path,
    team: &Team,
    records: &[Record],
    open: Vec<Value>,
    runs: &[Value],
) -> Vec<Value> {
    open.into_iter()
        .map(|mut entry| {
            let task = entry.get("id").and_then(Value::as_str);
            let branch = entry.get("branch").and_then(Value::as_str);
            if let Some(path) = entry.get("worktree").and_then(Value::as_str) {
                let stages = super::chat_stages::worktree_stages(
                    root,
                    team,
                    records,
                    task,
                    Path::new(path),
                    branch,
                    runs,
                );
                entry["stages"] = stages;
            }
            entry
        })
        .collect()
}

pub(crate) fn mutation_receipt(command: &Command, team: &Team, who: &str, lead: bool) -> Value {
    match command {
        Command::Status { step, note } => json!({
            "ok": true,
            "command": "status",
            "step": step,
            "note": note,
        }),
        Command::Checkpoint { checkpoint } => json!({
            "ok": true,
            "command": "checkpoint",
            "goal": excerpt(&checkpoint.goal, EXCERPT_LEN),
        }),
        Command::Request { id, action, .. } => {
            let state = team.requests.iter().find(|r| &r.id == id).map(|r| r.state);
            json!({
                "ok": true,
                "command": "request",
                "id": id,
                "action": action,
                "state": state,
            })
        }
        Command::Send { id, to, .. } => json!({
            "ok": true,
            "command": "send",
            "id": id,
            "to": to,
        }),
        Command::Ask { id, to, .. } => json!({
            "ok": true,
            "command": "ask",
            "id": id,
            "to": to,
        }),
        Command::Reply { id, .. } => json!({
            "ok": true,
            "command": "reply",
            "id": id,
            "from": who,
        }),
        Command::Report { outputs, .. } => json!({
            "ok": true,
            "command": "report",
            "assignment": who,
            "outputs": outputs.len(),
        }),
        Command::Result { commit, .. } => json!({
            "ok": true,
            "command": "result",
            "assignment": who,
            "commit": commit,
        }),
        Command::Delegate { id, assignments } => json!({
            "ok": true,
            "command": "delegate",
            "id": id,
            "assignments": assignments.len(),
        }),
        Command::DelegateShared {
            id,
            assignments,
            worktree,
        } => json!({
            "ok": true,
            "command": "delegateShared",
            "id": id,
            "assignments": assignments.len(),
            "worktree": worktree,
        }),
        Command::Coordinate {
            session,
            components,
            paths,
        } => json!({
            "ok": true,
            "command": "coordinate",
            "session": session,
            "components": components,
            "paths": paths,
        }),
        Command::Integrate { assignment } => json!({
            "ok": true,
            "command": "integrate",
            "assignment": assignment,
            "lead": lead,
        }),
        Command::Finish { validation } => json!({
            "ok": true,
            "command": "finish",
            "validation": excerpt(validation, EXCERPT_LEN),
        }),
        Command::Inspect { .. } => json!({ "ok": true, "command": "inspect" }),
    }
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn inspect_payload(
    root: &Path,
    _project: &Project,
    team: &Team,
    who: &str,
    agent_session: &str,
    lead: bool,
    records: &[Record],
    full: bool,
    item: Option<InspectItem>,
) -> Result<Value> {
    let mut rounds: Vec<_> = list(root, &team.project_id)?
        .into_iter()
        .filter(|r| r.chat_team.as_deref() == Some(&team.id))
        .collect();
    if !lead {
        ensure!(
            !full && item.is_none(),
            "Workers may only inspect their own assignment and messages (omit --full and item flags)"
        );
        return Ok(worker_view(team, &rounds, who, agent_session));
    }
    if let Some(InspectItem::Round(id)) = &item
        && !rounds.iter().any(|r| r.id == *id)
        && let Some(run) = super::find(root, &team.project_id, id)?
        && run.chat_team.as_ref() == Some(&team.id)
    {
        rounds.push(run);
    }
    let sessions: Vec<_> = records
        .iter()
        .filter(|r| {
            r.metadata.project_id == team.project_id
                && (team.task.is_none() || r.metadata.task == team.task)
        })
        .collect();
    let runs = auto_runs(team);
    let worktrees_raw = if team.task.is_none() {
        lead_worktrees(root)
    } else {
        super::chat::LeadWorktrees::default()
    };
    let worktrees_error = worktrees_raw.error;
    let not_added = worktrees_raw.not_added;
    let open_enriched = enrich_open_worktrees(root, team, records, worktrees_raw.open, runs);

    if let Some(item) = item {
        return inspect_item(
            root,
            team,
            &rounds,
            &sessions,
            &open_enriched,
            &not_added,
            worktrees_error.as_deref(),
            records,
            runs,
            item,
        );
    }

    let mut all_worktrees = Vec::with_capacity(open_enriched.len() + 1);
    if team.task.is_none() {
        all_worktrees.push(main_worktree_entry(root, team, records, runs));
    }
    all_worktrees.extend(open_enriched);

    if full {
        let mut view = json!({
            "team": team,
            "rounds": rounds,
            "worktrees": all_worktrees,
            "worktreesNotAdded": not_added,
            "sessions": sessions,
        });
        if let Some(error) = worktrees_error {
            view["worktreesError"] = json!(error);
        }
        return Ok(view);
    }

    // Compact default lead summary.
    let mut active_ids = std::collections::HashSet::new();
    let mut open_requests = Vec::new();
    let mut settled_count = 0usize;
    for req in &team.requests {
        if team.finished.workflows.contains(&req.id) {
            settled_count += 1;
            continue;
        }
        let follow_unfinished = req
            .follow
            .as_ref()
            .and_then(|f| f.get("ownershipId").or_else(|| f.get("runId")))
            .and_then(Value::as_str)
            .is_some_and(|id| auto_run_unfinished(runs, id));
        let keep = matches!(
            req.state,
            WorkflowState::Queued
                | WorkflowState::Waiting
                | WorkflowState::Starting
                | WorkflowState::Held
                | WorkflowState::Running
                | WorkflowState::Uncertain
        ) || (req.state == WorkflowState::NeedsUser && follow_unfinished);
        if keep {
            let result = req
                .result
                .as_deref()
                .and_then(|text| serde_json::from_str::<Value>(text).ok());
            for saved in result.iter().chain(req.council_run.iter()) {
                for item in
                    std::iter::once(saved).chain(saved["members"].as_array().into_iter().flatten())
                {
                    if let Some(id) = item["sessionId"].as_str() {
                        active_ids.insert(id.to_owned());
                    }
                }
            }
            open_requests.push(json!({
                "id": req.id,
                "action": req.action,
                "state": req.state,
                "worktree": req.settings.get("worktree").cloned().unwrap_or(Value::Null),
                "resultExcerpt": req.result.as_deref().map(|text| excerpt(text, EXCERPT_LEN)),
            }));
        } else {
            settled_count += 1;
        }
    }

    let mut open_rounds = Vec::new();
    let mut finished_rounds = team
        .finished
        .rounds
        .iter()
        .filter(|id| !rounds.iter().any(|r| r.id == **id))
        .count();
    for r in &rounds {
        if team.finished.rounds.contains(&r.id)
            || matches!(r.state, State::Complete | State::Stopped)
        {
            finished_rounds += 1;
            continue;
        }
        active_ids.extend(
            r.jobs
                .iter()
                .filter(|j| !job_done(j))
                .filter_map(|j| j.session_id.clone()),
        );
        open_rounds.push(json!({
            "id": r.id,
            "state": r.state,
            "target": r.target,
            "assignments": r.jobs.len(),
            "unfinishedAssignments": r.jobs.iter().filter(|j| !job_done(j)).count(),
            "error": r.error.as_deref().map(|e| excerpt(e, EXCERPT_LEN)),
        }));
    }

    let unanswered: Vec<_> = team
        .information_requests
        .iter()
        .filter(|q| {
            q.response.is_none() && q.error.is_none() && !team.finished.information.contains(&q.id)
        })
        .map(|q| {
            json!({
                "id": q.id,
                "recipient": q.recipient,
                "questionExcerpt": excerpt(&q.question, EXCERPT_LEN),
            })
        })
        .collect();
    let pending_messages = team
        .messages
        .iter()
        .filter(|m| m.state == DeliveryState::Pending)
        .count();

    for run in runs.iter().filter(|run| is_unfinished_auto_run(run)) {
        if let Some(ids) = run.get("sessions").and_then(Value::as_array) {
            active_ids.extend(ids.iter().filter_map(Value::as_str).map(str::to_owned));
        }
    }

    let mut hidden = 0usize;
    let compact_sessions: Vec<_> = sessions
        .iter()
        .copied()
        .filter(|r| should_show_session(r))
        .filter(|r| {
            let show = r.snapshot.as_ref().is_some_and(|s| s.running) || active_ids.contains(&r.id);
            hidden += usize::from(!show);
            show
        })
        .map(session_summary)
        .collect();

    let compact_auto: Vec<_> = runs.iter().map(compact_auto_run).collect();

    let mut view = json!({
        "mode": super::chat::mode_field(team.workflow),
        "state": team.state,
        "autoWorktreeCleanup": team.auto_worktree_cleanup,
        "agentRoles": team.agent_roles,
        "council": {
            "enabled": team.council.enabled,
            "members": team.council.members,
        },
        "allowAutonomous": team.auto_catalog.get("allowAutonomous").and_then(Value::as_bool).unwrap_or(false),
        "lead": {
            "sessionId": team.lead.session_id,
            "preset": team.lead.preset.id,
            "generation": team.lead.generation,
        },
        "error": team.error,
        "openWork": {
            "requests": open_requests,
            "settledRequests": settled_count,
            "rounds": open_rounds,
            "finishedRounds": finished_rounds,
            "informationRequests": unanswered,
            "pendingMessages": pending_messages,
            "totalMessages": team.messages.len()+team.archived.len(),
        },
        "sessions": compact_sessions,
        "totalSessions": sessions.len(),
        "problemSessionsNotShown": hidden,
        "worktrees": all_worktrees,
        "worktreesNotAddedCount": not_added.len(),
        "worktreesNotAdded": not_added,
        "autoRuns": compact_auto,
        "inspectHint": INSPECT_HINT,
    });
    if let Some(cp) = compact_checkpoint(&team.checkpoint) {
        view["checkpoint"] = cp;
    }
    if let Some(error) = worktrees_error {
        view["worktreesError"] = json!(error);
    }
    Ok(view)
}

#[allow(clippy::too_many_arguments)]
fn inspect_item(
    root: &Path,
    team: &Team,
    rounds: &[Run],
    sessions: &[&Record],
    open_worktrees: &[Value],
    not_added: &[Value],
    worktrees_error: Option<&str>,
    records: &[Record],
    runs: &[Value],
    item: InspectItem,
) -> Result<Value> {
    match item {
        InspectItem::Request(id) => {
            let Some(req) = team.requests.iter().find(|r| r.id == id) else {
                bail!("Unknown workflow request {id:?}");
            };
            Ok(json!({ "request": req }))
        }
        InspectItem::Round(id) => {
            let Some(round) = rounds.iter().find(|r| r.id == id) else {
                bail!("Unknown delegation round {id:?}");
            };
            Ok(json!({ "round": full_round_json(round) }))
        }
        InspectItem::Session(id) => {
            let Some(session) = sessions.iter().find(|r| r.id == id) else {
                bail!("Unknown session {id:?}");
            };
            Ok(json!({ "session": session }))
        }
        InspectItem::Worktree(id) => {
            let entry = if id == "main" {
                main_worktree_entry(root, team, records, runs)
            } else {
                let Some(found) = open_worktrees
                    .iter()
                    .find(|w| w.get("id").and_then(Value::as_str) == Some(id.as_str()))
                else {
                    bail!("Unknown worktree {id:?}. Pass \"main\" or an id from `agent team`.");
                };
                found.clone()
            };
            let task = (id != "main").then_some(id.as_str());
            let wt_sessions: Vec<_> = sessions
                .iter()
                .copied()
                .filter(|r| r.metadata.task.as_deref() == task)
                .map(session_summary)
                .collect();
            let auto_run = runs
                .iter()
                .find(|r| r.get("worktree").is_some_and(|v| v.as_str() == task))
                .cloned();
            Ok(json!({
                "worktree": entry,
                "sessions": wt_sessions,
                "autoRun": auto_run,
            }))
        }
        InspectItem::Section(section) => Ok(match section {
            InspectSection::Messages => json!({ "messages": team.messages }),
            InspectSection::Requests => json!({ "requests": team.requests }),
            InspectSection::Rounds => json!({
                "rounds": rounds.iter().map(full_round_json).collect::<Vec<_>>()
            }),
            InspectSection::Sessions => json!({ "sessions": sessions }),
            InspectSection::Worktrees => {
                let mut all = Vec::with_capacity(open_worktrees.len() + 1);
                if team.task.is_none() {
                    all.push(main_worktree_entry(root, team, records, runs));
                }
                all.extend(open_worktrees.iter().cloned());
                let mut out = json!({
                    "worktrees": all,
                    "worktreesNotAdded": not_added,
                });
                if let Some(error) = worktrees_error {
                    out["worktreesError"] = json!(error);
                }
                out
            }
            InspectSection::Presets => json!({ "presets": team.presets, "workers": team.workers }),
            InspectSection::Checkpoint => json!({ "checkpoint": team.checkpoint }),
            InspectSection::Auto => json!({ "autoCatalog": team.auto_catalog }),
            InspectSection::Roles => json!({
                "agentRoles": team.agent_roles,
                "agentModels": team.agent_models,
                "council": team.council,
            }),
        }),
    }
}

fn worker_view(team: &Team, rounds: &[Run], who: &str, agent_session: &str) -> Value {
    let assignment = rounds.iter().find_map(|r| {
        r.jobs.iter().find(|j| j.id == who).map(|j| {
            json!({
                "roundId": r.id,
                "roundState": r.state,
                "target": r.target,
                "id": j.id,
                "sessionId": j.session_id,
                "instructions": j.instructions,
                "components": j.components,
                "paths": j.paths,
                "dependencies": j.dependencies,
                "sharedWorktree": j.shared_worktree,
                "resultKind": j.result_kind,
                "preset": j.preset,
                "state": j.state,
                "base": j.base,
                "commit": j.commit,
                "summary": j.summary,
                "outputs": j.outputs,
                "error": j.error,
                "discarded": j.discarded,
                "stopped": j.stopped,
            })
        })
    });
    let messages: Vec<_> = team
        .messages
        .iter()
        .filter(|m| m.sender == who || m.recipient == who || m.assignment.as_deref() == Some(who))
        .collect();
    let questions: Vec<_> = team
        .information_requests
        .iter()
        .filter(|q| {
            q.recipient != LEAD_RECIPIENT && (q.recipient == who || q.recipient == agent_session)
        })
        .collect();
    json!({
        "role": "worker",
        "assignment": assignment,
        "messages": messages,
        "informationRequests": questions,
    })
}
