//! Append durable copies before removing settled entries from the coordination store.
use super::*;
use chat::{DeliveryState, Message};
use std::collections::BTreeSet;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Write};
pub(super) const ARCHIVE: &str = "orchestration-archive.jsonl";
const AUTO_NOTE: &str = "note-auto-";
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
    Message { team: String, message: Message },
    Run { run: Box<Run> },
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
            Entry::Message { team, message: m } => {
                self.messages.entry(team.clone()).or_default().insert(
                    m.id.clone(),
                    digest(&m.sender, &m.recipient, &m.assignment, &m.text),
                );
            }
            Entry::Run { run } => {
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
    each(&file(root)?, |entry| {
        if let Entry::Run { run } = entry
            && run.id == id
        {
            result = Some(*run);
        }
    })?;
    Ok(Some(result.context("Archived run is unreadable")?))
}
pub(super) fn task_runs(root: &Path, s: &Store, project: &str) -> Result<Vec<Run>> {
    let mut runs = BTreeMap::new();
    each(&file(root)?, |entry| {
        if let Entry::Run { run } = entry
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
        if let Entry::Run { run } = entry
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
pub(super) fn compact(root: &Path, s: &mut Store, project: &str, records: &[Record]) -> Result<()> {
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
                });
            }
        }
    }
    for t in s
        .teams
        .iter()
        .filter(|t| t.project_id == project && t.messages.len() > 250)
    {
        let marker = t
            .messages
            .iter()
            .rfind(|m| {
                m.recipient == chat::LEAD_RECIPIENT && m.text.contains(chat::LEAD_CONTRACT_MARKER)
            })
            .map(|m| &m.id);
        for m in &t.messages[..t.messages.len() - 200] {
            if m.state != DeliveryState::Delivered
                || m.id.starts_with(AUTO_NOTE)
                || marker == Some(&m.id)
                || t.pending_handoff
                    .as_ref()
                    .is_some_and(|h| h.message_id == m.id)
            {
                continue;
            }
            if m.assignment.as_ref().is_some_and(|id| {
                s.runs.iter().any(|r| {
                    r.chat_team.as_ref() == Some(&t.id)
                        && !archived.contains(&r.id)
                        && r.jobs.iter().any(|j| j.id == *id)
                })
            }) {
                continue;
            }
            entries.push(Entry::Message {
                team: team_key(project, &t.id),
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
        if let Entry::Message { team, message } = entry {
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
