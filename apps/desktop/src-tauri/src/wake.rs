//! Wakes only. No project, session, command or launch data crosses this boundary.
use super::{blocking, err};
use patchbay_core::{process::background_command, workspace};
use serde::Serialize;
use std::{
    collections::BTreeMap,
    process::Command,
    sync::Mutex,
    time::{SystemTime, UNIX_EPOCH},
};
use tauri::{Emitter, Manager};

#[cfg(target_os = "macos")]
#[path = "wake/macos.rs"]
mod platform;
#[cfg(target_os = "linux")]
#[path = "wake/linux.rs"]
mod platform;
#[cfg(windows)]
#[path = "wake/windows.rs"]
mod platform;

type Deadlines = BTreeMap<String, u64>;
type Result<T> = std::result::Result<T, String>;
const MAX_DELAY: u64 = 366 * 86_400_000;

#[derive(Default, Serialize)]
pub struct Report {
    registered: Deadlines,
    errors: BTreeMap<String, String>,
}

fn output(command: &mut Command) -> Result<String> {
    let result = command.output().map_err(err)?;
    if !result.status.success() {
        let detail = String::from_utf8_lossy(&result.stderr);
        return Err(if detail.trim().is_empty() {
            format!("Wake request failed ({})", result.status)
        } else {
            detail.trim().chars().take(500).collect()
        });
    }
    Ok(String::from_utf8_lossy(&result.stdout).trim().into())
}

fn valid_id(id: &str) -> bool {
    id.len() == 32
        && id
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

/// Format epoch milliseconds rounded up to the next second as a `systemd.time(5)` UTC calendar
/// specification (`YYYY-MM-DD HH:MM:SS UTC`).
#[cfg(any(target_os = "linux", test))]
fn utc_calendar(ms: u64) -> String {
    let secs = ms.div_ceil(1000);
    let days = secs / 86_400;
    let rem = secs % 86_400;
    let hour = rem / 3_600;
    let minute = (rem % 3_600) / 60;
    let second = rem % 60;
    // Howard Hinnant's civil-from-days algorithm (proleptic Gregorian, 1970-01-01 = day 0).
    let z = days + 719_468;
    let era = z / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let mut year = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    if month <= 2 {
        year += 1;
    }
    format!("{year:04}-{month:02}-{day:02} {hour:02}:{minute:02}:{second:02} UTC")
}

// The journal is also the cancellation allowlist. Record intent before making the
// system call so a crash between registration and its reply is recoverable.
fn reconcile(
    known: &mut Deadlines,
    desired: &Deadlines,
    now: u64,
    mut save: impl FnMut(&Deadlines) -> Result<()>,
    mut apply: impl FnMut(&str, u64, bool) -> Result<()>,
) -> Result<Report> {
    if desired.len() > 256 || desired.keys().chain(known.keys()).any(|id| !valid_id(id)) {
        return Err("Invalid wake identifiers".into());
    }
    let mut report = Report::default();
    for (id, at) in known.clone() {
        if desired.get(&id) == Some(&at) && at > now {
            continue;
        }
        if let Err(e) = apply(&id, at, false) {
            report
                .errors
                .insert(id, format!("Could not remove previous wake. {e}"));
            continue;
        }
        known.remove(&id);
        save(known)?;
    }
    for (id, &at) in desired {
        if report.errors.contains_key(id) {
            continue;
        }
        if at <= now || at - now > MAX_DELAY {
            report
                .errors
                .insert(id.clone(), "Reset must be within the next year.".into());
            continue;
        }
        let fresh = known.insert(id.clone(), at).is_none();
        if fresh {
            save(known)?;
        }
        match apply(id, at, true) {
            Ok(()) => {
                report.registered.insert(id.clone(), at);
            }
            Err(e) => {
                // A refused first registration owns no wake. A failed check of an
                // existing registration must preserve its cancellation record.
                if fresh {
                    known.remove(id);
                    save(known)?;
                }
                report.errors.insert(id.clone(), e);
            }
        }
    }
    Ok(report)
}

fn load() -> Result<Deadlines> {
    let path = workspace::home().map_err(err)?.join(JOURNAL);
    match std::fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(err),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Deadlines::new()),
        Err(e) => Err(err(e)),
    }
}
const JOURNAL: &str = "auto-wakes.json";
fn sync(desired: &Deadlines, setup: bool) -> Result<Report> {
    let mut known = load()?;
    let path = workspace::home().map_err(err)?.join(JOURNAL);
    let now = u64::try_from(
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(err)?
            .as_millis(),
    )
    .map_err(err)?;
    reconcile(
        &mut known,
        desired,
        now,
        |events| {
            workspace::atomic_write(&path, &serde_json::to_vec(events).map_err(err)?).map_err(err)
        },
        |id, at, add| platform::apply(id, at, add, setup),
    )
}

#[derive(Default)]
struct Control {
    demands: BTreeMap<String, Deadlines>,
    closed: bool,
    owner: Option<std::fs::File>,
}
impl Control {
    fn combined(&self) -> Deadlines {
        self.demands.values().flat_map(|d| d.clone()).collect()
    }

    fn sync(&mut self, desired: &Deadlines, setup: bool) -> Result<Report> {
        // A second app using this workspace must not clear the first one's events.
        if self.owner.is_none() {
            if desired.is_empty() && load()?.is_empty() {
                return Ok(Report::default());
            }
            let home = workspace::home().map_err(err)?;
            workspace::private_dir(&home).map_err(err)?;
            let lock = workspace::lock(&home.join("auto-wakes.lock")).map_err(err)?;
            if lock.try_lock().is_err() {
                if desired.is_empty() {
                    return Ok(Report::default());
                }
                return Err("Another Patchbay instance manages scheduled wakes.".into());
            }
            self.owner = Some(lock);
        }
        let report = sync(desired, setup)?;
        if report.registered.is_empty() && load()?.is_empty() {
            self.owner = None;
        }
        Ok(report)
    }
}

#[derive(Default)]
pub struct WakeManager(Mutex<Control>);
impl WakeManager {
    pub fn transfer(&self, label: &str) {
        let mut c = self.0.lock().unwrap();
        if let Some(d) = c.demands.remove(label) {
            c.demands.entry("main".into()).or_default().extend(d);
        }
    }

    pub fn drop_window(&self, label: &str) {
        self.0.lock().unwrap().demands.remove(label);
    }

    pub fn close(&self) {
        if let Ok(mut control) = self.0.lock() {
            if control.closed {
                return;
            }
            control.closed = true;
            if control.owner.is_none() {
                return;
            }
            if let Err(e) = control
                .sync(&Deadlines::new(), false)
                .and_then(|r| r.errors.into_values().next().map_or(Ok(()), Err))
            {
                eprintln!("Wake cleanup: {e}");
            }
        }
    }
}

async fn locked<T: Send + 'static>(
    window: tauri::WebviewWindow,
    work: impl FnOnce(&mut Control) -> Result<T> + Send + 'static,
) -> Result<T> {
    if !crate::is_workspace_window(window.label()) {
        return Err("Only workspace windows manage wakes".into());
    }
    blocking(move || {
        let manager = window.state::<WakeManager>();
        let mut control = manager.0.lock().map_err(err)?;
        if control.closed {
            return Err("Patchbay is quitting".into());
        }
        work(&mut control)
    })
    .await
}

/// Reconcile the set of future OS wake registrations against the caller's desired map.
///
/// # Errors
/// Returns an error if called outside a workspace window, if Patchbay is quitting, if identifiers
/// are invalid, or if locking or persisting the wake journal fails.
#[tauri::command]
pub async fn sync_auto_wakes(
    window: tauri::WebviewWindow,
    desired: Deadlines,
    setup: bool,
) -> Result<Report> {
    let label = window.label().to_owned();
    let app = window.app_handle().clone();
    let report = locked(window, move |control| {
        control.demands.insert(label, desired);
        control.sync(&control.combined(), setup)
    })
    .await?;
    let _ = app.emit(crate::WAKE_REPORT_EVENT, &report);
    Ok(report)
}

/// Inspect, install or remove the macOS wake helper daemon (`native` on other platforms).
///
/// # Errors
/// Returns an error if called outside a workspace window, if Patchbay is quitting, if both `remove`
/// and `setup` are requested, if `remove` is requested while wakes remain scheduled, or if
/// checking the scheduler or managing the helper fails.
#[tauri::command]
pub async fn auto_wake_helper(
    window: tauri::WebviewWindow,
    remove: bool,
    setup: Option<bool>,
) -> Result<String> {
    locked(window, move |control| {
        let setup = setup.unwrap_or(false);
        if setup && remove {
            return Err("Choose either setup or removal.".into());
        }
        let _guard = if remove {
            if control.owner.is_none() {
                let home = workspace::home().map_err(err)?;
                workspace::private_dir(&home).map_err(err)?;
                let lock = workspace::lock(&home.join("auto-wakes.lock")).map_err(err)?;
                if lock.try_lock().is_err() {
                    return Err("Another Patchbay instance manages scheduled wakes.".into());
                }
                Some(lock)
            } else {
                None
            }
        } else {
            None
        };
        if remove && !load()?.is_empty() {
            return Err("Cancel scheduled wakes before removing the helper.".into());
        }
        #[cfg(target_os = "macos")]
        {
            platform::helper(remove, setup)
        }
        #[cfg(not(target_os = "macos"))]
        {
            platform::check_scheduler()?;
            Ok("native".into())
        }
    })
    .await
}

#[cfg(test)]
mod tests {
    #[test]
    fn deadlines_survive_project_return() {
        let manager = super::WakeManager::default();
        for (label, key) in [("main", "a"), ("project-b", "b"), ("project-c", "c")] {
            manager
                .0
                .lock()
                .unwrap()
                .demands
                .insert(label.into(), [(key.into(), 123)].into());
        }
        manager.transfer("project-b");
        let mut control = manager.0.lock().unwrap();
        assert_eq!(control.combined().len(), 3);
        control.demands.remove("main");
        assert_eq!(control.combined(), [("c".to_owned(), 123)].into());
    }

    use super::*;
    const A: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const B: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    #[test]
    fn rescheduling_preserves_unrelated_wakes_and_retries_failed_cleanup() {
        let mut known = Deadlines::from([(A.into(), 10), (B.into(), 30)]);
        let desired = Deadlines::from([(A.into(), 20), (B.into(), 30)]);
        let report = reconcile(
            &mut known,
            &desired,
            1,
            |_| Ok(()),
            |id, _, add| {
                if id == A {
                    assert!(!add);
                    Err("denied".into())
                } else {
                    assert!(add);
                    Ok(())
                }
            },
        )
        .unwrap();
        assert!(report.errors.contains_key(A));
        assert_eq!(report.registered[B], 30);
        assert_eq!(known[A], 10);
        let mut calls = vec![];
        reconcile(
            &mut known,
            &desired,
            1,
            |_| Ok(()),
            |id, at, add| {
                calls.push((id.to_owned(), at, add));
                Ok(())
            },
        )
        .unwrap();
        assert_eq!(
            calls,
            [
                (A.into(), 10, false),
                (A.into(), 20, true),
                (B.into(), 30, true)
            ]
        );
        assert_eq!(known, desired);
    }
    #[test]
    fn invalid_or_denied_wakes_never_report_success() {
        let mut known = Deadlines::new();
        let invalid = Deadlines::from([("../".into(), 10)]);
        assert!(reconcile(&mut known, &invalid, 1, |_| Ok(()), |_, _, _| panic!()).is_err());
        let desired = Deadlines::from([(A.into(), 1), (B.into(), 5)]);
        let report = reconcile(
            &mut known,
            &desired,
            1,
            |_| Ok(()),
            |id, _, _| {
                assert_eq!(id, B);
                Err("denied".into())
            },
        )
        .unwrap();
        assert_eq!(report.errors.len(), 2);
        assert!(report.registered.is_empty());
        assert!(known.is_empty());
    }

    #[test]
    fn utc_calendar_formats_exact_and_leap_dates() {
        assert_eq!(utc_calendar(0), "1970-01-01 00:00:00 UTC");
        assert_eq!(utc_calendar(1), "1970-01-01 00:00:01 UTC");
        // 2024-02-29 23:59:59.001 UTC rounds up into 2024-03-01 00:00:00 UTC.
        assert_eq!(utc_calendar(1_709_251_199_000), "2024-02-29 23:59:59 UTC");
        assert_eq!(utc_calendar(1_709_251_199_001), "2024-03-01 00:00:00 UTC");
        // 2026-12-16 22:30:45.500 UTC rounds up to :46.
        assert_eq!(utc_calendar(1_797_460_245_500), "2026-12-16 22:30:46 UTC");
    }
}
