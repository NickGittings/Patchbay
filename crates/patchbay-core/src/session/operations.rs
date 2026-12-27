use super::*;
use std::sync::Condvar;

#[derive(Default)]
pub(crate) struct Keys {
    held: Mutex<HashSet<PathBuf>>,
    changed: Condvar,
}
pub(crate) struct Guard<'a>(&'a Keys, Vec<PathBuf>);
impl Drop for Guard<'_> {
    fn drop(&mut self) {
        let mut held = self.0.held.lock().unwrap();
        for key in &self.1 {
            held.remove(key);
        }
        self.0.changed.notify_all();
    }
}
impl Keys {
    pub(crate) fn acquire(
        &self,
        keys: Vec<PathBuf>,
        timeout: Option<Duration>,
    ) -> Option<Guard<'_>> {
        let mut held = self.held.lock().unwrap();
        let start = Instant::now();
        while keys.iter().any(|k| held.contains(k)) {
            held = if let Some(t) = timeout {
                let left = t.checked_sub(start.elapsed())?;
                self.changed.wait_timeout(held, left).unwrap().0
            } else {
                self.changed.wait(held).unwrap()
            };
        }
        held.extend(keys.iter().cloned());
        Some(Guard(self, keys))
    }
    pub(super) fn drain(&self) {
        drop(
            self.changed
                .wait_while(self.held.lock().unwrap(), |h| !h.is_empty())
                .unwrap(),
        );
    }
}
pub(super) fn project(id: &str) -> PathBuf {
    format!("project:{id}").into()
}
/// Lock keys only: a repository Git can't read must not stop a terminal opening to repair it, and
/// a missing folder is reported by the operation itself.
pub(super) fn repos(root: &Path) -> Vec<PathBuf> {
    root.canonicalize()
        .unwrap_or_else(|_| root.to_path_buf())
        .ancestors()
        .map(|dir| (dir, dir.join(".git")))
        .filter(|(_, entry)| entry.exists())
        .map(|(dir, entry)| crate::git::common_dir(dir).unwrap_or(entry))
        .collect()
}
pub(super) struct Reservation {
    pub request: String,
    pub name: String,
    pub cwd: PathBuf,
    pub exclusive: bool,
    pub purpose: crate::pty::LaunchPurpose,
    pub adapter: Option<Adapter>,
    pub conversation: Option<String>,
}
impl Reservation {
    pub fn new(request: &str, m: &Metadata, s: &SessionSpec) -> Self {
        Self {
            request: request.into(),
            name: m.name.clone(),
            cwd: s.cwd.clone(),
            exclusive: s.exclusive_cwd,
            purpose: s.purpose,
            adapter: m.adapter,
            conversation: m.conversation_id.clone(),
        }
    }
}
pub(super) struct Ticket<'a>(pub &'a Service, pub String);
impl Drop for Ticket<'_> {
    fn drop(&mut self) {
        self.0.spawning.lock().unwrap().remove(&self.1);
        self.0.spawned.notify_all();
    }
}
impl Service {
    pub(super) fn operation(&self, keys: Vec<PathBuf>) -> Result<Guard<'_>> {
        let guard = self.operation.acquire(keys, None).unwrap();
        anyhow::ensure!(
            !self.stopping.load(Ordering::Acquire) && !self.shutdown.load(Ordering::Acquire),
            "Sessions are stopping; retry after they finish"
        );
        Ok(guard)
    }
    pub(super) fn session_key(&self, id: &str) -> PathBuf {
        self.records
            .lock()
            .unwrap()
            .get(id)
            .map_or_else(|| project(id), |r| project(&r.metadata.project_id))
    }
    pub(super) fn input(&self, id: &str) -> Result<Guard<'_>> {
        self.inputs
            .acquire(vec![id.into()], Some(Duration::from_secs(2)))
            .context(crate::pty::INPUT_STALLED)
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn overlapping_keys_are_exclusive_and_released_together() {
        let keys = Keys::default();
        let a = keys
            .acquire(vec![project("a"), "/repo".into()], None)
            .unwrap();
        let attempt = || keys.acquire(vec![project("b"), "/repo".into()], Some(Duration::ZERO));
        assert!(attempt().is_none());
        assert!(
            keys.acquire(vec![project("b")], Some(Duration::ZERO))
                .is_some()
        );
        drop(a);
        assert!(attempt().is_some());
    }
    #[test]
    fn unreadable_repositories_and_missing_folders_still_give_keys() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        std::fs::create_dir_all(&dir).unwrap();
        let dir = dir.canonicalize().unwrap();
        std::fs::write(dir.join(".git"), "gitdir: /nonexistent/pruned").unwrap();
        assert!(repos(&dir).contains(&dir.join(".git")));
        assert!(repos(&dir.join("gone")).contains(&dir.join(".git")));
        std::fs::remove_dir_all(dir).unwrap();
    }
}
