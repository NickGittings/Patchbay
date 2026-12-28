use super::*;
use std::collections::BTreeSet;
use std::fs;

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Header {
    version: u8,
    started_ms: u64,
    end: u64,
    truncated: bool,
}

#[derive(Default)]
pub(super) struct Files {
    saved: BTreeMap<PathBuf, (u64, u64)>,
    current: BTreeSet<PathBuf>,
    previous: BTreeSet<PathBuf>,
    floor: u64,
}
fn path(dir: &Path, id: &str, generation: u64) -> PathBuf {
    dir.join("session-output").join(format!(
        "{}-{generation}.out",
        crate::workspace::session_id("output", id, "")
    ))
}
fn references(dir: &Path, records: &BTreeMap<String, Record>) -> BTreeSet<PathBuf> {
    records
        .values()
        .flat_map(|r| {
            r.snapshot
                .iter()
                .chain(&r.history)
                .map(|s| path(dir, &r.id, s.generation))
        })
        .collect()
}
fn read(p: &Path) -> Result<(Header, Vec<u8>)> {
    let mut bytes = fs::read(p)?;
    let i = bytes
        .iter()
        .position(|&b| b == b'\n')
        .context("Missing output header")?;
    let h: Header = serde_json::from_slice(&bytes[..i])?;
    let data = bytes.split_off(i + 1);
    anyhow::ensure!(
        h.version == 1 && data.len() == usize::try_from(h.end)?.min(PERSISTED_OUTPUT)
            || h.version == 1 && h.truncated && data.len() <= usize::try_from(h.end)?,
        "Invalid output"
    );
    Ok((h, data))
}
impl Files {
    pub(super) fn load(dir: &Path, records: &mut BTreeMap<String, Record>) -> Result<Self> {
        let mut files = Self {
            current: references(dir, records),
            floor: damaged_floor(dir)?,
            ..Self::default()
        };
        for r in records.values_mut() {
            for s in r.snapshot.iter_mut().chain(&mut r.history) {
                let p = path(dir, &r.id, s.generation);
                if let Ok((h, data)) = read(&p)
                    && h.started_ms == s.started_ms
                    && h.end >= s.end
                {
                    s.end = h.end;
                    s.data = data;
                    s.truncated = h.truncated;
                    files.saved.insert(p, (s.started_ms, s.end));
                } else if s.data.is_empty() && s.end > 0 {
                    s.truncated = true;
                }
            }
        }
        if let Ok(previous) = read_records(&dir.join("sessions.previous.json")) {
            files.previous = references(dir, &previous);
            if let Ok(entries) = fs::read_dir(dir.join("session-output")) {
                for entry in entries.flatten() {
                    files.sweep(&entry.path());
                }
            }
        }
        Ok(files)
    }
    fn sweep(&mut self, p: &Path) {
        if self.current.contains(p) || self.previous.contains(p) {
            return;
        }
        let Some(name) = p
            .file_name()
            .and_then(|s| s.to_str())
            .and_then(|s| s.strip_suffix(".out"))
        else {
            return;
        };
        if name.starts_with("s-")
            && name
                .rsplit_once('-')
                .and_then(|(_, n)| n.parse::<u64>().ok())
                .is_some_and(|g| g > self.floor)
            && read(p).is_ok()
            && fs::remove_file(p).is_ok()
        {
            self.saved.remove(p);
        }
    }
    pub(super) fn persist(&mut self, svc: &Service) -> Result<()> {
        let dir = &svc.dir;
        let output_dir = dir.join("session-output");
        if !output_dir.is_dir() {
            self.saved.clear();
        }
        let mut pending = Vec::new();
        let mut records = BTreeMap::new();
        for r in svc.records.lock().unwrap().values() {
            let mut meta = r.metadata_only();
            let live = svc.pty.snapshot_with(&r.id, 0);
            if live.is_some() {
                meta.snapshot = live;
            }
            for (slot, (s, source)) in meta
                .snapshot
                .iter_mut()
                .zip(std::iter::once(r.snapshot.as_ref()))
                .map(|pair| (None, pair))
                .chain(
                    meta.history
                        .iter_mut()
                        .zip(r.history.iter().map(Some))
                        .enumerate()
                        .map(|(i, pair)| (Some(i), pair)),
                )
            {
                let p = path(dir, &r.id, s.generation);
                if self.saved.get(&p) == Some(&(s.started_ms, s.end)) {
                    continue;
                }
                if let Some(original) = source.filter(|o| {
                    o.generation == s.generation
                        && o.started_ms == s.started_ms
                        && o.end == s.end
                        && !o.data.is_empty()
                }) {
                    s.data = original.data[original.data.len().saturating_sub(PERSISTED_OUTPUT)..]
                        .to_vec();
                } else if let Some(snapshot) = svc
                    .pty
                    .snapshot_with(&r.id, PERSISTED_OUTPUT)
                    .filter(|o| o.generation == s.generation && o.started_ms == s.started_ms)
                {
                    *s = snapshot;
                }
                if s.data.is_empty() {
                    continue;
                }
                s.truncated |= s.end > u64::try_from(s.data.len())?;
                pending.push((
                    r.id.clone(),
                    slot,
                    p,
                    Header {
                        version: 1,
                        started_ms: s.started_ms,
                        end: s.end,
                        truncated: s.truncated,
                    },
                    std::mem::take(&mut s.data),
                ));
            }
            records.insert(r.id.clone(), meta);
        }
        let folder_failed = !pending.is_empty()
            && !output_dir.is_dir()
            && crate::workspace::private_dir(&output_dir)
                .inspect_err(|error| eprintln!("Could not create session output folder: {error}"))
                .is_err();
        for (id, slot, p, h, data) in pending {
            let outcome = (!folder_failed).then(|| -> Result<()> {
                if !self.saved.contains_key(&p) && p.try_exists()? {
                    read(&p)?;
                }
                let mut bytes = serde_json::to_vec(&h)?;
                bytes.push(b'\n');
                bytes.extend_from_slice(&data);
                crate::workspace::write_prepared(&p, &bytes)
            });
            match outcome {
                Some(Ok(())) => {
                    self.saved.insert(p, (h.started_ms, h.end));
                }
                failure => {
                    if let Some(Err(error)) = failure {
                        eprintln!("Could not persist session output {}: {error}", p.display());
                    }
                    if let Some(rec) = records.get_mut(&id) {
                        let target = match slot {
                            None => rec.snapshot.as_mut(),
                            Some(i) => rec.history.get_mut(i),
                        };
                        if let Some(s) = target {
                            s.data = data;
                        }
                    }
                }
            }
        }
        let file = dir.join("sessions.json");
        let copied = file.try_exists()? && recovery::keep_previous(&file).is_ok();
        atomic_write(&file, &serde_json::to_vec(&records)?)?;
        let old = std::mem::replace(&mut self.current, references(dir, &records));
        let obsolete = if copied {
            std::mem::replace(&mut self.previous, old)
        } else {
            old
        };
        for p in obsolete {
            self.sweep(&p);
        }
        Ok(())
    }
}
