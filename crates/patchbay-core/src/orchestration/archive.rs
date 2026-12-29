//! Append durable copies before removing settled entries from the coordination store.
use super::*;
use chat::{DeliveryState, Message};
use std::collections::BTreeSet;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Write};
pub(super) const ARCHIVE: &str = "orchestration-archive.jsonl";
const AUTO_NOTE: &str = "note-auto-";
/// Mirrors `TASK_MARK_PREFIX` in `apps/desktop/src/lib/chatHistory.ts`.
const CHAT_TASK_MARK_PREFIX: &str = "task:";
#[derive(Default, Serialize, Deserialize)]
pub(super) struct Ledger {
    messages: BTreeMap<String, BTreeMap<String, String>>,
    runs: BTreeMap<String, Vec<String>>,
    /// `None` only when deserializing a ledger written before output paths were indexed.
    #[serde(default)]
    outputs: Option<BTreeMap<String, BTreeSet<String>>>,
}
#[derive(Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum Entry {
    Message {
        team: String,
        /// Owning project ID so shared-store expiry skips other projects and cleans deleted teams.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        project: Option<String>,
        message: Message,
    },
    Run {
        run: Box<Run>,
        #[serde(default)]
        archived_ms: Option<u64>,
    },
    RemovedMessage {
        team: String,
        id: String,
        digest: String,
    },
    RemovedRun {
        id: String,
        project: String,
        jobs: Vec<String>,
        outputs: Vec<String>,
    },
}

#[derive(Debug)]
pub(super) struct Removed;
impl std::fmt::Display for Removed {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("This run was removed from history")
    }
}
impl std::error::Error for Removed {}

fn message_digest(m: &Message) -> String {
    digest(&m.sender, &m.recipient, &m.assignment, &m.text)
}
fn team_key(project: &str, team: &str) -> String {
    crate::workspace::session_id(project, team, "archive")
}
pub(super) fn digest(
    sender: &str,
    recipient: &str,
    assignment: &Option<String>,
    text: &str,
) -> String {
    use sha2::{Digest, Sha256};
    let bytes = serde_json::to_vec(&(sender, recipient, assignment, text)).expect("strings");
    format!("{:x}", Sha256::digest(bytes))[..32].to_owned()
}
impl Ledger {
    fn empty() -> Self {
        Self {
            outputs: Some(BTreeMap::new()),
            ..Self::default()
        }
    }
    pub(super) fn needs_outputs_rebuild(&self) -> bool {
        self.outputs.is_none()
    }
    fn add(&mut self, entry: &Entry) {
        match entry {
            Entry::RemovedMessage { team, id, digest } => {
                self.messages
                    .entry(team.clone())
                    .or_default()
                    .insert(id.clone(), digest.clone());
            }
            Entry::RemovedRun {
                id,
                project,
                jobs,
                outputs,
            } => {
                self.runs.insert(id.clone(), jobs.clone());
                if let Some(index) = &mut self.outputs {
                    index
                        .entry(project.clone())
                        .or_default()
                        .extend(outputs.iter().cloned());
                }
            }
            Entry::Message {
                team, message: m, ..
            } => {
                self.messages
                    .entry(team.clone())
                    .or_default()
                    .insert(m.id.clone(), message_digest(m));
            }
            Entry::Run { run, .. } => {
                self.runs.insert(
                    run.id.clone(),
                    run.jobs.iter().map(|j| j.id.clone()).collect(),
                );
                if let Some(outputs) = &mut self.outputs {
                    let set = outputs.entry(run.project_id.clone()).or_default();
                    for job in &run.jobs {
                        set.extend(job.outputs.iter().cloned());
                    }
                }
            }
        }
    }
}
fn each(path: &Path, mut visit: impl FnMut(Entry)) -> Result<()> {
    let f = match fs::File::open(path.with_file_name(ARCHIVE)) {
        Ok(f) => f,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e.into()),
    };
    for line in BufReader::new(f).split(b'\n') {
        if let Ok(entry) = serde_json::from_slice(&line?) {
            visit(entry);
        }
    }
    Ok(())
}
pub(super) fn attach(path: &Path, s: &mut Store) -> Result<()> {
    let archive_exists = path.with_file_name(ARCHIVE).try_exists()?;
    if s.ledger.is_none()
        || (archive_exists && s.ledger.as_ref().is_some_and(Ledger::needs_outputs_rebuild))
    {
        let mut ledger = Ledger::empty();
        each(path, |entry| ledger.add(&entry))?;
        s.ledger = Some(ledger);
    } else if let Some(ledger) = &mut s.ledger
        && ledger.outputs.is_none()
    {
        ledger.outputs = Some(BTreeMap::new());
    }
    let ledger = s.ledger.as_ref().unwrap();
    for t in &mut s.teams {
        if let Some(map) = ledger.messages.get(&team_key(&t.project_id, &t.id)) {
            t.archived = map.clone();
            for m in &t.messages {
                t.archived.remove(&m.id);
            }
        }
    }
    Ok(())
}
pub(super) fn lookup(root: &Path, s: &Store, id: &str) -> Result<Option<Run>> {
    if let Some(run) = s.runs.iter().find(|r| r.id == id) {
        return Ok(Some(run.clone()));
    }
    if !s.ledger.as_ref().is_some_and(|l| l.runs.contains_key(id)) {
        return Ok(None);
    }
    let mut result = None;
    each(&file(root)?, |entry| match entry {
        Entry::Run { run, .. } if run.id == id => result = Some(Ok(Some(*run))),
        Entry::RemovedRun { id: removed, .. } if removed == id => {
            result = Some(Err(Removed.into()))
        }
        _ => {}
    })?;
    result.context("Archived run is unreadable")?
}
pub(super) fn task_runs(root: &Path, s: &Store, project: &str) -> Result<Vec<Run>> {
    let mut runs = BTreeMap::new();
    each(&file(root)?, |entry| {
        if let Entry::RemovedRun { id, .. } = &entry {
            runs.remove(id);
        } else if let Entry::Run { run, .. } = entry
            && run.project_id == project
            && run.jobs.iter().any(|j| j.result_kind == ResultKind::Task)
            && !s.runs.iter().any(|r| r.id == run.id)
        {
            runs.insert(run.id.clone(), *run);
        }
    })?;
    Ok(runs.into_values().collect())
}
pub(super) fn recorded_outputs(root: &Path, project_id: &str, s: &Store) -> Result<Vec<String>> {
    let mut outputs: Vec<String> = s
        .runs
        .iter()
        .filter(|r| r.project_id == project_id)
        .flat_map(|r| &r.jobs)
        .flat_map(|j| j.outputs.iter().cloned())
        .collect();
    if let Some(indexed) = s.ledger.as_ref().and_then(|l| l.outputs.as_ref()) {
        if let Some(set) = indexed.get(project_id) {
            outputs.extend(set.iter().cloned());
        }
        return Ok(outputs);
    }
    each(&file(root)?, |entry| {
        if let Entry::RemovedRun {
            project,
            outputs: paths,
            ..
        } = &entry
            && project == project_id
        {
            outputs.extend(paths.iter().cloned());
        } else if let Entry::Run { run, .. } = entry
            && run.project_id == project_id
        {
            for job in run.jobs {
                outputs.extend(job.outputs);
            }
        }
    })?;
    Ok(outputs)
}
pub(super) fn used(s: &Store, team: &chat::Team, id: &str) -> bool {
    s.ledger.as_ref().is_some_and(|l| {
        team.rounds.iter().any(|r| {
            l.runs
                .get(r)
                .is_some_and(|jobs| jobs.iter().any(|j| j == id))
        })
    })
}
fn append(path: &Path, entries: &[Entry]) -> Result<()> {
    let mut options = fs::OpenOptions::new();
    options.create(true).append(true).read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut f = options.open(path)?;
    if f.metadata()?.len() > 0 {
        f.seek(SeekFrom::End(-1))?;
        let mut last = [0];
        f.read_exact(&mut last)?;
        if last[0] != b'\n' {
            f.write_all(b"\n")?;
        }
    }
    let mut out = std::io::BufWriter::new(&mut f);
    for item in entries {
        serde_json::to_writer(&mut out, item)?;
        out.write_all(b"\n")?;
    }
    out.flush()?;
    drop(out);
    f.sync_all()?;
    #[cfg(unix)]
    fs::File::open(path.parent().context("Missing archive directory")?)?.sync_all()?;
    Ok(())
}
fn eligible(r: &Run, s: &Store, records: &[Record]) -> bool {
    let team = s
        .teams
        .iter()
        .find(|t| Some(&t.id) == r.chat_team.as_ref() && t.project_id == r.project_id);
    // A Chat round's coordinator holds the live lead, which stays running across rounds.
    let own = r.coordinator.iter().filter(|_| r.chat_team.is_none());
    r.jobs.iter().chain(own).all(|j| {
        !records.iter().any(|rec| {
            (Some(&rec.id) == j.session_id.as_ref() || rec.request_ids.contains(&j.request_id))
                && rec.snapshot.as_ref().is_some_and(|snap| snap.running)
        }) && team.is_none_or(|t| {
            (j.result_kind != ResultKind::Task
                || !t
                    .requests
                    .iter()
                    .any(|req| req.id == j.id && req.state.settled_label().is_none()))
                && !t.information_requests.iter().any(|q| {
                    q.response.is_none()
                        && q.error.is_none()
                        && (q.recipient == j.id || Some(&q.recipient) == j.session_id.as_ref())
                })
                && !t.messages.iter().any(|m| {
                    m.state != DeliveryState::Delivered
                        && (m.sender == j.id
                            || m.recipient == j.id
                            || m.assignment.as_ref() == Some(&j.id))
                })
        })
    })
}
fn stamp(s: &mut Store, project: &str, now: u64) {
    for t in s.teams.iter_mut().filter(|t| t.project_id == project) {
        for m in &mut t.messages {
            if m.state == DeliveryState::Delivered {
                m.settled_ms.get_or_insert(now);
            } else {
                m.settled_ms = None;
            }
        }
    }
}

fn pins<'a>(t: &'a chat::Team, s: &'a Store) -> impl Fn(&Message) -> bool + 'a {
    let marker = t
        .messages
        .iter()
        .rfind(|m| {
            m.recipient == chat::LEAD_RECIPIENT && m.text.contains(chat::LEAD_CONTRACT_MARKER)
        })
        .map(|m| &m.id);
    // Pending handoffs and closed questions can be dropped later; keep the newest delivered
    // message so sequence numbering never restarts past a tombstoned `mode-` / `role-update-` ID.
    let last_delivered = t
        .messages
        .iter()
        .rfind(|m| m.state == DeliveryState::Delivered)
        .map(|m| &m.id);
    let open: HashSet<_> = s
        .runs
        .iter()
        .filter(|r| {
            r.project_id == t.project_id && !matches!(r.state, State::Complete | State::Stopped)
        })
        .flat_map(|r| r.jobs.iter().chain(&r.coordinator))
        .map(|j| j.id.as_str())
        .collect();
    move |m| {
        m.state != DeliveryState::Delivered
            || m.id.starts_with(AUTO_NOTE)
            || marker == Some(&m.id)
            || last_delivered == Some(&m.id)
            || t.pending_handoff
                .as_ref()
                .is_some_and(|h| h.message_id == m.id)
            || chat::message_question(&t.information_requests, m)
                .is_some_and(|q| q.response.is_none() && q.error.is_none())
            || open.contains(m.sender.as_str())
            || open.contains(m.recipient.as_str())
            || m.assignment.as_deref().is_some_and(|id| open.contains(id))
    }
}

pub(super) fn compact(root: &Path, s: &mut Store, project: &str, records: &[Record]) -> Result<()> {
    let now = now_ms();
    stamp(s, project, now);
    let mut latest_regular = HashSet::new();
    let mut seen_regular = HashSet::new();
    for r in s.runs.iter().rev() {
        if r.project_id == project && r.chat_team.is_none() {
            let kind = match r.kind {
                Kind::Scan => 0u8,
                Kind::Implementation => 1u8,
            };
            if seen_regular.insert((r.task.as_deref(), kind)) {
                latest_regular.insert(r.id.as_str());
            }
        }
    }
    let mut groups: BTreeMap<_, Vec<_>> = BTreeMap::new();
    for r in &s.runs {
        if r.project_id == project && matches!(r.state, State::Complete | State::Stopped) {
            groups.entry(&r.chat_team).or_default().push(r);
        }
    }
    let mut entries = vec![];
    let mut archived = HashSet::new();
    for group in groups.values().filter(|g| g.len() > 25) {
        for r in &group[..group.len() - 20] {
            if !latest_regular.contains(r.id.as_str()) && eligible(r, s, records) {
                archived.insert(r.id.clone());
                entries.push(Entry::Run {
                    run: Box::new((*r).clone()),
                    archived_ms: Some(now),
                });
            }
        }
    }
    for t in s
        .teams
        .iter()
        .filter(|t| t.project_id == project && t.messages.len() > 250)
    {
        let pinned = pins(t, s);
        for m in &t.messages[..t.messages.len() - 200] {
            if pinned(m)
                || m.assignment.as_ref().is_some_and(|id| {
                    s.runs.iter().any(|r| {
                        r.chat_team.as_ref() == Some(&t.id)
                            && !archived.contains(&r.id)
                            && r.jobs.iter().any(|j| j.id == *id)
                    })
                })
            {
                continue;
            }
            entries.push(Entry::Message {
                team: team_key(project, &t.id),
                project: Some(project.to_owned()),
                message: m.clone(),
            });
        }
    }
    if entries.is_empty() {
        return Ok(());
    }
    append(&file(root)?.with_file_name(ARCHIVE), &entries)?;
    let ledger = s.ledger.get_or_insert_with(Ledger::empty);
    let mut removed: BTreeMap<String, HashSet<String>> = BTreeMap::new();
    for entry in entries {
        ledger.add(&entry);
        if let Entry::Message { team, message, .. } = entry {
            removed.entry(team).or_default().insert(message.id);
        }
    }
    s.runs.retain(|r| !archived.contains(&r.id));
    for t in &mut s.teams {
        t.finished
            .rounds
            .extend(t.rounds.iter().filter(|id| archived.contains(*id)).cloned());
        let key = team_key(&t.project_id, &t.id);
        if let Some(ids) = removed.get(&key) {
            t.messages.retain(|m| !ids.contains(&m.id));
            t.archived = ledger.messages[&key].clone();
        }
    }
    Ok(())
}

#[derive(Default)]
struct SavedChats {
    ids: HashSet<String>,
    delivered: BTreeMap<String, HashSet<String>>,
    shortened: HashSet<String>,
}

enum SavedHistory {
    Loaded(SavedChats),
    /// Corrupt, unreadable, or unrecognized history: keep completed task reports rather than lose them.
    Unreadable,
}

impl SavedHistory {
    fn load(root: &Path, project: &str) -> Self {
        let saved = match crate::chat_history::read(root, project) {
            Ok(saved) => saved,
            Err(_) => return Self::Unreadable,
        };
        let mut parsed = SavedChats::default();
        let Some(doc) = saved.document else {
            return Self::Loaded(parsed);
        };
        let Some(chats) = doc.get("chats").and_then(serde_json::Value::as_array) else {
            return Self::Unreadable;
        };
        for chat in chats {
            let Some(chat_id) = chat.get("id").and_then(serde_json::Value::as_str) else {
                continue;
            };
            parsed.ids.insert(chat_id.to_owned());
            if let Some(marks) = chat
                .get("archivedFor")
                .and_then(serde_json::Value::as_array)
            {
                for mark in marks.iter().filter_map(serde_json::Value::as_str) {
                    if let Some(task_id) = mark.strip_prefix(CHAT_TASK_MARK_PREFIX) {
                        parsed
                            .delivered
                            .entry(chat_id.to_owned())
                            .or_default()
                            .insert(task_id.to_owned());
                    }
                }
            }
            if let Some(entries) = chat.get("entries").and_then(serde_json::Value::as_array) {
                for entry in entries {
                    if entry.get("kind").and_then(serde_json::Value::as_str) != Some("files") {
                        continue;
                    }
                    let Some(task_id) = entry.get("taskId").and_then(serde_json::Value::as_str)
                    else {
                        continue;
                    };
                    parsed
                        .delivered
                        .entry(chat_id.to_owned())
                        .or_default()
                        .insert(task_id.to_owned());
                    if entry.get("shortened").and_then(serde_json::Value::as_bool) == Some(true) {
                        parsed.shortened.insert(task_id.to_owned());
                    }
                }
            }
        }
        Self::Loaded(parsed)
    }

    fn keeps_shortened(&self, job_id: &str) -> bool {
        match self {
            Self::Unreadable => true,
            Self::Loaded(chats) => chats.shortened.contains(job_id),
        }
    }

    fn awaits_routing(&self, chat_id: &str, job_id: &str) -> bool {
        match self {
            Self::Unreadable => true,
            Self::Loaded(chats) => {
                chats.ids.contains(chat_id)
                    && !chats
                        .delivered
                        .get(chat_id)
                        .is_some_and(|tasks| tasks.contains(job_id))
            }
        }
    }
}

fn kept_chat_task_run(
    root: &Path,
    teams: &BTreeMap<String, &chat::Team>,
    project: &str,
    run: &Run,
    saved: &mut Option<SavedHistory>,
) -> bool {
    let candidates: Vec<_> = run
        .jobs
        .iter()
        .filter(|job| {
            job.result_kind == ResultKind::Task
                && job.state == JobState::Complete
                && (!job.outputs.is_empty()
                    || job.summary.as_deref().is_some_and(|s| !s.trim().is_empty()))
        })
        .collect();
    if candidates.is_empty() {
        return false;
    }
    let history = saved.get_or_insert_with(|| SavedHistory::load(root, project));
    let team = run
        .chat_team
        .as_deref()
        .and_then(|id| teams.get(&team_key(project, id)));
    candidates.into_iter().any(|job| {
        if history.keeps_shortened(&job.id) {
            return true;
        }
        let Some(team) = team else {
            return false;
        };
        let req = team
            .requests
            .iter()
            .find(|req| req.action == chat::WorkflowAction::StartTask && req.id == job.id);
        match (
            team.active_chat.as_deref(),
            req.and_then(|r| r.chat_id.as_deref()),
        ) {
            (Some(active), Some(owner)) if owner == active => true,
            // Matches `liveEntries` (`chatHistory.ts`), which shows legacy tasks without a chatId.
            (Some(_), None) => true,
            (_, Some(owner)) => history.awaits_routing(owner, &job.id),
            (None, None) => false,
        }
    })
}

/// What one cleanup would do. Building it changes nothing, so previews share cleanup's rules.
struct Expiry {
    path: PathBuf,
    /// The rewritten archive, or `None` when it stays as it is.
    bytes: Option<Vec<u8>>,
    /// Tombstones for hot messages.
    removed: Vec<Entry>,
    messages: BTreeSet<(String, String)>,
    runs: BTreeSet<String>,
}

fn plan_expiry(
    root: &Path,
    s: &Store,
    project: &str,
    keep_ms: u64,
    now: u64,
    needed: &dyn Fn(&str) -> bool,
) -> Result<Expiry> {
    let old = |time| now.saturating_sub(time) > keep_ms;
    let path = file(root)?.with_file_name(ARCHIVE);
    let original = match fs::read(&path) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => vec![],
        Err(e) => return Err(e.into()),
    };
    let mut bytes = Vec::new();
    let mut removed = vec![];
    let mut messages = BTreeSet::new();
    let mut runs = BTreeSet::new();
    let teams: BTreeMap<_, _> = s
        .teams
        .iter()
        .map(|t| (team_key(&t.project_id, &t.id), t))
        .collect();
    let owns_message = |team: &str, owner: Option<&str>| match teams.get(team) {
        Some(t) => t.project_id == project && owner.is_none_or(|p| p == project),
        None => owner == Some(project),
    };
    for (team, t) in &teams {
        if t.project_id != project {
            continue;
        }
        let pinned = pins(t, s);
        for m in &t.messages {
            if m.settled_ms.is_some_and(old) && !pinned(m) {
                messages.insert((team.clone(), m.id.clone()));
                removed.push(Entry::RemovedMessage {
                    team: team.clone(),
                    id: m.id.clone(),
                    digest: message_digest(m),
                });
            }
        }
    }
    let mut saved_history = None;
    for line in original.split_inclusive(|b| *b == b'\n') {
        let replacement = match serde_json::from_slice(line) {
            Ok(Entry::Message {
                team,
                project: owner,
                mut message,
            }) if message.state == DeliveryState::Delivered
                && owns_message(&team, owner.as_deref())
                && !teams
                    .get(&team)
                    .is_some_and(|t| t.messages.iter().any(|m| m.id == message.id)) =>
            {
                match message.settled_ms {
                    None => {
                        message.settled_ms = Some(now);
                        Some(Entry::Message {
                            team,
                            project: Some(project.to_owned()),
                            message,
                        })
                    }
                    Some(ms) if old(ms) => Some(Entry::RemovedMessage {
                        team,
                        digest: message_digest(&message),
                        id: message.id,
                    }),
                    _ => None,
                }
            }
            Ok(Entry::Run { run, archived_ms })
                if run.project_id == project
                    && matches!(run.state, State::Complete | State::Stopped)
                    && !s.runs.iter().any(|r| r.id == run.id) =>
            {
                match archived_ms {
                    None => Some(Entry::Run {
                        run,
                        archived_ms: Some(now),
                    }),
                    Some(ms)
                        if old(ms)
                            && !needed(&run.id)
                            && !run
                                .jobs
                                .iter()
                                .chain(&run.coordinator)
                                .any(|j| needed(&j.id))
                            && !kept_chat_task_run(
                                root,
                                &teams,
                                project,
                                &run,
                                &mut saved_history,
                            ) =>
                    {
                        Some(Entry::RemovedRun {
                            id: run.id,
                            project: run.project_id,
                            jobs: run.jobs.iter().map(|j| j.id.clone()).collect(),
                            outputs: run.jobs.into_iter().flat_map(|j| j.outputs).collect(),
                        })
                    }
                    _ => None,
                }
            }
            _ => None,
        };
        if let Some(entry) = replacement {
            match &entry {
                Entry::RemovedMessage { team, id, .. } => {
                    messages.insert((team.clone(), id.clone()));
                }
                Entry::RemovedRun { id, .. } => {
                    runs.insert(id.clone());
                }
                _ => {}
            }
            serde_json::to_writer(&mut bytes, &entry)?;
            bytes.push(b'\n');
        } else {
            bytes.extend_from_slice(line);
        }
    }
    if !removed.is_empty() && !bytes.is_empty() && !bytes.ends_with(b"\n") {
        bytes.push(b'\n');
    }
    for entry in &removed {
        serde_json::to_writer(&mut bytes, entry)?;
        bytes.push(b'\n');
    }
    Ok(Expiry {
        path,
        bytes: (bytes != original).then_some(bytes),
        removed,
        messages,
        runs,
    })
}

/// Counts what [`expire`] would remove now, without writing or stamping anything.
pub(super) fn preview(
    root: &Path,
    s: &Store,
    project: &str,
    keep_ms: u64,
    now: u64,
    needed: &dyn Fn(&str) -> bool,
) -> Result<HistoryPreview> {
    let plan = plan_expiry(root, s, project, keep_ms, now, needed)?;
    Ok(HistoryPreview {
        messages: plan.messages.len(),
        runs: plan.runs.len(),
    })
}

pub(super) fn expire(
    root: &Path,
    s: &mut Store,
    project: &str,
    keep_ms: u64,
    now: u64,
    needed: &dyn Fn(&str) -> bool,
) -> Result<()> {
    let Expiry {
        path,
        bytes,
        removed,
        ..
    } = plan_expiry(root, s, project, keep_ms, now, needed)?;
    // Archive replacements have the same ledger keys. Only hot removals add keys.
    if let Some(bytes) = bytes {
        crate::workspace::atomic_write(&path, &bytes)?;
    }
    stamp(s, project, now);
    if !removed.is_empty() {
        let ledger = s.ledger.get_or_insert_with(Ledger::empty);
        for entry in &removed {
            ledger.add(entry);
        }
        for t in s.teams.iter_mut().filter(|t| t.project_id == project) {
            let key = team_key(project, &t.id);
            for entry in &removed {
                if let Entry::RemovedMessage { team, id, digest } = entry
                    && *team == key
                {
                    t.archived.insert(id.clone(), digest.clone());
                }
            }
            t.messages.retain(|m| !t.archived.contains_key(&m.id));
        }
    }
    Ok(())
}
