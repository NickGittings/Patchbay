//! Desktop-only idle-sleep inhibition. The worker owns native handles so Windows
//! thread-local power assertions are acquired and released on the same thread.
use serde::Serialize;
use std::sync::{Mutex, mpsc};
use std::time::{Duration, Instant};
use tauri::{Emitter, Manager};

const POLL: Duration = Duration::from_secs(5);
const LEASE: Duration = Duration::from_secs(60);

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
enum Status {
    Inactive,
    Active,
    OnBattery,
    PowerUnknown,
    Unavailable,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
struct Report {
    status: Status,
    error: Option<String>,
}

#[derive(Default)]
struct Control {
    demands: std::collections::HashMap<String, Instant>,
    sender: Option<mpsc::Sender<Option<Instant>>>,
    closed: bool,
}

#[derive(Default)]
pub struct PowerManager(Mutex<Control>);

impl PowerManager {
    pub fn transfer(&self, label: &str) {
        let mut c = self.0.lock().unwrap();
        if let Some(seen) = c.demands.remove(label) {
            c.demands
                .entry("main".into())
                .and_modify(|existing| {
                    if seen > *existing {
                        *existing = seen;
                    }
                })
                .or_insert(seen);
        }
    }

    pub fn drop_window(&self, label: &str) {
        let mut c = self.0.lock().unwrap();
        if c.demands.remove(label).is_some() && !c.closed && c.sender.is_some() {
            let latest = latest_demand(&mut c.demands, Instant::now());
            if let Some(sender) = c.sender.as_ref() {
                let _ = sender.send(latest);
            }
        }
    }

    pub fn close(&self) {
        if let Ok(mut control) = self.0.lock() {
            control.closed = true;
            control.sender.take(); // Disconnect wakes the worker and drops its assertion.
        }
    }
}

fn latest_demand(
    demands: &mut std::collections::HashMap<String, Instant>,
    now: Instant,
) -> Option<Instant> {
    demands.retain(|_, seen| now.saturating_duration_since(*seen) < LEASE);
    demands.values().copied().max()
}

#[tauri::command]
pub fn set_auto_keep_awake_demand(
    window: tauri::WebviewWindow,
    enabled: bool,
    needed: bool,
    manager: tauri::State<'_, PowerManager>,
) -> Result<(), String> {
    if !crate::is_workspace_window(window.label()) {
        return Err("power management belongs to workspace windows".into());
    }
    let mut control = manager.0.lock().map_err(|e| e.to_string())?;
    if control.closed {
        return Err("main window closed".into());
    }
    if control.sender.is_none() {
        let (sender, receiver) = mpsc::channel();
        let app = window.app_handle().clone();
        std::thread::spawn(move || {
            let mut awake = None;
            let mut refreshed: Option<Instant> = None;
            loop {
                match receiver.recv_timeout(POLL) {
                    Ok(value) => {
                        refreshed = value;
                    }
                    Err(mpsc::RecvTimeoutError::Timeout) => {}
                    Err(mpsc::RecvTimeoutError::Disconnected) => break,
                }
                let report = reconcile(
                    &mut awake,
                    refreshed.is_some_and(|t| t.elapsed() < LEASE),
                    external_power,
                    acquire,
                );
                let _ = app.emit("auto-power-status", &report);
            }
        });
        control.sender = Some(sender);
    }
    let now = Instant::now();
    if enabled && needed {
        control.demands.insert(window.label().into(), now);
    } else {
        control.demands.remove(window.label());
    }
    let latest = latest_demand(&mut control.demands, now);
    control
        .sender
        .as_ref()
        .unwrap()
        .send(latest)
        .map_err(|e| e.to_string())
}

struct Awake {
    _idle: keepawake::KeepAwake,
    #[cfg(target_os = "linux")]
    _session: linux_session::Inhibitor,
}

fn acquire() -> Result<Awake, String> {
    let idle = keepawake::Builder::default()
        .idle(true)
        .display(false)
        .sleep(false)
        .app_name("Patchbay")
        .app_reverse_domain("dev.patchbay.desktop")
        .reason("Auto work or scheduled resume")
        .create()
        .map_err(|e| e.to_string())?;
    Ok(Awake {
        _idle: idle,
        #[cfg(target_os = "linux")]
        _session: linux_session::Inhibitor::acquire()?,
    })
}

#[cfg(target_os = "linux")]
mod linux_session;

fn reconcile<T>(
    awake: &mut Option<T>,
    needed: bool,
    power: impl FnOnce() -> Option<bool>,
    acquire: impl FnOnce() -> Result<T, String>,
) -> Report {
    let mut error = None;
    let status = if !needed {
        Status::Inactive
    } else {
        match power() {
            Some(false) => Status::OnBattery,
            None => Status::PowerUnknown,
            Some(true) => {
                if awake.is_none() {
                    match acquire() {
                        Ok(handle) => *awake = Some(handle),
                        Err(e) => error = Some(e),
                    }
                }
                if awake.is_some() {
                    Status::Active
                } else {
                    Status::Unavailable
                }
            }
        }
    };
    if status != Status::Active {
        awake.take();
    }
    Report { status, error }
}

#[cfg(target_os = "macos")]
#[allow(unsafe_code)]
fn external_power() -> Option<bool> {
    use objc2_io_kit::{IOPSCopyPowerSourcesInfo, IOPSGetProvidingPowerSourceType};
    let snapshot = IOPSCopyPowerSourcesInfo()?;
    // SAFETY: snapshot was returned by IOPSCopyPowerSourcesInfo and lives through this call.
    let source = unsafe { IOPSGetProvidingPowerSourceType(Some(&snapshot)) }?;
    match source.to_string().as_str() {
        "AC Power" => Some(true),
        "Battery Power" | "UPS Power" => Some(false),
        _ => None,
    }
}

#[cfg(target_os = "windows")]
#[allow(unsafe_code)]
fn external_power() -> Option<bool> {
    use windows::Win32::System::Power::{GetSystemPowerStatus, SYSTEM_POWER_STATUS};
    let mut status = SYSTEM_POWER_STATUS::default();
    // SAFETY: status points to a writable, correctly sized native structure.
    unsafe { GetSystemPowerStatus(&mut status) }.ok()?;
    match status.ACLineStatus {
        0 => Some(false),
        1 => Some(true),
        _ => None,
    }
}

#[cfg(target_os = "linux")]
fn external_power() -> Option<bool> {
    let connection = zbus::blocking::Connection::system().ok()?;
    let proxy = zbus::blocking::Proxy::new(
        &connection,
        "org.freedesktop.UPower",
        "/org/freedesktop/UPower",
        "org.freedesktop.UPower",
    )
    .ok()?;
    proxy
        .get_property::<bool>("OnBattery")
        .ok()
        .map(|on_battery| !on_battery)
}

#[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
fn external_power() -> Option<bool> {
    None
}

#[cfg(test)]
mod tests {
    #[test]
    fn independent_windows_keep_power_demand() {
        let manager = super::PowerManager::default();
        let now = std::time::Instant::now();
        manager
            .0
            .lock()
            .unwrap()
            .demands
            .extend([("project-b".to_owned(), now), ("project-c".to_owned(), now)]);
        manager.transfer("project-b");
        let mut c = manager.0.lock().unwrap();
        assert!(c.demands.remove("main").is_some());
        assert!(c.demands.contains_key("project-c"));
    }

    #[test]
    fn stale_window_demand_is_not_renewed_by_other_reports() {
        let now = Instant::now();
        let stale = now.checked_sub(LEASE + Duration::from_secs(1)).unwrap();
        let fresh = now.checked_sub(Duration::from_secs(5)).unwrap();
        let mut demands = std::collections::HashMap::from([
            ("project-hung".to_owned(), stale),
            ("main".to_owned(), fresh),
        ]);
        assert_eq!(latest_demand(&mut demands, now), Some(fresh));
        assert!(!demands.contains_key("project-hung"));
        demands.remove("main");
        assert_eq!(latest_demand(&mut demands, now), None);
    }

    #[test]
    fn dropping_closed_window_removes_demand_without_transferring_to_main() {
        let manager = super::PowerManager::default();
        let now = Instant::now();
        manager
            .0
            .lock()
            .unwrap()
            .demands
            .insert("project-closed".to_owned(), now);
        manager.drop_window("project-closed");
        let c = manager.0.lock().unwrap();
        assert!(!c.demands.contains_key("project-closed"));
        assert!(!c.demands.contains_key("main"));
    }

    use super::*;
    use std::cell::Cell;

    #[test]
    fn shares_assertion_and_releases_on_battery_unknown_or_no_demand() {
        let acquisitions = Cell::new(0);
        let mut handle = None;
        for power in [
            Some(true),
            Some(true),
            Some(false),
            Some(true),
            None,
            Some(true),
        ] {
            let report = reconcile(
                &mut handle,
                true,
                || power,
                || {
                    acquisitions.set(acquisitions.get() + 1);
                    Ok(())
                },
            );
            assert_eq!(handle.is_some(), power == Some(true));
            assert_eq!(report.status == Status::Active, handle.is_some());
        }
        assert_eq!(acquisitions.get(), 3);
        let report = reconcile(
            &mut handle,
            false,
            || panic!("unneeded power check"),
            || Ok(()),
        );
        assert_eq!(report.status, Status::Inactive);
        assert!(handle.is_none());
    }

    #[test]
    fn acquisition_failure_is_reported_and_retried() {
        let mut handle = None;
        let report = reconcile::<()>(&mut handle, true, || Some(true), || Err("denied".into()));
        assert_eq!(report.status, Status::Unavailable);
        assert_eq!(report.error.as_deref(), Some("denied"));
        assert_eq!(
            reconcile(&mut handle, true, || Some(true), || Ok(())).status,
            Status::Active
        );
    }
}
