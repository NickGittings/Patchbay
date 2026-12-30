//! Local subscription usage snapshots and opt-in Claude status-line capture.
use crate::codex::{EVENT_MSG, TOKEN_COUNT};
use crate::{adapters::Adapter, agent_hooks};
use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

const TAIL_BYTES: u64 = 256 * 1024;
const INPUT_LIMIT: u64 = 1024 * 1024;
/// Session logs selected by modification time, regardless of their start date.
const CODEX_FILES: usize = 8;
/// Codex windows shorter than this (about the geometric mean of 5 hours and a week) are
/// the 5-hour window, longer ones the weekly window.
const WINDOW_SPLIT_MINUTES: u64 = 1739;
/// A capture with unchanged values still refreshes `observed_ms` this often.
const OBSERVED_REFRESH_MS: u64 = 60_000;
const RESET_ROUND_MS: u64 = 60_000;
/// Per-session Claude readings, beside `claude.json`.
const SESSIONS_FILE: &str = "claude-sessions.json";
/// Longer than the weekly window, so a session seen in the current window is never forgotten.
const SESSION_TTL_MS: u64 = 8 * 24 * 60 * 60 * 1000;
const SESSION_CAP: usize = 64;
/// How long a capture waits for another session's capture to finish before skipping.
const LOCK_WAIT: std::time::Duration = std::time::Duration::from_millis(100);
/// After the chained shell exits, how long a background child may keep its output open.
const EXIT_GRACE: std::time::Duration = std::time::Duration::from_millis(200);
/// File names of the executables Patchbay installs as a status-line reporter.
const REPORTER_NAMES: [&str; 4] = [
    "patchbay-status-v1",
    "patchbay-status-v1.exe",
    "patchbay-sessiond",
    "patchbay-sessiond.exe",
];
/// Marks a usage folder already restricted to this user, on Windows.
const SECURED_FILE: &str = ".secured";
/// Starts a Windows status line whose paths need quoting.
const ENCODED_PREFIX: &str = "powershell.exe -NoProfile -NonInteractive -EncodedCommand ";
/// Set on a chained status line, so a Patchbay reporter it runs never chains again.
const CHAINED_ENV: &str = "PATCHBAY_STATUS_LINE_CHAINED";

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Window {
    pub used_percent: f64,
    pub resets_at_ms: u64,
    pub window_minutes: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderUsage {
    pub provider: Adapter,
    /// With several quota groups, the most used group's window.
    pub five_hour: Option<Window>,
    pub weekly: Option<Window>,
    pub observed_ms: u64,
    /// Separate quotas within one provider (Antigravity's model groups); empty for one quota.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub groups: Vec<UsageGroup>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageGroup {
    pub name: String,
    pub five_hour: Option<Window>,
    pub weekly: Option<Window>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StatusLine {
    pub installed: bool,
    pub chained: Option<String>,
    pub source: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Usage {
    pub claude: Option<ProviderUsage>,
    pub codex: Option<ProviderUsage>,
    pub antigravity: Option<ProviderUsage>,
    pub muse: Option<ProviderUsage>,
    /// Always none: OpenCode runs only local models, which spend no subscription.
    pub opencode: Option<ProviderUsage>,
    /// Absent when Claude's settings can't be read; Claude's error says why.
    pub claude_capture: Option<StatusLine>,
    /// Each provider fails on its own, so one bad configuration never hides another.
    pub errors: BTreeMap<Adapter, String>,
}

impl Usage {
    /// Every provider has a slot: a new [`Adapter`] must decide how its usage is read.
    #[must_use]
    pub fn provider(&self, provider: Adapter) -> Option<&ProviderUsage> {
        match provider {
            Adapter::Claude => self.claude.as_ref(),
            Adapter::Codex => self.codex.as_ref(),
            Adapter::Antigravity => self.antigravity.as_ref(),
            Adapter::Muse => self.muse.as_ref(),
            Adapter::OpenCode => self.opencode.as_ref(),
        }
    }
    fn slot(&mut self, provider: Adapter) -> &mut Option<ProviderUsage> {
        match provider {
            Adapter::Claude => &mut self.claude,
            Adapter::Codex => &mut self.codex,
            Adapter::Antigravity => &mut self.antigravity,
            Adapter::Muse => &mut self.muse,
            Adapter::OpenCode => &mut self.opencode,
        }
    }

    /// Whether `provider` has a fully spent window that has not reset yet. With quota groups,
    /// any spent group counts, since which group a session draws on isn't known.
    #[must_use]
    pub fn exhausted(&self, provider: Adapter, now_ms: u64) -> bool {
        self.provider(provider).is_some_and(|usage| {
            let groups = usage.groups.iter().map(|g| [&g.five_hour, &g.weekly]);
            [[&usage.five_hour, &usage.weekly]]
                .into_iter()
                .chain(groups)
                .flatten()
                .flatten()
                .any(|w| w.used_percent >= 100.0 && w.resets_at_ms > now_ms)
        })
    }
}

fn worst_window(groups: &[UsageGroup], pick: fn(&UsageGroup) -> &Option<Window>) -> Option<Window> {
    groups
        .iter()
        .filter_map(|g| pick(g).as_ref())
        .max_by(|a, b| {
            a.used_percent
                .total_cmp(&b.used_percent)
                .then_with(|| a.resets_at_ms.cmp(&b.resets_at_ms))
        })
        .cloned()
}

impl ProviderUsage {
    fn expire(&mut self, now_ms: u64) {
        if self.groups.is_empty() {
            for window in [&mut self.five_hour, &mut self.weekly] {
                if window.as_ref().is_some_and(|w| w.resets_at_ms <= now_ms) {
                    *window = None;
                }
            }
        } else {
            for group in &mut self.groups {
                for window in [&mut group.five_hour, &mut group.weekly] {
                    if window.as_ref().is_some_and(|w| w.resets_at_ms <= now_ms) {
                        *window = None;
                    }
                }
            }
            self.five_hour = worst_window(&self.groups, |g| &g.five_hour);
            self.weekly = worst_window(&self.groups, |g| &g.weekly);
        }
    }
}

fn usage_dir() -> Result<PathBuf> {
    Ok(crate::workspace::home()?.join("usage"))
}

/// `base_ms` is when the report was made, for a reset given in seconds from then.
fn window(value: &Value, percent: &str, minutes: u32, base_ms: Option<u64>) -> Option<Window> {
    let used_percent = value.get(percent)?.as_f64()?;
    if !used_percent.is_finite() || used_percent < 0.0 {
        return None;
    }
    let resets_at_ms = match value.get("resets_at").and_then(Value::as_u64) {
        Some(at) => at.checked_mul(1000)?,
        None => base_ms?.checked_add(
            value
                .get("resets_in_seconds")?
                .as_u64()?
                .checked_mul(1000)?,
        )?,
    };
    Some(Window {
        // An exhausted or overage window must still read as at its limit.
        used_percent: used_percent.min(100.0),
        // A reset relative to each event drifts by seconds between reports; whole minutes keep
        // the same window's alerts and display stable.
        resets_at_ms: resets_at_ms.checked_add(RESET_ROUND_MS / 2)? / RESET_ROUND_MS
            * RESET_ROUND_MS,
        window_minutes: minutes,
    })
}

fn claude_input(input: &Value, observed_ms: u64) -> Option<ProviderUsage> {
    let limits = input.get("rate_limits")?.as_object()?;
    Some(ProviderUsage {
        provider: Adapter::Claude,
        five_hour: limits
            .get("five_hour")
            .and_then(|v| window(v, "used_percentage", 300, None)),
        weekly: limits
            .get("seven_day")
            .and_then(|v| window(v, "used_percentage", 10080, None)),
        observed_ms,
        groups: Vec::new(),
    })
}

fn codex_tail(bytes: &[u8], fallback_ms: u64) -> Option<ProviderUsage> {
    // A partial first line, a concurrent partial last write, or an unrelated event is harmless.
    String::from_utf8_lossy(bytes)
        .lines()
        .rev()
        .find_map(|line| {
            let event: Value = serde_json::from_str(line).ok()?;
            if event.get("type")?.as_str()? != EVENT_MSG {
                return None;
            }
            let payload = event.get("payload")?;
            if payload.get("type")?.as_str()? != TOKEN_COUNT {
                return None;
            }
            let limits = payload.get("rate_limits")?;
            // Other limits (e.g. premium models) are separate; older logs name none.
            if !limits
                .get("limit_id")
                .is_none_or(|id| id.is_null() || id.as_str() == Some("codex"))
            {
                return None;
            }
            let mut usage = ProviderUsage {
                provider: Adapter::Codex,
                five_hour: None,
                weekly: None,
                observed_ms: event
                    .get("timestamp")
                    .and_then(Value::as_str)
                    .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
                    .and_then(|t| u64::try_from(t.timestamp_millis()).ok())
                    .unwrap_or(fallback_ms),
                groups: Vec::new(),
            };
            for key in ["primary", "secondary"] {
                let Some(value) = limits.get(key) else {
                    continue;
                };
                let Some(minutes) = value
                    .get("window_minutes")
                    .and_then(Value::as_u64)
                    .filter(|&m| m > 0)
                    .and_then(|m| u32::try_from(m).ok())
                else {
                    continue;
                };
                let slot = if u64::from(minutes) < WINDOW_SPLIT_MINUTES {
                    &mut usage.five_hour
                } else {
                    &mut usage.weekly
                };
                if slot.is_none() {
                    *slot = window(value, "used_percent", minutes, Some(usage.observed_ms));
                }
            }
            (usage.five_hour.is_some() || usage.weekly.is_some()).then_some(usage)
        })
}

type Stamped = (std::time::SystemTime, PathBuf);

fn jsonl_files(dir: &Path, files: &mut Vec<Stamped>) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        if entry.file_type().is_ok_and(|kind| kind.is_file())
            && entry.path().extension().is_some_and(|s| s == "jsonl")
            && let Ok(modified) = entry.metadata().and_then(|m| m.modified())
        {
            files.push((modified, entry.path()));
        }
    }
}

/// Subfolders named by a zero-padded date part (`2026`, `03`), newest first.
fn dated_dirs(dir: &Path, digits: usize) -> Vec<PathBuf> {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut dirs: Vec<(String, PathBuf)> = entries
        .flatten()
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
        .filter_map(|entry| {
            let name = entry.file_name().into_string().ok()?;
            (name.len() == digits && name.bytes().all(|b| b.is_ascii_digit()))
                .then(|| (name, entry.path()))
        })
        .collect();
    dirs.sort_unstable_by(|a, b| b.0.cmp(&a.0));
    dirs.into_iter().map(|(_, path)| path).collect()
}

/// Codex files logs under `YYYY/MM/DD` by start date, but an old session can still be
/// active. Stat every date before choosing the most recently modified logs, including flat logs.
fn session_files(dir: &Path) -> Vec<Stamped> {
    let mut files = Vec::new();
    jsonl_files(dir, &mut files);
    let mut dated = Vec::new();
    for year in dated_dirs(dir, 4) {
        for month in dated_dirs(&year, 2) {
            for day in dated_dirs(&month, 2) {
                jsonl_files(&day, &mut dated);
            }
        }
    }
    files.append(&mut dated);
    files.sort_unstable_by_key(|a| std::cmp::Reverse(a.0));
    files.truncate(CODEX_FILES);
    files
}

type Parsed = (u64, std::time::SystemTime, Option<ProviderUsage>);

/// Parsed tails by file, valid while its length and mtime are unchanged.
static CODEX_CACHE: std::sync::Mutex<Option<std::collections::HashMap<PathBuf, Parsed>>> =
    std::sync::Mutex::new(None);

fn codex_file(path: &Path, mtime: std::time::SystemTime) -> Option<ProviderUsage> {
    let mut file = std::fs::File::open(path).ok()?;
    let len = file.metadata().ok()?.len();
    if let Some((_, _, parsed)) = CODEX_CACHE
        .lock()
        .ok()?
        .get_or_insert_default()
        .get(path)
        .filter(|(l, m, _)| *l == len && *m == mtime)
    {
        return parsed.clone();
    }
    file.seek(SeekFrom::Start(len.saturating_sub(TAIL_BYTES)))
        .ok()?;
    let mut bytes = Vec::new();
    file.take(TAIL_BYTES).read_to_end(&mut bytes).ok()?;
    let parsed = codex_tail(&bytes, unix_ms(mtime)?);
    if let Ok(mut cache) = CODEX_CACHE.lock() {
        cache
            .get_or_insert_default()
            .insert(path.to_owned(), (len, mtime, parsed.clone()));
    }
    parsed
}

fn unix_ms(time: std::time::SystemTime) -> Option<u64> {
    u64::try_from(time.duration_since(std::time::UNIX_EPOCH).ok()?.as_millis()).ok()
}

fn read_codex(dir: &Path) -> Option<ProviderUsage> {
    let files = session_files(dir);
    if let Ok(mut cache) = CODEX_CACHE.lock() {
        // Only the files still among the newest stay cached.
        cache
            .get_or_insert_default()
            .retain(|path, _| files.iter().any(|(_, p)| p == path));
    }
    let mut best: Option<ProviderUsage> = None;
    // Newest first: a file last written before the best report can't hold a newer one.
    for (mtime, path) in files {
        if best
            .as_ref()
            .is_some_and(|b| unix_ms(mtime).is_some_and(|ms| ms < b.observed_ms))
        {
            break;
        }
        if let Some(usage) = codex_file(&path, mtime)
            && best
                .as_ref()
                .is_none_or(|b| usage.observed_ms > b.observed_ms)
        {
            best = Some(usage);
        }
    }
    best
}

/// How long a successful Antigravity reading is reused; each one runs `agy usage --json`.
const ANTIGRAVITY_TTL_MS: u64 = 3 * 60_000;
/// Retry failed Antigravity reads sooner (e.g. after signing in or a transient error).
const ANTIGRAVITY_ERROR_TTL_MS: u64 = 30_000;
/// Includes login-shell PATH lookup and Antigravity's own startup and network request.
pub(crate) const ANTIGRAVITY_DEADLINE: std::time::Duration = std::time::Duration::from_secs(15);
const ANTIGRAVITY_OUTPUT_LIMIT: usize = 256 * 1024;

type Reading = Result<Option<ProviderUsage>, String>;

#[derive(Default)]
struct AntigravityState {
    cached: Option<(u64, Reading)>,
    completed_seq: u64,
    invalidation: u64,
    in_flight: bool,
}

struct AntigravityCache {
    state: std::sync::Mutex<AntigravityState>,
    done: std::sync::Condvar,
}

impl AntigravityCache {
    fn new() -> Self {
        Self {
            state: std::sync::Mutex::new(AntigravityState::default()),
            done: std::sync::Condvar::new(),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, AntigravityState> {
        self.state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn fresh(at: u64, reading: &Reading, now_ms: u64) -> bool {
        let ttl = if reading.is_ok() {
            ANTIGRAVITY_TTL_MS
        } else {
            ANTIGRAVITY_ERROR_TTL_MS
        };
        now_ms.saturating_sub(at) < ttl
    }

    fn invalidate(&self) {
        let mut state = self.lock();
        state.cached = None;
        state.invalidation += 1;
    }

    /// Clear `in_flight` even if a runner panics, so waiters can never wedge.
    fn release_in_flight(&self) {
        let mut state = self.lock();
        state.in_flight = false;
        self.done.notify_all();
    }

    fn finish(&self, now_ms: u64, invalidation: u64, reading: Reading) -> bool {
        let mut state = self.lock();
        state.in_flight = false;
        let changed = if state.invalidation == invalidation {
            let changed = state.cached.as_ref().map_or(&Ok(None), |(_, r)| r) != &reading;
            state.cached = Some((now_ms, reading));
            state.completed_seq += 1;
            changed
        } else {
            false
        };
        self.done.notify_all();
        changed
    }

    /// Reads cached usage without holding the lock while `run` executes.
    ///
    /// When `force` is false, stale reads kick off at most one background refresh and immediately
    /// return the last cached reading (or `Ok(None)`), calling `notify` if the background refresh
    /// changes the reading. When `force` is true, waits for a fresh run without holding the lock.
    fn read(
        &'static self,
        now_ms: u64,
        force: bool,
        run: fn(u64) -> Reading,
        notify: fn(),
    ) -> Reading {
        struct InFlightGuard(&'static AntigravityCache, bool);
        impl Drop for InFlightGuard {
            fn drop(&mut self) {
                if self.1 {
                    self.0.release_in_flight();
                }
            }
        }

        if !force {
            let mut state = self.lock();
            let current = state.cached.as_ref().map_or(Ok(None), |(_, r)| r.clone());
            if state
                .cached
                .as_ref()
                .is_some_and(|(at, r)| Self::fresh(*at, r, now_ms))
            {
                return current;
            }
            if !state.in_flight {
                state.in_flight = true;
                let invalidation = state.invalidation;
                drop(state);
                std::thread::spawn(move || {
                    let mut guard = InFlightGuard(self, true);
                    let reading = run(now_ms);
                    guard.1 = false;
                    if self.finish(now_ms, invalidation, reading) {
                        notify();
                    }
                });
            }
            return current;
        }

        let invalidation = loop {
            let mut state = self.lock();
            if state.in_flight {
                let start_seq = state.completed_seq;
                let start_inv = state.invalidation;
                while state.in_flight {
                    state = self
                        .done
                        .wait(state)
                        .unwrap_or_else(std::sync::PoisonError::into_inner);
                }
                if state.completed_seq > start_seq
                    && state.invalidation == start_inv
                    && let Some((_, reading)) = state.cached.as_ref()
                {
                    return reading.clone();
                }
                continue;
            }
            state.in_flight = true;
            break state.invalidation;
        };
        let mut guard = InFlightGuard(self, true);
        let reading = run(now_ms);
        guard.1 = false;
        self.finish(now_ms, invalidation, reading.clone());
        reading
    }
}

/// Cached Antigravity usage; never locked while `agy` runs.
static ANTIGRAVITY_CACHE: std::sync::LazyLock<AntigravityCache> =
    std::sync::LazyLock::new(AntigravityCache::new);

static CHANGE_NOTIFIER: std::sync::OnceLock<Box<dyn Fn() + Send + Sync>> =
    std::sync::OnceLock::new();

/// Register a callback invoked when a background provider usage refresh produces a new reading.
pub fn set_change_notifier(notify: impl Fn() + Send + Sync + 'static) {
    let _ = CHANGE_NOTIFIER.set(Box::new(notify));
}

fn notify_change() {
    if let Some(notify) = CHANGE_NOTIFIER.get() {
        notify();
    }
}

/// Drop any cached Antigravity reading so the next read queries `agy` again (e.g. after sign-in).
pub fn invalidate_antigravity() {
    ANTIGRAVITY_CACHE.invalidate();
}

/// Parse `agy usage --json`: each quota group has a weekly and a five-hour bucket.
fn antigravity_usage(value: &Value, observed_ms: u64) -> Option<ProviderUsage> {
    let groups = value
        .get("command")?
        .get("data")?
        .get("groups")?
        .as_array()?;
    let bucket = |bucket: &Value| -> Option<(bool, Window)> {
        let (weekly, minutes) = match bucket.get("window")?.as_str()? {
            "weekly" => (true, 10080),
            "5h" => (false, 300),
            _ => return None,
        };
        let remaining = bucket.get("remaining_fraction")?.as_f64()?;
        if !remaining.is_finite() {
            return None;
        }
        let reset =
            chrono::DateTime::parse_from_rfc3339(bucket.get("reset_time")?.as_str()?).ok()?;
        let reset_ms = u64::try_from(reset.timestamp_millis()).ok()?;
        // An unstarted window reports the epoch: nothing has been used and nothing resets.
        if reset_ms <= observed_ms {
            return None;
        }
        Some((
            weekly,
            Window {
                used_percent: ((1.0 - remaining) * 100.0).clamp(0.0, 100.0),
                resets_at_ms: reset_ms.checked_add(RESET_ROUND_MS / 2)? / RESET_ROUND_MS
                    * RESET_ROUND_MS,
                window_minutes: minutes,
            },
        ))
    };
    let groups: Vec<UsageGroup> = groups
        .iter()
        .filter_map(|group| {
            let mut out = UsageGroup {
                name: group.get("name")?.as_str()?.to_owned(),
                five_hour: None,
                weekly: None,
            };
            for (weekly, window) in group.get("buckets")?.as_array()?.iter().filter_map(bucket) {
                let slot = if weekly {
                    &mut out.weekly
                } else {
                    &mut out.five_hour
                };
                slot.get_or_insert(window);
            }
            Some(out)
        })
        .collect();
    if groups.is_empty() {
        return None;
    }
    Some(ProviderUsage {
        provider: Adapter::Antigravity,
        five_hour: worst_window(&groups, |g| &g.five_hour),
        weekly: worst_window(&groups, |g| &g.weekly),
        observed_ms,
        groups,
    })
}

fn drain_pipe(
    mut stream: impl Read + Send + 'static,
    output: std::sync::Arc<std::sync::Mutex<Vec<u8>>>,
    done: std::sync::mpsc::Sender<()>,
) {
    std::thread::spawn(move || {
        let mut chunk = [0u8; 8192];
        while let Ok(n @ 1..) = stream.read(&mut chunk) {
            let mut output = output
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let room = ANTIGRAVITY_OUTPUT_LIMIT.saturating_sub(output.len());
            output.extend_from_slice(&chunk[..n.min(room)]);
        }
        let _ = done.send(());
    });
}

fn run_antigravity_command(
    command: &mut std::process::Command,
    now_ms: u64,
    timeout: std::time::Duration,
) -> Result<Option<ProviderUsage>> {
    use std::process::Stdio;
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt as _;
        command.process_group(0);
    }
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .context("Couldn't start Antigravity to read its usage")?;
    let stdout = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    let stderr = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    let (done_tx, done_rx) = std::sync::mpsc::channel();
    let mut remaining_readers = 0usize;
    if let Some(stream) = child.stdout.take() {
        remaining_readers += 1;
        drain_pipe(stream, stdout.clone(), done_tx.clone());
    }
    if let Some(stream) = child.stderr.take() {
        remaining_readers += 1;
        drain_pipe(stream, stderr.clone(), done_tx.clone());
    }
    drop(done_tx);
    let deadline = std::time::Instant::now() + timeout;
    let signed_out = || {
        [&stdout, &stderr].into_iter().any(|buf| {
            let bytes = buf
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            crate::provider_auth::waiting_for_sign_in(Adapter::Antigravity, &bytes)
        })
    };
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) => {}
            Err(error) => {
                kill_tree(&mut child);
                return Err(error).context("Couldn't wait for Antigravity usage check");
            }
        }
        if signed_out() || std::time::Instant::now() >= deadline {
            kill_tree(&mut child);
            break None;
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    };
    let wait_readers = |remaining: &mut usize, grace: std::time::Duration| {
        let until = std::time::Instant::now() + grace;
        while *remaining > 0 {
            let left = until.saturating_duration_since(std::time::Instant::now());
            if done_rx.recv_timeout(left).is_err() {
                break;
            }
            *remaining -= 1;
        }
    };
    wait_readers(&mut remaining_readers, EXIT_GRACE);
    if remaining_readers > 0 {
        // A descendant kept a pipe open after the child exited: end the tree and never hang.
        kill_tree(&mut child);
        wait_readers(&mut remaining_readers, EXIT_GRACE);
    }
    if signed_out() {
        anyhow::bail!("Sign in to Antigravity to see its usage.");
    }
    let status = status.context("Antigravity didn't report its usage in time")?;
    anyhow::ensure!(
        status.success(),
        "Antigravity couldn't read its usage (exit {})",
        status
            .code()
            .map_or_else(|| "signal".into(), |c| c.to_string())
    );
    let parse = |buf: &std::sync::Mutex<Vec<u8>>| {
        let bytes = buf
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let text = crate::provider_auth::strip_terminal_escapes(&String::from_utf8_lossy(&bytes));
        crate::provider_auth::json_object(&text)
    };
    let value = parse(&stdout)
        .or_else(|| parse(&stderr))
        .context("Antigravity's usage report wasn't JSON")?;
    Ok(antigravity_usage(&value, now_ms))
}

/// Run `agy usage --json` without a terminal. Not installed reads as no usage; signed out,
/// it waits for a sign-in code, so that text ends the run at once.
fn run_antigravity(now_ms: u64) -> Result<Option<ProviderUsage>> {
    let path = crate::navigation::login_path();
    let Some(program) = ["agy", "antigravity"]
        .into_iter()
        .find_map(|name| crate::navigation::find_program(name, &path))
    else {
        return Ok(None);
    };
    let mut command = crate::process::background_command(program);
    command.args(["usage", "--json"]).env("PATH", &path);
    run_antigravity_command(&mut command, now_ms, ANTIGRAVITY_DEADLINE)
}

fn read_antigravity(now_ms: u64, force: bool) -> Reading {
    ANTIGRAVITY_CACHE.read(
        now_ms,
        force,
        |ms| run_antigravity(ms).map_err(|e| format!("{e:#}")),
        notify_change,
    )
}

fn read_claude() -> Result<Option<ProviderUsage>> {
    Ok(std::fs::read(usage_dir()?.join("claude.json"))
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .filter(|u: &ProviderUsage| u.provider == Adapter::Claude))
}

/// One reader per provider. A provider whose usage can't be read yet returns `Ok(None)`
/// and the usage panel says so (`lib/usage.ts` `USAGE_SOURCES`).
fn read_provider(provider: Adapter, now_ms: u64, force: bool) -> Reading {
    let error = |e: anyhow::Error| format!("{e:#}");
    match provider {
        Adapter::Claude => read_claude().map_err(error),
        // Only the folder is needed; a malformed config.toml must not hide Codex's own logs.
        Adapter::Codex => agent_hooks::user_dir(Adapter::Codex)
            .map(|dir| read_codex(&dir.join("sessions")))
            .map_err(error),
        Adapter::Antigravity => read_antigravity(now_ms, force),
        // Parser pending a validated signed-in `muse usage --json` sample.
        Adapter::Muse => Ok(None),
        // Local models spend no subscription.
        Adapter::OpenCode => Ok(None),
    }
}

/// Whether `provider` currently has an unexpired spent window, reading only that provider.
#[must_use]
pub fn provider_exhausted(provider: Adapter, now_ms: u64) -> bool {
    let Ok(Some(mut reading)) = read_provider(provider, now_ms, false) else {
        return false;
    };
    reading.expire(now_ms);
    let mut usage = Usage {
        claude: None,
        codex: None,
        antigravity: None,
        muse: None,
        opencode: None,
        claude_capture: None,
        errors: BTreeMap::new(),
    };
    *usage.slot(provider) = Some(reading);
    usage.exhausted(provider, now_ms)
}

/// Read local provider snapshots; expired windows are omitted, never used to gate launches.
/// A provider whose configuration can't be read reports its error and no usage.
/// Antigravity refreshes in the background when stale and returns its cached reading immediately;
/// [`refresh`] waits for a fresh reading.
#[must_use]
pub fn read(now_ms: u64) -> Usage {
    read_with(now_ms, false)
}

/// Like [`read`], but waits for every provider to refresh rather than reusing a recent reading.
#[must_use]
pub fn refresh(now_ms: u64) -> Usage {
    read_with(now_ms, true)
}

fn read_with(now_ms: u64, force: bool) -> Usage {
    let capture = inspect_status_line(None);
    let mut usage = Usage {
        claude: None,
        codex: None,
        antigravity: None,
        muse: None,
        opencode: None,
        claude_capture: None,
        errors: BTreeMap::new(),
    };
    for provider in Adapter::ALL {
        match read_provider(provider, now_ms, force) {
            Ok(mut reading) => {
                if let Some(reading) = reading.as_mut() {
                    reading.expire(now_ms);
                }
                *usage.slot(provider) = reading;
            }
            Err(error) => {
                usage.errors.insert(provider, error);
            }
        }
    }
    match capture {
        Ok(capture) => usage.claude_capture = Some(capture),
        Err(error) => {
            usage
                .errors
                .entry(Adapter::Claude)
                .or_insert_with(|| format!("{error:#}"));
        }
    }
    usage
}

fn quoted(path: &Path) -> Result<String> {
    let path = path.to_str().context("Status-line paths must be UTF-8")?;
    // Earlier Windows installs wrote these for Git Bash, so they are still recognized.
    let path = if cfg!(windows) {
        path.replace('\\', "/")
    } else {
        path.to_owned()
    };
    Ok(crate::context::sh_quote(&path))
}

/// The status-line command for Windows, where Claude runs it in Git Bash or, without Git Bash,
/// in PowerShell. Plain words mean the same to both; PowerShell takes a quoted program for a
/// string, so any other path goes through an encoded PowerShell command.
fn windows_status_line(reporter: &str, dir: &str) -> String {
    use base64::Engine as _;
    let (reporter, dir) = (reporter.replace('\\', "/"), dir.replace('\\', "/"));
    let plain = |path: &str| {
        path.starts_with(|c: char| c.is_ascii_alphabetic())
            && path
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || "/:._-~".contains(c))
    };
    if plain(&reporter) && plain(&dir) {
        return format!("{reporter} status-line {dir}");
    }
    let quote = |path: &str| format!("'{}'", crate::context::powershell_escape(path));
    let script = format!("& {} status-line {}", quote(&reporter), quote(&dir));
    let bytes: Vec<_> = script.encode_utf16().flat_map(u16::to_le_bytes).collect();
    format!(
        "{ENCODED_PREFIX}{}",
        base64::engine::general_purpose::STANDARD.encode(bytes)
    )
}

/// The words of a status-line command, read inside the form [`windows_status_line`] encodes.
fn status_line_words(command: &str) -> Option<Vec<String>> {
    use base64::Engine as _;
    let Some(encoded) = command.strip_prefix(ENCODED_PREFIX) else {
        // Claude runs status lines in a POSIX shell, Git Bash included.
        return crate::context::sh_words(command);
    };
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(encoded.trim())
        .ok()?;
    let units: Vec<_> = bytes
        .as_chunks::<2>()
        .0
        .iter()
        .map(|pair| u16::from_le_bytes(*pair))
        .collect();
    let script = String::from_utf16(&units).ok()?;
    // Doubled quotes are all that differs between PowerShell's single quotes and a POSIX shell's.
    let mut posix = String::with_capacity(script.len());
    let mut chars = script.strip_prefix("& ")?.chars().peekable();
    while let Some(c) = chars.next() {
        if crate::context::is_powershell_quote(c) && chars.next_if_eq(&c).is_some() && c == '\'' {
            posix.push_str(r"'\''");
        } else {
            posix.push(c);
        }
    }
    crate::context::sh_words(&posix)
}

/// The command Claude's settings run to capture usage into `dir`.
///
/// # Errors
/// Fails if a path isn't UTF-8.
pub fn status_line_command(reporter: &Path, dir: &Path) -> Result<String> {
    if cfg!(windows) {
        let text = |path: &Path| {
            path.to_str()
                .map(str::to_owned)
                .context("Status-line paths must be UTF-8")
        };
        return Ok(windows_status_line(&text(reporter)?, &text(dir)?));
    }
    Ok(format!(
        "{} status-line {}",
        quoted(reporter)?,
        quoted(dir)?
    ))
}

/// The installed command names its usage folder, so the reporter finds the capture and chain
/// that install saved whatever Claude's environment says (`PATCHBAY_STATE_DIR`, config folder).
/// `dir: None` is the form installed before it did.
fn status_command(reporter: &Path, dir: Option<&Path>) -> Result<Value> {
    let command = match dir {
        Some(dir) => status_line_command(reporter, dir)?,
        None => format!("{} status-line", quoted(reporter)?),
    };
    Ok(json!({"type":"command", "command":command}))
}

fn owned(value: Option<&Value>, reporter: &Path, dir: &Path) -> bool {
    [Some(dir), None].into_iter().any(|dir| {
        status_command(reporter, dir).ok().is_some_and(|expected| {
            value.is_some_and(|v| {
                v.get("type") == expected.get("type")
                    && (v.get("command") == expected.get("command")
                        || v.get("command")
                            .and_then(Value::as_str)
                            .and_then(status_line_words)
                            .is_some_and(|words| {
                                // Recognize earlier Windows installs, quoted for Git Bash.
                                Some(words)
                                    == expected
                                        .get("command")
                                        .and_then(Value::as_str)
                                        .and_then(status_line_words)
                            }))
            })
        })
    })
}

/// Whether a status-line command runs a Patchbay reporter, from any state directory.
/// Chaining to one would make it call itself.
fn is_reporter(command: &str) -> bool {
    let Some(tokens) = status_line_words(command) else {
        return false;
    };
    let [program, mode, ..] = tokens.as_slice() else {
        return false;
    };
    let name = program.rsplit(['/', '\\']).next().unwrap_or(program);
    mode == "status-line"
        && REPORTER_NAMES
            .iter()
            .any(|reporter| name.eq_ignore_ascii_case(reporter))
}

/// A status line Patchbay may run after its own: anything but another reporter.
fn chainable(value: &Value) -> bool {
    !value
        .get("command")
        .and_then(Value::as_str)
        .is_some_and(is_reporter)
}

/// The status line saved at install; `source: None` (the reporter at run time) trusts the
/// folder alone, since Claude's environment may name its settings by another path.
/// Setup compares resolved paths so aliases of the same settings share their saved line.
fn saved_chain(dir: &Path, source: Option<&Path>) -> Option<Value> {
    let saved: Value =
        serde_json::from_slice(&std::fs::read(dir.join("statusline-chain.json")).ok()?).ok()?;
    if source.is_some_and(|source| {
        saved
            .get("source")
            .and_then(Value::as_str)
            .is_none_or(|saved| {
                let saved = Path::new(saved);
                saved != source
                    && !std::fs::canonicalize(saved).ok().is_some_and(|resolved| {
                        std::fs::canonicalize(source).ok().as_ref() == Some(&resolved)
                    })
            })
    }) || saved.get("present").and_then(Value::as_bool) == Some(false)
    {
        return None;
    }
    saved.get("statusLine").filter(|v| chainable(v)).cloned()
}

/// Take over the original line saved by another install, never the reporter itself.
fn replaced_chain(value: &Value, source: &Path) -> Option<Value> {
    let Some(command) = value.get("command").and_then(Value::as_str) else {
        return Some(value.clone());
    };
    if !is_reporter(command) {
        return Some(value.clone());
    }
    let tokens = status_line_words(command)?;
    let dir = tokens.get(2).map(PathBuf::from).or_else(|| {
        // Legacy reporter commands did not name their usage folder.
        Some(Path::new(tokens.first()?).parent()?.parent()?.join("usage"))
    })?;
    dir.is_absolute()
        .then(|| saved_chain(&dir, Some(source)))
        .flatten()
}

fn inspect_at(source: &Path, reporter: &Path, dir: &Path) -> Result<StatusLine> {
    anyhow::ensure!(source.is_absolute(), "Status-line source must be absolute");
    let value = agent_hooks::read_json(source, Adapter::Claude)?;
    let installed = owned(value.get("statusLine"), reporter, dir);
    let chain = if installed {
        saved_chain(dir, Some(source))
    } else {
        value.get("statusLine").filter(|v| chainable(v)).cloned()
    };
    Ok(StatusLine {
        installed,
        chained: chain
            .as_ref()
            .and_then(|v| v.get("command"))
            .and_then(Value::as_str)
            .map(Into::into),
        source: source.display().to_string(),
    })
}

/// Inspect Claude's effective user status-line configuration without changing it.
///
/// # Errors
/// Fails for malformed or inaccessible settings or invalid source paths.
pub fn inspect_status_line(source_override: Option<&Path>) -> Result<StatusLine> {
    let source = source_override.map_or_else(
        || agent_hooks::user_source(Adapter::Claude),
        |p| Ok(p.to_owned()),
    )?;
    inspect_at(&source, &agent_hooks::stable_reporter()?, &usage_dir()?)
}

fn configure_at(
    source: &Path,
    helper: &Path,
    reporter: &Path,
    dir: &Path,
    install: bool,
) -> Result<StatusLine> {
    anyhow::ensure!(source.is_absolute(), "Status-line source must be absolute");
    // Resolve an existing settings symlink before atomic replacement; replacing the alias
    // would either fail or disconnect it from the provider's actual settings.
    let resolved = match std::fs::canonicalize(source) {
        Ok(path) => path,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => source.to_owned(),
        Err(e) => return Err(e.into()),
    };
    let source = resolved.as_path();
    let before = agent_hooks::read_optional(source)?;
    let mut value = agent_hooks::read_json(source, Adapter::Claude)?;
    let ours = owned(value.get("statusLine"), reporter, dir);
    let chain = if install && !ours {
        value
            .get("statusLine")
            .and_then(|v| replaced_chain(v, source))
    } else {
        saved_chain(dir, Some(source))
    };
    if install {
        value["statusLine"] = status_command(reporter, Some(dir))?;
        agent_hooks::deploy_helper(helper, reporter)?;
    } else if ours {
        if let Some(saved) = &chain {
            value["statusLine"] = saved.clone();
        } else {
            value
                .as_object_mut()
                .context("Expected settings object")?
                .remove("statusLine");
        }
    }
    let bytes = serde_json::to_vec_pretty(&value)?;
    anyhow::ensure!(
        agent_hooks::read_optional(source)? == before,
        "Provider configuration changed during setup; check capture and retry"
    );
    if install && !ours {
        secure_usage_dir(dir)?;
        agent_hooks::atomic_replace(
            &dir.join("statusline-chain.json"),
            &serde_json::to_vec(
                &json!({"source":source, "present":chain.is_some(), "statusLine":chain}),
            )?,
            false,
        )?;
    }
    anyhow::ensure!(
        agent_hooks::read_optional(source)? == before,
        "Provider configuration changed during setup; check capture and retry"
    );
    if (install || ours) && serde_json::from_str::<Value>(&before).ok().as_ref() != Some(&value) {
        agent_hooks::atomic_replace(source, &bytes, false)?;
    }
    // Keep the saved line until settings have committed, including after a failed write.
    if !install && ours {
        let _ = std::fs::remove_file(dir.join("statusline-chain.json"));
    }
    inspect_at(source, reporter, dir)
}

/// Install capture, wrapping an existing status line, or restore it if still owned by Patchbay.
///
/// # Errors
/// Fails for malformed/changed settings, a missing helper, or filesystem errors.
pub fn configure_status_line(
    source_override: Option<&Path>,
    helper: &Path,
    install: bool,
) -> Result<StatusLine> {
    let source = source_override.map_or_else(
        || agent_hooks::user_source(Adapter::Claude),
        |p| Ok(p.to_owned()),
    )?;
    let _lock = agent_hooks::setup_lock()?;
    configure_at(
        &source,
        helper,
        &agent_hooks::stable_reporter()?,
        &usage_dir()?,
        install,
    )
}

/// Bring an installed capture up to date on Windows: respell a command earlier versions wrote for
/// Git Bash only, replace an older reporter and secure the usage folder. Any status line Patchbay doesn't own, and every other platform, is left alone.
///
/// # Errors
/// Fails for malformed or inaccessible settings, a missing helper, or filesystem errors. The
/// command is respelled even when a running reporter can't be replaced yet.
pub fn refresh_status_line(helper: &Path) -> Result<()> {
    if !cfg!(windows) {
        return Ok(());
    }
    let source = agent_hooks::user_source(Adapter::Claude)?;
    let _lock = agent_hooks::setup_lock()?;
    refresh_at(
        &source,
        helper,
        &agent_hooks::stable_reporter()?,
        &usage_dir()?,
    )
}

fn refresh_at(source: &Path, helper: &Path, reporter: &Path, dir: &Path) -> Result<()> {
    // Replace the settings a link names, never the link.
    let resolved = std::fs::canonicalize(source).unwrap_or_else(|_| source.to_owned());
    let source = resolved.as_path();
    let before = agent_hooks::read_optional(source)?;
    let mut value = agent_hooks::read_json(source, Adapter::Claude)?;
    if !owned(value.get("statusLine"), reporter, dir) {
        return Ok(());
    }
    // Only the command is Patchbay's: the user may have added options such as `padding`.
    let command = status_command(reporter, Some(dir))?["command"].take();
    if value["statusLine"]["command"] != command {
        value["statusLine"]["command"] = command;
        let bytes = serde_json::to_vec_pretty(&value)?;
        anyhow::ensure!(
            agent_hooks::read_optional(source)? == before,
            "Provider configuration changed while updating usage capture"
        );
        agent_hooks::atomic_replace(source, &bytes, false)?;
    }
    secure_usage_dir(dir)?;
    // Windows can't replace a reporter that is running, so this comes last and is retried at
    // the next start.
    if std::fs::read(reporter).ok() != Some(std::fs::read(helper)?) {
        agent_hooks::deploy_helper(helper, reporter)?;
    }
    Ok(())
}

/// Restrict the usage folder to this user. On Windows that starts two programs, and Claude stops
/// a status line still running at its next update, so a marker written afterwards lets later
/// captures skip it.
fn secure_usage_dir(dir: &Path) -> Result<()> {
    let marker = dir.join(SECURED_FILE);
    if cfg!(windows) && marker.is_file() {
        return Ok(());
    }
    crate::workspace::private_dir(dir)?;
    if cfg!(windows) {
        std::fs::write(marker, "")?;
    }
    Ok(())
}

/// The raw windows a Claude session last sent, so its idle redraws can be told from new readings.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SessionReading {
    five_hour: Option<Window>,
    weekly: Option<Window>,
    seen_ms: u64,
}

type Sessions = std::collections::BTreeMap<String, SessionReading>;

fn read_sessions(dir: &Path) -> Sessions {
    std::fs::read(dir.join(SESSIONS_FILE))
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok())
        .unwrap_or_default()
}

/// Drop sessions unseen for longer than the weekly window, then the oldest beyond the cap.
fn prune_sessions(sessions: &mut Sessions, now_ms: u64) {
    sessions.retain(|_, s| now_ms.saturating_sub(s.seen_ms) <= SESSION_TTL_MS);
    while sessions.len() > SESSION_CAP {
        let Some(oldest) = sessions
            .iter()
            .min_by_key(|(_, s)| s.seen_ms)
            .map(|(id, _)| id.clone())
        else {
            break;
        };
        sessions.remove(&oldest);
    }
}

fn save_capture(dir: &Path, input: &Value, now_ms: u64) -> Result<Option<ProviderUsage>> {
    save_capture_within(dir, input, now_ms, LOCK_WAIT)
}

/// [`save_capture`], waiting up to `lock_wait` for another capture to finish.
fn save_capture_within(
    dir: &Path,
    input: &Value,
    now_ms: u64,
    lock_wait: std::time::Duration,
) -> Result<Option<ProviderUsage>> {
    let Some(mut usage) = claude_input(input, now_ms) else {
        return Ok(None);
    };
    secure_usage_dir(dir)?;
    let lock = crate::workspace::lock(&dir.join("capture.lock"))?;
    // A capture holds the lock for a few small reads and writes. Waiting briefly keeps a
    // contended reading from going unrecorded, which would make its later redraws look new;
    // a capture stuck longer than that is skipped, so no Claude session waits on another.
    let deadline = std::time::Instant::now() + lock_wait;
    while lock.try_lock().is_err() {
        if std::time::Instant::now() >= deadline {
            return Ok(Some(usage));
        }
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
    let path = dir.join("claude.json");
    let previous: Option<ProviderUsage> = std::fs::read(&path)
        .ok()
        .and_then(|b| serde_json::from_slice(&b).ok());
    let session = input.get("session_id").and_then(Value::as_str);
    let mut sessions = session.map(|_| read_sessions(dir)).unwrap_or_default();
    // What this session last sent, before merging; `None` for a session not seen yet.
    let last = session.and_then(|id| sessions.get(id));
    if let Some(previous) = previous.as_ref().filter(|p| p.provider == Adapter::Claude) {
        for (incoming, saved, sent) in [
            (
                &mut usage.five_hour,
                &previous.five_hour,
                last.map(|l| &l.five_hour),
            ),
            (&mut usage.weekly, &previous.weekly, last.map(|l| &l.weekly)),
        ] {
            let (Some(incoming), Some(saved)) = (incoming, saved) else {
                continue;
            };
            if saved.resets_at_ms <= now_ms {
                continue;
            }
            let keep = match sent {
                // Without a session id, or from a session not seen yet (first capture after an
                // upgrade, or one pruned), a lower reading in the same window can't be told from
                // an idle redraw.
                None => {
                    saved.resets_at_ms > incoming.resets_at_ms
                        || (saved.resets_at_ms == incoming.resets_at_ms
                            && saved.used_percent > incoming.used_percent)
                }
                // A session repeating what it last sent is redrawing, not reporting: it never
                // moves the saved window, up or down.
                Some(sent) if sent.as_ref() == Some(&*incoming) => {
                    saved.resets_at_ms >= incoming.resets_at_ms
                }
                // A new or changed reading followed a response, so it stands even when lower in
                // the same window, as after a limit reset. An older window never replaces a
                // newer one.
                _ => saved.resets_at_ms > incoming.resets_at_ms,
            };
            if keep {
                *incoming = saved.clone();
            }
        }
    }
    // Unchanged values are still rewritten now and then, so the snapshot's age stays honest.
    if !previous.is_some_and(|p| {
        p.five_hour == usage.five_hour
            && p.weekly == usage.weekly
            && now_ms.abs_diff(p.observed_ms) < OBSERVED_REFRESH_MS
    }) {
        agent_hooks::atomic_replace(&path, &serde_json::to_vec(&usage)?, false)?;
    }
    // Recorded only once the merged reading is saved, so a failed save never marks a reading
    // as already sent (which would make its repeats count as redraws).
    if let (Some(id), Some(raw)) = (session, claude_input(input, now_ms)) {
        let reading = SessionReading {
            five_hour: raw.five_hour,
            weekly: raw.weekly,
            seen_ms: now_ms,
        };
        let stale = sessions.get(id).is_none_or(|l| {
            l.five_hour != reading.five_hour
                || l.weekly != reading.weekly
                || now_ms.abs_diff(l.seen_ms) >= OBSERVED_REFRESH_MS
        });
        if stale {
            sessions.insert(id.to_owned(), reading);
            prune_sessions(&mut sessions, now_ms);
            agent_hooks::atomic_replace(
                &dir.join(SESSIONS_FILE),
                &serde_json::to_vec(&sessions)?,
                false,
            )?;
        }
    }
    Ok(Some(usage))
}

/// The shell that runs a chained status line, and its command flag.
#[cfg(windows)]
fn chain_shell() -> (std::ffi::OsString, &'static [&'static str]) {
    // Claude runs status lines in Git Bash on Windows, else PowerShell, and a POSIX `$SHELL` path such as
    // `/usr/bin/bash` can't be spawned natively. System32's bash would start WSL instead.
    let system = |p: &Path| {
        p.to_string_lossy()
            .to_ascii_lowercase()
            .replace('/', "\\")
            .contains("\\windows\\system32\\")
    };
    let bash = std::env::var_os("CLAUDE_CODE_GIT_BASH_PATH")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute() && p.is_file())
        .or_else(|| {
            crate::navigation::find_program("bash", &std::env::var_os("PATH").unwrap_or_default())
        })
        .filter(|p| !system(p));
    match bash {
        Some(bash) => (bash.into(), &["-c"]),
        None => (
            "powershell.exe".into(),
            &["-NoProfile", "-NonInteractive", "-Command"],
        ),
    }
}

/// Claude runs status lines with `/bin/sh` (Node's `shell: true`), whatever the login shell.
#[cfg(not(windows))]
fn chain_shell() -> (std::ffi::OsString, &'static [&'static str]) {
    ("/bin/sh".into(), &["-c"])
}

/// Ends the shell and everything it started, since descendants may outlive it.
pub(crate) fn kill_tree(child: &mut std::process::Child) {
    use std::process::Stdio;
    #[cfg(unix)]
    let _ = crate::process::background_command("kill")
        .args(["-KILL", "--", &format!("-{}", child.id())])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
    #[cfg(windows)]
    {
        let _ = crate::process::background_command("taskkill.exe")
            .args(["/T", "/F", "/PID", &child.id().to_string()])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    let _ = child.kill();
    let _ = child.wait();
}

/// Runs the wrapped status line with Claude's input; true once it printed something.
fn chained_output(command: &str, bytes: &[u8]) -> Result<bool> {
    use std::process::Stdio;
    let (shell, flags) = chain_shell();
    let mut process = crate::process::background_command(shell);
    process.args(flags).arg(command);
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt as _;
        process.process_group(0);
    }
    let mut child = process
        .env(CHAINED_ENV, "1")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()?;
    let stdin = child.stdin.take();
    let stdout = child.stdout.take();
    let input = bytes.to_vec();
    // Feed/drain concurrently: neither a full pipe nor a command ignoring stdin can block the deadline.
    std::thread::spawn(move || {
        if let Some(mut stdin) = stdin {
            let _ = stdin.write_all(&input);
        }
    });
    let (sender, receiver) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut bytes = Vec::new();
        if let Some(stdout) = stdout {
            let _ = stdout.take(INPUT_LIMIT).read_to_end(&mut bytes);
        }
        let _ = sender.send(bytes);
    });
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
    loop {
        if child.try_wait()?.is_some() {
            // A background child may keep the pipe open: end it shortly, then take what was
            // written. Never join a reader that is still waiting on it.
            let wait =
                EXIT_GRACE.min(deadline.saturating_duration_since(std::time::Instant::now()));
            let bytes = receiver.recv_timeout(wait).ok().or_else(|| {
                kill_tree(&mut child);
                receiver.recv_timeout(EXIT_GRACE).ok()
            });
            if let Some(bytes) = bytes
                && !bytes.iter().all(u8::is_ascii_whitespace)
            {
                std::io::stdout().write_all(&bytes)?;
                return Ok(true);
            }
            return Ok(false);
        }
        if std::time::Instant::now() >= deadline {
            kill_tree(&mut child);
            return Ok(false);
        }
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
}

/// Sessiond's fail-open status-line entry point. Never writes a hook journal or returns an error.
/// `dir` is the usage folder the installed command names; older installs name none.
pub fn capture_status_line(dir: Option<&Path>) {
    let mut bytes = Vec::new();
    let _ = std::io::stdin()
        .take(INPUT_LIMIT + 1)
        .read_to_end(&mut bytes);
    if bytes.len() as u64 > INPUT_LIMIT {
        return;
    }
    if let Ok(input) = serde_json::from_slice(&bytes) {
        crate::agent_context::capture_claude(&input, crate::pty::now_ms());
    }
    let dir = dir
        .filter(|d| d.is_absolute())
        .map(Path::to_owned)
        .or_else(|| usage_dir().ok());
    let usage = (|| -> Result<Option<ProviderUsage>> {
        save_capture(
            dir.as_deref().context("No usage folder")?,
            &serde_json::from_slice(&bytes)?,
            crate::pty::now_ms(),
        )
    })()
    .ok()
    .flatten();
    // Run from a chained line, this reporter only reports: chaining again could recurse.
    let chain = dir
        .as_deref()
        .filter(|_| std::env::var_os(CHAINED_ENV).is_none())
        .and_then(|dir| saved_chain(dir, None))
        .and_then(|v| v.get("command").and_then(Value::as_str).map(String::from));
    // A chained line that fails or prints nothing leaves Patchbay's own line in its place.
    if chain.is_some_and(|command| chained_output(&command, &bytes).unwrap_or(false)) {
        return;
    }
    let mut parts = Vec::new();
    if let Some(mut usage) = usage {
        usage.expire(crate::pty::now_ms());
        for (name, w) in [("5h", usage.five_hour), ("7d", usage.weekly)] {
            if let Some(w) = w {
                parts.push(format!("{name} {:.0}%", w.used_percent));
            }
        }
    }
    let line = if parts.is_empty() {
        "Usage unavailable".to_string()
    } else {
        parts.join(" · ")
    };
    let _ = writeln!(std::io::stdout(), "{line}");
}

#[cfg(test)]
mod tests {
    use super::*;

    // Scanning a session directory evicts cached tails from other directories.
    static CODEX_READ_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    struct Fixture(PathBuf);
    impl Fixture {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!("patchbay-usage-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn empty_usage() -> Usage {
        Usage {
            claude: None,
            codex: None,
            antigravity: None,
            muse: None,
            opencode: None,
            claude_capture: None,
            errors: BTreeMap::new(),
        }
    }

    #[test]
    fn a_provider_is_exhausted_only_by_its_own_spent_unexpired_window() {
        let window = |used_percent| Window {
            used_percent,
            resets_at_ms: 100,
            window_minutes: 300,
        };
        let usage = Usage {
            claude: Some(ProviderUsage {
                provider: Adapter::Claude,
                five_hour: Some(window(99.0)),
                weekly: None,
                observed_ms: 1,
                groups: Vec::new(),
            }),
            codex: Some(ProviderUsage {
                provider: Adapter::Codex,
                five_hour: None,
                weekly: Some(window(100.0)),
                observed_ms: 1,
                groups: Vec::new(),
            }),
            ..empty_usage()
        };
        assert!(usage.exhausted(Adapter::Codex, 99));
        assert!(!usage.exhausted(Adapter::Codex, 100));
        assert!(!usage.exhausted(Adapter::Claude, 99));
        assert!(!usage.exhausted(Adapter::Antigravity, 99));
    }

    #[test]
    fn every_provider_has_a_usage_slot() {
        let mut usage = empty_usage();
        for provider in Adapter::ALL {
            *usage.slot(provider) = Some(ProviderUsage {
                provider,
                five_hour: None,
                weekly: None,
                observed_ms: 1,
                groups: Vec::new(),
            });
            assert_eq!(usage.provider(provider).unwrap().provider, provider);
        }
        // The wire keeps one key per provider, named as `AgentProvider` names it.
        let wire = serde_json::to_value(&usage).unwrap();
        for provider in Adapter::ALL {
            assert!(wire.get(provider.name()).is_some(), "{}", provider.name());
        }
        // Muse's usage output hasn't been validated, so nothing is read for it yet.
        assert_eq!(read_provider(Adapter::Muse, 1, false), Ok(None));
        assert_eq!(read_provider(Adapter::OpenCode, 1, false), Ok(None));
    }

    fn antigravity_fixture() -> Value {
        serde_json::from_str(include_str!("../tests/fixtures/usage/antigravity.json")).unwrap()
    }
    /// 2026-12-08T12:00:00Z, before every reset in the fixture.
    const AGY_NOW: u64 = 1_796_731_200_000;

    #[test]
    fn antigravity_reads_each_group_and_its_worst_window() {
        let usage = antigravity_usage(&antigravity_fixture(), AGY_NOW).unwrap();
        assert_eq!(usage.provider, Adapter::Antigravity);
        let names: Vec<_> = usage.groups.iter().map(|g| g.name.as_str()).collect();
        assert_eq!(names, ["Gemini Models", "Claude and GPT models"]);
        let gemini = &usage.groups[0];
        let weekly = gemini.weekly.as_ref().unwrap();
        assert!((weekly.used_percent - 48.46).abs() < 0.01);
        assert_eq!(weekly.window_minutes, 10080);
        assert_eq!(weekly.resets_at_ms % RESET_ROUND_MS, 0);
        assert_eq!(gemini.five_hour.as_ref().unwrap().used_percent, 0.0);
        // The unstarted five-hour window reports the epoch, which is no window.
        assert!(usage.groups[1].five_hour.is_none());
        // The aggregate is the most used group: Claude and GPT's weekly at 61%.
        assert!((usage.weekly.as_ref().unwrap().used_percent - 60.94).abs() < 0.01);
        assert_eq!(usage.five_hour, gemini.five_hour);
        assert!(antigravity_usage(&json!({"status":"SUCCESS"}), AGY_NOW).is_none());
    }

    #[test]
    fn antigravity_is_exhausted_when_any_group_is_spent() {
        let mut value = antigravity_fixture();
        value["command"]["data"]["groups"][1]["buckets"][0]["remaining_fraction"] = json!(0);
        let usage = Usage {
            antigravity: antigravity_usage(&value, AGY_NOW),
            ..empty_usage()
        };
        assert!(usage.exhausted(Adapter::Antigravity, AGY_NOW));
        assert!(!usage.exhausted(Adapter::Antigravity, AGY_NOW + 7 * 86_400_000));
        // Expiry clears the group's window as well as the aggregate.
        let mut reading = usage.antigravity.unwrap();
        reading.expire(AGY_NOW + 7 * 86_400_000);
        assert!(reading.weekly.is_none());
        assert!(reading.groups.iter().all(|g| g.weekly.is_none()));
    }

    #[test]
    fn antigravity_expiry_recomputes_aggregate_and_breaks_ties_by_later_reset() {
        let mut value = antigravity_fixture();
        // Both groups 100% spent; group 0 resets earlier (Dec 13 20:11) than group 1 (Dec 13 23:44).
        value["command"]["data"]["groups"][0]["buckets"][0]["remaining_fraction"] = json!(0);
        value["command"]["data"]["groups"][1]["buckets"][0]["remaining_fraction"] = json!(0);
        let usage = antigravity_usage(&value, AGY_NOW).unwrap();
        let earlier = usage.groups[0].weekly.as_ref().unwrap().resets_at_ms;
        let later = usage.groups[1].weekly.as_ref().unwrap().resets_at_ms;
        assert!(earlier < later);
        assert_eq!(usage.weekly.as_ref().unwrap().resets_at_ms, later);

        // When the worse group resets first, expiry promotes the remaining unexpired group.
        let mut reading = ProviderUsage {
            provider: Adapter::Antigravity,
            five_hour: None,
            weekly: Some(Window {
                used_percent: 100.0,
                resets_at_ms: 1000,
                window_minutes: 10080,
            }),
            observed_ms: 100,
            groups: vec![
                UsageGroup {
                    name: "First".into(),
                    five_hour: None,
                    weekly: Some(Window {
                        used_percent: 100.0,
                        resets_at_ms: 1000,
                        window_minutes: 10080,
                    }),
                },
                UsageGroup {
                    name: "Second".into(),
                    five_hour: None,
                    weekly: Some(Window {
                        used_percent: 97.0,
                        resets_at_ms: 5000,
                        window_minutes: 10080,
                    }),
                },
            ],
        };
        reading.expire(1500);
        assert!(reading.groups[0].weekly.is_none());
        assert_eq!(reading.weekly.as_ref().unwrap().used_percent, 97.0);
        assert_eq!(reading.weekly.as_ref().unwrap().resets_at_ms, 5000);

        // Usage::exhausted still sees a spent group even if the aggregate has already expired.
        let stale_aggregate = Usage {
            antigravity: Some(ProviderUsage {
                provider: Adapter::Antigravity,
                five_hour: None,
                weekly: Some(Window {
                    used_percent: 100.0,
                    resets_at_ms: 1000,
                    window_minutes: 10080,
                }),
                observed_ms: 100,
                groups: vec![UsageGroup {
                    name: "Still spent".into(),
                    five_hour: None,
                    weekly: Some(Window {
                        used_percent: 100.0,
                        resets_at_ms: 5000,
                        window_minutes: 10080,
                    }),
                }],
            }),
            ..empty_usage()
        };
        assert!(stale_aggregate.exhausted(Adapter::Antigravity, 1500));
    }

    #[cfg(unix)]
    #[test]
    fn antigravity_command_separates_stderr_and_handles_sign_in_and_open_pipes() {
        let fixture_json = include_str!("../tests/fixtures/usage/antigravity.json");

        // Concurrent stderr noise containing braces must not corrupt stdout JSON.
        let mut cmd = std::process::Command::new("/bin/sh");
        cmd.args([
            "-c",
            "printf 'warn {not json}\\n' >&2; printf '%s\\n' \"$1\"",
            "sh",
            fixture_json,
        ]);
        let parsed = run_antigravity_command(&mut cmd, AGY_NOW, std::time::Duration::from_secs(5))
            .unwrap()
            .unwrap();
        assert_eq!(parsed.groups.len(), 2);

        // Sign-in prompt on stderr ends immediately instead of waiting for the deadline.
        let start = std::time::Instant::now();
        let mut cmd = std::process::Command::new("/bin/sh");
        cmd.args([
            "-c",
            "printf 'Authentication required. Visit URL\\n' >&2; sleep 30",
        ]);
        let err = run_antigravity_command(&mut cmd, AGY_NOW, std::time::Duration::from_secs(10))
            .unwrap_err();
        assert!(err.to_string().contains("Sign in to Antigravity"), "{err}");
        assert!(start.elapsed() < std::time::Duration::from_secs(3));

        // A background grandchild keeping stdout open must not hang timeout or normal exit.
        let start = std::time::Instant::now();
        let mut cmd = std::process::Command::new("/bin/sh");
        cmd.args(["-c", "sleep 30 & sleep 30"]);
        let err = run_antigravity_command(&mut cmd, AGY_NOW, std::time::Duration::from_millis(200))
            .unwrap_err();
        assert!(err.to_string().contains("in time"), "{err}");
        assert!(start.elapsed() < std::time::Duration::from_secs(3));

        let start = std::time::Instant::now();
        let mut cmd = std::process::Command::new("/bin/sh");
        cmd.args(["-c", "sleep 30 & printf '%s\\n' \"$1\"", "sh", fixture_json]);
        let parsed = run_antigravity_command(&mut cmd, AGY_NOW, std::time::Duration::from_secs(5))
            .unwrap()
            .unwrap();
        assert_eq!(parsed.groups.len(), 2);
        assert!(start.elapsed() < std::time::Duration::from_secs(3));
    }

    #[test]
    fn antigravity_cache_refreshes_in_background_and_retries_errors_sooner() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        static CACHE: std::sync::LazyLock<AntigravityCache> =
            std::sync::LazyLock::new(AntigravityCache::new);
        static CALLS: AtomicUsize = AtomicUsize::new(0);
        static NOTIFICATIONS: AtomicUsize = AtomicUsize::new(0);
        static GATE: std::sync::LazyLock<(std::sync::Mutex<bool>, std::sync::Condvar)> =
            std::sync::LazyLock::new(|| (std::sync::Mutex::new(false), std::sync::Condvar::new()));

        fn slow_error(_ms: u64) -> Reading {
            CALLS.fetch_add(1, Ordering::SeqCst);
            let (lock, cvar) = &*GATE;
            let mut open = lock.lock().unwrap();
            while !*open {
                open = cvar.wait(open).unwrap();
            }
            Err("Sign in to Antigravity to see its usage.".into())
        }
        fn ok_reading(ms: u64) -> Reading {
            CALLS.fetch_add(1, Ordering::SeqCst);
            Ok(Some(ProviderUsage {
                provider: Adapter::Antigravity,
                five_hour: None,
                weekly: None,
                observed_ms: ms,
                groups: Vec::new(),
            }))
        }
        fn notify() {
            NOTIFICATIONS.fetch_add(1, Ordering::SeqCst);
        }

        // First non-forced read returns immediately while the runner blocks in the background.
        let first = CACHE.read(1_000, false, slow_error, notify);
        assert_eq!(first, Ok(None));
        // A second non-forced read while in flight returns immediately and does not start another.
        let second = CACHE.read(1_100, false, slow_error, notify);
        assert_eq!(second, Ok(None));

        // Release the background runner and wait for it to finish.
        {
            let (lock, cvar) = &*GATE;
            *lock.lock().unwrap() = true;
            cvar.notify_all();
        }
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
        while NOTIFICATIONS.load(Ordering::SeqCst) == 0 && std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        assert_eq!(CALLS.load(Ordering::SeqCst), 1);
        assert_eq!(NOTIFICATIONS.load(Ordering::SeqCst), 1);

        // Cached error is reused briefly, then retried after ANTIGRAVITY_ERROR_TTL_MS (< 3 min).
        assert!(
            CACHE
                .read(1_000 + 5_000, false, ok_reading, notify)
                .is_err()
        );
        assert_eq!(CALLS.load(Ordering::SeqCst), 1);

        // After ANTIGRAVITY_ERROR_TTL_MS, a forced refresh runs immediately and caches success.
        let fresh = CACHE.read(1_000 + ANTIGRAVITY_ERROR_TTL_MS, true, ok_reading, notify);
        assert_eq!(
            fresh.unwrap().unwrap().observed_ms,
            1_000 + ANTIGRAVITY_ERROR_TTL_MS
        );
        assert_eq!(CALLS.load(Ordering::SeqCst), 2);

        // Invalidation clears the cache so the next forced read queries again immediately.
        CACHE.invalidate();
        let after_inv = CACHE.read(
            1_000 + ANTIGRAVITY_ERROR_TTL_MS + 1,
            true,
            ok_reading,
            notify,
        );
        assert_eq!(
            after_inv.unwrap().unwrap().observed_ms,
            1_000 + ANTIGRAVITY_ERROR_TTL_MS + 1
        );
        assert_eq!(CALLS.load(Ordering::SeqCst), 3);
    }

    #[test]
    fn claude_parses_optional_windows_and_ignores_missing_limits() {
        let mut input = json!({"rate_limits": {
            "five_hour":{"used_percentage":23.5,"resets_at":100},
            "seven_day":{"used_percentage":41,"resets_at":200}
        }});
        let usage = claude_input(&input, 123).unwrap();
        assert_eq!(usage.five_hour.as_ref().unwrap().used_percent, 23.5);
        assert_eq!(usage.weekly.as_ref().unwrap().window_minutes, 10080);
        assert_eq!(usage.observed_ms, 123);
        input["rate_limits"]
            .as_object_mut()
            .unwrap()
            .remove("seven_day");
        assert!(claude_input(&input, 123).unwrap().weekly.is_none());
        assert!(claude_input(&json!({}), 123).is_none());
        input["rate_limits"]["five_hour"]["used_percentage"] = json!(101);
        assert_eq!(
            claude_input(&input, 123)
                .unwrap()
                .five_hour
                .unwrap()
                .used_percent,
            100.0
        );
        input["rate_limits"]["five_hour"]["used_percentage"] = json!(-1);
        assert!(claude_input(&input, 123).unwrap().five_hour.is_none());
    }

    fn codex_event(percent: u32) -> Value {
        json!({"type":"event_msg", "timestamp":"2026-10-27T12:00:00.000Z", "payload":{
            "type":"token_count", "rate_limits":{"limit_id":"codex",
                "primary":{"used_percent":20,"window_minutes":10080,"resets_at":240},
                "secondary":{"used_percent":percent,"window_minutes":300,"resets_at":120}
            }
        }})
    }

    #[test]
    fn codex_uses_last_populated_codex_event_and_maps_windows_by_minutes() {
        let mut premium = codex_event(99);
        premium["payload"]["rate_limits"] =
            json!({"limit_id":"premium", "primary":null,"secondary":null});
        let null_codex = json!({"type":"event_msg","payload":{"type":"token_count","rate_limits":{"limit_id":"codex","primary":null,"secondary":null}}});
        let tail = format!(
            "partial\n{}\n{}\n{}\n{}\n{{",
            codex_event(10),
            codex_event(26),
            premium,
            null_codex
        );
        let usage = codex_tail(tail.as_bytes(), 1).unwrap();
        assert_eq!(usage.five_hour.unwrap().used_percent, 26.0);
        assert_eq!(usage.weekly.unwrap().used_percent, 20.0);
        assert_eq!(usage.observed_ms, 1793102400000);
        assert!(codex_tail(premium.to_string().as_bytes(), 1).is_none());
    }

    #[test]
    fn codex_tolerates_missing_limit_id_relative_resets_and_nearby_durations() {
        let event = json!({"type":"event_msg", "timestamp":"2026-10-27T12:00:00.000Z", "payload":{
            "type":"token_count", "rate_limits":{
                "primary":{"used_percent":130,"window_minutes":299,"resets_in_seconds":60},
                "secondary":{"used_percent":20,"window_minutes":10079,"resets_at":240}
            }
        }});
        let usage = codex_tail(event.to_string().as_bytes(), 1).unwrap();
        let five_hour = usage.five_hour.unwrap();
        assert_eq!(five_hour.used_percent, 100.0);
        assert_eq!(five_hour.window_minutes, 299);
        assert_eq!(five_hour.resets_at_ms, 1_793_102_400_000 + 60_000);
        assert_eq!(usage.weekly.unwrap().resets_at_ms, 240_000);
    }

    #[test]
    fn codex_walk_selects_recently_modified_logs_even_from_older_days() {
        let fixture = Fixture::new();
        let at = |secs: u64| std::time::UNIX_EPOCH + std::time::Duration::from_secs(secs);
        let write = |rel: &str, secs: u64| {
            let path = fixture.0.join(rel);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(&path, b"").unwrap();
            std::fs::File::options()
                .write(true)
                .open(&path)
                .unwrap()
                .set_modified(at(secs))
                .unwrap();
        };
        for i in 0..CODEX_FILES as u64 {
            write(&format!("2026/10/27/new-{i}.jsonl"), 1000 + i);
        }
        // Long-running sessions in older days must compete by mtime, not start date.
        write("2026/10/26/old.jsonl", 5000);
        write("2025/12/31/older.jsonl", 6000);
        write("flat.jsonl", 7000);
        write("2026/10/27/notes.txt", 8000);
        let names: Vec<String> = session_files(&fixture.0)
            .into_iter()
            .map(|(_, p)| p.file_name().unwrap().to_string_lossy().into_owned())
            .collect();
        assert_eq!(names.len(), CODEX_FILES);
        assert_eq!(names[0], "flat.jsonl");
        assert_eq!(&names[1..3], &["older.jsonl", "old.jsonl"]);
        assert!(names[3..].iter().all(|n| n.starts_with("new-")));
    }

    #[test]
    fn patchbay_reporters_are_recognised_from_any_state_directory() {
        assert!(is_reporter(
            "'/Users/me/.patchbay-dev/reporters/patchbay-status-v1' status-line"
        ));
        assert!(is_reporter(
            r#""C:\Users\me\.patchbay\reporters\patchbay-status-v1.exe" status-line"#
        ));
        assert!(is_reporter(
            r#""C:/Users/me/.patchbay/reporters/patchbay-status-v1.exe" status-line "C:/u""#
        ));
        assert!(is_reporter("patchbay-sessiond status-line '/state/usage'"));
        assert!(!is_reporter("~/.claude/statusline.sh"));
        assert!(!is_reporter("patchbay-status-v1 report-status claude"));
        // Only the installed executables count, never a user script with a similar name.
        assert!(!is_reporter("~/bin/patchbay-status-line.sh"));
        assert!(!is_reporter("~/bin/patchbay-status-v1.sh status-line"));
        assert!(!is_reporter("/opt/my-patchbay-sessiond status-line"));
    }

    #[test]
    fn legacy_installs_stay_owned_and_reinstall_names_the_usage_folder() {
        let fixture = Fixture::new();
        let source = fixture.0.join("settings.json");
        let helper = fixture.0.join("helper");
        let reporter = fixture.0.join("reporter");
        std::fs::write(&helper, b"helper").unwrap();
        let legacy = status_command(&reporter, None).unwrap();
        std::fs::write(
            &source,
            serde_json::to_vec(&json!({ "statusLine": legacy })).unwrap(),
        )
        .unwrap();
        assert!(
            inspect_at(&source, &reporter, &fixture.0)
                .unwrap()
                .installed
        );
        configure_at(&source, &helper, &reporter, &fixture.0, true).unwrap();
        assert_eq!(
            agent_hooks::read_json(&source, Adapter::Claude).unwrap()["statusLine"],
            status_command(&reporter, Some(&fixture.0)).unwrap()
        );
    }

    #[test]
    fn the_reporter_finds_its_chain_whatever_settings_path_it_sees() {
        let fixture = Fixture::new();
        std::fs::write(
            fixture.0.join("statusline-chain.json"),
            serde_json::to_vec(&json!({"source":"/installed/settings.json", "present":true,
                "statusLine":{"type":"command","command":"cat"}}))
            .unwrap(),
        )
        .unwrap();
        assert!(saved_chain(&fixture.0, Some(Path::new("/other/settings.json"))).is_none());
        assert_eq!(saved_chain(&fixture.0, None).unwrap()["command"], "cat");
    }

    #[test]
    fn relative_resets_round_to_the_same_minute_across_events() {
        let at = |timestamp: &str, seconds: u64| {
            let event = json!({"type":"event_msg", "timestamp":timestamp, "payload":{
                "type":"token_count", "rate_limits":{
                    "primary":{"used_percent":10,"window_minutes":300,"resets_in_seconds":seconds}
                }
            }});
            codex_tail(event.to_string().as_bytes(), 1)
                .unwrap()
                .five_hour
                .unwrap()
                .resets_at_ms
        };
        let first = at("2026-10-27T12:00:00.000Z", 3600);
        assert_eq!(first % 60_000, 0);
        assert_eq!(at("2026-10-27T12:00:07.300Z", 3593), first);
    }

    #[test]
    fn codex_tails_are_cached_until_the_file_changes() {
        let _guard = CODEX_READ_LOCK.lock().unwrap();
        let fixture = Fixture::new();
        let path = fixture.0.join("2026/10/27/a.jsonl");
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let write = |percent: u32| {
            std::fs::write(&path, format!("{}\n", codex_event(percent))).unwrap();
            std::fs::File::options()
                .write(true)
                .open(&path)
                .unwrap()
                .set_modified(std::time::UNIX_EPOCH + std::time::Duration::from_secs(1000))
                .unwrap();
        };
        let percent = || {
            read_codex(&fixture.0)
                .unwrap()
                .five_hour
                .unwrap()
                .used_percent
        };
        write(26);
        assert_eq!(percent(), 26.0);
        // Same length and mtime: the cached parse stands.
        write(27);
        assert_eq!(percent(), 26.0);
        write(5);
        assert_eq!(percent(), 5.0);
    }

    #[test]
    fn install_never_chains_another_patchbay_reporter() {
        let fixture = Fixture::new();
        let source = fixture.0.join("settings.json");
        let helper = fixture.0.join("helper");
        std::fs::write(&helper, b"helper").unwrap();
        let other = json!({"statusLine":{"type":"command",
            "command":"'/elsewhere/reporters/patchbay-status-v1' status-line"}});
        std::fs::write(&source, serde_json::to_vec(&other).unwrap()).unwrap();
        let reporter = fixture.0.join("reporter");
        assert!(
            inspect_at(&source, &reporter, &fixture.0)
                .unwrap()
                .chained
                .is_none()
        );
        let installed = configure_at(&source, &helper, &reporter, &fixture.0, true).unwrap();
        assert!(installed.installed);
        assert!(installed.chained.is_none());
        assert!(saved_chain(&fixture.0, Some(&source)).is_none());
    }

    #[test]
    fn expired_windows_are_dropped_at_the_reset_boundary() {
        let mut usage = codex_tail(codex_event(26).to_string().as_bytes(), 1).unwrap();
        usage.expire(120_000);
        assert!(usage.five_hour.is_none());
        assert!(usage.weekly.is_some());
        usage.expire(240_000);
        assert!(usage.weekly.is_none());
    }

    #[test]
    fn idle_captures_cannot_lower_usage_in_the_same_window() {
        let fixture = Fixture::new();
        let input = |five, weekly, reset| {
            json!({"rate_limits": {
                "five_hour":{"used_percentage":five,"resets_at":reset},
                "seven_day":{"used_percentage":weekly,"resets_at":600}
            }})
        };
        save_capture(&fixture.0, &input(96, 40, 300), 10).unwrap();
        let merged = save_capture(&fixture.0, &input(50, 85, 300), 20)
            .unwrap()
            .unwrap();
        assert_eq!(merged.five_hour.unwrap().used_percent, 96.0);
        assert_eq!(merged.weekly.unwrap().used_percent, 85.0);
        let saved: ProviderUsage =
            serde_json::from_slice(&std::fs::read(fixture.0.join("claude.json")).unwrap()).unwrap();
        assert_eq!(saved.five_hour.unwrap().used_percent, 96.0);
        // A new reset permits a lower reading. A subsequent stale redraw cannot revert it.
        save_capture(&fixture.0, &input(5, 85, 900), 300_000).unwrap();
        let stale = save_capture(&fixture.0, &input(96, 85, 300), 300_001)
            .unwrap()
            .unwrap();
        let window = stale.five_hour.unwrap();
        assert_eq!(window.used_percent, 5.0);
        assert_eq!(window.resets_at_ms, 900_000);
    }

    fn session_input(session: &str, weekly: u32) -> Value {
        json!({"session_id": session, "rate_limits": {
            "seven_day":{"used_percentage":weekly,"resets_at":600}
        }})
    }

    fn weekly_after(fixture: &Fixture, session: &str, percent: u32, now_ms: u64) -> f64 {
        save_capture(&fixture.0, &session_input(session, percent), now_ms)
            .unwrap()
            .unwrap()
            .weekly
            .unwrap()
            .used_percent
    }

    #[test]
    fn a_reset_in_the_same_window_lowers_usage() {
        let fixture = Fixture::new();
        assert_eq!(weekly_after(&fixture, "a", 100, 10), 100.0);
        // A limit reset lowers the reading without moving the window's reset time.
        assert_eq!(weekly_after(&fixture, "a", 20, 20), 20.0);
        let saved: ProviderUsage =
            serde_json::from_slice(&std::fs::read(fixture.0.join("claude.json")).unwrap()).unwrap();
        assert_eq!(saved.weekly.unwrap().used_percent, 20.0);
    }

    #[test]
    fn another_sessions_idle_redraw_cannot_raise_a_reset_reading_back() {
        let fixture = Fixture::new();
        weekly_after(&fixture, "idle", 100, 10);
        weekly_after(&fixture, "busy", 100, 20);
        assert_eq!(weekly_after(&fixture, "busy", 20, 30), 20.0);
        // The idle session repeats what it last sent, which is not a new reading.
        assert_eq!(weekly_after(&fixture, "idle", 100, 40), 20.0);
        // Nor may an idle redraw lower a busier session's reading.
        assert_eq!(weekly_after(&fixture, "busy", 35, 50), 35.0);
        assert_eq!(weekly_after(&fixture, "idle", 100, 60), 35.0);
        // Once the idle session reports something new, it stands.
        assert_eq!(weekly_after(&fixture, "idle", 36, 70), 36.0);
    }

    #[test]
    fn an_unseen_sessions_first_reading_cannot_lower_the_saved_one() {
        let fixture = Fixture::new();
        weekly_after(&fixture, "busy", 100, 10);
        // A session first seen now (after an upgrade or pruning) may be redrawing an old reading.
        assert_eq!(weekly_after(&fixture, "idle", 30, 20), 100.0);
        // The busy session's repeat still holds the saved reading.
        assert_eq!(weekly_after(&fixture, "busy", 100, 30), 100.0);
        // Once the new session reports something new, it stands.
        assert_eq!(weekly_after(&fixture, "idle", 20, 40), 20.0);
    }

    #[test]
    fn captures_without_a_session_keep_the_higher_reading_and_record_nothing() {
        let fixture = Fixture::new();
        let input = |weekly: u32| json!({"rate_limits": {"seven_day":{"used_percentage":weekly,"resets_at":600}}});
        save_capture(&fixture.0, &input(100), 10).unwrap();
        let merged = save_capture(&fixture.0, &input(20), 20).unwrap().unwrap();
        assert_eq!(merged.weekly.unwrap().used_percent, 100.0);
        assert!(!fixture.0.join(SESSIONS_FILE).exists());
    }

    #[test]
    fn a_capture_waits_briefly_for_another_sessions_capture() {
        let fixture = Fixture::new();
        crate::workspace::private_dir(&fixture.0).unwrap();
        let held = crate::workspace::lock(&fixture.0.join("capture.lock")).unwrap();
        held.try_lock().unwrap();
        let release = std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(20));
            drop(held);
        });
        // A loaded machine can release the lock well after `LOCK_WAIT`, so the limit here only
        // stops a hang: the capture must outwait the holder, however late it is scheduled.
        save_capture_within(
            &fixture.0,
            &session_input("a", 60),
            10,
            std::time::Duration::from_secs(60),
        )
        .unwrap()
        .unwrap();
        release.join().unwrap();
        // The contended reading was recorded, so its redraw later is still a redraw.
        assert!(read_sessions(&fixture.0).contains_key("a"));
        assert!(fixture.0.join("claude.json").exists());
    }

    #[test]
    fn a_capture_skips_recording_when_another_stays_stuck() {
        let fixture = Fixture::new();
        crate::workspace::private_dir(&fixture.0).unwrap();
        let held = crate::workspace::lock(&fixture.0.join("capture.lock")).unwrap();
        held.try_lock().unwrap();
        // The session still gets its own reading, but nothing is saved without the lock.
        assert_eq!(weekly_after(&fixture, "a", 60, 10), 60.0);
        assert!(!fixture.0.join("claude.json").exists());
        assert!(read_sessions(&fixture.0).is_empty());
    }

    #[test]
    fn session_readings_are_pruned_by_age_and_count() {
        let reading = |seen_ms| SessionReading {
            five_hour: None,
            weekly: None,
            seen_ms,
        };
        let now = SESSION_TTL_MS + 1_000;
        let mut sessions: Sessions = (0..SESSION_CAP + 5)
            .map(|i| (format!("s{i}"), reading(now - i as u64)))
            .collect();
        sessions.insert("old".into(), reading(0));
        prune_sessions(&mut sessions, now);
        assert_eq!(sessions.len(), SESSION_CAP);
        assert!(!sessions.contains_key("old"));
        assert!(sessions.contains_key("s0"));
        assert!(!sessions.contains_key(&format!("s{}", SESSION_CAP)));
    }

    #[test]
    fn codex_reports_a_lower_reading_after_a_reset_in_the_same_window() {
        let event = |percent: u32, at: &str| {
            json!({"timestamp": at, "type":"event_msg","payload":{"type":"token_count",
                "rate_limits":{"limit_id":"codex",
                    "primary":{"used_percent":percent,"window_minutes":10080,"resets_at":600}}}})
            .to_string()
        };
        let tail = format!(
            "{}\n{}\n",
            event(100, "2026-11-28T00:00:00Z"),
            event(20, "2026-11-28T00:05:00Z")
        );
        let usage = codex_tail(tail.as_bytes(), 1).unwrap();
        assert_eq!(usage.weekly.unwrap().used_percent, 20.0);
    }

    #[test]
    fn codex_reads_an_active_session_started_before_eight_newer_sessions() {
        let _guard = CODEX_READ_LOCK.lock().unwrap();
        let fixture = Fixture::new();
        let write = |rel: &str, percent, timestamp: &str| {
            let path = fixture.0.join(rel);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            let mut event = codex_event(percent);
            event["timestamp"] = json!(timestamp);
            std::fs::write(&path, event.to_string()).unwrap();
            let timestamp_ms = chrono::DateTime::parse_from_rfc3339(timestamp)
                .unwrap()
                .timestamp_millis();
            std::fs::File::options()
                .write(true)
                .open(path)
                .unwrap()
                .set_modified(
                    std::time::UNIX_EPOCH
                        + std::time::Duration::from_millis(u64::try_from(timestamp_ms).unwrap()),
                )
                .unwrap();
        };
        for i in 0..CODEX_FILES {
            write(
                &format!("2026/10/27/new-{i}.jsonl"),
                50,
                "2026-10-27T12:00:00Z",
            );
        }
        write("2026/10/20/active.jsonl", 96, "2026-10-27T12:01:00Z");
        assert_eq!(
            read_codex(&fixture.0)
                .unwrap()
                .five_hour
                .unwrap()
                .used_percent,
            96.0
        );
    }

    #[test]
    fn ownership_recognizes_earlier_double_quoted_commands() {
        let reporter = Path::new("/tools/$cash/patchbay-status-v1");
        let dir = Path::new("/state/$cash/usage");
        for suffix in [String::new(), format!(" \"{}\"", dir.display())] {
            let value = json!({"type":"command", "command":
                format!("\"{}\" status-line{suffix}", reporter.display())});
            assert!(owned(Some(&value), reporter, dir));
        }
    }

    #[test]
    fn windows_status_lines_suit_git_bash_and_powershell() {
        let reporter = r"C:\Users\me\.patchbay\reporters\patchbay-status-v1.exe";
        assert_eq!(
            windows_status_line(reporter, r"C:\Users\me\.patchbay\usage"),
            "C:/Users/me/.patchbay/reporters/patchbay-status-v1.exe status-line C:/Users/me/.patchbay/usage"
        );
        for home in [
            "C:/Users/Jo O'Neil",
            "C:/Users/Zoë",
            "C:/Users/a$b",
            "C:/Users/Jo O’Neil",
            "//host/me",
        ] {
            let reporter = format!("{home}/reporters/patchbay-status-v1.exe");
            let dir = format!("{home}/usage");
            let command = windows_status_line(&reporter, &dir);
            assert!(command.starts_with(ENCODED_PREFIX), "{command}");
            assert_eq!(
                status_line_words(&command).unwrap(),
                [reporter.as_str(), "status-line", dir.as_str()]
            );
            assert!(is_reporter(&command), "{home}");
        }
        assert!(!is_reporter(&format!("{ENCODED_PREFIX}bm90IG91cnM=")));
        assert!(!is_reporter(&format!("{ENCODED_PREFIX}???")));
    }

    #[test]
    fn refresh_respells_only_an_owned_status_line_and_keeps_its_chain() {
        let fixture = Fixture::new();
        let source = fixture.0.join("settings.json");
        let helper = fixture.0.join("helper");
        let reporter = fixture.0.join("patchbay-status-v1");
        let dir = fixture.0.join("usage");
        let line =
            || agent_hooks::read_json(&source, Adapter::Claude).unwrap()["statusLine"].clone();
        std::fs::write(&helper, b"helper").unwrap();
        let theirs = json!({"statusLine":{"type":"command","command":"cat"}});
        std::fs::write(&source, theirs.to_string()).unwrap();
        refresh_at(&source, &helper, &reporter, &dir).unwrap();
        assert_eq!(line(), theirs["statusLine"]);
        configure_at(&source, &helper, &reporter, &dir, true).unwrap();
        let mut legacy = status_command(&reporter, None).unwrap();
        legacy["padding"] = json!(0);
        std::fs::write(&source, json!({ "statusLine": legacy }).to_string()).unwrap();
        std::fs::write(&helper, b"newer helper").unwrap();
        refresh_at(&source, &helper, &reporter, &dir).unwrap();
        let mut expected = status_command(&reporter, Some(&dir)).unwrap();
        expected["padding"] = json!(0);
        assert_eq!(line(), expected);
        assert_eq!(std::fs::read(&reporter).unwrap(), b"newer helper");
        // A reporter that can't be replaced yet doesn't hold back the command.
        std::fs::write(&source, json!({ "statusLine": legacy }).to_string()).unwrap();
        std::fs::remove_file(&reporter).unwrap();
        std::fs::create_dir(&reporter).unwrap();
        assert!(refresh_at(&source, &helper, &reporter, &dir).is_err());
        assert_eq!(line(), expected);
        std::fs::remove_dir(&reporter).unwrap();
        configure_at(&source, &helper, &reporter, &dir, false).unwrap();
        assert_eq!(line(), theirs["statusLine"]);
    }

    #[test]
    fn status_command_quotes_shell_metacharacters_literally() {
        let reporter = Path::new("/tools/$cash `echo bad`/it's/patchbay-status-v1");
        let dir = Path::new("/state/$HOME/it's usage");
        let command = status_command(reporter, Some(dir)).unwrap();
        assert_eq!(
            status_line_words(command["command"].as_str().unwrap()).unwrap(),
            [
                reporter.to_str().unwrap(),
                "status-line",
                dir.to_str().unwrap()
            ]
        );
    }

    #[test]
    fn installs_transfer_the_original_status_line_between_state_folders() {
        for legacy in [false, true] {
            let fixture = Fixture::new();
            let source = fixture.0.join("settings.json");
            let helper = fixture.0.join("helper");
            let first_dir = fixture.0.join("first/usage");
            let first = fixture.0.join("first/reporters/patchbay-status-v1");
            let second_dir = fixture.0.join("second/usage");
            let second = fixture.0.join("second/reporters/patchbay-status-v1");
            std::fs::write(&helper, b"helper").unwrap();
            let original = json!({"theme":"dark", "statusLine": {
                "type":"command", "command":"cat", "padding":2
            }});
            std::fs::write(&source, serde_json::to_vec(&original).unwrap()).unwrap();
            configure_at(&source, &helper, &first, &first_dir, true).unwrap();
            if legacy {
                std::fs::write(
                    &source,
                    serde_json::to_vec(&json!({
                        "theme":"dark", "statusLine":status_command(&first, None).unwrap()
                    }))
                    .unwrap(),
                )
                .unwrap();
            }
            let installed = configure_at(&source, &helper, &second, &second_dir, true).unwrap();
            assert_eq!(installed.chained.as_deref(), Some("cat"));
            // Removing the previous install must leave the new capture intact.
            configure_at(&source, &helper, &first, &first_dir, false).unwrap();
            assert!(inspect_at(&source, &second, &second_dir).unwrap().installed);
            // Moving back also preserves the user's full original object.
            configure_at(&source, &helper, &first, &first_dir, true).unwrap();
            configure_at(&source, &helper, &first, &first_dir, false).unwrap();
            assert_eq!(
                agent_hooks::read_json(&source, Adapter::Claude).unwrap(),
                original
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn capture_removed_through_settings_alias_restores_the_original_line() {
        use std::os::unix::fs::symlink;
        for file_alias in [false, true] {
            let fixture = Fixture::new();
            let actual = fixture.0.join("actual");
            std::fs::create_dir_all(&actual).unwrap();
            let source = actual.join("settings.json");
            let alias = if file_alias {
                let alias = fixture.0.join("settings-alias.json");
                symlink(&source, &alias).unwrap();
                alias
            } else {
                let alias = fixture.0.join("alias");
                symlink(&actual, &alias).unwrap();
                alias.join("settings.json")
            };
            let helper = fixture.0.join("helper");
            let reporter = fixture.0.join("reporter");
            let dir = fixture.0.join("usage");
            std::fs::write(&helper, b"helper").unwrap();
            let original = json!({"statusLine":{"type":"command", "command":"cat"}});
            std::fs::write(&source, serde_json::to_vec(&original).unwrap()).unwrap();
            // Exercise a backup made before source paths were canonicalized.
            configure_at(&alias, &helper, &reporter, &dir, true).unwrap();
            let mut saved: Value =
                serde_json::from_slice(&std::fs::read(dir.join("statusline-chain.json")).unwrap())
                    .unwrap();
            saved["source"] = json!(alias);
            std::fs::write(
                dir.join("statusline-chain.json"),
                serde_json::to_vec(&saved).unwrap(),
            )
            .unwrap();
            assert_eq!(
                inspect_at(&source, &reporter, &dir)
                    .unwrap()
                    .chained
                    .as_deref(),
                Some("cat")
            );
            configure_at(&source, &helper, &reporter, &dir, false).unwrap();
            assert_eq!(
                agent_hooks::read_json(&source, Adapter::Claude).unwrap(),
                original
            );
            configure_at(&source, &helper, &reporter, &dir, true).unwrap();
            configure_at(&alias, &helper, &reporter, &dir, false).unwrap();
            assert_eq!(
                agent_hooks::read_json(&source, Adapter::Claude).unwrap(),
                original
            );
            assert_eq!(
                agent_hooks::read_json(&alias, Adapter::Claude).unwrap(),
                original
            );
        }
    }

    #[test]
    fn capture_skips_recent_unchanged_values_and_absent_limits() {
        let fixture = Fixture::new();
        let saved = || -> ProviderUsage {
            serde_json::from_slice(&std::fs::read(fixture.0.join("claude.json")).unwrap()).unwrap()
        };
        let input = json!({"rate_limits":{"five_hour":{"used_percentage":23,"resets_at":100}}});
        save_capture(&fixture.0, &input, 10).unwrap();
        save_capture(&fixture.0, &input, 20).unwrap();
        save_capture(&fixture.0, &json!({}), 30).unwrap();
        assert_eq!(saved().observed_ms, 10);
        // Unchanged values still refresh the snapshot's age once it is old enough.
        save_capture(&fixture.0, &input, 10 + OBSERVED_REFRESH_MS).unwrap();
        assert_eq!(saved().observed_ms, 10 + OBSERVED_REFRESH_MS);
        let updated = json!({"rate_limits":{"seven_day":{"used_percentage":41,"resets_at":200}}});
        save_capture(&fixture.0, &updated, OBSERVED_REFRESH_MS + 40).unwrap();
        assert!(saved().five_hour.is_none());
        assert_eq!(saved().observed_ms, OBSERVED_REFRESH_MS + 40);
    }

    #[test]
    fn install_and_uninstall_preserve_settings_and_existing_status_line() {
        let fixture = Fixture::new();
        let source = fixture.0.join("settings.json");
        let reporter = fixture.0.join("reporter");
        let helper = fixture.0.join("helper");
        let usage = fixture.0.join("usage");
        std::fs::write(&helper, b"helper").unwrap();
        for original in [
            json!({"theme":"dark","hooks":{}}),
            json!({"theme":"dark","statusLine":null}),
            json!({"theme":"dark","statusLine":{"type":"command","command":"cat", "padding":2}}),
        ] {
            std::fs::write(&source, serde_json::to_vec(&original).unwrap()).unwrap();
            for _ in 0..2 {
                let installed = configure_at(&source, &helper, &reporter, &usage, true).unwrap();
                assert!(installed.installed);
                assert_eq!(
                    installed.chained.as_deref(),
                    original
                        .get("statusLine")
                        .and_then(|v| v.get("command"))
                        .and_then(Value::as_str)
                );
                assert_eq!(
                    agent_hooks::read_json(&source, Adapter::Claude).unwrap()["theme"],
                    "dark"
                );
            }
            for _ in 0..2 {
                assert!(
                    !configure_at(&source, &helper, &reporter, &usage, false)
                        .unwrap()
                        .installed
                );
                assert_eq!(
                    agent_hooks::read_json(&source, Adapter::Claude).unwrap(),
                    original
                );
            }
        }
    }

    #[test]
    fn uninstall_never_overwrites_a_user_changed_status_line() {
        let fixture = Fixture::new();
        let source = fixture.0.join("settings.json");
        let helper = fixture.0.join("helper");
        let reporter = fixture.0.join("reporter");
        std::fs::write(&helper, b"helper").unwrap();
        configure_at(&source, &helper, &reporter, &fixture.0, true).unwrap();
        let changed = json!({"statusLine":{"type":"command","command":"echo new"},"theme":"light"});
        std::fs::write(&source, serde_json::to_vec(&changed).unwrap()).unwrap();
        configure_at(&source, &helper, &reporter, &fixture.0, false).unwrap();
        assert_eq!(
            agent_hooks::read_json(&source, Adapter::Claude).unwrap(),
            changed
        );
    }

    #[test]
    fn malformed_settings_are_never_replaced() {
        let fixture = Fixture::new();
        let source = fixture.0.join("settings.json");
        std::fs::write(&source, b"broken").unwrap();
        assert!(
            configure_at(
                &source,
                &source,
                &fixture.0.join("reporter"),
                &fixture.0,
                true
            )
            .is_err()
        );
        assert_eq!(std::fs::read_to_string(source).unwrap(), "broken");
    }
}
