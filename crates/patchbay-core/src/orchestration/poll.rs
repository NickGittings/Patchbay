use super::*;

/// Identity of an atomically replaced coordination store.
/// # Errors
/// Fails when Git or the file metadata is unavailable.
pub fn revision(root: &Path) -> Result<String> {
    let meta = match fs::metadata(file(root)?) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok("absent".into()),
        Err(e) => return Err(e.into()),
    };
    #[cfg(unix)]
    let inode = std::os::unix::fs::MetadataExt::ino(&meta);
    // Without inodes, a coarse clock can give two saves of equal length the same stamp.
    #[cfg(not(unix))]
    let inode = content_stamp(&file(root)?)?;
    Ok(format!(
        "{}-{}-{}",
        inode,
        meta.modified()?
            .duration_since(std::time::UNIX_EPOCH)?
            .as_nanos(),
        meta.len()
    ))
}
#[cfg(any(not(unix), test))]
pub(super) fn content_stamp(path: &Path) -> Result<u64> {
    let mut hash = std::collections::hash_map::DefaultHasher::new();
    fs::read(path)?.hash(&mut hash);
    Ok(hash.finish())
}
/// Hash lifecycle and coordination inputs only.
/// # Errors
/// Fails if record metadata cannot be encoded.
pub fn records_key(records: &[Record], project: &str) -> Result<u64> {
    let mut key = std::collections::hash_map::DefaultHasher::new();
    for r in records.iter().filter(|r| r.metadata.project_id == project) {
        let state = |s: &crate::pty::Snapshot| {
            (
                s.generation,
                s.started_ms,
                s.running,
                s.exit_code,
                s.exited_ms,
                s.chat_startup,
                s.last_reply,
                s.status.clone(),
            )
        };
        serde_json::to_vec(&(
            &r.id,
            &r.metadata,
            &r.spec,
            &r.request_ids,
            r.interrupted,
            r.role_briefed,
            &r.handed_to,
            r.snapshot.as_ref().map(state),
            r.history.iter().map(state).collect::<Vec<_>>(),
        ))?
        .hash(&mut key);
    }
    Ok(key.finish())
}
/// Read both parts under the same lock and return the matching revision.
/// # Errors
/// Fails if the store cannot be read.
pub fn snapshot(root: &Path, project: &str) -> Result<(String, Vec<chat::Team>, Vec<Run>)> {
    let stamp = revision(root)?;
    if stamp == "absent" {
        return Ok((stamp, vec![], vec![]));
    }
    let _guard = store_lock(root)?;
    let store = load(root)?;
    Ok((
        revision(root)?,
        store
            .teams
            .into_iter()
            .filter(|t| t.project_id == project)
            .collect(),
        store
            .runs
            .into_iter()
            .filter(|r| r.project_id == project)
            .collect(),
    ))
}
/// Whether repeating a pass over `records`, listed at `sampled_ms`, would change nothing.
#[must_use]
pub fn settled_for_polling(
    teams: &[chat::Team],
    runs: &[Run],
    records: &[Record],
    sampled_ms: u64,
) -> bool {
    !runs
        .iter()
        // As in `reconcile_at`: finished runs stay as they are, and a Chat round's coordinator is
        // the lead, which stays `Running` without a launch of its own.
        .filter(|r| !matches!(r.state, State::Complete | State::Stopped))
        .flat_map(|r| {
            let own = r.coordinator.iter().filter(|_| r.chat_team.is_none());
            r.jobs.iter().chain(own)
        })
        .any(|j| {
            matches!(j.state, JobState::Launching | JobState::Integrating)
                // Reconciling skipped a launch newer than the sample.
                || (matches!(j.state, JobState::Running | JobState::Pending)
                    && j.launched_ms > sampled_ms)
                || (j.state == JobState::Running
                    && !records.iter().any(|r| {
                        j.session_id.as_ref() == Some(&r.id)
                            && r.request_ids.contains(&j.request_id)
                    }))
        })
        && !teams.iter().any(|t| {
            t.reset.is_some()
                || t.messages.iter().any(|m| {
                    m.state == chat::DeliveryState::Sending
                        || (m.state == chat::DeliveryState::Pending && !m.passive)
                })
                || (t.recovery
                    && records.iter().any(|r| {
                        r.id == t.lead.session_id && r.snapshot.as_ref().is_some_and(|s| s.running)
                    }))
        })
}
